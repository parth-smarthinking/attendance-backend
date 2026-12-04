import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type UserRole } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { RequestMeta } from '../../common/utils/request';

export interface AuditEntry {
  actorId?: string | null;
  actorRole?: UserRole | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  meta?: Partial<RequestMeta>;
}

type Tx = Prisma.TransactionClient;

/**
 * AUD-01..03. Writes to the append-only audit_logs table. Pass a transaction
 * client when the audited change happens in a transaction so both commit or
 * neither does. Login events use `logSafe` so an audit failure never blocks a
 * login.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntry, tx: Tx = this.prisma): Promise<void> {
    await tx.auditLog.create({
      data: {
        actorId: entry.actorId ?? null,
        actorRole: entry.actorRole ?? null,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId ?? null,
        beforeData: toJson(entry.before),
        afterData: toJson(entry.after),
        reason: entry.reason ?? null,
        ipAddress: entry.meta?.ip ?? null,
        userAgent: entry.meta?.userAgent ?? null,
        requestId: entry.meta?.requestId ?? null,
      },
    });
  }

  async logSafe(entry: AuditEntry): Promise<void> {
    try {
      await this.log(entry);
    } catch (err) {
      this.logger.error({ err, action: entry.action }, 'Failed to write audit log');
    }
  }
}

/** Strip secrets and make the value JSON-safe (BigInt, Decimal, Date). */
function toJson(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (value === undefined || value === null) return Prisma.DbNull;
  return JSON.parse(
    JSON.stringify(value, (key, v) => {
      if (['passwordHash', 'password_hash', 'tokenHash', 'token_hash', 'embedding'].includes(key)) {
        return '[redacted]';
      }
      return typeof v === 'bigint' ? v.toString() : v;
    }),
  );
}
