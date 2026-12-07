import { Injectable } from '@nestjs/common';
import { Prisma, type AttendanceDay, type RegType } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { addDays, businessDateString, dayBounds, dateOnly, isCalendarDate, monthRange, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { ShiftResolver } from '../shifts/shift-resolver.service';
import type { RegularizationInput, RegularizationQuery } from './regularization.module';

const person = { select: { id: true, employeeCode: true, fullName: true, department: { select: { name: true } } } } as const;
const include = { user: person, approver: person, site: { select: { id: true, name: true } } } satisfies Prisma.RegularizationRequestInclude;
function dto(row: Prisma.RegularizationRequestGetPayload<{ include: typeof include }>) {
  return {
    id: row.id, user: row.user, attendance_date: ymd(row.attendanceDate), attendance_day_id: row.attendanceDayId,
    reg_type: row.regType, requested_check_in: row.requestedCheckIn, requested_check_out: row.requestedCheckOut, site: row.site,
    reason: row.reason, status: row.status, approver: row.approver, approver_remark: row.approverRemark, decided_at: row.decidedAt, created_at: row.createdAt,
  };
}
function invalid(message: string): never { throw new AppException('VALIDATION_ERROR', message); }
function conflict(message: string): never { throw new AppException('CONFLICT', message); }

@Injectable()
export class RegularizationService {
  constructor(
    private readonly prisma: PrismaService, private readonly days: AttendanceDayService, private readonly shifts: ShiftResolver,
    private readonly settings: SettingsService, private readonly scope: AccessScopeService, private readonly audit: AuditService,
  ) {}

  async list(q: RegularizationQuery, actor: AuthUser, own: boolean) {
    if (q.from && (!isCalendarDate(q.from) || q.to && q.from > q.to) || q.to && !isCalendarDate(q.to)) invalid('Invalid date range');
    const where: Prisma.RegularizationRequestWhereInput = {
      user: own ? { id: actor.id } : this.scope.userWhere(actor), ...(!own && { userId: q.user_id }), status: q.status,
      attendanceDate: { gte: q.from ? dateOnly(q.from) : undefined, lte: q.to ? dateOnly(q.to) : undefined },
      ...(q.search && { OR: [{ reason: { contains: q.search, mode: 'insensitive' } }, { user: { fullName: { contains: q.search, mode: 'insensitive' } } }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.regularizationRequest.findMany({ where, include, ...skipTake(q), orderBy: parseSort(q.sort, { attendance_date: 'attendanceDate', status: 'status', created_at: 'createdAt' }, [{ createdAt: 'desc' }, { id: 'asc' }]) }),
      this.prisma.regularizationRequest.count({ where }),
    ]);
    return pageOf(rows.map(dto), total, q);
  }

  async create(input: RegularizationInput, actor: AuthUser, meta: RequestMeta) {
    const { attendance_date: date, reg_type: kind } = input;
    const tz = await this.days.timezone();
    const now = new Date(), today = businessDateString(now, tz);
    const [window, max] = await Promise.all([this.settings.get('regularization_window_days'), this.settings.get('regularization_per_month')]);
    if (!isCalendarDate(date) || date >= today || date < addDays(today, -window)) invalid(`Enter a past attendance date within ${window} days`);
    if (!input.reason.trim()) invalid('A reason is required');
    const checkIn = this.instant(input.requested_check_in, now), checkOut = this.instant(input.requested_check_out, now);
    return this.prisma.$transaction(async tx => {
      await this.days.lockUser(tx, actor.id);
      const assignment = await tx.userSite.findFirst({ where: { userId: actor.id, siteId: input.site_id, site: { deletedAt: null } } });
      if (!assignment) invalid('Select an assigned site');
      const dateValue = dateOnly(date);
      if (await tx.regularizationRequest.count({ where: { userId: actor.id, attendanceDate: dateValue, status: 'PENDING' } })) conflict('A request is already pending for this date');
      const month = monthRange(today.slice(0, 7));
      const count = await tx.regularizationRequest.count({ where: { userId: actor.id, createdAt: dayBounds(month.from, month.to, tz) } });
      if (count >= max) conflict('The monthly regularization limit has been reached');
      const day = await tx.attendanceDay.findUnique({ where: { userId_attendanceDate: { userId: actor.id, attendanceDate: dateValue } } });
      this.validateDay(kind, day, checkIn, checkOut);
      await this.validateDate(tx, actor.id, date, tz, checkIn, checkOut);
      const row = await tx.regularizationRequest.create({ data: {
        userId: actor.id, attendanceDate: dateValue, attendanceDayId: day?.id, regType: kind, requestedCheckIn: checkIn,
        requestedCheckOut: checkOut, siteId: input.site_id, reason: input.reason.trim(),
      }, include });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'regularization_request', entityId: row.id, after: dto(row), meta }, tx);
      return dto(row);
    });
  }

  async decide(id: string, status: 'APPROVED' | 'REJECTED', remark: string | undefined, actor: AuthUser, meta: RequestMeta) {
    const reason = remark?.trim();
    if (status === 'REJECTED' && !reason) invalid('A rejection remark is required');
    const tz = await this.days.timezone();
    return this.prisma.$transaction(async tx => {
      const subject = await tx.regularizationRequest.findFirst({ where: { id, user: this.scope.userWhere(actor) }, select: { userId: true } });
      if (!subject) throw new AppException('NOT_FOUND', 'Regularization request not found');
      if (subject.userId === actor.id) throw new AppException('FORBIDDEN', 'You cannot decide your own request');
      await this.days.lockUser(tx, subject.userId);
      const before = await tx.regularizationRequest.findUniqueOrThrow({ where: { id }, include });
      if (before.status === status) return dto(before);
      if (before.status !== 'PENDING') conflict('This request has already been decided');
      let attendanceDayId = before.attendanceDayId;
      if (status === 'APPROVED') {
        const date = ymd(before.attendanceDate);
        const day = await this.days.ensureDay(tx, before.userId, date);
        this.validateDay(before.regType, day, before.requestedCheckIn, before.requestedCheckOut);
        await this.validateDate(tx, before.userId, date, tz, before.requestedCheckIn, before.requestedCheckOut);
        const data: Prisma.AttendanceDayUncheckedUpdateInput = { isManuallyEdited: true, isFinalized: true };
        for (const [punchType, time] of [['CHECK_IN', before.requestedCheckIn], ['CHECK_OUT', before.requestedCheckOut]] as const) {
          if (!time) continue;
          const punch = await tx.punch.create({ data: {
            userId: before.userId, attendanceDayId: day.id, source: 'REGULARIZATION', punchType,
            serverTime: time, siteId: before.siteId, createdBy: actor.id, ipAddress: meta.ip,
          } });
          if (punchType === 'CHECK_IN') Object.assign(data, { checkInAt: time, checkInPunchId: punch.id, checkInSiteId: before.siteId });
          else Object.assign(data, { checkOutAt: time, checkOutPunchId: punch.id, checkOutSiteId: before.siteId, isAutoCheckout: false });
        }
        await tx.attendanceDay.update({ where: { id: day.id }, data });
        await this.days.recompute(tx, day.id, { closed: true, force: true });
        attendanceDayId = day.id;
      }
      const after = await tx.regularizationRequest.update({ where: { id }, data: { status, attendanceDayId, approverId: actor.id, approverRemark: reason, decidedAt: new Date() }, include });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: status, entityType: 'regularization_request', entityId: id, before: dto(before), after: dto(after), reason, meta }, tx);
      await tx.notification.create({ data: {
        userId: before.userId, type: 'REGULARIZATION_DECIDED', title: 'Attendance correction updated',
        body: status === 'APPROVED' ? 'Your attendance correction was approved.' : 'Your attendance correction was rejected.',
        data: { regularization_id: id, status },
      } });
      return dto(after);
    });
  }

  private instant(value: string | undefined, now: Date): Date | null {
    if (!value) return null;
    if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) invalid('Requested times must include an offset or Z');
    const at = new Date(value);
    if (!Number.isFinite(+at) || at > now) invalid('Requested punches must have valid past times');
    return at;
  }

  private validateDay(kind: RegType, day: AttendanceDay | null, checkIn: Date | null, checkOut: Date | null) {
    if (day?.leaveRequestId) conflict('Approved leave must be resolved before correcting attendance');
    if (kind === 'MISSED_CHECK_IN' && (!checkIn || day?.checkInAt)) invalid('A missing check-in time is required');
    if (kind === 'MISSED_CHECK_OUT' && (!checkOut || checkIn || !day?.checkInAt || day.checkOutAt && !day.isAutoCheckout)) invalid('A check-in and a missing or automatic check-out are required');
    if (kind === 'WRONG_TIME' && (!day?.checkInAt || !checkIn && !checkOut)) invalid('Existing attendance and a corrected time are required');
    const first = checkIn ?? day?.checkInAt;
    const last = checkOut ?? day?.checkOutAt;
    if (last && (!first || last <= first)) invalid('Check-out must be after check-in');
  }

  private async validateDate(tx: Prisma.TransactionClient, userId: string, date: string, tz: string, ...times: (Date | null)[]) {
    const shift = await this.shifts.forUserOnDate(userId, date, tx);
    for (const time of times) {
      if (!time) continue;
      const day = businessDateString(time, tz);
      if (day !== date && !(shift?.shift.isNightShift && day === addDays(date, 1))) invalid('Requested times must belong to the selected attendance date');
    }
  }
}
