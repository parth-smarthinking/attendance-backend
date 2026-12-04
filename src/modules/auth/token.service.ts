import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import type { UserRole } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AppException } from '../../common/errors/app.exception';
import type { AccessTokenClaims } from '../../common/types/auth-user';
import { opaqueToken, sha256Hex } from '../../common/utils/crypto';
import type { RequestMeta } from '../../common/utils/request';
import type { Env } from '../../config/env.validation';

export interface IssuedTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: 'Bearer';
}

interface SessionSubject {
  id: string;
  role: UserRole;
  tokenVersion: number;
}

/**
 * AUTH-05 / AUTH-07 / NFR-04.
 *  - Access token: RS256 JWT, 15 min, carries role, token_version, device id
 *    and session (family) id.
 *  - Refresh token: 256-bit opaque string, 30 days, stored only as SHA-256,
 *    rotated on every use. Presenting an already-rotated token is treated as
 *    theft: the whole family (that login session) is revoked.
 */
@Injectable()
export class TokenService {
  private readonly accessTtlS: number;
  private readonly refreshTtlMs: number;

  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.accessTtlS = config.get('ACCESS_TOKEN_TTL_S', { infer: true });
    this.refreshTtlMs = config.get('REFRESH_TOKEN_TTL_DAYS', { infer: true }) * 86_400_000;
  }

  /** New login: new session family. */
  async issueForLogin(
    user: SessionSubject,
    deviceId: string | null,
    meta: RequestMeta,
  ): Promise<IssuedTokens> {
    const familyId = randomUUID();
    const refresh = opaqueToken();
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256Hex(refresh),
        familyId,
        deviceId,
        expiresAt: new Date(Date.now() + this.refreshTtlMs),
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
      },
    });
    return this.bundle(user, deviceId, familyId, refresh);
  }

  /** POST /auth/refresh */
  async rotate(presented: string, meta: RequestMeta): Promise<IssuedTokens> {
    const hash = sha256Hex(presented);
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const current = await tx.refreshToken.findUnique({
        where: { tokenHash: hash },
        include: {
          user: { select: { id: true, role: true, status: true, tokenVersion: true, deletedAt: true } },
          device: { select: { deviceUid: true } },
        },
      });
      if (!current) return { error: 'UNKNOWN' as const };

      if (current.revokedAt) {
        // Re-use of a rotated token: someone else holds this chain.
        if (current.replacedById) {
          await tx.refreshToken.updateMany({
            where: { familyId: current.familyId, revokedAt: null },
            data: { revokedAt: now },
          });
          return { error: 'REUSED' as const, userId: current.userId };
        }
        return { error: 'REVOKED' as const };
      }
      if (current.expiresAt <= now) return { error: 'EXPIRED' as const };
      if (current.user.deletedAt) return { error: 'REVOKED' as const };
      if (current.user.status !== 'ACTIVE') return { error: 'INACTIVE' as const };
      if (current.deviceId && meta.deviceUid !== current.device?.deviceUid) {
        return { error: 'WRONG_DEVICE' as const };
      }

      const refresh = opaqueToken();
      // Conditional update: only one concurrent refresh can win the rotation.
      const claimed = await tx.refreshToken.updateMany({
        where: { id: current.id, revokedAt: null },
        data: { revokedAt: now },
      });
      if (claimed.count !== 1) return { error: 'REVOKED' as const };

      const next = await tx.refreshToken.create({
        data: {
          userId: current.userId,
          tokenHash: sha256Hex(refresh),
          familyId: current.familyId,
          deviceId: current.deviceId,
          expiresAt: new Date(now.getTime() + this.refreshTtlMs),
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
        },
      });
      await tx.refreshToken.update({ where: { id: current.id }, data: { replacedById: next.id } });
      return { ok: true as const, user: current.user, deviceId: current.deviceId, familyId: current.familyId, refresh };
    });

    if ('error' in result) {
      if (result.error === 'INACTIVE') throw new AppException('USER_INACTIVE', 'Your account is deactivated');
      throw new AppException('UNAUTHORIZED', 'Session expired, please log in again', {
        reason: result.error,
      });
    }
    return this.bundle(result.user, result.deviceId, result.familyId, result.refresh);
  }

  /** POST /auth/logout: revoke the presented token's whole session. */
  async revokeSession(presented: string, userId: string): Promise<boolean> {
    const token = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256Hex(presented) } });
    if (!token || token.userId !== userId) return false;
    await this.prisma.refreshToken.updateMany({
      where: { familyId: token.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return true;
  }

  /** Revoke every session of a user and kill live access tokens (AUTH-07). */
  async revokeAllForUser(userId: string, tx: Pick<PrismaService, 'refreshToken' | 'user'> = this.prisma) {
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } });
  }

  async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    try {
      const claims = await this.jwt.verifyAsync<AccessTokenClaims>(token, { algorithms: ['RS256'] });
      if (claims.typ !== 'access') throw new Error('wrong token type');
      return claims;
    } catch {
      throw new AppException('UNAUTHORIZED', 'Access token is missing, expired or invalid');
    }
  }

  private async bundle(
    user: SessionSubject,
    deviceId: string | null,
    familyId: string,
    refresh: string,
  ): Promise<IssuedTokens> {
    const claims: AccessTokenClaims = {
      sub: user.id,
      role: user.role,
      tv: user.tokenVersion,
      sid: familyId,
      typ: 'access',
      ...(deviceId ? { did: deviceId } : {}),
    };
    const access = await this.jwt.signAsync(claims, { expiresIn: this.accessTtlS });
    return { access_token: access, refresh_token: refresh, expires_in: this.accessTtlS, token_type: 'Bearer' };
  }
}
