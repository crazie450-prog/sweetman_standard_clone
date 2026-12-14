import type { Serial } from '../common/utils/serialize'
import { num, rounded } from '../common/utils/decimal'
import { bridgedConversion } from '../costing/units'
import type { RulesFor } from '../costing/costing.service'

/** A delivery weighed at a few percent under the order is the order, not a part of it. */
const SHORT_BY = 0.05

export function stillComing(line: { quantity: number; received: number }): number {
  const left = line.quantity - line.received
  return left > line.quantity * SHORT_BY ? rounded(left, 3) : 0
}

export interface Arrival {
  ingredientId: string
  quantity: number
  unit: string
}

/**
 * Goods put on the shelf are no longer on their way. What arrives is taken off the approved
 * orders of the location, the oldest first, and an order with nothing left to come is delivered.
 * An invoice settles the orders of its own vendor and those that name none.
 */
export async function receiveAgainstOrders(
  tx: Pick<Serial, 'purchaseDraft' | 'purchaseDraftLine'>,
  at: { organizationId: string; locationId: string; vendorId: string | null },
  arrivals: Arrival[],
  rulesFor: RulesFor,
): Promise<void> {
  const arrived = new Map<string, Arrival>()
  for (const a of arrivals) {
    if (a.quantity <= 0) continue
    const sum = (arrived.get(a.ingredientId)?.quantity ?? 0) + a.quantity
    arrived.set(a.ingredientId, { ...a, quantity: sum })
  }
  if (arrived.size === 0) return

  const open = {
    organizationId: at.organizationId,
    locationId: at.locationId,
    status: 'approved' as const,
    ...(at.vendorId ? { OR: [{ vendorId: at.vendorId }, { vendorId: null }] } : {}),
  }
  const lines = await tx.purchaseDraftLine.findMany({
    where: { ingredientId: { in: [...arrived.keys()] }, draft: open },
    orderBy: [{ draft: { approvedAt: 'asc' } }, { id: 'asc' }],
    select: {
      id: true,
      draftId: true,
      ingredientId: true,
      quantity: true,
      received: true,
      unit: true,
    },
  })

  const touched = new Set<string>()
  for (const line of lines) {
    const left = arrived.get(line.ingredientId)!
    const due = num(line.quantity) - num(line.received)
    if (left.quantity <= 0 || due <= 0) continue
    const rules = rulesFor(line.ingredientId)
    const inLineUnit = bridgedConversion(left.quantity, left.unit, line.unit, rules)
    if (inLineUnit === null) continue
    const taken = Math.min(inLineUnit, due)
    await tx.purchaseDraftLine.update({
      where: { id: line.id },
      data: { received: { increment: rounded(taken, 3) } },
    })
    left.quantity -= left.quantity * (taken / inLineUnit)
    touched.add(line.draftId)
  }
  if (touched.size === 0) return

  const after = await tx.purchaseDraftLine.findMany({
    where: { draftId: { in: [...touched] } },
    select: { draftId: true, quantity: true, received: true },
  })
  const waiting = new Set(
    after
      .filter((l) => stillComing({ quantity: num(l.quantity), received: num(l.received) }) > 0)
      .map((l) => l.draftId),
  )
  await tx.purchaseDraft.updateMany({
    where: { id: { in: [...touched].filter((id) => !waiting.has(id)) }, status: 'approved' },
    data: { status: 'delivered', deliveredAt: new Date() },
  })
}
