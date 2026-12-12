import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { addDays, dateOnly, monthRange, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { isWeekOff, ShiftResolver } from '../shifts/shift-resolver.service';
import { SitesService } from '../sites/sites.service';
import { TravelService } from '../travel/travel.service';
import { UsersService } from '../users/users.service';
import { sessionsOf } from './attendance-admin.service';
import { AttendanceDayService } from './core/attendance-day.service';

/** Mobile "me" endpoints (BRD 7.3): today, month calendar, day detail, push token, profile. */
@Injectable()
export class MeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly days: AttendanceDayService,
    private readonly shifts: ShiftResolver,
    private readonly sites: SitesService,
    private readonly users: UsersService,
    private readonly travel: TravelService,
  ) {}

  /** GET /me/today (M6): everything the Home screen needs in one call. */
  async today(actor: AuthUser) {
    const now = new Date();
    const afterMin = await this.settings.get('auto_checkout_after_min');
    const timezone = await this.days.timezone();
    const today = await this.days.businessDate(now);

    // a night shift started yesterday and still open belongs to yesterday's date (ATT-07)
    const open = await this.prisma.attendanceDay.findFirst({ where: { userId: actor.id, checkInAt: { not: null }, checkOutAt: null, isFinalized: false }, orderBy: { attendanceDate: 'desc' } });
    const usableOpen = open && (!open.shiftEndAt || now.getTime() <= open.shiftEndAt.getTime() + afterMin * 60_000) ? open : null;
    const window = usableOpen ? null : await this.shifts.checkInWindow(actor.id, today, now, timezone, await this.settings.get('early_checkin_min'));
    const date = usableOpen ? ymd(usableOpen.attendanceDate) : (window?.active?.date ?? today);
    const day = usableOpen ?? (await this.prisma.attendanceDay.findUnique({ where: { userId_attendanceDate: { userId: actor.id, attendanceDate: dateOnly(date) } } }));

    const [resolved, holiday, assigned, device, trip] = await Promise.all([
      window?.active?.resolved ?? this.shifts.forUserOnDate(actor.id, date),
      this.days.holidayFor(this.prisma, actor.id, date),
      this.prisma.userSite.findMany({ where: { userId: actor.id, site: { status: 'ACTIVE', deletedAt: null } }, select: { siteId: true, isPrimary: true } }),
      actor.deviceId ? this.prisma.device.findUnique({ where: { id: actor.deviceId }, select: { status: true } }) : null,
      this.travel.approvedOn(actor.id, date),
    ]);
    const weekOff = resolved ? isWeekOff(resolved.weekOffDays, date) : false;
    const state = day?.status === 'ON_LEAVE' ? 'ON_LEAVE' : day?.checkInAt ? (day.checkOutAt ? 'CHECKED_OUT' : 'CHECKED_IN') : holiday ? 'HOLIDAY' : weekOff ? 'WEEK_OFF' : 'NOT_CHECKED_IN';

    const siteDtos = await this.sites.byIds(assigned.map((a) => a.siteId));
    // On an approved trip the app may also check in at the trip's places: send their fences like the sites'.
    const tripSites = trip ? await this.sites.byIds(trip.destinations.flatMap((d) => (d.siteId ? [d.siteId] : []))) : [];
    const primary = new Set(assigned.filter((a) => a.isPrimary).map((a) => a.siteId));
    siteDtos.sort((a, b) => Number(primary.has(b.id)) - Number(primary.has(a.id)) || a.name.localeCompare(b.name));

    const sessionPunches = day?.checkInAt ? await this.prisma.punch.findMany({
      where: { attendanceDayId: day.id, punchType: { in: ['CHECK_IN', 'CHECK_OUT'] } }, select: { punchType: true, serverTime: true },
    }) : [];
    // Checked out, and still inside today's check-in window: the app offers Check In again (another session).
    const canCheckInAgain = state === 'CHECKED_OUT' && !!day && !day.isAutoCheckout && !day.isFinalized && window?.active?.date === date;
    const lastBreak = usableOpen ? await this.prisma.punch.findFirst({
      where: { attendanceDayId: usableOpen.id, punchType: { in: ['BREAK_OUT', 'BREAK_IN'] } },
      orderBy: [{ serverTime: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], select: { punchType: true },
    }) : null;
    const s = resolved?.shift;
    return {
      date,
      server_time: now,
      shift: s && { id: s.id, name: s.name, start: s.startTime.toISOString().slice(11, 16), end: s.endTime.toISOString().slice(11, 16), grace_min: s.graceMin, is_night_shift: s.isNightShift },
      is_week_off: weekOff,
      holiday: holiday ? { name: holiday.name } : null,
      state,
      check_in_at: day?.checkInAt ?? null,
      check_out_at: day?.checkOutAt ?? null,
      status: day?.status ?? null,
      late_minutes: day?.lateMinutes ?? 0,
      worked_minutes: day?.workedMinutes ?? 0,
      break_minutes: day?.breakMinutes ?? 0,
      away_minutes: day?.awayMinutes ?? 0,
      can_check_in_again: canCheckInAgain,
      sessions: sessionsOf(sessionPunches).map((x) => ({ check_in_at: x.check_in_at, check_out_at: x.check_out_at })),
      on_break: lastBreak?.punchType === 'BREAK_OUT',
      sites: siteDtos.map((x) => ({
        id: x.id, code: x.code, name: x.name, geofence_type: x.geofence_type, center: x.center, radius_m: x.radius_m, polygon: x.polygon,
        max_accuracy_m: x.max_accuracy_m, is_primary: primary.has(x.id),
        timezone: x.timezone, allowed_from: x.allowed_from, allowed_to: x.allowed_to,
      })),
      travel: trip && {
        id: trip.id, purpose: trip.purpose, start_date: ymd(trip.startDate), end_date: ymd(trip.endDate),
        places: trip.destinations.flatMap((d) => {
          const site = d.siteId ? tripSites.find((x) => x.id === d.siteId) : null;
          if (site) {
            return [{ id: site.id, code: site.code, name: site.name, geofence_type: site.geofence_type, center: site.center, radius_m: site.radius_m, polygon: site.polygon,
              max_accuracy_m: site.max_accuracy_m, is_primary: false, timezone: site.timezone, allowed_from: site.allowed_from, allowed_to: site.allowed_to }];
          }
          if (d.siteId || d.latitude === null || d.longitude === null) return [];
          return [{ id: d.id, code: 'TRIP', name: d.name, geofence_type: 'CIRCLE' as const, center: { lat: Number(d.latitude), lng: Number(d.longitude) }, radius_m: d.radiusM,
            polygon: null, max_accuracy_m: null, is_primary: false, timezone, allowed_from: null, allowed_to: null }];
        }),
      },
      limits: { max_accuracy_m: await this.settings.get('max_accuracy_m'), max_location_age_s: await this.settings.get('max_location_age_s'), strict_accuracy_buffer: await this.settings.get('strict_accuracy_buffer'), ping_interval_min: await this.settings.get('ping_interval_min'), offline_punch_max_age_h: Math.min(12, await this.settings.get('offline_punch_max_age_h')) },
      app: { min_app_version: await this.settings.get('min_app_version'), privacy_policy_version: await this.settings.get('privacy_policy_version'), privacy_policy_url: await this.settings.get('privacy_policy_url') || null },
      device_status: device?.status ?? null,
    };
  }

  /** GET /me/attendance?month= (M8): calendar rows and the month summary (HIS-01, HIS-03). */
  async month(actor: AuthUser, month: string) {
    const { from, to } = monthRange(month);
    const rows = await this.prisma.attendanceDay.findMany({
      where: { userId: actor.id, attendanceDate: { gte: dateOnly(from), lte: dateOnly(to) } },
      orderBy: { attendanceDate: 'asc' },
      include: { checkInSite: { select: { name: true } } },
    });
    const summary = { present: 0, late: 0, half_day: 0, absent: 0, missed_checkout: 0, week_off: 0, holiday: 0, on_leave: 0, total_minutes: 0 };
    const key = { PRESENT: 'present', LATE: 'late', HALF_DAY: 'half_day', ABSENT: 'absent', MISSED_CHECKOUT: 'missed_checkout', WEEK_OFF: 'week_off', HOLIDAY: 'holiday', ON_LEAVE: 'on_leave' } as const;
    for (const r of rows) {
      const k = key[r.status as keyof typeof key];
      if (k) summary[k]++;
      summary.total_minutes += r.workedMinutes;
    }
    return {
      month,
      days: rows.map((r) => ({
        date: ymd(r.attendanceDate), status: r.status, check_in_at: r.checkInAt, check_out_at: r.checkOutAt, site: r.checkInSite?.name ?? null,
        worked_minutes: r.workedMinutes, late_minutes: r.lateMinutes, is_auto_checkout: r.isAutoCheckout,
      })),
      summary,
    };
  }

  /** GET /me/holidays: lets the app grey out holidays and count leave days the way the server does. */
  async holidays(actor: AuthUser, from: string, to: string) {
    if (to < from) throw new AppException('VALIDATION_ERROR', 'to must be on or after from');
    if (addDays(from, 366) < to) throw new AppException('VALIDATION_ERROR', 'Ask for at most one year of holidays');
    return this.days.holidaysBetween(this.prisma, actor.id, from, to);
  }

  /** GET /me/attendance/:date (HIS-02). */
  async day(actor: AuthUser, date: string) {
    const day = await this.prisma.attendanceDay.findUnique({
      where: { userId_attendanceDate: { userId: actor.id, attendanceDate: dateOnly(date) } },
      include: { shift: true, checkInSite: { select: { id: true, name: true } }, checkOutSite: { select: { id: true, name: true } }, punches: { orderBy: { serverTime: 'asc' }, include: { site: { select: { id: true, name: true } } } } },
    });
    if (!day) throw new AppException('NOT_FOUND', 'No attendance record for this date');
    return {
      date, status: day.status, shift: day.shift && { name: day.shift.name }, shift_start_at: day.shiftStartAt, shift_end_at: day.shiftEndAt,
      check_in_at: day.checkInAt, check_out_at: day.checkOutAt, check_in_site: day.checkInSite, check_out_site: day.checkOutSite,
      worked_minutes: day.workedMinutes, break_minutes: day.breakMinutes, away_minutes: day.awayMinutes, late_minutes: day.lateMinutes, early_exit_minutes: day.earlyExitMinutes,
      is_auto_checkout: day.isAutoCheckout, is_manually_edited: day.isManuallyEdited, worked_on_off_day: day.workedOnOffDay, remarks: day.remarks,
      // counted: false marks a check-in / check-out that a later correction or HR edit replaced
      punches: day.punches.map((p) => ({
        id: p.id, punch_type: p.punchType, source: p.source, is_offline: p.isOffline, synced_at: p.syncedAt, server_time: p.serverTime, site: p.site,
        selfie_key: p.selfieDeletedAt ? null : p.selfieKey,
        counted: (p.punchType !== 'CHECK_IN' && p.punchType !== 'CHECK_OUT') || p.id === day.checkInPunchId || p.id === day.checkOutPunchId,
      })),
    };
  }

  /** PATCH /me/device/push-token: stored on the device the access token was issued to. */
  async savePushToken(actor: AuthUser, token: string): Promise<void> {
    if (!actor.deviceId) throw new AppException('FORBIDDEN', 'Push tokens belong to a mobile device session');
    await this.prisma.$transaction([
      // a phone's token moves with whoever signs in on it: no one else keeps receiving its pushes
      this.prisma.device.updateMany({ where: { pushToken: token, id: { not: actor.deviceId } }, data: { pushToken: null } }),
      this.prisma.device.update({ where: { id: actor.deviceId }, data: { pushToken: token } }),
    ]);
  }

  profile(actor: AuthUser) {
    return this.users.profile(actor.id, actor.deviceId);
  }
}
