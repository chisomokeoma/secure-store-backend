import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { AdminClientService } from '../services/admin-client.service';
import { JwtAuthGuard } from '../../auth/jwt.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../auth/roles.decorator';
import { CurrentUser } from '../../common/decorators/user.decorator';

/**
 * Read-only. Clients are registered by warehouse managers through
 * POST /manager/clients, which captures KYC, attaches the client to a
 * warehouse and delivers credentials by email. There is intentionally no
 * admin create route here.
 */
@ApiTags('Admin Clients')
@ApiBearerAuth()
@Roles('TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/clients')
export class AdminClientController {
  constructor(private readonly adminClientService: AdminClientService) {}

  @Get()
  @ApiOperation({ summary: "A page of the tenant's clients, newest first" })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false, description: 'At most 100.' })
  getClients(
    @CurrentUser('tenantId') tenantId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.adminClientService.getClients(tenantId, { page, limit });
  }
}
