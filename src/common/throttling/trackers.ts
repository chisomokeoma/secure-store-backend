import { JwtService } from '@nestjs/jwt';
import { ACCESS_TOKEN_TYP, accessTokenSecret } from '../../auth/token-config';

/**
 * Who a rate limit counts against. The global guard runs before
 * JwtAuthGuard, so a signed-in caller is identified here by verifying the
 * bearer token: an unverified `sub` would let anyone spend someone else's
 * allowance.
 */
interface Req {
  ip?: string;
  headers?: Record<string, unknown>;
  body?: Record<string, unknown>;
  params?: Record<string, unknown>;
}

let jwt: JwtService | undefined;

function verifiedUserId(req: Req): string | undefined {
  const header: unknown = req.headers?.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return;
  try {
    jwt ??= new JwtService({
      secret: accessTokenSecret(),
      verifyOptions: { algorithms: ['HS256'] },
    });
    const payload = jwt.verify<{ sub?: unknown; typ?: unknown }>(
      header.slice(7),
    );
    return payload.typ === ACCESS_TOKEN_TYP && typeof payload.sub === 'string'
      ? payload.sub
      : undefined;
  } catch {
    return undefined;
  }
}

const byIp = (req: Req) => `ip:${req.ip}`;

/** The account a sign-in or reset names (`email` in the body). */
export function byBodyEmail(req: Req): string {
  const email: unknown = req.body?.email;
  return typeof email === 'string' && email.trim()
    ? `email:${email.trim().toLowerCase()}`
    : byIp(req);
}

/** The signed-in user. */
export function byUser(req: Req): string {
  const id = verifiedUserId(req);
  return id ? `user:${id}` : byIp(req);
}

/**
 * The signed-in user, for one purpose and target: a code for a withdrawal
 * and a code for changing the password are counted apart, as are codes a
 * manager requests for two different clients.
 */
export function byUserAndPurpose(req: Req): string {
  const purpose: unknown = req.body?.purpose ?? req.body?.context;
  const target: unknown = req.params?.id;
  return [
    byUser(req),
    typeof purpose === 'string' ? purpose : '-',
    typeof target === 'string' ? target : '-',
  ].join(':');
}
