import { Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { Prisma, type BlockReason } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { dateOnly, dayBounds, monthRange, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { PhaseTwoReportsService } from './phase-two-reports.service';
import { orderReport, type ReportColumn, type ReportFilters, type ReportResult, type ReportRow, type ReportType } from './report-types';

const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;
const MAX_DAYS = 366;

/** Muster letters (W15). */
const LETTER: Record<string, string> = { PRESENT: 'P', LATE: 'L', HALF_DAY: 'H', ABSENT: 'A', MISSED_CHECKOUT: 'M', WEEK_OFF: 'W', HOLIDAY: 'HO', ON_LEAVE: 'LV' };

/**
 * The six Phase 1 reports (RPT-01..06) with exactly the columns of BRD 8.2 W15.
 * Every query goes through AccessScopeService, so a Manager's reports only ever contain their team.
 * `limit` caps row-based reports (used to detect "bigger than 5,000 rows" without loading everything).
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: AccessScopeService,
    private readonly days: AttendanceDayService,
    private readonly workflows: PhaseTwoReportsService,
  ) {}

  async run(type: ReportType, actor: AuthUser, f: ReportFilters, limit?: number): Promise<ReportResult> {
    const previewLimit = f.search || f.sort ? undefined : limit;
    const tasks = {
      daily: () => this.daily(actor, f, previewLimit),
      muster: () => this.muster(actor, f),
      late: () => this.late(actor, f),
      blocked: () => this.blocked(actor, f, previewLimit),
      punch_audit: () => this.punchAudit(actor, f, previewLimit),
      payroll: () => this.payroll(actor, f),
      leave_register: () => this.workflows.leaveRegister(actor, f, this.range(f), previewLimit),
      leave_balance: () => this.workflows.leaveBalance(actor, f, previewLimit),
      regularization: () => this.workflows.regularization(actor, f, this.range(f), previewLimit),
      overtime: () => this.workflows.overtime(actor, f, this.range(f), previewLimit),
      alerts: () => this.workflows.alerts(actor, f, this.range(f), previewLimit),
    };
    const report = orderReport(await tasks[type](), f);
    return limit === undefined ? report : { ...report, rows: report.rows.slice(0, limit) };
  }

  // --------------------------------------------------------------- RPT-01 daily --

  private async daily(actor: AuthUser, f: ReportFilters, limit?: number): Promise<ReportResult> {
    const tz = await this.days.timezone();
    const date = f.date ?? (await this.days.businessDate());
    const rows = await this.prisma.attendanceDay.findMany({
      where: {
        attendanceDate: dateOnly(date),
        ...(f.site_id && { OR: [{ checkInSiteId: f.site_id }, { checkOutSiteId: f.site_id }, { user: { siteAssignments: { some: { siteId: f.site_id } } } }] }),
        user: { AND: [this.scope.userWhere(actor), { ...(f.department_id && { departmentId: f.department_id }) }] },
      },
      include: { user: { select: { employeeCode: true, fullName: true, department: { select: { name: true } } } }, shift: { select: { name: true } }, checkInSite: { select: { name: true } }, checkOutSite: { select: { name: true } } },
      orderBy: { user: { employeeCode: 'asc' } },
      take: limit,
    });
    return {
      title: `Daily attendance ${date}`,
      columns: cols([['date', 'Date', 11], ['emp_code', 'Emp code', 10], ['name', 'Name', 20], ['department', 'Department', 15], ['shift', 'Shift', 12], ['in_time', 'In time', 8], ['in_site', 'In site', 14], ['out_time', 'Out time', 8], ['out_site', 'Out site', 14], ['worked_hrs', 'Worked hrs', 9], ['late_min', 'Late min', 8], ['early_exit_min', 'Early exit min', 9], ['status', 'Status', 14], ['remarks', 'Remarks', 24]]),
      rows: rows.map((r) => ({
        date: ymd(r.attendanceDate), emp_code: r.user.employeeCode, name: r.user.fullName, department: r.user.department?.name ?? '', shift: r.shift?.name ?? '',
        in_time: clock(r.checkInAt, tz), in_site: r.checkInSite?.name ?? '', out_time: clock(r.checkOutAt, tz), out_site: r.checkOutSite?.name ?? '',
        worked_hrs: hours(r.workedMinutes), late_min: r.lateMinutes, early_exit_min: r.earlyExitMinutes, status: r.status, remarks: r.remarks ?? '',
      })),
    };
  }

  // --------------------------------------------------------------- RPT-02 muster --

  private async muster(actor: AuthUser, f: ReportFilters): Promise<ReportResult> {
    const month = requireMonth(f);
    const { from, to, days: n } = monthRange(month);
    const { users, byUser } = await this.monthData(actor, f, from, to);
    const dayCols: ReportColumn[] = Array.from({ length: n }, (_, i) => ({ key: `d${i + 1}`, header: String(i + 1), width: 3 }));
    const rows: ReportRow[] = users.map((u) => {
      const mine = byUser.get(u.id) ?? [];
      const row: ReportRow = { emp_code: u.employeeCode, name: u.fullName, department: u.department?.name ?? '' };
      for (let d = 1; d <= n; d++) {
        const day = mine.find((x) => x.attendanceDate.getUTCDate() === d);
        row[`d${d}`] = day ? (LETTER[day.status] ?? '') : '';
      }
      const s = summarise(mine);
      return { ...row, present: s.present, late: s.late, half_day: s.halfDay, absent: s.absent, week_off: s.weekOff, holiday: s.holiday, total_hours: hours(s.minutes) };
    });
    return {
      title: `Monthly muster ${month}`,
      columns: [...cols([['emp_code', 'Emp code', 10], ['name', 'Name', 20], ['department', 'Department', 14]]), ...dayCols, ...cols([['present', 'Present', 7], ['late', 'Late', 5], ['half_day', 'Half day', 7], ['absent', 'Absent', 7], ['week_off', 'Week off', 7], ['holiday', 'Holiday', 7], ['total_hours', 'Total hours', 8]])],
      rows,
    };
  }

  // ----------------------------------------------------------------- RPT-03 late --

  private async late(actor: AuthUser, f: ReportFilters): Promise<ReportResult> {
    const { from, to } = this.range(f);
    const rows = await this.prisma.attendanceDay.findMany({
      where: { attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) }, isLate: true, user: { AND: [this.scope.userWhere(actor), { ...(f.department_id && { departmentId: f.department_id }) }] } },
      select: { userId: true, attendanceDate: true, lateMinutes: true, user: { select: { employeeCode: true, fullName: true, department: { select: { name: true } } } } },
      orderBy: { attendanceDate: 'asc' },
    });
    const by = new Map<string, typeof rows>();
    for (const r of rows) by.set(r.userId, [...(by.get(r.userId) ?? []), r]);
    const out: ReportRow[] = [...by.values()]
      .map((list) => {
        const total = list.reduce((a, r) => a + r.lateMinutes, 0);
        return {
          emp_code: list[0].user.employeeCode, name: list[0].user.fullName, department: list[0].user.department?.name ?? '',
          late_days: list.length, total_late_min: total, avg_late_min: Math.round((total / list.length) * 10) / 10,
          dates: list.map((r) => DateTime.fromJSDate(r.attendanceDate, { zone: 'utc' }).toFormat('dd-LLL')).join(', '),
        };
      })
      .sort((a, b) => Number(b.late_days) - Number(a.late_days) || String(a.emp_code).localeCompare(String(b.emp_code)));
    return {
      title: `Late comers ${from} to ${to}`,
      columns: cols([['emp_code', 'Emp code', 10], ['name', 'Name', 20], ['department', 'Department', 14], ['late_days', 'Late days count', 9], ['total_late_min', 'Total late min', 9], ['avg_late_min', 'Average late min', 9], ['dates', 'Dates', 40]]),
      rows: out,
    };
  }

  // ------------------------------------------------------------- RPT-04 blocked --

  private async blocked(actor: AuthUser, f: ReportFilters, limit?: number): Promise<ReportResult> {
    const { from, to } = this.range(f);
    const tz = await this.days.timezone();
    const rows = await this.prisma.blockedAttempt.findMany({
      where: {
        serverTime: dayBounds(from, to, tz),
        ...(f.reason?.length && { reason: { in: f.reason as BlockReason[] } }),
        ...(f.site_id && { nearestSiteId: f.site_id }),
        user: { AND: [this.scope.userWhere(actor), { ...(f.user_id && { id: f.user_id }), ...(f.department_id && { departmentId: f.department_id }) }] },
      },
      include: { user: { select: { employeeCode: true, fullName: true } }, nearestSite: { select: { name: true } }, device: { select: { model: true, platform: true } } },
      orderBy: { serverTime: 'desc' },
      take: limit,
    });
    return {
      title: `Blocked attempts ${from} to ${to}`,
      columns: cols([['time', 'Time', 16], ['emp_code', 'Emp code', 10], ['name', 'Name', 20], ['attempt', 'Attempt', 10], ['reason', 'Reason', 20], ['nearest_site', 'Nearest site', 14], ['distance_m', 'Distance m', 9], ['accuracy_m', 'Accuracy m', 9], ['lat', 'Lat', 10], ['lng', 'Lng', 10], ['device', 'Device', 16], ['source', 'Source', 8]]),
      rows: rows.map((r) => ({
        time: stamp(r.serverTime, tz), emp_code: r.user.employeeCode, name: r.user.fullName, attempt: r.attemptType, reason: r.reason, nearest_site: r.nearestSite?.name ?? '',
        distance_m: num(r.distanceFromSiteM), accuracy_m: num(r.accuracyM), lat: num(r.latitude), lng: num(r.longitude),
        device: r.device ? `${r.device.model ?? ''} ${r.device.platform}`.trim() : (r.deviceUid ?? ''), source: r.source,
      })),
    };
  }

  // -------------------------------------------------------- RPT-05 punch audit --

  private async punchAudit(actor: AuthUser, f: ReportFilters, limit?: number): Promise<ReportResult> {
    const { from, to } = this.range(f);
    const tz = await this.days.timezone();
    const rows = await this.prisma.punch.findMany({
      where: { serverTime: dayBounds(from, to, tz), ...(f.site_id && { siteId: f.site_id }), user: { AND: [this.scope.userWhere(actor), { ...(f.user_id && { id: f.user_id }), ...(f.department_id && { departmentId: f.department_id }) }] } },
      include: { user: { select: { employeeCode: true, fullName: true } }, site: { select: { name: true } }, device: { select: { model: true } } },
      orderBy: { serverTime: 'asc' },
      take: limit,
    });
    return {
      title: `Punch audit ${from} to ${to}`,
      columns: cols([['time', 'Time', 16], ['emp_code', 'Emp code', 10], ['name', 'Name', 20], ['type', 'Type', 10], ['source', 'Source', 8], ['site', 'Site', 14], ['lat', 'Lat', 10], ['lng', 'Lng', 10], ['accuracy_m', 'Accuracy m', 9], ['distance_m', 'Distance m', 9], ['device_model', 'Device model', 14], ['device_time', 'Device time', 16], ['mismatch', 'Mismatch', 8], ['review', 'Review status', 10]]),
      rows: rows.map((r) => ({
        time: stamp(r.serverTime, tz), emp_code: r.user.employeeCode, name: r.user.fullName, type: r.punchType, source: r.source, site: r.site?.name ?? '',
        lat: num(r.latitude), lng: num(r.longitude), accuracy_m: num(r.accuracyM), distance_m: num(r.distanceFromSiteM), device_model: r.device?.model ?? '',
        device_time: r.deviceTime ? stamp(r.deviceTime, tz) : '', mismatch: r.timeMismatch ? 'Yes' : 'No', review: r.reviewStatus,
      })),
    };
  }

  // ------------------------------------------------------------ RPT-06 payroll --

  private async payroll(actor: AuthUser, f: ReportFilters): Promise<ReportResult> {
    const month = requireMonth(f);
    const { from, to, days: n } = monthRange(month);
    const { users, byUser } = await this.monthData(actor, f, from, to);
    return {
      title: `Payroll summary ${month}`,
      columns: cols([['emp_code', 'Emp code', 10], ['name', 'Name', 20], ['department', 'Department', 14], ['month_days', 'Month days', 8], ['working_days', 'Working days', 9], ['present', 'Present', 8], ['late', 'Late', 6], ['half_day', 'Half day', 8], ['absent', 'Absent', 7], ['week_off', 'Week off', 8], ['holiday', 'Holiday', 8], ['payable_days', 'Payable days', 9], ['total_hours', 'Total hours', 9], ['late_count', 'Late count', 9], ['paid_leave', 'Paid leave', 9], ['unpaid_leave', 'Unpaid leave', 9], ['approved_ot_hours', 'Approved OT hours', 12]]),
      rows: users.map((u) => {
        const days = byUser.get(u.id) ?? [];
        const s = summarise(days);
        let paid = 0, unpaid = 0, missingHalf = 0, approvedOt = 0;
        for (const day of days) {
          approvedOt += day.approvedOvertimeMinutes;
          if (day.leaveRequest?.status !== 'APPROVED') continue;
          const units = day.leaveRequest.isHalfDay ? 0.5 : 1;
          if (day.leaveRequest.leaveType.isPaid) paid += units;
          else unpaid += units;
          if (day.status === 'HALF_DAY' && day.leaveRequest.isHalfDay && !day.checkInAt) missingHalf += 0.5;
        }
        // Payable = Present + Late + (Half day x 0.5) + Week off + Holiday + Missed checkout (BRD W15; missed checkout is counted inside `present`)
        const payable = s.present + s.late + s.halfDay * 0.5 + s.weekOff + s.holiday + paid - missingHalf;
        return {
          emp_code: u.employeeCode, name: u.fullName, department: u.department?.name ?? '', month_days: n, working_days: n - s.weekOff - s.holiday,
          present: s.present, late: s.late, half_day: s.halfDay, absent: s.absent, week_off: s.weekOff, holiday: s.holiday,
          payable_days: Math.round(payable * 10) / 10, total_hours: hours(s.minutes), late_count: s.lateFlagged,
          paid_leave: paid, unpaid_leave: unpaid, approved_ot_hours: hours(approvedOt),
        };
      }),
    };
  }

  // ------------------------------------------------------------------- helpers --

  private async monthData(actor: AuthUser, f: ReportFilters, from: string, to: string) {
    const users = await this.prisma.user.findMany({
      where: {
        AND: [this.scope.userWhere(actor), {
          isAttendanceTracked: true,
          ...(f.department_id && { departmentId: f.department_id }),
          ...(f.site_id && { siteAssignments: { some: { siteId: f.site_id } } }),
          // active people, plus anyone who left but still has rows in the month
          OR: [{ status: 'ACTIVE' }, { attendanceDays: { some: { attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) } } } }],
        }],
      },
      select: { id: true, employeeCode: true, fullName: true, department: { select: { name: true } } },
      orderBy: { employeeCode: 'asc' },
    });
    const days = await this.prisma.attendanceDay.findMany({
      where: { userId: { in: users.map((u) => u.id) }, attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) } },
      select: { userId: true, attendanceDate: true, status: true, workedMinutes: true, isLate: true, checkInAt: true, approvedOvertimeMinutes: true,
        leaveRequest: { select: { status: true, isHalfDay: true, leaveType: { select: { isPaid: true } } } } },
    });
    const byUser = new Map<string, typeof days>();
    for (const d of days) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);
    return { users, byUser };
  }

  private range(f: ReportFilters): { from: string; to: string } {
    if (!f.from || !f.to) throw new AppException('VALIDATION_ERROR', 'from and to are required (YYYY-MM-DD)', { fields: ['from', 'to'] });
    if (f.from > f.to) throw new AppException('VALIDATION_ERROR', 'from must not be after to', { fields: ['from', 'to'] });
    if ((dateOnly(f.to).getTime() - dateOnly(f.from).getTime()) / 86_400_000 > MAX_DAYS) {
      throw new AppException('VALIDATION_ERROR', `The date range can span at most ${MAX_DAYS} days`, { fields: ['from', 'to'] });
    }
    return { from: f.from, to: f.to };
  }
}

function requireMonth(f: ReportFilters): string {
  if (!f.month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(f.month)) throw new AppException('VALIDATION_ERROR', 'month is required (YYYY-MM)', { fields: ['month'] });
  return f.month;
}

function summarise(days: { status: string; workedMinutes: number; isLate: boolean }[]) {
  const c = (s: string) => days.filter((d) => d.status === s).length;
  return {
    // a missed check-out is a day the person was present (BRD 5.3 rule 4)
    present: c('PRESENT') + c('MISSED_CHECKOUT'), late: c('LATE'), halfDay: c('HALF_DAY'), absent: c('ABSENT'), weekOff: c('WEEK_OFF'), holiday: c('HOLIDAY'),
    minutes: days.reduce((a, d) => a + d.workedMinutes, 0), lateFlagged: days.filter((d) => d.isLate).length,
  };
}

const cols = (defs: [string, string, number][]): ReportColumn[] => defs.map(([key, header, width]) => ({ key, header, width }));
const clock = (d: Date | null, tz: string) => (d ? DateTime.fromJSDate(d, { zone: tz }).toFormat('HH:mm') : '');
const stamp = (d: Date, tz: string) => DateTime.fromJSDate(d, { zone: tz }).toFormat('yyyy-LL-dd HH:mm');
const num = (v: Prisma.Decimal | number | null) => (v === null ? null : Number(v));
