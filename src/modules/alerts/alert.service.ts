import { Injectable } from '@nestjs/common';
import type { AlertType, BlockReason, Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { pageOf, skipTake, type PageQueryDto } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { RequestMeta } from '../../common/utils/request';
import type { AuthUser } from '../../common/types/auth-user';
import { addDays, zonedInstant } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import type { AlertQuery } from './alerts.module';

const details = {
  MOCK_LOCATION_ATTEMPT: ['HIGH', 'An attempt used mock location'],
  DEVICE_COMPROMISED: ['HIGH', 'A rooted device or emulator was detected'],
  LEFT_SITE: ['MEDIUM', 'An employee stayed outside the site tolerance'],
  LOCATION_OFF_DURING_SHIFT: ['MEDIUM', 'Location was disabled during an open shift'],
  NEW_DEVICE: ['LOW', 'A mobile device was registered'],
  REPEATED_BLOCKS: ['MEDIUM', 'Several attendance attempts were blocked within one hour'],
} as const;

const relations = {
  user: { select: { id: true, fullName: true, employeeCode: true } },
  site: { select: { id: true, name: true } },
  acker: { select: { id: true, fullName: true } },
} satisfies Prisma.AlertInclude;
type AlertRow = Prisma.AlertGetPayload<{ include: typeof relations }>;

@Injectable()
export class AlertService {
  constructor(private readonly db: PrismaService, private readonly scope: AccessScopeService,
    private readonly settings: SettingsService, private readonly audit: AuditService) {}

  async raise(tx: Prisma.TransactionClient, type: AlertType, userId: string,
    options: { siteId?: string | null; data?: Prisma.InputJsonObject; dedupeSince?: Date } = {}) {
    if (options.dedupeSince && await tx.alert.findFirst({
      where: { alertType: type, userId, siteId: options.siteId ?? null, createdAt: { gte: options.dedupeSince } },
      select: { id: true },
    })) return;
    const [severity, message] = details[type];
    const alert = await tx.alert.create({ data: { alertType: type, severity, userId, siteId: options.siteId, message, data: options.data } });
    const employee = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { managerId: true, fullName: true, companyId: true } });
    const recipients = await tx.user.findMany({
      where: { deletedAt: null, status: 'ACTIVE', companyId: employee.companyId, OR: [
        { role: { in: ['ADMIN', 'SUPER_ADMIN'] } },
        ...(employee.managerId ? [{ id: employee.managerId, role: 'MANAGER' as const }] : []),
      ] },
      select: { id: true },
    });
    await tx.notification.createMany({ data: recipients.map(recipient => ({
      userId: recipient.id, type: 'ALERT', title: 'Attendance alert', body: `${employee.fullName}: ${message}`,
      data: { alert_id: alert.id, alert_type: type, user_id: userId },
    })) });
    return alert;
  }

  async observeBlock(tx: Prisma.TransactionClient, userId: string, reason: BlockReason, siteId: string | null) {
    const dedupeSince = new Date(Date.now() - 3_600_000);
    if (reason === 'MOCK_LOCATION' || reason === 'DEVICE_COMPROMISED') {
      await this.raise(tx, reason === 'MOCK_LOCATION' ? 'MOCK_LOCATION_ATTEMPT' : reason, userId, { siteId, dedupeSince });
    }
    const threshold = await this.settings.get('repeated_blocks_threshold');
    const count = await tx.blockedAttempt.count({ where: { userId, serverTime: { gte: dedupeSince } } });
    if (count >= threshold) await this.raise(tx, 'REPEATED_BLOCKS', userId, { dedupeSince, data: { count } });
  }

  async list(q: AlertQuery, actor: AuthUser) {
    const tz = await this.settings.get('timezone');
    if (q.from && q.to && q.from > q.to) throw new AppException('VALIDATION_ERROR', 'from must be on or before to');
    const where: Prisma.AlertWhereInput = {
      user: this.scope.userWhere(actor), userId: q.user_id, alertType: q.alert_type, status: q.status,
      createdAt: {
        gte: q.from ? zonedInstant(q.from, '00:00', tz) : undefined,
        lt: q.to ? zonedInstant(addDays(q.to, 1), '00:00', tz) : undefined,
      },
    };
    const [rows, total] = await Promise.all([
      this.db.alert.findMany({ where, include: relations, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...skipTake(q) }),
      this.db.alert.count({ where }),
    ]);
    return pageOf(rows.map(this.view), total, q);
  }

  async decide(id: string, actor: AuthUser, status: 'ACKNOWLEDGED' | 'CLOSED', remark: string, meta: RequestMeta) {
    return this.db.$transaction(async tx => {
      const current = await tx.alert.findFirst({ where: { id, user: this.scope.userWhere(actor) }, include: relations });
      if (!current) throw new AppException('NOT_FOUND', 'Alert not found');
      if (current.status === status) return this.view(current);
      if (current.status === 'CLOSED') throw new AppException('CONFLICT', 'This alert is closed');
      const now = new Date();
      const changed = await tx.alert.updateMany({ where: { id, status: current.status }, data: {
        status, remark,
        ...(status === 'CLOSED' ? { closedAt: now } : { acknowledgedBy: actor.id, acknowledgedAt: now }),
      } });
      if (!changed.count) throw new AppException('CONFLICT', 'This alert was updated concurrently');
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, meta, reason: remark, action: status === 'CLOSED' ? 'CLOSE_ALERT' : 'ACKNOWLEDGE_ALERT',
        entityType: 'alert', entityId: id, before: { status: current.status }, after: { status, remark } }, tx);
      return this.view(await tx.alert.findUniqueOrThrow({ where: { id }, include: relations }));
    });
  }

  async inbox(actor: AuthUser, q: PageQueryDto) {
    const where = { userId: actor.id };
    const [rows, total, unread] = await Promise.all([
      this.db.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...skipTake(q) }),
      this.db.notification.count({ where }),
      this.db.notification.count({ where: { ...where, readAt: null } }),
    ]);
    return { ...pageOf(rows.map(row => ({
      id: row.id, type: row.type, title: row.title, body: row.body, data: row.data, read_at: row.readAt, created_at: row.createdAt,
    })), total, q), unread_count: unread };
  }

  async read(id: string, actor: AuthUser) {
    const where = { id, userId: actor.id };
    await this.db.notification.updateMany({ where: { ...where, readAt: null }, data: { readAt: new Date() } });
    const row = await this.db.notification.findFirst({ where, select: { id: true, readAt: true } });
    if (!row) throw new AppException('NOT_FOUND', 'Notification not found');
    return { id: row.id, read_at: row.readAt };
  }

  private view(row: AlertRow) {
    return {
      id: row.id, alert_type: row.alertType, status: row.status, severity: row.severity, user_id: row.userId, site_id: row.siteId,
      user: { id: row.user.id, full_name: row.user.fullName, employee_code: row.user.employeeCode }, site: row.site,
      acknowledged_by_user: row.acker && { id: row.acker.id, full_name: row.acker.fullName },
      message: row.message, data: row.data, acknowledged_by: row.acknowledgedBy, acknowledged_at: row.acknowledgedAt,
      closed_at: row.closedAt, remark: row.remark, created_at: row.createdAt,
    };
  }
}
