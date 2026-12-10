import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppException } from '../../common/errors/app.exception';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { hashApiKey } from './api-clients.service';
import type { ApiScope } from './integrations.dto';

export interface ApiClientContext { id: string; name: string; createdBy: string | null; companyId: string }

const SCOPE_KEY = 'apiScope';
/** Route needs an active API key (X-Api-Key) carrying this scope. Use together with @Public(). */
export const RequireApiScope = (scope: ApiScope) => SetMetadata(SCOPE_KEY, scope);

/** INT-01: authenticates outside systems by X-Api-Key instead of a user token. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly db: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const scope = this.reflector.get<ApiScope | undefined>(SCOPE_KEY, context.getHandler());
    const req = context.switchToHttp().getRequest<Request & { apiClient?: ApiClientContext }>();
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !key) throw new AppException('UNAUTHORIZED', 'Missing X-Api-Key header');
    const client = await this.db.apiClient.findUnique({ where: { keyHash: hashApiKey(key) }, include: { company: { select: { isActive: true } } } });
    if (!client || !client.isActive || !client.company.isActive) throw new AppException('UNAUTHORIZED', 'Invalid or revoked API key');
    if (scope && !client.scopes.includes(scope)) throw new AppException('FORBIDDEN', `This API key does not have the ${scope} scope`);
    // last_used_at to the minute is enough for the Integrations page; avoids a write per request.
    if (!client.lastUsedAt || Date.now() - +client.lastUsedAt > 60_000) {
      await this.db.apiClient.update({ where: { id: client.id }, data: { lastUsedAt: new Date() } });
    }
    req.apiClient = { id: client.id, name: client.name, createdBy: client.createdBy, companyId: client.companyId };
    return true;
  }
}
