import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type Tx = Prisma.TransactionClient;

/**
 * Postgres serialization failure (40001) or deadlock (40P01) — safe to retry
 * the whole transaction. The pg driver adapter surfaces these as wrapped
 * Prisma errors, so we match on the code/message defensively.
 *
 * Also retried: two transactions racing to write the same ledger
 * idempotency key. The loser's retry finds the winner's event and replays
 * it instead of failing.
 */
function isRetryableTxError(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    // P2034 is how the pg driver adapter reports a serialization failure
    // or deadlock ("Transaction failed due to a write conflict or a
    // deadlock. Please retry your transaction").
    if (e.code === 'P2034') return true;
    if (e.code === 'P2002') {
      return JSON.stringify(e.meta ?? {}).includes('idempotency');
    }
  }
  const s = JSON.stringify(
    e instanceof Error ? { m: e.message, ...(e as any) } : e,
  ).toLowerCase();
  return (
    s.includes('40001') ||
    s.includes('40p01') ||
    s.includes('could not serialize') ||
    s.includes('deadlock detected')
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` in a SERIALIZABLE transaction, retrying (with small backoff) on
 * serialization/deadlock failures. This is the correctness guarantee behind
 * every ledger mutation; the explicit row lock (see lockReceiptForUpdate)
 * makes contention fail fast instead of retry-storming.
 *
 * `fn` may run more than once, so it must only touch the database: send
 * notifications and emails after this resolves.
 */
export async function withSerializableTx<T>(
  prisma: PrismaService,
  fn: (tx: Tx) => Promise<T>,
  opts: { retries?: number; timeoutMs?: number } = {},
): Promise<T> {
  const retries = opts.retries ?? 5;
  let attempt = 0;
  for (;;) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: opts.timeoutMs ?? 15_000,
        maxWait: 5_000,
      });
    } catch (e) {
      if (attempt < retries && isRetryableTxError(e)) {
        attempt += 1;
        // Growing, jittered backoff so racing transactions spread out:
        // ~40, 80, 160, 320, 640 ms plus up to 50 ms of noise.
        await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 50));
        continue;
      }
      throw e;
    }
  }
}

/**
 * A business state change and its ledger work, all or nothing.
 *
 * `move` is a conditional `updateMany` (e.g. `where: { id, status:
 * 'PENDING' }`) that claims the row. If it doesn't move exactly one row,
 * someone else changed the record first: `onConflict()` is thrown and
 * nothing is written. Otherwise `work` runs in the same serializable
 * transaction, so the status and the goods can never disagree.
 *
 * Lock order is always business row first, then receipt leaves (inside the
 * ledger), which keeps concurrent transitions from deadlocking.
 */
export async function withTransition<T>(
  prisma: PrismaService,
  move: (tx: Tx) => Promise<{ count: number }>,
  onConflict: () => Error,
  work: (tx: Tx) => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  return withSerializableTx(
    prisma,
    async (tx) => {
      const { count } = await move(tx);
      if (count !== 1) throw onConflict();
      return work(tx);
    },
    opts,
  );
}

const LOCKABLE_TABLES = ['liens', 'pledges', 'release_requests'] as const;

/** Row locks on several rows of one table, in id order (deadlock-free). */
export async function lockRows(
  tx: Tx,
  table: (typeof LOCKABLE_TABLES)[number],
  ids: string[],
): Promise<void> {
  if (!LOCKABLE_TABLES.includes(table))
    throw new Error(`Not lockable: ${table}`);
  if (ids.length === 0) return;
  await tx.$queryRawUnsafe(
    `SELECT id FROM ${table} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
    [...new Set(ids)],
  );
}

/**
 * Pessimistic row lock on a single receipt within `tx`. Returns the locked
 * row id, or null if it does not exist (or wrong tenant). Prisma has no
 * native FOR UPDATE, so this is a raw statement; callers re-read via Prisma.
 */
export async function lockReceiptForUpdate(
  tx: Tx,
  id: string,
  tenantId: string,
): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
    'SELECT id FROM receipts WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
    id,
    tenantId,
  );
  return rows.length > 0;
}

/**
 * Receipt-number helpers. Children get the next free `-A/-B/.../-AA` suffix
 * under their lineage base (mirrors the pre-refactor scheme; the Phase 1
 * backfill used the distinct `-RCN` suffix so there is no collision).
 */
export function baseReceiptNumber(parentNumber: string): string {
  return parentNumber.replace(/-[A-Z]+$/, '');
}

export function nextSuffix(existing: string[]): string {
  if (existing.length === 0) return 'A';
  const sorted = [...existing].sort((a, b) =>
    a.length === b.length ? a.localeCompare(b) : a.length - b.length,
  );
  const last = sorted[sorted.length - 1];
  if (last.length === 1 && last !== 'Z') {
    return String.fromCharCode(last.charCodeAt(0) + 1);
  }
  if (last === 'Z') return 'AA';
  const chars = last.split('');
  for (let i = chars.length - 1; i >= 0; i--) {
    if (chars[i] !== 'Z') {
      chars[i] = String.fromCharCode(chars[i].charCodeAt(0) + 1);
      return chars.join('');
    }
    chars[i] = 'A';
  }
  return 'A' + chars.join('');
}

/**
 * The number base for a tree's children, and the suffixes already used
 * under it. The base is the root receipt's own number: deriving it by
 * stripping letters from the parent's number fails when a root's random
 * part is all letters (P2-13). Siblings are found through the indexed
 * `rootReceiptId`, within one tree, instead of a prefix scan over every
 * tenant's receipts that made unrelated splits conflict (B-17).
 */
export async function childNumbering(
  tx: Tx,
  rootReceiptId: string,
): Promise<{ base: string; taken: string[] }> {
  const root = await tx.receipt.findUniqueOrThrow({
    where: { id: rootReceiptId },
    select: { receiptNumber: true },
  });
  const base = root.receiptNumber;
  const rows = await tx.receipt.findMany({
    where: { rootReceiptId, receiptNumber: { startsWith: `${base}-` } },
    select: { receiptNumber: true },
  });
  const taken = rows
    .map((r) => r.receiptNumber.slice(base.length + 1))
    .filter((s) => /^[A-Z]+$/.test(s));
  return { base, taken };
}
