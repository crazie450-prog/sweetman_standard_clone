'use client'

import { Button, SelectField, TextField } from '@/components/ui'
import { unitConversionsService, type UnitConversion } from '@/lib/api/services'
import { useUnits } from '@/lib/api/useUnits'
import { unitLabel } from '@/lib/utils/options'

export type ExtraUnit = { id?: string; unit: string; factor: string; to?: string }

export function extraUnitsOf(rules: UnitConversion[], ingredientId: string): ExtraUnit[] {
  return rules
    .filter((r) => r.ingredientId === ingredientId && r.recipeId === null)
    .map((r) => ({ id: r.id, unit: r.fromUnit, factor: String(r.factor), to: r.toUnit }))
}

export const factorOf = (text: string) => Number(text.trim().replace(',', '.'))

export function unsettledExtra(rows: ExtraUnit[]): string | null {
  for (const row of rows) {
    if (!row.unit) return 'Choose a unit for every additional unit, or remove the row'
    const factor = factorOf(row.factor)
    if (!Number.isFinite(factor) || factor <= 0)
      return `Say how much one ${row.unit} is, as a positive number`
  }
  return null
}

export class ExtraUnitsNotSaved extends Error {
  constructor(readonly reason: unknown) {
    super('The additional units were not saved')
  }
}

export async function saveExtraUnits(
  ingredientId: string,
  baseUnit: string,
  before: ExtraUnit[],
  after: ExtraUnit[]
) {
  const kept = new Set(after.flatMap((row) => (row.id ? [row.id] : [])))
  for (const row of before) {
    if (row.id && !kept.has(row.id)) await unitConversionsService.remove(row.id)
  }
  for (const row of after) {
    const factor = factorOf(row.factor)
    const was = before.find((b) => b.id === row.id)
    if (!row.id) {
      await unitConversionsService.create({
        ingredientId,
        fromUnit: row.unit,
        toUnit: baseUnit,
        factor,
      })
    } else if (was && (was.unit !== row.unit || factorOf(was.factor) !== factor)) {
      await unitConversionsService.update(row.id, { fromUnit: row.unit, factor })
    }
  }
}

export function AdditionalUnits({
  baseUnit,
  rows,
  onChange,
}: {
  baseUnit: string
  rows: ExtraUnit[]
  onChange: (rows: ExtraUnit[]) => void
}) {
  const units = useUnits()
  const base = units.find((u) => u.value === baseUnit)
  const offered = (current: string) => [
    { value: '', label: 'Choose a unit' },
    ...units
      .filter(
        (u) =>
          u.value === current ||
          (u.dimension !== base?.dimension && !rows.some((r) => r.unit === u.value))
      )
      .map((u) => ({ value: u.value, label: unitLabel(u) })),
  ]
  const set = (index: number, change: Partial<ExtraUnit>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)))

  return (
    <div className="grid gap-3 sm:col-span-2">
      {rows.length === 0 && (
        <p className="text-sm text-text-muted">
          None yet. Add one for a unit this ingredient is also written in, such as to taste or a
          piece.
        </p>
      )}
      {rows.map((row, index) => (
        <div key={row.id ?? `new-${index}`} className="flex flex-wrap items-end gap-2">
          <SelectField
            label={`Additional unit ${index + 1}`}
            hideLabel
            className="w-full sm:w-auto sm:flex-1"
            value={row.unit}
            onChange={(e) => set(index, { unit: e.target.value })}
            options={offered(row.unit)}
          />
          <span className="pb-2.5 text-sm text-text-muted">=</span>
          <TextField
            label={`${row.unit || 'Additional unit'} in ${row.to ?? baseUnit}`}
            hideLabel
            inputMode="decimal"
            placeholder="0.05"
            className="w-28"
            value={row.factor}
            onChange={(e) => set(index, { factor: e.target.value })}
          />
          <span className="w-10 pb-2.5 text-sm text-text-muted">{row.to ?? baseUnit}</span>
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Remove ${row.unit || 'this unit'}`}
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onChange([...rows, { unit: '', factor: '' }])}
        >
          + Add unit
        </Button>
      </div>
    </div>
  )
}
