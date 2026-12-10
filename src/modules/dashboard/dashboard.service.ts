import { Injectable } from '@nestjs/common';
import { IsEnum, IsOptional, IsUUID } from 'class-validator';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { PageQueryDto, pageOf } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import { businessDateString, dateOnly, dayBounds, fromDbTime, minutesBetween } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { datedShiftInclude, isWeekOff, resolveShiftAssignment, shiftTimes } from '../shifts/shift-resolver.service';

export const BOARD_STATES = ['CHECKED_IN', 'CHECKED_OUT', 'NOT_YET_IN', 'ABSENT', 'OFF', 'LATE'] as const;

export class TodayQuery extends PageQueryDto {
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsUUID() department_id?: string;
  /** KPI card click: filter the list to one state */
  @IsOptional() @IsEnum(BOARD_STATES) state?: (typeof BOARD_STATES)[number];
}

/** ADM-01 / ADM-02 / W2: today's board. Built in memory per request: 100-500 users, a handful of batched queries. */
@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: AccessScopeService,
    private readonly settings: SettingsService,
  ) {}

  async today(actor: AuthUser, q: TodayQuery) {
    const now = new Date();
    const tz = await this.settings.get('timezone');
    const afterMin = await this.settings.get('auto_checkout_after_min');
    const date = businessDateString(now, tz);
    const today = dateOnly(date);
    const yesterday = dateOnly(new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10));

    const users = await this.prisma.user.findMany({
      where: {
        AND: [
          this.scope.userWhere(actor),
          {
            status: 'ACTIVE', isAttendanceTracked: true,
            ...(q.department_id && { departmentId: q.department_id }),
            ...(q.site_id && { siteAssignments: { some: { siteId: q.site_id } } }),
            ...(q.search && { OR: [{ fullName: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }] }),
          },
        ],
      },
      select: { id: true, employeeCode: true, fullName: true, department: { select: { id: true, name: true } }, siteAssignments: { select: { siteId: true } } },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    });
    const ids = users.map((u) => u.id);

    const [shifts, days, holidays, blockedToday] = await Promise.all([
      this.prisma.userShift.findMany({
        where: { userId: { in: ids }, effectiveFrom: { lte: today }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
        include: datedShiftInclude(today),
      }),
      this.prisma.attendanceDay.findMany({
        where: { userId: { in: ids }, attendanceDate: { in: [yesterday, today] } },
        include: { checkInSite: { select: { id: true, name: true } }, checkInPunch: { select: { selfieKey: true, selfieDeletedAt: true } } },
      }),
      this.prisma.holiday.findMany({ where: { holidayDate: today, companyId: actor.companyId }, select: { siteId: true, name: true } }),
      this.prisma.blockedAttempt.count({ where: { serverTime: dayBounds(date, date, tz), userId: { in: ids } } }),
    ]);
    const shiftOf = new Map(shifts.map((s) => [s.userId, resolveShiftAssignment(s)]));

    const rows = users.map((u) => {
      const us = shiftOf.get(u.id);
      const mine = days.filter((d) => d.userId === u.id);
      // an open night-shift session from yesterday wins over today's (empty) row
      const openYesterday = mine.find((d) => d.attendanceDate.getTime() === yesterday.getTime() && d.checkInAt && !d.checkOutAt && !d.isFinalized && (!d.shiftEndAt || now.getTime() <= d.shiftEndAt.getTime() + afterMin * 60_000));
      const day = openYesterday ?? mine.find((d) => d.attendanceDate.getTime() === today.getTime());
      const holiday = holidays.find((h) => h.siteId === null || u.siteAssignments.some((s) => s.siteId === h.siteId));
      const weekOff = us ? isWeekOff(us.weekOffDays, date) : false;
      const times = us ? shiftTimes(us.shift, date, tz) : null;

      let state: 'CHECKED_IN' | 'CHECKED_OUT' | 'NOT_YET_IN' | 'ABSENT' | 'OFF';
      if (day?.status === 'ON_LEAVE') state = 'OFF';
      else if (day?.checkInAt) state = day.checkOutAt ? 'CHECKED_OUT' : 'CHECKED_IN';
      else if (holiday || weekOff) state = 'OFF';
      else if (times && now > times.endAt) state = 'ABSENT';
      else state = 'NOT_YET_IN';

      return {
        state,
        row: {
          user: { id: u.id, employee_code: u.employeeCode, full_name: u.fullName },
          department: u.department,
          shift: us && { id: us.shift.id, name: us.shift.name, start: fromDbTime(us.shift.startTime), end: fromDbTime(us.shift.endTime) },
          state,
          status: day ? day.status : state === 'OFF' ? (holiday ? 'HOLIDAY' : 'WEEK_OFF') : state === 'ABSENT' ? 'ABSENT' : null,
          attendance_day_id: day?.id ?? null,
          check_in_at: day?.checkInAt ?? null, check_in_site: day?.checkInSite ?? null, check_out_at: day?.checkOutAt ?? null,
          // live for an open session (W2 "Worked: live for open sessions")
          worked_minutes: day?.checkInAt && !day.checkOutAt ? Math.max(0, minutesBetween(day.checkInAt, now) - day.breakMinutes) : (day?.workedMinutes ?? 0),
          late_minutes: day?.lateMinutes ?? 0, is_late: day?.isLate ?? false,
          selfie_key: day?.checkInPunch && !day.checkInPunch.selfieDeletedAt ? day.checkInPunch.selfieKey : null,
        },
      };
    });

    const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
    const counts = {
      total_tracked: rows.length,
      checked_in: count((r) => r.state === 'CHECKED_IN'),
      present_today: count((r) => r.state === 'CHECKED_IN' || r.state === 'CHECKED_OUT'),
      late: count((r) => r.row.is_late),
      not_yet_in: count((r) => r.state === 'NOT_YET_IN'),
      checked_out: count((r) => r.state === 'CHECKED_OUT'),
      absent: count((r) => r.state === 'ABSENT'),
      off: count((r) => r.state === 'OFF'),
      on_leave: count((r) => r.row.status === 'ON_LEAVE'),
      blocked_attempts: blockedToday,
    };

    const filtered = rows.filter((r) => !q.state || (q.state === 'LATE' ? r.row.is_late : r.state === q.state));
    if (q.sort) {
      const sortFields = {
        employee: (r: (typeof rows)[number]['row']) => r.user.full_name,
        check_in_at: (r: (typeof rows)[number]['row']) => r.check_in_at?.getTime(),
        check_out_at: (r: (typeof rows)[number]['row']) => r.check_out_at?.getTime(),
        status: (r: (typeof rows)[number]['row']) => r.status,
      };
      const descending = q.sort.startsWith('-');
      const getValue = sortFields[(descending ? q.sort.slice(1) : q.sort) as keyof typeof sortFields];
      if (getValue) filtered.sort((a, b) => {
        const x = getValue(a.row);
        const y = getValue(b.row);
        if (x == null) return y == null ? 0 : 1;
        if (y == null) return -1;
        const comparison = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
        return descending ? -comparison : comparison;
      });
    }
    const start = (q.page - 1) * q.limit;
    const page = filtered.slice(start, start + q.limit).map((r) => r.row);
    return { ...pageOf(page, filtered.length, q), counts, date };
  }
}
