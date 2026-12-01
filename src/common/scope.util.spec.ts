import { effectiveRoles } from './scope.util';

describe('effectiveRoles', () => {
  it('returns no roles for a token without roles', () => {
    expect(effectiveRoles(undefined)).toEqual([]);
  });

  it('honours X-Active-Role only as a down-scope', () => {
    expect(effectiveRoles(['CLIENT', 'TENANT_ADMIN'], 'CLIENT')).toEqual([
      'CLIENT',
    ]);
    // A role the user doesn't hold is ignored rather than granted.
    expect(effectiveRoles(['CLIENT'], 'TENANT_ADMIN')).toEqual(['CLIENT']);
  });
});
