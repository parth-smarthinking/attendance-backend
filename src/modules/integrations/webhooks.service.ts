import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { Prisma, type Webhook } from '../../generated/prisma/client';
import { pageOf, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { encryptionKey, seal } from '../../common/utils/secret-box';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { CreateWebhookDto, DeliveriesQuery, UpdateWebhookDto } from './integrations.dto';

/** First try plus 3 retries (INT-02). */
export const MAX_DELIVERY_ATTEMPTS = 4;

type Stats = { webhook_id: string; last_delivery_at: Date | null; last_status: string | null; failures: number; pending: number };

const deliveryStatus = (d: { deliveredAt: Date | null; attempts: number }) =>
  d.deliveredAt ? 'DELIVERED' : d.attempts >= MAX_DELIVERY_ATTEMPTS ? 'FAILED' : 'PENDING';

const toDto = (w: Webhook, s?: Stats) => ({
  id: w.id, url: w.url, events: w.events, is_active: w.isActive, status: w.isActive ? 'ACTIVE' : 'DISABLED',
  last_delivery_at: s?.last_delivery_at ?? null, last_delivery_status: s?.last_status ?? null,
  failures: s?.failures ?? 0, pending: s?.pending ?? 0, created_at: w.createdAt,
});

/** INT-02 / BRD 10.3: outgoing webhooks. The signing secret is returned once (on create or rotate) and stored encrypted. */
@Injectable()
export class WebhooksService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly config: ConfigService<Env, true>) {}

  async list(actor: AuthUser) {
    const rows = await this.db.webhook.findMany({ where: { companyId: actor.companyId }, orderBy: { createdAt: 'desc' } });
    const stats = await this.stats(rows.map((w) => w.id));
    return { data: rows.map((w) => toDto(w, stats.get(w.id))) };
  }

  async create(dto: CreateWebhookDto, actor: AuthUser, meta: RequestMeta) {
    const url = this.checkUrl(dto.url);
    const secret = this.newSecret();
    return this.db.$transaction(async (tx) => {
      const row = await tx.webhook.create({ data: { url, events: dto.events, secretEncrypted: this.sealSecret(secret), companyId: actor.companyId } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'webhook', entityId: row.id, after: toDto(row), meta }, tx);
      return { ...toDto(row), secret };
    });
  }

  async update(id: string, dto: UpdateWebhookDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.find(id, actor);
    const secret = dto.rotate_secret ? this.newSecret() : undefined;
    return this.db.$transaction(async (tx) => {
      const row = await tx.webhook.update({ where: { id }, data: {
        url: dto.url ? this.checkUrl(dto.url) : undefined, events: dto.events, isActive: dto.is_active,
        secretEncrypted: secret ? this.sealSecret(secret) : undefined,
      } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'webhook', entityId: id,
        before: toDto(before), after: { ...toDto(row), secret_rotated: !!secret }, meta }, tx);
      const stats = await this.stats([id]);
      return { ...toDto(row, stats.get(id)), ...(secret && { secret }) };
    });
  }

  async deliveries(id: string, q: DeliveriesQuery, actor: AuthUser) {
    await this.find(id, actor);
    const where: Prisma.WebhookDeliveryWhereInput = {
      webhookId: id,
      ...(q.status === 'DELIVERED' && { deliveredAt: { not: null } }),
      ...(q.status === 'FAILED' && { deliveredAt: null, attempts: { gte: MAX_DELIVERY_ATTEMPTS } }),
      ...(q.status === 'PENDING' && { deliveredAt: null, attempts: { lt: MAX_DELIVERY_ATTEMPTS } }),
    };
    const [rows, total] = await Promise.all([
      this.db.webhookDelivery.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...skipTake(q) }),
      this.db.webhookDelivery.count({ where }),
    ]);
    return pageOf(rows.map((d) => ({
      id: d.id, event: d.event, status: deliveryStatus(d), attempts: d.attempts, status_code: d.statusCode,
      last_error: d.lastError, delivered_at: d.deliveredAt, created_at: d.createdAt, payload: d.payload,
    })), total, q);
  }

  private async find(id: string, actor: AuthUser) {
    const row = await this.db.webhook.findFirst({ where: { id, companyId: actor.companyId } });
    if (!row) throw new AppException('NOT_FOUND', 'Webhook not found');
    return row;
  }

  private async stats(ids: string[]): Promise<Map<string, Stats>> {
    if (!ids.length) return new Map();
    const rows = await this.db.$queryRaw<Stats[]>`
      SELECT webhook_id::text,
        max(COALESCE(delivered_at, CASE WHEN attempts > 0 THEN updated_at END)) AS last_delivery_at,
        (array_agg(CASE WHEN delivered_at IS NOT NULL THEN 'DELIVERED' WHEN attempts >= ${MAX_DELIVERY_ATTEMPTS} THEN 'FAILED' ELSE 'PENDING' END
           ORDER BY COALESCE(delivered_at, updated_at) DESC) FILTER (WHERE attempts > 0))[1] AS last_status,
        count(*) FILTER (WHERE delivered_at IS NULL AND attempts >= ${MAX_DELIVERY_ATTEMPTS})::int AS failures,
        count(*) FILTER (WHERE delivered_at IS NULL AND attempts < ${MAX_DELIVERY_ATTEMPTS})::int AS pending
      FROM webhook_deliveries WHERE webhook_id = ANY(${ids}::uuid[]) GROUP BY webhook_id`;
    return new Map(rows.map((r) => [r.webhook_id, r]));
  }

  /** Plain http only outside production; webhooks carry employee data. */
  private checkUrl(url: string) {
    if (this.config.get('NODE_ENV', { infer: true }) === 'production' && !url.startsWith('https://')) {
      throw new AppException('VALIDATION_ERROR', 'Webhook URLs must use https', { fields: ['url'] });
    }
    return url;
  }

  private newSecret() { return 'whsec_' + randomBytes(32).toString('base64url'); }

  private sealSecret(secret: string) {
    const key = this.config.get('DATA_ENCRYPTION_KEY', { infer: true });
    if (!key) throw new AppException('SERVICE_UNAVAILABLE', 'Webhooks need DATA_ENCRYPTION_KEY to be configured on the server');
    return new Uint8Array(seal(encryptionKey(key), Buffer.from(secret, 'utf8')));
  }
}
