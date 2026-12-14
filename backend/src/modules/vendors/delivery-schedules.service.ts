import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from '../../prisma/prisma.service'
import { dateOfDay, dayKey, dayOfDate, isCalendarDay } from '../../common/utils/calendar'
import { nextDelivery } from '../../costing/deliveries'
import { assertLocationsActive } from '../../rules/locations'
import { assertReferencesOwned } from '../../tenancy/references'
import { acrossLocations, assertWorksAt, requireTenant } from '../../tenancy/tenant-context'
import { zoneHere } from '../../tenancy/organization-zone'
import type { DeliveryScheduleDto } from './dto/delivery-schedules.dto'

@Injectable()
export class DeliverySchedulesService {
  constructor(private readonly prisma: PrismaService) {}

  async list() {
    const today = dayKey(new Date(), await zoneHere(this.prisma))
    const rows = await this.prisma.client.deliverySchedule.findMany({
      orderBy: [{ vendor: { name: 'asc' } }, { location: { name: 'asc' } }],
    })
    return rows.map((row) => {
      const schedule = {
        weekdays: row.weekdays,
        everyWeeks: row.everyWeeks,
        weekOf: dayOfDate(row.weekOf),
      }
      return {
        vendorId: row.vendorId,
        locationId: row.locationId,
        ...schedule,
        nextDelivery: nextDelivery(schedule, today),
      }
    })
  }

  async save(vendorId: string, locationId: string, dto: DeliveryScheduleDto) {
    const { organizationId } = requireTenant()
    if (!(await this.prisma.client.vendor.findUnique({ where: { id: vendorId } })))
      throw new NotFoundException({ code: 'VENDOR_NOT_FOUND', message: 'Vendor not found' })
    await assertReferencesOwned(this.prisma.client, { locationId })
    assertWorksAt(locationId, 'A delivery schedule')
    await assertLocationsActive(this.prisma.client, locationId)
    if (dto.weekOf !== undefined && !isCalendarDay(dto.weekOf)) {
      throw new BadRequestException({
        code: 'DATE_INVALID',
        message: `${dto.weekOf} is not a date`,
      })
    }
    const data = {
      weekdays: [...dto.weekdays].sort((a, b) => a - b),
      everyWeeks: dto.everyWeeks ?? 1,
      weekOf: dateOfDay(dto.weekOf ?? dayKey(new Date(), await zoneHere(this.prisma))),
    }
    await this.prisma.client.deliverySchedule.upsert({
      where: { vendorId_locationId: { vendorId, locationId } },
      create: { organizationId, vendorId, locationId, ...data },
      update: data,
    })
    return { vendorId, locationId }
  }

  async remove(vendorId: string, locationId: string) {
    assertWorksAt(locationId, 'A delivery schedule')
    // The location comes from the path, not from the location open on the screen, and assertWorksAt has
    // checked that this person works there; the organization still narrows the delete.
    const { count } = await acrossLocations(() =>
      this.prisma.client.deliverySchedule.deleteMany({ where: { vendorId, locationId } }),
    )
    if (count === 0) {
      throw new NotFoundException({
        code: 'SCHEDULE_NOT_FOUND',
        message: 'This vendor has no delivery schedule at the location',
      })
    }
    return { ok: true }
  }
}
