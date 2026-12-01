import { ForbiddenException } from '@nestjs/common';

/**
 * A bank's users can work only while their organisation is ACTIVE (SEC-08).
 * Offboarding is final and answers ORG_OFFBOARDED. Suspension is a pause a
 * global admin lifts, and answers FINANCIER_ORG_SUSPENDED.
 *
 * `allowSuspended` is for what a suspended bank may still do (decision D-3,
 * FLOW-08): read its profile and business, reject pledges and decide
 * release requests, so clients' goods aren't frozen by the suspension.
 * Accepting pledges, onboarding and settings stay blocked.
 */
export function assertFinancierOrgUsable(
  org: { status: string },
  opts: { allowSuspended?: boolean } = {},
): void {
  if (org.status === 'ACTIVE') return;
  if (org.status === 'SUSPENDED' && opts.allowSuspended) return;
  if (org.status === 'OFFBOARDED') {
    throw new ForbiddenException({
      code: 'ORG_OFFBOARDED',
      message:
        'Your organisation has been offboarded. Please contact the platform administrator.',
    });
  }
  throw new ForbiddenException({
    code: 'FINANCIER_ORG_SUSPENDED',
    message:
      'Your organisation is currently suspended. Please contact the platform administrator.',
  });
}
