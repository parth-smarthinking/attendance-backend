/**
 * Business date helpers. Times are stored in UTC; "dates" (attendance_date,
 * holiday_date, effective_from ...) are calendar dates in the business
 * timezone (Asia/Kolkata by default, BRD 6 / NFR-14).
 */
import { DateTime } from 'luxon';

/** YYYY-MM-DD of `instant` in `timeZone`. */
export function businessDateString(instant: Date, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}

export function isCalendarDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && DateTime.fromISO(value, { zone: 'utc' }).isValid;
}

/** A `Date` at UTC midnight for a YYYY-MM-DD string: the form Prisma uses for @db.Date. */
export function dateOnly(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}

/** YYYY-MM-DD of a @db.Date value (already UTC midnight). */
export function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(ymdStr: string, days: number): string {
  return DateTime.fromISO(ymdStr, { zone: 'utc' }).plus({ days }).toISODate()!;
}

/** 0 = Sunday ... 6 = Saturday (the BRD's week_off_days numbering). */
export function weekdayIndex(ymdStr: string): number {
  return DateTime.fromISO(ymdStr, { zone: 'utc' }).weekday % 7; // luxon: Mon=1..Sun=7
}

/** The instant at which wall-clock `ymd HH:mm[:ss]` happens in `timeZone`. */
export function zonedInstant(ymdStr: string, hhmm: string, timeZone: string): Date {
  const [h, m, s] = hhmm.split(':').map(Number);
  return DateTime.fromISO(ymdStr, { zone: timeZone }).set({ hour: h, minute: m, second: s ?? 0, millisecond: 0 }).toJSDate();
}

/** "HH:mm" -> a Date for a `@db.Time` column. */
export function toDbTime(hhmm: string): Date {
  return new Date(`1970-01-01T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}.000Z`);
}

/** `@db.Time` value -> "HH:mm". */
export function fromDbTime(d: Date): string {
  return d.toISOString().slice(11, 16);
}

/** Wall-clock "HH:mm" of `instant` in `timeZone`. */
export function wallClock(instant: Date, timeZone: string): string {
  return DateTime.fromJSDate(instant, { zone: timeZone }).toFormat('HH:mm');
}

export const minutesBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / 60_000);

export function monthRange(ym: string): { from: string; to: string; days: number } {
  const start = DateTime.fromISO(`${ym}-01`, { zone: 'utc' });
  return { from: start.toISODate()!, to: start.endOf('month').toISODate()!, days: start.daysInMonth! };
}

/** [from 00:00, day-after-to 00:00) in the business timezone, for filtering timestamptz columns by date range. */
export function dayBounds(fromYmd: string, toYmd: string, timeZone: string): { gte: Date; lt: Date } {
  return { gte: zonedInstant(fromYmd, '00:00', timeZone), lt: zonedInstant(addDays(toYmd, 1), '00:00', timeZone) };
}
