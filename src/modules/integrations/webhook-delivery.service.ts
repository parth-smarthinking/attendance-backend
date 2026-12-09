import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { hmacHex } from '../../common/utils/crypto';
import { encryptionKey, open } from '../../common/utils/secret-box';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { MAX_DELIVERY_ATTEMPTS } from './webhooks.service';

type Claimed = {
  id: string; event: string; payload: unknown; attempts: number; created_at: Date;
  url: string; secret_encrypted: Uint8Array; is_active: boolean;
};

const TIMEOUT_MS = 10_000;

/**
 * INT-02, worker side. Deliveries are queued by database triggers on punches, leave_requests and alerts
 * (migration phase3_integrations), in the same transaction as the event. Each run claims due deliveries and
 * POSTs them, signed:
 *   X-Webhook-Signature: sha256=HMAC_SHA256(secret, `${X-Webhook-Timestamp}.${body}`)
 * Retries after 1, 5 and 30 minutes, then the delivery is FAILED.
 */
@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(private readonly db: PrismaService, private readonly config: ConfigService<Env, true>) {}

  async deliver(limit = 50): Promise<number> {
    const claimed = await this.db.$queryRaw<Claimed[]>`
      UPDATE webhook_deliveries d SET attempts = d.attempts + 1, updated_at = now()
      FROM webhooks w
      WHERE w.id = d.webhook_id AND d.id IN (
        SELECT id FROM webhook_deliveries
        WHERE delivered_at IS NULL AND attempts < ${MAX_DELIVERY_ATTEMPTS}
          AND updated_at <= now() - CASE attempts WHEN 0 THEN interval '0' WHEN 1 THEN interval '1 minute'
                                                  WHEN 2 THEN interval '5 minutes' ELSE interval '30 minutes' END
        ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING d.id::text, d.event, d.payload, d.attempts, d.created_at, w.url, w.secret_encrypted, w.is_active`;
    for (const row of claimed) await this.send(row);
    return claimed.length;
  }

  private async send(row: Claimed) {
    if (!row.is_active) {
      await this.finish(row.id, { attempts: MAX_DELIVERY_ATTEMPTS, lastError: 'Webhook is turned off' });
      return;
    }
    let secret: string;
    try {
      secret = open(encryptionKey(this.config.get('DATA_ENCRYPTION_KEY', { infer: true })), row.secret_encrypted).toString('utf8');
    } catch {
      await this.finish(row.id, { attempts: MAX_DELIVERY_ATTEMPTS, lastError: 'Signing secret cannot be read (DATA_ENCRYPTION_KEY changed?)' });
      return;
    }
    const body = JSON.stringify({ id: row.id, event: row.event, created_at: row.created_at, data: row.payload });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    try {
      const res = await fetch(row.url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), body,
        headers: {
          'Content-Type': 'application/json', 'User-Agent': 'attendance-webhooks/1',
          'X-Webhook-Id': row.id, 'X-Webhook-Event': row.event, 'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Signature': 'sha256=' + hmacHex(secret, `${timestamp}.${body}`),
        },
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) await this.finish(row.id, { statusCode: res.status, deliveredAt: true });
      else await this.finish(row.id, { statusCode: res.status, lastError: `HTTP ${res.status}` });
    } catch (err) {
      const message = err instanceof Error ? (err.name === 'TimeoutError' ? `No answer within ${TIMEOUT_MS / 1000} s` : err.message) : String(err);
      await this.finish(row.id, { lastError: message.slice(0, 500) });
    }
  }

  private async finish(id: string, r: { statusCode?: number; lastError?: string; deliveredAt?: boolean; attempts?: number }) {
    await this.db.webhookDelivery.update({ where: { id }, data: {
      statusCode: r.statusCode ?? null, lastError: r.lastError ?? null, attempts: r.attempts,
      ...(r.deliveredAt && { deliveredAt: new Date() }),
    } });
    if (r.lastError) this.logger.warn({ deliveryId: id, error: r.lastError }, 'Webhook delivery failed');
  }
}
