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
import { addDays, businessDateString, dateOnly } from '../src/common/utils/time';
import type { UserRole } from '../src/generated/prisma/client';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { TokenService } from '../src/modules/auth/token.service';
import { WebhookDeliveryService } from '../src/modules/integrations/webhook-delivery.service';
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
    const manager = await create('manager', 'MANAGER');
    await create('stranger', 'MANAGER');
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
    it('computes attendance %, late %, blocked trend and departments, scoped for managers', async () => {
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

      const year = (await req('hr', 'get', '/analytics/overview').expect(200)).body.data;
      expect(year.monthly).toHaveLength(12);
      expect(year.to).toBe(today);
      const range = `?from=${addDays(today, -4)}&to=${today}`;
      const all = (await req('hr', 'get', '/analytics/overview' + range).expect(200)).body.data;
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
      expect((await enrol('hr').expect(503)).body.error.code).toBe('SERVICE_UNAVAILABLE');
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

      expect((await req('hr', 'get', `/users/${staff.worker.id}/face`).expect(200)).body.data.status).toBe('NOT_ENROLLED');
      await enrol('manager').expect(403);
      await enrol('hr', 2).expect(400);
      await enrol('hr', 3, randomUUID()).expect(404);
      mode = 'mismatch';
      expect((await enrol('hr').expect(400)).body.error.message).toContain('same person');
      mode = 'spoof';
      expect((await enrol('hr').expect(422)).body.error.code).toBe('LIVENESS_FAILED');
      mode = 'two-faces';
      expect((await enrol('hr').expect(400)).body.error.message).toContain('more than one face');
      expect(await db.faceProfile.count()).toBe(0);

      mode = 'ok';
      const done = (await enrol('hr').expect(200)).body.data;
      expect(done).toMatchObject({ status: 'ACTIVE', model_version: 'arcface-test', enrolled_by: staff.hr.id });
      expect(auth).toBe('Bearer face-test-token');
      const row = await db.faceProfile.findUniqueOrThrow({ where: { userId: staff.worker.id } });
      expect(row.referencePhotoKeys).toEqual([]);
      expect(row.embedding.length).toBe(12 + 16 + 512 * 4);
      const plain = open(encryptionKey(app.get(ConfigService).get('DATA_ENCRYPTION_KEY')), row.embedding);
      const stored = new Float32Array(plain.buffer, plain.byteOffset, 512);
      expect(Math.hypot(...stored)).toBeCloseTo(1, 4);
      expect((await req('hr', 'get', `/users/${staff.worker.id}/face`).expect(200)).body.data.status).toBe('ACTIVE');
      expect(await db.auditLog.count({ where: { entityType: 'face_profile', action: 'FACE_ENROL' } })).toBe(1);
    });

    it('reset wipes the embedding and is audited with the reason', async () => {
      await req('manager', 'post', `/users/${staff.worker.id}/face/reset`).send({}).expect(403);
      await req('hr', 'post', `/users/${staff.seller.id}/face/reset`).send({}).expect(404);
      const done = (await req('owner', 'post', `/users/${staff.worker.id}/face/reset`).send({ reason: 'New glasses' }).expect(200)).body.data;
      expect(done.status).toBe('RESET');
      expect((await db.faceProfile.findUniqueOrThrow({ where: { userId: staff.worker.id } })).embedding.length).toBe(0);
      await req('owner', 'post', `/users/${staff.worker.id}/face/reset`).send({}).expect(404);
      expect(await db.auditLog.findFirst({ where: { action: 'FACE_RESET' } })).toMatchObject({ reason: 'New glasses' });
      expect((await enrol('hr').expect(200)).body.data.status).toBe('ACTIVE');
      expect(await db.auditLog.count({ where: { action: 'FACE_RE_ENROL' } })).toBe(1);
    });
  });
});
