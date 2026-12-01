import { Module } from '@nestjs/common';
import { PaymentSettingsController } from './payment-settings.controller';
import { PaymentSettingsService } from './payment-settings.service';

/** Where clients pay for withdrawals, and the handling fee (FEAT-02). */
@Module({
  controllers: [PaymentSettingsController],
  providers: [PaymentSettingsService],
  exports: [PaymentSettingsService],
})
export class PaymentSettingsModule {}
