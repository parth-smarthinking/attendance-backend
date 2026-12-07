import { AlertService } from '../alerts/alert.service';
import { Injectable } from '@nestjs/common';
import type { Device, Platform } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { RequestMeta } from '../../common/utils/request';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';

export interface DeviceInfo {
  deviceUid: string;
  platform: Platform;
  model?: string | null;
  osVersion?: string | null;
  appVersion?: string | null;
  isRooted: boolean;
  isEmulator: boolean;
}

/**
 * DEV-01..03 and DEV-08: register (or refresh) the phone during OTP login.
 *  - Known device: metadata refreshed, last_seen_at updated. Integrity flags
 *    are sticky: once a phone reports rooted/emulator it stays flagged until an
 *    admin acts on it.
 *  - New device: PENDING, unless it is the user's first device ever, the
 *    setting auto_approve_first_device is on and the phone is not flagged.
 * Approve / reject / revoke (DEV-05, DEV-06) belong to the devices admin API.
 */
@Injectable()
export class DeviceRegistrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly alerts: AlertService,
  ) {}

  async registerOnLogin(userId: string, info: DeviceInfo, meta: RequestMeta): Promise<Device> {
    const autoApproveFirst = await this.settings.get('auto_approve_first_device');
    const { device, registered } = await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
      const existing = await tx.device.findUnique({ where: { userId_deviceUid: { userId, deviceUid: info.deviceUid } } });
      const flagged = info.isRooted || info.isEmulator;
      if (existing) {
        const device = await tx.device.update({ where: { id: existing.id }, data: {
          platform: info.platform, model: info.model ?? existing.model, osVersion: info.osVersion ?? existing.osVersion,
          appVersion: info.appVersion ?? existing.appVersion, isRooted: existing.isRooted || info.isRooted,
          isEmulator: existing.isEmulator || info.isEmulator, lastSeenAt: new Date(),
        } });
        if (flagged && !existing.isRooted && !existing.isEmulator) {
          await this.alerts.raise(tx, 'DEVICE_COMPROMISED', userId, { data: { device_id: device.id } });
        }
        return { device, registered: false };
      }

      const firstDevice = await tx.device.count({ where: { userId } }) === 0;
      const autoApprove = firstDevice && !flagged && autoApproveFirst;
      const device = await tx.device.create({ data: {
        userId, deviceUid: info.deviceUid, platform: info.platform, model: info.model ?? null,
        osVersion: info.osVersion ?? null, appVersion: info.appVersion ?? null, isRooted: info.isRooted,
        isEmulator: info.isEmulator, status: autoApprove ? 'APPROVED' : 'PENDING',
        approvedAt: autoApprove ? new Date() : null, remark: autoApprove ? 'Auto-approved first device' : null, lastSeenAt: new Date(),
      } });
      await this.alerts.raise(tx, 'NEW_DEVICE', userId, { data: { device_id: device.id } });
      if (flagged) await this.alerts.raise(tx, 'DEVICE_COMPROMISED', userId, { data: { device_id: device.id } });
      return { device, registered: true };
    });
    if (!registered) return device;

    await this.audit.logSafe({
      actorId: userId,
      action: 'REGISTER_DEVICE',
      entityType: 'device',
      entityId: device.id,
      after: { deviceUid: device.deviceUid, platform: device.platform, model: device.model, status: device.status, isRooted: device.isRooted, isEmulator: device.isEmulator },
      meta,
    });
    return device;
  }
}
