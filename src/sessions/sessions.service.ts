import {
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, SessionKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SESSION_LIMITS } from '../auth/token-config';

/** A session's last-request time is written at most this often. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * Sessions ended because the account can't be used any more answer with the
 * same code sign-in gives, so the FE can say why. Any other ending (sign
 * out, a new password, a changed desk, expiry, idleness) is a 401
 * `SESSION_EXPIRED`.
 */
const ENDED_BECAUSE: Record<string, { code: string; message: string }> = {
  BANK_OFFBOARDED: {
    code: 'ORG_OFFBOARDED',
    message:
      'Your organisation has been offboarded. Please contact the platform administrator.',
  },
  TENANT_SUSPENDED: {
    code: 'TENANT_SUSPENDED',
    message:
      'Your organisation is currently suspended. Please contact your platform administrator.',
  },
  USER_DISABLED: {
    code: 'USER_INACTIVE',
    message: 'Your account has been disabled. Please contact an administrator.',
  },
  MANAGER_SUSPENDED: {
    code: 'USER_INACTIVE',
    message: 'Your account has been disabled. Please contact an administrator.',
  },
  MANAGER_DEACTIVATED: {
    code: 'USER_INACTIVE',
    message: 'Your account has been disabled. Please contact an administrator.',
  },
};

export interface StartedSession {
  id: string;
  expiresAt: Date;
  expiresInSeconds: number;
  idleTimeoutSeconds: number;
}

/**
 * Signed-in sessions (AUTH-01). Every access token names its session
 * (`sid`), and JwtStrategy checks it on each request, so a session can be
 * ended on the server: signing out, a new password, a disabled account, a
 * suspended organisation, or a changed desk. Sessions also end after their
 * fixed length or when idle too long (decision D-18).
 */
@Injectable()
export class SessionsService {
  private readonly log = new Logger(SessionsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async start(args: {
    userId: string;
    roles: string[];
    kind?: SessionKind;
    warehouseId?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<StartedSession> {
    const desk = args.kind === 'DESK';
    const lengthSeconds = desk
      ? SESSION_LIMITS.deskSeconds
      : SESSION_LIMITS.personalSeconds;
    const staff = desk || args.roles.some((r) => r !== 'CLIENT');
    const idleTimeoutSeconds = staff
      ? SESSION_LIMITS.staffIdleSeconds
      : SESSION_LIMITS.clientIdleSeconds;
    const expiresAt = new Date(Date.now() + lengthSeconds * 1000);
    const session = await this.prisma.userSession.create({
      data: {
        userId: args.userId,
        kind: args.kind ?? 'STANDARD',
        warehouseId: args.warehouseId,
        expiresAt,
        idleTimeoutSeconds,
        ipAddress: args.ipAddress?.slice(0, 64),
        userAgent: args.userAgent?.slice(0, 256),
      },
      select: { id: true },
    });
    return {
      id: session.id,
      expiresAt,
      expiresInSeconds: lengthSeconds,
      idleTimeoutSeconds,
    };
  }

  /**
   * Refuses a token whose session was signed out or revoked, has passed its
   * end, or sat idle too long: 401 `SESSION_EXPIRED`, or 403 with the
   * sign-in code when the account can't be used any more (ENDED_BECAUSE).
   * Otherwise records the request as activity.
   */
  async assertActive(sessionId: string | undefined, userId: string) {
    const session = sessionId
      ? await this.prisma.userSession.findUnique({
          where: { id: sessionId },
          select: {
            userId: true,
            revokedAt: true,
            revokedReason: true,
            expiresAt: true,
            lastSeenAt: true,
            idleTimeoutSeconds: true,
          },
        })
      : null;
    const now = Date.now();
    const idleMs = session ? now - session.lastSeenAt.getTime() : 0;
    if (
      !session ||
      session.userId !== userId ||
      session.revokedAt ||
      session.expiresAt.getTime() <= now ||
      idleMs > session.idleTimeoutSeconds * 1000
    ) {
      const because =
        session?.userId === userId && session.revokedReason
          ? ENDED_BECAUSE[session.revokedReason]
          : undefined;
      if (because) throw new ForbiddenException(because);
      throw new UnauthorizedException({
        code: 'SESSION_EXPIRED',
        message: 'Your session has ended. Please sign in again.',
      });
    }
    if (idleMs > TOUCH_INTERVAL_MS) {
      void this.prisma.userSession
        .update({
          where: { id: sessionId },
          data: { lastSeenAt: new Date(now) },
        })
        .catch((err: Error) =>
          this.log.warn(`Could not record session activity: ${err.message}`),
        );
    }
  }

  /** Ends one session: signing out. */
  async end(sessionId: string, reason = 'SIGNED_OUT'): Promise<void> {
    await this.prisma.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  /**
   * Ends every live session of the given users, except `keep` (the one
   * that asked, for a password change). Pass `tx` to make it part of the
   * change that causes it.
   */
  endAllFor(
    userIds: string[],
    reason: string,
    opts: { keep?: string; tx?: Prisma.TransactionClient } = {},
  ) {
    const db = opts.tx ?? this.prisma;
    return db.userSession.updateMany({
      where: {
        userId: { in: userIds },
        revokedAt: null,
        ...(opts.keep ? { id: { not: opts.keep } } : {}),
      },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  /** Ends the desk sessions at a warehouse: its desk password changed. */
  endDeskSessions(warehouseId: string, reason: string) {
    return this.prisma.userSession.updateMany({
      where: { warehouseId, kind: 'DESK', revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }
}

/**
 * Ends the desk sessions at these warehouses inside `tx`: their roster
 * changed, so whoever is signed in at the desk signs in again.
 */
export function endDeskSessionsIn(
  tx: Prisma.TransactionClient,
  warehouseIds: string[],
  reason: string,
) {
  return tx.userSession.updateMany({
    where: { warehouseId: { in: warehouseIds }, kind: 'DESK', revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
}
