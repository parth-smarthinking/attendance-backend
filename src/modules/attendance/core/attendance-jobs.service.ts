import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { Prisma } from '../../../generated/prisma/client';
import { addDays, businessDateString, dateOnly, ymd } from '../../../common/utils/time';
import { PrismaService } from '../../../infra/prisma/prisma.service';
import { PushService, type PushMessage } from '../../../infra/push/push.service';
import { REDIS } from '../../../infra/redis/redis.module';
import { SettingsService } from '../../settings/settings.service';
import { datedShiftInclude, isWeekOff, resolveShiftAssignment, shiftTimes } from '../../shifts/shift-resolver.service';
import { AttendanceDayService } from './attendance-day.service';

/** Work done by the BullMQ jobs of BRD 7.9 (the worker process only schedules and calls these). */
@Injectable()
export class AttendanceJobsService {
  private readonly logger = new Logger(AttendanceJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly days: AttendanceDayService,
    private readonly settings: SettingsService,
    private readonly push: PushService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** ATT-10: close open sessions past shift end + auto_checkout_after_min. Returns how many were closed. */
  async autoCheckout(now = new Date()): Promise<number> {
    const after = await this.settings.get('auto_checkout_after_min');
    const open = await this.prisma.attendanceDay.findMany({
      where: { checkInAt: { not: null }, checkOutAt: null, shiftEndAt: { lte: new Date(now.getTime() - after * 60_000) } },
      select: { id: true, userId: true },
    });
    let closed = 0;
    for (const { id, userId } of open) {
      try {
        if (await this.closeOpenSession(id, userId, now)) closed++;
      } catch (err) {
        this.logger.error({ err, dayId: id }, 'auto-checkout failed for one day, continuing');
      }
    }
    if (closed) this.logger.log(`auto-checkout closed ${closed} session(s)`);
    return closed;
  }

  /**
   * STS-01: finalize every active tracked user's day once it is over. Catches up on the last 7
   * days, so a missed run or a night shift that was still running at 00:30 is picked up later.
   */
  async dailyClose(now = new Date()): Promise<{ finalized: number; created: number }> {
    const after = await this.settings.get('auto_checkout_after_min');
    const today = await this.days.businessDate(now);
    let finalized = 0;
    let created = 0;

    for (let back = 1; back <= 7; back++) {
      const date = addDays(today, -back);
      const done = new Set(
        (await this.prisma.attendanceDay.findMany({ where: { attendanceDate: dateOnly(date), isFinalized: true }, select: { userId: true } })).map((d) => d.userId),
      );
      const users = await this.prisma.user.findMany({
        where: {
          status: 'ACTIVE', deletedAt: null, isAttendanceTracked: true,
          OR: [{ dateOfJoining: null }, { dateOfJoining: { lte: dateOnly(date) } }],
          id: { notIn: [...done] },
        },
        select: { id: true },
      });
      for (const { id: userId } of users) {
        try {
          const result = await this.finalizeDay(userId, date, after, now);
          if (result === 'created') created++;
          if (result !== 'skipped') finalized++;
        } catch (err) {
          this.logger.error({ err, userId, date }, 'daily-close failed for one user, continuing');
        }
      }
    }
    this.logger.log(`daily-close finalized ${finalized} day(s), created ${created}`);
    return { finalized, created };
  }

  private async finalizeDay(userId: string, date: string, afterMin: number, now: Date): Promise<'created' | 'updated' | 'skipped'> {
    return this.prisma.$transaction(async (tx) => {
      await this.days.lockUser(tx, userId);
      const existed = await tx.attendanceDay.findUnique({ where: { userId_attendanceDate: { userId, attendanceDate: dateOnly(date) } } });

      const day = existed ?? (await this.days.ensureDay(tx, userId, date));
      // not over yet (e.g. a night shift still running): leave for a later run
      const grace = day.checkInAt && !day.checkOutAt ? afterMin * 60_000 : 0;
      if (day.shiftEndAt && day.shiftEndAt.getTime() + grace > now.getTime()) {
        if (!existed) await tx.attendanceDay.delete({ where: { id: day.id } });
        return 'skipped';
      }
      if (day.checkInAt && !day.checkOutAt) await this.applyAutoCheckout(tx, day.id);

      await tx.attendanceDay.update({ where: { id: day.id }, data: { isFinalized: true } });
      await this.days.recompute(tx, day.id, { closed: true });
      return existed ? 'updated' : 'created';
    });
  }

  private async closeOpenSession(dayId: string, userId: string, now: Date): Promise<boolean> {
    const today = await this.days.businessDate(now);
    return this.prisma.$transaction(async (tx) => {
      await this.days.lockUser(tx, userId);
      const day = await tx.attendanceDay.findUnique({ where: { id: dayId } });
      if (!day || !day.checkInAt || day.checkOutAt) return false;
      await this.applyAutoCheckout(tx, dayId);
      await tx.attendanceDay.update({ where: { id: dayId }, data: { isFinalized: ymd(day.attendanceDate) < today } });
      await this.days.recompute(tx, dayId, { closed: true, force: true });
      return true;
    });
  }

  /**
   * Adds the AUTO check-out punch. Its time is the shift end (worked time counts up to shift end,
   * BRD 5.3 rule 4), never earlier than the check-in. The day is flagged for review (is_auto_checkout).
   */
  private async applyAutoCheckout(tx: Prisma.TransactionClient, dayId: string): Promise<void> {
    const day = await tx.attendanceDay.findUniqueOrThrow({ where: { id: dayId } });
    const inAt = day.checkInAt!;
    const outAt = day.shiftEndAt && day.shiftEndAt > inAt ? day.shiftEndAt : inAt;
    const punch = await tx.punch.create({
      data: {
        userId: day.userId, attendanceDayId: day.id, punchType: 'CHECK_OUT', source: 'AUTO', serverTime: outAt,
        siteId: day.checkInSiteId, createdBy: null,
      },
    });
    await tx.attendanceDay.update({
      where: { id: dayId },
      data: { checkOutPunchId: punch.id, checkOutAt: outAt, checkOutSiteId: day.checkInSiteId, isAutoCheckout: true },
    });
  }

  // ------------------------------------------------------- reminders (HIS-04) ---

  /** 15 minutes before shift start: remind users who have not checked in. Once per user per day. */
  async shiftReminders(now = new Date()): Promise<number> {
    const tz = await this.days.timezone();
    const date = await this.days.businessDate(now);
    const rows = await this.prisma.userShift.findMany({
      where: {
        effectiveFrom: { lte: dateOnly(date) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dateOnly(date) } }],
        user: { status: 'ACTIVE', deletedAt: null, isAttendanceTracked: true, devices: { some: { status: 'APPROVED', pushToken: { not: null } } } },
      },
      include: { ...datedShiftInclude(dateOnly(date)), user: { select: { id: true, fullName: true, devices: { where: { status: 'APPROVED', pushToken: { not: null } }, select: { pushToken: true } } } } },
    });
    const soon = rows.map((row) => ({ ...row, resolved: resolveShiftAssignment(row) })).filter((r) => {
      const { startAt } = shiftTimes(r.resolved.shift, date, tz);
      const ms = startAt.getTime() - now.getTime();
      return ms > 0 && ms <= 15 * 60_000 && !isWeekOff(r.resolved.weekOffDays, date);
    });
    if (!soon.length) return 0;

