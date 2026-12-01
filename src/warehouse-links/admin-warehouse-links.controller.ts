import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { effectiveRoles } from '../common/scope.util';
import { WarehouseLinksService } from './warehouse-links.service';
import { RejectWarehouseLinkDto } from '../financier-orgs/dto/financier-orgs.dto';

/**
 * TA-facing warehouse-link approval queue on /admin/warehouse-links/*.
 * Contract: FE adminFinancierRoutes.warehouseLinks in
 * src/api/endpoints/collateral.ts.
 *
 * Rejection semantics: PENDING → OFFBOARDED with `decisionReason` set
 * (the FE type enum has no REJECTED state, so rejection folds into
 * OFFBOARDED with the reason capturing intent).
 *
 * Decision D-7: a global admin reads every tenant's links but decides
 * none; the warehouse's own tenant admins approve or reject.
 */
@ApiTags('Admin — Warehouse Onboarding Requests')
@ApiBearerAuth()
@Roles('TENANT_ADMIN', 'GLOBAL_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/warehouse-links')
export class AdminWarehouseLinksController {
  constructor(private readonly service: WarehouseLinksService) {}

  @Get()
  @ApiOperation({
    summary:
      'List warehouse-onboarding submissions across the tenant (every tenant for a global admin). Filter with `status`. Each item embeds the financier and the warehouse, with its tenant.',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['PENDING', 'ACTIVE', 'OFFBOARDED'],
  })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({
    name: 'financierOrgId',
    required: false,
    description: "One bank's links only.",
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Every word must match the bank, the warehouse or its code.',
  })
  listAdminWarehouseLinks(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('roles') roles: string[],
    @Headers('x-active-role') activeRole: string | undefined,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('financierOrgId') financierOrgId?: string,
    @Query('search') search?: string,
  ) {
    const asTenantAdmin = effectiveRoles(roles, activeRole).includes(
      'TENANT_ADMIN',
    );
    return this.service.listAdminWarehouseLinks(
      asTenantAdmin ? tenantId : null,
      { status, page, limit, financierOrgId, search },
    );
  }

  @Post(':id/approve')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Approve a pending warehouse-onboarding request → ACTIVE. Sets signedAt = now. Notifies all financier-org users. From this point the financier is visible in this warehouse's client-pledge dropdown.",
  })
  @ApiParam({ name: 'id' })
  approveWarehouseLink(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') adminUserId: string,
    @Param('id') linkId: string,
  ) {
    return this.service.approveWarehouseLink(tenantId, adminUserId, linkId);
  }

  @Post(':id/reject')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Reject a pending onboarding request → OFFBOARDED with `decisionReason` captured. The financier can re-submit later (a new PENDING row).",
  })
  @ApiParam({ name: 'id' })
  rejectWarehouseLink(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') adminUserId: string,
    @Param('id') linkId: string,
    @Body() dto: RejectWarehouseLinkDto,
  ) {
    return this.service.rejectWarehouseLink(
      tenantId,
      adminUserId,
      linkId,
      dto.reason,
    );
  }
}
