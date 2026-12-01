import { Module } from '@nestjs/common';
import { TradesController } from './trades.controller';
import { TradesService } from './trades.service';
import { TradesCleanupService } from './trades.cleanup.service';
import { InventoryModule } from '../inventory/inventory.module';

@Module({
  imports: [InventoryModule],
  controllers: [TradesController],
  providers: [TradesService, TradesCleanupService],
  exports: [TradesService],
})
export class TradesModule {}
