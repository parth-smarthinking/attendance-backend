import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { resetDb } from './reset-db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as bcrypt from 'bcrypt';
import ExcelJS from 'exceljs';
import Redis from 'ioredis';
import { DateTime } from 'luxon';
import request from 'supertest';
import sharp from 'sharp';
import { Jobs, Queues } from '../src/infra/queue/queues';
import { MaintenanceService } from '../src/jobs/maintenance.service';
import { StorageService } from '../src/infra/storage/storage.service';
import { PushService } from '../src/infra/push/push.service';
import { ReportExportService } from '../src/modules/reports/report-export.service';
import { TokenService } from '../src/modules/auth/token.service';
import { ShiftResolver } from '../src/modules/shifts/shift-resolver.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { ConsoleSmsProvider } from '../src/infra/sms/console-sms.provider';
import { SMS_PROVIDER } from '../src/infra/sms/sms.provider';
import { AttendanceDayService } from '../src/modules/attendance/core/attendance-day.service';
import { AttendanceJobsService } from '../src/modules/attendance/core/attendance-jobs.service';
import { SettingsService } from '../src/modules/settings/settings.service';

/**
 * Phase 1 acceptance (BRD 11.3) against real Postgres/PostGIS, Redis and MinIO.
 * The shift is built around "now" so the suite is deterministic at any time of day.
 */
const TZ = 'Asia/Kolkata';
const PASSWORD = 'Str0ngPassw0rd!';
let JPEG: Buffer;
const dev = (uid: string, extra: object = {}) => ({ device_uid: uid, platform: 'ANDROID', model: 'Pixel 8', os_version: '15', app_version: '1.0.0', is_rooted: false, is_emulator: false, ...extra });

// Head Office: circle 100 m at (23.0225, 72.5714). 0.001 deg of latitude ~ 111 m.
const HO = { lat: 23.0225, lng: 72.5714 };
const INSIDE = { lat: HO.lat + 0.0003, lng: HO.lng }; // ~33 m
const OUTSIDE_200M = { lat: HO.lat + 0.0018, lng: HO.lng }; // ~200 m: 100 m beyond the fence

