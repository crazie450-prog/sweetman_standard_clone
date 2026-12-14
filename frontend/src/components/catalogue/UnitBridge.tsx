'use client'

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Modal,
  ModalCancel,
  SelectField,
  TextField,
  useToast,
  useUnsaved,
} from '@/components/ui'
import { ApiError } from '@/lib/api/client'
import { serverMessage } from '@/lib/api/error'
import { queries } from '@/lib/api/queries'
import { unitConversionsService } from '@/lib/api/services'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { unitsReachableFrom, useUnitConversions, useUnits } from '@/lib/api/useUnits'
import { conversionFactor, unitChoices } from './conversionForm'

export type Stuck = {
  ingredientId: string
  ingredient: string
  unit: string
  pricedIn: string
  reason: string
}

export function useUnitBridge(recipeIds: string[]) {
  const queryClient = useQueryClient()
  const units = useUnits()
  const conversions = useUnitConversions()
  const { data: ingredients = [] } = useQuery(queries.ingredients())
  const { can } = useCurrentUser()
  const [stuck, setStuck] = useState<Stuck | null>(null)

  const caught = (e: unknown, lines: { ingredientId: string; unit: string }[]) => {
    if (!(e instanceof ApiError) || e.code !== 'UNIT_NOT_CONVERTIBLE' || !can('manager')) {
      return false
    }
    const rules = queryClient.getQueryData(queries.unitConversions().queryKey) ?? conversions
    for (const line of lines) {
      const ingredient = ingredients.find((i) => i.id === line.ingredientId)
      if (!ingredient) continue
      const reached = unitsReachableFrom(units, ingredient.unit, rules, ingredient.id, recipeIds)
      if (reached.some((u) => u.value === line.unit)) continue
      setStuck({
        ingredientId: ingredient.id,
        ingredient: ingredient.name,
        unit: line.unit,
        pricedIn: ingredient.unit,
        reason: serverMessage(e),
      })
      return true
    }
    return false
  }

  return { stuck, caught, close: () => setStuck(null) }
}

export function UnitBridge({
  stuck,
  recipeId,
  onClose,
  onBridged,
}: {
  stuck: Stuck | null
  recipeId?: string
  onClose: () => void
  onBridged: () => void
}) {
  const units = useUnits()
  const invalidate = useInvalidate()
  const toast = useToast()
  const [form, setForm] = useState({
    fromUnit: stuck?.unit ?? '',
    toUnit: stuck?.pricedIn ?? '',
    factor: '',
  })
  const unsaved = useUnsaved(stuck !== null, form)
  const named = (unit: string) => units.find((u) => u.value === unit)?.label.toLowerCase() ?? unit
  const choices = unitChoices(units)

  const saving = useMutation({
    mutationFn: (factor: number) =>
      unitConversionsService.create({
        recipeId,
        ingredientId: stuck?.ingredientId,
        fromUnit: form.fromUnit,
        toUnit: form.toUnit,
        factor,
      }),
    onSuccess: async () => {
      await invalidate('units')
      toast('success', `Conversion saved for ${stuck?.ingredient ?? 'the ingredient'}`)
      onBridged()
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not save the conversion')),
  })

  function submit() {
    const parsed = conversionFactor(form)
    if ('error' in parsed) {
      toast('danger', parsed.error)
      return
    }
    saving.mutate(parsed.factor)
  }

  return (
    <Modal
      open={stuck !== null}
      onClose={onClose}
      dirty={unsaved}
      title={
        stuck
          ? `How many ${named(form.toUnit)} is one ${named(form.fromUnit)} of ${stuck.ingredient}?`
          : ''
      }
      footer={
        <>
          <ModalCancel onClick={onClose} />
          <Button onClick={submit} disabled={saving.isPending}>
            Save and retry
          </Button>
        </>
      }
    >
      {stuck && (
        <div className="grid gap-4 sm:grid-cols-2">
          <p className="text-sm text-text-muted sm:col-span-2">
            {stuck.reason}{' '}
            {recipeId
              ? `The conversion is kept for ${stuck.ingredient} in this recipe, then the recipe is saved again.`
              : `The conversion is kept for ${stuck.ingredient} in every recipe, then the recipe is created.`}
          </p>
          <SelectField
            label="From unit"
            value={form.fromUnit}
            onChange={(e) => setForm({ ...form, fromUnit: e.target.value })}
            options={choices}
          />
          <SelectField
            label="To unit"
            value={form.toUnit}
            onChange={(e) => setForm({ ...form, toUnit: e.target.value })}
            options={choices}
          />
          <TextField
            label="Factor"
            help="How many of the second unit one of the first weighs or fills"
            placeholder="250"
            inputMode="decimal"
            className="sm:col-span-2"
            value={form.factor}
            onChange={(e) => setForm({ ...form, factor: e.target.value })}
          />
        </div>
      )}
    </Modal>
  )
}
