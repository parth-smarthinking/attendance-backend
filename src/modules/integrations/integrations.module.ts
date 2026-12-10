import { Module } from '@nestjs/common';
import { ReportsCoreModule } from '../reports/reports-core.module';
import { UsersModule } from '../users/users.module';
import { HrmsProcessor } from './hrms.processor';
import { HrmsSyncService } from './hrms-sync.service';
import { ApiClientsService } from './api-clients.service';
import { ApiKeyGuard } from './api-key.guard';
import { ApiClientsController, HrmsSyncController, IntegrationsController, WebhooksController } from './integrations.controller';
import { WebhooksService } from './webhooks.service';

/** [P3] INT-01 payroll API with API keys, INT-02 outgoing webhooks (delivery runs in the worker), INT-03 HRMS sync. */
@Module({
  imports: [ReportsCoreModule, UsersModule],
  controllers: [ApiClientsController, WebhooksController, IntegrationsController, HrmsSyncController],
  providers: [ApiClientsService, WebhooksService, ApiKeyGuard, HrmsSyncService, HrmsProcessor],
})
export class IntegrationsModule {}
