import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { addDays, businessDateString, dateOnly, toDbTime } from '../src/common/utils/time';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { TokenService } from '../src/modules/auth/token.service';
import { AttendanceDayService } from '../src/modules/attendance/core/attendance-day.service';
import { TrackingService } from '../src/modules/tracking/tracking.service';
import type { UserRole } from '../src/generated/prisma/client';
import { resetDb } from './reset-db';

const PASSWORD = 'Str0ngPassw0rd!';
const HQ = { lat: 23.0225, lng: 72.5714 };
const CLIENT = { lat: 23.2156, lng: 72.6369 }; // ~22 km away: a place of a trip, not a site

/** Super Admin > Admin > Employee, admins' groups, travel requests and location-signal tracking. */
describe('Admin hierarchy, groups, travel and tracking', () => {
  let app: NestExpressApplication;
  let db: PrismaService;
  let jpeg: Buffer;
  const today = businessDateString(new Date(), 'Asia/Kolkata');
  const staff: Record<string, { id: string; token: string; deviceUid?: string }> = {};
  const ids: Record<string, string> = {};
  const req = (as: string, method: 'get' | 'post' | 'patch' | 'put' | 'delete', url: string) => {
    const user = staff[as];
    const http = request(app.getHttpAdapter().getInstance())[method]('/api/v1' + url).set('Authorization', 'Bearer ' + user.token);
    return user.deviceUid ? http.set('X-Device-Id', user.deviceUid) : http;
  };

  async function create(name: string, role: UserRole, managerId?: string, mobile = false) {
    const index = String(Object.keys(staff).length + 1).padStart(2, '0');
    const user = await db.user.create({ data: {
      employeeCode: name.toUpperCase(), fullName: name, role, phone: `+9196000000${index}`, email: role === 'EMPLOYEE' ? null : `${name}@example.com`, managerId,
    } });
    const device = mobile ? await db.device.create({ data: { userId: user.id, deviceUid: randomUUID(), platform: 'ANDROID', status: 'APPROVED', appVersion: '1.0.0' } }) : null;
    const { access_token } = await app.get(TokenService).issueForLogin(user, device?.id ?? null, { ip: null, requestId: null, userAgent: null, deviceUid: device?.deviceUid ?? null, appVersion: null });
    staff[name] = { id: user.id, token: access_token, deviceUid: device?.deviceUid };
    return user.id;
  }

  function punch(as: string, path: 'check-in' | 'check-out', at: { lat: number; lng: number }, battery?: number) {
    const now = new Date().toISOString();
    const r = req(as, 'post', `/attendance/${path}`);
    const fields = { idempotency_key: randomUUID(), latitude: at.lat, longitude: at.lng, accuracy_m: 10, location_time: now, device_time: now, is_mocked: false, is_rooted: false,
      ...(battery !== undefined && { battery_pct: battery }) };
    for (const [k, v] of Object.entries(fields)) r.field(k, String(v));
    return r.attach('selfie', jpeg, { filename: 'selfie.jpg', contentType: 'image/jpeg' });
  }

  beforeAll(async () => {
    jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#736655' } }).jpeg({ quality: 60 }).toBuffer();
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app);
    await app.init();
    db = app.get(PrismaService);
    await resetDb(db);
    await create('owner', 'SUPER_ADMIN');
    await create('asha', 'ADMIN');
    await create('bala', 'ADMIN');
    const site = (await req('owner', 'post', '/sites').send({ code: 'HQ', name: 'HQ', geofence_type: 'CIRCLE', center: HQ, radius_m: 100 }).expect(201)).body.data;
    ids.site = site.id;
    ids.shift = (await db.shift.create({ data: { name: 'All day', startTime: toDbTime('00:00'), endTime: toDbTime('23:59'), weekOffDays: [] } })).id;
  });
  afterAll(async () => { await app?.close(); });

  describe('roles: Super Admin creates admins, an Admin creates their own employees', () => {
    it('an Admin\'s new employee always works under that Admin', async () => {
      const body = { full_name: 'Field One', site_ids: [ids.site], primary_site_id: ids.site, shift_id: ids.shift, shift_effective_from: addDays(today, -30) };
      const one = (await req('asha', 'post', '/users').send({ ...body, employee_code: 'F1', phone: '+919600000101' }).expect(201)).body.data;
      expect(one.manager).toMatchObject({ id: staff.asha.id });
      ids.f1 = one.id;
      // an Admin cannot put someone under another admin, nor create admins
      await req('asha', 'post', '/users').send({ ...body, employee_code: 'F9', phone: '+919600000109', manager_id: staff.bala.id }).expect(403);
      await req('asha', 'post', '/users').send({ employee_code: 'A9', full_name: 'X', phone: '+919600000108', email: 'x@example.com', role: 'ADMIN', password: PASSWORD }).expect(403);
      // the Super Admin places people under any admin
      const two = (await req('owner', 'post', '/users').send({ ...body, employee_code: 'F2', phone: '+919600000102', manager_id: staff.bala.id }).expect(201)).body.data;
      expect(two.manager).toMatchObject({ id: staff.bala.id });
      ids.f2 = two.id;
      // Manager is no longer a role
      await req('owner', 'post', '/users').send({ employee_code: 'M1', full_name: 'M', phone: '+919600000107', email: 'm@example.com', role: 'MANAGER', password: PASSWORD }).expect(400);
    });

    it('each Admin sees and edits only their own people; the Super Admin sees everyone', async () => {
      expect((await req('asha', 'get', '/users').expect(200)).body.data.map((u: { id: string }) => u.id)).toEqual([ids.f1]);
      expect((await req('bala', 'get', '/users').expect(200)).body.data.map((u: { id: string }) => u.id)).toEqual([ids.f2]);
      await req('asha', 'get', `/users/${ids.f2}`).expect(404);
      await req('asha', 'patch', `/users/${ids.f2}`).send({ designation: 'Nope' }).expect(404);
      await req('asha', 'patch', `/users/${ids.f1}`).send({ designation: 'Field engineer' }).expect(200);
      expect((await req('owner', 'get', '/users?role=EMPLOYEE').expect(200)).body.data).toHaveLength(2);
      // moving someone to another admin is the Super Admin's call
      await req('asha', 'patch', `/users/${ids.f1}`).send({ manager_id: staff.bala.id }).expect(403);
      await req('asha', 'get', '/audit-logs').expect(403);
    });
  });

  describe('groups', () => {
    it('an Admin groups their own employees; other admins cannot see or use the group', async () => {
      const group = (await req('asha', 'post', '/groups').send({ name: 'Installers', description: 'Site installation crew' }).expect(201)).body.data;
      expect(group).toMatchObject({ name: 'Installers', member_count: 0, owner: { id: staff.asha.id } });
      ids.group = group.id;
      await req('asha', 'post', '/groups').send({ name: 'Installers' }).expect(409);
      // only people under the group's admin can join
      await req('asha', 'put', `/groups/${group.id}/members`).send({ user_ids: [ids.f2] }).expect(400);
      const filled = (await req('asha', 'put', `/groups/${group.id}/members`).send({ user_ids: [ids.f1] }).expect(200)).body.data;
      expect(filled.members.map((m: { id: string }) => m.id)).toEqual([ids.f1]);
      expect((await req('asha', 'get', `/users?group_id=${group.id}`).expect(200)).body.data.map((u: { id: string }) => u.id)).toEqual([ids.f1]);
      expect((await req('asha', 'get', `/users/${ids.f1}`).expect(200)).body.data.group).toMatchObject({ id: group.id, name: 'Installers' });

      await req('bala', 'get', `/groups/${group.id}`).expect(404);
      expect((await req('bala', 'get', '/groups').expect(200)).body.data).toEqual([]);
      await req('bala', 'patch', `/users/${ids.f2}`).send({ group_id: group.id }).expect(400); // f2 is bala's, but the group is asha's
      await req('owner', 'patch', `/users/${ids.f2}`).send({ group_id: group.id }).expect(400); // f2 does not work under asha
      expect((await req('owner', 'get', '/groups').expect(200)).body.data).toHaveLength(1);

      // a Super Admin moving someone to another admin takes them out of the old admin's group
      await req('owner', 'patch', `/users/${ids.f1}`).send({ manager_id: staff.bala.id }).expect(200);
      expect((await db.user.findUniqueOrThrow({ where: { id: ids.f1 } })).groupId).toBeNull();
      await req('owner', 'patch', `/users/${ids.f1}`).send({ manager_id: staff.asha.id, group_id: group.id }).expect(200);
      expect((await db.user.findUniqueOrThrow({ where: { id: ids.f1 } })).groupId).toBe(group.id);

      await req('asha', 'delete', `/groups/${group.id}`).expect(204);
      expect((await db.user.findUniqueOrThrow({ where: { id: ids.f1 } })).groupId).toBeNull();
    });
  });

  describe('travel requests', () => {
    it('employee asks, only their own admin (or the Super Admin) decides, and the employee is told', async () => {
      const userId = await create('rover', 'EMPLOYEE', staff.asha.id, true);
      await db.userSite.create({ data: { userId, siteId: ids.site, isPrimary: true } });
      await db.userShift.create({ data: { userId, shiftId: ids.shift, effectiveFrom: dateOnly(addDays(today, -30)) } });

      const trip = { start_date: today, end_date: today, purpose: 'Client visit', destinations: [
        { site_id: ids.site }, { name: 'Client office', address: 'Gandhinagar', lat: CLIENT.lat, lng: CLIENT.lng, radius_m: 300 },
      ] };
      // the sites to pick from: the company's other active sites, not the employee's own
      const branch = (await req('owner', 'post', '/sites').send({ code: 'BR1', name: 'Branch One', geofence_type: 'CIRCLE', center: CLIENT, radius_m: 150 }).expect(201)).body.data;
      const pick = (await req('rover', 'get', '/me/travel/sites').expect(200)).body.data;
      expect(pick.map((s: { id: string }) => s.id)).toEqual([branch.id]);
      await req('asha', 'get', '/me/travel/sites').expect(200);
      const visit = (await req('rover', 'post', '/me/travel-requests').send({ start_date: addDays(today, 5), end_date: addDays(today, 5), purpose: 'Sent by admin', destinations: [{ site_id: branch.id }] }).expect(201)).body.data;
      const told = await db.notification.findFirstOrThrow({ where: { type: 'TRAVEL_REQUESTED', userId: staff.asha.id, data: { path: ['travel_request_id'], equals: visit.id } } });
      expect(told.body).toContain('to Branch One');
      await req('rover', 'post', `/me/travel-requests/${visit.id}/cancel`).expect(200);
      await db.notification.deleteMany({ where: { type: 'TRAVEL_REQUESTED' } });

      await req('rover', 'post', '/me/travel-requests').send({ ...trip, start_date: addDays(today, -1) }).expect(400);
      await req('rover', 'post', '/me/travel-requests').send({ ...trip, destinations: [{ name: 'Nowhere' }] }).expect(400);
      const row = (await req('rover', 'post', '/me/travel-requests').send(trip).expect(201)).body.data;
      expect(row).toMatchObject({ status: 'PENDING', destinations: [{ seq: 1, name: 'HQ', site: { id: ids.site } }, { seq: 2, name: 'Client office', radius_m: 300, lat: CLIENT.lat }] });
      await req('rover', 'post', '/me/travel-requests').send(trip).expect(409); // overlapping dates
      ids.trip = row.id;

      // the admin is told; a Super Admin too
      expect(await db.notification.count({ where: { type: 'TRAVEL_REQUESTED', userId: { in: [staff.asha.id, staff.owner.id] } } })).toBe(2);
      expect(await db.notification.count({ where: { type: 'TRAVEL_REQUESTED', userId: staff.bala.id } })).toBe(0);

      expect((await req('bala', 'get', '/travel-requests').expect(200)).body.data).toEqual([]);
      await req('bala', 'post', `/travel-requests/${row.id}/approve`).send({}).expect(404);
      await req('asha', 'post', `/travel-requests/${row.id}/reject`).send({}).expect(400); // remark needed
      expect((await req('asha', 'get', '/travel-requests?status=PENDING').expect(200)).body.data).toHaveLength(1);
      const approved = (await req('asha', 'post', `/travel-requests/${row.id}/approve`).send({ remark: 'Go ahead' }).expect(200)).body.data;
      expect(approved).toMatchObject({ status: 'APPROVED', approver: { id: staff.asha.id }, approver_remark: 'Go ahead' });
      await req('asha', 'post', `/travel-requests/${row.id}/reject`).send({ remark: 'Changed my mind' }).expect(409);
      expect(await db.notification.count({ where: { type: 'TRAVEL_DECIDED', userId } })).toBe(1);
      expect((await req('rover', 'get', '/me/travel/today').expect(200)).body.data).toMatchObject({ id: row.id, status: 'APPROVED' });
      // Home gets the trip's places with fences, so the phone can enable Check In there
      expect((await req('rover', 'get', '/me/today').expect(200)).body.data.travel).toMatchObject({
        id: row.id,
        places: [{ id: ids.site, name: 'HQ' }, { name: 'Client office', geofence_type: 'CIRCLE', radius_m: 300, center: { lat: CLIENT.lat, lng: CLIENT.lng } }],
      });
    });

    it('on an approved trip day the employee may check in at the trip\'s other place; elsewhere is still refused', async () => {
      const far = { lat: CLIENT.lat + 0.02, lng: CLIENT.lng }; // ~2 km from the client office
      expect((await punch('rover', 'check-in', far).expect(422)).body.error.code).toBe('OUTSIDE_GEOFENCE');
      const ok = (await punch('rover', 'check-in', { lat: CLIENT.lat + 0.001, lng: CLIENT.lng }).expect(201)).body.data;
      expect(ok.site).toMatchObject({ name: 'Client office' });
      const saved = await db.punch.findUniqueOrThrow({ where: { id: ok.punch_id } });
      expect(saved).toMatchObject({ siteId: null });
      expect(saved.travelDestinationId).toBeTruthy();
      const day = await db.attendanceDay.findFirstOrThrow({ where: { userId: staff.rover.id, attendanceDate: dateOnly(today) } });
      expect(day).toMatchObject({ travelRequestId: ids.trip, checkInSiteId: null });

      // the live map shows the trip; another admin sees nothing
      const live = (await req('asha', 'get', '/live-map').expect(200)).body.data;
      expect(live.users.find((u: { user: { id: string } }) => u.user.id === staff.rover.id))
        .toMatchObject({ signal: 'LIVE', travel: { id: ids.trip, destinations: [{ name: 'HQ' }, { name: 'Client office' }] } });
      expect((await req('bala', 'get', '/live-map').expect(200)).body.data.users).toEqual([]);
    });

    it('an employee can cancel a pending trip, but not someone else\'s', async () => {
      const next = (await req('rover', 'post', '/me/travel-requests').send({
        start_date: addDays(today, 3), end_date: addDays(today, 4), purpose: 'Vendor audit', destinations: [{ site_id: ids.site }],
      }).expect(201)).body.data;
      await req('owner', 'post', `/me/travel-requests/${next.id}/cancel`).expect(404);
      expect((await req('rover', 'post', `/me/travel-requests/${next.id}/cancel`).expect(200)).body.data.status).toBe('CANCELLED');
      // the Super Admin can decide any trip
      const third = (await req('rover', 'post', '/me/travel-requests').send({
        start_date: addDays(today, 6), end_date: addDays(today, 6), purpose: 'Training', destinations: [{ site_id: ids.site }],
      }).expect(201)).body.data;
      expect((await req('owner', 'post', `/travel-requests/${third.id}/reject`).send({ remark: 'Not this week' }).expect(200)).body.data.status).toBe('REJECTED');
    });
  });

  describe('several check-ins a day, with battery', () => {
    it('after checking out, an employee may check in again; the admin sees every session with its battery', async () => {
      const userId = await create('shuttle', 'EMPLOYEE', staff.asha.id, true);
      await db.userSite.create({ data: { userId, siteId: ids.site, isPrimary: true } });
      await db.userShift.create({ data: { userId, shiftId: ids.shift, effectiveFrom: dateOnly(addDays(today, -30)) } });

      await punch('shuttle', 'check-in', HQ, 90).expect(201);
      await punch('shuttle', 'check-out', HQ, 80).expect(201);
      let me = (await req('shuttle', 'get', '/me/today').expect(200)).body.data;
      expect(me).toMatchObject({ state: 'CHECKED_OUT', can_check_in_again: true, sessions: [{ check_out_at: expect.any(String) }] });

      await punch('shuttle', 'check-in', HQ, 60).expect(201);
      me = (await req('shuttle', 'get', '/me/today').expect(200)).body.data;
      expect(me).toMatchObject({ state: 'CHECKED_IN', check_out_at: null });
      expect(me.sessions).toHaveLength(2);
      expect((await punch('shuttle', 'check-in', HQ).expect(422)).body.error.code).toBe('ALREADY_CHECKED_IN');
      await punch('shuttle', 'check-out', HQ, 50).expect(201);

      // time checked out between the sessions is away time, not worked and not a break
      const day = await db.attendanceDay.findFirstOrThrow({ where: { userId, attendanceDate: dateOnly(today) } });
      // punches are append-only: check the sums on another day built at fixed times
      const at = (h: number, m: number) => new Date(`${addDays(today, -1)}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
      const past = await db.attendanceDay.create({ data: { userId, attendanceDate: dateOnly(addDays(today, -1)), status: 'ABSENT', shiftId: ids.shift,
        checkInAt: at(4, 0), checkOutAt: at(6, 0), shiftStartAt: at(0, 0), shiftEndAt: at(18, 0) } });
      for (const [type, h, m] of [['CHECK_IN', 4, 0], ['CHECK_OUT', 5, 0], ['CHECK_IN', 5, 30], ['CHECK_OUT', 6, 0]] as const) {
        await db.punch.create({ data: { userId, attendanceDayId: past.id, punchType: type, source: 'MANUAL', serverTime: at(h, m), createdBy: staff.asha.id } });
      }
      const after = await app.get(AttendanceDayService).recompute(db as never, past.id, { force: true });
      expect(after).toMatchObject({ awayMinutes: 30, breakMinutes: 0, workedMinutes: 90 });

      const detail = (await req('asha', 'get', `/attendance/${day.id}`).expect(200)).body.data;
      expect(detail.sessions).toEqual([
        expect.objectContaining({ check_in_battery_pct: 90, check_out_battery_pct: 80 }),
        expect.objectContaining({ check_in_battery_pct: 60, check_out_battery_pct: 50 }),
      ]);
      expect(detail.punches.map((p: { punch_type: string; battery_pct: number }) => [p.punch_type, p.battery_pct]))
        .toEqual([['CHECK_IN', 90], ['CHECK_OUT', 80], ['CHECK_IN', 60], ['CHECK_OUT', 50]]);
      expect(detail).toMatchObject({ away_minutes: expect.any(Number) });

      // a day the system closed stays closed
      await db.attendanceDay.update({ where: { id: day.id }, data: { isAutoCheckout: true } });
      expect((await req('shuttle', 'get', '/me/today').expect(200)).body.data.can_check_in_again).toBe(false);
      expect((await punch('shuttle', 'check-in', HQ).expect(422)).body.error.code).toBe('ALREADY_CHECKED_IN');
    });

    it('when pings stop, the alert carries the last battery level', async () => {
      const userId = await create('flat', 'EMPLOYEE', staff.bala.id, true);
      const day = await db.attendanceDay.create({ data: {
        userId, attendanceDate: dateOnly(today), checkInAt: new Date(Date.now() - 3 * 3_600_000),
        shiftEndAt: new Date(Date.now() + 3_600_000), checkInSiteId: ids.site, status: 'PRESENT',
      } });
      await db.locationPing.create({ data: { userId, attendanceDayId: day.id, locationEnabled: true, isMocked: false, batteryPct: 3, capturedAt: new Date(Date.now() - 2 * 3_600_000) } });
      await app.get(TrackingService).watchSignals();
      const alert = await db.alert.findFirstOrThrow({ where: { userId, alertType: 'LOCATION_SIGNAL_LOST' } });
      expect(alert.data).toMatchObject({ last_battery_pct: 3, battery_likely_dead: true });
    });
  });

  describe('tracking when the network or the app is gone', () => {
    it('pings taken offline are accepted late, even after check-out, and show on the day\'s route as delayed', async () => {
      const userId = staff.rover.id;
      const day = await db.attendanceDay.findFirstOrThrow({ where: { userId, attendanceDate: dateOnly(today) } });
      const taken = new Date(Date.now() - 20 * 60_000);
      await db.attendanceDay.update({ where: { id: day.id }, data: { checkInAt: new Date(Date.now() - 60 * 60_000) } });
      const ping = { lat: CLIENT.lat, lng: CLIENT.lng, accuracy_m: 8, location_enabled: true, is_mocked: false, captured_at: taken.toISOString() };
      await db.attendanceDay.update({ where: { id: day.id }, data: { checkOutAt: new Date(Date.now() - 5 * 60_000) } });
      expect((await req('rover', 'post', '/me/pings').send({ pings: [ping] }).expect(200)).body.data).toMatchObject({ accepted: 1 });
      // nothing taken after check-out is kept
      await req('rover', 'post', '/me/pings').send({ pings: [{ ...ping, captured_at: new Date().toISOString() }] }).expect(422);

      const route = (await req('asha', 'get', `/live-map/route?user_id=${userId}&date=${today}`).expect(200)).body.data;
      const point = route.points.find((p: { kind: string }) => p.kind === 'PING');
      expect(point).toMatchObject({ latitude: CLIENT.lat, longitude: CLIENT.lng, delayed: true });
      expect(route.points.map((p: { kind: string }) => p.kind)).toContain('CHECK_IN');
      expect(route.travel).toMatchObject({ id: ids.trip });
      await req('bala', 'get', `/live-map/route?user_id=${userId}`).expect(404);
    });

    it('a checked-in employee whose pings stop gets one LOCATION_SIGNAL_LOST alert per gap', async () => {
      const userId = await create('quiet', 'EMPLOYEE', staff.bala.id, true);
      const day = await db.attendanceDay.create({ data: {
        userId, attendanceDate: dateOnly(today), checkInAt: new Date(Date.now() - 3 * 3_600_000),
        shiftEndAt: new Date(Date.now() + 3_600_000), checkInSiteId: ids.site, status: 'PRESENT',
      } });
      const tracking = app.get(TrackingService);
      expect(await tracking.watchSignals()).toBeGreaterThanOrEqual(1);
      expect(await tracking.watchSignals()).toBe(0); // same gap, no second alert
      const alert = await db.alert.findFirstOrThrow({ where: { userId, alertType: 'LOCATION_SIGNAL_LOST' } });
      expect(alert.data).toMatchObject({ attendance_day_id: day.id });
      // their admin and the Super Admin are told; the other admin is not
      const told = await db.notification.findMany({ where: { type: 'ALERT', data: { path: ['alert_id'], equals: alert.id } }, select: { userId: true } });
      expect(told.map((n) => n.userId).sort()).toEqual([staff.bala.id, staff.owner.id].sort());

      const live = (await req('bala', 'get', '/live-map').expect(200)).body.data;
      expect(live.users.find((u: { user: { id: string } }) => u.user.id === userId)).toMatchObject({ signal: 'NO_SIGNAL', travel: null });

      // a ping arrives: live again, and a later gap is a new alert
      await req('quiet', 'post', '/me/pings').send({ pings: [{ lat: HQ.lat, lng: HQ.lng, accuracy_m: 5, location_enabled: true, is_mocked: false, captured_at: new Date().toISOString() }] }).expect(200);
      const back = (await req('bala', 'get', '/live-map').expect(200)).body.data;
      expect(back.users.find((u: { user: { id: string } }) => u.user.id === userId)).toMatchObject({ signal: 'LIVE' });
      expect(await tracking.watchSignals()).toBe(0);
    });

    it('location turned off raises an alert at once, once per off period', async () => {
      const userId = staff.quiet.id;
      const at = (minAgo: number, on: boolean) => ({ ...(on ? { lat: HQ.lat, lng: HQ.lng, accuracy_m: 5 } : {}), location_enabled: on, is_mocked: false,
        captured_at: new Date(Date.now() - minAgo * 60_000).toISOString() });
      const offAlerts = () => db.alert.count({ where: { userId, alertType: 'LOCATION_OFF_DURING_SHIFT' } });
      // off twice in a row (saved on the phone, sent together): one alert
      await req('quiet', 'post', '/me/pings').send({ pings: [at(40, false), at(37, false)] }).expect(200);
      expect(await offAlerts()).toBe(1);
      // on again, then off again: a second alert
      await req('quiet', 'post', '/me/pings').send({ pings: [at(30, true), at(27, false)] }).expect(200);
      expect(await offAlerts()).toBe(2);
      const alert = await db.alert.findFirstOrThrow({ where: { userId, alertType: 'LOCATION_OFF_DURING_SHIFT' }, orderBy: { createdAt: 'desc' } });
      expect(alert.data).toMatchObject({ off_since: expect.any(String) });
    });
  });
  describe('reported issues', () => {
    it('an employee reports an issue; only their admin (or a Super Admin) sees and resolves it, and the employee is told', async () => {
      const userId = await create('reporter', 'EMPLOYEE', staff.asha.id, true);
      await req('reporter', 'post', '/me/issues').send({ category: 'APP_PROBLEM', description: '   ' }).expect(400);
      await req('reporter', 'post', '/me/issues').send({ category: 'NOPE', description: 'x' }).expect(400);
      const row = (await req('reporter', 'post', '/me/issues').set('X-App-Version', '1.2.3')
        .send({ category: 'ATTENDANCE', description: 'Check-out button does nothing', platform: 'ANDROID', device_model: 'Samsung SM-G990B2', os_version: '14' })
        .expect(201)).body.data;
      expect(row).toMatchObject({ status: 'OPEN', category: 'ATTENDANCE', device_model: 'Samsung SM-G990B2', platform: 'ANDROID', user: { id: userId } });

      // their admin and the Super Admin are told; another admin is not
      const told = await db.notification.findMany({ where: { type: 'ISSUE_REPORTED' }, select: { userId: true, body: true } });
      expect(told.map((n) => n.userId).sort()).toEqual([staff.asha.id, staff.owner.id].sort());
      expect(told[0].body).toContain('Attendance');
      expect((await req('bala', 'get', '/issues').expect(200)).body.data).toEqual([]);
      await req('bala', 'post', `/issues/${row.id}/status`).send({ status: 'IN_PROGRESS' }).expect(404);
      await req('reporter', 'get', '/issues').expect(403);

      expect((await req('asha', 'get', '/issues?status=OPEN').expect(200)).body.data.map((i: { id: string }) => i.id)).toEqual([row.id]);
      expect((await req('owner', 'get', `/issues/${row.id}`).expect(200)).body.data.id).toBe(row.id);
      await req('asha', 'post', `/issues/${row.id}/status`).send({ status: 'RESOLVED' }).expect(400); // remark needed
      expect((await req('asha', 'post', `/issues/${row.id}/status`).send({ status: 'IN_PROGRESS' }).expect(200)).body.data)
        .toMatchObject({ status: 'IN_PROGRESS', handled_by: { id: staff.asha.id } });
      await req('asha', 'post', `/issues/${row.id}/status`).send({ status: 'IN_PROGRESS' }).expect(409);
      const done = (await req('asha', 'post', `/issues/${row.id}/status`).send({ status: 'RESOLVED', remark: 'Update the app to 1.2.4' }).expect(200)).body.data;
      expect(done).toMatchObject({ status: 'RESOLVED', admin_remark: 'Update the app to 1.2.4', resolved_at: expect.any(String) });

      const updates = await db.notification.findMany({ where: { type: 'ISSUE_UPDATED', userId }, orderBy: { createdAt: 'asc' } });
      expect(updates).toHaveLength(2);
      expect(updates[1].body).toContain('resolved');
      const mine = (await req('reporter', 'get', '/me/issues').expect(200)).body.data;
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ status: 'RESOLVED', admin_remark: 'Update the app to 1.2.4' });
      expect(await db.auditLog.count({ where: { entityType: 'issue_report', entityId: row.id } })).toBe(3);
    });
  });
});
