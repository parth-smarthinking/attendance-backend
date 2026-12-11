import { Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { businessDateString, dateOnly, dayBounds } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import type { AnalyticsQuery } from './analytics.dto';

/** At most about 13 calendar months in one request. */
const MAX_DAYS = 400;

const ATTENDED = Prisma.sql`d.status IN ('PRESENT', 'LATE', 'MISSED_CHECKOUT')`;
/** Days the person was expected to work: everything except week off, holiday and approved leave. */
const WORKING = Prisma.sql`d.status NOT IN ('WEEK_OFF', 'HOLIDAY', 'ON_LEAVE')`;

type Totals = { attended: number; working: number; present_days: number; late: number };
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
const rates = (t: Totals) => ({
  attendance_pct: pct(t.attended, t.working),
  late_pct: pct(t.late, t.present_days),
  late_count: t.late,
  working_days: t.working,
  attended_days: t.attended,
});

/**
 * ANL-01 / BRD 10.3 GET /analytics/overview: attendance %, late trend, blocked-attempt trend and a department
 * comparison, default the last 12 months. Managers see only their team.
 *
 * attendance % = (present + late + missed check-out + half day x 0.5) / working days (week off, holiday, leave excluded)
 * late %       = days flagged late / days attended
 */
@Injectable()
export class AnalyticsService {
  constructor(private readonly db: PrismaService, private readonly scope: AccessScopeService, private readonly settings: SettingsService) {}

  async overview(actor: AuthUser, q: AnalyticsQuery) {
    const tz = await this.settings.get('timezone');
    const today = businessDateString(new Date(), tz);
    const to = q.to ?? today;
    const from = q.from ?? DateTime.fromISO(to).minus({ months: 11 }).startOf('month').toISODate()!;
    if (from > to) throw new AppException('VALIDATION_ERROR', 'from must not be after to', { fields: ['from', 'to'] });
    if ((dateOnly(to).getTime() - dateOnly(from).getTime()) / 86_400_000 > MAX_DAYS) {
      throw new AppException('VALIDATION_ERROR', `The date range can span at most ${MAX_DAYS} days`, { fields: ['from', 'to'] });
    }

    const visible = await this.scope.visibleUserIds(actor);
    const people = Prisma.sql`SELECT u.id FROM users u WHERE u.company_id = ${actor.companyId}::uuid
      ${visible ? Prisma.sql`AND u.id = ANY(${visible}::uuid[])` : Prisma.empty}
      ${q.department_id ? Prisma.sql`AND u.department_id = ${q.department_id}::uuid` : Prisma.empty}
      ${q.site_id ? Prisma.sql`AND EXISTS (SELECT 1 FROM user_sites us WHERE us.user_id = u.id AND us.site_id = ${q.site_id}::uuid)` : Prisma.empty}`;
    const range = Prisma.sql`d.attendance_date BETWEEN ${dateOnly(from)}::date AND ${dateOnly(to)}::date`;
    const totals = Prisma.sql`
      (count(*) FILTER (WHERE ${ATTENDED}) + 0.5 * count(*) FILTER (WHERE d.status = 'HALF_DAY'))::float8 AS attended,
      count(*) FILTER (WHERE ${WORKING})::int AS working,
      count(*) FILTER (WHERE ${ATTENDED} OR d.status = 'HALF_DAY')::int AS present_days,
      count(*) FILTER (WHERE d.is_late AND (${ATTENDED} OR d.status = 'HALF_DAY'))::int AS late`;
    const blockedWindow = dayBounds(from, to, tz);
    const blockedWhere = Prisma.sql`b.server_time >= ${blockedWindow.gte} AND b.server_time < ${blockedWindow.lt}
      AND b.company_id = ${actor.companyId}::uuid
      AND ${visible || q.department_id || q.site_id ? Prisma.sql`b.user_id IN (${people})` : Prisma.sql`TRUE`}`;

    const [summary, monthly, departments, blockedMonthly, blockedReasons] = await Promise.all([
      this.db.$queryRaw<(Totals & { employees: number })[]>`
        SELECT ${totals}, count(DISTINCT d.user_id)::int AS employees
        FROM attendance_days d WHERE ${range} AND d.user_id IN (${people})`,
      this.db.$queryRaw<(Totals & { month: string })[]>`
        SELECT to_char(d.attendance_date, 'YYYY-MM') AS month, ${totals}
        FROM attendance_days d WHERE ${range} AND d.user_id IN (${people})
        GROUP BY 1 ORDER BY 1`,
      this.db.$queryRaw<(Totals & { department_id: string | null; department: string | null; employees: number })[]>`
        SELECT dep.id::text AS department_id, dep.name AS department, count(DISTINCT d.user_id)::int AS employees, ${totals}
        FROM attendance_days d JOIN users u ON u.id = d.user_id LEFT JOIN departments dep ON dep.id = u.department_id
        WHERE ${range} AND d.user_id IN (${people})
        GROUP BY dep.id, dep.name ORDER BY dep.name NULLS LAST`,
      this.db.$queryRaw<{ month: string; count: number }[]>`
        SELECT to_char(b.server_time AT TIME ZONE ${tz}, 'YYYY-MM') AS month, count(*)::int AS count
        FROM blocked_attempts b WHERE ${blockedWhere} GROUP BY 1 ORDER BY 1`,
      this.db.$queryRaw<{ reason: string; count: number }[]>`
        SELECT b.reason::text AS reason, count(*)::int AS count
        FROM blocked_attempts b WHERE ${blockedWhere} GROUP BY 1 ORDER BY 2 DESC, 1`,
    ]);

    const byMonth = new Map(monthly.map((m) => [m.month, m]));
    const blockedByMonth = new Map(blockedMonthly.map((m) => [m.month, m.count]));
    const months: string[] = [];
    for (let m = DateTime.fromISO(from).startOf('month'); m.toISODate()! <= to; m = m.plus({ months: 1 })) months.push(m.toFormat('yyyy-LL'));
    const empty: Totals = { attended: 0, working: 0, present_days: 0, late: 0 };
    const s = summary[0] ?? { ...empty, employees: 0 };

    return { data: {
      from, to,
      summary: { ...rates(s), employees: s.employees, blocked_attempts: blockedReasons.reduce((a, r) => a + r.count, 0) },
      monthly: months.map((month) => ({ month, ...rates(byMonth.get(month) ?? empty), blocked_attempts: blockedByMonth.get(month) ?? 0 })),
      departments: departments.map((d) => ({ department_id: d.department_id, department: d.department ?? 'No department', employees: d.employees, ...rates(d) })),
      blocked_by_reason: blockedReasons,
    } };
  }
}
