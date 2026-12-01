import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Put,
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
import { CommodityPricesService } from './commodity-prices.service';
import { SetReferencePriceDto } from './dto/reference-price.dto';

/**
 * Reference prices (MT-01): what pledge valuations and the lien and stock
 * values multiply by. Each organisation prices its own commodities.
 */
@ApiTags('Admin Reference Prices')
@ApiBearerAuth()
@Roles('TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/reference-prices')
export class CommodityPricesController {
  constructor(private readonly prices: CommodityPricesService) {}

  @Get()
  @ApiOperation({
    summary:
      'Without commodityId: every commodity with its current price and the next scheduled one (each null when none), and `unpriced`, the count without a current price. With commodityId: its current price, scheduled prices (soonest first) and history (newest first). Of two prices starting at the same moment, the one set later applies.',
  })
  @ApiQuery({ name: 'commodityId', required: false })
  list(
    @CurrentUser('tenantId') tenantId: string,
    @Query('commodityId') commodityId?: string,
  ) {
    return this.prices.listReferencePrices(tenantId, commodityId);
  }

  @Put()
  @ApiOperation({
    summary:
      "Set a commodity's reference price from `effectiveFrom` (now by default; 400 PRICE_DATE_IN_PAST before now). The unit must be the commodity's own (400 PRICE_UNIT_MISMATCH); the currency is NGN.",
  })
  set(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: SetReferencePriceDto,
  ) {
    return this.prices.setReferencePrice(tenantId, userId, dto);
  }

  @Delete(':id')
  @ApiOperation({
    summary:
      'Cancel a scheduled price before it takes effect. One already in effect stays in the history: 409 PRICE_ALREADY_EFFECTIVE.',
  })
  @ApiParam({ name: 'id' })
  cancel(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.prices.cancelScheduledPrice(tenantId, userId, id);
  }
}
