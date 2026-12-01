import { StreamableFile } from '@nestjs/common';

/**
 * One CSV cell, quoted per RFC 4180. A text value that a spreadsheet would
 * run as a formula (it starts with =, +, -, @, a tab or a carriage return)
 * gets a leading apostrophe first, so opening an export can't run code
 * someone typed into a name or a reference.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'number' || typeof value === 'bigint') {
    text = String(value);
  } else {
    text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A whole CSV document: a header row, then one row per record. */
export function toCsv(
  columns: ReadonlyArray<{ header: string; value: (row: any) => unknown }>,
  rows: ReadonlyArray<unknown>,
): string {
  const lines = [
    columns.map((c) => csvCell(c.header)).join(','),
    ...rows.map((row) => columns.map((c) => csvCell(c.value(row))).join(',')),
  ];
  return lines.join('\r\n') + '\r\n';
}

/**
 * A CSV download to return from a handler. The response interceptor passes
 * files through, so the JSON envelope doesn't wrap it.
 */
export function csvFile(filename: string, csv: string): StreamableFile {
  return new StreamableFile(Buffer.from(csv, 'utf8'), {
    type: 'text/csv; charset=utf-8',
    disposition: `attachment; filename="${filename}"`,
  });
}
