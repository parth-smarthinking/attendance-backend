import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { io } from 'socket.io-client';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { addDays, businessDateString, dateOnly, toDbTime } from '../src/common/utils/time';
import { MaintenanceService } from '../src/jobs/maintenance.service';
import { StorageService } from '../src/infra/storage/storage.service';
import { SettingsService } from '../src/modules/settings/settings.service';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { DeviceRegistrationService } from '../src/modules/devices/device-registration.service';
import { AlertDeliveryService } from '../src/modules/alerts/alert-delivery.service';
import { PushService } from '../src/infra/push/push.service';
import { TokenService } from '../src/modules/auth/token.service';
import type { UserRole } from '../src/generated/prisma/client';
import { resetDb } from './reset-db';

describe('Phase 2 workflows', () => {
  let app: NestExpressApplication;
  let db: PrismaService;
  const today = businessDateString(new Date(), 'Asia/Kolkata');
  const start = addDays(today, 5);
  const staff: Record<string, { id: string; token: string; deviceUid?: string }> = {};
  const req = (as: string, method: 'get' | 'post' | 'patch', url: string) => {
    const user = staff[as];
    const http = request(app.getHttpAdapter().getInstance())[method]('/api/v1' + url).set('Authorization', 'Bearer ' + user.token);
    return user.deviceUid ? http.set('X-Device-Id', user.deviceUid) : http;
  };
  async function create(name: string, role: UserRole, managerId?: string, mobile = false) {
    const index = Object.keys(staff).length + 1;
    const user = await db.user.create({ data: {
      employeeCode: name.toUpperCase(), fullName: name, role, phone: `+91950000000${index}`, email: role === 'EMPLOYEE' ? null : `${name}@example.com`, managerId,
    } });
    const device = mobile ? await db.device.create({ data: { userId: user.id, deviceUid: randomUUID(), platform: 'ANDROID', status: 'APPROVED', appVersion: '1.0.0' } }) : null;
    const { access_token } = await app.get(TokenService).issueForLogin(user, device?.id ?? null, { ip: null, requestId: null, userAgent: null, deviceUid: device?.deviceUid ?? null, appVersion: null });
    staff[name] = { id: user.id, token: access_token, deviceUid: device?.deviceUid };
    return user.id;
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app);
    await app.init();
    db = app.get(PrismaService);
    await resetDb(db);
    await create('admin', 'SUPER_ADMIN');
    const manager = await create('manager', 'ADMIN'); // an admin with a team; the Manager role is retired
    await create('stranger', 'ADMIN'); // another admin's team: sees none of ours
    await create('worker', 'EMPLOYEE', manager, true);
    const shift = await db.shift.create({ data: { name: 'General', startTime: toDbTime('09:00'), endTime: toDbTime('18:00'), weekOffDays: [] } });
    await db.userShift.create({ data: { userId: staff.worker.id, shiftId: shift.id, effectiveFrom: dateOnly(addDays(today, -30)) } });
  });
  afterAll(async () => { await app?.close(); });

  it('scopes leave, excludes holidays, audits decisions, and restores approved leave balance on cancellation', async () => {
    const leaveType = (await req('admin', 'post', '/leave-types').send({ code: 'CL', name: 'Casual leave', yearly_quota: 12 }).expect(201)).body.data;
    const to = addDays(start, 2);
    await db.holiday.create({ data: { name: 'Test holiday', holidayDate: dateOnly(addDays(start, 1)) } });
    // the app reads the same holidays to grey them out and count leave days before sending
    expect((await req('worker', 'get', `/me/holidays?from=${start}&to=${to}`).expect(200)).body.data)
      .toEqual([{ date: addDays(start, 1), name: 'Test holiday', is_optional: false }]);
    await req('worker', 'get', `/me/holidays?from=${to}&to=${start}`).expect(400);
    await req('worker', 'get', `/me/holidays?from=${start}&to=${addDays(start, 400)}`).expect(400);
    const body ={ leave_type_id: leaveType.id, from_date: start, to_date: to, reason: 'Planned leave' };
    const row = (await req('worker', 'post', '/me/leave-requests').send(body).expect(201)).body.data;
    expect(row.days).toBe(2);
    // a second request for the same days is refused while the first is still pending
    const dup = await req('worker', 'post', '/me/leave-requests').send({ ...body, from_date: to, reason: 'Overlap' }).expect(409);
    expect(dup.body.error.message).toMatch(/waiting for approval/);
    expect((await req('manager', 'get', '/leave-balances').expect(200)).body.data).toEqual(expect.arrayContaining([expect.objectContaining({ balance: 12 })]));
    await req('stranger', 'post', `/leave-requests/${row.id}/approve`).send({}).expect(404);
    await req('manager', 'post', `/leave-requests/${row.id}/approve`).send({ remark: 'Approved' }).expect(200);
    const year = Number(start.slice(0, 4));
    expect((await req('worker', 'get', `/me/leave-balances?year=${year}`).expect(200)).body.data).toEqual(expect.arrayContaining([expect.objectContaining({ balance: 10, used: 2 })]));
    expect(await db.attendanceDay.count({ where: { leaveRequestId: row.id, status: 'ON_LEAVE' } })).toBe(2);
    await req('worker', 'post', '/me/leave-requests').send(body).expect(409);
    await req('worker', 'post', `/me/leave-requests/${row.id}/cancel`).expect(200);
    expect(await db.attendanceDay.count({ where: { leaveRequestId: row.id } })).toBe(0);
    expect(+(await db.leaveBalance.findFirstOrThrow({ where: { leaveTypeId: leaveType.id } })).used).toBe(0);
    expect(await db.auditLog.count({ where: { entityId: row.id } })).toBe(3);
  });

  it('handles leave adjustments, half-day attendance and private attachment permissions', async () => {
    const type = (await req('admin', 'post', '/leave-types').send({ code: 'SL', name: 'Sick leave', yearly_quota: 1, requires_attachment_after_days: 0 }).expect(201)).body.data;
    await req('admin', 'post', '/leave-balances/adjust').send({ user_id: staff.worker.id, leave_type_id: type.id, year: Number(start.slice(0, 4)), days: 1, reason: 'Transferred allowance' }).expect(200);
    const input = { leave_type_id: type.id, from_date: start, to_date: start, is_half_day: true, half_day_part: 'FIRST_HALF', reason: 'Appointment' };
    await req('worker', 'post', '/me/leave-requests').send(input).expect(400);
    const multipart = req('worker', 'post', '/me/leave-requests');
    for (const [key, value] of Object.entries(input)) multipart.field(key, String(value));
    const row = (await multipart.attach('attachment', Buffer.from('%PDF-1.4\n%%EOF'), { filename: 'receipt.pdf', contentType: 'application/pdf' }).expect(201)).body.data;
    expect(row.days).toBe(.5);
    const path = '/files/signed-url?key=' + encodeURIComponent(row.attachment_key);
    await req('stranger', 'get', path).expect(404);
    await req('manager', 'get', path).expect(200);
    await req('manager', 'post', `/leave-requests/${row.id}/approve`).send({}).expect(200);
    expect(await db.attendanceDay.findFirst({ where: { leaveRequestId: row.id } })).toMatchObject({ status: 'HALF_DAY' });
    await req('admin', 'post', `/leave-requests/${row.id}/reject`).send({ remark: 'Duplicate submission' }).expect(200);
    expect(+(await db.leaveBalance.findFirstOrThrow({ where: { leaveTypeId: type.id } })).balance!).toBe(2);
  });
  it('allows a manager to approve a past missing punch and recalculates attendance once', async () => {
    const target = addDays(today, -2);
    const site = (await req('admin', 'post', '/sites').send({ code: 'HQ', name: 'HQ', geofence_type: 'CIRCLE', center: { lat: 23, lng: 72 }, radius_m: 100 }).expect(201)).body.data;
    await db.userSite.create({ data: { userId: staff.worker.id, siteId: site.id, isPrimary: true } });
    const dto = { attendance_date: target, reg_type: 'MISSED_CHECK_IN', requested_check_in: target + 'T09:00:00+05:30', requested_check_out: target + 'T18:00:00+05:30', site_id: site.id, reason: 'Missed recording both punches' };
    await req('worker', 'post', '/me/regularizations').send({ ...dto, attendance_date: today }).expect(400);
    const row = (await req('worker', 'post', '/me/regularizations').send(dto).expect(201)).body.data;
    await req('worker', 'post', '/me/regularizations').send(dto).expect(409);
    await req('stranger', 'post', `/regularizations/${row.id}/approve`).send({}).expect(404);
    await req('manager', 'post', `/regularizations/${row.id}/reject`).send({}).expect(400);
    const result = (await req('manager', 'post', `/regularizations/${row.id}/approve`).send({ remark: 'Confirmed with the site lead' }).expect(200)).body.data;
    await req('manager', 'post', `/regularizations/${row.id}/approve`).send({}).expect(200);
    expect(await db.attendanceDay.findUnique({ where: { id: result.attendance_day_id } })).toMatchObject({ status: 'PRESENT', workedMinutes: 540, isManuallyEdited: true });
    expect(await db.punch.count({ where: { attendanceDayId: result.attendance_day_id, source: 'REGULARIZATION' } })).toBe(2);
  });

  it('syncs an offline batch in capture order, returns item errors and replays accepted keys', async () => {
    const clock = new Date();
    const checkIn = new Date(+clock - 120 * 60_000);
    const checkOut = new Date(+clock - 15 * 60_000);
    const wallTime = (at: Date) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }).format(at);
    const shift = await db.shift.findFirstOrThrow({ where: { name: 'General' } });
    const startTime = wallTime(checkIn), endTime = wallTime(new Date(+clock + 30 * 60_000));
    await db.shift.update({ where: { id: shift.id }, data: { startTime: toDbTime(startTime), endTime: toDbTime(endTime), isNightShift: endTime < startTime } });
    const photo = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#557788' } }).jpeg().toBuffer();
    const item = (punch_type: string, at: Date) => ({
      punch_type, idempotency_key: randomUUID(), latitude: 23, longitude: 72, accuracy_m: 10,
      location_time: at.toISOString(), device_time: at.toISOString(), is_mocked: false, is_rooted: false,
    });
    const batch = [item('CHECK_OUT', checkOut), item('CHECK_IN', checkIn), item('CHECK_IN', new Date(+clock - 13 * 3_600_000)), { invalid: true }];
      const submit = () => {
        const call = req('worker', 'post', '/attendance/sync').field('punches', JSON.stringify(batch));
        for (let index = 0; index < 3; index++) call.attach('selfie_' + index, photo, 'selfie.jpg');
        return call.expect(200);
      };
      const result = (await submit()).body.data;
      expect(result[0].data).toMatchObject({ punch_type: 'CHECK_OUT', is_offline: true, server_time: checkOut.toISOString() });
      expect(result[1].data).toMatchObject({ punch_type: 'CHECK_IN', is_offline: true, server_time: checkIn.toISOString() });
      expect(result[2].error.code).toBe('OFFLINE_TOO_OLD');
      expect(result[3].error.code).toBe('VALIDATION_ERROR');
      expect((await submit()).body.data).toEqual(result);
      expect(await db.punch.count({ where: { source: 'OFFLINE_SYNC', userId: staff.worker.id } })).toBe(2);
  });

  it('enforces alternating break punches and deducts break time from a finished day', async () => {
    const userId = await create('breaker', 'EMPLOYEE', staff.manager.id, true);
    const site = await db.site.findFirstOrThrow({ where: { code: 'HQ' } });
    const clock = new Date(), startAt = new Date(+clock - 80 * 60_000), endAt = new Date(+clock + 60 * 60_000);
    const wall = (date: Date) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }).format(date);
    const shift = await db.shift.create({ data: { name: 'Break shift', startTime: toDbTime(wall(startAt)), endTime: toDbTime(wall(endAt)), isNightShift: wall(endAt) < wall(startAt), weekOffDays: [] } });
    const date = businessDateString(startAt, 'Asia/Kolkata');
    await db.userShift.create({ data: { userId, shiftId: shift.id, effectiveFrom: dateOnly(date) } });
    await db.userSite.create({ data: { userId, siteId: site.id, isPrimary: true } });
    const day = await db.attendanceDay.create({ data: { userId, attendanceDate: dateOnly(date), shiftId: shift.id, shiftStartAt: startAt, shiftEndAt: endAt, checkInAt: startAt, status: 'PRESENT' } });
    const file = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#228877' } }).jpeg().toBuffer();
    const punch = (path: string) => {
      const at = new Date().toISOString();
      const body = { idempotency_key: randomUUID(), latitude: 23, longitude: 72, accuracy_m: 10, location_time: at, device_time: at, is_mocked: false, is_rooted: false };
      const call = req('breaker', 'post', '/attendance/' + path);
      for (const [key, value] of Object.entries(body)) call.field(key, String(value));
      return call.attach('selfie', file, 'selfie.jpg');
    };
    await punch('break-in').expect(422);
    await punch('break-out').expect(201);
    expect((await req('breaker', 'get', '/me/today').expect(200)).body.data.on_break).toBe(true);
    await punch('break-out').expect(422);
    await punch('break-in').expect(201);
    await db.punch.createMany({ data: [
      { userId, attendanceDayId: day.id, punchType: 'BREAK_OUT', source: 'MANUAL', serverTime: new Date(+clock - 60 * 60_000) },
      { userId, attendanceDayId: day.id, punchType: 'BREAK_IN', source: 'MANUAL', serverTime: new Date(+clock - 30 * 60_000) },
    ] });
    await punch('check-out').expect(201);
    expect(await db.attendanceDay.findUnique({ where: { id: day.id } })).toMatchObject({ breakMinutes: 30, workedMinutes: 50 });
  });

  it('queues qualifying overtime and counts it only after a scoped approval', async () => {
    const day = await db.attendanceDay.findFirstOrThrow({ where: { userId: staff.worker.id, isManuallyEdited: true } });
    const pending = await db.overtimeRequest.findFirstOrThrow({ where: { attendanceDayId: day.id } });
    expect(pending).toMatchObject({ overtimeMinutes: 60, status: 'PENDING' });
    expect(day.approvedOvertimeMinutes).toBe(0);
    expect((await req('stranger', 'get', '/overtime-requests').expect(200)).body.data).toEqual([]);
    await req('stranger', 'post', `/overtime-requests/${pending.id}/approve`).send({}).expect(404);
    const result = await req('manager', 'post', `/overtime-requests/${pending.id}/approve`).send({ remark: 'Confirmed' }).expect(200);
    expect(result.body.data).toMatchObject({ status: 'APPROVED', approved_overtime_minutes: 60 });
  });

  it('accepts pings only during an open shift and scopes the live map to the manager team', async () => {
    const userId = await create('tracker', 'EMPLOYEE', staff.manager.id, true);
    const site = await db.site.findFirstOrThrow({ where: { name: 'HQ' } });
    await db.userSite.create({ data: { userId, siteId: site.id } });
    const point = await db.$queryRaw<{ lat: number; lng: number }[]>`
      SELECT ST_Y(center::geometry) AS lat, ST_X(center::geometry) AS lng FROM sites WHERE id = ${site.id}::uuid`;
    const ping = { ...point[0], accuracy_m: 5, location_enabled: true, is_mocked: false, captured_at: new Date().toISOString() };
    await req('tracker', 'post', '/me/pings').send({ pings: [ping] }).expect(422);
    await db.attendanceDay.create({ data: {
      userId, attendanceDate: dateOnly(today), checkInAt: new Date(Date.now() - 30 * 60_000),
      shiftEndAt: new Date(Date.now() + 60 * 60_000), checkInSiteId: site.id, status: 'PRESENT',
    } });
    expect((await req('tracker', 'post', '/me/pings').send({ pings: [ping, ping] }).expect(200)).body.data).toMatchObject({ accepted: 1, skipped: 1 });
    const result = (await req('manager', 'get', '/live-map').expect(200)).body.data;
    expect(result.users.find((row: { user: { id: string } }) => row.user.id === userId))
      .toMatchObject({ latitude: ping.lat, longitude: ping.lng, inside: true, stale: false });
    expect((await req('stranger', 'get', '/live-map').expect(200)).body.data.users).toEqual([]);
  });

  it('raises all six alerts, scopes decisions and inbox access, and fans out push', async () => {
    const userId = staff.tracker.id;
    const day = await db.attendanceDay.findFirstOrThrow({ where: { userId } });
    const old = new Date(Date.now() - 20 * 60_000);
    const newer = new Date(Date.now() - 8 * 60_000);
    await db.locationPing.deleteMany({ where: { userId } });
    const outside = { lat: 23.1, lng: 72.1, accuracy_m: 5, is_mocked: false, location_enabled: true };
    await req('tracker', 'post', '/me/pings').send({ pings: [
      { ...outside, captured_at: old.toISOString() }, { ...outside, captured_at: newer.toISOString() },
    ] }).expect(200);
    await req('tracker', 'post', '/me/pings').send({ pings: [
      { location_enabled: false, is_mocked: false, captured_at: new Date().toISOString() },
    ] }).expect(200);
    const meta = { ip: null, requestId: null, userAgent: null, deviceUid: null, appVersion: null };
    await app.get(DeviceRegistrationService).registerOnLogin(userId, {
      deviceUid: randomUUID(), platform: 'ANDROID', isRooted: true, isEmulator: false,
    }, meta);
    for (let index = 0; index < 5; index++) {
      await req('tracker', 'post', '/attendance/client-events').send({ event: 'MOCK_LOCATION', attempt_type: 'CHECK_IN' }).expect(204);
    }
    const alerts = (await req('manager', 'get', '/alerts?user_id=' + userId).expect(200)).body.data;
    expect(alerts.map((alert: { alert_type: string }) => alert.alert_type).sort()).toEqual([
      'DEVICE_COMPROMISED', 'LEFT_SITE', 'LOCATION_OFF_DURING_SHIFT', 'MOCK_LOCATION_ATTEMPT', 'NEW_DEVICE', 'REPEATED_BLOCKS',
    ]);
    const left = alerts.find((a: { alert_type: string }) => a.alert_type === 'LEFT_SITE');
    expect(left.site_id).toBe(day.checkInSiteId);
    await req('stranger', 'post', `/alerts/${left.id}/close`).send({ remark: 'Outside my team' }).expect(404);
    await req('manager', 'post', `/alerts/${left.id}/acknowledge`).send({ remark: 'Reviewing' }).expect(200);
    expect((await req('admin', 'post', `/alerts/${left.id}/close`).send({ remark: 'Reviewed' }).expect(200)).body.data.status).toBe('CLOSED');
    expect((await req('worker', 'get', '/me/notifications').expect(200)).body.data.map((notice: { type: string }) => notice.type)).toEqual(
      expect.arrayContaining(['LEAVE_DECIDED', 'REGULARIZATION_DECIDED', 'OVERTIME_DECIDED']),
    );
    const inbox = (await req('manager', 'get', '/me/notifications').expect(200)).body;
    expect(inbox.unread_count).toBe(6);
    await req('stranger', 'post', `/me/notifications/${inbox.data[0].id}/read`).expect(404);
    await req('manager', 'post', `/me/notifications/${inbox.data[0].id}/read`).expect(200);
    await db.device.create({ data: { userId: staff.manager.id, deviceUid: randomUUID(), platform: 'ANDROID',
      status: 'APPROVED', pushToken: 'ExponentPushToken[phase2-test]' } });
    await new AlertDeliveryService(db, app.get(PushService)).deliver(new Date(Date.now() + 60_000));
    expect(app.get(PushService).sent.filter(message => message.to === 'ExponentPushToken[phase2-test]')).toHaveLength(6);
  });

  it('delivers live punch, alert and throttled ping events only to authorized viewers', async () => {
    await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const connect = (as: string) => io(`http://127.0.0.1:${port}/live`, {
      auth: { token: staff[as].token }, transports: ['websocket'], reconnection: false, autoConnect: false,
    });
    const manager = connect('manager'), stranger = connect('stranger'), employee = connect('tracker');
    const watched = ['punch.created', 'alert.created', 'ping.received'] as const;
    const received: string[] = [], hidden: string[] = [];
    for (const event of watched) {
      manager.on(event, data => { if (data.user_id === staff.tracker.id) received.push(event); });
      stranger.on(event, () => hidden.push(event));
    }
    const open = (client: typeof manager) => new Promise<void>((resolve, reject) => {
      client.once('connect', resolve).once('connect_error', reject).connect();
    });
    try {
      await expect(open(employee)).rejects.toThrow('Unauthorized');
      await Promise.all([open(manager), open(stranger)]);
      const userId = staff.tracker.id;
      const day = await db.attendanceDay.findFirstOrThrow({ where: { userId } });
      await db.locationPingLiveWindow.deleteMany({ where: { userId } });
      await db.$transaction(async tx => {
        await tx.punch.create({ data: { userId, attendanceDayId: day.id, punchType: 'CHECK_IN', source: 'REGULARIZATION' } });
        await tx.alert.create({ data: { userId, alertType: 'NEW_DEVICE', severity: 'LOW', message: 'Live update' } });
        for (let i = 0; i < 2; i++) {
          await tx.locationPing.create({ data: { userId, attendanceDayId: day.id, locationEnabled: false, capturedAt: new Date(Date.now() + i) } });
        }
      });
      await expect.poll(() => received.length).toBe(3);
      expect(received.sort()).toEqual([...watched].sort());
      expect(hidden).toEqual([]);
    } finally {
      manager.close();
      stranger.close();
      employee.close();
    }
  });

  it('previews and exports all workflow reports with team scope and payroll leave and overtime totals', async () => {
    const worker = staff.worker.id;
    const year = Number(start.slice(0, 4));
    const paid = await db.leaveType.findFirstOrThrow({ where: { code: 'CL' } });
    const unpaid = (await req('admin', 'post', '/leave-types').send({ code: 'LWP', name: 'Unpaid leave', is_paid: false, yearly_quota: 3 }).expect(201)).body.data;
    for (const [leaveType, date, half] of [[paid.id, start, false], [unpaid.id, addDays(start, 2), true]] as const) {
      const row = (await req('worker', 'post', '/me/leave-requests').send({
        leave_type_id: leaveType, from_date: date, to_date: date, reason: 'Payroll report fixture',
        ...(half && { is_half_day: true, half_day_part: 'FIRST_HALF' }),
      }).expect(201)).body.data;
      await req('manager', 'post', `/leave-requests/${row.id}/approve`).send({}).expect(200);
    }

    const from = addDays(today, -7), to = addDays(start, 2);
    const reports = [
      ['leave-register', 'leave_register', { from, to, user_id: worker }, 'Leave type'],
      ['leave-balance', 'leave_balance', { year, user_id: worker }, 'Balance'],
      ['regularization', 'regularization', { from, to, user_id: worker }, 'Requested in'],
      ['overtime', 'overtime', { from, to, user_id: worker }, 'Approved OT minutes'],
      ['alerts', 'alerts', { from, to, user_id: staff.tracker.id }, 'Acknowledged by'],
    ] as const;
    for (const [path, type, filters, header] of reports) {
      const query = new URLSearchParams(Object.entries(filters).map(([key, value]) => [key, String(value)]));
      expect((await req('manager', 'get', `/reports/${path}?${query}`).expect(200)).body.data.rows.length).toBeGreaterThan(0);
      expect((await req('stranger', 'get', `/reports/${path}?${query}`).expect(200)).body.data.rows).toEqual([]);
      const file = await req('manager', 'post', '/reports/export').send({ report_type: type, format: 'XLSX', filters })
        .buffer().parse((response, callback) => {
          const parts: Buffer[] = [];
          response.on('data', part => parts.push(part));
          response.on('end', () => callback(null, Buffer.concat(parts)));
        }).expect(200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(file.body);
      expect(workbook.worksheets[0].getRow(1).values).toContain(header);
    }

    const leaveMonths = new Set([start.slice(0, 7), to.slice(0, 7)]);
    let paidTotal = 0, unpaidTotal = 0;
    for (const month of leaveMonths) {
      const rows = (await req('manager', 'get', `/reports/payroll?month=${month}`).expect(200)).body.data.rows;
      const row = rows.find((entry: { emp_code: string }) => entry.emp_code === 'WORKER');
      paidTotal += row.paid_leave;
      unpaidTotal += row.unpaid_leave;
    }
    expect([paidTotal, unpaidTotal]).toEqual([1, .5]);
    const otRows = (await req('manager', 'get', `/reports/payroll?month=${addDays(today, -2).slice(0, 7)}`).expect(200)).body.data.rows;
    expect(otRows.find((row: { emp_code: string }) => row.emp_code === 'WORKER').approved_ot_hours).toBe(1);
  });

  it('carries forward capped unused leave and maintains the monthly ping partitions', async () => {
    const leaveType = (await req('admin', 'post', '/leave-types').send({
      code: 'CARRY', name: 'Carry forward leave', yearly_quota: 10, carry_forward_max: 4,
    }).expect(201)).body.data;
    const user_id = staff.worker.id;
    const year = Number(today.slice(0, 4));
    await req('admin', 'post', '/leave-balances/adjust').send({
      user_id, leave_type_id: leaveType.id, year, days: -2, reason: 'Opening year adjustment',
    }).expect(200);
    const balance = (await req('worker', 'get', `/me/leave-balances?year=${year + 1}&leave_type_id=${leaveType.id}`).expect(200)).body.data;
    expect(balance).toMatchObject([{ opening: 4, credited: 10, balance: 14 }]);

    const [old] = await db.$queryRaw<{ id: bigint }[]>`
      INSERT INTO location_pings (user_id, location_enabled, captured_at, received_at)
      VALUES (${staff.tracker.id}::uuid, false, now() - interval '91 days', now() - interval '91 days') RETURNING id`;
    const [future] = await db.$queryRaw<{ id: bigint; received_at: Date }[]>`
      INSERT INTO location_pings (user_id, location_enabled, captured_at, received_at)
      VALUES (${staff.tracker.id}::uuid, false, now(), date_trunc('month', now()) + interval '3 months 1 day') RETURNING id, received_at`;
    await db.$executeRaw`SELECT ensure_location_ping_partitions(3)`;
    const [moved] = await db.$queryRaw<{ partition_name: string }[]>`
      SELECT tableoid::regclass::text AS partition_name FROM location_pings WHERE id = ${future.id} AND received_at = ${future.received_at}`;
    expect(moved.partition_name).toMatch(/^location_pings_\d{4}_\d{2}$/);
    const jobs = new MaintenanceService(db, app.get(StorageService), app.get(SettingsService));
    await jobs.locationPingRetention();
    expect(await db.locationPing.count({ where: { id: old.id } })).toBe(0);
  });

});
