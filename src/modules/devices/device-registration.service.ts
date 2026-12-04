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
  ) {}

  async registerOnLogin(userId: string, info: DeviceInfo, meta: RequestMeta): Promise<Device> {
    const existing = await this.prisma.device.findUnique({
      where: { userId_deviceUid: { userId, deviceUid: info.deviceUid } },
    });

    if (existing) {
      return this.prisma.device.update({
        where: { id: existing.id },
        data: {
          platform: info.platform,
          model: info.model ?? existing.model,
          osVersion: info.osVersion ?? existing.osVersion,
          appVersion: info.appVersion ?? existing.appVersion,
          isRooted: existing.isRooted || info.isRooted,
          isEmulator: existing.isEmulator || info.isEmulator,
          lastSeenAt: new Date(),
        },
      });
    }

    const priorDevices = await this.prisma.device.count({ where: { userId } });
    const flagged = info.isRooted || info.isEmulator;
    const autoApprove =
      priorDevices === 0 && !flagged && (await this.settings.get('auto_approve_first_device'));

    const device = await this.prisma.device.create({
      data: {
        userId,
        deviceUid: info.deviceUid,
        platform: info.platform,
        model: info.model ?? null,
        osVersion: info.osVersion ?? null,
        appVersion: info.appVersion ?? null,
        isRooted: info.isRooted,
        isEmulator: info.isEmulator,
        status: autoApprove ? 'APPROVED' : 'PENDING',
        approvedAt: autoApprove ? new Date() : null,
        remark: autoApprove ? 'Auto-approved first device' : null,
        lastSeenAt: new Date(),
      },
    });

    await this.audit.logSafe({
      actorId: userId,
      action: 'REGISTER_DEVICE',
      entityType: 'device',
      entityId: device.id,
      after: { deviceUid: device.deviceUid, platform: device.platform, model: device.model, status: device.status, isRooted: device.isRooted, isEmulator: device.isEmulator },
      meta,
    });
    // [P2] raise NEW_DEVICE alert here when the alerts module exists.
    return device;
  }
}
