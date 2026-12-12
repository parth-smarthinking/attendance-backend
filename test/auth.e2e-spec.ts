import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetDb } from './reset-db';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as bcrypt from 'bcrypt';
import Redis from 'ioredis';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { PushService } from '../src/infra/push/push.service';
import { ConsoleSmsProvider } from '../src/infra/sms/console-sms.provider';
import { SMS_PROVIDER } from '../src/infra/sms/sms.provider';
import { TokenService } from '../src/modules/auth/token.service';

const DEVICE_A = { device_uid: 'android-id-aaaa', platform: 'ANDROID', model: 'Pixel 8', os_version: '15', app_version: '1.0.0', is_rooted: false, is_emulator: false };
const DEVICE_B = { ...DEVICE_A, device_uid: 'android-id-bbbb', model: 'Galaxy A55' };

describe('Auth (e2e, real Postgres + Redis)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let sms: ConsoleSmsProvider;
  let redis: Redis;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    redis = new Redis(process.env.REDIS_URL!);
    await redis.flushdb();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    sms = app.get(SMS_PROVIDER);
    await resetDb(prisma);

    const hash = await bcrypt.hash('Str0ngPassw0rd', 4);
    await prisma.user.createMany({
      data: [
        { employeeCode: 'EMP0001', fullName: 'Asha Employee', phone: '+919811111111' },
        { employeeCode: 'EMP0002', fullName: 'Ravi Inactive', phone: '+919822222222', status: 'INACTIVE' },
        { employeeCode: 'EMP0003', fullName: 'Lock Test', phone: '+919833333333' },
        { employeeCode: 'ADM0001', fullName: 'Hema Admin', phone: '+919844444444', email: 'hema@example.com', role: 'ADMIN', passwordHash: hash },
        { employeeCode: 'MGR0001', fullName: 'Mona Manager', phone: '+919855555555', email: 'mona@example.com', role: 'MANAGER', passwordHash: hash, mfaEnabled: true },
        { employeeCode: 'EMP0004', fullName: 'Second Phone', phone: '+919866666666' },
        { employeeCode: 'EMP0090', fullName: 'Push Otp', phone: '+919870000090' },
      ],
    });
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
  });

  async function otpLogin(phone: string, device = DEVICE_A) {
    await http().post('/api/v1/auth/otp/send').send({ phone }).expect(200);
    const otp = sms.sent.get(phone)!;
    return http().post('/api/v1/auth/otp/verify').send({ phone, otp, device });
  }

  it('GET /health reports db and redis up, with X-Request-Id', async () => {
    const res = await http().get('/api/v1/health').expect(200);
    expect(res.body.data).toMatchObject({ status: 'ok', db: 'up', redis: 'up' });
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('protected routes need a token (BRD error envelope)', async () => {
    const res = await http().get('/api/v1/auth/me').expect(401);
    expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
  });

  it('validation errors use VALIDATION_ERROR with field details', async () => {
    const res = await http().post('/api/v1/auth/otp/verify').send({ phone: '+919811111111', otp: '12' }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.fields.length).toBeGreaterThan(0);
  });

  it('AUTH-04: unknown and inactive numbers get the same answer and no SMS', async () => {
    const unknown = await http().post('/api/v1/auth/otp/send').send({ phone: '+919899999999' }).expect(200);
    const inactive = await http().post('/api/v1/auth/otp/send').send({ phone: '9822222222' }).expect(200);
    expect(unknown.body).toEqual({ data: { expires_in: 300, resend_after: 60 } });
    expect(inactive.body).toEqual(unknown.body);
    expect(sms.sent.has('+919899999999')).toBe(false);
    expect(sms.sent.has('+919822222222')).toBe(false);
  });

  it('test builds (SMS_PROVIDER=console) also push the code to the phone that asked, never for unknown numbers', async () => {
    const push = app.get(PushService);
    const before = push.sent.length;
    await http().post('/api/v1/auth/otp/send').send({ phone: '+919899999998', push_token: 'fcm-unknown' }).expect(200);
    expect(push.sent.length).toBe(before);
    await http().post('/api/v1/auth/otp/send').send({ phone: '+919870000090', push_token: 'fcm-test-token' }).expect(200);
    const otp = sms.sent.get('+919870000090')!;
    expect(push.sent.slice(before)).toEqual([expect.objectContaining({
      to: 'fcm-test-token', title: 'Your sign-in code', body: expect.stringContaining(otp), data: { type: 'SIGN_IN_OTP', otp },
    })]);
    await http().post('/api/v1/auth/otp/send').send({ phone: '+919811111112', push_token: 'x'.repeat(256) }).expect(400);
  });

  it('AUTH-03: resend is blocked for 60 s', async () => {
    await http().post('/api/v1/auth/otp/send').send({ phone: '+919811111111' }).expect(200);
    const res = await http().post('/api/v1/auth/otp/send').send({ phone: '+919811111111' }).expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.body.error.details.retry_after).toBeGreaterThan(0);
    await redis.del('otp:cooldown:+919811111111');
  });

  let session: { access_token: string; refresh_token: string };

  it('AUTH-01/05, DEV-01/03: OTP login registers first device as APPROVED and issues tokens', async () => {
    const wrong = await http()
      .post('/api/v1/auth/otp/verify')
      .send({ phone: '+919811111111', otp: '000000', device: DEVICE_A });
    // (a real OTP is 000000 with probability 1e-6)
    expect(wrong.status).toBe(401);
    expect(wrong.body.error).toMatchObject({ code: 'OTP_INVALID', details: { attempts_left: 2 } });

    const otp = sms.sent.get('+919811111111')!;
    const res = await http()
      .post('/api/v1/auth/otp/verify')
      .send({ phone: '+919811111111', otp, device: DEVICE_A })
      .expect(200);
    expect(res.body.data).toMatchObject({
      token_type: 'Bearer',
      expires_in: 900,
      device_status: 'APPROVED',
      user: { employee_code: 'EMP0001', role: 'EMPLOYEE' },
    });
    session = res.body.data;

    // OTP is single use
    const again = await http()
      .post('/api/v1/auth/otp/verify')
      .send({ phone: '+919811111111', otp, device: DEVICE_A })
      .expect(401);
    expect(again.body.error.code).toBe('OTP_EXPIRED');

    const stored = await prisma.refreshToken.findFirstOrThrow({ where: { user: { phone: '+919811111111' } } });
    expect(stored.tokenHash).not.toBe(session.refresh_token); // stored hashed only
    expect(stored.tokenHash).toHaveLength(64);
  });

  it('DEV-07: mobile token only works with its own X-Device-Id', async () => {
    await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${session.access_token}`).expect(401);
    await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${session.access_token}`)
      .set('X-Device-Id', DEVICE_B.device_uid)
      .expect(401);
    const me = await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${session.access_token}`)
      .set('X-Device-Id', DEVICE_A.device_uid)
      .expect(200);
    expect(me.body.data).toMatchObject({ employee_code: 'EMP0001', device_status: 'APPROVED', sites: [], shift: null });
  });

  it('AUTH-05: refresh rotates; re-using an old refresh token revokes the whole session', async () => {
    const r1 = await http()
      .post('/api/v1/auth/refresh')
      .set('X-Device-Id', DEVICE_A.device_uid)
      .send({ refresh_token: session.refresh_token })
      .expect(200);
    const rotated = r1.body.data;
    expect(rotated.refresh_token).not.toBe(session.refresh_token);

    // replay of the old token = theft signal
    const replay = await http()
      .post('/api/v1/auth/refresh')
      .set('X-Device-Id', DEVICE_A.device_uid)
      .send({ refresh_token: session.refresh_token })
      .expect(401);
    expect(replay.body.error.details.reason).toBe('REUSED');

    // ... and the legitimately rotated one is now dead too
    await http()
      .post('/api/v1/auth/refresh')
      .set('X-Device-Id', DEVICE_A.device_uid)
      .send({ refresh_token: rotated.refresh_token })
      .expect(401);
  });

  it('refresh of a mobile session from another phone is refused', async () => {
    await redis.del('otp:cooldown:+919811111111');
    const login = await otpLogin('+919811111111');
    const res = await http()
      .post('/api/v1/auth/refresh')
      .set('X-Device-Id', 'some-other-phone')
      .send({ refresh_token: login.body.data.refresh_token })
      .expect(401);
    expect(res.body.error.details.reason).toBe('WRONG_DEVICE');
  });

  it('DEV-04: a second phone is registered as PENDING', async () => {
    const first = await otpLogin('+919866666666', DEVICE_A);
    expect(first.body.data.device_status).toBe('APPROVED');
    await redis.del('otp:cooldown:+919866666666');
    const second = await otpLogin('+919866666666', DEVICE_B);
    expect(second.status).toBe(200);
    expect(second.body.data.device_status).toBe('PENDING');
  });

  it('DEV-08: a rooted first phone is not auto-approved', async () => {
    const user = await prisma.user.create({ data: { employeeCode: 'EMP0005', fullName: 'Rooted', phone: '+919877777777' } });
    const res = await otpLogin('+919877777777', { ...DEVICE_A, device_uid: 'rooted-1', is_rooted: true });
    expect(res.body.data.device_status).toBe('PENDING');
    const d = await prisma.device.findFirstOrThrow({ where: { userId: user.id } });
    expect(d.isRooted).toBe(true);
  });

  it('A-29: a browser signs in as a WEB device, bound by X-Device-Id like a phone', async () => {
    const user = await prisma.user.create({ data: { employeeCode: 'EMP0006', fullName: 'Web Employee', phone: '+919888888888' } });
    const browser = { device_uid: 'web-0f0e2b1c-1111-4c3a-9d7e-aaaaaaaaaaaa', platform: 'WEB', model: 'Chrome on macOS', os_version: 'macOS', app_version: '1.0.0', is_rooted: false, is_emulator: false };
    const res = await otpLogin('+919888888888', browser);
    expect(res.status).toBe(200);
    expect(res.body.data.device_status).toBe('APPROVED');
    const d = await prisma.device.findFirstOrThrow({ where: { userId: user.id } });
    expect(d.platform).toBe('WEB');

    const token = res.body.data.access_token;
    const me = await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`).set('X-Device-Id', browser.device_uid).expect(200);
    expect(me.body.data.device).toMatchObject({ platform: 'WEB', status: 'APPROVED' });
    await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`).set('X-Device-Id', 'web-other-browser').expect(401);
  });

  it('AUTH-02: 3 wrong OTPs lock the number for 15 minutes', async () => {
    await http().post('/api/v1/auth/otp/send').send({ phone: '+919833333333' }).expect(200);
    const bad = (otp: string) =>
      http().post('/api/v1/auth/otp/verify').send({ phone: '+919833333333', otp, device: DEVICE_A });
    expect((await bad('111111')).body.error.code).toBe('OTP_INVALID');
    expect((await bad('222222')).body.error.code).toBe('OTP_INVALID');
    const third = await bad('333333');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('OTP_LOCKED');
    // even the right OTP / a new send is refused while locked
    const send = await http().post('/api/v1/auth/otp/send').send({ phone: '+919833333333' }).expect(429);
    expect(send.body.error.code).toBe('OTP_LOCKED');
    const failures = await prisma.auditLog.count({ where: { action: 'LOGIN_FAILED' } });
    expect(failures).toBeGreaterThanOrEqual(3); // AUD-03
  });

  it('AUTH-06: web login with email + password, employees refused', async () => {
    await http().post('/api/v1/auth/login').send({ email: 'nobody@example.com', password: 'x' }).expect(401);
    const wrong = await http().post('/api/v1/auth/login').send({ email: 'hema@example.com', password: 'nope' }).expect(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    const ok = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'Hema@Example.com', password: 'Str0ngPassw0rd' })
      .expect(200);
    expect(ok.body.data).toMatchObject({ mfa_required: false, user: { role: 'ADMIN' } });
    // web tokens carry no device binding
    await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${ok.body.data.access_token}`).expect(200);
  });

  it('AUTH-06: optional OTP second factor for web login', async () => {
    const step1 = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'mona@example.com', password: 'Str0ngPassw0rd' })
      .expect(200);
    expect(step1.body.data).toMatchObject({ mfa_required: true, mfa_token: expect.any(String) });
    expect(step1.body.data.access_token).toBeUndefined();

    const otp = sms.sent.get('+919855555555')!;
    const step2 = await http()
      .post('/api/v1/auth/login/otp')
      .send({ mfa_token: step1.body.data.mfa_token, otp })
      .expect(200);
    expect(step2.body.data.user.role).toBe('MANAGER');

    // challenge is single use
    await http().post('/api/v1/auth/login/otp').send({ mfa_token: step1.body.data.mfa_token, otp }).expect(401);
  });

  it('AUTH-07: logout revokes the session; deactivation kills live access tokens', async () => {
    const login = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'hema@example.com', password: 'Str0ngPassw0rd' })
      .expect(200);
    const { access_token, refresh_token } = login.body.data;
    const auth = { Authorization: `Bearer ${access_token}` };

    await http().post('/api/v1/auth/logout').set(auth).send({ refresh_token }).expect(204);
    await http().post('/api/v1/auth/refresh').send({ refresh_token }).expect(401);
    expect(await prisma.auditLog.count({ where: { action: 'LOGOUT' } })).toBe(1);

    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'hema@example.com' } });
    await prisma.user.update({ where: { id: user.id }, data: { status: 'INACTIVE' } });
    await app.get(TokenService).revokeAllForUser(user.id);
    const res = await http().get('/api/v1/auth/me').set(auth).expect(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('a token for a user deactivated without a version bump gets USER_INACTIVE', async () => {
    await redis.del('otp:cooldown:+919811111111');
    await redis.del('otp:sends:+919811111111');
    const login = await otpLogin('+919811111111');
    await prisma.user.update({ where: { phone: '+919811111111' }, data: { status: 'INACTIVE' } });
    const res = await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.data.access_token}`)
      .set('X-Device-Id', DEVICE_A.device_uid)
      .expect(403);
    expect(res.body.error.code).toBe('USER_INACTIVE');
  });
});
