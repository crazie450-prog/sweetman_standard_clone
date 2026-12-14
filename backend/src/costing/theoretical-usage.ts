import { componentShare } from './costing.core'
import { bridgedConversion, type IngredientConversion } from './units'

export interface VRecipe {
  id: string
  portions: number
  yieldAmount: number | null
  yieldUnit: string | null
  ingredients: { ingredientId: string; quantity: number; unit?: string }[]
  components: { componentId: string; quantity: number; unit: string }[]
}

export interface VMenuItem {
  id: string
  name: string
  recipes: { recipeId: string; portions: number }[]
}

export type ConversionsFor = (ingredientId?: string, recipeId?: string) => IngredientConversion[]

export interface UsageGraph {
  recipes: VRecipe[]
  menuItems: VMenuItem[]
  sales: { menuItemId: string; quantity: number }[]
  units?: Map<string, string>
  conversions?: ConversionsFor
}

function addInto(target: Map<string, number>, source: Map<string, number>, factor: number) {
  for (const [id, qty] of source) target.set(id, (target.get(id) ?? 0) + qty * factor)
}

function inStockUnit(
  line: { ingredientId: string; quantity: number; unit?: string },
  units: Map<string, string>,
  conversions: ConversionsFor,
  recipeId: string,
): number {
  const stockUnit = units.get(line.ingredientId)
  if (!line.unit || !stockUnit) return line.quantity
  const converted = bridgedConversion(
    line.quantity,
    line.unit,
    stockUnit,
    conversions(line.ingredientId, recipeId),
  )
  return converted ?? line.quantity
}

function expandRecipe(
  recipeId: string,
  byId: Map<string, VRecipe>,
  memo: Map<string, Map<string, number>>,
  path: Set<string>,
  units: Map<string, string>,
  conversions: ConversionsFor,
): Map<string, number> {
  const cached = memo.get(recipeId)
  if (cached) return cached
  const recipe = byId.get(recipeId)
  if (!recipe || path.has(recipeId)) return new Map()

  path.add(recipeId)
  const totals = new Map<string, number>()
  for (const i of recipe.ingredients) {
    const qty = inStockUnit(i, units, conversions, recipeId)
    totals.set(i.ingredientId, (totals.get(i.ingredientId) ?? 0) + qty)
  }
  for (const edge of recipe.components) {
    const comp = byId.get(edge.componentId)
    if (!comp) continue
    const childTotals = expandRecipe(edge.componentId, byId, memo, path, units, conversions)
    const rules = [...conversions(undefined, recipeId), ...conversions(undefined, edge.componentId)]
    addInto(totals, childTotals, componentShare(comp, edge, rules))
  }
  path.delete(recipeId)
  memo.set(recipeId, totals)
  return totals
}

const NO_RULES: ConversionsFor = () => []

export function theoreticalUsage(graph: UsageGraph): {
  total: Map<string, number>
  byDish: Map<string, Map<string, number>>
  soldPerDish: Map<string, number>
} {
  const byId = new Map(graph.recipes.map((r) => [r.id, r]))
  const memo = new Map<string, Map<string, number>>()
  const menuById = new Map(graph.menuItems.map((m) => [m.id, m]))
  const units = graph.units ?? new Map<string, string>()
  const conversions = graph.conversions ?? NO_RULES

  const total = new Map<string, number>()
  const byDish = new Map<string, Map<string, number>>()
  const soldPerDish = new Map<string, number>()
  for (const line of graph.sales) {
    const menu = menuById.get(line.menuItemId)
    if (!menu) continue
    soldPerDish.set(menu.id, (soldPerDish.get(menu.id) ?? 0) + line.quantity)
    const mine = byDish.get(menu.id) ?? new Map<string, number>()
    byDish.set(menu.id, mine)
    for (const mir of menu.recipes) {
      const recipe = byId.get(mir.recipeId)
      if (!recipe) continue
      const batch = expandRecipe(recipe.id, byId, memo, new Set(), units, conversions)
      const perPortionFactor = (mir.portions * line.quantity) / Math.max(1, recipe.portions)
      addInto(total, batch, perPortionFactor)
      addInto(mine, batch, perPortionFactor)
    }
  }
  return { total, byDish, soldPerDish }
}
