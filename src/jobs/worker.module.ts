import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { validateEnv } from '../config/env.validation';
import { PrismaModule } from '../infra/prisma/prisma.module';
import { RedisModule } from '../infra/redis/redis.module';
import { AuditModule } from '../modules/audit/audit.module';
import { SettingsModule } from '../modules/settings/settings.module';

/**
 * Background worker process (BRD 7.9, container "worker"). Same codebase and
 * domain services as the API, no HTTP. BullMQ processors and repeatable jobs
 * are registered here as they are built:
 *
 *   [P1] auto-checkout (5 min), daily-close (00:30), shift-reminder (5 min),
 *        missed-checkout-reminder (5 min), selfie-cleanup (02:00),
 *        report-export (on demand), refresh-token-cleanup (daily)
 *   [P2] ping-evaluation (LEFT_SITE), alert fan-out, location-ping partitions
 *        (daily: ensure_location_ping_partitions + drop > 90 days)
 *   [P3] face-verify, webhook-delivery (3 retries), hrms-sync (nightly)
 *
 * db-backup runs as a host cron (pg_dump + MinIO mirror), not here.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    LoggerModule.forRoot({ pinoHttp: { customProps: () => ({ service: 'worker' }) } }),
    PrismaModule,
    RedisModule,
    SettingsModule,
    AuditModule,
  ],
})
export class WorkerModule {}
