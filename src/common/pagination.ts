/**
 * Paging and search for list routes (R-09, R-17). Query strings arrive as
 * text: a missing, non-numeric or out-of-range value falls back to the
 * default instead of reaching Prisma as NaN or a negative `take`.
 */
export const MAX_PAGE_SIZE = 100;

function int(value: unknown, fallback: number): number {
  const n =
    typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function pageParams(
  page: unknown,
  limit: unknown,
  defaultLimit = 20,
): { page: number; limit: number; skip: number } {
  const p = Math.max(1, int(page, 1));
  const l = Math.min(MAX_PAGE_SIZE, Math.max(1, int(limit, defaultLimit)));
  return { page: p, limit: l, skip: (p - 1) * l };
}

/** The words of a search box, at most 5 of 50 characters; none if empty. */
export function searchWords(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .map((w) => w.slice(0, 50));
}

/** Case-insensitive "contains" for Prisma. */
export const contains = (word: string) => ({
  contains: word,
  mode: 'insensitive' as const,
});
