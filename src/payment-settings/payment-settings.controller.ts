import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { PaymentSettingsService } from './payment-settings.service';
import {
  PaymentDestinationDto,
  UpdatePaymentSettingsDto,
} from './dto/payment-settings.dto';

/** Withdrawal payment settings for tenant admins (FEAT-02). */
@ApiTags('Admin Payment Settings')
@ApiBearerAuth()
@Roles('TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/payment-settings')
export class PaymentSettingsController {
  constructor(private readonly settings: PaymentSettingsService) {}

  @Get()
  @ApiOperation({
    summary:
      "The withdrawal handling fee, the organisation's payment account, and each warehouse's own account (`destination`) and the one its clients see (`effective`).",
  })
  get(@CurrentUser('tenantId') tenantId: string) {
    return this.settings.getSettings(tenantId);
  }

  @Put()
  @ApiOperation({
    summary:
      "Change the handling fee and/or the organisation's payment account. Leave a field out to keep it; `destination: null` removes the account.",
  })
  update(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: UpdatePaymentSettingsDto,
  ) {
    return this.settings.updateSettings(tenantId, userId, dto);
  }

  @Put('warehouses/:warehouseId')
  @ApiOperation({
    summary: 'Give a warehouse its own payment account.',
  })
  @ApiParam({ name: 'warehouseId' })
  setWarehouse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('warehouseId') warehouseId: string,
    @Body() dto: PaymentDestinationDto,
  ) {
    return this.settings.setWarehouseDestination(
      tenantId,
      userId,
      warehouseId,
      dto,
    );
  }

  @Delete('warehouses/:warehouseId')
  @ApiOperation({
    summary: "Back to the organisation's account for this warehouse.",
  })
  @ApiParam({ name: 'warehouseId' })
  clearWarehouse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('warehouseId') warehouseId: string,
  ) {
    return this.settings.setWarehouseDestination(
      tenantId,
      userId,
      warehouseId,
      null,
    );
  }
}
