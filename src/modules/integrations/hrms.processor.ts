import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { Jobs, Queues } from '../../infra/queue/queues';
import { HrmsSyncService } from './hrms-sync.service';

/**
 * INT-03 nightly inbox sync. Scheduled by the worker (01:30) but consumed here, in the API process, because the
 * sync uses the user-management services (token revocation on deactivation). BullMQ runs each job once even with
 * several API instances.
 */
@Processor(Queues.hrms)
export class HrmsProcessor extends WorkerHost {
  constructor(private readonly sync: HrmsSyncService) { super(); }

  async process(job: Job): Promise<unknown> {
    if (job.name !== Jobs.hrmsSync) throw new Error(`Unknown hrms job ${job.name}`);
    return this.sync.processInbox();
  }
}
