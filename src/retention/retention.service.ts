import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

/** Kept this long after they stop working, for investigations. */
const KEEP_DAYS = 30;

/**
 * Deletes security records that no longer do anything (R-68): one-time
 * codes, password links and sessions, KEEP_DAYS after they expired, were
 * used or were revoked. Each delete is idempotent, so running on several
 * instances, or twice, is harmless.
 *
 * Notifications and identity-lookup audits are kept: how long to keep them
 * is a data-retention decision, not a clean-up.
 */
@Injectable()
export class RetentionService {
  private readonly log = new Logger(RetentionService.name);

  constructor(private readonly prisma: PrismaService) {}

  // 02:00 UTC, 03:00 in Lagos.
  @Cron('0 2 * * *')
  async purge(): Promise<{ codes: number; links: number; sessions: number }> {
    const before = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000);
    try {
      const [codes, links, sessions] = await Promise.all([
        this.prisma.transactionOtp.deleteMany({
          where: {
            OR: [{ expiresAt: { lt: before } }, { usedAt: { lt: before } }],
          },
        }),
        this.prisma.passwordResetToken.deleteMany({
          where: {
            OR: [{ expiresAt: { lt: before } }, { usedAt: { lt: before } }],
          },
        }),
        this.prisma.userSession.deleteMany({
          where: {
            OR: [{ expiresAt: { lt: before } }, { revokedAt: { lt: before } }],
          },
        }),
      ]);
      const result = {
        codes: codes.count,
        links: links.count,
        sessions: sessions.count,
      };
      this.log.log(
        `Purged ${result.codes} code(s), ${result.links} link(s), ${result.sessions} session(s)`,
      );
      return result;
    } catch (err) {
      this.log.error('Retention purge failed', err as Error);
      return { codes: 0, links: 0, sessions: 0 };
    }
  }
}
