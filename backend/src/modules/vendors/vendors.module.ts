import { Module } from '@nestjs/common'
import { DeliverySchedulesController } from './delivery-schedules.controller'
import { DeliverySchedulesService } from './delivery-schedules.service'
import { VendorsController } from './vendors.controller'
import { VendorsService } from './vendors.service'

@Module({
  providers: [VendorsService, DeliverySchedulesService],
  controllers: [DeliverySchedulesController, VendorsController],
})
export class VendorsModule {}
