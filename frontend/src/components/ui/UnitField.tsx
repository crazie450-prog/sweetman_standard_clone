'use client'

import { SelectField, type SelectFieldProps, type SelectOption } from './Field'
import { unitsReachableFrom, useUnitConversions, useUnits } from '@/lib/api/useUnits'
import { unitLabel } from '@/lib/utils/options'

export interface UnitFieldProps extends Omit<SelectFieldProps, 'options'> {
  pricedIn?: string
  ingredientId?: string
  recipeIds?: string[]
  extraOptions?: { value: string; label: string }[]
  offerUnreached?: boolean
}

export function UnitField({
  pricedIn,
  ingredientId,
  recipeIds,
  extraOptions = [],
  offerUnreached = false,
  ...rest
}: UnitFieldProps) {
  const catalogue = useUnits()
  const conversions = useUnitConversions()
  const reached = unitsReachableFrom(catalogue, pricedIn, conversions, ingredientId, recipeIds)
  const unreached =
    offerUnreached && catalogue.some((u) => u.value === pricedIn)
      ? catalogue.filter((u) => !reached.some((r) => r.value === u.value))
      : []
  const offered: SelectOption[] = [
    ...reached.map((u) => ({ value: u.value, label: unitLabel(u) })),
    ...extraOptions,
    ...unreached.map((u) => ({ value: u.value, label: unitLabel(u), group: 'Needs a conversion' })),
  ]

  const current = typeof rest.value === 'string' ? rest.value : ''
  if (current && !offered.some((o) => o.value === current)) {
    offered.unshift({ value: current, label: current })
  }

  // A unit picked from "Needs a conversion" is marked on the line itself, before
  // save, so the person sees which line will ask for a conversion.
  const needsConversion = unreached.some((u) => u.value === current)
  const error =
    rest.error ??
    (needsConversion && pricedIn
      ? `Does not convert to ${pricedIn} yet; you will be asked for a conversion on save`
      : undefined)

  return <SelectField {...rest} error={error} options={offered} />
}
