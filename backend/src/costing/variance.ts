import type { TxType } from '../generated/prisma/client'
import { money, percent } from '../common/utils/decimal'
import {
  theoreticalUsage,
  type ConversionsFor,
  type VMenuItem,
  type VRecipe,
} from './theoretical-usage'

export interface VIngredient {
  id: string
  costPerUnit: number
  category: string
  unit?: string
}

export interface VSale {
  menuItemId: string
  quantity: number
  locationId?: string | null
}

export type StockPeriod = 'before' | 'during' | 'after'

export interface StockMovement {
  ingredientId: string
  locationId: string | null
  type: TxType
  quantity: number
  period: StockPeriod
}

export interface StockHeld {
  ingredientId: string
  locationId: string | null
  onHand: number
}

export interface VarianceInput {
  recipes: VRecipe[]
  menuItems: VMenuItem[]
  sales: VSale[]
  stock: StockMovement[]
  held: StockHeld[]
  ingredients: VIngredient[]
  conversions?: ConversionsFor
}

export interface CategoryVariance {
  category: string
  theoretical: number
  actual: number
  variance: number
}

export interface DishVariance {
  menuItemId: string
  name: string
  quantity: number
  standardCost: number
  actualCost: number
  wasteCost: number
  variance: number
}

export type CoverageState = 'complete' | 'partial' | 'none'

export interface Coverage {
  state: CoverageState
  counted: number
  insufficient: number
}

export interface ActualBasis {
  opening: number
  received: number
  closing: number
  used: number
  corrections: number
}

export interface VarianceReport {
  theoreticalCost: number
  comparedTheoreticalCost: number
  actualCost: number
  variance: number
  variancePct: number | null
  wasteCost: number
  basis: ActualBasis
  coverage: Coverage
  byCategory: CategoryVariance[]
  byDish: DishVariance[]
}

interface StockLine {
  ingredientId: string
  locationId: string | null
  onHand: number
  after: number
  moved: number
  received: number
  used: number
  wasted: number
  counted: boolean
}

const pairKey = (ingredientId: string, locationId: string | null) =>
  `${ingredientId}|${locationId ?? ''}`

type Usage = ReturnType<typeof theoreticalUsage>

function usageByLocation(
  input: VarianceInput,
  units: Map<string, string>,
): Map<string | null, Usage> {
  const soldAt = new Map<string | null, VSale[]>()
  for (const sale of input.sales) {
    const at = sale.locationId ?? null
    const sold = soldAt.get(at) ?? []
    sold.push(sale)
    soldAt.set(at, sold)
  }
  const usage = new Map<string | null, Usage>()
  for (const [locationId, sales] of soldAt) {
    usage.set(
      locationId,
      theoreticalUsage({
        recipes: input.recipes,
        menuItems: input.menuItems,
        sales,
        units,
        conversions: input.conversions,
      }),
    )
  }
  return usage
}

function stockLines(input: VarianceInput, usage: Map<string | null, Usage>): StockLine[] {
  const lines = new Map<string, StockLine>()
  const lineAt = (ingredientId: string, locationId: string | null): StockLine => {
    const key = pairKey(ingredientId, locationId)
    const known = lines.get(key)
    if (known) return known
    const line: StockLine = {
      ingredientId,
      locationId,
      onHand: 0,
      after: 0,
      moved: 0,
      received: 0,
      used: 0,
      wasted: 0,
      counted: false,
    }
    lines.set(key, line)
    return line
  }

  for (const movement of input.stock) {
    if (movement.period === 'after') continue
    const line = lineAt(movement.ingredientId, movement.locationId)
    if (movement.type === 'COUNT' && movement.locationId !== null) line.counted = true
    if (movement.period === 'before') continue
    line.moved += movement.quantity
    if (movement.type === 'RECEIVE') line.received += movement.quantity
    if (movement.type === 'USE') line.used -= movement.quantity
    if (movement.type === 'WASTE') line.wasted -= movement.quantity
  }
  for (const [locationId, { total }] of usage) {
    for (const [ingredientId, qty] of total) if (qty > 0) lineAt(ingredientId, locationId)
  }
  for (const movement of input.stock) {
    if (movement.period !== 'after') continue
    const line = lines.get(pairKey(movement.ingredientId, movement.locationId))
    if (line) line.after += movement.quantity
  }
  for (const held of input.held) {
    const line = lines.get(pairKey(held.ingredientId, held.locationId))
    if (line) line.onHand += held.onHand
  }
  return [...lines.values()]
}

function coverageState(counted: number, insufficient: number): CoverageState {
  if (counted === 0) return 'none'
  return insufficient > 0 ? 'partial' : 'complete'
}

const cents = (value: number) => Math.round(money(value) * 100)

