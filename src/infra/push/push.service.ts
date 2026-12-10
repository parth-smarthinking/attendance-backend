import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../prisma/prisma.service';
import { Jobs, Queues } from '../queue/queues';
import { FcmSender } from './fcm.sender';

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

interface ExpoTicket {
  status: 'ok' | 'error';
  id?: string;
  details?: { error?: string };
}
export interface ExpoReceiptJob {
  tickets: { id: string; token: string }[];
}

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly provider: Env['PUSH_PROVIDER'];
  private readonly accessToken?: string;
  private readonly fcm?: FcmSender;
  readonly sent: PushMessage[] = [];

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    @InjectQueue(Queues.attendance) private readonly queue: Queue,
  ) {
    this.provider = config.get('PUSH_PROVIDER', { infer: true });
    this.accessToken = config.get('EXPO_ACCESS_TOKEN', { infer: true });
    if (this.provider === 'fcm') {
      this.fcm = new FcmSender(config.get('FIREBASE_SERVICE_ACCOUNT_PATH', { infer: true })!);
      this.logger.log(`Push notifications go through Firebase project ${this.fcm.projectId}`);
    }
  }

  /** Returns tokens whose messages need another send attempt. */
  async send(messages: PushMessage[]): Promise<Set<string>> {
    const retry = new Set<string>();
    if (this.provider === 'console') {
      if (process.env.NODE_ENV === 'test') this.sent.push(...messages);
      for (const m of messages) this.logger.log(`[push] ${m.title}: ${m.body}`);
      return retry;
    }
    if (this.fcm) {
      const outcomes = await this.fcm.send(messages);
      const dead = new Set<string>();
      for (const [i, outcome] of outcomes.entries()) {
        if (outcome === 'retry') retry.add(messages[i].to);
        if (outcome === 'drop') dead.add(messages[i].to);
      }
      // the app was uninstalled or the token was replaced: stop sending to it
      if (dead.size) await this.prisma.device.updateMany({ where: { pushToken: { in: [...dead] } }, data: { pushToken: null } });
      return retry;
    }

    for (let i = 0; i < messages.length; i += 100) {
      const batch = messages.slice(i, i + 100);
      let tickets: ExpoTicket[];
      try {
        tickets = (await this.request<{ data: ExpoTicket[] }>('send', batch.map((message) => ({ ...message, sound: 'default' })))).data;
        if (tickets.length !== batch.length) throw new Error('Expo returned an incomplete ticket response');
      } catch (err) {
        this.logger.warn({ err }, 'Expo push request failed');
        for (const message of batch) retry.add(message.to);
        continue;
      }

      const accepted: ExpoReceiptJob['tickets'] = [];
      for (const [index, ticket] of tickets.entries()) {
        const token = batch[index].to;
        if (ticket.status === 'ok' && ticket.id) accepted.push({ id: ticket.id, token });
        else if (ticket.details?.error === 'MessageRateExceeded') retry.add(token);
        else await this.handleError(ticket, token);
      }
      if (accepted.length) {
        try {
          await this.queue.add(Jobs.pushReceipts, { tickets: accepted }, { delay: 15 * 60_000 });
        } catch (err) {
          this.logger.error({ err }, 'Could not schedule the Expo receipt check');
        }
      }
    }
    return retry;
  }

  async checkReceipts({ tickets }: ExpoReceiptJob): Promise<void> {
    const { data } = await this.request<{ data: Record<string, ExpoTicket> }>('getReceipts', { ids: tickets.map(({ id }) => id) });
    let pending = false;
    for (const ticket of tickets) {
      const receipt = data[ticket.id];
      if (!receipt) pending = true;
      else if (receipt.status === 'error') await this.handleError(receipt, ticket.token);
    }
    if (pending) throw new Error('Expo is still preparing push receipts');
  }

  private async handleError(ticket: ExpoTicket, token: string) {
    const reason = ticket.details?.error ?? 'Unknown';
    if (reason === 'DeviceNotRegistered') {
      await this.prisma.device.updateMany({ where: { pushToken: token }, data: { pushToken: null } });
    } else {
      this.logger.warn({ reason }, 'Expo could not deliver a reminder');
    }
  }

  private async request<T>(endpoint: 'send' | 'getReceipts', body: unknown): Promise<T> {
    const response = await fetch(`https://exp.host/--/api/v2/push/${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        ...(this.accessToken && { authorization: `Bearer ${this.accessToken}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Expo push HTTP ${response.status}`);
    return response.json() as Promise<T>;
  }
}
