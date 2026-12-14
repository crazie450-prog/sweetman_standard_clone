import { rounded } from '../common/utils/decimal'
import { theoreticalUsage, type UsageGraph } from './theoretical-usage'
import { bridgedConversion } from './units'

export interface StockedIngredient {
  id: string
  unit: string
  onHand: number
  reorderLevel: number
  reorderQty: number
  /** approved orders that have not arrived, in the ingredient's unit */
  onOrder?: number
  /** how much of the ingredient's unit one pack of the vendor holds */
  packSize?: number | null
  /** days until the vendor's next delivery; the general horizon where it is not known */
  daysToCover?: number
}

export interface RecordedMovement {
  ingredientId: string
  quantity: number
  unit?: string
  waste: boolean
  receipt?: boolean
}

export interface DemandInput extends UsageGraph {
  days: number
  ingredients: { id: string; unit: string }[]
  movements: RecordedMovement[]
}

export interface ConsumptionInput extends DemandInput {
  horizon: number
  ingredients: StockedIngredient[]
}

export type UsageBasis = 'sales' | 'usage' | 'waste' | 'receipts' | 'none'

/** What one ingredient was consumed at over the history, per day and unrounded. */
export interface Demand {
  ingredientId: string
  unit: string
  salesQty: number
  useQty: number
  wasteQty: number
  receivedQty: number
  basis: UsageBasis
  dailyRate: number
}

export interface Recommendation extends Demand {
  onHand: number
  onOrder: number
  reorderLevel: number
  coverDays: number | null
  daysToCover: number
  forecast: number
  packSize: number | null
  packs: number | null
  suggested: number
}

export const DAYS_MIN = 7
export const DAYS_MAX = 90
export const HORIZON_MIN = 1
export const HORIZON_MAX = 60

const round3 = (n: number) => rounded(n, 3)
const round9 = (n: number) => Math.round(n * 1e9) / 1e9

export function demandOf(input: DemandInput): Demand[] {
  const units = new Map(input.ingredients.map((i) => [i.id, i.unit]))
  const { total: sales } = theoreticalUsage({ ...input, units })

  const used = new Map<string, number>()
  const wasted = new Map<string, number>()
  const received = new Map<string, number>()
  for (const m of input.movements) {
    const target = m.receipt ? received : m.waste ? wasted : used
    const stated = Math.abs(m.quantity)
    const kept = units.get(m.ingredientId)
    const moved =
      m.unit && kept
        ? (bridgedConversion(stated, m.unit, kept, input.conversions?.(m.ingredientId) ?? []) ??
          stated)
        : stated
    target.set(m.ingredientId, (target.get(m.ingredientId) ?? 0) + moved)
  }

  return input.ingredients.map((ing) => {
    const salesQty = sales.get(ing.id) ?? 0
    const useQty = used.get(ing.id) ?? 0
    const wasteQty = wasted.get(ing.id) ?? 0
    const receivedQty = received.get(ing.id) ?? 0
    const consumed = Math.max(salesQty, useQty)
    const basis: UsageBasis =
      consumed > 0
        ? salesQty >= useQty
          ? 'sales'
          : 'usage'
        : receivedQty > wasteQty
          ? 'receipts'
          : wasteQty > 0
            ? 'waste'
            : 'none'
    return {
      ingredientId: ing.id,
      unit: ing.unit,
      salesQty,
      useQty,
      wasteQty,
      receivedQty,
      basis,
      dailyRate:
        (consumed > 0 ? consumed + wasteQty : Math.max(wasteQty, receivedQty)) / input.days,
    }
  })
}

function inWholePacks(need: number, ing: StockedIngredient) {
  const packSize = ing.packSize && ing.packSize > 0 ? ing.packSize : null
  if (need <= 0) return { packSize, packs: packSize ? 0 : null, suggested: 0 }
  if (!packSize) {
    return { packSize, packs: null, suggested: Math.max(Math.ceil(need), ing.reorderQty) }
  }
  const packs = Math.ceil(round9(Math.max(need, ing.reorderQty) / packSize))
  return { packSize, packs, suggested: packs * packSize }
}

/** Forecasted demand + minimum stock − current inventory − open orders, in whole packs. */
export function recommend(
  demand: Demand[],
  ingredients: StockedIngredient[],
  horizon: number,
): Recommendation[] {
  const demandFor = new Map(demand.map((d) => [d.ingredientId, d]))
  return ingredients
    .map((ing) => {
      const d = demandFor.get(ing.id)
      const dailyRate = d?.dailyRate ?? 0
      const daysToCover = ing.daysToCover ?? horizon
      const onOrder = ing.onOrder ?? 0
      const coverDays = dailyRate > 0 ? ing.onHand / dailyRate : null
      const order = inWholePacks(
        round9(dailyRate * daysToCover + ing.reorderLevel - ing.onHand - onOrder),
        ing,
      )
      return {
        ingredientId: ing.id,
        unit: ing.unit,
        onHand: round3(ing.onHand),
        onOrder: round3(onOrder),
        reorderLevel: round3(ing.reorderLevel),
        salesQty: round3(d?.salesQty ?? 0),
        useQty: round3(d?.useQty ?? 0),
        wasteQty: round3(d?.wasteQty ?? 0),
        receivedQty: round3(d?.receivedQty ?? 0),
        basis: d?.basis ?? ('none' as const),
        dailyRate: round3(dailyRate),
        coverDays: coverDays === null ? null : Math.round(coverDays * 10) / 10,
        daysToCover,
        forecast: round3(dailyRate * daysToCover),
        packSize: order.packSize === null ? null : round3(order.packSize),
        packs: order.packs,
        suggested: round3(order.suggested),
      }
    })
    .filter((r) => r.suggested > 0)
    .sort((a, b) => {
      const ca = a.coverDays ?? Number.POSITIVE_INFINITY
      const cb = b.coverDays ?? Number.POSITIVE_INFINITY
      return ca - cb || b.suggested - a.suggested
    })
}

export function recommendPurchases(input: ConsumptionInput): Recommendation[] {
  return recommend(demandOf(input), input.ingredients, input.horizon)
}
