import { Injectable } from '@nestjs/common';
import { Prisma, type AttendanceDay } from '../../../generated/prisma/client';
import { businessDateString, dateOnly, minutesBetween, ymd } from '../../../common/utils/time';
import { PrismaService } from '../../../infra/prisma/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import { isWeekOff, ShiftResolver, shiftTimes } from '../../shifts/shift-resolver.service';
import { computeDayStatus, type DayResult } from './status-engine';

type Tx = Prisma.TransactionClient;

/** The one place that creates attendance_days rows and (re)computes their status (STS-01..04). */
@Injectable()
export class AttendanceDayService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly shifts: ShiftResolver,
  ) {}

  timezone(): Promise<string> {
    return this.settings.get('timezone');
  }

  /** Business date "today" (or of `at`). */
  async businessDate(at = new Date()): Promise<string> {
    return businessDateString(at, await this.timezone());
  }

  /** Serialises everything that touches one user's attendance (double-tap, two phones, job vs. punch). */
  async lockUser(tx: Tx, userId: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${userId}))`);
  }

  /** Finds or creates the (user, date) row with the shift snapshot (shift start/end do not change if the shift is edited later). */
  async ensureDay(tx: Tx, userId: string, ymdStr: string): Promise<AttendanceDay> {
    const attendanceDate = dateOnly(ymdStr);
    const existing = await tx.attendanceDay.findUnique({ where: { userId_attendanceDate: { userId, attendanceDate } } });
    if (existing) return existing;

    const resolved = await this.shifts.forUserOnDate(userId, ymdStr, tx);
    const times = resolved ? shiftTimes(resolved.shift, ymdStr, await this.timezone()) : null;
    return tx.attendanceDay.create({
      data: {
        userId, attendanceDate, status: 'ABSENT',
        shiftId: resolved?.shift.id ?? null, shiftStartAt: times?.startAt ?? null, shiftEndAt: times?.endAt ?? null,
      },
    });
  }

  /** Holiday that applies to this user on this date: all-sites, or one of the user's sites. */
  async holidayFor(db: Pick<Tx, 'holiday' | 'userSite'>, userId: string, ymdStr: string): Promise<{ name: string } | null> {
    const sites = await db.userSite.findMany({ where: { userId }, select: { siteId: true } });
    const h = await db.holiday.findFirst({
      where: { holidayDate: dateOnly(ymdStr), company: { users: { some: { id: userId } } }, OR: [{ siteId: null }, { siteId: { in: sites.map((s) => s.siteId) } }] },
      select: { name: true },
    });
    return h;
  }

  /** Holidays that apply to this employee (company-wide or one of their sites) between two dates, inclusive. */
  async holidaysBetween(db: Pick<Tx, 'holiday' | 'userSite'>, userId: string, from: string, to: string) {
    const sites = await db.userSite.findMany({ where: { userId }, select: { siteId: true } });
    const rows = await db.holiday.findMany({
      where: { holidayDate: { gte: dateOnly(from), lte: dateOnly(to) }, company: { users: { some: { id: userId } } }, OR: [{ siteId: null }, { siteId: { in: sites.map((s) => s.siteId) } }] },
      orderBy: { holidayDate: 'asc' },
      select: { holidayDate: true, name: true, isOptional: true },
    });
    return rows.map((h) => ({ date: ymd(h.holidayDate), name: h.name, is_optional: h.isOptional }));
  }

  /**
   * Recomputes status + counters from the day's punches (STS-02). Manually
   * edited days are left alone unless `force` (the edit itself calls compute).
   * `closed` defaults to the row's own is_finalized flag.
   */
  async recompute(tx: Tx, dayId: string, opts: { closed?: boolean; force?: boolean } = {}): Promise<AttendanceDay> {
    const day = await tx.attendanceDay.findUniqueOrThrow({ where: { id: dayId }, include: { shift: true, leaveRequest: { select: { isHalfDay: true } } } });
    if (day.isManuallyEdited && !opts.force) return day;

    const date = ymd(day.attendanceDate);
    const [resolved, holiday] = await Promise.all([
      this.shifts.forUserOnDate(day.userId, date, tx),
      this.holidayFor(tx, day.userId, date),
    ]);
    const shift = resolved?.shift ?? day.shift;
    const breakMinutes = await this.breakMinutes(tx, day);
    const awayMinutes = await this.awayMinutes(tx, day);
    const result = computeDayStatus({
      isHoliday: !!holiday,
      // time checked out between sessions is not worked, like a break
      breakMinutes: breakMinutes + awayMinutes,
      isWeekOff: resolved ? isWeekOff(resolved.weekOffDays, date) : false,
      checkInAt: day.checkInAt, checkOutAt: day.checkOutAt, isAutoCheckout: day.isAutoCheckout,
      closed: opts.closed ?? day.isFinalized,
      shift: shift && { graceMin: shift.graceMin, halfDayMin: shift.halfDayMin, fullDayMin: shift.fullDayMin },
      shiftStartAt: day.shiftStartAt, shiftEndAt: day.shiftEndAt,
    });
    const approvedOvertimeMinutes = await this.updateOvertime(tx, day, result.overtimeMinutes);
    return tx.attendanceDay.update({ where: { id: dayId }, data: { ...dayData(result), breakMinutes, awayMinutes, approvedOvertimeMinutes, ...(day.leaveRequest && { status: day.leaveRequest.isHalfDay ? 'HALF_DAY' : 'ON_LEAVE' }) } });
  }
  private async updateOvertime(tx: Tx, day: AttendanceDay, minutes: number): Promise<number> {
    if (!day.checkOutAt) return 0;
    const threshold = await this.settings.get('overtime_min_threshold');
    const existing = await tx.overtimeRequest.findUnique({ where: { attendanceDayId: day.id } });
    const eligible = !day.isAutoCheckout && minutes > threshold;
    if (!eligible) {
      if (existing && existing.status !== 'CANCELLED') {
        await tx.overtimeRequest.update({ where: { id: existing.id }, data: { status: 'CANCELLED' } });
      }
      return 0;
    }
    if (existing && existing.status !== 'CANCELLED' && existing.overtimeMinutes === minutes) {
      return existing.status === 'APPROVED' ? existing.overtimeMinutes : 0;
    }
    await tx.overtimeRequest.upsert({
      where: { attendanceDayId: day.id },
      create: { attendanceDayId: day.id, userId: day.userId, overtimeMinutes: minutes },
      update: { overtimeMinutes: minutes, status: 'PENDING', approverId: null, approverRemark: null, decidedAt: null },
    });
    return 0;
  }

  /** Minutes between a check-out and the next check-in of the same day (several sessions a day). */
  private async awayMinutes(tx: Tx, day: AttendanceDay): Promise<number> {
    if (!day.checkInAt) return 0;
    const punches = await tx.punch.findMany({
      where: { attendanceDayId: day.id, punchType: { in: ['CHECK_IN', 'CHECK_OUT'] }, serverTime: { gte: day.checkInAt, ...(day.checkOutAt && { lte: day.checkOutAt }) } },
      select: { punchType: true, serverTime: true },
      orderBy: [{ serverTime: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    let out: Date | undefined, total = 0;
    for (const punch of punches) {
      if (punch.punchType === 'CHECK_OUT') out = punch.serverTime;
      else if (out) {
        total += Math.max(0, minutesBetween(out, punch.serverTime));
        out = undefined;
      }
    }
    return total;
  }

  private async breakMinutes(tx: Tx, day: AttendanceDay): Promise<number> {
    if (!day.checkInAt) return 0;
    const punches = await tx.punch.findMany({
      where: { attendanceDayId: day.id, punchType: { in: ['BREAK_OUT', 'BREAK_IN'] } },
      select: { punchType: true, serverTime: true },
      orderBy: [{ serverTime: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    let start: Date | undefined, total = 0;
    const close = (finish: Date) => {
      if (!start) return;
      const end = day.checkOutAt && day.checkOutAt < finish ? day.checkOutAt : finish;
      total += Math.max(0, minutesBetween(start < day.checkInAt! ? day.checkInAt! : start, end));
      start = undefined;
    };
    for (const punch of punches) {
      if (punch.punchType === 'BREAK_OUT') start ??= punch.serverTime;
      else close(punch.serverTime);
    }
    if (day.checkOutAt) close(day.checkOutAt);
    return total;
  }

}

export function dayData(r: DayResult): Prisma.AttendanceDayUpdateInput {
  return {
    status: r.status, workedMinutes: r.workedMinutes, lateMinutes: r.lateMinutes, earlyExitMinutes: r.earlyExitMinutes,
    overtimeMinutes: r.overtimeMinutes, isLate: r.isLate, isEarlyExit: r.isEarlyExit, workedOnOffDay: r.workedOnOffDay,
  };
}
