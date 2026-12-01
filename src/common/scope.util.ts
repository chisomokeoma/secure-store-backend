/**
 * Effective roles for the request:
 *   - if the caller sent X-Active-Role AND they actually have that role
 *     in their JWT, the request is down-scoped to that single role
 *     (no elevation — invalid hints are silently ignored)
 *   - otherwise their JWT roles stand
 */
export function effectiveRoles(
  actualRoles: string[] | undefined,
  activeRole?: string,
): string[] {
  if (!actualRoles) return [];
  if (activeRole && actualRoles.includes(activeRole)) return [activeRole];
  return actualRoles;
}
