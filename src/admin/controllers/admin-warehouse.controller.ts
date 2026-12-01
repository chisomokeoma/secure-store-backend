import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { AdminWarehouseService } from '../services/admin-warehouse.service';
import {
  AssignManagersDto,
  CreateWarehouseDto,
  LinkCommodityDto,
  SetWarehouseCredentialsDto,
  UpdateWarehouseDto,
} from '../dto/warehouse.dto';
import { JwtAuthGuard } from '../../auth/jwt.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../auth/roles.decorator';
import { CurrentUser } from '../../common/decorators/user.decorator';

@ApiTags('Admin Warehouses')
@ApiBearerAuth()
@Roles('TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/warehouses')
export class AdminWarehouseController {
  constructor(private readonly service: AdminWarehouseService) {}

  @Get()
  @ApiOperation({ summary: 'List all warehouses with stats and filters' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['ACTIVE', 'INACTIVE', 'MAINTENANCE'],
  })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  getWarehouses(
    @CurrentUser('tenantId') tenantId: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.getWarehouses(tenantId, {
      status,
      search,
      page,
      limit,
    });
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'Get full warehouse detail with managers, summary, recent receipts',
  })
  getWarehouseById(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getWarehouseById(tenantId, id);
  }

  @Get(':id/receipts')
  @ApiOperation({ summary: 'Get receipts for a specific warehouse' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'approvalStatus', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  getWarehouseReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('status') status?: string,
    @Query('approvalStatus') approvalStatus?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.getWarehouseReceipts(tenantId, id, {
      status,
      approvalStatus,
      page,
      limit,
    });
  }

  @Get(':id/managers')
  @ApiOperation({ summary: 'Get managers currently assigned to a warehouse' })
  getWarehouseManagers(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getWarehouseManagers(tenantId, id);
  }

  @Get(':id/commodities')
  @ApiOperation({
    summary:
      "Commodities explicitly linked to this warehouse (i.e. the ones it's configured to accept deposits for). NOT the tenant-wide list — use GET /admin/grading/commodities for that. Sibling of :id/receipts and :id/managers.",
  })
  getWarehouseCommodities(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getWarehouseCommodities(tenantId, id);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new warehouse' })
  createWarehouse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: CreateWarehouseDto,
  ) {
    return this.service.createWarehouse(tenantId, body, userId);
  }

  @Patch(':id')
  @ApiOperation({
    summary:
      'Update warehouse details. managerIds / commodityIds are additive: listed ones are assigned or linked, nothing is removed.',
  })
  updateWarehouse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: UpdateWarehouseDto,
  ) {
    return this.service.updateWarehouse(tenantId, id, body, userId);
  }

  @Post(':id/assign-managers')
  @ApiOperation({
    summary:
      'Bulk assign managers to a warehouse. Each id must be an active warehouse manager of this organisation. Forces a desk password change on the next sign-in when the roster changes.',
  })
  assignManagers(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: AssignManagersDto,
  ) {
    return this.service.assignManagers(tenantId, id, body.managerIds, userId);
  }

  @Patch(':id/credentials')
  @ApiOperation({
    summary:
      "Set or rotate the shared warehouse credential (email + initial password). The initial password is returned ONCE — record it before leaving the page. After this call mustChangePassword=true, so the first sign-in via POST /auth/warehouse-login will force a fresh password. Pass `password` to set an explicit value; omit it to have the server generate a 10-char temp.",
  })
  setWarehouseCredentials(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: SetWarehouseCredentialsDto,
  ) {
    return this.service.setWarehouseCredentials(tenantId, id, body);
  }

  @Post(':id/credentials/reset-password')
  @ApiOperation({
    summary:
      "Rotate the warehouse password without changing the email. Returns the new initial password ONCE. The next sign-in will force a password change. Use this when the prior team's credential may have leaked.",
  })
  resetWarehousePassword(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.resetWarehousePassword(tenantId, id);
  }

  @Post(':id/commodities')
  @ApiOperation({ summary: 'Link a commodity to a warehouse' })
  addCommodity(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: LinkCommodityDto,
  ) {
    return this.service.addCommodity(tenantId, id, body.commodityId);
  }

  @Delete(':id/commodities/:commodityId')
  @ApiOperation({ summary: 'Unlink a commodity from a warehouse' })
  removeCommodity(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Param('commodityId') commodityId: string,
  ) {
    return this.service.removeCommodity(tenantId, id, commodityId);
  }
}
