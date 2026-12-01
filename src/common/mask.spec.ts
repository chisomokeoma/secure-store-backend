import { isMaskedValue, maskTail, withoutMasked } from './mask';

describe('masking (B-12)', () => {
  it('keeps the last four characters', () => {
    expect(maskTail('12345678901')).toBe('*******8901');
    expect(maskTail('0123456789')).toBe('******6789');
    expect(maskTail('Okafor', 0)).toBe('******');
    expect(maskTail(null)).toBeNull();
  });

  it('recognises a masked placeholder and drops it from an update', () => {
    expect(isMaskedValue('*******8901')).toBe(true);
    expect(isMaskedValue('12345678901')).toBe(false);
    expect(
      withoutMasked({ nin: '*******8901', bvn: '22233344455', name: 'Ada' }, [
        'nin',
        'bvn',
      ]),
    ).toEqual({ bvn: '22233344455', name: 'Ada' });
  });
});