export function foodCostVariance(input: VarianceInput): VarianceReport {
  const menuById = new Map(input.menuItems.map((m) => [m.id, m]))
  const ingById = new Map(input.ingredients.map((i) => [i.id, i]))
  const units = new Map(
    input.ingredients.filter((i) => i.unit).map((i) => [i.id, i.unit as string]),
  )

  const {
    total: theoreticalQty,
    byDish: dishQty,
    soldPerDish,
  } = theoreticalUsage({
    recipes: input.recipes,
    menuItems: input.menuItems,
    sales: input.sales,
    units,
    conversions: input.conversions,
  })

  const theoreticalByCat = new Map<string, number>()
  let theoreticalCost = 0
  for (const [ingredientId, qty] of theoreticalQty) {
    const ing = ingById.get(ingredientId)
    if (!ing) continue
    const cost = qty * ing.costPerUnit
    theoreticalCost += cost
    theoreticalByCat.set(ing.category, (theoreticalByCat.get(ing.category) ?? 0) + cost)
  }

  const usage = usageByLocation(input, units)
  const lines = stockLines(input, usage).flatMap((line) => {
    const ingredient = ingById.get(line.ingredientId)
    return ingredient ? [{ ...line, ingredient }] : []
  })
  const counted = lines.filter((line) => line.counted)
  const countedAt = new Set(counted.map((line) => pairKey(line.ingredientId, line.locationId)))
  const countedIngredient = (ingredientId: string, locationId: string | null) =>
    countedAt.has(pairKey(ingredientId, locationId)) ? ingById.get(ingredientId) : undefined

  let comparedCost = 0
  const comparedByCat = new Map<string, number>()
  const comparedByDish = new Map<string, number>()
  for (const [locationId, { total, byDish }] of usage) {
    for (const [ingredientId, qty] of total) {
      const ing = countedIngredient(ingredientId, locationId)
      if (!ing) continue
      const cost = qty * ing.costPerUnit
      comparedCost += cost
      comparedByCat.set(ing.category, (comparedByCat.get(ing.category) ?? 0) + cost)
    }
    for (const [menuItemId, dishUsage] of byDish) {
      for (const [ingredientId, qty] of dishUsage) {
        const ing = countedIngredient(ingredientId, locationId)
        if (!ing) continue
        comparedByDish.set(
          menuItemId,
          (comparedByDish.get(menuItemId) ?? 0) + qty * ing.costPerUnit,
        )
      }
    }
  }

  const actualByCat = new Map<string, number>()
  const actualByIngredient = new Map<string, number>()
  const wasteByIngredient = new Map<string, number>()
  const valued = { opening: 0, received: 0, closing: 0, used: 0, wasted: 0 }
  for (const { ingredient, onHand, after, moved, received, used, wasted } of counted) {
    const price = ingredient.costPerUnit
    const closing = onHand - after
    const opening = closing - moved
    const actual = (opening + received - closing) * price
    valued.opening += opening * price
    valued.received += received * price
    valued.closing += closing * price
    valued.used += used * price
    valued.wasted += wasted * price
    actualByCat.set(ingredient.category, (actualByCat.get(ingredient.category) ?? 0) + actual)
    actualByIngredient.set(ingredient.id, (actualByIngredient.get(ingredient.id) ?? 0) + actual)
    wasteByIngredient.set(
      ingredient.id,
      (wasteByIngredient.get(ingredient.id) ?? 0) + wasted * price,
    )
  }

  const byDish: DishVariance[] = [...dishQty]
    .map(([menuItemId, dishUsage]) => {
      let standardCost = 0
      let dishActual = 0
      let dishWaste = 0
      for (const [ingredientId, qty] of dishUsage) {
        const ing = ingById.get(ingredientId)
        if (ing) standardCost += qty * ing.costPerUnit
        const across = theoreticalQty.get(ingredientId) ?? 0
        if (across <= 0) continue
        const share = qty / across
        dishActual += share * (actualByIngredient.get(ingredientId) ?? 0)
        dishWaste += share * (wasteByIngredient.get(ingredientId) ?? 0)
      }
      const standard = money(standardCost)
      const actual = money(dishActual)
      const compared = money(comparedByDish.get(menuItemId) ?? 0)
      return {
        menuItemId,
        name: menuById.get(menuItemId)?.name ?? '',
        quantity: soldPerDish.get(menuItemId) ?? 0,
        standardCost: standard,
        actualCost: actual,
        wasteCost: money(dishWaste),
        variance: money(actual - compared),
      }
    })
    .sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance))

  const categories = new Set<string>([...theoreticalByCat.keys(), ...actualByCat.keys()])
  const byCategory: CategoryVariance[] = [...categories]
    .map((category) => {
      const theoretical = money(theoreticalByCat.get(category) ?? 0)
      const actual = money(actualByCat.get(category) ?? 0)
      const compared = money(comparedByCat.get(category) ?? 0)
      return { category, theoretical, actual, variance: money(actual - compared) }
    })
    .sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance))

  const opening = cents(valued.opening)
  const received = cents(valued.received)
  const closing = cents(valued.closing)
  const used = cents(valued.used)
  const wasted = cents(valued.wasted)
  const actual = opening + received - closing
  const insufficient = lines.length - counted.length

  theoreticalCost = money(theoreticalCost)
  const comparedTheoreticalCost = money(comparedCost)
  const actualCost = actual / 100
  const variance = money(actualCost - comparedTheoreticalCost)
  return {
    theoreticalCost,
    comparedTheoreticalCost,
    actualCost,
    variance,
    variancePct: percent(variance, comparedTheoreticalCost),
    wasteCost: wasted / 100,
    basis: {
      opening: opening / 100,
      received: received / 100,
      closing: closing / 100,
      used: used / 100,
      corrections: (actual - used - wasted) / 100,
    },
    coverage: {
      state: coverageState(counted.length, insufficient),
      counted: counted.length,
      insufficient,
    },
    byCategory,
    byDish,
  }
}
