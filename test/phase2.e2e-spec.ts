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
    const manager = await create('manager', 'MANAGER');
    await create('stranger', 'MANAGER');
    await create('worker', 'EMPLOYEE', manager, true);
    const shift = await db.shift.create({ data: { name: 'General', startTime: toDbTime('09:00'), endTime: toDbTime('18:00'), weekOffDays: [] } });
    await db.userShift.create({ data: { userId: staff.worker.id, shiftId: shift.id, effectiveFrom: dateOnly(addDays(today, -30)) } });
  });
  afterAll(async () => { await app?.close(); });

  it('scopes leave, excludes holidays, audits decisions, and restores approved leave balance on cancellation', async () => {
    const leaveType = (await req('admin', 'post', '/leave-types').send({ code: 'CL', name: 'Casual leave', yearly_quota: 12 }).expect(201)).body.data;
    const to = addDays(start, 2);
    await db.holiday.create({ data: { name: 'Test holiday', holidayDate: dateOnly(addDays(start, 1)) } });
    const body = { leave_type_id: leaveType.id, from_date: start, to_date: to, reason: 'Planned leave' };
    const row = (await req('worker', 'post', '/me/leave-requests').send(body).expect(201)).body.data;
    expect(row.days).toBe(2);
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
    const site = await db.site.findUniqueOrThrow({ where: { code: 'HQ' } });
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

});
