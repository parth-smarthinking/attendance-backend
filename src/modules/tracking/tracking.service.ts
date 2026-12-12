import { AlertService } from '../alerts/alert.service';
import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import { dateOnly, ymd } from '../../common/utils/time';
import type { AuthUser } from '../../common/types/auth-user';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { SettingsService } from '../settings/settings.service';
import { GeofenceService } from '../sites/geofence.service';
import { SitesService } from '../sites/sites.service';
import { TravelService } from '../travel/travel.service';
import type { LiveMapQuery, PingsDto, RouteQuery } from './tracking.dto';

type Trip = Awaited<ReturnType<TravelService['approvedOn']>>;

/** LIVE: a ping within one interval (plus 5 minutes); LOCATION_OFF: the phone says location is off; else NO_SIGNAL. */
export function signalOf(lastSeen: Date, locationEnabled: boolean | null, now: Date, intervalMin: number): 'LIVE' | 'NO_SIGNAL' | 'LOCATION_OFF' {
  if (locationEnabled === false) return 'LOCATION_OFF';
  return +now - +lastSeen <= (intervalMin + 5) * 60_000 ? 'LIVE' : 'NO_SIGNAL';
}

const travelOf = (trip: Trip | undefined) => trip ? {
  id: trip.id, purpose: trip.purpose, start_date: ymd(trip.startDate), end_date: ymd(trip.endDate),
  destinations: trip.destinations.map(d => ({
    id: d.id, name: d.name, site_id: d.siteId, radius_m: d.radiusM,
    lat: d.latitude === null ? null : Number(d.latitude), lng: d.longitude === null ? null : Number(d.longitude),
  })),
} : null;

@Injectable()
export class TrackingService {
  constructor(
    private readonly db: PrismaService, private readonly days: AttendanceDayService, private readonly settings: SettingsService,
    private readonly geofence: GeofenceService, private readonly sites: SitesService, private readonly scope: AccessScopeService,
    private readonly alerts: AlertService, private readonly travel: TravelService,
  ) {}

