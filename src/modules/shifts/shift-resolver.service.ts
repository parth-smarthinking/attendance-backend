import { Injectable } from '@nestjs/common';
import type { Shift, ShiftRevision } from '../../generated/prisma/client';
import { dateOnly, fromDbTime, zonedInstant, addDays, weekdayIndex } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';

type Db = Pick<PrismaService, 'userShift'>;

export interface ResolvedShift {
  userShiftId: string;
  shift: Shift;
  /** week-off weekdays that apply to this user (per-user override wins, SHF-04) */
  weekOffDays: number[];
}

export interface ShiftTimes {
  startAt: Date;
  endAt: Date;
}

/**
 * Which shift applies to a user on a business date (SHF-03), and the concrete
 * start/end instants of that shift for that date. Night shifts end on the next
 * calendar day but belong to the date they started (ATT-07).
 */
@Injectable()
export class ShiftResolver {
  constructor(private readonly prisma: PrismaService) {}

  async checkInWindow(userId: string, today: string, now: Date, timezone: string, earlyMinutes: number, db: Db = this.prisma) {
    let nearest: { from: Date; to: Date } | undefined;
    for (const date of [today, addDays(today, -1), addDays(today, 1)]) {
      const resolved = await this.forUserOnDate(userId, date, db);
      if (!resolved) continue;
      const { startAt, endAt } = shiftTimes(resolved.shift, date, timezone);
      const from = new Date(startAt.getTime() - (resolved.shift.earlyCheckinMin ?? earlyMinutes) * 60_000);
      nearest ??= { from, to: endAt };
      if (now >= from && now <= endAt) return { active: { date, resolved }, nearest };
    }
    return { active: null, nearest };
  }

  async forUserOnDate(userId: string, ymd: string, db: Db = this.prisma): Promise<ResolvedShift | null> {
    const date = dateOnly(ymd);
    const row = await db.userShift.findFirst({
      where: { userId, effectiveFrom: { lte: date }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }] },
      include: datedShiftInclude(date),
      orderBy: { effectiveFrom: 'desc' },
    });
    if (!row) return null;
    return resolveShiftAssignment(row);
  }
}

export function datedShiftInclude(date: Date) {
  return {
    shift: { include: { revisions: { where: { effectiveFrom: { lte: date } }, orderBy: { effectiveFrom: 'desc' as const }, take: 1 } } },
  };
}

export function resolveShiftAssignment(row: {
  id: string;
  shift: Shift & { revisions: ShiftRevision[] };
  hasWeekOffOverride: boolean;
  weekOffOverride: number[];
}): ResolvedShift {
  const { revisions: [revision], ...base } = row.shift;
  const shift = revision ? { ...base, ...revision } : base;
  return {
    userShiftId: row.id,
    shift,
    weekOffDays: row.hasWeekOffOverride ? row.weekOffOverride : shift.weekOffDays,
  };
}

export function shiftTimes(shift: Pick<Shift, 'startTime' | 'endTime' | 'isNightShift'>, ymd: string, tz: string): ShiftTimes {
  const startAt = zonedInstant(ymd, fromDbTime(shift.startTime), tz);
  const endAt = zonedInstant(shift.isNightShift ? addDays(ymd, 1) : ymd, fromDbTime(shift.endTime), tz);
  return { startAt, endAt };
}

export const isWeekOff = (weekOffDays: number[], ymd: string) => weekOffDays.includes(weekdayIndex(ymd));
