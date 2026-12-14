import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { dateOfDay, dayKey, dayOfDate, daysBetween } from '../../common/utils/calendar'
import { zoneHere } from '../../tenancy/organization-zone'
import { PrismaService } from '../../prisma/prisma.service'
import { pageOf, pageWindow } from '../../common/dto/pagination.dto'
import { lockKey, serialized, type Serial } from '../../common/utils/serialize'
import { requireLocation, requireTenant } from '../../tenancy/tenant-context'
import { assertReferencesOwned } from '../../tenancy/references'
import { money, num, numOrNull, type Numeric } from '../../common/utils/decimal'
import { addDays } from '../../costing/deliveries'
import { recommend, type Recommendation } from '../../costing/consumption'
import { assertLocationOpen } from '../../rules/locations'
import type { PurchaseDraftStatus } from '../../generated/prisma/client'
import { ForecastService } from './forecast.service'
import { deliveriesHere, supplyOf, type Supply } from './supply'
import { orderText, orderWorkbook, type OrderSheet } from './order-sheet'
import {
  ApproveDto,
  CreateDraftDto,
  DraftsQuery,
  HORIZON_DEFAULT,
  ItemsDto,
  RecommendationsQuery,
  UpdateDraftDto,
} from './dto/purchasing.dto'

/* ===== Contracts ===== */

const DRAFT_INCLUDE = {
  vendor: { select: { name: true } },
  lines: {
    orderBy: { ingredient: { name: 'asc' as const } },
    include: { ingredient: { select: { name: true } } },
  },
}

type DraftRow = {
  id: string
  status: PurchaseDraftStatus
  locationId: string
  vendorId: string | null
  vendor: { name: string } | null
  note: string | null
  days: number
  horizon: number
  expectedOn: Date | null
  createdAt: Date
  approvedAt: Date | null
  deliveredAt: Date | null
  cancelledAt: Date | null
  lines: {
    id: string
    ingredientId: string
    quantity: Numeric
    received: Numeric
    unit: string
    unitPrice: Numeric
    suggested: Numeric
    onHand: Numeric
    productName: string | null
    sku: string | null
    packName: string | null
    packSize: Numeric
    ingredient: { name: string }
  }[]
}

function lineContract(l: DraftRow['lines'][number]) {
  const quantity = num(l.quantity)
  const unitPrice = numOrNull(l.unitPrice)
  return {
    id: l.id,
    ingredientId: l.ingredientId,
    name: l.ingredient.name,
    productName: l.productName,
    sku: l.sku,
    packName: l.packName,
    packSize: numOrNull(l.packSize),
    unit: l.unit,
    quantity,
    received: num(l.received),
    unitPrice,
    lineTotal: unitPrice === null ? null : money(quantity * unitPrice),
    suggested: num(l.suggested),
    onHand: num(l.onHand),
  }
}

/** A number people can read to each other over the phone; the day it was made and the end of its id. */
const referenceOf = (d: { id: string; createdAt: Date }) =>
  `PO-${dayKey(d.createdAt).replaceAll('-', '').slice(2)}-${d.id.slice(-4).toUpperCase()}`

function draftContract(d: DraftRow) {
  const lines = d.lines.map(lineContract)
  return {
    id: d.id,
    reference: referenceOf(d),
    status: d.status,
    vendorId: d.vendorId,
    vendorName: d.vendor?.name ?? null,
    note: d.note ?? '',
    days: d.days,
    horizon: d.horizon,
    expectedOn: d.expectedOn ? dayOfDate(d.expectedOn) : null,
    lines,
    total: money(lines.reduce((sum, l) => sum + (l.lineTotal ?? 0), 0)),
    created: d.createdAt.toISOString(),
    approvedAt: d.approvedAt?.toISOString() ?? null,
    deliveredAt: d.deliveredAt?.toISOString() ?? null,
    cancelledAt: d.cancelledAt?.toISOString() ?? null,
  }
}

/** What an order line keeps of the moment it was written, so the order reads the same later. */
function lineOf(item: Supply, quantity: number, suggested = 0) {
  return {
    ingredientId: item.id,
    quantity,
    unit: item.unit,
    unitPrice: item.unitPrice,
    suggested,
    onHand: item.onHand,
    productName: item.productName,
    sku: item.sku,
    packName: item.packName,
    packSize: item.packSize,
  }
}

const APPROVED = 'An approved order is the record of a decision and can no longer be changed'

function alreadyApproved() {
  return new ConflictException({
    code: 'DRAFT_ALREADY_APPROVED',
    message: 'This order has already been approved',
  })
}

