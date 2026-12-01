import { accessTokenSecret, warehouseStepTokenSecret } from './token-config';

describe('token-config', () => {
  const original = process.env.JWT_SECRET;
  afterEach(() => {
    process.env.JWT_SECRET = original;
  });

  it('refuses a missing or blank JWT_SECRET: there is no fallback', () => {
    delete process.env.JWT_SECRET;
    expect(() => accessTokenSecret()).toThrow(/JWT_SECRET must be set/);
    process.env.JWT_SECRET = '   ';
    expect(() => accessTokenSecret()).toThrow(/JWT_SECRET must be set/);
  });

  it('accepts a short JWT_SECRET (the startup check warns about it)', () => {
    process.env.JWT_SECRET = 'supersecret';
    expect(accessTokenSecret()).toBe('supersecret');
  });

  it('returns a strong JWT_SECRET unchanged', () => {
    process.env.JWT_SECRET = 'x'.repeat(32);
    expect(accessTokenSecret()).toBe('x'.repeat(32));
  });

  it('derives a warehouse step-token secret that differs from the access secret', () => {
    process.env.JWT_SECRET = 'y'.repeat(40);
    const step = warehouseStepTokenSecret();
    expect(step).not.toBe(process.env.JWT_SECRET);
    expect(step).toBe(warehouseStepTokenSecret());
  });
});
