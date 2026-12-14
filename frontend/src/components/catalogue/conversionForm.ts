import type { UnitDescriptor } from '@/lib/api/types'
import { unitLabel } from '@/lib/utils/options'

export function unitChoices(units: UnitDescriptor[]) {
  return [
    { value: '', label: 'Choose a unit' },
    ...units.map((u) => ({ value: u.value, label: unitLabel(u) })),
  ]
}

export function conversionFactor(form: {
  fromUnit: string
  toUnit: string
  factor: string
}): { factor: number } | { error: string } {
  const factor = Number(form.factor.trim().replace(',', '.'))
  if (!form.fromUnit || !form.toUnit) return { error: 'Both units are required' }
  if (!Number.isFinite(factor) || factor <= 0)
    return { error: 'The factor must be a positive number' }
  return { factor }
}