  async ingest(dto: PingsDto, actor: AuthUser) {
    const now = new Date();
    const [grace, globalAccuracy, strict, interval, tolerance] = await Promise.all([
      this.settings.get('auto_checkout_after_min'), this.settings.get('max_accuracy_m'),
      this.settings.get('strict_accuracy_buffer'), this.settings.get('ping_interval_min'), this.settings.get('outside_tolerance_min'),
    ]);
    return this.db.$transaction(async tx => {
      await this.days.lockUser(tx, actor.id);
      if (!actor.deviceId) throw new AppException('DEVICE_NOT_APPROVED', 'An approved mobile device is required');
      const approved = await tx.$queryRaw<{ compromised: boolean }[]>`
        SELECT (is_rooted OR is_emulator) AS compromised FROM devices
        WHERE id = ${actor.deviceId}::uuid AND user_id = ${actor.id}::uuid AND status = 'APPROVED' FOR UPDATE`;
      if (!approved.length) throw new AppException('DEVICE_NOT_APPROVED', 'An approved mobile device is required');
      if (approved[0].compromised) throw new AppException('DEVICE_COMPROMISED', 'This device cannot send location pings');
      const tracked = { status: 'ACTIVE' as const, isAttendanceTracked: true };
      const current = await tx.attendanceDay.findFirst({
        where: { userId: actor.id, checkInAt: { not: null }, checkOutAt: null, isFinalized: false, user: tracked },
        orderBy: { attendanceDate: 'desc' },
      });
      const live = current?.checkInAt && !(current.shiftEndAt && +now > +current.shiftEndAt + grace * 60_000) ? current : null;
      // Pings saved on the phone without network arrive late, possibly after check-out: they still belong to the day
      // they were taken on, so a day closed in the last 24 hours accepts pings from its own check-in to check-out.
      const open = live ?? await tx.attendanceDay.findFirst({
        where: { userId: actor.id, checkInAt: { not: null }, checkOutAt: { gte: new Date(+now - 86_400_000) }, user: tracked },
        orderBy: { checkOutAt: 'desc' },
      });
      if (!open?.checkInAt || !live && !dto.pings.some(ping => new Date(ping.captured_at) <= open.checkOutAt!)) {
        throw new AppException('NOT_CHECKED_IN', 'Location pings require an open attendance session');
      }
      const assigned = await tx.userSite.findMany({ where: { userId: actor.id, site: { status: 'ACTIVE', deletedAt: null } }, select: { siteId: true } });
      let accepted = 0, skipped = 0;
      for (const ping of dto.pings) {
        const captured = new Date(ping.captured_at);
        if (captured < open.checkInAt || +captured > +now + 30_000 || (open.shiftEndAt && +captured > +open.shiftEndAt + grace * 60_000)
          || (open.checkOutAt && captured > open.checkOutAt)) { skipped++; continue; }
        if (await tx.locationPing.count({ where: { userId: actor.id, attendanceDayId: open.id, capturedAt: captured } })) { skipped++; continue; }
        const usable = ping.location_enabled && !ping.is_mocked;
        const matches = usable ? await this.geofence.evaluate(assigned.map(row => row.siteId), ping.lat!, ping.lng!, ping.accuracy_m!, tx) : [];
        const valid = matches.filter(item => item.inside && (!strict || item.insideWithAccuracy) && ping.accuracy_m! <= (item.maxAccuracyM ?? globalAccuracy));
        const site = valid.find(item => item.id === open.checkInSiteId) ?? valid[0];
        const shiftSite = matches.find(item => item.id === open.checkInSiteId);
        const point = usable ? Prisma.sql`ST_SetSRID(ST_MakePoint(${ping.lng!}::float8, ${ping.lat!}::float8), 4326)::geography` : Prisma.sql`NULL`;
        const accuracyLimit = shiftSite?.maxAccuracyM ?? globalAccuracy;
        const trustedAccuracy = usable && (site || ping.accuracy_m! <= accuracyLimit && !(strict && shiftSite?.inside && !shiftSite.insideWithAccuracy));
        await tx.$executeRaw`
          INSERT INTO location_pings (user_id, attendance_day_id, location, accuracy_m, is_mocked, location_enabled, battery_pct, inside_site_id, captured_at)
          VALUES (${actor.id}::uuid, ${open.id}::uuid, ${trustedAccuracy ? point : Prisma.sql`NULL`}, ${usable ? ping.accuracy_m : null},
            ${ping.is_mocked}, ${ping.location_enabled}, ${ping.battery_pct ?? null}, ${site?.id ?? null}::uuid, ${captured})`;
        if (!ping.location_enabled && live) {
          // One alert each time location goes off: since the last reading taken with location on.
          const lastOn = await tx.locationPing.findFirst({
            where: { attendanceDayId: open.id, locationEnabled: true, capturedAt: { lt: captured } }, orderBy: { capturedAt: 'desc' }, select: { capturedAt: true },
          });
          // Pings can arrive late, in one batch: compare when location went off, not when the alert was made.
          const since = lastOn && lastOn.capturedAt > open.checkInAt! ? lastOn.capturedAt : open.checkInAt!;
          const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM alerts WHERE user_id = ${actor.id}::uuid AND alert_type = 'LOCATION_OFF_DURING_SHIFT'
              AND data->>'attendance_day_id' = ${open.id} AND (data->>'off_since')::timestamptz >= ${since}`;
          if (!n) await this.alerts.raise(tx, 'LOCATION_OFF_DURING_SHIFT', actor.id, {
            siteId: open.checkInSiteId, data: { attendance_day_id: open.id, off_since: captured.toISOString() },
          });
        }
        if (ping.is_mocked) await this.alerts.raise(tx, 'MOCK_LOCATION_ATTEMPT', actor.id, {
          siteId: open.checkInSiteId, dedupeSince: open.checkInAt, data: { attendance_day_id: open.id },
        });
        accepted++;
      }
      const travelling = !!open.travelRequestId || !!await this.travel.approvedOn(actor.id, ymd(open.attendanceDate), tx);
      if (accepted && live && open.checkInSiteId && !travelling) {
        const [episode] = await tx.$queryRaw<{ first_at: Date; last_at: Date }[]>`
          WITH recent AS (
            SELECT captured_at, location IS NOT NULL AND inside_site_id IS DISTINCT FROM ${open.checkInSiteId}::uuid AS outside
            FROM location_pings
            WHERE user_id = ${actor.id}::uuid AND attendance_day_id = ${open.id}::uuid AND captured_at >= ${open.checkInAt}
          )
          SELECT min(captured_at) AS first_at, max(captured_at) AS last_at FROM recent
          WHERE outside AND captured_at > COALESCE((SELECT max(captured_at) FROM recent WHERE NOT outside), '-infinity')`;
        if (episode?.first_at && +episode.last_at - +episode.first_at > tolerance * 60_000) {
          await this.alerts.raise(tx, 'LEFT_SITE', actor.id, {
            siteId: open.checkInSiteId, dedupeSince: open.checkInAt, data: { attendance_day_id: open.id, outside_since: episode.first_at.toISOString() },
          });
        }
      }
      return { accepted, skipped, ping_interval_min: interval };
    }, { timeout: 30_000 });
  }

  async live(q: LiveMapQuery, actor: AuthUser) {
    const [grace, interval] = await Promise.all([this.settings.get('auto_checkout_after_min'), this.settings.get('ping_interval_min')]);
    const now = new Date();
    const open = await this.db.attendanceDay.findMany({
      where: {
        checkInAt: { not: null }, checkOutAt: null, isFinalized: false, ...(q.site_id && { checkInSiteId: q.site_id }),
        OR: [{ shiftEndAt: null }, { shiftEndAt: { gte: new Date(+now - grace * 60_000) } }],
        user: { AND: [this.scope.userWhere(actor), { status: 'ACTIVE', isAttendanceTracked: true, departmentId: q.department_id }] },
      },
      select: {
        id: true, status: true, checkInAt: true, checkInSiteId: true,
        user: { select: { id: true, fullName: true, employeeCode: true } },
        punches: { where: { latitude: { not: null }, longitude: { not: null } }, orderBy: { serverTime: 'desc' }, take: 1,
          select: { latitude: true, longitude: true, accuracyM: true, batteryPct: true, serverTime: true, siteId: true } },
      },
    });
    const pings = open.length ? await this.db.$queryRaw<{
      day_id: string; captured_at: Date; position_at: Date | null; latitude: number | null; longitude: number | null;
      accuracy_m: number | null; battery_pct: number | null; inside_site_id: string | null; location_enabled: boolean;
    }[]>`
      SELECT day.id AS day_id, last.captured_at, point.captured_at AS position_at,
        ST_Y(point.location::geometry) AS latitude, ST_X(point.location::geometry) AS longitude,
        point.accuracy_m::float8, last.battery_pct, point.inside_site_id, last.location_enabled
      FROM unnest(${open.map(day => day.id)}::uuid[]) AS day(id)
      JOIN LATERAL (
        SELECT captured_at, battery_pct, location_enabled FROM location_pings
        WHERE attendance_day_id = day.id AND received_at >= ${new Date(+now - 2 * 86_400_000)}
        ORDER BY captured_at DESC, id DESC LIMIT 1
      ) last ON true
      LEFT JOIN LATERAL (
        SELECT captured_at, location, accuracy_m, inside_site_id FROM location_pings
        WHERE attendance_day_id = day.id AND location IS NOT NULL AND received_at >= ${new Date(+now - 2 * 86_400_000)}
        ORDER BY captured_at DESC, id DESC LIMIT 1
      ) point ON true` : [];
    const latest = new Map(pings.map(ping => [ping.day_id, ping]));
    const today = await this.days.businessDate(now);
    const trips = open.length ? await this.db.travelRequest.findMany({
      where: { userId: { in: open.map(day => day.user.id) }, status: 'APPROVED', startDate: { lte: dateOnly(today) }, endDate: { gte: dateOnly(today) } },
      include: { destinations: { orderBy: { seq: 'asc' }, include: { site: { select: { id: true, name: true } } } } },
    }) : [];
    const tripOf = new Map(trips.map(trip => [trip.userId, trip]));
    const users = open.map(day => {
      const ping = latest.get(day.id), punch = day.punches[0];
      const usePing = ping?.position_at && (!punch || ping.position_at >= punch.serverTime);
      const positionAt = usePing ? ping.position_at : punch?.serverTime ?? null;
      const lastSeen = ping && (!punch || ping.captured_at >= punch.serverTime) ? ping.captured_at : punch?.serverTime ?? day.checkInAt!;
      const insideSiteId = usePing ? ping.inside_site_id : punch?.siteId ?? null;
      return {
        user: { id: day.user.id, full_name: day.user.fullName, employee_code: day.user.employeeCode },
        attendance_day_id: day.id, status: day.status, site_id: day.checkInSiteId, last_seen_at: lastSeen, position_at: positionAt,
        stale: !positionAt || +now - +positionAt > 30 * 60_000, location_enabled: ping?.location_enabled ?? null,
        signal: signalOf(lastSeen, ping?.location_enabled ?? null, now, interval),
        travel: travelOf(tripOf.get(day.user.id)),
        battery_pct: (ping && (!punch || ping.captured_at >= punch.serverTime) ? ping.battery_pct : punch?.batteryPct) ?? ping?.battery_pct ?? null, inside_site_id: insideSiteId,
        inside: positionAt && day.checkInSiteId ? insideSiteId === day.checkInSiteId : null,
        latitude: usePing ? ping.latitude : punch?.latitude == null ? null : Number(punch.latitude),
        longitude: usePing ? ping.longitude : punch?.longitude == null ? null : Number(punch.longitude),
        accuracy_m: usePing ? ping.accuracy_m : punch?.accuracyM == null ? null : Number(punch.accuracyM),
      };
    });
    const siteIds = new Set<string>();
    for (const row of users) { if (row.site_id) siteIds.add(row.site_id); if (row.inside_site_id) siteIds.add(row.inside_site_id); }
    if (q.site_id && this.scope.isAdmin(actor)) siteIds.add(q.site_id);
    return { users, sites: await this.sites.byIds([...siteIds], actor.companyId), ping_interval_min: interval };
  }

  /** GET /live-map/route: one person's day, every location in time order (pings that arrived late included). */
  async route(q: RouteQuery, actor: AuthUser) {
    await this.scope.assertCanViewUser(actor, q.user_id);
    const date = q.date ?? await this.days.businessDate();
    const day = await this.db.attendanceDay.findFirst({
      where: { userId: q.user_id, attendanceDate: dateOnly(date) },
      select: { id: true, checkInAt: true, checkOutAt: true, status: true },
    });
    const trip = await this.travel.approvedOn(q.user_id, date);
    if (!day) return { date, attendance_day_id: null, points: [], travel: travelOf(trip) };
    const points = await this.db.$queryRaw<{
      kind: string; at: Date; latitude: number | null; longitude: number | null; accuracy_m: number | null;
      received_at: Date | null; location_enabled: boolean | null; battery_pct: number | null; inside_site_id: string | null;
    }[]>`
      SELECT 'PING' AS kind, captured_at AS at, ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude,
        accuracy_m::float8, received_at, location_enabled, battery_pct, inside_site_id
      FROM location_pings WHERE attendance_day_id = ${day.id}::uuid
        AND received_at >= ${new Date(+(day.checkInAt ?? new Date()) - 86_400_000)}
      UNION ALL
      SELECT punch_type::text, server_time, latitude::float8, longitude::float8, accuracy_m::float8, NULL, NULL, battery_pct::int, site_id
      FROM punches WHERE attendance_day_id = ${day.id}::uuid
      ORDER BY 2`;
    return {
      date, attendance_day_id: day.id, check_in_at: day.checkInAt, check_out_at: day.checkOutAt, status: day.status, travel: travelOf(trip),
      points: points.map(p => ({
        kind: p.kind, at: p.at, latitude: p.latitude, longitude: p.longitude, accuracy_m: p.accuracy_m, location_enabled: p.location_enabled,
        battery_pct: p.battery_pct, inside_site_id: p.inside_site_id,
        // sent later than it was taken: the phone had no network then
        delayed: !!p.received_at && +p.received_at - +p.at > 5 * 60_000,
      })),
    };
  }

  /**
   * Missed-ping watch (worker, every 5 minutes): a checked-in employee whose pings stopped for two intervals gets one
   * LOCATION_SIGNAL_LOST alert per gap, so their admin knows the map shows only their last known place.
   */
  async watchSignals(now = new Date()): Promise<number> {
    const [grace, interval] = await Promise.all([this.settings.get('auto_checkout_after_min'), this.settings.get('ping_interval_min')]);
    const quiet = new Date(+now - (2 * interval + 5) * 60_000);
    const rows = await this.db.$queryRaw<{ user_id: string; day_id: string; site_id: string | null; last_seen: Date; battery_pct: number | null }[]>`
      SELECT d.user_id, d.id AS day_id, d.check_in_site_id AS site_id,
        COALESCE((SELECT battery_pct FROM location_pings p WHERE p.attendance_day_id = d.id AND p.battery_pct IS NOT NULL ORDER BY captured_at DESC LIMIT 1),
          (SELECT battery_pct FROM punches x WHERE x.attendance_day_id = d.id AND x.battery_pct IS NOT NULL ORDER BY server_time DESC LIMIT 1)) AS battery_pct,
        GREATEST(d.check_in_at, (SELECT max(captured_at) FROM location_pings p WHERE p.attendance_day_id = d.id AND p.received_at >= d.check_in_at),
          (SELECT max(server_time) FROM punches x WHERE x.attendance_day_id = d.id)) AS last_seen
      FROM attendance_days d JOIN users u ON u.id = d.user_id
      WHERE d.check_in_at IS NOT NULL AND d.check_out_at IS NULL AND NOT d.is_finalized
        AND d.check_in_at >= ${new Date(+now - 36 * 3_600_000)}
        AND (d.shift_end_at IS NULL OR d.shift_end_at >= ${new Date(+now - grace * 60_000)})
        AND u.status = 'ACTIVE' AND u.is_attendance_tracked AND u.deleted_at IS NULL`;
    let raised = 0;
    for (const row of rows.filter(r => r.last_seen < quiet)) {
      await this.db.$transaction(async tx => {
        const alert = await this.alerts.raise(tx, 'LOCATION_SIGNAL_LOST', row.user_id, {
          siteId: row.site_id, dedupeSince: row.last_seen,
          // Very low battery at the last reading: the phone most likely switched off.
          data: { attendance_day_id: row.day_id, last_seen_at: row.last_seen.toISOString(), last_battery_pct: row.battery_pct, battery_likely_dead: row.battery_pct !== null && row.battery_pct <= 5 },
        });
        if (alert) raised++;
      });
    }
    return raised;
  }
}
