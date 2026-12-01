/**
 * Masking personal identifiers in responses (B-12). Detail views show only
 * the last characters; the full values come from a separate, audited
 * request (the client's KYC), for the screens that edit them.
 */

/** `*******8901`: all but the last `visible` characters hidden. */
export function maskTail(
  value: string | null | undefined,
  visible = 4,
): string | null {
  if (!value) return value ?? null;
  const tail = visible > 0 ? value.slice(-visible) : '';
  return `${'*'.repeat(Math.max(4, value.length - tail.length))}${tail}`;
}

/** Whether a value is a masked placeholder, e.g. sent back by an edit form. */
export function isMaskedValue(value: unknown): boolean {
  return typeof value === 'string' && /^\*{4,}[^*]{0,4}$/.test(value);
}

/**
 * A copy of `input` without the masked placeholders in `fields`, so a form
 * that sends a masked value back unchanged leaves the real one alone.
 */
export function withoutMasked<T extends object>(
  input: T,
  fields: readonly (keyof T)[],
): T {
  const copy = { ...input };
  for (const field of fields) {
    if (isMaskedValue(copy[field])) delete copy[field];
  }
  return copy;
}
