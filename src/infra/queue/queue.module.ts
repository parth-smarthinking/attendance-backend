import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.validation';
import { Queues } from './queues';

/** Registers the BullMQ connection and queues. API process only enqueues; the worker process consumes. */
@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: { url: config.get('REDIS_URL', { infer: true }) },
        defaultJobOptions: { removeOnComplete: 200, removeOnFail: 500, attempts: 3, backoff: { type: 'exponential', delay: 10_000 } },
      }),
    }),
    BullModule.registerQueue({ name: Queues.attendance }, { name: Queues.reports }, { name: Queues.maintenance }, { name: Queues.integrations }, { name: Queues.hrms }),
  ],
  exports: [BullModule],
})
export class QueueModule {}
