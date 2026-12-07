import { Injectable, Logger } from '@nestjs/common';
import { DateTime } from 'luxon';
import { ymd, dateOnly, businessDateString } from '../common/utils/time';
import { PrismaService } from '../infra/prisma/prisma.service';
import { StorageService } from '../infra/storage/storage.service';
import { SettingsService } from '../modules/settings/settings.service';

/** Housekeeping jobs: selfie retention (SLF-05, NFR-08) and expired refresh tokens. */
@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
  ) {}

  /** Deletes selfies older than selfie_retention_days from MinIO; the punch row stays (selfie_key -> NULL). */
  async selfieCleanup(now = new Date()): Promise<number> {
    const days = await this.settings.get('selfie_retention_days');
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    let total = 0;
    let lastId: string | undefined;
    let failures = 0;
    for (;;) {
      const batch = await this.prisma.punch.findMany({
        where: { ...(lastId && { id: { gt: lastId } }), selfieKey: { not: null }, selfieDeletedAt: null, serverTime: { lt: cutoff } },
        select: { id: true, selfieKey: true },
        orderBy: { id: 'asc' },
        take: 500,
      });
      if (batch.length === 0) break;
      for (const punch of batch) {
        lastId = punch.id;
        try {
          await this.storage.delete(punch.selfieKey!);
          await this.prisma.punch.update({ where: { id: punch.id }, data: { selfieKey: null, selfieDeletedAt: now } });
          total++;
        } catch (err) {
          failures++;
          this.logger.error({ err, punchId: punch.id }, 'Selfie cleanup failed for one punch');
        }
      }
    }
    if (total) this.logger.log(`selfie-cleanup removed ${total} selfie(s) older than ${days} days`);
    if (failures) throw new Error(`Could not finish deleting ${failures} selfies`);
    return total;
  }

  async locationPingRetention(now = new Date()) {
    const cutoff = new Date(+now - 90 * 86_400_000);
    await this.prisma.$executeRaw`SELECT ensure_location_ping_partitions(2)`;
    await this.prisma.$executeRaw`SELECT drop_expired_location_ping_partitions(${cutoff})`;
    let count = 0;
    for (;;) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM location_pings WHERE (id, received_at) IN (
          SELECT id, received_at FROM location_pings WHERE received_at < ${cutoff}
          ORDER BY received_at LIMIT 10000
        )`;
      count += deleted;
      if (!deleted) break;
    }
    return count;
  }

  async dataRetention(now = new Date()): Promise<{ blocked: number; audit: number; days: number; punches: number }> {
    const timezone = await this.settings.get('timezone');
    const businessDate = dateOnly(businessDateString(now, timezone));
    const cutoffs = DateTime.fromJSDate(businessDate, { zone: 'utc' });
    const oneYearAgo = cutoffs.minus({ years: 1 }).toJSDate();
    const sevenYearsAgo = cutoffs.minus({ years: 7 }).toJSDate();
    const { count: blocked } = await this.prisma.blockedAttempt.deleteMany({ where: { serverTime: { lt: oneYearAgo } } });
    await this.prisma.punchRequestResult.deleteMany({ where: { expiresAt: { lt: now } } });

    let audit = 0;
    let days = 0;
    let punches = 0;
    for (;;) {
      const batch = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.allow_audit_purge', 'on', true), set_config('app.allow_punch_purge', 'on', true)`;
        const auditCount = await tx.$executeRaw`
          DELETE FROM audit_logs WHERE id IN (
            SELECT id FROM audit_logs WHERE created_at < ${sevenYearsAgo} ORDER BY created_at LIMIT 500
          )`;
        const oldDays = await tx.$queryRaw<{ id: string }[]>`
          SELECT d.id FROM attendance_days d WHERE d.attendance_date < ${ymd(sevenYearsAgo)}::date
            AND NOT EXISTS (
              SELECT 1 FROM punches p WHERE p.attendance_day_id = d.id AND (p.selfie_key IS NOT NULL OR p.server_time >= ${sevenYearsAgo})
            )
          ORDER BY d.attendance_date, d.id LIMIT 500 FOR UPDATE OF d SKIP LOCKED`;
        const ids = oldDays.map((d) => d.id);
        const deletedPunches = await tx.punch.deleteMany({ where: { attendanceDayId: { in: ids } } });
        const deletedDays = await tx.attendanceDay.deleteMany({ where: { id: { in: ids } } });
        return { audit: auditCount, punches: deletedPunches.count, days: deletedDays.count };
      }, { timeout: 30_000 });
      audit += batch.audit;
      days += batch.days;
      punches += batch.punches;
      if (!batch.audit && !batch.days) break;
    }
    return { blocked, audit, days, punches };
  }

  /** Refresh tokens that expired more than 30 days ago are of no use to anyone. */
  async tokenCleanup(now = new Date()): Promise<number> {
    const { count } = await this.prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } } });
    if (count) this.logger.log(`refresh-token-cleanup removed ${count} token(s)`);
    return count;
  }
}
