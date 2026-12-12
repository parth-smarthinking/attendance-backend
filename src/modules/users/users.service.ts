import { Injectable } from '@nestjs/common';
import { Prisma, type UserRole } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import { toE164 } from '../../common/utils/phone';
import type { RequestMeta } from '../../common/utils/request';
import { addDays, businessDateString, dateOnly, fromDbTime, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { PasswordService } from '../auth/password.service';
import { TokenService } from '../auth/token.service';
import { datedShiftInclude, resolveShiftAssignment } from '../shifts/shift-resolver.service';
import { SettingsService } from '../settings/settings.service';
import type { AssignShiftDto, CreateUserDto, ListUsersQuery, ReplaceSitesDto, UpdateUserDto } from './dto/user.dto';

type Tx = Prisma.TransactionClient;
const ADMIN_TIER: UserRole[] = ['SUPER_ADMIN', 'ADMIN'];

const listInclude = (date: string) => ({
  department: { select: { id: true, name: true, code: true } },
  manager: { select: { id: true, fullName: true, employeeCode: true } },
  group: { select: { id: true, name: true } },
  siteAssignments: { include: { site: { select: { id: true, code: true, name: true } } }, orderBy: [{ isPrimary: 'desc' as const }, { assignedAt: 'asc' as const }] },
  shiftAssignments: { include: datedShiftInclude(dateOnly(date)), orderBy: { effectiveFrom: 'desc' as const } },
  devices: { select: { id: true, status: true, model: true, platform: true, lastSeenAt: true }, orderBy: { createdAt: 'desc' as const } },
} satisfies Prisma.UserInclude);

type UserRow = Prisma.UserGetPayload<{ include: ReturnType<typeof listInclude> }>;

/**
 * ADM-03, SHF-03, SITE-06, AUTH-07: employees and admins. Super Admins create admins; an Admin creates employees,
 * who always work under that Admin (`manager_id`), and can put them in their own groups.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scope: AccessScopeService,
    private readonly settings: SettingsService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly storage: StorageService,
  ) {}

  // ----------------------------------------------------------------- reads ---

  async list(actor: AuthUser, q: ListUsersQuery) {
    const where = await this.listWhere(actor, q);
    const today = await this.today();
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        include: listInclude(today),
        orderBy: parseSort(
          q.sort,
          { employee_code: 'employeeCode', full_name: 'fullName', department: 'department.name', last_login_at: 'lastLoginAt', created_at: 'createdAt' },
          [{ employeeCode: 'asc' }],
        ),
        ...skipTake(q),
      }),
      this.prisma.user.count({ where }),
    ]);
    return pageOf(rows.map((r) => this.toDto(r, today)), total, q);
  }

  async listWhere(actor: AuthUser, q: ListUsersQuery): Promise<Prisma.UserWhereInput> {
    return {
      AND: [
        this.scope.userWhere(actor),
        {
          ...(q.status && { status: q.status }),
          ...(q.role && { role: q.role }),
          ...(q.department_id && { departmentId: q.department_id }),
          ...(q.manager_id && { managerId: q.manager_id }),
          ...(q.group_id && { groupId: q.group_id }),
          ...(q.is_attendance_tracked !== undefined && { isAttendanceTracked: q.is_attendance_tracked }),
          ...(q.site_id && { siteAssignments: { some: { siteId: q.site_id } } }),
          ...(q.search && {
            OR: [
              { fullName: { contains: q.search, mode: 'insensitive' } },
              { employeeCode: { contains: q.search, mode: 'insensitive' } },
              { phone: { contains: q.search.replace(/\s+/g, '') } },
            ],
          }),
        },
      ],
    };
  }

  async get(actor: AuthUser, id: string) {
    await this.scope.assertCanViewUser(actor, id);
    const today = await this.today();
    const row = await this.prisma.user.findFirst({ where: { id, deletedAt: null }, include: listInclude(today) });
    if (!row) throw new AppException('NOT_FOUND', 'User not found');
    const dto = this.toDto(row, today);
    const history = await this.prisma.userShift.findMany({ where: { userId: id }, include: { shift: { select: { name: true } } }, orderBy: { effectiveFrom: 'desc' }, take: 24 });
    const cutoff = dateOnly(addDays(today, -29));
    const [devices, recent] = await Promise.all([
      this.prisma.device.findMany({ where: { userId: id }, orderBy: { createdAt: 'desc' }, take: 20 }),
      this.prisma.attendanceDay.findMany({
        where: { userId: id, attendanceDate: { gte: cutoff, lte: dateOnly(today) } },
        orderBy: { attendanceDate: 'desc' },
        select: { id: true, attendanceDate: true, checkInAt: true, checkOutAt: true, workedMinutes: true, status: true },
      }),
    ]);
    return {
      ...dto,
      recent_attendance: recent.map((day) => ({
        id: day.id, attendance_date: ymd(day.attendanceDate), check_in_at: day.checkInAt,
        check_out_at: day.checkOutAt, worked_minutes: day.workedMinutes, status: day.status,
      })),
      shift_history: history.map((h) => ({ id: h.id, shift_id: h.shiftId, shift_name: h.shift.name, effective_from: ymd(h.effectiveFrom), effective_to: h.effectiveTo ? ymd(h.effectiveTo) : null, week_off_override: h.hasWeekOffOverride ? h.weekOffOverride : null })),
      device_history: devices.map((d) => ({ id: d.id, device_uid: d.deviceUid, platform: d.platform, model: d.model, os_version: d.osVersion, app_version: d.appVersion, status: d.status, is_rooted: d.isRooted, is_emulator: d.isEmulator, approved_at: d.approvedAt, remark: d.remark, last_seen_at: d.lastSeenAt, created_at: d.createdAt })),
    };
  }

  /** GET /me/profile (M9): the caller's own record, no history. */
  async profile(userId: string, deviceId: string | null) {
    const today = await this.today();
    const row = await this.prisma.user.findFirstOrThrow({ where: { id: userId, deletedAt: null }, include: listInclude(today) });
    const { id, employee_code, full_name, phone, email, role, department, manager, designation, date_of_joining, profile_photo_key, sites, shift, device } = this.toDto(row, today);
    const currentDevice = row.devices.find((entry) => entry.id === deviceId);
    return {
      id, employee_code, full_name, phone, email, role, department, manager, designation, date_of_joining, profile_photo_key, sites, shift,
      device: currentDevice ? { id: currentDevice.id, status: currentDevice.status, model: currentDevice.model, platform: currentDevice.platform, last_seen_at: currentDevice.lastSeenAt } : device,
    };
  }

  // ---------------------------------------------------------------- writes ---

  async create(dto: CreateUserDto, actor: AuthUser, meta: RequestMeta) {
    const role: UserRole = dto.role ?? 'EMPLOYEE';
    this.assertCanManageRole(actor, role);
    const managerId = this.placement(actor, role, dto.manager_id);
    const input = await this.normalise({ ...dto, manager_id: managerId }, role, actor.companyId);
    const groupId = await this.groupFor(dto.group_id, managerId ?? null, actor.companyId);
    const today = await this.today();
    // A-28: employees are tracked by default; admins only when asked.
    const tracked = dto.is_attendance_tracked ?? role === 'EMPLOYEE';
    if (tracked && role === 'EMPLOYEE' && (!dto.site_ids?.length || !dto.shift_id)) {
      throw new AppException('VALIDATION_ERROR', 'Tracked employees need site_ids, primary_site_id and shift_id', { fields: ['site_ids', 'shift_id'] });
    }
    try {
      const id = await this.prisma.$transaction(async (tx) => {
        const created = await this.createCore(tx, { ...input, managerId: managerId ?? null, groupId, role, isAttendanceTracked: tracked, mfaEnabled: dto.mfa_enabled ?? false } as never, actor);
        if (dto.site_ids?.length) await this.replaceSitesCore(tx, created.id, dto.site_ids, dto.primary_site_id ?? dto.site_ids[0], actor.id);
        if (dto.shift_id) await this.assignShiftCore(tx, created.id, dto.shift_id, dto.shift_effective_from ?? dto.date_of_joining ?? today, dto.week_off_override ?? null);
        const after = await tx.user.findUniqueOrThrow({ where: { id: created.id }, include: listInclude(today) });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'user', entityId: created.id, after: this.toDto(after, today), meta }, tx);
        return created.id;
      });
      return await this.get(actor, id);
    } catch (e) {
      throw this.mapError(e);
    }
  }

  async update(id: string, dto: UpdateUserDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.requireUser(id, actor);
    this.assertCanManageRole(actor, before.role);
    const role = dto.role ?? before.role;
    if (dto.role) {
      this.assertCanManageRole(actor, dto.role);
      if (id === actor.id && dto.role !== before.role) throw new AppException('FORBIDDEN', 'You cannot change your own role');
    }
    const managerId = this.placement(actor, role, dto.manager_id, before.managerId);
    const input = await this.normalise({ ...dto, manager_id: managerId, email: dto.email === undefined ? before.email : dto.email }, role, actor.companyId, id);
    const owner = managerId === undefined ? before.managerId : managerId;
    // a new admin keeps the person only in a group of theirs
    const groupId = dto.group_id !== undefined ? await this.groupFor(dto.group_id, owner, actor.companyId)
      : owner !== before.managerId ? null : undefined;
    Object.assign(input, { managerId, groupId });
    const today = await this.today();
    const beforeDto = this.toDto(await this.prisma.user.findFirstOrThrow({ where: { id }, include: listInclude(today) }), today);
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.updateCore(tx, id, input, role, dto, before);
        const after = await tx.user.findUniqueOrThrow({ where: { id }, include: listInclude(today) });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'user', entityId: id, before: beforeDto, after: this.toDto(after, today), meta }, tx);
        // a role change or new password invalidates live sessions
        if (dto.role && dto.role !== before.role) await this.tokens.revokeAllForUser(id, tx);
      });
      return await this.get(actor, id);
    } catch (e) {
      throw this.mapError(e);
    }
  }

  /** AUTH-07: deactivating revokes every token immediately. */
  async deactivate(id: string, actor: AuthUser, meta: RequestMeta) {
    if (id === actor.id) throw new AppException('FORBIDDEN', 'You cannot deactivate yourself');
    const user = await this.requireUser(id, actor);
    this.assertCanManageRole(actor, user.role);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { status: 'INACTIVE' } });
      await this.tokens.revokeAllForUser(id, tx);
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'DEACTIVATE', entityType: 'user', entityId: id, before: { status: user.status }, after: { status: 'INACTIVE' }, meta }, tx);
    });
    return this.get(actor, id);
  }

  async activate(id: string, actor: AuthUser, meta: RequestMeta) {
    const user = await this.requireUser(id, actor);
    this.assertCanManageRole(actor, user.role);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { status: 'ACTIVE' } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'ACTIVATE', entityType: 'user', entityId: id, before: { status: user.status }, after: { status: 'ACTIVE' }, meta }, tx);
    });
    return this.get(actor, id);
  }

  async replaceSites(id: string, dto: ReplaceSitesDto, actor: AuthUser, meta: RequestMeta) {
    const user = await this.requireUser(id, actor);
    this.assertCanManageRole(actor, user.role);
    if (dto.site_ids.length && !dto.primary_site_id && dto.site_ids.length > 1) {
      throw new AppException('VALIDATION_ERROR', 'primary_site_id is required', { fields: ['primary_site_id'] });
    }
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.userSite.findMany({ where: { userId: id }, select: { siteId: true, isPrimary: true } });
      await this.replaceSitesCore(tx, id, dto.site_ids, dto.primary_site_id ?? dto.site_ids[0], actor.id);
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'ASSIGN_SITES', entityType: 'user', entityId: id, before, after: { site_ids: dto.site_ids, primary_site_id: dto.primary_site_id ?? dto.site_ids[0] ?? null }, meta }, tx);
    });
    return this.get(actor, id);
  }

  async assignShift(id: string, dto: AssignShiftDto, actor: AuthUser, meta: RequestMeta) {
    const user = await this.requireUser(id, actor);
    this.assertCanManageRole(actor, user.role);
    try {
      await this.prisma.$transaction(async (tx) => {
        const before = await tx.userShift.findMany({ where: { userId: id }, orderBy: { effectiveFrom: 'asc' } });
        await this.assignShiftCore(tx, id, dto.shift_id, dto.effective_from, dto.week_off_override ?? null);
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'ASSIGN_SHIFT', entityType: 'user', entityId: id, before, after: { shift_id: dto.shift_id, effective_from: dto.effective_from, week_off_override: dto.week_off_override ?? null }, meta }, tx);
      });
    } catch (e) {
      throw this.mapError(e);
    }
    return this.get(actor, id);
  }

  /** POST /users/:id/photo. JPEG/PNG up to 2 MB, stored under profiles/{user_id}/. */
  async setPhoto(id: string, file: Express.Multer.File | undefined, actor: AuthUser, meta: RequestMeta) {
    const user = await this.requireUser(id, actor);
    this.assertCanManageRole(actor, user.role);
    const kind = file && sniffImage(file.buffer);
    if (!file || !kind) throw new AppException('VALIDATION_ERROR', 'photo must be a JPEG or PNG image', { fields: ['photo'] });
    if (file.size > 2 * 1024 * 1024) throw new AppException('VALIDATION_ERROR', 'photo must be at most 2 MB', { fields: ['photo'] });
    const key = `profiles/${id}/${randomUUID()}.${kind.ext}`;
    await this.storage.put(key, file.buffer, kind.mime);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { profilePhotoKey: key } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE_PHOTO', entityType: 'user', entityId: id, before: { profile_photo_key: user.profilePhotoKey }, after: { profile_photo_key: key }, meta }, tx);
    });
    if (user.profilePhotoKey) await this.storage.remove(user.profilePhotoKey);
    return this.get(actor, id);
  }

  // --------------------------------------------- shared with CSV import ------

  /** Validates and normalises the scalar fields shared by create, update and import. */
  async normalise(
    dto: Partial<CreateUserDto>,
    role: UserRole,
    companyId: string,
    excludeUserId?: string,
    db: Pick<Tx, 'user' | 'department'> = this.prisma,
  ): Promise<Omit<Prisma.UserUncheckedCreateInput, 'role' | 'employeeCode' | 'fullName'> & { employeeCode?: string; fullName?: string }> {
    const fields: string[] = [];
    const phone = dto.phone === undefined ? undefined : toE164(dto.phone);
    if (dto.phone !== undefined && !phone) fields.push('phone');
    const email = dto.email === undefined ? undefined : dto.email ? dto.email.trim().toLowerCase() : null;
    if (role !== 'EMPLOYEE' && (email === null || email === undefined)) fields.push('email');
    if (dto.password !== undefined && !PasswordService.isStrongEnough(dto.password)) fields.push('password');
    if (dto.password !== undefined && role === 'EMPLOYEE') fields.push('password');
    if (fields.length) {
      throw new AppException('VALIDATION_ERROR', 'Some fields are invalid', {
        fields: fields.map((f) => ({ field: f, message: f === 'email' ? 'email is required for admins' : f === 'password' ? 'password needs 10+ characters with upper, lower case and a digit, and only applies to web roles' : 'invalid phone number' })),
      });
    }
    if (dto.department_id) {
      if (!(await db.department.count({ where: { id: dto.department_id, isActive: true, companyId } }))) throw invalid('department_id', 'Unknown or inactive department');
    }
    if (dto.manager_id) {
      if (dto.manager_id === excludeUserId) throw invalid('manager_id', 'A user cannot work under themself');
      const mgr = await db.user.findFirst({ where: { id: dto.manager_id, deletedAt: null, status: 'ACTIVE', companyId }, select: { role: true } });
      if (!mgr || mgr.role === 'EMPLOYEE') throw invalid('manager_id', 'manager_id must be an active Admin');
    }
    return {
      employeeCode: dto.employee_code?.trim().toUpperCase(),
      fullName: dto.full_name?.trim(),
      phone: phone ?? undefined,
      email,
      departmentId: dto.department_id,
      managerId: dto.manager_id,
      designation: dto.designation,
      dateOfJoining: dto.date_of_joining ? dateOnly(dto.date_of_joining) : dto.date_of_joining === null ? null : undefined,
      passwordHash: dto.password ? await this.passwords.hash(dto.password) : undefined,
      ...(dto.password ? { passwordChangedAt: new Date() } : {}),
    } as never;
  }

  async createCore(tx: Tx, input: Awaited<ReturnType<UsersService['normalise']>> & { role: UserRole; isAttendanceTracked: boolean; mfaEnabled: boolean }, actor: AuthUser) {
    return tx.user.create({ data: { ...input, companyId: actor.companyId } as Prisma.UserUncheckedCreateInput });
  }

  async updateCore(tx: Tx, id: string, input: Awaited<ReturnType<UsersService['normalise']>>, role: UserRole, dto: UpdateUserDto, before: { role: UserRole }) {
    await tx.user.update({
      where: { id },
      data: {
        ...(input as Prisma.UserUncheckedUpdateInput),
        role: dto.role,
        isAttendanceTracked: dto.is_attendance_tracked,
        mfaEnabled: dto.mfa_enabled,
        ...(dto.role && before.role !== dto.role && role === 'EMPLOYEE' ? { passwordHash: null, mfaEnabled: false } : {}),
      },
    });
  }

  async replaceSitesCore(tx: Tx, userId: string, siteIds: string[], primaryId: string | undefined, actorId: string) {
    if (siteIds.length) {
      const found = await tx.site.count({ where: { id: { in: siteIds }, deletedAt: null, company: { users: { some: { id: userId } } } } });
      if (found !== siteIds.length) throw invalid('site_ids', 'One or more sites do not exist');
      if (!primaryId || !siteIds.includes(primaryId)) throw invalid('primary_site_id', 'primary_site_id must be one of site_ids');
    }
    await tx.userSite.deleteMany({ where: { userId, siteId: { notIn: siteIds } } });
    await tx.userSite.updateMany({ where: { userId }, data: { isPrimary: false } }); // unique "one primary" index: clear first
    for (const siteId of siteIds) {
      await tx.userSite.upsert({
        where: { userId_siteId: { userId, siteId } },
        create: { userId, siteId, isPrimary: siteId === primaryId, assignedBy: actorId },
        update: { isPrimary: siteId === primaryId },
      });
    }
  }

  /** SHF-03: one shift at a time; history kept. The new row starts on `effectiveFrom`. */
  async assignShiftCore(tx: Tx, userId: string, shiftId: string, effectiveFrom: string, weekOffOverride: number[] | null) {
    const shift = await tx.shift.findFirst({ where: { id: shiftId, company: { users: { some: { id: userId } } } }, select: { isActive: true } });
    if (!shift || !shift.isActive) throw invalid('shift_id', 'Unknown or inactive shift');
    const from = dateOnly(effectiveFrom);
    const today = dateOnly(await this.today());

    // rows that already took effect on/after the new start cannot be rewritten
    const clash = await tx.userShift.findFirst({ where: { userId, effectiveFrom: { gte: from, lte: today } } });
    if (clash) throw new AppException('CONFLICT', `A shift assignment already starts on ${ymd(clash.effectiveFrom)}`);
    // future rows are replaced
    await tx.userShift.deleteMany({ where: { userId, effectiveFrom: { gte: from } } });
    // trim the row that spans the new start
    await tx.userShift.updateMany({
      where: { userId, effectiveFrom: { lt: from }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] },
      data: { effectiveTo: dateOnly(addDays(effectiveFrom, -1)) },
    });
    await tx.userShift.create({ data: { userId, shiftId, effectiveFrom: from, weekOffOverride: weekOffOverride ?? undefined, hasWeekOffOverride: weekOffOverride !== null } });
  }

  /**
   * Who a user works under. Only employees work under an admin. An Admin's employees are always their own; a Super
   * Admin may place an employee under any active admin, or none. `undefined` leaves an existing value alone.
   */
  placement(actor: AuthUser, role: UserRole, requested: string | null | undefined, current?: string | null): string | null | undefined {
    if (role !== 'EMPLOYEE') {
      if (requested) throw invalid('manager_id', 'Only employees work under an admin');
      return current === null ? undefined : null; // create: none; update: clear any old one
    }
    if (actor.role === 'SUPER_ADMIN') return requested;
    if (requested !== undefined && requested !== actor.id) throw new AppException('FORBIDDEN', 'Admins can only add employees under themselves');
    return current === undefined ? actor.id : undefined;
  }

  /** A group must belong to the admin the person works under. */
  async groupFor(groupId: string | null | undefined, ownerId: string | null, companyId: string, db: Pick<Tx, 'userGroup'> = this.prisma): Promise<string | null> {
    if (!groupId) return null;
    if (!ownerId || !(await db.userGroup.count({ where: { id: groupId, ownerId, companyId } }))) {
      throw invalid('group_id', 'group_id must be a group of the admin this person works under');
    }
    return groupId;
  }

  async requireUser(id: string, actor: AuthUser) {
    const u = await this.prisma.user.findFirst({ where: { AND: [this.scope.userWhere(actor), { id }] } });
    if (!u) throw new AppException('NOT_FOUND', 'User not found');
    return u;
  }

  /** BRD 3: only Super Admin creates / edits admins; an Admin manages the employees under them (see `requireUser`). */
  assertCanManageRole(actor: AuthUser, targetRole: UserRole) {
    if (ADMIN_TIER.includes(targetRole) && actor.role !== 'SUPER_ADMIN') {
      throw new AppException('FORBIDDEN', 'Only a Super Admin can create or edit admins');
    }
  }

  mapError(e: unknown): unknown {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      // with the pg driver adapter the violated constraint is nested in meta, so search all of it
      const target = JSON.stringify(e.meta ?? {});
      const field = target.includes('phone') ? 'phone' : target.includes('email') ? 'email' : target.includes('employee_code') ? 'employee_code' : 'value';
      const what = field === 'phone' ? 'phone number' : field === 'employee_code' ? 'employee code' : field;
      return new AppException('CONFLICT', `A user with this ${what} already exists`, { field });
    }
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2004') {
      return new AppException('CONFLICT', 'Shift assignments overlap');
    }
    // exclusion constraint violation (user_shifts_no_overlap) surfaces as a raw 23P01
    if (e instanceof Error && /user_shifts_no_overlap|23P01/.test(e.message)) return new AppException('CONFLICT', 'Shift assignments overlap');
    return e;
  }

  private async today(): Promise<string> {
    return businessDateString(new Date(), await this.settings.get('timezone'));
  }

  toDto(u: UserRow, today: string) {
    const d = dateOnly(today).getTime();
    const current = u.shiftAssignments.find((s) => s.effectiveFrom.getTime() <= d && (!s.effectiveTo || s.effectiveTo.getTime() >= d));
    const resolved = current && resolveShiftAssignment(current);
    const approved = u.devices.find((x) => x.status === 'APPROVED');
    const device = approved ?? u.devices[0] ?? null;
    return {
      id: u.id, employee_code: u.employeeCode, full_name: u.fullName, phone: u.phone, email: u.email, role: u.role, status: u.status,
      department: u.department && { id: u.department.id, name: u.department.name, code: u.department.code },
      manager: u.manager && { id: u.manager.id, full_name: u.manager.fullName, employee_code: u.manager.employeeCode },
      group: u.group && { id: u.group.id, name: u.group.name },
      designation: u.designation, date_of_joining: u.dateOfJoining ? ymd(u.dateOfJoining) : null,
      profile_photo_key: u.profilePhotoKey, is_attendance_tracked: u.isAttendanceTracked, mfa_enabled: u.mfaEnabled,
      last_login_at: u.lastLoginAt,
      sites: u.siteAssignments.map((a) => ({ id: a.site.id, code: a.site.code, name: a.site.name, is_primary: a.isPrimary })),
      shift: current && resolved && { id: resolved.shift.id, name: resolved.shift.name, start: fromDbTime(resolved.shift.startTime), end: fromDbTime(resolved.shift.endTime), effective_from: ymd(current.effectiveFrom), week_off_override: current.hasWeekOffOverride ? current.weekOffOverride : null },
      device: device && { id: device.id, status: device.status, model: device.model, platform: device.platform, last_seen_at: device.lastSeenAt },
    };
  }
}

export function invalid(field: string, message: string) {
  return new AppException('VALIDATION_ERROR', message, { fields: [{ field, message }] });
}

/** Magic-byte check: the client's Content-Type is not trusted (SELFIE_INVALID / photo uploads). */
export function sniffImage(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  return null;
}
