import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CommodityPricesService } from './commodity-prices.service';
import { CommodityPricesController } from './commodity-prices.controller';

/**
 * Reference-price lookup + write module. Exported for use by
 * PledgesService (valuation lookup at pledge time); the tenant admin sets
 * prices through /admin/reference-prices (MT-01).
 */
@Module({
  imports: [PrismaModule],
  controllers: [CommodityPricesController],
  providers: [CommodityPricesService],
  exports: [CommodityPricesService],
})
export class CommodityPricesModule {}
