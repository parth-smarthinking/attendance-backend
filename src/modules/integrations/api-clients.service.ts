import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ApiClient } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { sha256Hex } from '../../common/utils/crypto';
import type { RequestMeta } from '../../common/utils/request';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { CreateApiClientDto, UpdateApiClientDto } from './integrations.dto';

/** Keys look like `wtk_<43 url-safe chars>`; only their SHA-256 is stored. */
const PREFIX = 'wtk_';
export const hashApiKey = (key: string) => sha256Hex(key);

const toDto = (c: ApiClient) => ({
  id: c.id, name: c.name, key_prefix: c.keyPrefix, scopes: c.scopes,
  last_used_at: c.lastUsedAt, is_active: c.isActive, status: c.isActive ? 'ACTIVE' : 'REVOKED', created_at: c.createdAt,
});

/** INT-01 / BRD 10.3: API keys for outside systems (payroll). The key is returned once, at creation. */
@Injectable()
export class ApiClientsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService) {}

  async list(actor: AuthUser) {
    const rows = await this.db.apiClient.findMany({ where: { companyId: actor.companyId }, orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }] });
    return { data: rows.map(toDto) };
  }

  async create(dto: CreateApiClientDto, actor: AuthUser, meta: RequestMeta) {
    const key = PREFIX + randomBytes(32).toString('base64url');
    return this.db.$transaction(async (tx) => {
      const row = await tx.apiClient.create({ data: {
        name: dto.name.trim(), keyPrefix: key.slice(0, 12), keyHash: hashApiKey(key),
        scopes: dto.scopes ?? ['payroll:read'], createdBy: actor.id, companyId: actor.companyId,
      } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'api_client', entityId: row.id, after: toDto(row), meta }, tx);
      // Shown once: only the hash is kept.
      return { ...toDto(row), key };
    });
  }

  async update(id: string, dto: UpdateApiClientDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.db.apiClient.findFirst({ where: { id, companyId: actor.companyId } });
    if (!before) throw new AppException('NOT_FOUND', 'API key not found');
    return this.db.$transaction(async (tx) => {
      const row = await tx.apiClient.update({ where: { id }, data: { name: dto.name?.trim(), isActive: dto.is_active } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'api_client', entityId: id, before: toDto(before), after: toDto(row), meta }, tx);
      return toDto(row);
    });
  }
}
