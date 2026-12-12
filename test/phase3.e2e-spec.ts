import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { hmacHex } from '../src/common/utils/crypto';
import { encryptionKey, open } from '../src/common/utils/secret-box';
import { addDays, businessDateString, dateOnly, toDbTime, wallClock } from '../src/common/utils/time';
import type { UserRole } from '../src/generated/prisma/client';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { TokenService } from '../src/modules/auth/token.service';
import { WebhookDeliveryService } from '../src/modules/integrations/webhook-delivery.service';
import { HrmsSyncService } from '../src/modules/integrations/hrms-sync.service';
import { StorageService } from '../src/infra/storage/storage.service';
import { PushService } from '../src/infra/push/push.service';
import { AlertDeliveryService } from '../src/modules/alerts/alert-delivery.service';
import { AlertService } from '../src/modules/alerts/alert.service';
import { AttendanceJobsService } from '../src/modules/attendance/core/attendance-jobs.service';
import { resetDb } from './reset-db';

/** Records what it receives; answers with `status`. */
function listen(handler: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void, port = 0): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks), res));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
const close = (s?: Server) => new Promise<void>((resolve) => (s ? s.close(() => resolve()) : resolve()));

describe('Phase 3 automation and integrations', () => {
  let app: NestExpressApplication;
  let db: PrismaService;
  let delivery: WebhookDeliveryService;
  const today = businessDateString(new Date(), 'Asia/Kolkata');
  const staff: Record<string, { id: string; token: string }> = {};
  const http = () => request(app.getHttpAdapter().getInstance());
  const req = (as: string, method: 'get' | 'post' | 'patch', url: string) =>
    http()[method]('/api/v1' + url).set('Authorization', 'Bearer ' + staff[as].token);
  async function create(name: string, role: UserRole, managerId?: string, departmentId?: string) {
    const index = Object.keys(staff).length + 1;
    const user = await db.user.create({ data: {
      employeeCode: name.toUpperCase(), fullName: name, role, phone: `+91960000000${index}`,
      email: role === 'EMPLOYEE' ? null : `${name}@example.com`, managerId, departmentId,
    } });
    const { access_token } = await app.get(TokenService).issueForLogin(user, null, { ip: null, requestId: null, userAgent: null, deviceUid: null, appVersion: null });
    staff[name] = { id: user.id, token: access_token };
    return user.id;
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app);
    await app.init();
    db = app.get(PrismaService);
    delivery = new WebhookDeliveryService(db, app.get(ConfigService));
    await resetDb(db);
    const ops = await db.department.create({ data: { name: 'Operations', code: 'OPS' } });
    const sales = await db.department.create({ data: { name: 'Sales', code: 'SAL' } });
    await create('owner', 'SUPER_ADMIN');
    await create('hr', 'ADMIN');
    const manager = await create('manager', 'ADMIN'); // an admin with a team; the Manager role is retired
    await create('stranger', 'ADMIN'); // another admin's team: sees none of ours
    await create('worker', 'EMPLOYEE', manager, ops.id);
    await create('seller', 'EMPLOYEE', undefined, sales.id);
  });
  afterAll(async () => { await app?.close(); });

  describe('API keys and the payroll API (INT-01)', () => {
    let key: string;
    let keyId: string;

    it('only a Super Admin manages keys; the key is shown once and stored as a hash', async () => {
      await req('hr', 'post', '/api-clients').send({ name: 'Payroll' }).expect(403);
      await req('manager', 'get', '/api-clients').expect(403);
      await req('owner', 'post', '/api-clients').send({ name: 'Payroll', scopes: ['everything'] }).expect(400);
      const created = (await req('owner', 'post', '/api-clients').send({ name: 'Payroll system' }).expect(201)).body.data;
      expect(created.key).toMatch(/^wtk_[\w-]{43}$/);
      expect(created).toMatchObject({ name: 'Payroll system', scopes: ['payroll:read'], status: 'ACTIVE', key_prefix: created.key.slice(0, 12) });
      key = created.key;
      keyId = created.id;
      const list = (await req('owner', 'get', '/api-clients').expect(200)).body.data;
      expect(list).toHaveLength(1);
      expect(list[0].key).toBeUndefined();
      const row = await db.apiClient.findUniqueOrThrow({ where: { id: keyId } });
      expect(row.keyHash).not.toContain(key);
      expect(await db.auditLog.count({ where: { entityType: 'api_client', entityId: keyId } })).toBe(1);
    });

    it('payroll needs a valid key and returns JSON or CSV for the whole organisation', async () => {
      const month = addDays(today, -60).slice(0, 7);
      await db.attendanceDay.create({ data: { userId: staff.worker.id, attendanceDate: dateOnly(`${month}-01`), status: 'PRESENT', workedMinutes: 480 } });
      await http().get(`/api/v1/integrations/payroll?month=${month}`).expect(401);
      await http().get(`/api/v1/integrations/payroll?month=${month}`).set('X-Api-Key', 'wtk_wrong').expect(401);
      // a user token is not an API key
      await http().get(`/api/v1/integrations/payroll?month=${month}`).set('Authorization', 'Bearer ' + staff.owner.token).expect(401);
      await http().get('/api/v1/integrations/payroll?month=2026-13').set('X-Api-Key', key).expect(400);
      const json = (await http().get(`/api/v1/integrations/payroll?month=${month}`).set('X-Api-Key', key).expect(200)).body.data;
      expect(json.month).toBe(month);
      expect(json.columns.map((c: { key: string }) => c.key)).toEqual(expect.arrayContaining(['emp_code', 'payable_days', 'paid_leave', 'approved_ot_hours']));
      expect(json.rows.find((r: { emp_code: string }) => r.emp_code === 'WORKER')).toMatchObject({ present: 1, total_hours: 8 });
      expect(json.rows.map((r: { emp_code: string }) => r.emp_code)).toEqual(expect.arrayContaining(['WORKER', 'SELLER']));
      const csv = await http().get(`/api/v1/integrations/payroll?month=${month}&format=csv`).set('X-Api-Key', key).expect(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text.split('\r\n')[0]).toMatch(/^emp_code,name,department,/);
      expect(csv.text).toContain('WORKER,worker,Operations,');
      expect((await db.apiClient.findUniqueOrThrow({ where: { id: keyId } })).lastUsedAt).not.toBeNull();
    });

    it('a revoked key stops working at once', async () => {
      expect((await req('owner', 'patch', `/api-clients/${keyId}`).send({ is_active: false }).expect(200)).body.data.status).toBe('REVOKED');
      await http().get(`/api/v1/integrations/payroll?month=${addDays(today, -60).slice(0, 7)}`).set('X-Api-Key', key).expect(401);
    });
  });

  describe('webhooks (INT-02)', () => {
    let receiver: Server;
    let url: string;
    let answer = 500;
    const received: { headers: IncomingMessage['headers']; body: string }[] = [];
    let webhook: { id: string; secret: string };
    /** Makes the last attempt look 2 hours old (replica mode skips the trigger that stamps updated_at). */
    const age = (id: string) => db.$transaction([
      db.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
      db.$executeRaw`UPDATE webhook_deliveries SET updated_at = now() - interval '2 hours' WHERE id = ${id}::uuid`,
    ]);

    beforeAll(async () => {
      receiver = await listen((r, body, res) => { received.push({ headers: r.headers, body: body.toString() }); res.statusCode = answer; res.end(); });
      url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks`;
    });
    afterAll(() => close(receiver));

    it('only a Super Admin manages webhooks; the secret is shown once and stored encrypted', async () => {
      await req('hr', 'post', '/webhooks').send({ url, events: ['alert.created'] }).expect(403);
      await req('owner', 'post', '/webhooks').send({ url, events: ['user.deleted'] }).expect(400);
      await req('owner', 'post', '/webhooks').send({ url: 'ftp://example.com/x', events: ['alert.created'] }).expect(400);
      webhook = (await req('owner', 'post', '/webhooks').send({ url, events: ['alert.created', 'leave.approved'] }).expect(201)).body.data;
      expect(webhook.secret).toMatch(/^whsec_/);
      const row = await db.webhook.findUniqueOrThrow({ where: { id: webhook.id } });
      expect(Buffer.from(row.secretEncrypted).toString('utf8')).not.toContain(webhook.secret);
      const key = encryptionKey(app.get(ConfigService).get('DATA_ENCRYPTION_KEY'));
      expect(open(key, row.secretEncrypted).toString('utf8')).toBe(webhook.secret);
      expect((await req('owner', 'get', '/webhooks').expect(200)).body.data[0].secret).toBeUndefined();
    });

    it('queues subscribed events in the same transaction, signs them and retries until delivered', async () => {
      const dayId = (await db.attendanceDay.create({ data: { userId: staff.worker.id, attendanceDate: dateOnly(addDays(today, -40)), status: 'PRESENT' } })).id;
      await db.punch.create({ data: { userId: staff.worker.id, attendanceDayId: dayId, punchType: 'CHECK_IN', source: 'MANUAL' } });
      expect(await db.webhookDelivery.count()).toBe(0); // punch.created is not subscribed
      const alert = await db.alert.create({ data: { userId: staff.worker.id, alertType: 'LEFT_SITE', severity: 'HIGH', message: 'Left the site' } });
      const queued = await db.webhookDelivery.findFirstOrThrow({ where: { webhookId: webhook.id } });
      expect(queued).toMatchObject({ event: 'alert.created', attempts: 0 });
      expect(queued.payload).toMatchObject({ alert_id: alert.id, alert_type: 'LEFT_SITE', employee_code: 'WORKER' });

      expect(await delivery.deliver()).toBe(1);
      let row = await db.webhookDelivery.findUniqueOrThrow({ where: { id: queued.id } });
      expect(row).toMatchObject({ attempts: 1, statusCode: 500, lastError: 'HTTP 500', deliveredAt: null });
      expect(await delivery.deliver()).toBe(0); // the retry waits a minute
      await age(queued.id);
      answer = 200;
      expect(await delivery.deliver()).toBe(1);
      row = await db.webhookDelivery.findUniqueOrThrow({ where: { id: queued.id } });
      expect(row).toMatchObject({ attempts: 2, statusCode: 200, lastError: null });
      expect(row.deliveredAt).not.toBeNull();

      const last = received.at(-1)!;
      expect(last.headers['x-webhook-event']).toBe('alert.created');
      expect(last.headers['x-webhook-id']).toBe(queued.id);
      const signed = `${last.headers['x-webhook-timestamp']}.${last.body}`;
      expect(last.headers['x-webhook-signature']).toBe('sha256=' + hmacHex(webhook.secret, signed));
      expect(JSON.parse(last.body)).toMatchObject({ id: queued.id, event: 'alert.created', data: { alert_id: alert.id } });

      const log = (await req('owner', 'get', `/webhooks/${webhook.id}/deliveries`).expect(200)).body;
      expect(log.data[0]).toMatchObject({ id: queued.id, status: 'DELIVERED', attempts: 2, status_code: 200 });
      expect((await req('owner', 'get', '/webhooks').expect(200)).body.data[0]).toMatchObject({ failures: 0, pending: 0, last_delivery_status: 'DELIVERED' });
    });

    it('gives up after the first try and 3 retries', async () => {
      answer = 503;
      await db.alert.create({ data: { userId: staff.worker.id, alertType: 'NEW_DEVICE', severity: 'LOW', message: 'New phone' } });
      const id = (await db.webhookDelivery.findFirstOrThrow({ where: { deliveredAt: null } })).id;
      for (let attempt = 1; attempt <= 4; attempt++) {
        await age(id);
        expect(await delivery.deliver()).toBe(1);
      }
      await age(id);
      expect(await delivery.deliver()).toBe(0);
      expect(await db.webhookDelivery.findUniqueOrThrow({ where: { id } })).toMatchObject({ attempts: 4, deliveredAt: null, statusCode: 503 });
      expect((await req('owner', 'get', `/webhooks/${webhook.id}/deliveries?status=FAILED`).expect(200)).body.data.map((d: { id: string }) => d.id)).toEqual([id]);
      expect((await req('owner', 'get', '/webhooks').expect(200)).body.data[0]).toMatchObject({ failures: 1, pending: 0 });
    });

    it('sends leave.approved once, when a request becomes approved', async () => {
      answer = 200;
      const type = (await req('owner', 'post', '/leave-types').send({ code: 'CL', name: 'Casual leave', yearly_quota: 12 }).expect(201)).body.data;
      const from = addDays(today, 10);
      const leave = await db.leaveRequest.create({ data: { userId: staff.worker.id, leaveTypeId: type.id, fromDate: dateOnly(from), toDate: dateOnly(from), days: 1, reason: 'Family' } });
      expect(await db.webhookDelivery.count({ where: { event: 'leave.approved' } })).toBe(0);
      await db.leaveRequest.update({ where: { id: leave.id }, data: { status: 'APPROVED', approverId: staff.manager.id, decidedAt: new Date() } });
      await db.leaveRequest.update({ where: { id: leave.id }, data: { approverRemark: 'Edited remark' } });
      const rows = await db.webhookDelivery.findMany({ where: { event: 'leave.approved' } });
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toMatchObject({ leave_request_id: leave.id, leave_type_code: 'CL', employee_code: 'WORKER', is_paid: true, from_date: from });
    });

    it('a turned-off webhook gets nothing; rotating issues a new secret', async () => {
      await req('owner', 'patch', `/webhooks/${webhook.id}`).send({ is_active: false }).expect(200);
      const before = await db.webhookDelivery.count();
      await db.alert.create({ data: { userId: staff.worker.id, alertType: 'NEW_DEVICE', severity: 'LOW', message: 'Another phone' } });
      expect(await db.webhookDelivery.count()).toBe(before);
      const rotated = (await req('owner', 'patch', `/webhooks/${webhook.id}`).send({ rotate_secret: true, is_active: true }).expect(200)).body.data;
      expect(rotated.secret).toMatch(/^whsec_/);
      expect(rotated.secret).not.toBe(webhook.secret);
      await req('owner', 'get', `/webhooks/${randomUUID()}/deliveries`).expect(404);
    });
  });

  describe('analytics overview (ANL-01)', () => {
    it('computes attendance %, late %, blocked trend and departments, scoped to an admin\'s team', async () => {
      const days = [addDays(today, -3), addDays(today, -2), addDays(today, -1)];
      await db.attendanceDay.createMany({ data: [
        { userId: staff.worker.id, attendanceDate: dateOnly(days[0]), status: 'PRESENT' },
        { userId: staff.worker.id, attendanceDate: dateOnly(days[1]), status: 'LATE', isLate: true },
        { userId: staff.worker.id, attendanceDate: dateOnly(days[2]), status: 'ABSENT' },
        { userId: staff.worker.id, attendanceDate: dateOnly(addDays(today, -4)), status: 'WEEK_OFF' },
        { userId: staff.seller.id, attendanceDate: dateOnly(days[0]), status: 'HALF_DAY' },
      ] });
      await db.blockedAttempt.createMany({ data: [
        { userId: staff.worker.id, attemptType: 'CHECK_IN', reason: 'OUTSIDE_GEOFENCE', source: 'SERVER' },
        { userId: staff.seller.id, attemptType: 'CHECK_IN', reason: 'MOCK_LOCATION', source: 'SERVER' },
      ] });

      await req('worker', 'get', '/analytics/overview').expect(403);
      await req('owner', 'get', '/analytics/overview?from=2026-01-01&to=2025-01-01').expect(400);
      await req('owner', 'get', '/analytics/overview?from=2024-01-01&to=2026-01-01').expect(400);

      const year = (await req('owner', 'get', '/analytics/overview').expect(200)).body.data;
      expect(year.monthly).toHaveLength(12);
      expect(year.to).toBe(today);
      const range = `?from=${addDays(today, -4)}&to=${today}`;
      const all = (await req('owner', 'get', '/analytics/overview' + range).expect(200)).body.data;
      // worker: 2 attended of 3 working; seller: 0.5 of 1
      expect(all.summary).toMatchObject({ employees: 2, working_days: 4, attended_days: 2.5, attendance_pct: 62.5, late_count: 1, blocked_attempts: 2 });
      expect(all.departments).toEqual([
        expect.objectContaining({ department: 'Operations', attendance_pct: 66.7, late_pct: 50, employees: 1 }),
        expect.objectContaining({ department: 'Sales', attendance_pct: 50, employees: 1 }),
      ]);
      expect(all.blocked_by_reason).toEqual(expect.arrayContaining([{ reason: 'MOCK_LOCATION', count: 1 }, { reason: 'OUTSIDE_GEOFENCE', count: 1 }]));
      expect(all.monthly.at(-1).blocked_attempts).toBe(2);

      const team = (await req('manager', 'get', '/analytics/overview' + range).expect(200)).body.data;
      expect(team.summary).toMatchObject({ employees: 1, attendance_pct: 66.7, late_pct: 50, blocked_attempts: 1 });
      expect(team.departments.map((d: { department: string }) => d.department)).toEqual(['Operations']);
      const none = (await req('stranger', 'get', '/analytics/overview' + range).expect(200)).body.data;
      expect(none.summary).toMatchObject({ employees: 0, attendance_pct: null, blocked_attempts: 0 });
    });
  });

  describe('face enrolment (FACE-01, FACE-05)', () => {
    let face: Server | undefined;
    let mode: 'ok' | 'mismatch' | 'spoof' | 'two-faces' = 'ok';
    let auth: string | undefined;
    let jpeg: Buffer;
    const vector = (seed: number) => Array.from({ length: 512 }, (_, i) => Math.sin(i * seed + 1));
    /** Returns the supertest request (not awaited) so callers can chain .expect(). */
    const enrol = (as: string, count = 3, userId = staff.worker.id) => {
      const r = req(as, 'post', `/users/${userId}/face/enrol`);
      for (let i = 0; i < count; i++) r.attach('photos', jpeg, { filename: `p${i}.jpg`, contentType: 'image/jpeg' });
      return r;
    };

    beforeAll(async () => {
      jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 150, b: 120 } } }).jpeg().toBuffer();
    });
    afterAll(() => close(face));

    it('reports a missing face service clearly', async () => {
      expect((await enrol('owner').expect(503)).body.error.code).toBe('SERVICE_UNAVAILABLE');
    });

    it('enrols from 3 photos, keeps only the encrypted embedding, and validates the photos', async () => {
      face = await listen((r, body, res) => {
        auth = r.headers.authorization;
        const images = (body.toString('latin1').match(/name="images"/g) ?? []).length;
        const faces = Array.from({ length: images }, (_, i) => ({
          embedding: mode === 'mismatch' && i === 2 ? vector(7) : vector(1).map((x, j) => x + (j === i ? 0.01 : 0)),
          liveness: mode === 'spoof' && i === 1 ? 0.1 : 0.97,
          face_count: mode === 'two-faces' && i === 0 ? 2 : 1,
        }));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model_version: 'arcface-test', faces }));
      }, 47123);

      expect((await req('owner', 'get', `/users/${staff.worker.id}/face`).expect(200)).body.data.status).toBe('NOT_ENROLLED');
      await enrol('stranger').expect(404); // another admin's team
      await enrol('owner', 2).expect(400);
      await enrol('owner', 3, randomUUID()).expect(404);
      mode = 'mismatch';
      expect((await enrol('owner').expect(400)).body.error.message).toContain('same person');
      mode = 'spoof';
      expect((await enrol('owner').expect(422)).body.error.code).toBe('LIVENESS_FAILED');
      mode = 'two-faces';
      expect((await enrol('owner').expect(400)).body.error.message).toContain('more than one face');
      expect(await db.faceProfile.count()).toBe(0);

      mode = 'ok';
      const done = (await enrol('owner').expect(200)).body.data;
      expect(done).toMatchObject({ status: 'ACTIVE', model_version: 'arcface-test', enrolled_by: staff.owner.id });
      expect(auth).toBe('Bearer face-test-token');
      const row = await db.faceProfile.findUniqueOrThrow({ where: { userId: staff.worker.id } });
      expect(row.referencePhotoKeys).toEqual([]);
      expect(row.embedding.length).toBe(12 + 16 + 512 * 4);
      const plain = open(encryptionKey(app.get(ConfigService).get('DATA_ENCRYPTION_KEY')), row.embedding);
      const stored = new Float32Array(plain.buffer, plain.byteOffset, 512);
      expect(Math.hypot(...stored)).toBeCloseTo(1, 4);
      expect((await req('owner', 'get', `/users/${staff.worker.id}/face`).expect(200)).body.data.status).toBe('ACTIVE');
      expect(await db.auditLog.count({ where: { entityType: 'face_profile', action: 'FACE_ENROL' } })).toBe(1);
    });

    it('reset wipes the embedding and is audited with the reason', async () => {
      await req('stranger', 'post', `/users/${staff.worker.id}/face/reset`).send({}).expect(404);
      await req('owner', 'post', `/users/${staff.seller.id}/face/reset`).send({}).expect(404);
      const done = (await req('owner', 'post', `/users/${staff.worker.id}/face/reset`).send({ reason: 'New glasses' }).expect(200)).body.data;
      expect(done.status).toBe('RESET');
      expect((await db.faceProfile.findUniqueOrThrow({ where: { userId: staff.worker.id } })).embedding.length).toBe(0);
      await req('owner', 'post', `/users/${staff.worker.id}/face/reset`).send({}).expect(404);
      expect(await db.auditLog.findFirst({ where: { action: 'FACE_RESET' } })).toMatchObject({ reason: 'New glasses' });
      expect((await enrol('owner').expect(200)).body.data.status).toBe('ACTIVE');
      expect(await db.auditLog.count({ where: { action: 'FACE_RE_ENROL' } })).toBe(1);
    });
  });
  describe('face check at check-in and check-out (FACE-02..04)', () => {
    let face: Server | undefined;
    let calls = 0;
    let mode: 'ok' | 'low' | 'mismatch' | 'spoof' | 'spoof-other' | 'none' = 'ok';
    let pair: 'same' | 'different' | null = null;
    let lastImages = 0;
    let jpeg: Buffer;
    const phones: Record<string, { token: string; uid: string }> = {};
    const unit = (v: number[]) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
    const reference = unit(Array.from({ length: 512 }, (_, i) => Math.sin(i + 1)));
    const other = (() => {
      const v = Array.from({ length: 512 }, (_, i) => Math.sin(i * 7 + 1));
      const d = v.reduce((a, x, i) => a + x * reference[i], 0);
      return unit(v.map((x, i) => x - d * reference[i]));
    })();
    const blend = (cos: number) => reference.map((x, i) => cos * x + Math.sqrt(1 - cos * cos) * other[i]);
    const punch = (as: string, path: 'check-in' | 'check-out') => {
      const now = new Date().toISOString();
      const r = http().post(`/api/v1/attendance/${path}`).set('Authorization', 'Bearer ' + phones[as].token).set('X-Device-Id', phones[as].uid);
      const fields = { idempotency_key: randomUUID(), latitude: 23, longitude: 72, accuracy_m: 10, location_time: now, device_time: now, is_mocked: false, is_rooted: false };
      for (const [k, v] of Object.entries(fields)) r.field(k, String(v));
      return r.attach('selfie', jpeg, { filename: 'selfie.jpg', contentType: 'image/jpeg' });
    };
    const startFace = async () => {
      face = await listen((r, body, res) => {
        calls++;
        const images = (body.toString('latin1').match(/name="images"/g) ?? []).length;
        lastImages = images;
        // pair: two images = [check-in selfie, punch selfie]; the second one is the same person or someone else
        if (pair && images === 2) {
          const second = pair === 'same' ? blend(0.9) : other;
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ model_version: 'arcface-test', faces: [
            { embedding: reference, liveness: 0.97, face_count: 1 }, { embedding: second, liveness: 0.97, face_count: 1 }] }));
        }
        const one = () => mode === 'ok' ? { embedding: reference, liveness: 0.98, face_count: 1 }
          : mode === 'low' ? { embedding: blend(0.65), liveness: 0.98, face_count: 1 }
          : mode === 'mismatch' ? { embedding: other, liveness: 0.98, face_count: 1 }
          : mode === 'spoof' ? { embedding: reference, liveness: 0.05, face_count: 1 }
          : mode === 'spoof-other' ? { embedding: other, liveness: 0.05, face_count: 1 }
          : { liveness: 0.9, face_count: 0 };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model_version: 'arcface-test', faces: Array.from({ length: images }, one) }));
      }, 47123);
    };

    beforeAll(async () => {
      jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 190, g: 140, b: 110 } } }).jpeg().toBuffer();
      await startFace();
      const tz = 'Asia/Kolkata';
      const [start, end] = [wallClock(new Date(Date.now() - 30 * 60_000), tz), wallClock(new Date(Date.now() + 8 * 3_600_000), tz)];
      const shift = await db.shift.create({ data: { name: 'Face shift', startTime: toDbTime(start), endTime: toDbTime(end), isNightShift: end < start, weekOffDays: [] } });
      const site = (await req('owner', 'post', '/sites').send({ code: 'FACE', name: 'Face site', geofence_type: 'CIRCLE', center: { lat: 23, lng: 72 }, radius_m: 100 }).expect(201)).body.data;
      const walker = await create('walker', 'EMPLOYEE', staff.manager.id);
      for (const [name, id] of [['worker', staff.worker.id], ['seller', staff.seller.id], ['walker', walker]] as const) {
        await db.userShift.create({ data: { userId: id, shiftId: shift.id, effectiveFrom: dateOnly(addDays(today, -30)) } });
        await db.userSite.create({ data: { userId: id, siteId: site.id, isPrimary: true } });
        const device = await db.device.create({ data: { userId: id, deviceUid: randomUUID(), platform: 'ANDROID', status: 'APPROVED', appVersion: '1.0.0' } });
        const user = await db.user.findUniqueOrThrow({ where: { id } });
        const { access_token } = await app.get(TokenService).issueForLogin(user, device.id, { ip: null, requestId: null, userAgent: null, deviceUid: device.deviceUid, appVersion: null });
        phones[name] = { token: access_token, uid: device.deviceUid };
      }
    });
    afterAll(() => close(face));

    it('blocks a different face, a missing face and a photo of a photo, and records why', async () => {
      mode = 'mismatch';
      expect((await punch('worker', 'check-in').expect(422)).body.error).toMatchObject({ code: 'FACE_MISMATCH', details: { face_score: 0 } });
      mode = 'none';
      expect((await punch('worker', 'check-in').expect(422)).body.error.message).toContain('No face');
      mode = 'spoof';
      expect((await punch('worker', 'check-in').expect(422)).body.error.code).toBe('LIVENESS_FAILED');
      const reasons = (await db.blockedAttempt.findMany({ where: { userId: staff.worker.id, reason: { in: ['FACE_MISMATCH', 'LIVENESS_FAILED'] } } })).map((b) => b.reason);
      expect(reasons.sort()).toEqual(['FACE_MISMATCH', 'FACE_MISMATCH', 'LIVENESS_FAILED']);
      expect(await db.punch.count({ where: { userId: staff.worker.id, faceResult: { not: null } } })).toBe(0);
    });

    it('accepts a weak match but flags it for review; a strong match is MATCH', async () => {
      mode = 'low';
      const checkIn = (await punch('worker', 'check-in').expect(201)).body.data;
      const low = await db.punch.findUniqueOrThrow({ where: { id: checkIn.punch_id } });
      expect(low).toMatchObject({ faceResult: 'LOW_CONFIDENCE', reviewStatus: 'SUSPICIOUS' });
      expect(Number(low.faceScore)).toBeCloseTo(0.65, 2);
      expect(Number(low.livenessScore)).toBe(0.98);
      mode = 'ok';
      const checkOut = (await punch('worker', 'check-out').expect(201)).body.data;
      const match = await db.punch.findUniqueOrThrow({ where: { id: checkOut.punch_id } });
      expect(match).toMatchObject({ faceResult: 'MATCH', reviewStatus: 'NONE', faceReference: 'PROFILE' });
      expect(low.faceReference).toBe('PROFILE');
      expect(Number(match.faceScore)).toBeGreaterThan(0.99);

      const list = (await req('owner', 'get', `/punches?from=${today}&to=${today}&face_result=LOW_CONFIDENCE`).expect(200)).body.data;
      expect(list.map((p: { id: string }) => p.id)).toEqual([checkIn.punch_id]);
      expect(list[0]).toMatchObject({ face_result: 'LOW_CONFIDENCE', review_status: 'SUSPICIOUS' });
      // weakest match first (punches without a score sort last)
      const sorted = (await req('owner', 'get', `/punches?from=${today}&to=${today}&sort=face_score`).expect(200)).body.data;
      expect(sorted.slice(0, 2).map((p: { id: string }) => p.id)).toEqual([checkIn.punch_id, checkOut.punch_id]);
    });

    it('people without a face profile: the first accepted check-in selfie becomes their face, and every later punch is compared with it', async () => {
      mode = 'none';
      expect((await punch('walker', 'check-in').expect(422)).body.error.message).toContain('No face');
      mode = 'spoof';
      expect((await punch('walker', 'check-in').expect(422)).body.error.code).toBe('LIVENESS_FAILED');
      const walkerId = (await db.user.findFirstOrThrow({ where: { devices: { some: { deviceUid: phones.walker.uid } } } })).id;
      expect(await db.faceProfile.count({ where: { userId: walkerId } })).toBe(0); // a refused selfie is never registered

      mode = 'ok';
      const before = calls;
      const res = (await punch('walker', 'check-in').expect(201)).body.data;
      expect(calls).toBe(before + 1);
      expect(lastImages).toBe(1);
      expect(await db.punch.findUniqueOrThrow({ where: { id: res.punch_id } })).toMatchObject({ faceResult: 'NOT_CHECKED', faceScore: null, faceReference: null });
      expect(await db.faceProfile.findUniqueOrThrow({ where: { userId: walkerId } })).toMatchObject({ status: 'ACTIVE', enrolledBy: null, modelVersion: 'arcface-test' });
      expect(await db.auditLog.findFirst({ where: { entityType: 'face_profile', action: 'FACE_ENROL', actorId: walkerId } })).toMatchObject({ reason: 'Registered from the first check-in selfie' });
      expect((await req('owner', 'get', `/users/${walkerId}/face`).expect(200)).body.data.status).toBe('ACTIVE');

      // someone else is told the face does not match, even when their selfie would also fail the liveness check
      for (const m of ['mismatch', 'spoof-other'] as const) {
        mode = m;
        const refused = (await punch('walker', 'check-out').expect(422)).body.error;
        expect(lastImages).toBe(1);
        expect(refused).toMatchObject({ code: 'FACE_MISMATCH', message: 'Face not matching. This selfie does not match the registered face for this account', details: { face_reference: 'PROFILE' } });
      }

      mode = 'ok';
      const out = (await punch('walker', 'check-out').expect(201)).body.data;
      expect(await db.punch.findUniqueOrThrow({ where: { id: out.punch_id } })).toMatchObject({ faceResult: 'MATCH', faceReference: 'PROFILE', reviewStatus: 'NONE' });

      // the next session's check-in is compared too: a colleague cannot check in
      mode = 'mismatch';
      expect((await punch('walker', 'check-in').expect(422)).body.error.code).toBe('FACE_MISMATCH');

      // someone with check-ins from before this rule (no registered face): their earliest check-in selfie becomes it
      await db.faceProfile.delete({ where: { userId: walkerId } });
      pair = 'different';
      expect((await punch('walker', 'check-in').expect(422)).body.error).toMatchObject({ code: 'FACE_MISMATCH', details: { face_reference: 'PROFILE' } });
      expect(lastImages).toBe(2);
      expect((await db.faceProfile.findUniqueOrThrow({ where: { userId: walkerId } })).status).toBe('ACTIVE');
      pair = null;
      mode = 'ok';
      const again = (await punch('walker', 'check-in').expect(201)).body.data;
      expect(await db.punch.findUniqueOrThrow({ where: { id: again.punch_id } })).toMatchObject({ faceResult: 'MATCH', faceReference: 'PROFILE' });
    });

    it('a face service outage never stops attendance', async () => {
      mode = 'ok';
      const enrol = req('owner', 'post', `/users/${staff.seller.id}/face/enrol`);
      for (let i = 0; i < 3; i++) enrol.attach('photos', jpeg, { filename: `p${i}.jpg`, contentType: 'image/jpeg' });
      await enrol.expect(200);
      await close(face);
      face = undefined;
      const res = (await punch('seller', 'check-in').expect(201)).body.data;
      expect(await db.punch.findUniqueOrThrow({ where: { id: res.punch_id } })).toMatchObject({ faceResult: 'NOT_CHECKED', reviewStatus: 'NONE' });
    });
  });

  describe('HRMS sync (INT-03)', () => {
    const csv = (...lines: string[]) => Buffer.from(['employee_code,full_name,phone,email,role,department_code,manager_employee_code,designation,date_of_joining,site_codes,shift_name,status,date_of_leaving', ...lines].join('\n') + '\n');
    const upload = (as: string, file: Buffer, name = 'hr.csv') => req(as, 'post', '/hrms-sync/runs').attach('file', file, { filename: name, contentType: 'text/csv' });

    beforeAll(async () => {
      await db.shift.create({ data: { name: 'General', startTime: toDbTime('09:00'), endTime: toDbTime('18:00'), weekOffDays: [] } });
      await req('owner', 'post', '/sites').send({ code: 'HQ3', name: 'HQ3', geofence_type: 'CIRCLE', center: { lat: 19, lng: 73 }, radius_m: 100 }).expect(201);
    });

    it('a template is available to Super Admins only', async () => {
      await req('hr', 'get', '/hrms-sync/template').expect(403);
      const t = await req('owner', 'get', '/hrms-sync/template').expect(200);
      expect(t.text.split('\n')[0]).toMatch(/,status,date_of_leaving$/);
    });

    it('creates joiners, updates people, deactivates leavers and refuses admin rows, row by row', async () => {
      await upload('hr', csv('X,Y,+919700000009,,EMPLOYEE,OPS,,,,HQ3,General,,')).expect(403);
      const tokenVersion = (await db.user.findUniqueOrThrow({ where: { id: staff.seller.id } })).tokenVersion;
      const run = (await upload('owner', csv(
        'NEWJOIN,New Joiner,+919700000001,,EMPLOYEE,OPS,MANAGER,Operator,2026-01-01,HQ3,General,,',
        'SELLER,,,,,,,,,,,INACTIVE,',
        'HR,,,,,,,,,,,INACTIVE,',
        'GHOST,,,,,,,,,,,,2020-01-01',
        'WORKER,,,,,,,Senior operator,,,,,',
        'NEWJOIN,Again,+919700000002,,EMPLOYEE,OPS,,,,HQ3,General,,',
        'BOSS,Big Boss,+919700000003,boss@example.com,SUPER_ADMIN,,,,,,,,',
        'WALKER,,,,,,,,,,,,2999-01-01',
      )).expect(201)).body.data;
      expect(run).toMatchObject({ source: 'UPLOAD', status: 'COMPLETED', created: 1, updated: 2, deactivated: 1, errors: 4, total_rows: 8 });
      expect(run.results.map((r: { row: number; result: string }) => `${r.row}:${r.result}`)).toEqual([
        '2:Created', '3:Deactivated', '4:Error', '5:Error', '6:Updated', '7:Error', '8:Error', '9:Updated',
      ]);
      expect(run.results.find((r: { row: number }) => r.row === 4).message).toContain('Admin');
      expect(run.results.find((r: { row: number }) => r.row === 5).message).toContain('Unknown employee');
      const seller = await db.user.findUniqueOrThrow({ where: { id: staff.seller.id } });
      expect(seller.status).toBe('INACTIVE');
      expect(seller.tokenVersion).toBeGreaterThan(tokenVersion);
      expect(await db.user.findFirstOrThrow({ where: { employeeCode: 'NEWJOIN' } })).toMatchObject({ fullName: 'New Joiner', managerId: staff.manager.id });
      expect((await db.user.findUniqueOrThrow({ where: { id: staff.worker.id } })).designation).toBe('Senior operator');
      expect(await db.user.count({ where: { employeeCode: 'BOSS' } })).toBe(0);

      const list = (await req('owner', 'get', '/hrms-sync/runs').expect(200)).body;
      expect(list.data[0]).toMatchObject({ id: run.id, file_name: 'hr.csv' });
      expect(list.data[0].results).toBeUndefined();
      expect((await req('owner', 'get', `/hrms-sync/runs/${run.id}`).expect(200)).body.data.results).toHaveLength(8);
    });

    it('rehires with status ACTIVE and refuses a broken file as a whole', async () => {
      const rehire = (await upload('owner', csv('SELLER,,,,,,,,,,,ACTIVE,')).expect(201)).body.data;
      expect(rehire).toMatchObject({ status: 'COMPLETED', reactivated: 1, updated: 0 });
      expect((await db.user.findUniqueOrThrow({ where: { id: staff.seller.id } })).status).toBe('ACTIVE');
      const broken = (await upload('owner', Buffer.from('name,phone\nA,B\n')).expect(201)).body.data;
      expect(broken).toMatchObject({ status: 'FAILED', total_rows: 0 });
      expect(broken.error_message).toContain('employee_code');
    });

    it('the HR system can push a file with an hrms:write API key', async () => {
      const key = (await req('owner', 'post', '/api-clients').send({ name: 'HRMS', scopes: ['hrms:write'] }).expect(201)).body.data.key;
      const payrollOnly = (await req('owner', 'post', '/api-clients').send({ name: 'Payroll 2' }).expect(201)).body.data.key;
      const file = csv('APIJOIN,Api Joiner,+919700000004,,EMPLOYEE,OPS,,,,HQ3,General,,');
      await http().post('/api/v1/integrations/hrms/files').set('X-Api-Key', payrollOnly).attach('file', file, { filename: 'a.csv' }).expect(403);
      const run = (await http().post('/api/v1/integrations/hrms/files').set('X-Api-Key', key).attach('file', file, { filename: 'a.csv' }).expect(200)).body.data;
      expect(run).toMatchObject({ source: 'API', status: 'COMPLETED', created: 1, actor_id: staff.owner.id });
      expect(run.api_client_id).toBeTruthy();
    });

    it('the nightly job processes the storage inbox and moves each file away', async () => {
      const storage = app.get(StorageService);
      await storage.put('hrms/inbox/2026-12-10.csv', csv('INBOXJOIN,Inbox Joiner,+919700000005,,EMPLOYEE,OPS,,,,HQ3,General,,'), 'text/csv');
      expect(await app.get(HrmsSyncService).processInbox()).toBe(1);
      expect(await storage.list('hrms/inbox/')).toEqual([]);
      const moved = await storage.list('hrms/processed/');
      expect(moved).toHaveLength(1);
      expect(moved[0]).toMatch(/2026-12-10\.csv$/);
      expect(await db.user.count({ where: { employeeCode: 'INBOXJOIN' } })).toBe(1);
      expect(await db.hrmsSyncRun.findFirstOrThrow({ where: { source: 'INBOX' } })).toMatchObject({ status: 'COMPLETED', created: 1 });
      for (const k of moved) await storage.delete(k);
    });
  });

  describe('multiple companies (ORG-01)', () => {
    let other: { id: string; adminId: string; token: string };
    const as = (method: 'get' | 'post' | 'patch', url: string) => http()[method]('/api/v1' + url).set('Authorization', 'Bearer ' + other.token);

    beforeAll(async () => {
      await req('hr', 'post', '/companies').send({ code: 'BETA', name: 'Beta Ltd', super_admin: { employee_code: 'B-OWNER', full_name: 'Beta Owner', phone: '+919811111111', email: 'owner@beta.example' } }).expect(403);
      const res = (await req('owner', 'post', '/companies').send({
        code: 'beta', name: 'Beta Ltd', super_admin: { employee_code: 'B-OWNER', full_name: 'Beta Owner', phone: '+919811111111', email: 'owner@beta.example' },
      }).expect(201)).body.data;
      expect(res).toMatchObject({ code: 'BETA', is_default: false, super_admin: { role: 'SUPER_ADMIN' } });
      const user = await db.user.findUniqueOrThrow({ where: { id: res.super_admin.id } });
      expect(user.companyId).toBe(res.id);
      const { access_token } = await app.get(TokenService).issueForLogin(user, null, { ip: null, requestId: null, userAgent: null, deviceUid: null, appVersion: null });
      other = { id: res.id, adminId: user.id, token: access_token };
    });

    it('company codes are unique and only default-company Super Admins manage companies', async () => {
      await req('owner', 'post', '/companies').send({ code: 'BETA', name: 'Again', super_admin: { employee_code: 'B2', full_name: 'B2', phone: '+919811111112', email: 'b2@beta.example' } }).expect(409);
      await as('get', '/companies').expect(403);
      expect((await as('get', '/companies/current').expect(200)).body.data).toMatchObject({ id: other.id, name: 'Beta Ltd' });
      const all = (await req('owner', 'get', '/companies').expect(200)).body.data;
      expect(all.map((c: { code: string }) => c.code).sort()).toEqual(['BETA', 'DEFAULT']);
      expect(all.find((c: { code: string }) => c.code === 'BETA').people).toBe(1);
    });

    it('people, setup records and logs of one company are invisible to another', async () => {
      const users = (await as('get', '/users').expect(200)).body.data;
      expect(users.map((u: { id: string }) => u.id)).toEqual([other.adminId]);
      await as('get', `/users/${staff.worker.id}`).expect(404);
      await as('patch', `/users/${staff.worker.id}`).send({ designation: 'x' }).expect(404);
      expect((await as('get', '/sites').expect(200)).body.data).toEqual([]);
      expect((await as('get', '/shifts').expect(200)).body.data).toEqual([]);
      expect((await as('get', '/departments').expect(200)).body.data).toEqual([]);
      expect((await as('get', '/leave-types').expect(200)).body.data).toEqual([]);
      expect((await as('get', `/punches?from=${today}&to=${today}`).expect(200)).body.data).toEqual([]);
      expect((await as('get', '/api-clients').expect(200)).body.data).toEqual([]);
      expect((await as('get', '/webhooks').expect(200)).body.data).toEqual([]);
      expect((await as('get', '/hrms-sync/runs').expect(200)).body.data).toEqual([]);
      const audit = (await as('get', '/audit-logs').expect(200)).body.data;
      expect(audit.every((a: { actor: { id: string } | null }) => a.actor?.id === other.adminId)).toBe(true);
      const ownerSite = (await req('owner', 'get', '/sites').expect(200)).body.data[0];
      await as('get', `/sites/${ownerSite.id}`).expect(404);
    });

    it('codes are unique per company, and records from another company cannot be used', async () => {
      const site = (await as('post', '/sites').send({ code: 'FACE', name: 'Beta face site', geofence_type: 'CIRCLE', center: { lat: 12, lng: 77 }, radius_m: 100 }).expect(201)).body.data;
      const ownerDept = await db.department.findFirstOrThrow({ where: { code: 'OPS' } });
      await as('post', '/departments').send({ name: ownerDept.name, code: ownerDept.code }).expect(201);
      const bad = await as('post', '/users').send({ employee_code: 'B-EMP1', full_name: 'Beta One', phone: '+919811111113', department_id: ownerDept.id, is_attendance_tracked: false }).expect(400);
      expect(JSON.stringify(bad.body.error)).toContain('department_id');
      const ownerSite = (await req('owner', 'get', '/sites').expect(200)).body.data.find((s: { code: string }) => s.code === 'FACE');
      const shift = (await as('post', '/shifts').send({ name: 'General', start_time: '09:00', end_time: '18:00' }).expect(201)).body.data;
      await as('post', '/users').send({ employee_code: 'B-EMP2', full_name: 'Beta Two', phone: '+919811111114', site_ids: [ownerSite.id], primary_site_id: ownerSite.id, shift_id: shift.id }).expect(400);
      const emp = (await as('post', '/users').send({ employee_code: 'B-EMP3', full_name: 'Beta Three', phone: '+919811111115', site_ids: [site.id], primary_site_id: site.id, shift_id: shift.id }).expect(201)).body.data;
      expect((await db.user.findUniqueOrThrow({ where: { id: emp.id } })).companyId).toBe(other.id);
      // people's records take the person's company automatically
      const device = await db.device.create({ data: { userId: emp.id, deviceUid: randomUUID(), platform: 'ANDROID' } });
      expect(device.companyId).toBe(other.id);
    });

    it('webhooks only hear about their own company', async () => {
      const receiver = await listen((_r, _b, res) => res.end('ok'));
      const url = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook`;
      const hook = (await as('post', '/webhooks').send({ url, events: ['alert.created'] }).expect(201)).body.data;
      const betaUser = await db.user.findFirstOrThrow({ where: { employeeCode: 'B-EMP3' } });
      await db.alert.create({ data: { userId: staff.worker.id, alertType: 'NEW_DEVICE', severity: 'LOW', message: 'Default company' } });
      await db.alert.create({ data: { userId: betaUser.id, alertType: 'NEW_DEVICE', severity: 'LOW', message: 'Beta' } });
      const queued = await db.webhookDelivery.findMany({ where: { webhookId: hook.id } });
      expect(queued.map((d) => (d.payload as { user_id: string }).user_id)).toEqual([betaUser.id]);
      await close(receiver);
    });

    it('a deactivated company is locked out; the default company cannot be deactivated', async () => {
      await req('owner', 'patch', '/companies/00000000-0000-0000-0000-000000000001').send({ is_active: false }).expect(409);
      await req('owner', 'patch', `/companies/${other.id}`).send({ is_active: false }).expect(200);
      expect((await as('get', '/companies/current').expect(403)).body.error.code).toBe('USER_INACTIVE');
      await req('owner', 'patch', `/companies/${other.id}`).send({ is_active: true }).expect(200);
      await as('get', '/companies/current').expect(200);
    });
  });

  describe('push notifications (NTF-01, push part)', () => {
    // one approved phone per person: reuse it when the person already has one
    const phone = async (userId: string, token: string) =>
      (await db.device.updateMany({ where: { userId, status: 'APPROVED' }, data: { pushToken: token } })).count
      || db.device.create({ data: { userId, deviceUid: randomUUID(), platform: 'ANDROID', status: 'APPROVED', pushToken: token } });

    it('managers get a morning list of who was absent yesterday, once a day', async () => {
      const yesterday = addDays(today, -1);
      await db.attendanceDay.upsert({
        where: { userId_attendanceDate: { userId: staff.worker.id, attendanceDate: dateOnly(yesterday) } },
        create: { userId: staff.worker.id, attendanceDate: dateOnly(yesterday), status: 'ABSENT' },
        update: { status: 'ABSENT' },
      });
      const jobs = app.get(AttendanceJobsService, { strict: false });
      expect(await jobs.teamAbsenceSummary()).toBe(1);
      expect(await jobs.teamAbsenceSummary()).toBe(0);
      const n = await db.notification.findFirstOrThrow({ where: { type: 'TEAM_ABSENT' } });
      expect(n).toMatchObject({ userId: staff.manager.id, body: '1 of your team was absent: worker.', channel: 'PUSH' });
    });

    it('alerts, decisions and the absence list are pushed to the person\'s approved phone', async () => {
      await phone(staff.manager.id, 'fcm-token-manager-0123456789');
      await phone(staff.worker.id, 'fcm-token-worker-0123456789');
      await db.notification.create({ data: { userId: staff.worker.id, type: 'LEAVE_DECIDED', title: 'Leave request updated', body: 'Your leave request was approved.', data: { leave_request_id: 'L1', status: 'APPROVED' } } });
      // earlier tests left many alert notifications pending; put them aside so this batch is only ours
      await db.$executeRaw`UPDATE notifications SET sent_at = now() WHERE type NOT IN ('TEAM_ABSENT', 'LEAVE_DECIDED')`;
      // only rows older than 30 s are picked up (claim window)
      // (replica role: the updated_at trigger would otherwise reset the back-dated time)
      await db.$transaction([
        db.$executeRaw`SET LOCAL session_replication_role = replica`,
        db.$executeRaw`UPDATE notifications SET updated_at = now() - interval '1 minute', created_at = now() - interval '1 minute'`,
      ]);
      const push = app.get(PushService, { strict: false });
      push.sent.length = 0;
      await new AlertDeliveryService(db, push).deliver();
      const byToken = Object.fromEntries(push.sent.map((m) => [m.to, m]));
      expect(byToken['fcm-token-manager-0123456789']).toMatchObject({ title: 'Team absence yesterday', data: { type: 'TEAM_ABSENT' } });
      expect(byToken['fcm-token-worker-0123456789']).toMatchObject({ title: 'Leave request updated', data: { type: 'LEAVE_DECIDED', leave_request_id: 'L1' } });
      expect(await db.notification.count({ where: { type: { in: ['TEAM_ABSENT', 'LEAVE_DECIDED'] }, sentAt: null } })).toBe(0);
    });

    it('the phone registers its Firebase token; a token follows the account signed in on the phone', async () => {
      const worker = await db.user.findUniqueOrThrow({ where: { id: staff.worker.id } });
      const device = await db.device.findFirstOrThrow({ where: { userId: worker.id, status: 'APPROVED' } });
      const { access_token } = await app.get(TokenService).issueForLogin(worker, device.id, { ip: null, requestId: null, userAgent: null, deviceUid: device.deviceUid, appVersion: null });
      const save = (token: string) => http().patch('/api/v1/me/device/push-token').set('Authorization', 'Bearer ' + access_token).set('X-Device-Id', device.deviceUid).send({ push_token: token });
      await save('not a token!').expect(400);
      const fcm = 'dQw4w9WgXcQ:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx';
      await save('fcm-token-manager-0123456789').expect(204); // same phone token the manager's device had
      expect((await db.device.findFirstOrThrow({ where: { userId: staff.manager.id } })).pushToken).toBeNull();
      await save(fcm).expect(204);
      await save('ExponentPushToken[abc123def456]').expect(204);
      expect((await db.device.findUniqueOrThrow({ where: { id: device.id } })).pushToken).toBe('ExponentPushToken[abc123def456]');
    });

    it('an alert about one company\'s employee only notifies that company', async () => {
      const betaEmp = await db.user.findFirstOrThrow({ where: { employeeCode: 'B-EMP3' } });
      const seen = (await db.notification.findMany({ where: { type: 'ALERT' }, select: { id: true } })).map((n) => n.id);
      await db.$transaction((tx) => app.get(AlertService, { strict: false }).raise(tx, 'NEW_DEVICE', betaEmp.id));
      const created = await db.notification.findMany({ where: { type: 'ALERT', id: { notIn: seen } }, include: { user: { select: { companyId: true } } } });
      expect(created.length).toBeGreaterThan(0);
      expect(created.every((n) => n.user.companyId === betaEmp.companyId)).toBe(true);
    });
  });
});
