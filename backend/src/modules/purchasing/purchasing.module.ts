import { Module } from '@nestjs/common'
import { PurchasingController } from './purchasing.controller'
import { ForecastService } from './forecast.service'
import { PurchasingService } from './purchasing.service'

@Module({
  providers: [PurchasingService, ForecastService],
  controllers: [PurchasingController],
})
export class PurchasingModule {}
