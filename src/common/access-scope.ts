import {
  createParamDecorator,
  ExecutionContext,
  Injectable,
  PipeTransform,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { effectiveRoles } from './scope.util';

/**
 * What a caller may see on the shared read routes (`/receipts`,
 * `/withdrawals`, `/trades`, `/loans`, `/dashboard`, `/transactions`),
 * AZ-04 and decision D-1:
 *   - tenant admins: the whole organisation (`{}`);
 *   - warehouse managers: the warehouses they are assigned to now;
 *   - anyone else, global admins included: their own records. A global
 *     admin reads organisations through the platform routes (D-7).
 */
export interface AccessScope {
  /** Only this client's records. */
  clientId?: string;
  /** Only records in these warehouses. Empty means nothing. */
  warehouseIds?: string[];
}

const ADMIN_ROLES = ['TENANT_ADMIN'];

interface ScopeSource {
  user?: { id?: string; tenantId?: string; roles?: string[] };
  activeRole?: string;
}

/** Resolves the caller's scope; see AccessScope. */
@Injectable()
export class ResolveAccessScopePipe implements PipeTransform<
  ScopeSource,
  Promise<AccessScope>
> {
  constructor(private readonly prisma: PrismaService) {}

  async transform({ user, activeRole }: ScopeSource): Promise<AccessScope> {
    // Fail closed: an unscoped result would read the whole organisation.
    if (!user?.id || !user.tenantId) throw new UnauthorizedException();
    const roles = effectiveRoles(user.roles, activeRole);
    if (roles.some((r) => ADMIN_ROLES.includes(r))) return {};
    if (roles.includes('WAREHOUSE_MANAGER')) {
      const rows = await this.prisma.warehouseManagerAssignment.findMany({
        where: {
          tenantId: user.tenantId,
          managerId: user.id,
          unassignedAt: null,
        },
        select: { warehouseId: true },
      });
      return { warehouseIds: rows.map((r) => r.warehouseId) };
    }
    return { clientId: user.id };
  }
}

const scopeSource = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): ScopeSource => {
    const req = ctx.switchToHttp().getRequest();
    const header = req.headers?.['x-active-role'];
    return {
      user: req.user,
      activeRole: typeof header === 'string' ? header : undefined,
    };
  },
);

/** The caller's AccessScope, as a handler parameter. */
export const ReadScope = () => scopeSource(ResolveAccessScopePipe);

/** `where` for a row that has its own `clientId` and `warehouseId`. */
export function ownRowScope(scope: AccessScope) {
  return {
    ...(scope.clientId ? { clientId: scope.clientId } : {}),
    ...(scope.warehouseIds ? { warehouseId: { in: scope.warehouseIds } } : {}),
  };
}

/**
 * `where` for a withdrawal or loan: its own `clientId`, and the warehouse
 * of the receipt it holds.
 */
export function heldRowScope(scope: AccessScope) {
  return {
    ...(scope.clientId ? { clientId: scope.clientId } : {}),
    ...(scope.warehouseIds
      ? { receipt: { warehouseId: { in: scope.warehouseIds } } }
      : {}),
  };
}

/** `where` for a trade: either party, and the warehouse of its receipt. */
export function tradeScope(scope: AccessScope) {
  return {
    ...(scope.clientId
      ? { OR: [{ sellerId: scope.clientId }, { buyerId: scope.clientId }] }
      : {}),
    ...(scope.warehouseIds
      ? { receipt: { warehouseId: { in: scope.warehouseIds } } }
      : {}),
  };
}
