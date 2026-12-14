'use client'

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, ConfirmDialog, useModalDirty, useToast } from '@/components/ui'
import { documentsService } from '@/lib/api/services'
import { serverMessage } from '@/lib/api/error'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { queries } from '@/lib/api/queries'
import { NumericInput, inputCls } from './ExtractionEditor'

type CarryUnit = { unit: string; known: boolean }

export function CarryUnits({
  documentId,
  name,
  ingredientId,
  base,
  units,
  categoryId,
  optional = false,
}: {
  documentId: string
  name: string
  ingredientId: string | null
  base: string
  units: CarryUnit[]
  categoryId?: string | null
  optional?: boolean
}) {
  const { can } = useCurrentUser()
  const qc = useQueryClient()
  const invalidate = useInvalidate()
  const toast = useToast()
  const [amounts, setAmounts] = useState<Record<string, number | undefined>>({})
  const [confirming, setConfirming] = useState(false)
  const filled = units.filter((u) => Number(amounts[u.unit]) > 0)
  const adding = filled.filter((u) => !u.known).map((u) => u.unit)
  useModalDirty(Object.values(amounts).some((n) => n !== undefined))

  const save = useMutation({
    mutationFn: () =>
      documentsService.saveFileUnits(documentId, {
        ingredients: ingredientId
          ? []
          : [{ name, unit: base, ...(categoryId ? { categoryId } : {}) }],
        conversions: filled.map((u) => ({
          ...(ingredientId ? { ingredientId } : { name }),
          fromUnit: u.unit,
          factor: amounts[u.unit] as number,
        })),
        units: adding,
      }),
    onSuccess: async (result) => {
      setAmounts({})
      setConfirming(false)
      await invalidate('unit-catalogue')
      await qc.invalidateQueries({ queryKey: ['document-file-units', documentId] })
      await qc.invalidateQueries({ queryKey: queries.document(documentId).queryKey })
      toast(
        'success',
        `${result.recorded} ${result.recorded === 1 ? 'conversion' : 'conversions'} recorded for ${name}`
      )
    },
    onError: (e) => {
      setConfirming(false)
      toast('danger', serverMessage(e, 'Could not save the units'))
    },
  })

  if (!can('manager'))
    return (
      <ul className="mt-1 space-y-0.5">
        {units.map((u) => (
          <li key={u.unit} className="text-[13px] text-text-muted">
            {optional
              ? `A manager can add "${u.unit}" to ${name} to cost this line.`
              : `A manager has to add "${u.unit}" to ${name}; ask one, then confirm.`}
          </li>
        ))}
      </ul>
    )

  return (
    <div className="mt-2 space-y-2">
      {units.map((u) => (
        <div key={u.unit} className="flex flex-wrap items-center gap-2 text-sm">
          <span>1 {u.unit} =</span>
          <NumericInput
            label={`One ${u.unit} of ${name} in ${base}`}
            className={`${inputCls} !w-28 text-right`}
            allowEmpty
            value={amounts[u.unit]}
            onValue={(n) => setAmounts((now) => ({ ...now, [u.unit]: n }))}
          />
          <span>{base}</span>
        </div>
      ))}
      <Button
        size="sm"
        variant="secondary"
        aria-label={`Save the units of ${name}`}
        disabled={filled.length === 0 || save.isPending}
        onClick={() => (adding.length > 0 ? setConfirming(true) : save.mutate())}
      >
        Save
      </Button>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => save.mutate()}
        title={
          adding.length === 1
            ? `"${adding[0]}" is not a unit of your organization yet. Add it?`
            : `${adding.join(', ')} are not units of your organization yet. Add them?`
        }
        confirmLabel={adding.length === 1 ? 'Add the unit' : 'Add the units'}
        tone="primary"
        busy={save.isPending}
      >
        {adding.join(', ')} {adding.length === 1 ? 'becomes a unit' : 'become units'} of the
        organization, listed under Settings and offered wherever a unit is chosen. Each is costed
        through the conversion recorded here.
      </ConfirmDialog>
    </div>
  )
}
