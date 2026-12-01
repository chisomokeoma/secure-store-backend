import {
  Controller,
  Get,
  Post,
  Patch,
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
import { StorageFeesService } from './storage-fees.service';
import {
  CreateStorageFeePolicyDto,
  UpdateStorageFeePolicyDto,
} from './dto/storage-fee.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';

@ApiTags('Admin Storage Fees (Settings)')
@ApiBearerAuth()
@Roles('TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/storage-fees')
export class StorageFeesController {
  constructor(private readonly storageFeesService: StorageFeesService) {}

  @Get()
  @ApiOperation({ summary: 'List storage fee policies' })
  @ApiQuery({ name: 'warehouseId', required: false })
  @ApiQuery({ name: 'commodityId', required: false })
  @ApiQuery({ name: 'isActive', required: false })
  getPolicies(
    @CurrentUser('tenantId') tenantId: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('commodityId') commodityId?: string,
    @Query('isActive') isActive?: string,
  ) {
    return this.storageFeesService.getPolicies(tenantId, {
      warehouseId,
      commodityId,
      isActive,
    });
  }

  @Post()
  @ApiOperation({ summary: 'Create a storage fee policy' })
  createPolicy(
    @CurrentUser('tenantId') tenantId: string,
    @Body() body: CreateStorageFeePolicyDto,
  ) {
    return this.storageFeesService.createPolicy(tenantId, body);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a storage fee policy' })
  updatePolicy(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateStorageFeePolicyDto,
  ) {
    return this.storageFeesService.updatePolicy(tenantId, id, body);
  }

  @Post(':id/activate')
  @ApiOperation({ summary: 'Activate a policy' })
  activate(@CurrentUser('tenantId') tenantId: string, @Param('id') id: string) {
    return this.storageFeesService.activate(tenantId, id);
  }

  @Post(':id/deactivate')
  @ApiOperation({ summary: 'Deactivate a policy' })
  deactivate(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.storageFeesService.deactivate(tenantId, id);
  }
}
