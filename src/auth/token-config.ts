import { createHmac } from 'node:crypto';

/** `typ` claim carried by every token that may authenticate an API call. */
export const ACCESS_TOKEN_TYP = 'access';

export const ACCESS_TOKEN_TTL = '24h';

/**
 * Session lengths (AUTH-01, decision D-18). A session ends at the first
 * of: its fixed length, this long without a request, a sign-out, or a
 * revocation (a new password, a disabled account).
 */
export const SESSION_LIMITS = {
  /** A personal sign-in lasts a day at most. */
  personalSeconds: 24 * 60 * 60,
  /** A desk session lasts one shift. */
  deskSeconds: 10 * 60 * 60,
  /** Desks, banks and admins are signed out after 15 idle minutes. */
  staffIdleSeconds: 15 * 60,
  /** Clients after 30. */
  clientIdleSeconds: 30 * 60,
} as const;

/** Shorter secrets get a startup warning (OPS-03). */
export const MIN_JWT_SECRET_LENGTH = 32;

/**
 * Secret that signs access tokens. There is deliberately no fallback: without
 * a strong secret anyone could mint a token for any user, role or tenant.
 */
export function accessTokenSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret?.trim()) throw new Error('JWT_SECRET must be set.');
  return secret;
}

/**
 * Secret for the short-lived warehouse sign-in step tokens (change-password
 * and select-manager). Derived from JWT_SECRET but different from it, so a
 * step token can never pass as an access token.
 */
export function warehouseStepTokenSecret(): string {
  return createHmac('sha256', accessTokenSecret())
    .update('securestore:warehouse-step-token')
    .digest('hex');
}

/** What JwtStrategy accepts. */
export interface AccessTokenPayload {
  typ?: string;
  sub?: string;
  /** The session this token belongs to (AUTH-01). */
  sid?: string;
  email?: string;
  roles?: string[];
  tenantId?: string;
  warehouseId?: string;
}
