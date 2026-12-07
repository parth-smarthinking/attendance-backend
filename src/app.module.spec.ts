import 'dotenv/config';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { LiveGateway } from './modules/live/live.gateway';
import { AppModule } from './app.module';
import { PrismaService } from './infra/prisma/prisma.service';
import { Queues } from './infra/queue/queues';
import { REDIS } from './infra/redis/redis.module';
import { StorageService } from './infra/storage/storage.service';

/** BRD section 7 (Phase 1): method + path (relative to /api/v1) that must exist. */
const PHASE1_ROUTES = [
  'POST /auth/otp/send', 'POST /auth/otp/verify', 'POST /auth/login', 'POST /auth/refresh', 'POST /auth/logout', 'GET /auth/me', 'POST /auth/consent',
  'GET /me/today', 'POST /attendance/check-in', 'POST /attendance/check-out', 'POST /attendance/client-events', 'GET /me/attendance',
  'GET /me/attendance/:date', 'PATCH /me/device/push-token', 'GET /me/profile',
  'GET /users', 'POST /users', 'GET /users/:id', 'PATCH /users/:id', 'POST /users/:id/deactivate', 'POST /users/:id/activate', 'PUT /users/:id/sites',
  'POST /users/:id/shifts', 'POST /users/:id/photo', 'POST /users/import', 'GET /users/import/template',
  'GET /devices', 'POST /devices/:id/approve', 'POST /devices/:id/reject', 'POST /devices/:id/revoke',
  'GET /sites', 'POST /sites', 'GET /sites/:id', 'PATCH /sites/:id', 'DELETE /sites/:id', 'GET /sites/:id/users',
  'GET /shifts', 'POST /shifts', 'GET /shifts/:id', 'PATCH /shifts/:id',
  'GET /holidays', 'POST /holidays', 'PATCH /holidays/:id', 'DELETE /holidays/:id',
  'GET /departments', 'POST /departments', 'PATCH /departments/:id',
  'GET /dashboard/today', 'GET /attendance', 'GET /attendance/:id', 'PATCH /attendance/:id', 'GET /punches', 'PATCH /punches/:id/review',
  'GET /blocked-attempts', 'GET /files/signed-url',
  'GET /reports/daily', 'GET /reports/muster', 'GET /reports/late', 'GET /reports/blocked', 'GET /reports/punch-audit', 'GET /reports/payroll',
  'POST /reports/export', 'GET /reports/exports/:id',
  'GET /settings', 'PATCH /settings', 'GET /audit-logs', 'GET /health',
];

describe('AppModule wiring', () => {
  it('resolves every provider and exposes every Phase 1 route of BRD section 7', async () => {
    const queue = { add: async () => ({}), upsertJobScheduler: async () => ({}) };
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(LiveGateway).useValue({})
      .overrideProvider(PrismaService).useValue({ $connect: async () => {}, $disconnect: async () => {} })
      .overrideProvider(REDIS).useValue({ quit: async () => {}, ping: async () => 'PONG' })
      .overrideProvider(StorageService).useValue({ healthy: async () => true })
      .overrideProvider(getQueueToken(Queues.attendance)).useValue(queue)
      .overrideProvider(getQueueToken(Queues.reports)).useValue(queue)
      .overrideProvider(getQueueToken(Queues.maintenance)).useValue(queue)
      .compile();
    const app = mod.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();

    const express = app.getHttpAdapter().getInstance();
    const stack = (express.router ?? express._router).stack as { route?: { path: string; methods: Record<string, boolean> } }[];
    const have = new Set(stack.filter((l) => l.route).map((l) => `${Object.keys(l.route!.methods)[0].toUpperCase()} ${l.route!.path.replace('/api/v1', '')}`));
    const missing = PHASE1_ROUTES.filter((r) => !have.has(r));
    expect(missing).toEqual([]);
    await app.close();
  }, 60_000);
});
