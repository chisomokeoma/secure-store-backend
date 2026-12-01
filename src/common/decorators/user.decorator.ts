import {
  createParamDecorator,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';

/**
 * Identity fields every scoped query filters on. If one is missing, Prisma
 * would silently drop the filter (`{ clientId: undefined }` means "any
 * client"), so the request is refused instead.
 */
const REQUIRED_IDENTITY_FIELDS = new Set(['id', 'tenantId']);

export const CurrentUser = createParamDecorator(
  (data: string, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    const user = request.user;

    if (!user) throw new UnauthorizedException();
    if (!data) return user;

    const value = user[data];
    if (REQUIRED_IDENTITY_FIELDS.has(data) && !value) {
      throw new UnauthorizedException();
    }
    return value;
  },
);