/* ===== Service ===== */

@Injectable()
export class PurchasingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly forecasts: ForecastService,
  ) {}

  private async today() {
    return dayKey(new Date(), await zoneHere(this.prisma))
  }

  /**
   * The forecast is the one kept for today; stock, minimum levels, open orders and delivery days
   * are read now. Asking for another length of history calculates that one on the spot.
   */
  private async compute(query: RecommendationsQuery) {
    const locationId = requireLocation()
    const horizon = query.horizon ?? HORIZON_DEFAULT
    const today = await this.today()
    const supply = await supplyOf(this.prisma.client, locationId, today)
    const forecast =
      query.days === undefined
        ? await this.forecasts.current(supply)
        : {
            demand: await this.forecasts.demand(query.days),
            days: query.days,
            calculatedAt: new Date(),
          }
    const rows = recommend(
      forecast.demand,
      supply.map((s) => ({
        ...s,
        daysToCover: s.nextDelivery ? daysBetween(today, s.nextDelivery) : horizon,
      })),
      horizon,
    )
    return { ...forecast, horizon, today, supply: new Map(supply.map((s) => [s.id, s])), rows }
  }

  async recommendations(query: RecommendationsQuery) {
    const { days, horizon, calculatedAt, today, supply, rows } = await this.compute(query)
    const [drafted, rejected] = await Promise.all([
      this.prisma.client.purchaseDraft.findMany({
        where: { status: 'draft' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, lines: { select: { ingredientId: true, quantity: true } } },
      }),
      this.prisma.client.purchaseRejection.findMany({
        where: { until: { gt: dateOfDay(today) } },
        select: { ingredientId: true, until: true },
      }),
    ])
    const onDraft = new Map(
      drafted.flatMap((d) =>
        d.lines.map((l) => [l.ingredientId, { id: d.id, quantity: num(l.quantity) }] as const),
      ),
    )
    const rejectedUntil = new Map(rejected.map((r) => [r.ingredientId, dayOfDate(r.until)]))

    return {
      days,
      horizon,
      from: addDays(today, -days),
      to: today,
      calculatedAt: calculatedAt.toISOString(),
      examined: supply.size,
      rows: rows.map((r) => {
        const item = supply.get(r.ingredientId)!
        const draft = onDraft.get(r.ingredientId)
        const until = rejectedUntil.get(r.ingredientId)
        return {
          ...r,
          name: item.name,
          category: item.category,
          vendorId: item.vendorId,
          vendorName: item.vendorName,
          productName: item.productName,
          sku: item.sku,
          packName: item.packName,
          nextDelivery: item.nextDelivery,
          unitPrice: item.unitPrice,
          estimatedCost: money(r.suggested * item.unitPrice),
          status: draft
            ? ('approved' as const)
            : until
              ? ('rejected' as const)
              : ('pending' as const),
          draftId: draft?.id ?? null,
          draftQuantity: draft?.quantity ?? null,
          rejectedUntil: draft ? null : (until ?? null),
        }
      }),
    }
  }

  async recalculate() {
    const { calculatedAt } = await this.forecasts.recalculate()
    return { calculatedAt: calculatedAt.toISOString() }
  }

  /* ===== Deciding on recommendations ===== */

  async reject(dto: ItemsDto) {
    const { organizationId, userId } = requireTenant()
    const locationId = requireLocation()
    await assertReferencesOwned(this.prisma.client, { ingredientId: dto.ingredientIds })
    const today = await this.today()
    const supply = new Map(
      (await supplyOf(this.prisma.client, locationId, today)).map((s) => [s.id, s]),
    )
    await this.prisma.client.$transaction(async (tx) => {
      await tx.purchaseRejection.deleteMany({
        where: { locationId, ingredientId: { in: dto.ingredientIds } },
      })
      await tx.purchaseRejection.createMany({
        data: dto.ingredientIds.map((ingredientId) => ({
          organizationId,
          locationId,
          ingredientId,
          createdById: userId,
          until: dateOfDay(
            supply.get(ingredientId)?.nextDelivery ?? addDays(today, HORIZON_DEFAULT),
          ),
        })),
        skipDuplicates: true,
      })
    })
    return { rejected: dto.ingredientIds.length }
  }

  async restore(dto: ItemsDto) {
    const { count } = await this.prisma.client.purchaseRejection.deleteMany({
      where: { locationId: requireLocation(), ingredientId: { in: dto.ingredientIds } },
    })
    return { restored: count }
  }

  private async chosen(dto: CreateDraftDto) {
    const wanted = dto.lines.filter((l) => l.quantity > 0)
    if (wanted.length === 0)
      throw new BadRequestException({
        code: 'DRAFT_LINES_REQUIRED',
        message: 'A draft needs at least one line',
      })
    await assertReferencesOwned(this.prisma.client, {
      ingredientId: wanted.map((l) => l.ingredientId),
    })
    const computed = await this.compute(dto)
    const suggestedFor = new Map<string, Recommendation>(
      computed.rows.map((r) => [r.ingredientId, r]),
    )
    const byVendor = new Map<string | null, ReturnType<typeof lineOf>[]>()
    for (const { ingredientId, quantity } of wanted) {
      const item = computed.supply.get(ingredientId)
      if (!item)
        throw new BadRequestException({
          code: 'UNKNOWN_INGREDIENT',
          message: 'Unknown ingredientId',
        })
      const line = lineOf(item, quantity, suggestedFor.get(ingredientId)?.suggested)
      byVendor.set(item.vendorId, [...(byVendor.get(item.vendorId) ?? []), line])
    }
    return { ...computed, byVendor }
  }

  private newDraft(
    tx: Serial,
    { days, horizon, today, supply }: Awaited<ReturnType<PurchasingService['chosen']>>,
    vendorId: string | null,
    lines: ReturnType<typeof lineOf>[],
    note?: string,
  ) {
    const ctx = requireTenant()
    const expectedOn = supply.get(lines[0].ingredientId)!.nextDelivery
    return tx.purchaseDraft.create({
      data: {
        organizationId: ctx.organizationId,
        locationId: requireLocation(),
        vendorId,
        days,
        horizon: expectedOn ? daysBetween(today, expectedOn) : horizon,
        expectedOn: expectedOn ? dateOfDay(expectedOn) : null,
        note: note?.trim() || null,
        createdById: ctx.userId,
        lines: { create: lines },
      },
      include: DRAFT_INCLUDE,
    })
  }

  /**
   * Chosen items join the open draft of their vendor, or start one where there is none; an item already on
   * an open draft is refused, so nothing is ordered twice. Approving from the recommendations and a chef's
   * "Create draft orders" both come through here, under the same lock.
   */
  private async gather(
    chosen: Awaited<ReturnType<PurchasingService['chosen']>>,
    options: { clearRejections: boolean; note?: string },
  ) {
    const locationId = requireLocation()
    const ids = [...chosen.byVendor.values()].flat().map((l) => l.ingredientId)

    const touched = await serialized(
      this.prisma.client,
      lockKey('purchase-approve', locationId),
      async (tx) => {
        const open = await tx.purchaseDraft.findMany({
          where: { locationId, status: 'draft' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, vendorId: true, lines: { select: { ingredientId: true } } },
        })
        const taken = new Set(open.flatMap((d) => d.lines.map((l) => l.ingredientId)))
        const twice = ids.filter((id) => taken.has(id)).map((id) => chosen.supply.get(id)!.name)
        if (twice.length > 0) {
          throw new ConflictException({
            code: 'ITEM_ALREADY_APPROVED',
            message: `${twice.join(', ')} ${twice.length === 1 ? 'is' : 'are'} already on a draft order; change the quantity there`,
          })
        }
        const drafts: string[] = []
        for (const [vendorId, lines] of chosen.byVendor) {
          const draft = open.find((d) => d.vendorId === vendorId)
          const held = draft
            ? await tx.purchaseDraft.updateMany({
                where: { id: draft.id, status: 'draft' },
                data: { status: 'draft' },
              })
            : null
          if (draft && held!.count > 0) {
            await tx.purchaseDraftLine.createMany({
              data: lines.map((l) => ({ ...l, draftId: draft.id })),
            })
            drafts.push(draft.id)
          } else {
            drafts.push((await this.newDraft(tx, chosen, vendorId, lines, options.note)).id)
          }
        }
        if (options.clearRejections) {
          await tx.purchaseRejection.deleteMany({
            where: { locationId, ingredientId: { in: ids } },
          })
        }
        return drafts
      },
    )
    return Promise.all(touched.map((id) => this.detail(id)))
  }

  /** Approved items join the open draft of their vendor, or start one where there is none. */
  async approveItems(dto: ApproveDto) {
    return this.gather(await this.chosen(dto), { clearRejections: true })
  }

  /* ===== Orders ===== */

  async createDrafts(dto: CreateDraftDto) {
    requireLocation()
    return this.gather(await this.chosen(dto), { clearRejections: false, note: dto.note })
  }

  async list(query: DraftsQuery) {
    const where = query.status ? { status: query.status } : {}
    const [rows, total] = await Promise.all([
      this.prisma.client.purchaseDraft.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...pageWindow(query),
        include: DRAFT_INCLUDE,
      }),
      this.prisma.client.purchaseDraft.count({ where }),
    ])
    return pageOf(
      rows.map((d) => {
        const { lines, ...rest } = draftContract(d as DraftRow)
        return {
          ...rest,
          lines: lines.length,
          received: lines.filter((l) => l.received > 0).length,
        }
      }),
      total,
      query,
    )
  }

  private async readOne(id: string) {
    const row = await this.prisma.client.purchaseDraft.findUnique({
      where: { id },
      include: DRAFT_INCLUDE,
    })
    if (!row)
      throw new NotFoundException({ code: 'DRAFT_NOT_FOUND', message: 'Draft order not found' })
    return row as DraftRow
  }

  async detail(id: string) {
    return draftContract(await this.readOne(id))
  }

  private async readOpen(id: string) {
    const row = await this.readOne(id)
    await assertLocationOpen(this.prisma.client, row.locationId)
    return row
  }

  private assertOpen(row: Pick<DraftRow, 'status'>) {
    if (row.status === 'draft') return
    throw new ConflictException(
      row.status === 'approved'
        ? { code: 'DRAFT_APPROVED', message: APPROVED }
        : {
            code: 'ORDER_CLOSED',
            message: `This order is ${row.status} and can no longer be changed`,
          },
    )
  }

  async update(id: string, dto: UpdateDraftDto) {
    const locationId = requireLocation()
    const row = await this.readOpen(id)
    this.assertOpen(row)

    if (dto.lines) {
      const current = new Map(row.lines.map((l) => [l.ingredientId, l]))
      const additions = dto.lines.filter((l) => l.quantity > 0 && !current.has(l.ingredientId))
      if (additions.length > 0) {
        await assertReferencesOwned(this.prisma.client, {
          ingredientId: additions.map((l) => l.ingredientId),
        })
      }
      // The supply is only needed to check and price lines that are new on this draft.
      const stocked =
        additions.length > 0
          ? await supplyOf(this.prisma.client, locationId, await this.today())
          : []
      const byId = new Map(stocked.map((i) => [i.id, i]))
      for (const line of additions) {
        const ing = byId.get(line.ingredientId)
        if (ing && ing.vendorId !== row.vendorId) {
          throw new BadRequestException({
            code: 'VENDOR_MISMATCH',
            message: `${ing.name} is bought from ${ing.vendorName ?? 'no vendor'} at this location, not from the vendor of this order; add it to that vendor's draft instead`,
          })
        }
      }
      if (additions.length > 0) {
        const elsewhere = await this.prisma.client.purchaseDraftLine.findMany({
          where: {
            ingredientId: { in: additions.map((l) => l.ingredientId) },
            draft: { locationId, status: 'draft', id: { not: id } },
          },
          select: { ingredient: { select: { name: true } } },
        })
        if (elsewhere.length > 0) {
          const names = [...new Set(elsewhere.map((l) => l.ingredient.name))]
          throw new ConflictException({
            code: 'ITEM_ALREADY_APPROVED',
            message: `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} already on another draft order; change the quantity there`,
          })
        }
      }

      await this.prisma.client.$transaction(async (tx) => {
        const held = await tx.purchaseDraft.updateMany({
          where: { id, status: 'draft' },
          data: { status: 'draft' },
        })
        if (held.count === 0) this.assertOpen({ status: 'approved' })
        const lines = await tx.purchaseDraftLine.findMany({
          where: { draftId: id },
          select: { ingredientId: true },
        })
        const now = new Set(lines.map((l) => l.ingredientId))
        const remaining = new Set(now)
        for (const line of dto.lines!) if (line.quantity <= 0) remaining.delete(line.ingredientId)
        for (const line of dto.lines!) if (line.quantity > 0) remaining.add(line.ingredientId)
        if (remaining.size === 0) {
          throw new BadRequestException({
            code: 'DRAFT_LINES_REQUIRED',
            message: 'A draft needs at least one line; delete it instead',
          })
        }
        for (const line of dto.lines!) {
          if (line.quantity <= 0) {
            await tx.purchaseDraftLine.deleteMany({
              where: { draftId: id, ingredientId: line.ingredientId },
            })
          } else if (now.has(line.ingredientId)) {
            await tx.purchaseDraftLine.updateMany({
              where: { draftId: id, ingredientId: line.ingredientId },
              data: { quantity: line.quantity },
            })
          } else {
            const ing = byId.get(line.ingredientId)
            if (!ing)
              throw new BadRequestException({
                code: 'UNKNOWN_INGREDIENT',
                message: 'Unknown ingredientId',
              })
            await tx.purchaseDraftLine.create({
              data: { ...lineOf(ing, line.quantity), draftId: id },
            })
          }
        }
        if (dto.note !== undefined) {
          await tx.purchaseDraft.update({ where: { id }, data: { note: dto.note?.trim() || null } })
        }
      })
    } else if (dto.note !== undefined) {
      const { count } = await this.prisma.client.purchaseDraft.updateMany({
        where: { id, status: 'draft' },
        data: { note: dto.note?.trim() || null },
      })
      if (count === 0) this.assertOpen({ status: 'approved' })
    }

    return this.detail(id)
  }

  async approve(id: string) {
    const ctx = requireTenant()
    const row = await this.readOpen(id)
    if (row.status === 'approved') throw alreadyApproved()
    this.assertOpen(row)
    const expected = row.vendorId
      ? (await deliveriesHere(this.prisma.client, row.locationId, await this.today())).get(
          row.vendorId,
        )
      : null
    const approved = await this.prisma.client.purchaseDraft.updateMany({
      where: { id, status: 'draft' },
      data: {
        status: 'approved',
        approvedById: ctx.userId,
        approvedAt: new Date(),
        expectedOn: expected ? dateOfDay(expected) : null,
      },
    })
    if (approved.count === 0) throw alreadyApproved()
    return this.detail(id)
  }

  /** An approved order ends as delivered or cancelled; either way it is no longer on its way. */
  private async close(id: string, status: 'delivered' | 'cancelled') {
    const { userId } = requireTenant()
    await this.readOpen(id)
    const { count } = await this.prisma.client.purchaseDraft.updateMany({
      where: { id, status: 'approved' },
      data: {
        status,
        closedById: userId,
        [status === 'delivered' ? 'deliveredAt' : 'cancelledAt']: new Date(),
      },
    })
    if (count === 0) {
      const { status: now } = await this.readOne(id)
      throw new ConflictException({
        code: 'ORDER_NOT_OPEN',
        message:
          now === 'draft'
            ? 'This order is still a draft; approve it first, or delete it'
            : `This order is already ${now}`,
      })
    }
    return this.detail(id)
  }

  deliver(id: string) {
    return this.close(id, 'delivered')
  }

  cancel(id: string) {
    return this.close(id, 'cancelled')
  }

  /* ===== The order as it is sent to the vendor, by hand ===== */

  private async sheetOf(id: string): Promise<OrderSheet> {
    const row = await this.readOne(id)
    const order = draftContract(row)
    const [organization, location, vendor, zone] = await Promise.all([
      this.prisma.client.organization.findUniqueOrThrow({
        where: { id: requireTenant().organizationId },
        select: { name: true, currency: true },
      }),
      this.prisma.client.location.findUniqueOrThrow({ where: { id: row.locationId } }),
      row.vendorId
        ? this.prisma.client.vendor.findUnique({ where: { id: row.vendorId } })
        : Promise.resolve(null),
      zoneHere(this.prisma),
    ])
    return {
      reference: order.reference,
      status: order.status,
      restaurant: organization.name,
      location: location.name,
      address: location.address,
      phone: location.phone,
      vendor: order.vendorName,
      vendorContact: vendor?.contact ?? null,
      vendorPhone: vendor?.phone ?? null,
      orderedOn: dayKey(row.approvedAt ?? row.createdAt, zone),
      expectedOn: order.expectedOn,
      currency: organization.currency,
      note: order.note,
      total: order.total,
      lines: order.lines,
    }
  }

  async workbook(id: string) {
    const order = await this.sheetOf(id)
    const vendor = (order.vendor ?? 'order').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '')
    return {
      fileName: `${order.reference}-${vendor || 'order'}.xlsx`,
      content: await orderWorkbook(order),
    }
  }

  async message(id: string) {
    return { text: orderText(await this.sheetOf(id)) }
  }

  async remove(id: string) {
    const row = await this.readOne(id)
    this.assertOpen(row)
    const { count } = await this.prisma.client.purchaseDraft.deleteMany({
      where: { id, status: 'draft' },
    })
    if (count === 0) this.assertOpen({ status: 'approved' })
    return { ok: true }
  }
}
