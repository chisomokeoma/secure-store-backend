import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Read-only access to the role catalogue. Role assignment deliberately has no
 * API surface: roles are granted only by the flows that create users
 * (tenant, manager, client and financier onboarding), which check the
 * caller's authority and tenant themselves.
 */
@Injectable()
export class RolesService {
  constructor(private readonly prisma: PrismaService) {}

  getRoles() {
    return this.prisma.role.findMany();
  }
}
