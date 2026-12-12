import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PushService, type ExpoReceiptJob } from '../infra/push/push.service';
import { Jobs, Queues } from '../infra/queue/queues';
import { AlertDeliveryService } from '../modules/alerts/alert-delivery.service';
import { AttendanceJobsService } from '../modules/attendance/core/attendance-jobs.service';
import { ReportExportService } from '../modules/reports/report-export.service';
import { WebhookDeliveryService } from '../modules/integrations/webhook-delivery.service';
import { TrackingService } from '../modules/tracking/tracking.service';
import { MaintenanceService } from './maintenance.service';

/** BRD 7.9: attendance jobs (auto-checkout, daily-close, reminders). The bodies live in AttendanceJobsService. */
@Processor(Queues.attendance)
export class AttendanceProcessor extends WorkerHost {
  private readonly logger = new Logger('attendance-jobs');
  constructor(private readonly jobs: AttendanceJobsService, private readonly push: PushService, private readonly alerts: AlertDeliveryService,
    private readonly tracking: TrackingService) { super(); }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case Jobs.alertDelivery: return this.alerts.deliver();
      case Jobs.autoCheckout: return this.jobs.autoCheckout();
      case Jobs.dailyClose: return this.jobs.dailyClose();
      case Jobs.pushReceipts: return this.push.checkReceipts(job.data as ExpoReceiptJob);
      case Jobs.shiftReminder: return this.jobs.shiftReminders();
      case Jobs.missedCheckoutReminder: return this.jobs.missedCheckoutReminders();
      case Jobs.signalWatch: return this.tracking.watchSignals();
      case Jobs.teamAbsenceSummary: return this.jobs.teamAbsenceSummary();
      default: this.logger.warn(`Unknown job ${job.name}`); return null;
    }
  }
}

@Processor(Queues.reports)
export class ReportsProcessor extends WorkerHost {
  constructor(private readonly exports: ReportExportService) { super(); }

  async process(job: Job<{ exportId: string }>): Promise<void> {
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    await this.exports.process(job.data.exportId, finalAttempt);
  }
}

@Processor(Queues.maintenance)
export class MaintenanceProcessor extends WorkerHost {
  constructor(private readonly maintenance: MaintenanceService) { super(); }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case Jobs.dataRetention: return this.maintenance.dataRetention();
      case Jobs.selfieCleanup: return this.maintenance.selfieCleanup();
      case Jobs.pingRetention: return this.maintenance.locationPingRetention();
      case Jobs.tokenCleanup: return this.maintenance.tokenCleanup();
      default: return null;
    }
  }
}

/** [P3] INT-02 webhook delivery, on its own queue so a slow receiver never delays attendance jobs. */
@Processor(Queues.integrations)
export class IntegrationsProcessor extends WorkerHost {
  constructor(private readonly webhooks: WebhookDeliveryService) { super(); }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case Jobs.webhookDelivery: return this.webhooks.deliver();
      default: throw new Error(`Unknown integrations job ${job.name}`);
    }
  }
}