describe('Phase 1 (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let sms: ConsoleSmsProvider;
  let redis: Redis;
  let jobs: AttendanceJobsService;
  const http = () => request(app.getHttpAdapter().getInstance());
  const api = (p: string) => `/api/v1${p}`;
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  let admin = ''; // SUPER_ADMIN web token
  let manager = ''; // an ADMIN with a team (E1, E3); the Manager role is retired
  let ids: Record<string, string> = {};
  const tok: Record<string, string> = {};

  async function webLogin(email: string, password = PASSWORD) {
    const res = await http().post(api('/auth/login')).send({ email, password }).expect(200);
    return res.body.data.access_token as string;
  }
  async function mobileLogin(phone: string, device: object) {
    await redis.del(`otp:cooldown:${phone}`, `otp:sends:${phone}`); // real resend limits would block back-to-back logins
    await http().post(api('/auth/otp/send')).send({ phone }).expect(200);
    const res = await http().post(api('/auth/otp/verify')).send({ phone, otp: sms.sent.get(phone), device }).expect(200);
    return { token: res.body.data.access_token as string, deviceStatus: res.body.data.device_status as string };
  }
  function admin$(method: 'post' | 'patch' | 'put' | 'get', path: string, body?: object, token = admin) {
    const r = http()[method](api(path)).set(bearer(token));
    return body ? r.send(body) : r;
  }

  function punch(path: 'check-in' | 'check-out', token: string, deviceUid: string, over: Record<string, unknown> = {}, file: Buffer | null = JPEG, filename = 'selfie.jpg') {
    const now = new Date().toISOString();
    const f: Record<string, unknown> = {
      idempotency_key: randomUUID(), latitude: INSIDE.lat, longitude: INSIDE.lng, accuracy_m: 10, location_time: now, device_time: now,
      is_mocked: false, is_rooted: false, ...over,
    };
    const r = http().post(api(`/attendance/${path}`)).set(bearer(token)).set('X-Device-Id', deviceUid);
    for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null) r.field(k, String(v));
    if (file) r.attach('selfie', file, { filename, contentType: 'image/jpeg' });
    return r;
  }
  const blockedReasons = async (userId: string) => (await prisma.blockedAttempt.findMany({ where: { userId }, orderBy: { serverTime: 'asc' } })).map((b) => b.reason);

  beforeAll(async () => {
    JPEG = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#736655' } }).jpeg({ quality: 60 }).toBuffer();
    redis = new Redis(process.env.REDIS_URL!);
    await redis.flushdb();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    sms = app.get(SMS_PROVIDER);
    jobs = app.get(AttendanceJobsService);
    await resetDb(prisma);

    // settings + first super admin, like `npm run db:seed`
    const hash = await bcrypt.hash(PASSWORD, 4);
    await prisma.user.create({ data: { employeeCode: 'SA001', fullName: 'Owner', phone: '+919800000001', email: 'owner@example.com', role: 'SUPER_ADMIN', passwordHash: hash, isAttendanceTracked: false } });
    admin = await webLogin('owner@example.com');
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
  });

  // ------------------------------------------------------------------ setup via the API ---

  describe('master data', () => {
    it('creates a department, a shift around "now", two sites and users', async () => {
      const dept = await admin$('post', '/departments', { name: 'Operations', code: 'OPS' }).then((r) => r);
      expect(dept.status).toBe(201);
      ids.dept = dept.body.data.id;
      await admin$('post', '/departments', { name: 'Ops again', code: 'ops' }).then((r) => expect(r.status).toBe(409)); // CONFLICT on duplicate code

      const now = DateTime.now().setZone(TZ);
      const shift = await admin$('post', '/shifts', {
        name: 'Rolling', start_time: now.minus({ minutes: 60 }).toFormat('HH:mm'), end_time: now.plus({ hours: 7 }).toFormat('HH:mm'),
        grace_min: 10, half_day_min: 240, full_day_min: 480, week_off_days: [],
      });
      expect(shift.status).toBe(201);
      ids.shift = shift.body.data.id;
      expect(shift.body.data.is_night_shift).toBe(shift.body.data.end_time < shift.body.data.start_time); // SHF-02

      const ho = await admin$('post', '/sites', { code: 'HO', name: 'Head Office', geofence_type: 'CIRCLE', center: HO, radius_m: 100 });
      expect(ho.status).toBe(201);
      ids.ho = ho.body.data.id;
      expect(ho.body.data.center).toEqual({ lat: HO.lat, lng: HO.lng });

      const plant = await admin$('post', '/sites', {
        code: 'PLANT', name: 'Plant', geofence_type: 'POLYGON',
        polygon: [{ lat: 23.0, lng: 72.0 }, { lat: 23.0, lng: 72.01 }, { lat: 23.01, lng: 72.01 }, { lat: 23.01, lng: 72.0 }],
      });
      expect(plant.status).toBe(201);
      ids.plant = plant.body.data.id;
      expect(plant.body.data.polygon).toHaveLength(4);
    });

    it('rejects bad geometry: self-intersecting polygon, radius out of range, 2-point polygon', async () => {
      const bowtie = await admin$('post', '/sites', { code: 'BAD1', name: 'Bowtie', geofence_type: 'POLYGON', polygon: [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.01, lng: 72 }, { lat: 23, lng: 72.01 }] });
      expect(bowtie.status).toBe(400);
      expect(bowtie.body.error.code).toBe('VALIDATION_ERROR');
      expect((await admin$('post', '/sites', { code: 'BAD2', name: 'Tiny', geofence_type: 'CIRCLE', center: HO, radius_m: 5 })).status).toBe(400);
      expect((await admin$('post', '/sites', { code: 'BAD3', name: 'Line', geofence_type: 'POLYGON', polygon: [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72 }] })).status).toBe(400);
    });

    it('creates employees, an admin and her team; Admin cannot create admins', async () => {
      const mgr = await admin$('post', '/users', { employee_code: 'MGR1', full_name: 'Mona Admin', phone: '9811100001', email: 'mona@example.com', role: 'ADMIN', password: PASSWORD, department_id: ids.dept });
      expect(mgr.status).toBe(201);
      ids.mgr = mgr.body.data.id;
      expect(mgr.body.data.phone).toBe('+919811100001'); // normalised to E.164

      const emp = (code: string, phone: string, siteId: string, extra: object = {}) =>
        admin$('post', '/users', { employee_code: code, full_name: `Employee ${code}`, phone, site_ids: [siteId], primary_site_id: siteId, shift_id: ids.shift, shift_effective_from: '2000-01-01', department_id: ids.dept, ...extra });
      for (const [key, code, phone, site, extra] of [
        ['e1', 'E1', '+919811100011', ids.ho, { manager_id: ids.mgr }],
        ['e2', 'E2', '+919811100012', ids.ho, {}],
        ['e3', 'E3', '+919811100013', ids.ho, { manager_id: ids.mgr }],
        ['e4', 'E4', '+919811100014', ids.plant, {}],
        ['e5', 'E5', '+919811100015', ids.ho, {}],
      ] as const) {
        const r = await emp(code, phone, site, extra);
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        ids[key] = r.body.data.id;
      }

      // an Admin (HR) can manage employees but not other admins (BRD 3)
      const hr = await admin$('post', '/users', { employee_code: 'HR1', full_name: 'Hema HR', phone: '+919811100020', email: 'hema@example.com', role: 'ADMIN', password: PASSWORD });
      expect(hr.status).toBe(201);
      const hrToken = await webLogin('hema@example.com');
      const denied = await admin$('post', '/users', { employee_code: 'HR2', full_name: 'Another', phone: '+919811100021', email: 'a@example.com', role: 'ADMIN', password: PASSWORD }, hrToken);
      expect(denied.status).toBe(403);
      expect((await admin$('post', '/users', { employee_code: 'E1', full_name: 'Dup', phone: '+919811100099', site_ids: [ids.ho], primary_site_id: ids.ho, shift_id: ids.shift }, hrToken)).status).toBe(409);
      // admins need an email (DB rule + validation); the retired Manager role is refused
      expect((await admin$('post', '/users', { employee_code: 'MGR9', full_name: 'No Email', phone: '+919811100030', role: 'ADMIN' })).status).toBe(400);
      expect((await admin$('post', '/users', { employee_code: 'MGR8', full_name: 'Old Role', phone: '+919811100031', email: 'old@example.com', role: 'MANAGER', password: PASSWORD })).status).toBe(400);

      manager = await webLogin('mona@example.com');
    });

    it('site with assigned users cannot be deleted; test-point tool works', async () => {
      const del = await admin$('delete', '/sites/' + ids.ho as never).then((r) => r);
      expect(del.status).toBe(409);
      const inside = await admin$('get', `/sites/${ids.ho}/test-point?lat=${INSIDE.lat}&lng=${INSIDE.lng}`);
      expect(inside.body.data.inside).toBe(true);
      const out = await admin$('get', `/sites/${ids.ho}/test-point?lat=${OUTSIDE_200M.lat}&lng=${OUTSIDE_200M.lng}`);
      expect(out.body.data.inside).toBe(false);
      expect(out.body.data.distance_outside_m).toBeGreaterThan(80);
    });
  });

  // ------------------------------------------------------------------------ device binding ---

  describe('devices (DEV-*)', () => {
    it('first device is auto-approved; a second phone stays PENDING until an admin approves', async () => {
      const a = await mobileLogin('+919811100011', dev('E1-PHONE-A'));
      expect(a.deviceStatus).toBe('APPROVED');
      tok.e1a = a.token;
      const b = await mobileLogin('+919811100011', dev('E1-PHONE-B', { model: 'Galaxy A55' }));
      expect(b.deviceStatus).toBe('PENDING');
      tok.e1b = b.token;

      // punches from the pending phone are refused and logged
      const res = await punch('check-in', tok.e1b, 'E1-PHONE-B');
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('DEVICE_NOT_APPROVED');
      expect(await blockedReasons(ids.e1)).toContain('DEVICE_NOT_APPROVED');
    });

    it('admin queue: remark is mandatory; approving B revokes A (one approved device per user)', async () => {
      const list = await admin$('get', `/devices?status=PENDING&user_id=${ids.e1}`);
      expect(list.body.data).toHaveLength(1);
      const deviceB = list.body.data[0];
      expect(deviceB.current_approved_device.model).toBe('Pixel 8');

      expect((await admin$('post', `/devices/${deviceB.id}/approve`, {})).status).toBe(400); // remark missing
      const ok = await admin$('post', `/devices/${deviceB.id}/approve`, { remark: 'Lost the old phone' });
      expect(ok.status).toBe(200);
      expect(ok.body.data.status).toBe('APPROVED');
      const all = await prisma.device.findMany({ where: { userId: ids.e1 } });
      expect(all.find((d) => d.deviceUid === 'E1-PHONE-A')!.status).toBe('REVOKED');

      // switch back so the later tests use phone A: revoke B, approve A
      const devA = all.find((d) => d.deviceUid === 'E1-PHONE-A')!;
      await admin$('post', `/devices/${deviceB.id}/revoke`, { remark: 'Back to the old phone' }).then((r) => expect(r.status).toBe(200));
      await admin$('post', `/devices/${devA.id}/approve`, { remark: 'Old phone found' }).then((r) => expect(r.status).toBe(200));
    });
  });

  // ------------------------------------------------------------------------ the punch rules ---

  describe('punch validation order (BRD 5.1)', () => {
    it('GET /me/today shows shift, assigned fence and NOT_CHECKED_IN', async () => {
      const res = await http().get(api('/me/today')).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A').expect(200);
      expect(res.body.data).toMatchObject({ state: 'NOT_CHECKED_IN', device_status: 'APPROVED', limits: { max_accuracy_m: 50, max_location_age_s: 30 } });
      expect(res.body.data.sites[0]).toMatchObject({ name: 'Head Office', geofence_type: 'CIRCLE', radius_m: 100 });
      expect(res.body.data.shift.name).toBe('Rolling');
    });

    it('mock GPS -> MOCK_LOCATION; stale fix -> STALE_LOCATION; low accuracy -> LOW_ACCURACY', async () => {
      const mock = await punch('check-in', tok.e1a, 'E1-PHONE-A', { is_mocked: true });
      expect([mock.status, mock.body.error.code]).toEqual([422, 'MOCK_LOCATION']);
      const stale = await punch('check-in', tok.e1a, 'E1-PHONE-A', { location_time: new Date(Date.now() - 120_000).toISOString() });
      expect(stale.body.error.code).toBe('STALE_LOCATION');
      const lowAcc = await punch('check-in', tok.e1a, 'E1-PHONE-A', { accuracy_m: 80 });
      expect(lowAcc.body.error.code).toBe('LOW_ACCURACY');
      expect(lowAcc.body.error.details).toMatchObject({ accuracy_m: 80, limit_m: 50 });
    });

    it('audits a mismatched device header and returns the same stored rejection for a concurrent retry', async () => {
      const idempotency_key = randomUUID();
      const before = await prisma.blockedAttempt.count({ where: { userId: ids.e1, reason: 'DEVICE_NOT_APPROVED' } });
      const [first, retry] = await Promise.all([
        punch('check-in', tok.e1a, 'WRONG-PHONE', { idempotency_key }),
        punch('check-in', tok.e1a, 'WRONG-PHONE', { idempotency_key }),
      ]);
      expect(first.status).toBe(422);
      expect(first.body.error.code).toBe('DEVICE_NOT_APPROVED');
      expect(retry.body).toEqual(first.body);
      expect(await prisma.blockedAttempt.count({ where: { userId: ids.e1, reason: 'DEVICE_NOT_APPROVED' } })).toBe(before + 1);
    });

    it('rooted / emulator phone -> DEVICE_COMPROMISED (and the device stays flagged)', async () => {
      const e5 = await mobileLogin('+919811100015', dev('E5-PHONE'));
      const res = await punch('check-in', e5.token, 'E5-PHONE', { is_rooted: true });
      expect(res.body.error.code).toBe('DEVICE_COMPROMISED');
      const again = await punch('check-in', e5.token, 'E5-PHONE'); // is_rooted now false in the request, but the device is flagged
      expect(again.body.error.code).toBe('DEVICE_COMPROMISED');
      expect((await prisma.device.findFirstOrThrow({ where: { deviceUid: 'E5-PHONE' } })).isRooted).toBe(true);
      const emulator = await mobileLogin('+919811100015', dev('E5-EMULATOR', { is_emulator: true }));
      expect(emulator.deviceStatus).toBe('PENDING');
      expect((await punch('check-in', emulator.token, 'E5-EMULATOR')).body.error.code).toBe('DEVICE_COMPROMISED');
    });

    it('200 m from a 100 m site -> OUTSIDE_GEOFENCE with nearest site and distance', async () => {
      const res = await punch('check-in', tok.e1a, 'E1-PHONE-A', { latitude: OUTSIDE_200M.lat, longitude: OUTSIDE_200M.lng });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('OUTSIDE_GEOFENCE');
      expect(res.body.error.details.nearest_site).toBe('Head Office');
      expect(res.body.error.details.distance_m).toBeGreaterThan(80);
      expect(res.body.error.message).toMatch(/away from Head Office/);
      const blocked = await prisma.blockedAttempt.findFirstOrThrow({ where: { userId: ids.e1, reason: 'OUTSIDE_GEOFENCE' } });
      expect(blocked.nearestSiteId).toBe(ids.ho);
      expect(Number(blocked.distanceFromSiteM)).toBeGreaterThan(80);
    });

    it('missing or fake selfie -> SELFIE_REQUIRED / SELFIE_INVALID (not a JPEG/PNG, over 2 MB)', async () => {
      expect((await punch('check-in', tok.e1a, 'E1-PHONE-A', {}, null)).body.error.code).toBe('SELFIE_REQUIRED');
      expect((await punch('check-in', tok.e1a, 'E1-PHONE-A', {}, Buffer.from('<?php echo 1; ?>'), 'selfie.jpg')).body.error.code).toBe('SELFIE_INVALID');
      const truncated = JPEG.subarray(0, Math.floor(JPEG.length / 2));
      expect((await punch('check-in', tok.e1a, 'E1-PHONE-A', {}, truncated)).body.error.code).toBe('SELFIE_INVALID');
      const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024 + 10)]);
      expect((await punch('check-in', tok.e1a, 'E1-PHONE-A', {}, big)).body.error.code).toBe('SELFIE_INVALID');
    });

    it('body validation errors are 400 VALIDATION_ERROR and are not blocked attempts', async () => {
      const before = await prisma.blockedAttempt.count({ where: { userId: ids.e1 } });
      const res = await punch('check-in', tok.e1a, 'E1-PHONE-A', { latitude: 999 });
      expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
      expect(await prisma.blockedAttempt.count({ where: { userId: ids.e1 } })).toBe(before);
    });

    it('accepted check-in: 201, server time, site, distance; LATE (shift began 60 min ago, grace 10); selfie stored', async () => {
      const key = randomUUID();
      // the phone clock is 2 hours wrong: the recorded time must still be the server's (ATT-05)
      const phoneTime = new Date(Date.now() + 2 * 3600_000).toISOString();
      const [res, concurrentRetry] = await Promise.all([
        punch('check-in', tok.e1a, 'E1-PHONE-A', { idempotency_key: key, device_time: phoneTime }),
        punch('check-in', tok.e1a, 'E1-PHONE-A', { idempotency_key: key, device_time: phoneTime }),
      ]);
      expect(concurrentRetry.status).toBe(201);
      expect(concurrentRetry.body).toEqual(res.body);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const d = res.body.data;
      expect(d).toMatchObject({ punch_type: 'CHECK_IN', site: { name: 'Head Office' }, status: 'LATE' });
      expect(d.late_minutes).toBeGreaterThanOrEqual(59);
      expect(d.distance_from_site_m).toBeGreaterThan(20);
      expect(Math.abs(new Date(d.server_time).getTime() - Date.now())).toBeLessThan(10_000);
      ids.e1Punch = d.punch_id;

      const row = await prisma.punch.findUniqueOrThrow({ where: { id: d.punch_id } });
      expect(row.timeMismatch).toBe(true);
      expect(row.deviceTime!.toISOString()).toBe(phoneTime);
      expect(row.serverTime.toISOString()).toBe(d.server_time);
      expect(row.selfieKey).toMatch(new RegExp(`^selfies/\\d{4}/\\d{2}/${ids.e1}/${d.punch_id}\\.jpg$`)); // SLF-03
      expect(row.isMocked).toBe(false);

      // idempotent replay (ATT-08): same key -> same result, no second punch
      const replay = await punch('check-in', tok.e1a, 'E1-PHONE-A', { idempotency_key: key });
      expect(replay.body).toEqual(res.body);
      const rejected = await punch('check-out', tok.e1a, 'E1-PHONE-A', { idempotency_key: key });
      expect(rejected.status).toBe(409);
      expect(await prisma.punch.count({ where: { userId: ids.e1 } })).toBe(1);
    });

    it('second check-in -> ALREADY_CHECKED_IN; GET /me/today shows CHECKED_IN', async () => {
      const res = await punch('check-in', tok.e1a, 'E1-PHONE-A');
      expect(res.body.error.code).toBe('ALREADY_CHECKED_IN');
      const today = await http().get(api('/me/today')).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A');
      expect(today.body.data.state).toBe('CHECKED_IN');
    });

    it('two simultaneous check-ins for one user: exactly one wins (advisory lock)', async () => {
      const e2 = await mobileLogin('+919811100012', dev('E2-PHONE'));
      tok.e2 = e2.token;
      const [a, b] = await Promise.all([punch('check-in', e2.token, 'E2-PHONE'), punch('check-in', e2.token, 'E2-PHONE')]);
      expect([a.status, b.status].sort()).toEqual([201, 422]);
      expect(await prisma.punch.count({ where: { userId: ids.e2, punchType: 'CHECK_IN' } })).toBe(1);
    });

    it('check-out: same location rules; the day is recalculated (rule 5: short day is ABSENT); second check-out -> NOT_CHECKED_IN', async () => {
      const out = await punch('check-out', tok.e1a, 'E1-PHONE-A', { latitude: OUTSIDE_200M.lat, longitude: OUTSIDE_200M.lng });
      expect(out.body.error.code).toBe('OUTSIDE_GEOFENCE'); // ATT-04
      const ok = await punch('check-out', tok.e1a, 'E1-PHONE-A');
      expect(ok.status).toBe(201);
      expect(ok.body.data).toMatchObject({ punch_type: 'CHECK_OUT', worked_minutes: 0, status: 'ABSENT' });
      expect((await punch('check-out', tok.e1a, 'E1-PHONE-A')).body.error.code).toBe('NOT_CHECKED_IN');
    });

    it('a check-out with no check-in -> NOT_CHECKED_IN', async () => {
      const e3 = await mobileLogin('+919811100013', dev('E3-PHONE'));
      tok.e3 = e3.token;
      expect((await punch('check-out', e3.token, 'E3-PHONE')).body.error.code).toBe('NOT_CHECKED_IN');
    });

    it('polygon site: a point inside is accepted, a point just outside is rejected (server-side PostGIS)', async () => {
      const e4 = await mobileLogin('+919811100014', dev('E4-PHONE'));
      tok.e4 = e4.token;
      const justOutside = await punch('check-in', e4.token, 'E4-PHONE', { latitude: 23.005, longitude: 72.0101, accuracy_m: 5 }); // ~10 m past the east edge
      expect(justOutside.body.error.code).toBe('OUTSIDE_GEOFENCE');
      expect(justOutside.body.error.details.distance_m).toBeLessThan(30);
      const inside = await punch('check-in', e4.token, 'E4-PHONE', { latitude: 23.005, longitude: 72.005 });
      expect(inside.status).toBe(201);
      expect(inside.body.data.site.name).toBe('Plant');
    });

    it('client-reported failures (LOCATION_OFF, PERMISSION_DENIED) land in the blocked log (LOC-11)', async () => {
      await http().post(api('/attendance/client-events')).set(bearer(tok.e3)).set('X-Device-Id', 'E3-PHONE').send({ event: 'LOCATION_OFF', attempt_type: 'CHECK_IN', details: { os: 'android' } }).expect(204);
      await http().post(api('/attendance/client-events')).set(bearer(tok.e3)).set('X-Device-Id', 'E3-PHONE').send({ event: 'PERMISSION_DENIED', attempt_type: 'CHECK_IN' }).expect(204);
      const rows = await prisma.blockedAttempt.findMany({ where: { userId: ids.e3, source: 'CLIENT' } });
      expect(rows.map((r) => r.reason).sort()).toEqual(['LOCATION_OFF', 'PERMISSION_DENIED']);
      await http().post(api('/attendance/client-events')).set(bearer(tok.e3)).set('X-Device-Id', 'E3-PHONE').send({ event: 'NOPE', attempt_type: 'CHECK_IN' }).expect(400);
    });

    it('settings: only Super Admin writes; a changed max_accuracy_m applies to the next punch', async () => {
      const hr = await webLogin('hema@example.com');
      expect((await admin$('patch', '/settings', { max_accuracy_m: 20 }, hr)).status).toBe(403);
      expect((await admin$('patch', '/settings', { max_accuracy_m: 'abc' })).status).toBe(400);
      expect((await admin$('patch', '/settings', { unknown_key: 1 })).status).toBe(400);
      expect((await admin$('patch', '/settings', { max_accuracy_m: 20 })).status).toBe(200);
      app.get(SettingsService).invalidate();
      const res = await punch('check-in', tok.e3, 'E3-PHONE', { accuracy_m: 30 });
      expect(res.body.error.code).toBe('LOW_ACCURACY');
      await admin$('patch', '/settings', { max_accuracy_m: 50 });
      app.get(SettingsService).invalidate();
      const audit = await admin$('get', '/audit-logs?action=UPDATE_SETTINGS');
      expect(audit.body.data.length).toBeGreaterThanOrEqual(2);
      expect(audit.body.data[0].before).toBeTruthy();
    });
  });

  // ----------------------------------------------------------------------- admin views ---

  describe('admin views, manual edit and audit', () => {
    let dayId = '';
    const today = () => DateTime.now().setZone(TZ).toISODate()!;

    it('GET /attendance lists the day; detail has a signed selfie URL that actually serves the image', async () => {
      const day = await prisma.attendanceDay.findFirstOrThrow({ where: { userId: ids.e1 } });
      dayId = day.id;
      const from = DateTime.fromJSDate(day.attendanceDate, { zone: 'utc' }).toISODate()!;
      const list = await admin$('get', `/attendance?from=${from}&to=${from}&user_id=${ids.e1}`);
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0]).toMatchObject({ status: 'ABSENT', department: { name: 'Operations' } });

      const detail = await admin$('get', `/attendance/${dayId}`);
      expect(detail.status).toBe(200);
      const first = detail.body.data.punches[0];
      expect(first.selfie_url).toMatch(/X-Amz-Expires=300/); // SLF-04: 5 minutes
      const img = await fetch(first.selfie_url);
      expect(img.status).toBe(200);
      await expect(sharp(Buffer.from(await img.arrayBuffer())).metadata()).resolves.toMatchObject({ format: 'jpeg', width: 4 });
      expect(detail.body.data.map.points.length).toBeGreaterThan(0);
      // the bucket is private: the bare object URL is not readable
      const bare = await fetch(first.selfie_url.split('?')[0]);
      expect(bare.status).toBe(403);
    });

    it('/files/signed-url: the owner and Admin may sign; another employee may not; arbitrary keys are refused', async () => {
      const key = (await prisma.punch.findUniqueOrThrow({ where: { id: ids.e1Punch } })).selfieKey!;
      expect((await http().get(api('/files/signed-url')).query({ key }).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A')).status).toBe(200);
      expect((await admin$('get', `/files/signed-url?key=${encodeURIComponent(key)}`)).status).toBe(200);
      expect((await http().get(api('/files/signed-url')).query({ key }).set(bearer(tok.e2)).set('X-Device-Id', 'E2-PHONE')).status).toBe(404);
      expect((await admin$('get', '/files/signed-url?key=../../etc/passwd')).status).toBe(404);
    });

    it('manual edit needs a reason; with one it adds MANUAL punches, flags the day and audits before/after', async () => {
      const now = DateTime.now().setZone(TZ);
      const inAt = now.minus({ minutes: 55 }).toUTC().toISO();
      const outAt = now.plus({ hours: 8 }).toUTC().toISO(); // 8 h 55 m worked, above the 8 h full-day threshold
      expect((await admin$('patch', `/attendance/${dayId}`, { check_in_at: inAt })).status).toBe(400);
      expect((await admin$('patch', `/attendance/${dayId}`, { check_in_at: inAt, reason: '' })).status).toBe(400);
      expect((await admin$('patch', `/attendance/${dayId}`, { check_in_at: outAt, check_out_at: inAt, reason: 'swapped' })).status).toBe(400);

      const res = await admin$('patch', `/attendance/${dayId}`, { check_in_at: inAt, check_out_at: outAt, reason: 'Forgot to punch; confirmed by manager' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'PRESENT', flags: { is_manually_edited: true } });
      expect(res.body.data.worked_minutes).toBeGreaterThan(470);

      const manual = await prisma.punch.findMany({ where: { attendanceDayId: dayId, source: 'MANUAL' } });
      expect(manual).toHaveLength(2);
      const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: 'EDIT_ATTENDANCE', entityId: dayId } });
      expect(entry.reason).toBe('Forgot to punch; confirmed by manager');
      expect((entry.beforeData as any).status).toBe('ABSENT');
      expect((entry.afterData as any).status).toBe('PRESENT');

      // append-only (AUD-02): the database refuses to change the log
      await expect(prisma.auditLog.update({ where: { id: entry.id }, data: { reason: 'tampered' } })).rejects.toThrow();
      await expect(prisma.auditLog.delete({ where: { id: entry.id } })).rejects.toThrow();
    });

    it('review a punch: mark SUSPICIOUS with a remark', async () => {
      const res = await admin$('patch', `/punches/${ids.e1Punch}/review`, { review_status: 'SUSPICIOUS', remark: 'Face does not match profile photo' });
      expect(res.body.data.review_status).toBe('SUSPICIOUS');
      const list = await admin$('get', `/punches?from=${today()}&to=${today()}&review_status=SUSPICIOUS`);
      expect(list.body.data.map((p: any) => p.id)).toContain(ids.e1Punch);
    });

    it('blocked-attempts list: summary by reason, filters by reason and source', async () => {
      const res = await admin$('get', `/blocked-attempts?from=${today()}&to=${today()}`);
      expect(res.status).toBe(200);
      for (const r of ['MOCK_LOCATION', 'STALE_LOCATION', 'LOW_ACCURACY', 'OUTSIDE_GEOFENCE', 'DEVICE_COMPROMISED', 'DEVICE_NOT_APPROVED', 'SELFIE_REQUIRED', 'SELFIE_INVALID', 'ALREADY_CHECKED_IN', 'NOT_CHECKED_IN', 'LOCATION_OFF', 'PERMISSION_DENIED']) {
        expect(res.body.meta.summary[r], r).toBeGreaterThan(0);
      }
      const filtered = await admin$('get', `/blocked-attempts?from=${today()}&to=${today()}&reason=MOCK_LOCATION&source=SERVER`);
      expect(filtered.body.data.every((b: any) => b.reason === 'MOCK_LOCATION')).toBe(true);
    });

    it('an Admin sees only the people under them on every list and detail', async () => {
      const from = today();
      const [users, att, punches, blocked, dash] = await Promise.all([
        admin$('get', '/users', undefined, manager),
        admin$('get', `/attendance?from=${DateTime.fromISO(from).minus({ days: 30 }).toISODate()}&to=${from}`, undefined, manager),
        admin$('get', `/punches?from=${from}&to=${from}`, undefined, manager),
        admin$('get', `/blocked-attempts?from=${from}&to=${from}`, undefined, manager),
        admin$('get', '/dashboard/today', undefined, manager),
      ]);
      const team = new Set([ids.e1, ids.e3]);
      expect(users.body.data.map((u: any) => u.id).sort()).toEqual([ids.e1, ids.e3].sort());
      expect(att.body.data.every((d: any) => team.has(d.user.id))).toBe(true);
      expect(punches.body.data.length).toBeGreaterThan(0);
      expect(punches.body.data.every((p: any) => team.has(p.user.id))).toBe(true);
      expect(blocked.body.data.every((b: any) => team.has(b.user.id))).toBe(true);
      expect(dash.body.counts.total_tracked).toBe(2);

      const e2Day = await prisma.attendanceDay.findFirstOrThrow({ where: { userId: ids.e2 } });
      expect((await admin$('get', `/attendance/${e2Day.id}`, undefined, manager)).status).toBe(404); // not revealed
      expect((await admin$('get', `/users/${ids.e2}`, undefined, manager)).status).toBe(404);
      // and cannot change other people's records, or read the company-wide audit log
      expect((await admin$('patch', `/attendance/${e2Day.id}`, { status: 'PRESENT', reason: 'nope' }, manager)).status).toBe(404);
      expect((await admin$('patch', `/users/${ids.e2}`, { designation: 'nope' }, manager)).status).toBe(404);
      expect((await admin$('get', '/audit-logs', undefined, manager)).status).toBe(403);
    });

    it('today board: counts and state filter', async () => {
      const res = await admin$('get', '/dashboard/today');
      expect(res.status).toBe(200);
      expect(res.body.counts).toMatchObject({ total_tracked: 5 }) // five employees; admins are not tracked;
      expect(res.body.counts.present_today).toBeGreaterThanOrEqual(3);
      const notIn = await admin$('get', '/dashboard/today?state=NOT_YET_IN');
      expect(notIn.body.data.every((r: any) => r.state === 'NOT_YET_IN')).toBe(true);
    });
  });

  // --------------------------------------------------------------------------- the jobs ---

  describe('jobs: auto check-out (ATT-10) and daily close (STS-01)', () => {
    it('open session past shift end + 120 min is closed by the job, flagged, status MISSED_CHECKOUT', async () => {
      expect(await jobs.autoCheckout(new Date())).toBe(0); // nothing is overdue yet
      const closed = await jobs.autoCheckout(new Date(Date.now() + 20 * 3600_000));
      expect(closed).toBeGreaterThanOrEqual(2); // E2 and E4 are still checked in
      const day = await prisma.attendanceDay.findFirstOrThrow({ where: { userId: ids.e2 }, include: { punches: true } });
      expect(day).toMatchObject({ status: 'MISSED_CHECKOUT', isAutoCheckout: true });
      expect(day.punches.find((p) => p.source === 'AUTO')?.punchType).toBe('CHECK_OUT');
      expect(day.workedMinutes).toBeGreaterThan(0);
    });

    it('daily-close creates ABSENT rows for people who never came and finalizes the rest', async () => {
      const fakeNow = new Date(Date.now() + 3 * 86_400_000);
      const r = await jobs.dailyClose(fakeNow);
      expect(r.created).toBeGreaterThan(0);
      const absent = await prisma.attendanceDay.findMany({ where: { userId: ids.e5 } });
      expect(absent.length).toBeGreaterThan(0);
      expect(absent.every((d) => d.status === 'ABSENT' && d.isFinalized)).toBe(true);
      // running it again changes nothing
      const again = await jobs.dailyClose(fakeNow);
      expect(again.finalized).toBe(0);
    });

    it('holidays and week-off are honoured by the engine: a holiday turns an empty day into HOLIDAY', async () => {
      const target = DateTime.now().setZone(TZ).plus({ days: 2 }).toISODate()!;
      const created = await admin$('post', '/holidays', { holiday_date: target, name: 'Founders Day' });
      expect(created.status).toBe(201);
      expect(created.body.data.day).toMatch(/day$/);
      expect((await admin$('post', '/holidays', { holiday_date: target, name: 'Duplicate' })).status).toBe(409);
      await prisma.attendanceDay.deleteMany({ where: { userId: ids.e5, attendanceDate: new Date(`${target}T00:00:00Z`) } });
      await jobs.dailyClose(new Date(Date.now() + 3 * 86_400_000));
      const day = await prisma.attendanceDay.findFirstOrThrow({ where: { userId: ids.e5, attendanceDate: new Date(`${target}T00:00:00Z`) } });
      expect(day.status).toBe('HOLIDAY');
    });
  });

  // ------------------------------------------------------------------------ users admin ---

  describe('users: shifts, sites, deactivate, CSV import', () => {
    it('assigning a new shift closes the previous one (history kept, no overlap)', async () => {
      const night = await admin$('post', '/shifts', { name: 'Night', start_time: '22:00', end_time: '06:00', week_off_days: [0] });
      expect(night.body.data.is_night_shift).toBe(true);
      const from = DateTime.now().setZone(TZ).plus({ days: 10 }).toISODate()!;
      const res = await admin$('post', `/users/${ids.e5}/shifts`, { shift_id: night.body.data.id, effective_from: from });
      expect(res.status).toBe(201);
      const rows = await prisma.userShift.findMany({ where: { userId: ids.e5 }, orderBy: { effectiveFrom: 'asc' } });
      expect(rows).toHaveLength(2);
      expect(rows[0].effectiveTo!.toISOString().slice(0, 10)).toBe(DateTime.fromISO(from).minus({ days: 1 }).toISODate());
      expect(rows[1].effectiveTo).toBeNull();
    });

    it('POST /auth/consent records the current policy version once (NFR-07)', async () => {
      const first = await http().post(api('/auth/consent')).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A');
      expect(first.status).toBe(200);
      const again = await http().post(api('/auth/consent')).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A');
      expect(again.body.data.accepted_at).toBe(first.body.data.accepted_at);
      expect(await prisma.userConsent.count({ where: { userId: ids.e1 } })).toBe(1);
    });

    it('PUT /users/:id/sites replaces assignments with exactly one primary', async () => {
      const res = await admin$('put', `/users/${ids.e5}/sites`, { site_ids: [ids.ho, ids.plant], primary_site_id: ids.plant });
      expect(res.status).toBe(200);
      expect(res.body.data.sites.map((s: any) => [s.code, s.is_primary])).toEqual([['PLANT', true], ['HO', false]]);
      expect((await admin$('put', `/users/${ids.e5}/sites`, { site_ids: [ids.ho], primary_site_id: ids.plant })).status).toBe(400);
    });

    it('deactivating a user revokes their tokens at once (AUTH-07) and blocks login', async () => {
      expect((await http().get(api('/me/today')).set(bearer(tok.e3)).set('X-Device-Id', 'E3-PHONE')).status).toBe(200);
      await admin$('post', `/users/${ids.e3}/deactivate`).then((r) => expect(r.status).toBe(200));
      const after = await http().get(api('/me/today')).set(bearer(tok.e3)).set('X-Device-Id', 'E3-PHONE');
      expect(after.status).toBe(401);
      sms.sent.delete('+919811100013');
      await redis.del('otp:cooldown:+919811100013', 'otp:sends:+919811100013');
      await http().post(api('/auth/otp/send')).send({ phone: '+919811100013' }).expect(200); // generic answer
      expect(sms.sent.get('+919811100013')).toBeUndefined(); // but no SMS goes to a deactivated user
      await admin$('post', `/users/${ids.e3}/activate`).then((r) => expect(r.status).toBe(200));
      expect((await admin$('post', `/users/${ids.mgr}/deactivate`, undefined, manager)).status).toBe(403);
    });

    it('CSV import reports row-level errors and still imports the good rows', async () => {
      const csv = [
        'employee_code,full_name,phone,email,role,department_code,manager_employee_code,designation,date_of_joining,site_codes,shift_name',
        'C001,Chandni Shah,9822200001,,EMPLOYEE,OPS,MGR1,Operator,2026-01-05,HO|PLANT,Rolling',
        'C002,Dup Phone,9822200001,,EMPLOYEE,OPS,,,2026-01-05,HO,Rolling',
        'C003,Bad Site,9822200003,,EMPLOYEE,OPS,,,2026-01-05,NOWHERE,Rolling',
        'C004,Bad Phone,12345,,EMPLOYEE,OPS,,,2026-01-05,HO,Rolling',
        'C005,Bad Dept,9822200005,,EMPLOYEE,ZZZ,,,2026-01-05,HO,Rolling',
        'C006,No Shift,9822200006,,EMPLOYEE,OPS,,,2026-01-05,HO,',
        'E2,Employee E2 Renamed,+919811100012,,EMPLOYEE,,,Senior Operator,,,',
      ].join('\n');
      const preview = await http().post(api('/users/import/validate')).set(bearer(admin)).attach('file', Buffer.from(csv), 'users.csv').expect(200);
      expect(preview.body.data).toMatchObject({ created: 1, updated: 1, validation_only: true, total_rows: 7 });
      expect(preview.body.data.preview).toHaveLength(7);
      expect(await prisma.user.findUnique({ where: { employeeCode: 'C001' } })).toBeNull();

      const res = await http().post(api('/users/import')).set(bearer(admin)).attach('file', Buffer.from(csv), 'users.csv');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ created: 1, updated: 1 });
      expect(res.body.data.errors.map((e: any) => [e.row, e.field])).toEqual([[3, 'phone'], [4, 'site_codes'], [5, 'phone'], [6, 'department_code'], [7, 'shift_name']]);
      expect(res.body.data.errors).toEqual(preview.body.data.errors);
      expect(res.body.data.results.map((r: any) => r.result)).toEqual(['Created', 'Error', 'Error', 'Error', 'Error', 'Error', 'Updated']);
      const c1 = await prisma.user.findUniqueOrThrow({ where: { employeeCode: 'C001' }, include: { siteAssignments: true, shiftAssignments: true } });
      expect(c1.siteAssignments).toHaveLength(2);
      expect(c1.shiftAssignments).toHaveLength(1);
      expect(c1.managerId).toBe(ids.mgr);
      expect(await prisma.user.count({ where: { employeeCode: { in: ['C002', 'C003', 'C004', 'C005', 'C006'] } } })).toBe(0); // failed rows leave nothing behind
      expect((await prisma.user.findUniqueOrThrow({ where: { employeeCode: 'E2' } })).designation).toBe('Senior Operator');

      const tpl = await http().get(api('/users/import/template')).set(bearer(admin));
      expect(tpl.status).toBe(200);
      expect(tpl.headers['content-type']).toMatch(/text\/csv/);
      expect(tpl.text.split('\n')[0]).toBe('employee_code,full_name,phone,email,role,department_code,manager_employee_code,designation,date_of_joining,site_codes,shift_name');
    });

    it('CSV import preview lists every problem in a row and marks rows that update an existing employee', async () => {
      const csv = [
        'employee_code,full_name,phone,email,role,department_code,manager_employee_code,designation,date_of_joining,site_codes,shift_name',
        'C101,,,,EMPLOYEE,ZZZ,NOBODY,,05-01-2026,NOWHERE,Nope',
        'E2,,,,EMPLOYEE,ZZZ,,,,,',
      ].join('\n');
      const res = await http().post(api('/users/import/validate')).set(bearer(admin)).attach('file', Buffer.from(csv), 'users.csv').expect(200);
      const fields = (row: number) => res.body.data.errors.filter((e: any) => e.row === row).map((e: any) => e.field).sort();
      expect(fields(2)).toEqual(['date_of_joining', 'department_code', 'full_name', 'manager_employee_code', 'phone', 'shift_name', 'site_codes']);
      expect(fields(3)).toEqual(['department_code']);
      expect(res.body.data.results.map((r: any) => [r.result, r.existing])).toEqual([['Error', false], ['Error', true]]);
    });
  });

  // -------------------------------------------------------------------------- reports ---

  describe('reports and exports (RPT-01..07)', () => {
    const month = () => DateTime.now().setZone(TZ).toFormat('yyyy-LL');
    const today = () => DateTime.now().setZone(TZ).toISODate()!;

    it('all six reports return the W15 columns', async () => {
      const m = month();
      const spec: [string, string[]][] = [
        [`/reports/daily?date=${today()}`, ['Date', 'Emp code', 'Name', 'Department', 'Shift', 'In time', 'In site', 'Out time', 'Out site', 'Worked hrs', 'Late min', 'Early exit min', 'Status', 'Remarks']],
        [`/reports/muster?month=${m}`, ['Emp code', 'Name', 'Department', '1', '31', 'Present', 'Late', 'Half day', 'Absent', 'Week off', 'Holiday', 'Total hours']],
        [`/reports/late?from=${DateTime.fromISO(today()).minus({ days: 30 }).toISODate()}&to=${today()}`, ['Emp code', 'Name', 'Department', 'Late days count', 'Total late min', 'Average late min', 'Dates']],
        [`/reports/blocked?from=${today()}&to=${today()}`, ['Time', 'Emp code', 'Name', 'Attempt', 'Reason', 'Nearest site', 'Distance m', 'Accuracy m', 'Lat', 'Lng', 'Device', 'Source']],
        [`/reports/punch-audit?from=${today()}&to=${today()}`, ['Time', 'Emp code', 'Name', 'Type', 'Source', 'Site', 'Lat', 'Lng', 'Accuracy m', 'Distance m', 'Device model', 'Device time', 'Mismatch', 'Review status']],
        [`/reports/payroll?month=${m}`, ['Emp code', 'Name', 'Department', 'Month days', 'Working days', 'Present', 'Late', 'Half day', 'Absent', 'Week off', 'Holiday', 'Payable days', 'Total hours', 'Late count']],
      ];
      for (const [path, headers] of spec) {
        const res = await admin$('get', path);
        expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
        const got = res.body.data.columns.map((c: any) => c.header);
        for (const h of headers) expect(got, `${path} missing ${h}`).toContain(h);
        expect(res.body.meta.total).toBe(res.body.data.rows.length === 0 ? 0 : res.body.meta.total);
      }
    });

    it('payroll arithmetic: payable = present + late + half x 0.5 + week off + holiday', async () => {
      const res = await admin$('get', `/reports/payroll?month=${month()}`);
      for (const r of res.body.data.rows) {
        expect(r.payable_days).toBeCloseTo(r.present + r.late + r.half_day * 0.5 + r.week_off + r.holiday, 1);
      }
    });

    it('XLSX and PDF export; XLSX opens and has the data', async () => {
      const xlsx = await http().post(api('/reports/export')).set(bearer(admin)).send({ report_type: 'punch_audit', format: 'XLSX', filters: { from: today(), to: today() } }).buffer().parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(xlsx.status).toBe(200);
      expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsx.body);
      const ws = wb.worksheets[0];
      expect(ws.getRow(1).getCell(1).value).toBe('Time');
      expect(ws.rowCount).toBeGreaterThan(2);

      const pdf = await http().post(api('/reports/export')).set(bearer(admin)).send({ report_type: 'muster', format: 'PDF', filters: { month: month() } }).buffer().parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(pdf.status).toBe(200);
      expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      expect((await admin$('post', '/reports/export', { report_type: 'daily', format: 'DOCX' })).status).toBe(400);
      expect((await admin$('post', '/reports/export', { report_type: 'daily', format: 'PDF', filters: { evil: 1 } })).status).toBe(400);
    });

    it('an Admin\'s report only contains their team', async () => {
      const res = await admin$('get', `/reports/payroll?month=${month()}&limit=100`, undefined, manager);
      const codes = res.body.data.rows.map((r: any) => r.emp_code).sort();
      expect(codes).toEqual(['C001', 'E1', 'E3'].sort());
    });
  });

  describe('Phase 1 backend regressions', () => {
    it('retains effective shift rules and distinguishes inherited week-off from an explicit empty override', async () => {
      const shift = await admin$('post', '/shifts', {
        name: 'Effective Rules', start_time: '09:00', end_time: '18:00',
        grace_min: 10, week_off_days: [0],
      }).expect(201);
      const date = DateTime.now().setZone(TZ).toISODate()!;
      const tomorrow = DateTime.now().setZone(TZ).plus({ days: 1 }).toISODate()!;
      const users = await Promise.all([
        prisma.user.create({ data: { employeeCode: 'SHIFTTEST1', fullName: 'Inherited week-off', phone: '+919811100081' } }),
        prisma.user.create({ data: { employeeCode: 'SHIFTTEST2', fullName: 'Explicit no week-off', phone: '+919811100082' } }),
      ]);
      await prisma.userShift.createMany({ data: [
        { userId: users[0].id, shiftId: shift.body.data.id, effectiveFrom: new Date(`${date}T00:00:00Z`) },
        { userId: users[1].id, shiftId: shift.body.data.id, effectiveFrom: new Date(`${date}T00:00:00Z`), weekOffOverride: [], hasWeekOffOverride: true },
      ] });
      await admin$('patch', `/shifts/${shift.body.data.id}`, { grace_min: 25, week_off_days: [6] }).expect(200);
      const resolver = app.get(ShiftResolver, { strict: false });
      expect(await resolver.forUserOnDate(users[0].id, date)).toMatchObject({ weekOffDays: [0], shift: { graceMin: 10 } });
      expect(await resolver.forUserOnDate(users[0].id, tomorrow)).toMatchObject({ weekOffDays: [6], shift: { graceMin: 25 } });
      expect(await resolver.forUserOnDate(users[1].id, tomorrow)).toMatchObject({ weekOffDays: [] });
    });

    it('exports only the admin’s filtered rows and rejects employee exports', async () => {
      const response = await http().get(api('/users/export?search=E1')).set(bearer(manager)).buffer().parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      }).expect(200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(response.body);
      expect(workbook.worksheets[0].rowCount).toBe(2);
      expect(workbook.worksheets[0].getRow(2).getCell(1).value).toBe('E1');
      await http().get(api('/users/export')).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A').expect(403);
    });

    it('queues a report above 5,000 rows, processes it through BullMQ and downloads it from MinIO', async () => {
      const exporter = app.get(ReportExportService, { strict: false });
      const worker = new Worker(Queues.reports, async (job) => {
        expect(job.name).toBe(Jobs.reportExport);
        await exporter.process(job.data.exportId, true);
      }, { connection: { url: process.env.REDIS_URL! } });
      try {
        await worker.waitUntilReady();
        await prisma.blockedAttempt.createMany({ data: Array.from({ length: 5001 }, () => ({
          userId: ids.e1, attemptType: 'CHECK_IN', reason: 'PERMISSION_DENIED', source: 'CLIENT',
        })) });
        const today = DateTime.now().setZone(TZ).toISODate()!;
        const queued = await admin$('post', '/reports/export', { report_type: 'blocked', format: 'XLSX', filters: { from: today, to: today } }).expect(202);
        const path = `/reports/exports/${queued.body.data.id}`;
        const deadline = Date.now() + 15_000;
        for (;;) {
          const status = (await admin$('get', path).expect(200)).body.data;
          if (status.status === 'DONE') {
            expect(status.row_count).toBeGreaterThan(5000);
            const file = await fetch(status.download_url);
            expect(file.status).toBe(200);
            expect(Buffer.from(await file.arrayBuffer()).subarray(0, 2).toString()).toBe('PK');
            break;
          }
          expect(status.status).not.toBe('FAILED');
          if (Date.now() >= deadline) throw new Error('Report worker did not complete within 15 seconds');
          await delay(100);
        }
      } finally {
        await worker.close();
      }
    });

    it('uses an eligible assigned site when a nearer overlapping site fails its accuracy requirement', async () => {
      const nearest = await admin$('post', '/sites', {
        code: 'CLOSETIGHT', name: 'Closest with strict accuracy', geofence_type: 'CIRCLE',
        center: INSIDE, radius_m: 100, max_accuracy_m: 5,
      }).expect(201);
      const effectiveFrom = DateTime.now().setZone(TZ).minus({ days: 1 }).toISODate()!;
      const user = await admin$('post', '/users', {
        employee_code: 'OVERLAP', full_name: 'Overlapping sites', phone: '+919811100083',
        site_ids: [nearest.body.data.id, ids.ho], shift_id: ids.shift, shift_effective_from: effectiveFrom,
      }).expect(201);
      const login = await mobileLogin('+919811100083', dev('OVERLAP-PHONE'));
      const result = await punch('check-in', login.token, 'OVERLAP-PHONE').expect(201);
      expect(result.body.data.site.id).toBe(ids.ho);
      await punch('check-out', login.token, 'OVERLAP-PHONE').expect(201);
      expect(await prisma.punch.count({ where: { userId: user.body.data.id } })).toBe(2);
    });

    it('runs both reminder jobs once per user and attendance day', async () => {
      const start = DateTime.fromISO('2030-01-07T09:00:00', { zone: TZ });
      const end = start.plus({ hours: 9 });
      const date = new Date('2030-01-07T00:00:00Z');
      const push = app.get(PushService, { strict: false });
      const user = await prisma.user.create({ data: { employeeCode: 'REMINDER', fullName: 'Reminder fixture', phone: '+919811100084' } });
      const shift = await prisma.shift.create({ data: {
        name: 'Reminder shift', startTime: new Date('1970-01-01T09:00:00Z'), endTime: new Date('1970-01-01T18:00:00Z'), weekOffDays: [],
      } });
      await prisma.userShift.create({ data: { userId: user.id, shiftId: shift.id, effectiveFrom: date } });
      await prisma.device.create({ data: { userId: user.id, deviceUid: 'REMINDER-PHONE', platform: 'ANDROID', status: 'APPROVED', pushToken: 'ExpoPushToken[test-reminders]' } });
      expect(await jobs.shiftReminders(start.minus({ minutes: 15 }).toJSDate())).toBe(1);
      expect(await jobs.shiftReminders(start.minus({ minutes: 10 }).toJSDate())).toBe(0);

      await prisma.attendanceDay.create({ data: {
        userId: user.id, shiftId: shift.id, attendanceDate: date, shiftStartAt: start.toJSDate(), shiftEndAt: end.toJSDate(),
        checkInAt: start.toJSDate(), status: 'PRESENT',
      } });
      expect(await jobs.missedCheckoutReminders(end.plus({ minutes: 15 }).toJSDate())).toBe(1);
      expect(await jobs.missedCheckoutReminders(end.plus({ minutes: 20 }).toJSDate())).toBe(0);
      expect(push.sent.slice(-2).map((m) => m.data?.type)).toEqual(['SHIFT_REMINDER', 'MISSED_CHECKOUT_REMINDER']);
    });

    it('keeps the selfie reference after a storage failure and clears it after a successful retry', async () => {
      const storage = app.get(StorageService, { strict: false });
      const maintenance = new MaintenanceService(prisma, storage, app.get(SettingsService, { strict: false }));
      const failOnce = vi.spyOn(storage, 'delete').mockRejectedValueOnce(new Error('MinIO is temporarily unavailable'));
      const afterRetention = new Date(Date.now() + 95 * 86_400_000);
      try {
        await expect(maintenance.selfieCleanup(afterRetention)).rejects.toThrow('Could not finish deleting');
        expect(await prisma.punch.count({ where: { selfieKey: { not: null } } })).toBe(1);
        await expect(maintenance.selfieCleanup(afterRetention)).resolves.toBe(1);
        expect(await prisma.punch.count({ where: { selfieKey: { not: null } } })).toBe(0);
      } finally {
        failOnce.mockRestore();
      }
    });

    it('purges expired records and keeps recent attendance and blocked events', async () => {
      const maintenance = new MaintenanceService(prisma, app.get(StorageService, { strict: false }), app.get(SettingsService, { strict: false }));
      const old = new Date('2010-06-01T00:00:00Z');
      const day = await prisma.attendanceDay.create({ data: { userId: ids.e1, attendanceDate: old, status: 'PRESENT', isFinalized: true } });
      await prisma.punch.create({ data: { userId: ids.e1, source: 'MANUAL', punchType: 'CHECK_IN', serverTime: old, attendanceDayId: day.id } });
      const oldAudit = await prisma.auditLog.create({ data: { action: 'TEST', entityType: 'retention', createdAt: old } });
      const oldBlock = await prisma.blockedAttempt.create({ data: { userId: ids.e1, source: 'CLIENT', attemptType: 'CHECK_IN', reason: 'LOCATION_OFF', serverTime: old } });
      expect(await maintenance.dataRetention()).toMatchObject({ blocked: 1, audit: 1, days: 1, punches: 1 });
      expect(await prisma.auditLog.findUnique({ where: { id: oldAudit.id } })).toBeNull();
      expect(await prisma.blockedAttempt.findUnique({ where: { id: oldBlock.id } })).toBeNull();
      expect(await prisma.punch.findUnique({ where: { id: ids.e1Punch } })).not.toBeNull();
      expect(await prisma.blockedAttempt.count()).toBeGreaterThan(5000);
    });
  });

  it('handles 300 local punches with real database and storage round trips and no server errors', async () => {
    const users = await prisma.user.createManyAndReturn({ data: Array.from({ length: 150 }, (_, i) => ({
      employeeCode: `LOAD${i}`, fullName: `Load fixture ${i}`, phone: `+91980111${String(i).padStart(4, '0')}`,
    })) });
    const devices = await prisma.device.createManyAndReturn({ data: users.map((user, i) => ({
      userId: user.id, deviceUid: `LOAD-PHONE-${i}`, platform: 'ANDROID', status: 'APPROVED', appVersion: '1.0.0',
    })) });
    const from = DateTime.now().setZone(TZ).minus({ days: 1 }).startOf('day').toISODate()!;
    await prisma.userShift.createMany({ data: users.map((user) => ({ userId: user.id, shiftId: ids.shift, effectiveFrom: new Date(`${from}T00:00:00Z`) })) });
    await prisma.userSite.createMany({ data: users.map((user) => ({ userId: user.id, siteId: ids.ho, isPrimary: true })) });
    const byUser = new Map(devices.map((device) => [device.userId, device]));
    const tokens = app.get(TokenService, { strict: false });
    const sessions = [];
    for (const user of users) {
      const device = byUser.get(user.id)!;
      const session = await tokens.issueForLogin(user, device.id, { ip: null, requestId: null, userAgent: null, deviceUid: device.deviceUid, appVersion: '1.0.0' });
      sessions.push({ token: session.access_token, uid: device.deviceUid });
    }

    const timings: number[] = [];
    for (const action of ['check-in', 'check-out'] as const) {
      for (let i = 0; i < sessions.length; i += 15) {
        await Promise.all(sessions.slice(i, i + 15).map(async ({ token, uid }) => {
          const start = performance.now();
          const response = await punch(action, token, uid);
          timings.push(performance.now() - start);
          expect(response.status, JSON.stringify(response.body)).toBe(201);
        }));
      }
    }
    expect(timings).toHaveLength(300);
    const p95 = timings.sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1];
    console.log(`Local 300-punch p95: ${p95.toFixed(0)} ms`);
    expect(p95).toBeLessThan(2000);
  });

  describe('BRD acceptance coverage', () => {
    it('uses the previous night-shift date on Home before its first check-in', async () => {
      const user = await prisma.user.create({ data: { employeeCode: 'NIGHTFLOW', fullName: 'Night shift test', phone: '+919811100086' } });
      const shift = await prisma.shift.create({ data: {
        name: 'Overnight test', startTime: new Date('1970-01-01T22:00:00Z'), endTime: new Date('1970-01-01T06:00:00Z'),
        isNightShift: true, weekOffDays: [],
      } });
      await prisma.userShift.create({ data: { userId: user.id, shiftId: shift.id, effectiveFrom: new Date('2026-12-03T00:00:00Z') } });
      await prisma.userSite.create({ data: { userId: user.id, siteId: ids.ho, isPrimary: true } });
      const device = await prisma.device.create({ data: { userId: user.id, deviceUid: 'NIGHT-PHONE', platform: 'ANDROID', status: 'APPROVED' } });
      vi.setSystemTime(new Date('2026-12-04T02:00:00+05:30'));
      try {
        const tokens = await app.get(TokenService).issueForLogin(user, device.id, { ip: null, requestId: null, userAgent: null, deviceUid: device.deviceUid, appVersion: '1.0.0' });
        const result = await http().get(api('/me/today')).set(bearer(tokens.access_token)).set('X-Device-Id', device.deviceUid).expect(200);
        expect(result.body.data).toMatchObject({ date: '2026-12-03', state: 'NOT_CHECKED_IN', shift: { is_night_shift: true } });
        const window = await app.get(ShiftResolver).checkInWindow(user.id, '2026-12-04', new Date(), TZ, 60);
        expect(window.active?.date).toBe(result.body.data.date);
      } finally { vi.useRealTimers(); }
    });

    it('checks shared punch and OTP limits with the guard enabled', async () => {
      process.env.THROTTLE_DISABLED = 'false';
      try {
        for (let n = 0; n < 10; n++) {
          await http().post(api('/attendance/' + (n % 2 ? 'check-in' : 'check-out')))
            .set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A').send({}).expect(400);
        }
        await http().post(api('/attendance/check-in')).set(bearer(tok.e1a)).set('X-Device-Id', 'E1-PHONE-A').send({}).expect(429);
        for (let n = 0; n < 5; n++) {
          await http().post(api(n % 2 ? '/auth/otp/send' : '/auth/otp/verify')).send({}).expect(400);
        }
        await http().post(api('/auth/login/otp')).send({}).expect(429);
      } finally { process.env.THROTTLE_DISABLED = 'true'; }
    });

    it('imports 100 CSV rows and preserves each row-level outcome', async () => {
      const rows = ['employee_code,full_name,phone,site_codes,shift_name', ...Array.from({ length: 100 }, (_, i) =>
        `BULK${i},Bulk ${i},+91970020${String(i).padStart(4, '0')},${i === 36 ? 'BADCODE' : 'HO'},Rolling`)];
      const result = await http().post(api('/users/import')).set(bearer(admin)).attach('file', Buffer.from(rows.join('\n')), 'users.csv').expect(200);
      expect(result.body.data).toMatchObject({ created: 99, updated: 0, errors: [{ row: 38, field: 'site_codes' }] });
      expect(result.body.data.results).toHaveLength(100);
    });

    it('recalculates a two-week calendar and exposes the resulting attendance dates and counts', async () => {
      const user = await prisma.user.create({ data: { employeeCode: 'CALENDAR', fullName: 'Calendar test', phone: '+919811100085' } });
      const shift = await prisma.shift.create({ data: {
        name: 'Calendar shift', startTime: new Date('1970-01-01T09:00:00Z'), endTime: new Date('1970-01-01T18:00:00Z'), weekOffDays: [0],
      } });
      const device = await prisma.device.create({ data: { userId: user.id, deviceUid: 'CALENDAR-PHONE', platform: 'ANDROID', status: 'APPROVED' } });
      await prisma.userShift.create({ data: { userId: user.id, shiftId: shift.id, effectiveFrom: new Date('2025-12-01T00:00:00Z') } });
      await prisma.holiday.create({ data: { name: 'Test holiday', holidayDate: new Date('2025-12-06T00:00:00Z') } });
      const days = app.get(AttendanceDayService);
      const expected = ['PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'MISSED_CHECKOUT', 'HOLIDAY', 'WEEK_OFF', 'PRESENT', 'PRESENT', 'ABSENT', 'LATE', 'ABSENT', 'PRESENT', 'WEEK_OFF'];
      await prisma.$transaction(async tx => {
        for (const [i, status] of expected.entries()) {
          const date = '2025-12-' + String(i + 1).padStart(2, '0');
          const day = await days.ensureDay(tx, user.id, date);
          if (['PRESENT', 'LATE', 'HALF_DAY', 'MISSED_CHECKOUT'].includes(status)) {
            const checkInAt = new Date(date + (status === 'LATE' ? 'T09:20:00+05:30' : 'T09:00:00+05:30'));
            const checkOutAt = status === 'MISSED_CHECKOUT' ? null : new Date(date + (status === 'HALF_DAY' ? 'T13:30:00+05:30' : 'T18:00:00+05:30'));
            await tx.attendanceDay.update({ where: { id: day.id }, data: { checkInAt, checkOutAt } });
          }
          await days.recompute(tx, day.id, { closed: true });
        }
      });
      const tokens = await app.get(TokenService).issueForLogin(user, device.id, { ip: null, requestId: null, userAgent: null, deviceUid: device.deviceUid, appVersion: '1.0.0' });
      const result = await http().get(api('/me/attendance?month=2025-12')).set(bearer(tokens.access_token)).set('X-Device-Id', device.deviceUid).expect(200);
      expect(result.body.data.days.map((day: { status: string }) => day.status)).toEqual(expected);
      expect(result.body.data.summary).toMatchObject({ present: 4, late: 2, half_day: 1, absent: 3, missed_checkout: 1, holiday: 1, week_off: 2 });
    });

    it('exports all six reports as XLSX and PDF using the same columns as the preview', async () => {
      const date = DateTime.now().setZone(TZ).toISODate()!;
      const month = date.slice(0, 7);
      const plans = { daily: { date }, muster: { month }, late: { from: date, to: date }, blocked: { from: '2025-12-01', to: '2025-12-02' }, punch_audit: { from: date, to: date }, payroll: { month } };
      for (const [type, filters] of Object.entries(plans)) {
        const preview = await admin$('get', '/reports/' + type.replaceAll('_', '-') + '?' + new URLSearchParams(filters as Record<string, string>).toString()).expect(200);
        for (const format of ['XLSX', 'PDF']) {
          const file = await http().post(api('/reports/export')).set(bearer(admin)).send({ report_type: type, format, filters }).buffer().parse((response, callback) => {
            const parts: Buffer[] = [];
            response.on('data', part => parts.push(part));
            response.on('end', () => callback(null, Buffer.concat(parts)));
          }).expect(200);
          if (format === 'XLSX') {
            const workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(file.body);
            const headers = workbook.worksheets[0].getRow(1).values as unknown[];
            expect(headers.slice(1)).toEqual(preview.body.data.columns.map((column: { header: string }) => column.header));
          } else expect((file.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
        }
      }
    });
  });

  // -------------------------------------------------------------------------- housekeeping ---

  describe('system', () => {
    it('exposes mobile release and privacy configuration and refuses outdated punch clients', async () => {
      await admin$('patch', '/settings', { min_app_version: '1.1.0', privacy_policy_url: 'https://example.com/privacy' }).expect(200);
      try {
        const config = await http().get(api('/auth/mobile-config')).expect(200);
        expect(config.body.data).toMatchObject({ min_app_version: '1.1.0', privacy_policy_url: 'https://example.com/privacy' });
        const old = await punch('check-in', tok.e1a, 'E1-PHONE-A').set('X-App-Version', '1.0.9').expect(426);
        expect(old.body.error).toMatchObject({ code: 'APP_UPDATE_REQUIRED', details: { min_app_version: '1.1.0' } });
      } finally {
        await admin$('patch', '/settings', { min_app_version: '1.0.0', privacy_policy_url: '' }).expect(200);
      }
    });

    it('health reports db, redis and minio', async () => {
      const res = await http().get(api('/health')).expect(200);
      expect(res.body.data).toMatchObject({ status: 'ok', db: 'up', redis: 'up', minio: 'up' });
    });
  });
});
