import { Body, Controller, Delete, Get, Param, Put } from '@nestjs/common'
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger'
import { Roles } from '../../common/decorators/roles.decorator'
import { DeliverySchedulesService } from './delivery-schedules.service'
import { DeliveryScheduleDto } from './dto/delivery-schedules.dto'

@ApiTags('vendors')
@ApiCookieAuth()
@Controller('api/vendors')
export class DeliverySchedulesController {
  constructor(private readonly schedules: DeliverySchedulesService) {}

  @Get('schedules')
  @ApiOperation({
    summary: 'On which days each vendor delivers to each location, and the next delivery',
  })
  list() {
    return this.schedules.list()
  }

  @Put(':id/schedules/:locationId')
  @Roles('manager')
  @ApiOperation({ summary: 'Set the delivery days of a vendor at one location' })
  save(
    @Param('id') id: string,
    @Param('locationId') locationId: string,
    @Body() dto: DeliveryScheduleDto,
  ) {
    return this.schedules.save(id, locationId, dto)
  }

  @Delete(':id/schedules/:locationId')
  @Roles('manager')
  @ApiOperation({ summary: 'Forget the delivery days of a vendor at one location' })
  remove(@Param('id') id: string, @Param('locationId') locationId: string) {
    return this.schedules.remove(id, locationId)
  }
}
