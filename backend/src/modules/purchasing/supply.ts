import type { TenantScopedClient } from '../../prisma/prisma.service'
import { num, numOrNull, rounded, type Numeric } from '../../common/utils/decimal'
import { dayOfDate } from '../../common/utils/calendar'
import { bridgedConversion } from '../../costing/units'
import { conversionRules } from '../../costing/costing.service'
import { nextDelivery } from '../../costing/deliveries'
import { stillComing } from '../../rules/orders'
import { costHere } from '../ingredients/pricing'

/** An ingredient as one location buys it: from whom, at what price, in what pack, how much is in. */
export interface Supply {
  id: string
  name: string
  unit: string
  category: string
  unitPrice: number
  onHand: number
  onOrder: number
  reorderLevel: number
  reorderQty: number
  vendorId: string | null
  vendorName: string | null
  productName: string | null
  sku: string | null
  packName: string | null
  packSize: number | null
  nextDelivery: string | null
}

type Offer = {
  name: string
  sku: string | null
  packName: string | null
  packSize: Numeric
  packUnit: string | null
}

/** Of several products a vendor delivers as one ingredient: the location's own code, then a known pack. */
function offerOf(offers: Offer[], vendorSku: string | null): Offer | undefined {
  const code = vendorSku?.trim().toLowerCase()
  return (
    (code ? offers.find((o) => o.sku?.trim().toLowerCase() === code) : undefined) ??
    offers.find((o) => o.packSize !== null) ??
    offers[0]
  )
}

export async function deliveriesHere(
  db: Pick<TenantScopedClient, 'deliverySchedule'>,
  locationId: string,
  today: string,
): Promise<Map<string, string | null>> {
  const schedules = await db.deliverySchedule.findMany({ where: { locationId } })
  return new Map(
    schedules.map((s) => [
      s.vendorId,
      nextDelivery(
        { weekdays: s.weekdays, everyWeeks: s.everyWeeks, weekOf: dayOfDate(s.weekOf) },
        today,
      ),
    ]),
  )
}

export async function supplyOf(
  db: TenantScopedClient,
  locationId: string,
  today: string,
): Promise<Supply[]> {
  const [ingredients, products, openLines, deliveries, rulesFor] = await Promise.all([
    db.ingredient.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        unit: true,
        sku: true,
        costPerUnit: true,
        reorderLevel: true,
        reorderQty: true,
        vendor: { select: { id: true, name: true, status: true } },
        category: { select: { name: true } },
        stock: { where: { locationId }, select: { onHand: true } },
        perLocation: {
          where: { locationId },
          select: {
            costPerUnit: true,
            reorderLevel: true,
            vendorSku: true,
            vendor: { select: { id: true, name: true, status: true } },
          },
        },
      },
    }),
    db.vendorProduct.findMany({
      where: { isActive: true, ingredientId: { not: null } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    db.purchaseDraft.findMany({
      where: { locationId, status: 'approved' },
      select: {
        lines: { select: { ingredientId: true, quantity: true, received: true, unit: true } },
      },
    }),
    deliveriesHere(db, locationId, today),
    conversionRules(db),
  ])

  const offers = new Map<string, Offer[]>()
  for (const p of products) {
    const key = `${p.vendorId}|${p.ingredientId}`
    offers.set(key, [...(offers.get(key) ?? []), p])
  }
  const coming = new Map<string, { quantity: number; unit: string }[]>()
  for (const line of openLines.flatMap((d) => d.lines)) {
    const quantity = stillComing({ quantity: num(line.quantity), received: num(line.received) })
    if (quantity === 0) continue
    const held = coming.get(line.ingredientId) ?? []
    coming.set(line.ingredientId, [...held, { quantity, unit: line.unit }])
  }

  return ingredients.map((i) => {
    const own = i.perLocation[0]
    const named = own?.vendor ?? i.vendor
    const vendor = named && named.status !== 'inactive' ? named : null
    const offer = vendor
      ? offerOf(offers.get(`${vendor.id}|${i.id}`) ?? [], own?.vendorSku ?? null)
      : undefined
    const rules = rulesFor(i.id)
    const stated = numOrNull(offer?.packSize)
    const held =
      stated !== null && offer?.packUnit
        ? bridgedConversion(stated, offer.packUnit, i.unit, rules)
        : null
    const packSize = held === null ? null : rounded(held, 3)
    return {
      id: i.id,
      name: i.name,
      unit: i.unit,
      category: i.category?.name ?? '',
      unitPrice: costHere(i),
      onHand: num(i.stock[0]?.onHand ?? 0),
      onOrder: (coming.get(i.id) ?? []).reduce(
        (sum, c) => sum + (bridgedConversion(c.quantity, c.unit, i.unit, rules) ?? c.quantity),
        0,
      ),
      reorderLevel: num(own?.reorderLevel ?? i.reorderLevel),
      reorderQty: num(i.reorderQty),
      vendorId: vendor?.id ?? null,
      vendorName: vendor?.name ?? null,
      productName: offer?.name ?? null,
      sku: own?.vendorSku || offer?.sku || i.sku || null,
      packName: packSize ? offer?.packName || 'pack' : null,
      packSize: packSize || null,
      nextDelivery: vendor ? (deliveries.get(vendor.id) ?? null) : null,
    }
  })
}
