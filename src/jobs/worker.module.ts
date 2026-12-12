import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { AccessScopeModule } from '../common/access/access-scope.service';
import { validateEnv } from '../config/env.validation';
import { PrismaModule } from '../infra/prisma/prisma.module';
import { PushModule } from '../infra/push/push.module';
import { QueueModule } from '../infra/queue/queue.module';
import { RedisModule } from '../infra/redis/redis.module';
import { StorageModule } from '../infra/storage/storage.module';
import { AlertDeliveryService } from '../modules/alerts/alert-delivery.service';
import { AttendanceCoreModule } from '../modules/attendance/core/attendance-core.module';
import { AuditModule } from '../modules/audit/audit.module';
import { ReportsCoreModule } from '../modules/reports/reports-core.module';
import { SettingsModule } from '../modules/settings/settings.module';
import { WebhookDeliveryService } from '../modules/integrations/webhook-delivery.service';
import { MaintenanceService } from './maintenance.service';
import { AttendanceProcessor, IntegrationsProcessor, MaintenanceProcessor, ReportsProcessor } from './processors';
import { SchedulerService } from './scheduler.service';
import { TrackingModule } from '../modules/tracking/tracking.module';

/**
 * Background worker process (BRD 7.9, container "worker"). Same codebase and domain services as
 * the API, no HTTP.
 *
 *   [P1] auto-checkout (5 min), daily-close (00:30), shift-reminder (5 min), missed-checkout-reminder (5 min),
 *        selfie-cleanup (02:00), refresh-token-cleanup (03:30), report-export (on demand)
 *   [P2] ping-evaluation (LEFT_SITE), signal-watch (LOCATION_SIGNAL_LOST, 5 min), alert fan-out, location-ping partitions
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
    StorageModule,
    QueueModule,
    PushModule,
    SettingsModule,
    AuditModule,
    AccessScopeModule,
    AttendanceCoreModule,
    ReportsCoreModule,
    TrackingModule,
  ],
  providers: [AlertDeliveryService, MaintenanceService, WebhookDeliveryService, AttendanceProcessor, ReportsProcessor, MaintenanceProcessor, IntegrationsProcessor, SchedulerService],
})
export class WorkerModule {}
