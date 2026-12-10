import { AlertService } from '../alerts/alert.service';
import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { SettingsService } from '../settings/settings.service';
import { GeofenceService } from '../sites/geofence.service';
import { SitesService } from '../sites/sites.service';
import type { LiveMapQuery, PingsDto } from './tracking.dto';

@Injectable()
export class TrackingService {
  constructor(
    private readonly db: PrismaService, private readonly days: AttendanceDayService, private readonly settings: SettingsService,
    private readonly geofence: GeofenceService, private readonly sites: SitesService, private readonly scope: AccessScopeService,
    private readonly alerts: AlertService,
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
      const open = await tx.attendanceDay.findFirst({
        where: { userId: actor.id, checkInAt: { not: null }, checkOutAt: null, isFinalized: false, user: { status: 'ACTIVE', isAttendanceTracked: true } },
        orderBy: { attendanceDate: 'desc' },
      });
      if (!open?.checkInAt || open.shiftEndAt && +now > +open.shiftEndAt + grace * 60_000) {
        throw new AppException('NOT_CHECKED_IN', 'Location pings require an open attendance session');
      }
      const assigned = await tx.userSite.findMany({ where: { userId: actor.id, site: { status: 'ACTIVE', deletedAt: null } }, select: { siteId: true } });
      let accepted = 0, skipped = 0;
      for (const ping of dto.pings) {
        const captured = new Date(ping.captured_at);
        if (captured < open.checkInAt || +captured > +now + 30_000 || (open.shiftEndAt && +captured > +open.shiftEndAt + grace * 60_000)) { skipped++; continue; }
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
        if (!ping.location_enabled) await this.alerts.raise(tx, 'LOCATION_OFF_DURING_SHIFT', actor.id, {
          siteId: open.checkInSiteId, dedupeSince: open.checkInAt, data: { attendance_day_id: open.id },
        });
        if (ping.is_mocked) await this.alerts.raise(tx, 'MOCK_LOCATION_ATTEMPT', actor.id, {
          siteId: open.checkInSiteId, dedupeSince: open.checkInAt, data: { attendance_day_id: open.id },
        });
        accepted++;
      }
      if (accepted && open.checkInSiteId) {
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
    const grace = await this.settings.get('auto_checkout_after_min');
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
          select: { latitude: true, longitude: true, accuracyM: true, serverTime: true, siteId: true } },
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
        battery_pct: ping?.battery_pct ?? null, inside_site_id: insideSiteId,
        inside: positionAt && day.checkInSiteId ? insideSiteId === day.checkInSiteId : null,
        latitude: usePing ? ping.latitude : punch?.latitude == null ? null : Number(punch.latitude),
        longitude: usePing ? ping.longitude : punch?.longitude == null ? null : Number(punch.longitude),
        accuracy_m: usePing ? ping.accuracy_m : punch?.accuracyM == null ? null : Number(punch.accuracyM),
      };
    });
    const siteIds = new Set<string>();
    for (const row of users) { if (row.site_id) siteIds.add(row.site_id); if (row.inside_site_id) siteIds.add(row.inside_site_id); }
    if (q.site_id && this.scope.isAdmin(actor)) siteIds.add(q.site_id);
    return { users, sites: await this.sites.byIds([...siteIds], actor.companyId) };
  }
}
