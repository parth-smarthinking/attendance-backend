import { Injectable } from '@nestjs/common';
import { Prisma, type AttendanceStatus } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { dateOnly, dayBounds, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { AuditService } from '../audit/audit.service';
import { SitesService } from '../sites/sites.service';
import { AttendanceDayService } from './core/attendance-day.service';
import type { EditAttendanceDto, ListAttendanceQuery, ListBlockedQuery, ListPunchesQuery, ReviewPunchDto } from './dto/attendance.dto';

const MAX_RANGE_DAYS = 366;

const dayInclude = {
  user: { select: { id: true, employeeCode: true, fullName: true, profilePhotoKey: true, department: { select: { id: true, name: true } } } },
  shift: { select: { id: true, name: true } },
  checkInSite: { select: { id: true, name: true } },
  checkOutSite: { select: { id: true, name: true } },
} satisfies Prisma.AttendanceDayInclude;
type DayRow = Prisma.AttendanceDayGetPayload<{ include: typeof dayInclude }>;

/** BRD 7.6: admin / manager views of attendance, punches and blocked attempts, plus the audited manual edit. */
@Injectable()
export class AttendanceAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: AccessScopeService,
    private readonly days: AttendanceDayService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly sites: SitesService,
  ) {}

  /** Resolves from/to (default: today), rejecting inverted or very long ranges. */
  async range(q: { from?: string; to?: string }): Promise<{ from: string; to: string }> {
    const today = await this.days.businessDate();
    const from = q.from ?? q.to ?? today;
    const to = q.to ?? q.from ?? today;
    if (from > to) throw new AppException('VALIDATION_ERROR', 'from must not be after to', { fields: ['from', 'to'] });
    if ((dateOnly(to).getTime() - dateOnly(from).getTime()) / 86_400_000 > MAX_RANGE_DAYS) {
      throw new AppException('VALIDATION_ERROR', `The date range can span at most ${MAX_RANGE_DAYS} days`, { fields: ['from', 'to'] });
    }
    return { from, to };
  }

  // ------------------------------------------------------------ attendance (W3) --

  async list(actor: AuthUser, q: ListAttendanceQuery) {
    const where = await this.dayWhere(actor, q);
    const [rows, total] = await Promise.all([
      this.prisma.attendanceDay.findMany({
        where, include: dayInclude, ...skipTake(q),
        orderBy: parseSort(
          q.sort,
          { date: 'attendanceDate', employee_code: 'user.employeeCode', employee_name: 'user.fullName', check_in_at: 'checkInAt', check_out_at: 'checkOutAt', worked_minutes: 'workedMinutes', late_minutes: 'lateMinutes', status: 'status' },
          [{ attendanceDate: 'desc' }, { user: { employeeCode: 'asc' } }],
        ),
      }),
      this.prisma.attendanceDay.count({ where }),
    ]);
    return pageOf(rows.map((r) => this.dayDto(r)), total, q);
  }

  /** Shared with the reports module so a report row set always matches the list. */
  async dayWhere(actor: AuthUser, q: ListAttendanceQuery): Promise<Prisma.AttendanceDayWhereInput> {
    const { from, to } = await this.range(q);
    return {
      attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) },
      ...(q.status?.length && { status: { in: q.status as AttendanceStatus[] } }),
      ...(q.is_late !== undefined && { isLate: q.is_late }),
      ...(q.is_auto_checkout !== undefined && { isAutoCheckout: q.is_auto_checkout }),
      ...(q.is_manually_edited !== undefined && { isManuallyEdited: q.is_manually_edited }),
      ...(q.site_id && { OR: [{ checkInSiteId: q.site_id }, { checkOutSiteId: q.site_id }, { user: { siteAssignments: { some: { siteId: q.site_id } } } }] }),
      user: {
        AND: [
          this.scope.userWhere(actor),
          {
            ...(q.user_id && { id: q.user_id }),
            ...(q.department_id && { departmentId: q.department_id }),
            ...(q.search && { OR: [{ fullName: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }] }),
          },
        ],
      },
    };
  }

  /** GET /attendance/:id: the day with punches, signed selfie URLs and map points (W4). */
  async detail(actor: AuthUser, id: string) {
    const day = await this.prisma.attendanceDay.findUnique({
      where: { id },
      include: { ...dayInclude, punches: { orderBy: { serverTime: 'asc' }, include: { site: { select: { id: true, name: true } }, device: { select: { model: true, platform: true } } } } },
    });
    if (!day) throw new AppException('NOT_FOUND', 'Attendance record not found');
    await this.scope.assertCanViewUser(actor, day.userId);

    const coords = await this.prisma.$queryRaw<{ id: string; lat: number | null; lng: number | null }[]>(Prisma.sql`
      SELECT id::text AS id, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM punches WHERE attendance_day_id = ${id}::uuid`);
    const at = new Map(coords.map((c) => [c.id, c]));
    const siteIds = [...new Set(day.punches.map((p) => p.siteId).filter((s): s is string => !!s))];

    return {
      ...this.dayDto(day),
      profile_photo_url: day.user.profilePhotoKey ? await this.storage.signedGetUrl(day.user.profilePhotoKey) : null,
      shift_start_at: day.shiftStartAt, shift_end_at: day.shiftEndAt, remarks: day.remarks, is_finalized: day.isFinalized,
      punches: await Promise.all(day.punches.map(async (p) => ({
        id: p.id, punch_type: p.punchType, source: p.source, is_offline: p.isOffline, synced_at: p.syncedAt, server_time: p.serverTime, device_time: p.deviceTime, location_time: p.locationTime,
        time_mismatch: p.timeMismatch, site: p.site, distance_from_site_m: p.distanceFromSiteM && Number(p.distanceFromSiteM),
        accuracy_m: p.accuracyM && Number(p.accuracyM), latitude: p.latitude && Number(p.latitude), longitude: p.longitude && Number(p.longitude),
        device: p.device, review_status: p.reviewStatus, review_remark: p.reviewRemark, reviewed_at: p.reviewedAt,
        face_result: p.faceResult, face_reference: p.faceReference, face_score: p.faceScore && Number(p.faceScore), liveness_score: p.livenessScore && Number(p.livenessScore),
        battery_pct: p.batteryPct,
        selfie_key: p.selfieDeletedAt ? null : p.selfieKey,
        selfie_url: p.selfieKey && !p.selfieDeletedAt ? await this.storage.signedGetUrl(p.selfieKey) : null, // SLF-04
      }))),
      sessions: sessionsOf(day.punches),
      map: {
        sites: await this.sites.byIds(siteIds),
        points: day.punches.filter((p) => at.get(p.id)?.lat != null).map((p) => ({ punch_id: p.id, punch_type: p.punchType, lat: at.get(p.id)!.lat, lng: at.get(p.id)!.lng, accuracy_m: p.accuracyM && Number(p.accuracyM) })),
      },
    };
  }

  /**
   * PATCH /attendance/:id (ADM-05, A-11): times are changed by adding MANUAL punches (punches are
   * never rewritten); a status can be forced. The reason is mandatory and the change is audited
   * with the before / after state.
   */
  async edit(actor: AuthUser, id: string, dto: EditAttendanceDto, meta: RequestMeta) {
    if (!dto.reason?.trim()) throw new AppException('VALIDATION_ERROR', 'A reason is required for a manual edit', { fields: ['reason'] });
    if (!dto.check_in_at && !dto.check_out_at && !dto.status) throw new AppException('VALIDATION_ERROR', 'Nothing to change', { fields: ['check_in_at', 'check_out_at', 'status'] });

    const owned = await this.prisma.attendanceDay.findFirst({ where: { id, user: this.scope.userWhere(actor) }, select: { userId: true } });
    if (!owned) throw new AppException('NOT_FOUND', 'Attendance record not found');
    const today = await this.days.businessDate();
    const reason = dto.reason.trim();
    await this.prisma.$transaction(async (tx) => {
      await this.days.lockUser(tx, owned.userId);
      const before = await tx.attendanceDay.findUnique({ where: { id }, include: dayInclude });
      if (!before) throw new AppException('NOT_FOUND', 'Attendance record not found');
      const newIn = dto.check_in_at ? new Date(dto.check_in_at) : before.checkInAt;
      const newOut = dto.check_out_at ? new Date(dto.check_out_at) : before.checkOutAt;
      if (newOut && !newIn) throw new AppException('VALIDATION_ERROR', 'A check-out needs a check-in', { fields: ['check_out_at'] });
      if (newIn && newOut && newOut < newIn) throw new AppException('VALIDATION_ERROR', 'check_out_at cannot be before check_in_at', { fields: ['check_out_at'] });
      const data: Prisma.AttendanceDayUncheckedUpdateInput = { isManuallyEdited: true, remarks: reason };

      const punch = (type: 'CHECK_IN' | 'CHECK_OUT', at: Date, siteId: string | null) =>
        tx.punch.create({ data: { userId: before.userId, attendanceDayId: id, punchType: type, source: 'MANUAL', serverTime: at, siteId, createdBy: actor.id } });

      if (dto.check_in_at) {
        const p = await punch('CHECK_IN', newIn!, before.checkInSiteId);
        Object.assign(data, { checkInPunchId: p.id, checkInAt: newIn });
      }
      if (dto.check_out_at) {
        const p = await punch('CHECK_OUT', newOut!, before.checkOutSiteId ?? before.checkInSiteId);
        Object.assign(data, { checkOutPunchId: p.id, checkOutAt: newOut, isAutoCheckout: false, checkOutSiteId: before.checkOutSiteId ?? before.checkInSiteId });
      }
      await tx.attendanceDay.update({ where: { id }, data });
      const closed = before.isFinalized || ymd(before.attendanceDate) < today;
      await this.days.recompute(tx, id, { force: true, closed });
      if (dto.status) await tx.attendanceDay.update({ where: { id }, data: { status: dto.status } });

      const after = await tx.attendanceDay.findUniqueOrThrow({ where: { id }, include: dayInclude });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'EDIT_ATTENDANCE', entityType: 'attendance_day', entityId: id, before: this.dayDto(before), after: this.dayDto(after), reason, meta }, tx);
    });
    return this.detail(actor, id);
  }

  // ----------------------------------------------------------------- punches (W5) --

  async punches(actor: AuthUser, q: ListPunchesQuery) {
    const where = await this.punchWhere(actor, q);
    const [rows, total] = await Promise.all([
      this.prisma.punch.findMany({
        where, ...skipTake(q),
        orderBy: parseSort(q.sort, { time: 'serverTime', employee: 'user.fullName', distance: 'distanceFromSiteM', accuracy: 'accuracyM', face_score: 'faceScore' }, [{ serverTime: 'desc' }]),
        include: { user: { select: { id: true, fullName: true, employeeCode: true } }, site: { select: { id: true, name: true } }, device: { select: { model: true, platform: true } } },
      }),
      this.prisma.punch.count({ where }),
    ]);
    return pageOf(rows.map((p) => ({
      id: p.id, attendance_day_id: p.attendanceDayId, server_time: p.serverTime, device_time: p.deviceTime, time_mismatch: p.timeMismatch,
      user: { id: p.user.id, full_name: p.user.fullName, employee_code: p.user.employeeCode }, punch_type: p.punchType, source: p.source, is_offline: p.isOffline, synced_at: p.syncedAt, site: p.site,
      distance_from_site_m: p.distanceFromSiteM && Number(p.distanceFromSiteM), accuracy_m: p.accuracyM && Number(p.accuracyM),
      latitude: p.latitude && Number(p.latitude), longitude: p.longitude && Number(p.longitude), device: p.device,
      selfie_key: p.selfieDeletedAt ? null : p.selfieKey, review_status: p.reviewStatus, review_remark: p.reviewRemark,
      face_result: p.faceResult, face_reference: p.faceReference, face_score: p.faceScore && Number(p.faceScore), liveness_score: p.livenessScore && Number(p.livenessScore),
    })), total, q);
  }

  async punchWhere(actor: AuthUser, q: ListPunchesQuery): Promise<Prisma.PunchWhereInput> {
    const { from, to } = await this.range(q);
    return {
      serverTime: dayBounds(from, to, await this.days.timezone()),
      ...(q.site_id && { siteId: q.site_id }),
      ...(q.type && { punchType: q.type }),
      ...(q.review_status && { reviewStatus: q.review_status }),
      ...(q.time_mismatch !== undefined && { timeMismatch: q.time_mismatch }),
      // punches from before Phase 3 have no face result: they count as NOT_CHECKED
      ...(q.face_result && (q.face_result === 'NOT_CHECKED' ? { OR: [{ faceResult: 'NOT_CHECKED' as const }, { faceResult: null }] } : { faceResult: q.face_result })),
      user: { AND: [this.scope.userWhere(actor), { ...(q.user_id && { id: q.user_id }), ...(q.search && { OR: [{ fullName: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }] }) }] },
    };
  }

  /** SLF-06 / PATCH /punches/:id/review */
  async review(actor: AuthUser, id: string, dto: ReviewPunchDto, meta: RequestMeta) {
    const before = await this.prisma.punch.findFirst({ where: { id, user: this.scope.userWhere(actor) }, select: { id: true, reviewStatus: true, reviewRemark: true } });
    if (!before) throw new AppException('NOT_FOUND', 'Punch not found');
    return this.prisma.$transaction(async (tx) => {
      const p = await tx.punch.update({ where: { id }, data: { reviewStatus: dto.review_status, reviewRemark: dto.remark ?? null, reviewedBy: actor.id, reviewedAt: new Date() } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'REVIEW_PUNCH', entityType: 'punch', entityId: id, before, after: { reviewStatus: p.reviewStatus, reviewRemark: p.reviewRemark }, reason: dto.remark, meta }, tx);
      return { id: p.id, review_status: p.reviewStatus, review_remark: p.reviewRemark, reviewed_at: p.reviewedAt };
    });
  }

  // ------------------------------------------------------- blocked attempts (W6) --

  async blocked(actor: AuthUser, q: ListBlockedQuery) {
    const where = await this.blockedWhere(actor, q);
    const [rows, total, summary] = await Promise.all([
      this.prisma.blockedAttempt.findMany({
        where, ...skipTake(q),
        orderBy: parseSort(q.sort, { time: 'serverTime', employee: 'user.fullName', reason: 'reason' }, [{ serverTime: 'desc' }]),
        include: { user: { select: { id: true, fullName: true, employeeCode: true } }, nearestSite: { select: { id: true, name: true } }, device: { select: { model: true, platform: true } } },
      }),
      this.prisma.blockedAttempt.count({ where }),
      this.prisma.blockedAttempt.groupBy({ by: ['reason'], where, _count: { _all: true } }),
    ]);
    const page = pageOf(rows.map((b) => ({
      id: b.id, server_time: b.serverTime, user: { id: b.user.id, full_name: b.user.fullName, employee_code: b.user.employeeCode },
      attempt_type: b.attemptType, reason: b.reason, nearest_site: b.nearestSite, distance_from_site_m: b.distanceFromSiteM && Number(b.distanceFromSiteM),
      accuracy_m: b.accuracyM && Number(b.accuracyM), latitude: b.latitude && Number(b.latitude), longitude: b.longitude && Number(b.longitude),
      device_uid: b.deviceUid, device: b.device, is_mocked: b.isMocked, is_rooted: b.isRooted, source: b.source, details: b.details,
    })), total, q);
    return { ...page, meta: { ...page.meta, summary: Object.fromEntries(summary.map((s) => [s.reason, s._count._all])) } };
  }

  async blockedWhere(actor: AuthUser, q: ListBlockedQuery): Promise<Prisma.BlockedAttemptWhereInput> {
    const { from, to } = await this.range(q);
    return {
      serverTime: dayBounds(from, to, await this.days.timezone()),
      ...(q.reason?.length && { reason: { in: q.reason } }),
      ...(q.source && { source: q.source }),
      user: { AND: [this.scope.userWhere(actor), { ...(q.user_id && { id: q.user_id }), ...(q.search && { OR: [{ fullName: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }] }) }] },
    };
  }

  // ------------------------------------------------------------------ mapping --

  dayDto(r: DayRow) {
    return {
      id: r.id, date: ymd(r.attendanceDate),
      user: { id: r.user.id, employee_code: r.user.employeeCode, full_name: r.user.fullName, profile_photo_key: r.user.profilePhotoKey },
      department: r.user.department, shift: r.shift,
      check_in_at: r.checkInAt, check_out_at: r.checkOutAt, check_in_site: r.checkInSite, check_out_site: r.checkOutSite,
      status: r.status, worked_minutes: r.workedMinutes, break_minutes: r.breakMinutes, away_minutes: r.awayMinutes, late_minutes: r.lateMinutes, early_exit_minutes: r.earlyExitMinutes, overtime_minutes: r.overtimeMinutes,
      flags: { is_late: r.isLate, is_early_exit: r.isEarlyExit, is_auto_checkout: r.isAutoCheckout, is_manually_edited: r.isManuallyEdited, worked_on_off_day: r.workedOnOffDay },
    };
  }
}

/** Check-in → check-out pairs of a day, in order (several a day when the employee checks out and in again). */
export function sessionsOf(punches: { punchType: string; serverTime: Date; batteryPct?: number | null }[]) {
  const sessions: { check_in_at: Date; check_out_at: Date | null; check_in_battery_pct: number | null; check_out_battery_pct: number | null }[] = [];
  for (const p of [...punches].sort((a, b) => +a.serverTime - +b.serverTime)) {
    const last = sessions[sessions.length - 1];
    if (p.punchType === 'CHECK_IN') {
      if (!last || last.check_out_at) sessions.push({ check_in_at: p.serverTime, check_out_at: null, check_in_battery_pct: p.batteryPct ?? null, check_out_battery_pct: null });
    } else if (p.punchType === 'CHECK_OUT' && last && !last.check_out_at) {
      last.check_out_at = p.serverTime;
      last.check_out_battery_pct = p.batteryPct ?? null;
    }
  }
  return sessions;
}
