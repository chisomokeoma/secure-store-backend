import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';

import { Pool } from 'pg';
import '../load-env';

/**
 * Credential columns that must never leave the server. Prisma drops them from
 * every query result — including rows reached through `include` — unless a
 * query opts back in with `omit: { <field>: false }` or an explicit `select`.
 * Only the code that verifies a credential should ever opt in.
 *
 * Caveat: queries on an interactive-transaction client are typed without
 * this omit (Prisma types the callback's client with default options), so
 * the compiler won't flag a transaction that reads one of these fields
 * without opting in. At runtime the field is simply absent.
 */
export const SECRET_FIELD_OMIT = {
  user: { password: true, transactionPinHash: true },
  warehouse: { passwordHash: true },
  transactionOtp: { codeHash: true },
  passwordResetToken: { tokenHash: true },
  refreshToken: { tokenHash: true },
} as const satisfies Prisma.GlobalOmitConfig;

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : NaN; // blank is unset, not 0
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * The connection pool (B-16). Without limits a slow database makes every
 * request wait forever for a connection; with them a request waits at most
 * DB_POOL_CONNECT_TIMEOUT_MS and then answers 503 SERVICE_BUSY.
 *
 * A statement timeout belongs on the database role (`ALTER ROLE … SET
 * statement_timeout = '30s'`, and `idle_in_transaction_session_timeout`):
 * that works through Neon's pooler, which may refuse it as a connection
 * option.
 */
function buildPool(): Pool {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: intEnv('DB_POOL_MAX', 10),
    // 15 s leaves room for a Neon database waking from sleep.
    connectionTimeoutMillis: intEnv('DB_POOL_CONNECT_TIMEOUT_MS', 15_000),
    idleTimeoutMillis: intEnv('DB_POOL_IDLE_TIMEOUT_MS', 30_000),
    maxLifetimeSeconds: intEnv('DB_POOL_MAX_LIFETIME_S', 1_800),
  });
  // An idle connection the server drops emits 'error' on the pool; with no
  // listener that would end the process.
  pool.on('error', (err) =>
    new Logger('Database').error(`Idle connection failed: ${err.message}`),
  );
  return pool;
}

function buildClientOptions() {
  const pool = buildPool();
  return {
    // The adapter leaves a pool it was handed open on $disconnect unless
    // told otherwise; shutdown should close it (OPS-07).
    adapter: new PrismaPg(pool, { disposeExternalPool: true }),
    omit: SECRET_FIELD_OMIT,
  } satisfies Prisma.PrismaClientOptions;
}

type AppClientOptions = ReturnType<typeof buildClientOptions>;

@Injectable()
export class PrismaService
  extends PrismaClient<AppClientOptions>
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super(buildClientOptions());
  }

  async onModuleInit() {
    await this.$connect();
  }

  /** On shutdown (enableShutdownHooks) or app.close(): close the pool. */
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
