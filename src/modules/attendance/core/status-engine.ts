import type { AttendanceStatus } from '../../../generated/prisma/client';
import { minutesBetween } from '../../../common/utils/time';

/** Everything the BRD 5.3 rules need, with no database or clock inside (so it is unit-testable). */
export interface DayFacts {
  isHoliday: boolean;
  isWeekOff: boolean;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  /** closed by the auto-checkout job (ATT-10) */
  isAutoCheckout: boolean;
  breakMinutes?: number;
  /** the attendance day is over (daily-close ran) */
  closed: boolean;
  shift: { graceMin: number; halfDayMin: number; fullDayMin: number } | null;
  shiftStartAt: Date | null;
  shiftEndAt: Date | null;
}

export interface DayResult {
  status: AttendanceStatus;
  workedMinutes: number;
  lateMinutes: number;
  earlyExitMinutes: number;
  overtimeMinutes: number;
  isLate: boolean;
  isEarlyExit: boolean;
  workedOnOffDay: boolean;
}

const ZERO = { workedMinutes: 0, lateMinutes: 0, earlyExitMinutes: 0, overtimeMinutes: 0, isLate: false, isEarlyExit: false, workedOnOffDay: false };

/**
 * BRD 5.3, evaluated in order:
 *  1 holiday + no punch -> HOLIDAY      2 week off + no punch -> WEEK_OFF   3 no check-in -> ABSENT
 *  4 check-in, no check-out, day closed (or auto checkout) -> MISSED_CHECKOUT
 *  5 worked < half_day_min -> ABSENT    6 half <= worked < full -> HALF_DAY
 *  7 check-in after start + grace -> LATE (full day)            8 otherwise PRESENT
 * Punches on a holiday / week off keep the day PRESENT with worked_on_off_day (BRD 5.3 note).
 *
 * Choices where the BRD is silent (docs/assumptions.md):
 *  - late_minutes counts from shift start; is_late needs lateness beyond the grace period.
 *  - while a session is still open the day shows PRESENT, or LATE if late; worked time is final only at check-out.
 */
export function computeDayStatus(f: DayFacts): DayResult {
  if (!f.checkInAt) {
    return { ...ZERO, status: f.isHoliday ? 'HOLIDAY' : f.isWeekOff ? 'WEEK_OFF' : 'ABSENT' };
  }

  const offDay = f.isHoliday || f.isWeekOff;
  const grace = f.shift?.graceMin ?? 0;
  const lateMinutes = !offDay && f.shiftStartAt ? Math.max(0, minutesBetween(f.shiftStartAt, f.checkInAt)) : 0;
  const isLate = lateMinutes > grace;

  const base = { workedOnOffDay: offDay, lateMinutes: isLate ? lateMinutes : 0, isLate };

  // MISSED_CHECKOUT: auto check-out applied, or the day closed with the session still open.
  if (f.isAutoCheckout || (f.closed && !f.checkOutAt)) {
    const end = f.checkOutAt ?? f.shiftEndAt ?? f.checkInAt;
    return { ...ZERO, ...base, status: 'MISSED_CHECKOUT', workedMinutes: Math.max(0, minutesBetween(f.checkInAt, end) - (f.breakMinutes ?? 0)) };
  }

  if (!f.checkOutAt) {
    // open session (live)
    return { ...ZERO, ...base, status: offDay ? 'PRESENT' : isLate ? 'LATE' : 'PRESENT' };
  }

  const worked = Math.max(0, minutesBetween(f.checkInAt, f.checkOutAt) - (f.breakMinutes ?? 0));
  const earlyExit = !offDay && f.shiftEndAt ? Math.max(0, minutesBetween(f.checkOutAt, f.shiftEndAt)) : 0;
  const half = f.shift?.halfDayMin ?? 240;
  const full = f.shift?.fullDayMin ?? 480;
  const result = {
    ...ZERO, ...base, workedMinutes: worked, earlyExitMinutes: earlyExit, isEarlyExit: earlyExit > 0,
    overtimeMinutes: Math.max(0, worked - full),
  };

  if (offDay) return { ...result, status: 'PRESENT' };
  if (worked < half) return { ...result, status: 'ABSENT' };
  if (worked < full) return { ...result, status: 'HALF_DAY' };
  if (isLate) return { ...result, status: 'LATE' };
  return { ...result, status: 'PRESENT' };
}
