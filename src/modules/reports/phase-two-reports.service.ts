import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import type { AuthUser } from '../../common/types/auth-user';
import { dateOnly, dayBounds, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import type { ReportFilters, ReportResult, ReportRow } from './report-types';

type Range = { from: string; to: string };
const person = { select: { employeeCode: true, fullName: true, department: { select: { name: true } } } } as const;
const approver = { select: { fullName: true } } as const;
const site = { select: { name: true } } as const;
const identity = [['emp_code', 'Emp code'], ['name', 'Name'], ['department', 'Department']];
const decision = [['status', 'Status'], ['approver', 'Approver'], ['remark', 'Decision remark']];
const timestamp = (value: Date | null) => value?.toISOString() ?? '';
const employee = (user: Prisma.UserGetPayload<typeof person>) => ({
  emp_code: user.employeeCode, name: user.fullName, department: user.department?.name ?? '',
});
const report = (title: string, definitions: string[][], rows: ReportRow[]): ReportResult => ({
  title, columns: [...identity, ...definitions].map(([key, header]) => ({ key, header })), rows,
});

@Injectable()
export class PhaseTwoReportsService {
  constructor(private readonly db: PrismaService, private readonly scope: AccessScopeService, private readonly days: AttendanceDayService) {}

  async leaveRegister(actor: AuthUser, f: ReportFilters, { from, to }: Range, take?: number) {
    const rows = await this.db.leaveRequest.findMany({
      where: { user: this.users(actor, f), fromDate: { lte: dateOnly(to) }, toDate: { gte: dateOnly(from) },
        leaveTypeId: f.leave_type_id, status: f.status },
      include: { user: person, leaveType: { select: { name: true, isPaid: true } }, approver },
      orderBy: [{ fromDate: 'asc' }, { id: 'asc' }], take,
    });
    return report(`Leave register ${from} to ${to}`, [
      ['applied_at', 'Applied at'], ['leave_type', 'Leave type'], ['paid', 'Paid'], ['from', 'From'], ['to', 'To'],
      ['days', 'Days'], ['half_day', 'Half day'], ['reason', 'Reason'], ['attachment', 'Attachment'], ...decision,
    ], rows.map(row => ({
      ...employee(row.user), applied_at: timestamp(row.createdAt), leave_type: row.leaveType.name, paid: row.leaveType.isPaid ? 'Yes' : 'No',
      from: ymd(row.fromDate), to: ymd(row.toDate), days: +row.days, half_day: row.halfDayPart ?? '', reason: row.reason,
      attachment: row.attachmentKey ? 'Yes' : 'No', status: row.status, approver: row.approver?.fullName ?? '', remark: row.approverRemark ?? '',
    })));
  }

  async leaveBalance(actor: AuthUser, f: ReportFilters, take?: number) {
    const year = f.year ?? Number((await this.days.businessDate()).slice(0, 4));
    const filter = { leaveTypeId: f.leave_type_id, year };
    const users = await this.db.user.findMany({
      where: { AND: [this.users(actor, f), { OR: [
        { status: 'ACTIVE', isAttendanceTracked: true }, { leaveBalances: { some: filter } },
      ] }] },
      select: { ...person.select, status: true, isAttendanceTracked: true, leaveBalances: {
        where: { ...filter, year: { in: [year, year - 1] } }, orderBy: { leaveType: { code: 'asc' } },
      } },
      orderBy: [{ employeeCode: 'asc' }, { id: 'asc' }], take,
    });
    const types = await this.db.leaveType.findMany({ where: { id: f.leave_type_id, companyId: actor.companyId }, orderBy: { code: 'asc' } });
    const rows: ReportRow[] = [];
    for (const user of users) {
      const current = new Map(user.leaveBalances.filter(row => row.year === year).map(row => [row.leaveTypeId, row]));
      const prior = new Map(user.leaveBalances.filter(row => row.year === year - 1).map(row => [row.leaveTypeId, row]));
      for (const type of types) {
        const row = current.get(type.id);
        if (!row && !(user.status === 'ACTIVE' && user.isAttendanceTracked && type.isActive)) continue;
        const opening = row ? +row.opening : Math.max(0, Math.min(+(prior.get(type.id)?.balance ?? 0), +type.carryForwardMax));
        const credited = +(row?.credited ?? type.yearlyQuota);
        rows.push({ ...employee(user), leave_type: type.code, year, opening, credited, used: +(row?.used ?? 0),
          adjusted: +(row?.adjusted ?? 0), balance: +(row?.balance ?? opening + credited) });
        if (take && rows.length >= take) break;
      }
      if (take && rows.length >= take) break;
    }
    return report(`Leave balance ${year}`, [
      ['leave_type', 'Leave type'], ['year', 'Year'], ['opening', 'Opening'], ['credited', 'Credited'],
      ['used', 'Used'], ['adjusted', 'Adjusted'], ['balance', 'Balance'],
    ], rows);
  }

  async regularization(actor: AuthUser, f: ReportFilters, { from, to }: Range, take?: number) {
    const rows = await this.db.regularizationRequest.findMany({
      where: { user: this.users(actor, f), attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) },
        siteId: f.site_id, status: f.status },
      include: { user: person, site, approver }, orderBy: [{ attendanceDate: 'desc' }, { id: 'asc' }], take,
    });
    return report(`Regularization ${from} to ${to}`, [
      ['requested_at', 'Requested at'], ['date', 'Date'], ['type', 'Type'], ['requested_in', 'Requested in'],
      ['requested_out', 'Requested out'], ['site', 'Site'], ['reason', 'Reason'], ...decision,
    ], rows.map(row => ({
      ...employee(row.user), requested_at: timestamp(row.createdAt), date: ymd(row.attendanceDate), type: row.regType,
      requested_in: timestamp(row.requestedCheckIn), requested_out: timestamp(row.requestedCheckOut), site: row.site.name,
      reason: row.reason, status: row.status, approver: row.approver?.fullName ?? '', remark: row.approverRemark ?? '',
    })));
  }

  async overtime(actor: AuthUser, f: ReportFilters, { from, to }: Range, take?: number) {
    const rows = await this.db.overtimeRequest.findMany({
      where: { user: this.users(actor, f), status: f.status, attendanceDay: {
        attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) }, checkInSiteId: f.site_id,
      } },
      include: { user: person, attendanceDay: { include: { shift: { select: { name: true } } } }, approver },
      orderBy: [{ attendanceDay: { attendanceDate: 'desc' } }, { id: 'asc' }], take,
    });
    return report(`Overtime ${from} to ${to}`, [
      ['date', 'Date'], ['shift', 'Shift'], ['worked_hrs', 'Worked hours'], ['overtime_min', 'OT minutes'],
      ['approved_overtime_min', 'Approved OT minutes'], ...decision,
    ], rows.map(row => ({
      ...employee(row.user), date: ymd(row.attendanceDay.attendanceDate), shift: row.attendanceDay.shift?.name ?? '',
      worked_hrs: Math.round(row.attendanceDay.workedMinutes / 0.6) / 100,
      overtime_min: row.overtimeMinutes, approved_overtime_min: row.attendanceDay.approvedOvertimeMinutes,
      status: row.status, approver: row.approver?.fullName ?? '', remark: row.approverRemark ?? '',
    })));
  }

  async alerts(actor: AuthUser, f: ReportFilters, { from, to }: Range, take?: number) {
    const rows = await this.db.alert.findMany({
      where: { user: this.users(actor, f), siteId: f.site_id, status: f.alert_status, alertType: f.alert_type,
        createdAt: dayBounds(from, to, await this.days.timezone()) },
      include: { user: person, site, acker: approver }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take,
    });
    return report(`Alerts ${from} to ${to}`, [
      ['time', 'Time'], ['severity', 'Severity'], ['alert_type', 'Type'], ['site', 'Site'], ['message', 'Message'],
      ['status', 'Status'], ['acknowledged_by', 'Acknowledged by'], ['remark', 'Remark'],
    ], rows.map(row => ({
      ...employee(row.user), time: timestamp(row.createdAt), severity: row.severity, alert_type: row.alertType,
      site: row.site?.name ?? '', message: row.message, status: row.status, acknowledged_by: row.acker?.fullName ?? '', remark: row.remark ?? '',
    })));
  }

  private users(actor: AuthUser, f: ReportFilters): Prisma.UserWhereInput {
    return { AND: [this.scope.userWhere(actor), { id: f.user_id, departmentId: f.department_id }] };
  }
}
