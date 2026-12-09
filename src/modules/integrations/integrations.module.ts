import { Module } from '@nestjs/common';
import { ReportsCoreModule } from '../reports/reports-core.module';
import { ApiClientsService } from './api-clients.service';
import { ApiKeyGuard } from './api-key.guard';
import { ApiClientsController, IntegrationsController, WebhooksController } from './integrations.controller';
import { WebhooksService } from './webhooks.service';

/** [P3] INT-01 payroll API with API keys, INT-02 outgoing webhooks (delivery runs in the worker). */
@Module({
  imports: [ReportsCoreModule],
  controllers: [ApiClientsController, WebhooksController, IntegrationsController],
  providers: [ApiClientsService, WebhooksService, ApiKeyGuard],
})
export class IntegrationsModule {}
