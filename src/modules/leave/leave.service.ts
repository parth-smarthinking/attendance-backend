import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, type LeaveType } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { addDays, dateOnly, isCalendarDate, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { AuditService } from '../audit/audit.service';
import { isWeekOff, ShiftResolver } from '../shifts/shift-resolver.service';
import { sniffImage } from '../users/users.service';
import type { AdjustLeave, ApplyLeave, LeaveBalanceQuery, LeaveQuery, LeaveTypesQuery, UpdateLeaveType } from './leave.dto';

type Tx = Prisma.TransactionClient;
const person = { select: { id: true, fullName: true, employeeCode: true, department: { select: { id: true, name: true } } } } as const;
const include = { user: person, approver: person, leaveType: true } satisfies Prisma.LeaveRequestInclude;
const typeDto = (type: LeaveType) => ({
  id: type.id, code: type.code, name: type.name, is_paid: type.isPaid, yearly_quota: +type.yearlyQuota,
  carry_forward_max: +type.carryForwardMax, allow_half_day: type.allowHalfDay,
  requires_attachment_after_days: type.requiresAttachmentAfterDays, is_active: type.isActive,
});
const requestDto = (row: Prisma.LeaveRequestGetPayload<{ include: typeof include }>) => ({
  id: row.id, user: row.user, leave_type: typeDto(row.leaveType), from_date: ymd(row.fromDate), to_date: ymd(row.toDate),
  is_half_day: row.isHalfDay, half_day_part: row.halfDayPart, days: +row.days, reason: row.reason, attachment_key: row.attachmentKey,
  status: row.status, approver: row.approver, approver_remark: row.approverRemark, decided_at: row.decidedAt, created_at: row.createdAt,
});
function invalid(message: string): never { throw new AppException('VALIDATION_ERROR', message); }
function conflict(message: string): never { throw new AppException('CONFLICT', message); }

@Injectable()
export class LeaveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: AccessScopeService,
    private readonly days: AttendanceDayService,
    private readonly shifts: ShiftResolver,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  async listTypes(q: LeaveTypesQuery, actor: AuthUser, activeOnly = false) {
    const where: Prisma.LeaveTypeWhereInput = {
      companyId: actor.companyId,
      isActive: activeOnly ? true : q.is_active,
      ...(q.search && { OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { code: { contains: q.search, mode: 'insensitive' } }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.leaveType.findMany({ where, ...skipTake(q), orderBy: parseSort(q.sort, { name: 'name', code: 'code' }, [{ code: 'asc' }]) }),
      this.prisma.leaveType.count({ where }),
    ]);
    return pageOf(rows.map(typeDto), total, q);
  }

  async writeType(id: string | null, dto: UpdateLeaveType, actor: AuthUser, meta: RequestMeta) {
    if (dto.name !== undefined && !dto.name?.trim()) invalid('Leave type name is required');
    for (const value of [dto.code, dto.yearly_quota, dto.carry_forward_max, dto.is_paid, dto.allow_half_day, dto.is_active]) {
      if (value === null) invalid('Leave type fields cannot be null');
    }
    const data = {
      code: dto.code?.toUpperCase(), name: dto.name?.trim(), isPaid: dto.is_paid, yearlyQuota: dto.yearly_quota,
      carryForwardMax: dto.carry_forward_max, allowHalfDay: dto.allow_half_day,
      requiresAttachmentAfterDays: dto.requires_attachment_after_days, isActive: dto.is_active,
    };
    try {
      return await this.prisma.$transaction(async tx => {
        const before = id ? await tx.leaveType.findFirst({ where: { id, companyId: actor.companyId } }) : null;
        if (id && !before) throw new AppException('NOT_FOUND', 'Leave type not found');
        const saved = id
          ? await tx.leaveType.update({ where: { id }, data })
          : await tx.leaveType.create({ data: { ...data, code: data.code!, name: data.name!, yearlyQuota: data.yearlyQuota!, companyId: actor.companyId } });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: id ? 'UPDATE' : 'CREATE', entityType: 'leave_type', entityId: saved.id, before: before && typeDto(before), after: typeDto(saved), meta }, tx);
        return typeDto(saved);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') conflict('Leave type code is already in use');
      throw err;
    }
  }

  async balances(actor: AuthUser, q: LeaveBalanceQuery, own: boolean) {
    const year = q.year ?? Number((await this.days.businessDate()).slice(0, 4));
    const user: Prisma.UserWhereInput = own ? { id: actor.id } : { AND: [this.scope.userWhere(actor), ...(q.user_id ? [{ id: q.user_id }] : [])] };
    const where = { year, leaveTypeId: q.leave_type_id, user };
    return this.prisma.$transaction(async tx => {
      if (own || q.user_id) {
        const userId = own ? actor.id : q.user_id!;
        if (!own) await this.scope.assertCanViewUser(actor, userId);
        if (!(await tx.user.findFirst({ where: { id: userId, deletedAt: null } }))) throw new AppException('NOT_FOUND', 'User not found');
        await this.days.lockUser(tx, userId);
        await this.initialize(tx, [userId], year, q.leave_type_id);
      } else {
        const visible = await tx.user.findMany({ where: { AND: [user, { status: 'ACTIVE', isAttendanceTracked: true }] }, select: { id: true } });
        await this.initialize(tx, visible.map(row => row.id), year, q.leave_type_id);
      }
      const rows = await tx.leaveBalance.findMany({ where, include: { leaveType: true, user: person }, orderBy: [{ user: { employeeCode: 'asc' } }, { leaveType: { code: 'asc' } }], ...skipTake(q) });
      const total = await tx.leaveBalance.count({ where });
      return pageOf(rows.map(row => ({
        id: row.id, user: row.user, leave_type: typeDto(row.leaveType), year: row.year, opening: +row.opening,
        credited: +row.credited, used: +row.used, adjusted: +row.adjusted, balance: +(row.balance ?? 0),
      })), total, q);
    });
  }

  async adjust(dto: AdjustLeave, actor: AuthUser, meta: RequestMeta) {
    const reason = dto.reason.trim();
    if (!reason || dto.days === 0 || !Number.isInteger(dto.days * 2)) invalid('Enter a reason and a nonzero multiple of half a day');
    return this.prisma.$transaction(async tx => {
      await this.days.lockUser(tx, dto.user_id);
      const user = await tx.user.findFirst({ where: { id: dto.user_id, deletedAt: null, companyId: actor.companyId } });
      const type = await tx.leaveType.findFirst({ where: { id: dto.leave_type_id, companyId: actor.companyId } });
      if (!user || !type) throw new AppException('NOT_FOUND', 'User or leave type not found');
      const before = await this.balance(tx, user.id, type, dto.year);
      if (+(before.balance ?? 0) + dto.days < 0) conflict('Adjustment would make the balance negative');
      const after = await tx.leaveBalance.update({ where: { id: before.id }, data: { adjusted: { increment: dto.days } } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'ADJUST', entityType: 'leave_balance', entityId: before.id, before, after, reason, meta }, tx);
      return { id: after.id, balance: +(after.balance ?? 0) };
    });
  }

  async list(actor: AuthUser, q: LeaveQuery, own: boolean) {
    if (q.from && (!isCalendarDate(q.from) || q.to && q.from > q.to) || q.to && !isCalendarDate(q.to)) invalid('Invalid date range');
    const where: Prisma.LeaveRequestWhereInput = {
      user: own ? { id: actor.id } : this.scope.userWhere(actor), ...(!own && { userId: q.user_id }),
      status: q.status, leaveTypeId: q.leave_type_id,
      ...(q.from && { toDate: { gte: dateOnly(q.from) } }), ...(q.to && { fromDate: { lte: dateOnly(q.to) } }),
      ...(q.search && { OR: [
        { reason: { contains: q.search, mode: 'insensitive' } },
        { user: { fullName: { contains: q.search, mode: 'insensitive' } } },
        { user: { employeeCode: { contains: q.search, mode: 'insensitive' } } },
      ] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.leaveRequest.findMany({ where, include, ...skipTake(q), orderBy: parseSort(q.sort, { created_at: 'createdAt', from_date: 'fromDate', name: 'user.fullName', status: 'status' }, [{ createdAt: 'desc' }, { id: 'asc' }]) }),
      this.prisma.leaveRequest.count({ where }),
    ]);
    return pageOf(rows.map(requestDto), total, q);
  }

  async apply(dto: ApplyLeave, file: Express.Multer.File | undefined, actor: AuthUser, meta: RequestMeta) {
    if (!isCalendarDate(dto.from_date) || !isCalendarDate(dto.to_date) || dto.from_date > dto.to_date || dto.to_date >= addDays(dto.from_date, 366)) invalid('Enter a valid leave range of up to 366 calendar days');
    if (!dto.reason.trim()) invalid('Leave reason is required');
    if (Boolean(dto.is_half_day) !== Boolean(dto.half_day_part) || dto.is_half_day && dto.from_date !== dto.to_date) invalid('Half-day leave requires one date and a first or second half');
    const id = randomUUID();
    let attachment: string | undefined;
    // Warm settings before acquiring a transaction connection.
    await this.days.timezone();
    try {
      return await this.prisma.$transaction(async tx => {
        await this.days.lockUser(tx, actor.id);
        const type = await tx.leaveType.findFirst({ where: { id: dto.leave_type_id, companyId: actor.companyId } });
        if (!type?.isActive) throw new AppException('NOT_FOUND', 'Active leave type not found');
        if (dto.is_half_day && !type.allowHalfDay) invalid('This leave type does not allow half days');
        const dates = await this.workingDates(tx, actor.id, dto.from_date, dto.to_date);
        const units = dto.is_half_day ? .5 : 1;
        const count = dates.length * units;
        if (!count) invalid('There are no working days in the requested range');
        await this.assertNoOverlap(tx, actor.id, dto.from_date, dto.to_date, undefined, true);
        if (type.requiresAttachmentAfterDays !== null && count > type.requiresAttachmentAfterDays && !file?.size) invalid('This request needs an attachment');
        if (file) attachment = await this.saveAttachment(id, file);
        const row = await tx.leaveRequest.create({ data: {
          id, userId: actor.id, leaveTypeId: type.id, fromDate: dateOnly(dto.from_date), toDate: dateOnly(dto.to_date),
          isHalfDay: dto.is_half_day ?? false, halfDayPart: dto.half_day_part, days: count, reason: dto.reason.trim(), attachmentKey: attachment,
        }, include });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'leave_request', entityId: id, after: requestDto(row), meta }, tx);
        return requestDto(row);
      }, { timeout: 30_000 });
    } catch (err) {
      if (attachment) await this.storage.remove(attachment);
      throw err;
    }
  }

  async decide(id: string, action: 'APPROVED' | 'REJECTED' | 'CANCELLED', remark: string | undefined, actor: AuthUser, meta: RequestMeta) {
    const reason = remark?.trim();
    if (action === 'REJECTED' && !reason) invalid('A rejection remark is required');
    const today = await this.days.businessDate();
    return this.prisma.$transaction(async tx => {
      const keyFields = await tx.leaveRequest.findFirst({ where: { id, user: { companyId: actor.companyId } }, select: { userId: true } });
      if (!keyFields) throw new AppException('NOT_FOUND', 'Leave request not found');
      if (action === 'CANCELLED') {
        if (keyFields.userId !== actor.id) throw new AppException('NOT_FOUND', 'Leave request not found');
      } else {
        if (keyFields.userId === actor.id) throw new AppException('FORBIDDEN', 'You cannot decide your own leave request');
        if (!this.scope.isAdmin(actor) && !await tx.user.count({ where: { id: keyFields.userId, managerId: actor.id, deletedAt: null } })) {
          throw new AppException('NOT_FOUND', 'Leave request not found');
        }
      }
      await this.days.lockUser(tx, keyFields.userId);
      const before = await tx.leaveRequest.findUniqueOrThrow({ where: { id }, include });
      if (before.status === action) return requestDto(before);
      if (action === 'CANCELLED') {
        if (before.status !== 'PENDING' && (before.status !== 'APPROVED' || ymd(before.fromDate) <= today)) conflict('Only pending requests and future approved leave can be cancelled');
      } else if (before.status !== 'PENDING') {
        if (before.status === 'CANCELLED' || !this.scope.isAdmin(actor) || !reason) conflict('Only an administrator can override a leave decision, with a remark');
      }
      const quantity = before.isHalfDay ? .5 : 1;
      let total = +before.days;
      if (action === 'APPROVED') {
        const dates = await this.workingDates(tx, before.userId, ymd(before.fromDate), ymd(before.toDate));
        if (!dates.length) invalid('There are no remaining working days in this request');
        await this.assertNoOverlap(tx, before.userId, ymd(before.fromDate), ymd(before.toDate), id);
        total = quantity * dates.length;
        if (before.leaveType.requiresAttachmentAfterDays !== null && total > before.leaveType.requiresAttachmentAfterDays && !before.attachmentKey) invalid('This request needs an attachment');
        await this.changeUsed(tx, before.userId, before.leaveType, dates, quantity);
        for (const date of dates) {
          const day = await this.days.ensureDay(tx, before.userId, date);
          await tx.attendanceDay.update({ where: { id: day.id }, data: { leaveRequestId: id, status: before.isHalfDay ? 'HALF_DAY' : 'ON_LEAVE' } });
        }
      } else if (before.status === 'APPROVED') {
        const linked = await tx.attendanceDay.findMany({ where: { leaveRequestId: id }, orderBy: { attendanceDate: 'asc' } });
        await this.changeUsed(tx, before.userId, before.leaveType, linked.map(day => ymd(day.attendanceDate)), -quantity);
        for (const day of linked) {
          await tx.attendanceDay.update({ where: { id: day.id }, data: { leaveRequestId: null } });
          await this.days.recompute(tx, day.id, { force: true });
        }
      }
      const row = await tx.leaveRequest.update({ where: { id }, data: {
        status: action, days: total, ...(action !== 'CANCELLED' && { approverId: actor.id, approverRemark: reason ?? null }), decidedAt: new Date(),
      }, include });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action, entityType: 'leave_request', entityId: id, before: requestDto(before), after: requestDto(row), reason, meta }, tx);
      if (action !== 'CANCELLED') await tx.notification.create({ data: {
        userId: before.userId, type: 'LEAVE_DECIDED', title: 'Leave request updated',
        body: action === 'APPROVED' ? 'Your leave request was approved.' : 'Your leave request was rejected.',
        data: { leave_request_id: id, status: action },
      } });
      return requestDto(row);
    }, { timeout: 30_000 });
  }

  private async workingDates(tx: Tx, userId: string, from: string, to: string) {
    const sites = await tx.userSite.findMany({ where: { userId }, select: { siteId: true } });
    const holidays = await tx.holiday.findMany({
      where: { holidayDate: { gte: dateOnly(from), lte: dateOnly(to) }, company: { users: { some: { id: userId } } }, OR: [{ siteId: null }, { siteId: { in: sites.map(site => site.siteId) } }] },
      select: { holidayDate: true },
    });
    const off = new Set(holidays.map(holiday => ymd(holiday.holidayDate)));
    const dates: string[] = [];
    for (let day = from; day <= to; day = addDays(day, 1)) {
      if (off.has(day)) continue;
      const shift = await this.shifts.forUserOnDate(userId, day, tx);
      if (!shift || !isWeekOff(shift.weekOffDays, day)) dates.push(day);
    }
    return dates;
  }

  /** On apply, a pending request for the same days also blocks (it could never be approved alongside). */
  private async assertNoOverlap(tx: Tx, userId: string, from: string, to: string, exclude?: string, includePending = false) {
    const overlapping = await tx.leaveRequest.findFirst({ where: {
      userId, status: { in: includePending ? ['APPROVED', 'PENDING'] : ['APPROVED'] }, ...(exclude && { id: { not: exclude } }),
      fromDate: { lte: dateOnly(to) }, toDate: { gte: dateOnly(from) },
    }, select: { status: true } });
    if (overlapping) conflict(overlapping.status === 'PENDING' ? 'Leave overlaps a request that is still waiting for approval' : 'Leave overlaps an approved request');
    const hasPunch = await tx.attendanceDay.count({ where: {
      userId, attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) }, OR: [{ checkInAt: { not: null } }, { punches: { some: {} } }],
    } });
    if (hasPunch) conflict('Leave overlaps an attendance punch');
  }

  private async initialize(tx: Tx, userIds: string[], year: number, typeId?: string) {
    if (!userIds.length) return;
    await tx.$executeRaw`
      INSERT INTO leave_balances (user_id, leave_type_id, year, opening, credited)
      SELECT employee.user_id, t.id, ${year}::smallint, GREATEST(0, LEAST(COALESCE(previous.balance, 0), t.carry_forward_max)), t.yearly_quota
      FROM unnest(${userIds}::uuid[]) AS employee(user_id)
      JOIN users u ON u.id = employee.user_id
      JOIN leave_types t ON t.company_id = u.company_id
      LEFT JOIN leave_balances previous ON previous.user_id = employee.user_id AND previous.leave_type_id = t.id AND previous.year = ${year - 1}::smallint
      WHERE t.is_active AND (${typeId ?? null}::uuid IS NULL OR t.id = ${typeId ?? null}::uuid)
      ORDER BY employee.user_id, t.id
      ON CONFLICT (user_id, leave_type_id, year) DO NOTHING`;
  }

  private async balance(tx: Tx, userId: string, type: LeaveType, year: number) {
    const where = { userId_leaveTypeId_year: { userId, leaveTypeId: type.id, year } };
    const existing = await tx.leaveBalance.findUnique({ where });
    if (existing) return existing;
    const previous = await tx.leaveBalance.findUnique({ where: { userId_leaveTypeId_year: { userId, leaveTypeId: type.id, year: year - 1 } } });
    const opening = Math.max(0, Math.min(+(previous?.balance ?? 0), +type.carryForwardMax));
    return tx.leaveBalance.upsert({ where, create: { ...where.userId_leaveTypeId_year, opening, credited: type.yearlyQuota }, update: {} });
  }

  private async changeUsed(tx: Tx, userId: string, type: LeaveType, dates: string[], units: number) {
    const totals = new Map<number, number>();
    for (const date of dates) {
      const year = Number(date.slice(0, 4));
      totals.set(year, (totals.get(year) ?? 0) + units);
    }
    for (const [year, days] of totals) {
      const balance = await this.balance(tx, userId, type, year);
      if (days > +(balance.balance ?? 0)) conflict(`Insufficient ${type.code} balance for ${year}`);
      await tx.leaveBalance.update({ where: { id: balance.id }, data: { used: { increment: days } } });
    }
  }

  private async saveAttachment(id: string, file: Express.Multer.File) {
    const format = sniffImage(file.buffer) ?? (file.buffer.subarray(0, 5).toString() === '%PDF-' ? { ext: 'pdf', mime: 'application/pdf' } : null);
    if (!format || !file.size) invalid('Attachment must be a JPEG, PNG, or PDF');
    const key = `leave-attachments/${id}.${format.ext}`;
    await this.storage.put(key, file.buffer, format.mime);
    return key;
  }
}
