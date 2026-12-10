import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppException } from '../errors/app.exception';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { TokenService } from '../../modules/auth/token.service';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { AuthUser } from '../types/auth-user';

const VALIDATE_DEVICE_IN_HANDLER = Symbol('validate-device-in-handler');

/** A punch must record device failures through the same path as other business rejections. */
export const ValidateDeviceInHandler = () => SetMetadata(VALIDATE_DEVICE_IN_HANDLER, true);

/**
 * Global guard. Checks, in this order (BRD 5.1 step 1, AUTH-07, DEV-07):
 *   1. Bearer token present and a valid RS256 access token
 *   2. user exists, not soft-deleted, token_version matches (else UNAUTHORIZED)
 *   3. user ACTIVE (else USER_INACTIVE)
 *   4. mobile tokens: X-Device-Id matches the device the token was issued to
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new AppException('UNAUTHORIZED', 'Missing access token');
    }

    const claims = await this.tokens.verifyAccessToken(header.slice(7));

    const user = await this.prisma.user.findUnique({
      where: { id: claims.sub },
      select: { id: true, role: true, status: true, tokenVersion: true, deletedAt: true, companyId: true, company: { select: { isActive: true } } },
    });
    if (!user || user.deletedAt || user.tokenVersion !== claims.tv) {
      throw new AppException('UNAUTHORIZED', 'Session is no longer valid, please log in again');
    }
    if (user.status !== 'ACTIVE' || !user.company.isActive) {
      throw new AppException('USER_INACTIVE', user.company.isActive ? 'Your account is deactivated' : 'Your company account is deactivated');
    }

    if (claims.did && !this.reflector.get(VALIDATE_DEVICE_IN_HANDLER, context.getHandler())) {
      const device = await this.prisma.device.findUnique({
        where: { id: claims.did },
        select: { deviceUid: true },
      });
      const sent = req.headers['x-device-id'];
      if (!device || typeof sent !== 'string' || sent !== device.deviceUid) {
        throw new AppException('UNAUTHORIZED', 'Token does not belong to this device');
      }
    }

    req.user = { id: user.id, role: user.role, companyId: user.companyId, deviceId: claims.did ?? null, sessionId: claims.sid };
    return true;
  }
}
