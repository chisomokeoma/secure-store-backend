import { UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from './jwt.strategy';
import { SessionsService } from '../sessions/sessions.service';

describe('JwtStrategy.validate', () => {
  const original = process.env.JWT_SECRET;
  const assertActive = jest.fn();
  let strategy: JwtStrategy;

  beforeAll(() => {
    process.env.JWT_SECRET = 'z'.repeat(48);
    strategy = new JwtStrategy({ assertActive } as unknown as SessionsService);
  });
  afterAll(() => {
    process.env.JWT_SECRET = original;
  });
  beforeEach(() => assertActive.mockReset().mockResolvedValue(undefined));

  const access = {
    typ: 'access',
    sub: 'user-1',
    sid: 'session-1',
    email: 'a@b.c',
    roles: ['CLIENT'],
    tenantId: 'tenant-1',
  };

  it('accepts an access token of a live session and maps it onto req.user', async () => {
    await expect(
      strategy.validate({ ...access, warehouseId: 'wh-1' }),
    ).resolves.toEqual({
      id: 'user-1',
      sessionId: 'session-1',
      email: 'a@b.c',
      roles: ['CLIENT'],
      tenantId: 'tenant-1',
      warehouseId: 'wh-1',
    });
    expect(assertActive).toHaveBeenCalledWith('session-1', 'user-1');
  });

  it('refuses a token whose session has ended', async () => {
    assertActive.mockRejectedValue(new UnauthorizedException());
    await expect(strategy.validate(access)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it.each([
    [
      'a warehouse step token',
      { typ: 'wh-select-manager', warehouseId: 'w', tenantId: 't' },
    ],
    [
      'a change-password step token',
      { typ: 'wh-change-password', warehouseId: 'w', tenantId: 't' },
    ],
    ['a token without typ', { ...access, typ: undefined }],
    ['a token without sub', { ...access, sub: undefined }],
    ['a token without tenantId', { ...access, tenantId: undefined }],
    ['a token without roles', { ...access, roles: undefined }],
  ])('rejects %s', async (_label, payload) => {
    await expect(strategy.validate(payload as any)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(assertActive).not.toHaveBeenCalled();
  });
});
