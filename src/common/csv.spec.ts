import { csvCell, toCsv } from './csv';

describe('CSV export (FLOW-10)', () => {
  it('quotes per RFC 4180', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(new Date('2026-09-24T10:00:00Z'))).toBe(
      '2026-09-24T10:00:00.000Z',
    );
  });

  it('defuses text a spreadsheet would run as a formula', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(
      `"'=HYPERLINK(""http://x"")"`,
    );
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    // Numbers are data, not formulas.
    expect(csvCell(-5)).toBe('-5');
  });

  it('builds a document with a header row and CRLF line ends', () => {
    const csv = toCsv(
      [
        { header: 'reference', value: (r) => r.ref },
        { header: 'quantity', value: (r) => r.qty },
      ],
      [{ ref: 'W-1', qty: 2.5 }],
    );
    expect(csv).toBe('reference,quantity\r\nW-1,2.5\r\n');
  });
});
