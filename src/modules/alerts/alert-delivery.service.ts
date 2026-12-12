import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { PushService } from '../../infra/push/push.service';

/** Notification types that are also sent as a push to the person's approved phone. */
export const PUSHED_TYPES = ['ALERT', 'LEAVE_DECIDED', 'REGULARIZATION_DECIDED', 'OVERTIME_DECIDED', 'TEAM_ABSENT', 'TRAVEL_DECIDED', 'ISSUE_UPDATED'];

/** Sends pending PUSH notifications (alerts, request decisions, the daily absence summary) every minute. */
@Injectable()
export class AlertDeliveryService {
  constructor(private readonly db: PrismaService, private readonly push: PushService) {}

  async deliver(now = new Date()) {
    const where = { type: { in: PUSHED_TYPES }, channel: 'PUSH' as const, sentAt: null, error: null };
    await this.db.notification.updateMany({
      where: { ...where, createdAt: { lt: new Date(+now - 86_400_000) } },
      data: { error: 'Push delivery window expired' },
    });
    const pending = await this.db.notification.findMany({
      where: { ...where, updatedAt: { lte: new Date(+now - 30_000) } },
      orderBy: { createdAt: 'asc' }, take: 100,
      include: { user: { select: { status: true, deletedAt: true, devices: {
        where: { status: 'APPROVED', isRooted: false, isEmulator: false, pushToken: { not: null } }, select: { pushToken: true },
      } } } },
    });
    for (const row of pending) {
      const tokens = row.user.status === 'ACTIVE' && !row.user.deletedAt
        ? [...new Set(row.user.devices.flatMap(device => device.pushToken ? [device.pushToken] : []))] : [];
      const claimed = await this.db.notification.updateMany({
        where: { id: row.id, ...where, updatedAt: { lte: new Date(+now - 30_000) } }, data: { updatedAt: now },
      });
      if (!claimed.count) continue;
      if (!tokens.length) {
        await this.db.notification.update({ where: { id: row.id }, data: { error: 'No eligible push device' } });
        continue;
      }
      const data = { ...(typeof row.data === 'object' && row.data !== null && !Array.isArray(row.data) ? row.data : {}), type: row.type, notification_id: row.id };
      const retry = await this.push.send(tokens.map(to => ({ to, title: row.title, body: row.body, data })));
      if (!retry.size) await this.db.notification.update({ where: { id: row.id }, data: { sentAt: new Date() } });
    }
    return pending.length;
  }
}
