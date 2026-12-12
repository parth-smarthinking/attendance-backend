import { AlertService } from '../alerts/alert.service';
import { Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { Prisma, type BlockReason, type Device, type PunchType } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import type { ErrorCode } from '../../common/errors/error-codes';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { businessDateString, dateOnly, wallClock, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { FaceVerifierService, type FaceCheck } from '../face/face-verifier.service';
import { SettingsService } from '../settings/settings.service';
import { GeofenceService, type SiteMatch } from '../sites/geofence.service';
import { ShiftResolver } from '../shifts/shift-resolver.service';
import { sniffImage } from '../users/users.service';
import { TravelService } from '../travel/travel.service';
import { AttendanceDayService } from './core/attendance-day.service';
import type { ClientEventDto, PunchDto } from './dto/punch.dto';

const MAX_SELFIE_BYTES = 2 * 1024 * 1024; // SLF / 5.1 step 10
const REPLAY_WINDOW_MS = 120_000;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** A site, or a place of an approved trip. */
type TravelMatch = SiteMatch & { travel?: { requestId: string; destinationId: string; otherPlace: boolean } };

/** Great-circle distance in metres (the trip's other places are small circles, so this is precise enough). */
export function metresBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180, dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A validation step failed: becomes a blocked_attempts row and a 422 (BRD 5.1). */
class Block extends Error {
  constructor(
    public readonly reason: BlockReason,
    message: string,
    public readonly details?: Record<string, unknown>,
    public readonly nearestSiteId?: string,
    public readonly distanceM?: number,
  ) {
    super(message);
  }
}

export interface PunchResult {
  punch_id: string;
  punch_type: PunchType;
  server_time: string;
  site: { id: string; name: string } | null;
  distance_from_site_m: number | null;
  status: string;
  late_minutes: number;
  early_exit_minutes: number;
  worked_minutes: number | null;
  is_offline?: boolean;
}

/**
 * ATT-01..10, LOC-04..11, SLF-01..03. The server is the only judge of a punch: it runs the
 * checks of BRD 5.1 in the fixed order, stops at the first failure, stores a blocked attempt with
 * that reason and answers 422 with the code. Step 1 (token, active user) is the global JwtAuthGuard.
 */
@Injectable()
export class PunchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: AlertService,
    private readonly settings: SettingsService,
    private readonly geofence: GeofenceService,
    private readonly days: AttendanceDayService,
    private readonly shifts: ShiftResolver,
    private readonly storage: StorageService,
    private readonly face: FaceVerifierService,
    private readonly travel: TravelService,
  ) {}

  async punch(type: PunchType, actor: AuthUser, dto: PunchDto, file: Express.Multer.File | undefined, meta: RequestMeta, offline = false): Promise<PunchResult> {
    const now = new Date();
    const at = offline ? new Date(dto.location_time) : now;
    const tz = await this.days.timezone(); // warm the settings cache before reserving a database connection
    let uploadedKey: string | undefined;
    // FACE-02: ask the face service before taking the user lock; the result is applied after the selfie check (step 11).
    const face = file && file.size > 0 && file.size <= MAX_SELFIE_BYTES && sniffImage(file.buffer) ? await this.face.verify(actor.id, file.buffer, type, at) : null;

    type Outcome = { data: PunchResult } | { error: { code: BlockReason; message: string; details?: Record<string, unknown> } };
    const outcome = await this.prisma.$transaction(async (tx): Promise<Outcome> => {
      await this.days.lockUser(tx, actor.id);
      const where = { userId_key: { userId: actor.id, key: dto.idempotency_key } };
      const prior = await tx.punchRequestResult.findUnique({ where });
      if (prior && prior.expiresAt > now) {
        if (prior.punchType !== type || prior.sessionId !== actor.sessionId || prior.deviceUid !== meta.deviceUid) {
          throw new AppException('CONFLICT', 'This idempotency key belongs to another punch request');
        }
        return prior.outcome as unknown as Outcome;
      }
      const saved = await tx.punch.findUnique({ where: { idempotencyKey: dto.idempotency_key }, include: { site: { select: { id: true, name: true } }, attendanceDay: true } });
      if (saved && offline && saved.isOffline && saved.userId === actor.id && saved.punchType === type && saved.serverTime.getTime() === at.getTime()) {
        const device = await this.boundDevice(tx, actor, meta);
        if (device?.id === saved.deviceId && device?.status === 'APPROVED' && !device.isRooted && !device.isEmulator) {
          return { data: this.result(saved.id, at, type, saved.site, saved.distanceFromSiteM === null ? null : Number(saved.distanceFromSiteM), saved.attendanceDay, true) };
        }
      }
      if (saved) {
        throw new AppException('CONFLICT', 'This idempotency key was already used. Start a new punch');
      }

      const user = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { status: true, isAttendanceTracked: true } });
      if (user.status !== 'ACTIVE') throw new AppException('USER_INACTIVE', 'Your account is deactivated');
      if (!user.isAttendanceTracked) throw new AppException('FORBIDDEN', 'Your account does not mark attendance');

      const device = await this.boundDevice(tx, actor, meta);
      let result: Outcome;
      try {
        await this.checkDevice(tx, device, dto);
        await this.settings.requireAppVersion(meta.appVersion ?? device?.appVersion);
        this.checkMock(dto);
        await this.checkFreshness(dto, now, offline);
        const site = await this.checkLocation(tx, actor.id, dto, at);
        const dateYmd = await this.checkWindowAndState(tx, type, actor.id, at, tz, offline);
        const selfie = await this.checkSelfie(file);
        this.checkFace(face);
        const punchId = randomUUID();
        const month = businessDateString(at, tz).slice(0, 7).replace('-', '/');
        const selfieKey = `selfies/${month}/${actor.id}/${punchId}.jpg`;
        await this.storage.put(selfieKey, selfie, 'image/jpeg');
        uploadedKey = selfieKey;
        result = { data: await this.save(tx, { type, actor, dto, device: device!, site, dateYmd, selfieKey, punchId, meta, at, receivedAt: now, offline, face }) };
        // First accepted check-in of someone with no registered face: this selfie's face becomes theirs.
        if (face?.enrolFrom) await this.face.enrolFromSelfie(actor.id, face.enrolFrom.embedding, face.enrolFrom.modelVersion, tx);
      } catch (err) {
        if (!(err instanceof Block)) throw err;
        await this.recordBlocked(actor.id, type, dto, device, meta, err, tx);
        await this.alerts.observeBlock(tx, actor.id, err.reason, err.nearestSiteId ?? null);
        result = { error: { code: err.reason, message: err.message, ...(err.details && { details: err.details }) } };
      }

      const replay = {
        punchType: type, sessionId: actor.sessionId, deviceUid: meta.deviceUid,
        expiresAt: new Date(Date.now() + (offline ? 24 * 3_600_000 : REPLAY_WINDOW_MS)),
        outcome: result as unknown as Prisma.InputJsonValue,
      };
      await tx.punchRequestResult.upsert({ where, create: { userId: actor.id, key: dto.idempotency_key, ...replay }, update: replay });
      return result;
    }, { maxWait: 10_000, timeout: 15_000 }).catch(async (err: unknown) => {
      if (uploadedKey) await this.storage.remove(uploadedKey);
      if (isUniqueViolation(err, 'idempotency_key')) throw new AppException('CONFLICT', 'This idempotency key was already used');
      throw err;
    });

    if ('error' in outcome) throw new AppException(outcome.error.code as ErrorCode, outcome.error.message, outcome.error.details);
    return outcome.data;
  }

  private async boundDevice(tx: Prisma.TransactionClient, actor: AuthUser, meta: RequestMeta): Promise<Device | null> {
    if (!actor.deviceId || !meta.deviceUid) return null;
    // Keep the approval stable through the attendance write.
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM devices WHERE id = ${actor.deviceId}::uuid
        AND user_id = ${actor.id}::uuid AND device_uid = ${meta.deviceUid} FOR UPDATE`;
    return rows.length ? tx.device.findUnique({ where: { id: rows[0].id } }) : null;
  }

  private async checkDevice(tx: Prisma.TransactionClient, device: Device | null, dto: PunchDto): Promise<void> {
    if (device && (device.isRooted || device.isEmulator || dto.is_rooted)) {
      if (dto.is_rooted && !device.isRooted) {
        await tx.device.update({ where: { id: device.id }, data: { isRooted: true } });
      }
      throw new Block('DEVICE_COMPROMISED', 'Rooted or jailbroken phones and emulators cannot mark attendance');
    }
    if (!device || device.status !== 'APPROVED') {
      throw new Block('DEVICE_NOT_APPROVED', 'This phone is not approved for attendance yet', { device_status: device?.status ?? null });
    }
    await tx.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } });
  }

  // ---- steps 4-5 ----------------------------------------------------------------

  private checkMock(dto: PunchDto) {
    if (dto.is_mocked) throw new Block('MOCK_LOCATION', 'Fake GPS detected. Turn off mock locations and try again');
  }

  private async checkFreshness(dto: PunchDto, now: Date, offline: boolean) {
    if (offline) {
      const age = now.getTime() - new Date(dto.location_time).getTime();
      if (age > Math.min(12, await this.settings.get('offline_punch_max_age_h')) * 3_600_000) {
        throw new Block('OFFLINE_TOO_OLD', 'This offline punch is too old to sync');
      }
      const maxAge = await this.settings.get('max_location_age_s') * 1000;
      if (age < -maxAge || Math.abs(new Date(dto.device_time).getTime() - new Date(dto.location_time).getTime()) > maxAge) {
        throw new Block('STALE_LOCATION', 'The offline location fix does not match the capture time');
      }
      return;
    }
    const maxAge = await this.settings.get('max_location_age_s');
    const ageS = (now.getTime() - new Date(dto.location_time).getTime()) / 1000;
    if (Math.abs(ageS) > maxAge) {
      throw new Block('STALE_LOCATION', 'Your location is out of date. Wait for a fresh GPS fix and try again', { age_s: Math.round(ageS), max_age_s: maxAge });
    }
  }

  // ---- steps 6-7: accuracy + geofence ----------------------------------------------

  private async checkLocation(tx: Prisma.TransactionClient, userId: string, dto: PunchDto, now: Date): Promise<TravelMatch> {
    const globalLimit = await this.settings.get('max_accuracy_m');
    const assigned = await tx.userSite.findMany({ where: { userId, site: { status: 'ACTIVE', deletedAt: null } }, select: { siteId: true } });
    const matches = await this.geofence.evaluate(assigned.map((a) => a.siteId), dto.latitude, dto.longitude, dto.accuracy_m, tx);
    const inside = matches.filter((m) => m.inside);
    const candidates = inside.length ? inside : matches;
    const limit = candidates.length ? Math.max(...candidates.map((m) => m.maxAccuracyM ?? globalLimit)) : globalLimit;
    if (dto.accuracy_m > limit) {
      throw new Block('LOW_ACCURACY', `GPS accuracy is ${round1(dto.accuracy_m)} m; it must be ${limit} m or better`, { accuracy_m: dto.accuracy_m, limit_m: limit });
    }

    const strict = await this.settings.get('strict_accuracy_buffer');
    const valid = inside.filter((m) => dto.accuracy_m <= (m.maxAccuracyM ?? globalLimit) && (!strict || m.insideWithAccuracy));
    if (!valid.length) {
      const trip = await this.travelPlace(tx, userId, dto, now, globalLimit);
      if (trip) return trip;
      const nearest = matches[0];
      if (!nearest) throw new Block('OUTSIDE_GEOFENCE', 'No active site is assigned to you', { nearest_site: null, distance_m: null });
      const distance = round1(nearest.distanceOutsideM);
      const message = nearest.inside
        ? `Move further inside ${nearest.name} so your GPS accuracy circle fits`
        : `You are ${Math.round(distance)} m away from ${nearest.name}`;
      throw new Block('OUTSIDE_GEOFENCE', message, { nearest_site: nearest.name, distance_m: distance }, nearest.id, distance);
    }

    const site = valid.find((m) => {
      if (!m.allowedFrom || !m.allowedTo) return true;
      const t = wallClock(now, m.timezone);
      return m.allowedFrom <= m.allowedTo ? t >= m.allowedFrom && t <= m.allowedTo : t >= m.allowedFrom || t <= m.allowedTo;
    });
    if (site) return site;
    const nearest = valid[0];
    throw new Block('OUTSIDE_SHIFT_WINDOW', `${nearest.name} accepts punches only between ${nearest.allowedFrom} and ${nearest.allowedTo}`, { site_window: { from: nearest.allowedFrom, to: nearest.allowedTo } }, nearest.id, 0);
  }

  /**
   * Travel: on a day an approved trip covers, the trip's places count too. A site on the trip uses its own fence; any
   * other place counts within its radius (plus nothing for GPS accuracy, which must still meet the global limit).
   */
  private async travelPlace(tx: Prisma.TransactionClient, userId: string, dto: PunchDto, at: Date, globalLimit: number): Promise<TravelMatch | null> {
    const trip = await this.travel.approvedOn(userId, await this.days.businessDate(at), tx);
    if (!trip || dto.accuracy_m > globalLimit) return null;
    const siteDestinations = trip.destinations.filter((d) => d.siteId);
    const siteMatches = siteDestinations.length
      ? await this.geofence.evaluate(siteDestinations.map((d) => d.siteId!), dto.latitude, dto.longitude, dto.accuracy_m, tx) : [];
    for (const d of trip.destinations) {
      const travel = { requestId: trip.id, destinationId: d.id, otherPlace: !d.siteId };
      if (d.siteId) {
        const m = siteMatches.find((x) => x.id === d.siteId && x.inside);
        if (m) return { ...m, travel };
        continue;
      }
      const distance = metresBetween(dto.latitude, dto.longitude, Number(d.latitude), Number(d.longitude));
      if (distance <= d.radiusM) {
        return {
          id: d.id, code: 'TRAVEL', name: d.name, geofenceType: 'CIRCLE', maxAccuracyM: null, allowedFrom: null, allowedTo: null,
          timezone: 'UTC', distanceToCenterM: distance, distanceOutsideM: 0, inside: true, insideWithAccuracy: true, travel,
        };
      }
    }
    return null;
  }

  private async checkWindowAndState(tx: Prisma.TransactionClient, type: PunchType, userId: string, now: Date, tz: string, offline: boolean): Promise<string> {
    const open = await tx.attendanceDay.findFirst({
      where: offline && type !== 'CHECK_IN' ? { userId, checkInAt: { lte: now } }
        : { userId, checkInAt: { not: null }, checkOutAt: null, isFinalized: false },
      orderBy: { attendanceDate: 'desc' }, include: { leaveRequest: { select: { isHalfDay: true, halfDayPart: true } } },
    });
    if (type !== 'CHECK_IN') {
      if (!open || open.checkOutAt && !(offline && type === 'CHECK_OUT' && open.isAutoCheckout)) {
        throw new Block('NOT_CHECKED_IN', 'You have no open check-in for this punch');
      }
      const afterMin = await this.settings.get('auto_checkout_after_min');
      if (open.shiftEndAt && now.getTime() > open.shiftEndAt.getTime() + afterMin * 60_000) {
        throw new Block('OUTSIDE_SHIFT_WINDOW', 'The time to check out has expired');
      }
      this.checkLeaveWindow(open, now);
      if (type === 'BREAK_OUT' || type === 'BREAK_IN') {
        if (open.shiftEndAt && now > open.shiftEndAt) throw new Block('OUTSIDE_SHIFT_WINDOW', 'The shift has ended');
        const lastBreak = await tx.punch.findFirst({
          where: { attendanceDayId: open.id, punchType: { in: ['BREAK_IN', 'BREAK_OUT'] } },
          orderBy: [{ serverTime: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], select: { punchType: true },
        });
        if (type === 'BREAK_OUT' && lastBreak?.punchType === 'BREAK_OUT') throw new Block('ALREADY_CHECKED_IN', 'A break is already open');
        if (type === 'BREAK_IN' && lastBreak?.punchType !== 'BREAK_OUT') throw new Block('NOT_CHECKED_IN', 'There is no open break');
      }
      return ymd(open.attendanceDate);
    }

    const globalEarly = await this.settings.get('early_checkin_min');
    const today = businessDateString(now, tz);
    const { active, nearest } = await this.shifts.checkInWindow(userId, today, now, tz, globalEarly, tx);
    if (active) {
      const day = await tx.attendanceDay.findUnique({ where: { userId_attendanceDate: { userId, attendanceDate: dateOnly(active.date) } }, include: { leaveRequest: { select: { isHalfDay: true, halfDayPart: true } } } });
      if (day) this.checkLeaveWindow(day, now);
      if (open) throw new Block('ALREADY_CHECKED_IN', 'You are already checked in');
      // Checked out earlier today: checking in again starts another session of the same day. A day the system
      // closed (auto check-out) or that was finalised stays closed.
      if (day?.checkInAt && (!day.checkOutAt || day.isAutoCheckout || day.isFinalized)) {
        throw new Block('ALREADY_CHECKED_IN', day.checkOutAt ? 'This shift was closed. You cannot check in again today' : 'You are already checked in');
      }
      return active.date;
    }

    throw new Block(
      'OUTSIDE_SHIFT_WINDOW',
      nearest ? `Check-in is open from ${wallClock(nearest.from, tz)} to ${wallClock(nearest.to, tz)}` : 'No shift is assigned to you',
      nearest ? { window_from: nearest.from.toISOString(), window_to: nearest.to.toISOString() } : { reason: 'NO_SHIFT' },
    );
  }

  private checkLeaveWindow(day: {
    leaveRequest: { isHalfDay: boolean; halfDayPart: 'FIRST_HALF' | 'SECOND_HALF' | null } | null;
    shiftStartAt: Date | null;
    shiftEndAt: Date | null;
  }, at: Date) {
    if (!day.leaveRequest) return;
    const midpoint = day.shiftStartAt && day.shiftEndAt
      ? (day.shiftStartAt.getTime() + day.shiftEndAt.getTime()) / 2 : null;
    if (!day.leaveRequest.isHalfDay || midpoint !== null && (day.leaveRequest.halfDayPart === 'FIRST_HALF'
      ? at.getTime() < midpoint : at.getTime() > midpoint)) {
      throw new Block('OUTSIDE_SHIFT_WINDOW', 'You are on approved leave at this time');
    }
  }

  private async checkSelfie(file: Express.Multer.File | undefined): Promise<Buffer> {
    if (!file || file.size === 0) throw new Block('SELFIE_REQUIRED', 'A selfie is required');
    if (file.size > MAX_SELFIE_BYTES) throw new Block('SELFIE_INVALID', 'The selfie must be 2 MB or smaller', { max_bytes: MAX_SELFIE_BYTES });
    if (!sniffImage(file.buffer)) throw new Block('SELFIE_INVALID', 'The selfie must be a JPEG or PNG image');
    try {
      return await sharp(file.buffer, { limitInputPixels: 12_000_000 })
        .autoOrient().resize({ width: 720, withoutEnlargement: true }).jpeg({ quality: 60 }).toBuffer();
    } catch {
      throw new Block('SELFIE_INVALID', 'The selfie could not be decoded as a JPEG or PNG image');
    }
  }

  /** FACE-03/04: a mismatch or a failed liveness check blocks the punch. */
  private checkFace(face: FaceCheck | null) {
    if (face?.block) throw new Block(face.block.reason, face.block.message, { face_score: face.score, liveness_score: face.liveness, face_reference: face.reference });
  }

  private async save(tx: Prisma.TransactionClient, a: {
    type: PunchType; actor: AuthUser; dto: PunchDto; device: Device; site: SiteMatch;
    dateYmd: string; selfieKey: string; punchId: string; meta: RequestMeta; at: Date; receivedAt: Date; offline: boolean; face: FaceCheck | null;
  }): Promise<PunchResult> {
    const { type, actor, dto, device, site, dateYmd, selfieKey, punchId, meta, at, receivedAt, offline, face } = a;
    const travel = (site as TravelMatch).travel;
    const siteId = travel?.otherPlace ? null : site.id; // another place of a trip is not a site
    // FACE-04: a weak match is accepted but flagged for review.
    const suspicious = face?.result === 'LOW_CONFIDENCE';
    const diffMin = await this.settings.get('phone_time_diff_flag_min');
    const day = await this.days.ensureDay(tx, actor.id, dateYmd);
    const timeMismatch = Math.abs(at.getTime() - new Date(dto.device_time).getTime()) > diffMin * 60_000;
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO punches (id, user_id, attendance_day_id, punch_type, source, server_time, device_time, location_time, location,
                           latitude, longitude, accuracy_m, altitude_m, provider, site_id, distance_from_site_m, device_id, is_mocked,
                           selfie_key, time_mismatch, idempotency_key, created_by, ip_address, app_version, is_offline, synced_at,
                           face_score, liveness_score, face_result, face_reference, review_status, review_remark, travel_destination_id, battery_pct, updated_at)
      VALUES (${punchId}::uuid, ${actor.id}::uuid, ${day.id}::uuid, ${type}::punch_type, ${offline ? 'OFFLINE_SYNC' : 'MOBILE'}::punch_source, ${at}, ${new Date(dto.device_time)}, ${new Date(dto.location_time)},
              ST_SetSRID(ST_MakePoint(${dto.longitude}::float8, ${dto.latitude}::float8), 4326)::geography,
              ${round6(dto.latitude)}::numeric, ${round6(dto.longitude)}::numeric, ${dto.accuracy_m}::numeric, ${dto.altitude_m ?? null}::numeric,
              ${dto.provider ?? null}, ${siteId}::uuid, ${round2(site.distanceToCenterM)}::numeric, ${device.id}::uuid, false,
              ${selfieKey}, ${timeMismatch}, ${dto.idempotency_key}::uuid, ${actor.id}::uuid, ${meta.ip}::inet, ${meta.appVersion}, ${offline}, ${offline ? receivedAt : null},
              ${face?.score ?? null}::numeric, ${face?.liveness ?? null}::numeric, ${face?.result ?? 'NOT_CHECKED'}::face_result, ${face?.reference ?? null},
              ${suspicious ? 'SUSPICIOUS' : 'NONE'}::punch_review, ${suspicious ? `Face match ${face!.score}${face!.reference === 'CHECK_IN' ? ' with the check-in selfie' : ''} is below the review level` : null},
              ${travel?.destinationId ?? null}::uuid, ${dto.battery_pct ?? null}::smallint, now())`);

    await tx.attendanceDay.update({
      where: { id: day.id },
      data: type === 'CHECK_IN'
        ? day.checkInAt
          // another session: the day keeps its first check-in and is open again until the next check-out
          ? { checkOutPunchId: null, checkOutAt: null, checkOutSiteId: null, isAutoCheckout: false, ...(travel && !day.travelRequestId && { travelRequestId: travel.requestId }) }
          : { checkInPunchId: punchId, checkInAt: at, checkInSiteId: siteId, ...(travel && { travelRequestId: travel.requestId }) }
        : type === 'CHECK_OUT' ? { checkOutPunchId: punchId, checkOutAt: at, checkOutSiteId: siteId, isAutoCheckout: false } : {},
    });
    const result = await this.days.recompute(tx, day.id, { force: true });

    return this.result(punchId, at, type, { id: site.id, name: site.name }, round2(site.distanceToCenterM), result, offline);
  }

  private result(punchId: string, at: Date, type: PunchType, site: PunchResult['site'], distance: number | null,
    result: { status: string; lateMinutes: number; earlyExitMinutes: number; workedMinutes: number }, offline: boolean): PunchResult {
    return {
      punch_id: punchId, punch_type: type, server_time: at.toISOString(), site,
      distance_from_site_m: distance, status: result.status, ...(offline && { is_offline: true }),
      late_minutes: result.lateMinutes, early_exit_minutes: result.earlyExitMinutes,
      worked_minutes: type === 'CHECK_OUT' ? result.workedMinutes : null,
    };
  }

  // ---- blocked attempts (LOC-11) -------------------------------------------------------

  private async recordBlocked(userId: string, type: PunchType, dto: PunchDto, device: Device | null, meta: RequestMeta, b: Block, tx: Prisma.TransactionClient) {
    await this.insertBlocked({
      userId, type, reason: b.reason, deviceTime: new Date(dto.device_time),
      lat: dto.latitude, lng: dto.longitude, accuracy: dto.accuracy_m, nearestSiteId: b.nearestSiteId ?? null, distance: b.distanceM ?? null,
      deviceUid: meta.deviceUid, deviceId: device?.id ?? null, isMocked: dto.is_mocked, isRooted: dto.is_rooted || (device?.isRooted ?? false) || (device?.isEmulator ?? false),
      source: 'SERVER', details: { ...b.details, message: b.message, provider: dto.provider ?? null, app_version: meta.appVersion }, ip: meta.ip,
    }, tx);
  }

  /** POST /attendance/client-events: LOCATION_OFF / PERMISSION_DENIED / app-detected mock or root. */
  async clientEvent(actor: AuthUser, dto: ClientEventDto, meta: RequestMeta): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.days.lockUser(tx, actor.id);
      const device = await this.boundDevice(tx, actor, meta);
      if (dto.event === 'DEVICE_COMPROMISED' && device && !device.isRooted && !device.isEmulator) {
        await tx.device.update({ where: { id: device.id }, data: { isRooted: true } });
      }
      await this.insertBlocked({
        userId: actor.id, type: dto.attempt_type, reason: dto.event, deviceTime: dto.device_time ? new Date(dto.device_time) : null,
        lat: dto.latitude ?? null, lng: dto.longitude ?? null, accuracy: dto.accuracy_m ?? null, nearestSiteId: null, distance: null,
        deviceUid: meta.deviceUid, deviceId: device?.id ?? null, isMocked: dto.event === 'MOCK_LOCATION' ? true : null,
        isRooted: dto.event === 'DEVICE_COMPROMISED' ? true : null, source: 'CLIENT', details: { ...(dto.details ?? {}), app_version: meta.appVersion }, ip: meta.ip,
      }, tx);
      await this.alerts.observeBlock(tx, actor.id, dto.event, null);
      if (dto.event === 'LOCATION_OFF' && device?.status === 'APPROVED' && !device.isRooted && !device.isEmulator) {
        const open = await tx.attendanceDay.findFirst({
          where: { userId: actor.id, checkInAt: { not: null }, checkOutAt: null, isFinalized: false,
            user: { status: 'ACTIVE', isAttendanceTracked: true } }, orderBy: { attendanceDate: 'desc' },
        });
        const grace = await this.settings.get('auto_checkout_after_min');
        if (open?.checkInAt && (!open.shiftEndAt || Date.now() <= +open.shiftEndAt + grace * 60_000)) {
          await this.alerts.raise(tx, 'LOCATION_OFF_DURING_SHIFT', actor.id, {
            siteId: open.checkInSiteId, dedupeSince: open.checkInAt, data: { attendance_day_id: open.id },
          });
        }
      }
    });
  }

  private async insertBlocked(b: {
    userId: string; type: PunchType; reason: BlockReason; deviceTime: Date | null; lat: number | null; lng: number | null; accuracy: number | null;
    nearestSiteId: string | null; distance: number | null; deviceUid: string | null; deviceId: string | null; isMocked: boolean | null;
    isRooted: boolean | null; source: 'SERVER' | 'CLIENT'; details: Record<string, unknown>; ip: string | null;
  }, db: Pick<Prisma.TransactionClient, '$executeRaw'>) {
    const location = b.lat !== null && b.lng !== null
      ? Prisma.sql`ST_SetSRID(ST_MakePoint(${b.lng}::float8, ${b.lat}::float8), 4326)::geography`
      : Prisma.sql`NULL::geography`;
    await db.$executeRaw(Prisma.sql`
      INSERT INTO blocked_attempts (user_id, attempt_type, reason, server_time, device_time, location, latitude, longitude, accuracy_m,
                                    nearest_site_id, distance_from_site_m, device_uid, device_id, is_mocked, is_rooted, source, details, ip_address, updated_at)
      VALUES (${b.userId}::uuid, ${b.type}::punch_type, ${b.reason}::block_reason, now(), ${b.deviceTime}, ${location},
              ${b.lat === null ? null : round6(b.lat)}::numeric, ${b.lng === null ? null : round6(b.lng)}::numeric, ${b.accuracy}::numeric,
              ${b.nearestSiteId}::uuid, ${b.distance}::numeric, ${b.deviceUid}, ${b.deviceId}::uuid, ${b.isMocked}, ${b.isRooted},
              ${b.source}::attempt_source, ${JSON.stringify(b.details)}::jsonb, ${b.ip}::inet, now())`);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function isUniqueViolation(err: unknown, column: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return (err.code === 'P2002' || err.code === 'P2010') && JSON.stringify(err.meta ?? {}).includes(column);
}
