import type { UserRole } from '../../generated/prisma/client';

/** What JwtStrategy puts on `req.user` after a valid access token. */
export interface AuthUser {
  id: string;
  role: UserRole;
  /** [P3] ORG-01 the person's company: every query is limited to it */
  companyId: string;
  /** devices.id the token was issued to (mobile), null for web sessions */
  deviceId: string | null;
  /** refresh-token family of this session */
  sessionId: string;
}

/** Claims inside the RS256 access token. */
export interface AccessTokenClaims {
  sub: string;
  role: UserRole;
  /** users.token_version at issue time; bumped to kill live tokens */
  tv: number;
  /** devices.id (mobile only) */
  did?: string;
  /** refresh-token family id */
  sid: string;
  typ: 'access';
  exp?: number;
}
