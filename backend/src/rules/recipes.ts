import { BadRequestException } from '@nestjs/common'
import type { ErrorDetail } from '../common/filters/http-exception.filter'
import { bridgedConversion, type IngredientConversion } from '../costing/units'

export type KitchenPart = { name: string; locationId: string | null }

export function assertBuiltHere(what: string, at: string | null, parts: KitchenPart[]) {
  const foreign = [
    ...new Set(
      parts.filter((p) => p.locationId !== null && p.locationId !== at).map((p) => p.name),
    ),
  ]
  if (foreign.length === 0) return
  throw new BadRequestException({
    code: 'RECIPE_OF_OTHER_LOCATION',
    message: `${foreign.join(', ')} ${foreign.length === 1 ? 'is a recipe' : 'are recipes'} of another location; ${what} can only be built on recipes for all locations or for its own location`,
  })
}

export function isPortionUnit(unit: string): boolean {
  const stated = unit.trim().toLowerCase()
  return stated === 'portion' || stated === 'portions'
}

export function componentMeasure(
  component: { name: string; yieldAmount: number | null; yieldUnit: string | null },
  unit: string,
  rules: IngredientConversion[],
): string | null {
  if (isPortionUnit(unit)) return null
  const { yieldAmount, yieldUnit } = component
  if (yieldAmount === null || yieldAmount <= 0 || !yieldUnit) {
    return `${component.name} states no yield in ${unit}; add it in portions, or state what one batch of ${component.name} makes first`
  }
  if (bridgedConversion(1, unit, yieldUnit, rules) !== null) return null
  return `${component.name} yields ${yieldAmount} ${yieldUnit}, and ${unit} does not convert to it; use a unit of the same kind or portions`
}

/* ===== What holds a recipe ===== */

export type RecipeHolders = { parents: string[]; menuItems: string[]; batches: number }

const listed = (names: string[]) => [...new Set(names)].sort((a, b) => a.localeCompare(b))

export function inUseRefusal(
  recipe: string,
  holders: RecipeHolders,
): { message: string; details: ErrorDetail[] } | null {
  const parents = listed(holders.parents)
  const menuItems = listed(holders.menuItems)
  const { batches } = holders
  const sentences: string[] = []
  const details: ErrorDetail[] = []
  if (parents.length === 1) {
    sentences.push(
      `${recipe} is a sub-recipe of ${parents[0]}; remove it from ${parents[0]} or delete ${parents[0]} first`,
    )
  } else if (parents.length > 1) {
    sentences.push(
      `${recipe} is a sub-recipe of ${parents.join(', ')}; remove it from them or delete them first`,
    )
  }
  for (const message of parents) details.push({ field: 'parentRecipe', message })
  if (menuItems.length === 1) {
    sentences.push(`${recipe} is on the menu item ${menuItems[0]}; take it off it first`)
  } else if (menuItems.length > 1) {
    sentences.push(`${recipe} is on the menu items ${menuItems.join(', ')}; take it off them first`)
  }
  for (const message of menuItems) details.push({ field: 'menuItem', message })
  if (batches > 0) {
    sentences.push(
      `${recipe} has ${batches} production ${batches === 1 ? 'batch' : 'batches'} recorded and cannot be deleted`,
    )
    details.push({ field: 'productionBatches', message: String(batches) })
  }
  return sentences.length ? { message: sentences.join('. '), details } : null
}
