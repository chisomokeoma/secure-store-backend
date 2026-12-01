import { Module } from '@nestjs/common';
import { CommodityPricesModule } from '../commodity-prices/commodity-prices.module';
import { PaymentSettingsModule } from '../payment-settings/payment-settings.module';
import { SetupStatusController } from './setup-status.controller';
import { SetupStatusService } from './setup-status.service';

@Module({
  imports: [CommodityPricesModule, PaymentSettingsModule],
  controllers: [SetupStatusController],
  providers: [SetupStatusService],
})
export class SetupStatusModule {}
