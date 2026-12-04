/**
 * Business date helpers. Times are stored in UTC; "dates" (attendance_date,
 * holiday_date, effective_from ...) are calendar dates in the business
 * timezone (Asia/Kolkata by default, BRD 6 / NFR-14).
 */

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

/** A `Date` at UTC midnight for a YYYY-MM-DD string: the form Prisma uses for @db.Date. */
export function dateOnly(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}
