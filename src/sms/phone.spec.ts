import { maskPhone, nigerianE164 } from './phone';

describe('nigerianE164', () => {
  it('reads the ways people type a Nigerian mobile number', () => {
    for (const raw of [
      '0803 123 4567',
      '08031234567',
      '2348031234567',
      '+234 803 123 4567',
      '+234-803-123-4567',
    ]) {
      expect(nigerianE164(raw)).toBe('+2348031234567');
    }
  });

  it('refuses anything else', () => {
    for (const raw of ['', '12345', '0603 123 4567', '+447700900123', null]) {
      expect(nigerianE164(raw)).toBeNull();
    }
  });

  it('masks for logs', () => {
    expect(maskPhone('+2348031234567')).toBe('+234803***4567');
  });
});
