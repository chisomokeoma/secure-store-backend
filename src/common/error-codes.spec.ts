import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * docs/api-error-codes.md is a contract with the frontend: it branches on
 * `code` and shows its own copy for each one. This keeps the list and the
 * backend in step: every code the backend can emit must be listed there,
 * and every listed code must still be emitted. Renaming or dropping a code
 * therefore fails here until the doc (and its changelog) says so.
 */
const SRC = join(__dirname, '..');
const DOC = join(__dirname, '..', '..', 'docs', 'api-error-codes.md');
const CODE = /'([A-Z][A-Z0-9]*_[A-Z0-9_]+)'/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return full.includes(join('reference', 'data')) ? [] : sourceFiles(full);
    }
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [full] : [];
  });
}

/** code → a file that emits it. */
function emittedCodes(): Map<string, string> {
  const security = readFileSync(
    join(SRC, 'security', 'security.service.ts'),
    'utf8',
  );
  const secErrBlock =
    /export const SEC_ERR = \{([\s\S]*?)\n\}/.exec(security)?.[1] ?? '';
  const secErr = new Map(
    [...secErrBlock.matchAll(/(\w+):\s*'([A-Z0-9_]+)'/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );

  const emitted = new Map<string, string>();
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    // The value of every `code:` property, up to the next comma or brace;
    // this also covers codes chosen by a ternary across several lines.
    for (const [, value] of text.matchAll(/\bcode:\s*([^,}]+)/g)) {
      const codes = [
        ...[...value.matchAll(CODE)].map((m) => m[1]),
        ...[...value.matchAll(/SEC_ERR\.(\w+)/g)].map((m) => secErr.get(m[1])),
      ];
      for (const code of codes) {
        if (code && !emitted.has(code)) emitted.set(code, relative(SRC, file));
      }
    }
  }
  return emitted;
}

/** Codes in the first column of the doc's tables. */
function documentedCodes(): Set<string> {
  const documented = new Set<string>();
  for (const line of readFileSync(DOC, 'utf8').split('\n')) {
    const firstCell = /^\|\s*([^|]+)\|/.exec(line)?.[1] ?? '';
    for (const m of firstCell.matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]+)`/g)) {
      documented.add(m[1]);
    }
  }
  return documented;
}

describe('API error codes', () => {
  const emitted = emittedCodes();
  const documented = documentedCodes();

  it('finds codes on both sides', () => {
    expect(emitted.size).toBeGreaterThan(50);
    expect(documented.size).toBeGreaterThan(50);
  });

  it('lists every code the backend emits in docs/api-error-codes.md', () => {
    const missing = [...emitted]
      .filter(([code]) => !documented.has(code))
      .map(([code, file]) => `${code} (${file})`);
    expect(missing).toEqual([]);
  });

  it('only lists codes the backend still emits', () => {
    const stale = [...documented].filter((code) => !emitted.has(code));
    expect(stale).toEqual([]);
  });
});
