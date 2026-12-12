import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { SettingsService } from '../modules/settings/settings.service';
import { Jobs, Queues } from '../infra/queue/queues';

/** Registers the repeatable jobs of BRD 7.9 (idempotent: the scheduler id is the identity, so restarts do not duplicate). */
@Injectable()
export class SchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    @InjectQueue(Queues.attendance) private readonly attendance: Queue,
    @InjectQueue(Queues.maintenance) private readonly maintenance: Queue,
    @InjectQueue(Queues.integrations) private readonly integrations: Queue,
    @InjectQueue(Queues.hrms) private readonly hrms: Queue,
    private readonly settings: SettingsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const tz = await this.settings.get('timezone');
    const every5 = { every: 5 * 60_000 };
    await this.attendance.upsertJobScheduler(Jobs.alertDelivery, { every: 60_000 }, { name: Jobs.alertDelivery });
    await this.attendance.upsertJobScheduler(Jobs.autoCheckout, every5, { name: Jobs.autoCheckout });
    await this.attendance.upsertJobScheduler(Jobs.shiftReminder, every5, { name: Jobs.shiftReminder });
    await this.attendance.upsertJobScheduler(Jobs.missedCheckoutReminder, every5, { name: Jobs.missedCheckoutReminder });
    await this.attendance.upsertJobScheduler(Jobs.signalWatch, every5, { name: Jobs.signalWatch });
    await this.attendance.upsertJobScheduler(Jobs.teamAbsenceSummary, { pattern: '0 9 * * *', tz }, { name: Jobs.teamAbsenceSummary }); // 09:00
    await this.attendance.upsertJobScheduler(Jobs.dailyClose, { pattern: '30 * * * *', tz }, { name: Jobs.dailyClose }); // 00:30 close and hourly catch-up for night shifts
    await this.maintenance.upsertJobScheduler(Jobs.selfieCleanup, { pattern: '0 2 * * *', tz }, { name: Jobs.selfieCleanup }); // 02:00
    await this.maintenance.upsertJobScheduler(Jobs.dataRetention, { pattern: '0 3 * * *', tz }, { name: Jobs.dataRetention });
    await this.maintenance.upsertJobScheduler(Jobs.pingRetention, { pattern: '15 3 * * *', tz }, { name: Jobs.pingRetention });
    await this.maintenance.upsertJobScheduler(Jobs.tokenCleanup, { pattern: '30 3 * * *', tz }, { name: Jobs.tokenCleanup });
    await this.integrations.upsertJobScheduler(Jobs.webhookDelivery, { every: 30_000 }, { name: Jobs.webhookDelivery, opts: { attempts: 1 } });
    await this.hrms.upsertJobScheduler(Jobs.hrmsSync, { pattern: '30 1 * * *', tz }, { name: Jobs.hrmsSync, opts: { attempts: 1 } }); // 01:30, runs in the API process
    this.logger.log(`Scheduled repeatable jobs (timezone ${tz})`);
  }
}