    const checkedIn = new Set(
      (await this.prisma.attendanceDay.findMany({ where: { attendanceDate: dateOnly(date), userId: { in: soon.map((s) => s.userId) }, checkInAt: { not: null } }, select: { userId: true } })).map((d) => d.userId),
    );
    const messages: { key: string; message: PushMessage }[] = [];
    for (const r of soon) {
      if (checkedIn.has(r.userId)) continue;
      const key = `reminder:shift:${r.userId}:${date}`;
      const holiday = await this.days.holidayFor(this.prisma, r.userId, date);
      if (holiday || await this.alreadySent(key)) continue;
      for (const d of r.user.devices) {
        messages.push({ key, message: { to: d.pushToken!, title: 'Shift starts soon', body: `Your ${r.resolved.shift.name} shift starts at ${shiftTimes(r.resolved.shift, date, tz).startAt.toLocaleTimeString('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' })}. Remember to check in.`, data: { type: 'SHIFT_REMINDER' } } });
      }
    }
    return this.sendReminders(messages);
  }

  /** Shift end + 15 min and still checked in: remind to check out. Once per day. */
  async missedCheckoutReminders(now = new Date()): Promise<number> {
    const open = await this.prisma.attendanceDay.findMany({
      where: {
        checkInAt: { not: null }, checkOutAt: null,
        shiftEndAt: { lte: new Date(now.getTime() - 15 * 60_000), gte: new Date(now.getTime() - 8 * 3_600_000) },
        user: { status: 'ACTIVE', devices: { some: { status: 'APPROVED', pushToken: { not: null } } } },
      },
      select: { id: true, user: { select: { devices: { where: { status: 'APPROVED', pushToken: { not: null } }, select: { pushToken: true } } } } },
    });
    const messages: { key: string; message: PushMessage }[] = [];
    for (const d of open) {
      const key = `reminder:checkout:${d.id}`;
      if (await this.alreadySent(key)) continue;
      for (const dev of d.user.devices) {
        messages.push({ key, message: { to: dev.pushToken!, title: 'Missed check-out?', body: 'Your shift has ended and you are still checked in. Please check out.', data: { type: 'MISSED_CHECKOUT_REMINDER' } } });
      }
    }
    return this.sendReminders(messages);
  }

  /**
   * NTF-01 (push): each morning, tell every manager who of their team was absent yesterday. Uses the ABSENT days
   * written by the 00:30 daily close. One notification per manager per day; delivered by the alert-delivery job.
   */
  async teamAbsenceSummary(now = new Date()): Promise<number> {
    const tz = await this.settings.get('timezone');
    const yesterday = addDays(businessDateString(now, tz), -1);
    const absent = await this.prisma.attendanceDay.findMany({
      where: { attendanceDate: dateOnly(yesterday), status: 'ABSENT', user: { deletedAt: null, status: 'ACTIVE', managerId: { not: null } } },
      select: { user: { select: { fullName: true, managerId: true } } },
      orderBy: { user: { fullName: 'asc' } },
    });
    const byManager = new Map<string, string[]>();
    for (const { user } of absent) byManager.set(user.managerId!, [...(byManager.get(user.managerId!) ?? []), user.fullName]);
    let created = 0;
    for (const [managerId, names] of byManager) {
      const manager = await this.prisma.user.findFirst({ where: { id: managerId, deletedAt: null, status: 'ACTIVE' }, select: { id: true } });
      if (!manager) continue;
      const already = await this.prisma.notification.count({ where: { userId: managerId, type: 'TEAM_ABSENT', data: { path: ['date'], equals: yesterday } } });
      if (already) continue;
      const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
      await this.prisma.notification.create({ data: {
        userId: managerId, type: 'TEAM_ABSENT', title: 'Team absence yesterday',
        body: `${names.length} of your team ${names.length === 1 ? 'was' : 'were'} absent: ${shown}.`,
        data: { date: yesterday, count: names.length },
      } });
      created++;
    }
    return created;
  }

  private async sendReminders(pending: { key: string; message: PushMessage }[]): Promise<number> {
    if (!pending.length) return 0;
    const retry = await this.push.send(pending.map(({ message }) => message));
    const updates = this.redis.multi();
    for (const { key, message } of pending) {
      if (retry.has(message.to)) updates.del(key);
      else updates.set(key, '1', 'EX', 2 * 24 * 3600);
    }
    await updates.exec();
    if (retry.size) throw new Error(`Retrying ${retry.size} reminders after temporary Expo errors`);
    return pending.length;
  }

  private async alreadySent(key: string): Promise<boolean> {
    return (await this.redis.set(key, '1', 'EX', 120, 'NX')) === null;
  }
}
