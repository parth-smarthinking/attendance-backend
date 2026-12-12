import { Injectable } from '@nestjs/common';
import { Prisma, type Device, type DeviceStatus } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AuditService } from '../audit/audit.service';
import type { ListDevicesQuery } from './dto/device.dto';

const include = {
  user: { select: { id: true, fullName: true, employeeCode: true } },
  approver: { select: { id: true, fullName: true } },
} satisfies Prisma.DeviceInclude;
type Row = Prisma.DeviceGetPayload<{ include: typeof include }>;

/** DEV-05, DEV-06 and W10: the device approvals queue. */
@Injectable()
export class DevicesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly scope: AccessScopeService) {}

  async list(q: ListDevicesQuery, actor: AuthUser) {
    const where: Prisma.DeviceWhereInput = {
      ...(q.status && { status: q.status }),
      ...(q.platform && { platform: q.platform }),
      ...(q.user_id && { userId: q.user_id }),
      user: { AND: [this.scope.userWhere(actor)], ...(q.search && { OR: [{ fullName: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }] }) },
    };
    const [rows, total] = await Promise.all([
      this.prisma.device.findMany({
        where, include,
        orderBy: parseSort(q.sort, { created_at: 'createdAt', last_seen_at: 'lastSeenAt', employee: 'user.fullName' } as never, [{ createdAt: 'desc' }]),
        ...skipTake(q),
      }),
      this.prisma.device.count({ where }),
    ]);
    // W10 "Current approved device": the user's other approved phone, if any
    const approved = await this.prisma.device.findMany({
      where: { userId: { in: rows.map((r) => r.userId) }, status: 'APPROVED' },
      select: { userId: true, id: true, model: true, platform: true },
    });
    const byUser = new Map(approved.map((a) => [a.userId, a]));
    return pageOf(rows.map((r) => this.toDto(r, byUser.get(r.userId) && byUser.get(r.userId)!.id !== r.id ? byUser.get(r.userId)! : null)), total, q);
  }

  /** DEV-05: approving a phone revokes the user's previously approved one, atomically. */
  async approve(id: string, remark: string, actor: AuthUser, meta: RequestMeta) {
    const device = await this.require(id, actor);
    if (device.status === 'APPROVED') throw new AppException('CONFLICT', 'Device is already approved');
    if (device.isRooted || device.isEmulator) {
      throw new AppException('VALIDATION_ERROR', 'This device is flagged as rooted/emulator and cannot be approved (DEV-08)', { fields: ['id'] });
    }
    return this.decide(device, 'APPROVED', remark, actor, meta, async (tx) => {
      const old = await tx.device.findFirst({ where: { userId: device.userId, status: 'APPROVED' } });
      if (old) {
        await tx.device.update({ where: { id: old.id }, data: { status: 'REVOKED', remark: `Replaced by a newly approved device. ${remark}`.slice(0, 255) } });
        await tx.refreshToken.updateMany({ where: { deviceId: old.id, revokedAt: null }, data: { revokedAt: new Date() } });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'REVOKE_DEVICE', entityType: 'device', entityId: old.id, before: { status: 'APPROVED' }, after: { status: 'REVOKED' }, reason: 'Replaced by newly approved device', meta }, tx);
      }
    });
  }

  async reject(id: string, remark: string, actor: AuthUser, meta: RequestMeta) {
    const device = await this.require(id, actor);
    if (device.status !== 'PENDING') throw new AppException('CONFLICT', `Only a PENDING device can be rejected (this one is ${device.status})`);
    return this.decide(device, 'REJECTED', remark, actor, meta);
  }

  async revoke(id: string, remark: string, actor: AuthUser, meta: RequestMeta) {
    const device = await this.require(id, actor);
    if (device.status !== 'APPROVED') throw new AppException('CONFLICT', `Only an APPROVED device can be revoked (this one is ${device.status})`);
    return this.decide(device, 'REVOKED', remark, actor, meta, async (tx) => {
      await tx.refreshToken.updateMany({ where: { deviceId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    });
  }

  private async decide(
    device: Row,
    status: DeviceStatus,
    remark: string,
    actor: AuthUser,
    meta: RequestMeta,
    extra?: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    try {
      await this.prisma.$transaction(async (tx) => {
        await extra?.(tx);
        await tx.device.update({
          where: { id: device.id },
          data: { status, remark, approvedBy: actor.id, approvedAt: status === 'APPROVED' ? new Date() : device.approvedAt },
        });
        const action = status === 'APPROVED' ? 'APPROVE_DEVICE' : status === 'REJECTED' ? 'REJECT_DEVICE' : 'REVOKE_DEVICE';
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action, entityType: 'device', entityId: device.id, before: { status: device.status, user_id: device.userId }, after: { status }, reason: remark, meta }, tx);
      });
    } catch (e) {
      // the partial unique index "one APPROVED device per user" lost a race
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new AppException('CONFLICT', 'The user already has an approved device; try again');
      throw e;
    }
    const fresh = await this.require(device.id, actor);
    return this.toDto(fresh, null);
  }

  private async require(id: string, actor: AuthUser): Promise<Row> {
    const d = await this.prisma.device.findFirst({ where: { id, user: this.scope.userWhere(actor) }, include });
    if (!d) throw new AppException('NOT_FOUND', 'Device not found');
    return d;
  }

  private toDto(d: Row, other: Pick<Device, 'id' | 'model' | 'platform'> | null) {
    return {
      id: d.id, requested_at: d.createdAt,
      user: { id: d.user.id, full_name: d.user.fullName, employee_code: d.user.employeeCode },
      device_uid: d.deviceUid, platform: d.platform, model: d.model, os_version: d.osVersion, app_version: d.appVersion,
      is_rooted: d.isRooted, is_emulator: d.isEmulator, status: d.status, remark: d.remark,
      approved_by: d.approver && { id: d.approver.id, full_name: d.approver.fullName }, approved_at: d.approvedAt,
      last_seen_at: d.lastSeenAt,
      current_approved_device: other && { id: other.id, model: other.model, platform: other.platform },
    };
  }
}
