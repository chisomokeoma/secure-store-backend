import { pageParams, searchWords } from './pagination';

describe('pageParams', () => {
  it('falls back for missing, non-numeric or out-of-range values', () => {
    expect(pageParams(undefined, undefined)).toEqual({
      page: 1,
      limit: 20,
      skip: 0,
    });
    expect(pageParams('abc', 'x')).toEqual({ page: 1, limit: 20, skip: 0 });
    expect(pageParams('-3', '-5')).toEqual({ page: 1, limit: 1, skip: 0 });
    expect(pageParams('2', '10000000')).toEqual({
      page: 2,
      limit: 100,
      skip: 100,
    });
  });
});

describe('searchWords', () => {
  it('splits a search box into a few short words', () => {
    expect(searchWords('  Ada   Okafor ')).toEqual(['Ada', 'Okafor']);
    expect(searchWords('')).toEqual([]);
    expect(searchWords(undefined)).toEqual([]);
    expect(searchWords('a b c d e f g')).toHaveLength(5);
  });
});
