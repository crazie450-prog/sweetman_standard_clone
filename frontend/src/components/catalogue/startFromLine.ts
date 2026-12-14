import type { UnitDescriptor } from '@/lib/api/types'
import { stockUnitFor } from '@/lib/api/useUnits'

export type IngredientStart = { line: number; name: string; unit: string }

export function startFromLine(
  lines: { ingredientId: string; unit: string }[],
  searched: { line: number; text: string },
  units: UnitDescriptor[]
): IngredientStart {
  const empty = (i: number) => i >= 0 && i < lines.length && !lines[i].ingredientId
  const line = empty(searched.line) ? searched.line : lines.findIndex((l) => !l.ingredientId)
  const written = line === -1 ? '' : lines[line].unit
  return {
    line,
    name: line === searched.line ? searched.text.trim() : '',
    unit: written ? stockUnitFor(units, written) : '',
  }
}

export function placeOnLine<L>(lines: L[], at: number, line: L): L[] {
  return at === -1 ? [...lines, line] : lines.map((l, i) => (i === at ? line : l))
}
