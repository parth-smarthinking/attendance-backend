import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { AccessScopeModule } from './common/access/access-scope.service';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { UserThrottlerGuard } from './common/guards/user-throttler.guard';
import { genRequestId } from './common/middleware/request-id';
import { validateEnv } from './config/env.validation';
import { PrismaModule } from './infra/prisma/prisma.module';
import { PushModule } from './infra/push/push.module';
import { QueueModule } from './infra/queue/queue.module';
import { RedisModule } from './infra/redis/redis.module';
import { SmsModule } from './infra/sms/sms.module';
import { StorageModule } from './infra/storage/storage.module';
import { LiveGateway } from './modules/live/live.gateway';
import { AlertsModule } from './modules/alerts/alerts.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { DepartmentsModule } from './modules/departments/departments.module';
import { GroupsModule } from './modules/groups/groups.module';
import { TravelModule } from './modules/travel/travel.module';
import { IssuesModule } from './modules/issues/issues.module';
import { DevicesModule } from './modules/devices/devices.module';
import { DevOtpModule } from './modules/dev-otp/dev-otp.controller';
import { FilesModule } from './modules/files/files.module';
import { HealthModule } from './modules/health/health.module';
import { HolidaysModule } from './modules/holidays/holidays.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { FaceModule } from './modules/face/face.module';
import { CompaniesModule } from './modules/companies/companies.module';
import { RegularizationModule } from './modules/regularization/regularization.module';
import { TrackingModule } from './modules/tracking/tracking.module';
import { OvertimeModule } from './modules/overtime/overtime.module';
import { LeaveModule } from './modules/leave/leave.module';
import { ReportsModule } from './modules/reports/reports.module';
import { SettingsModule } from './modules/settings/settings.module';
import { ShiftsModule } from './modules/shifts/shifts.module';
import { SitesModule } from './modules/sites/sites.module';
import { UsersModule } from './modules/users/users.module';

/**
 * Root module of the monolith. Feature modules are added here as they are
 * built (see docs/architecture.md for the full module map by phase).
 *
 * Guard order (global): JwtAuth -> Roles -> Throttler (per user). Route-level guards
 * (e.g. ApprovedDeviceGuard) run after these.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    LoggerModule.forRoot({
      pinoHttp: {
        genReqId: genRequestId,
        customProps: () => ({ service: 'api' }),
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.body.password',
            'req.body.otp',
            'req.body.refresh_token',
          ],
          remove: true,
        },
        transport:
          process.env.NODE_ENV === 'development' ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
        level: process.env.NODE_ENV === 'test' ? 'silent' : 'info',
      },
    }),
    // Default 120 req/min per client (BRD 7.1); stricter limits via @Throttle().
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
      // e2e tests hit OTP endpoints far more than 5/min from one IP.
      skipIf: () => process.env.NODE_ENV === 'test' && process.env.THROTTLE_DISABLED === 'true',
    }),

    // infrastructure
    PrismaModule,
    RedisModule,
    SmsModule,
    DevOtpModule,
    StorageModule,
    QueueModule,
    PushModule,
    AccessScopeModule,

    // cross-cutting domain services
    SettingsModule,
    AuditModule,

    // Phase 1 features
    AuthModule,
    HealthModule,
    DepartmentsModule,
    GroupsModule,
    TravelModule,
    IssuesModule,
    ShiftsModule,
    HolidaysModule,
    SitesModule,
    UsersModule,
    DevicesModule,
    FilesModule,
    AttendanceModule,
    DashboardModule,
    ReportsModule,
    LeaveModule,
    RegularizationModule,
    OvertimeModule,
    TrackingModule,
    AlertsModule,

    // Phase 3 features
    IntegrationsModule,
    AnalyticsModule,
    FaceModule,
    CompaniesModule,
  ],
  providers: [
    LiveGateway,
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    // Order matters: authenticate first so the throttler can limit per user (BRD 7.1).
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: UserThrottlerGuard },
  ],
})
export class AppModule {}
