'use client'

import { Fragment, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  useModalDirty,
  useToast,
} from '@/components/ui'
import { documentsService } from '@/lib/api/services'
import type { FileUnitsRow } from '@/lib/api/types'
import { serverMessage } from '@/lib/api/error'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { useUnits } from '@/lib/api/useUnits'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { queries } from '@/lib/api/queries'
import { NumericInput, inputCls } from './ExtractionEditor'

export function FileUnits({ documentId, stamp }: { documentId: string; stamp: number }) {
  const units = useUnits()
  const { can } = useCurrentUser()
  const qc = useQueryClient()
  const invalidate = useInvalidate()
  const toast = useToast()
  const [bases, setBases] = useState<Record<string, string>>({})
  const [factors, setFactors] = useState<Record<string, number | undefined>>({})
  const [adopted, setAdopted] = useState<Record<string, boolean>>({})
  const [confirming, setConfirming] = useState(false)
  const { data } = useQuery({
    queryKey: ['document-file-units', documentId, stamp],
    queryFn: () => documentsService.fileUnits(documentId),
  })
  const rows = data?.ingredients ?? []

  const dimensionOf = (unit: string) => units.find((u) => u.value === unit)?.dimension ?? null
  const baseOf = (row: FileUnitsRow) => bases[row.key] ?? (row.ingredientId ? row.unit : '')
  const needed = (row: FileUnitsRow) => {
    const base = baseOf(row)
    if (!base) return []
    return row.units.filter((u) =>
      base === row.unit ? !u.reaches : u.unit !== base && u.dimension !== dimensionOf(base)
    )
  }
  const factorKey = (row: FileUnitsRow, unit: string) => `${row.key}:${baseOf(row)}:${unit}`
  const usable = (u: FileUnitsRow['units'][number]) => u.known !== false || !!adopted[u.unit]
  const newUnits = Object.keys(adopted).filter((unit) => adopted[unit])

  const save = useMutation({
    mutationFn: () => {
      const touched = rows.filter(
        (row) =>
          !!bases[row.key] || needed(row).some((u) => factors[factorKey(row, u.unit)] !== undefined)
      )
      return documentsService.saveFileUnits(documentId, {
        ingredients: touched
          .filter((row) => !row.ingredientId && !!baseOf(row))
          .map((row) => ({ name: row.name, unit: baseOf(row) })),
        conversions: touched.flatMap((row) =>
          needed(row).flatMap((u) => {
            const factor = factors[factorKey(row, u.unit)]
            if (!(Number(factor) > 0) || !usable(u)) return []
            return [
              {
                ...(row.ingredientId ? { ingredientId: row.ingredientId } : { name: row.name }),
                fromUnit: u.unit,
                factor: factor as number,
              },
            ]
          })
        ),
        units: newUnits,
      })
    },
    onSuccess: async (result) => {
      setBases({})
      setFactors({})
      setAdopted({})
      setConfirming(false)
      await invalidate('unit-catalogue')
      await qc.invalidateQueries({ queryKey: ['document-file-units', documentId] })
      await qc.invalidateQueries({ queryKey: queries.document(documentId).queryKey })
      const units = result.units
      toast(
        'success',
        `${units > 0 ? `${units} ${units === 1 ? 'unit' : 'units'} added, ` : ''}${result.added} ${result.added === 1 ? 'ingredient' : 'ingredients'} added, ${result.recorded} ${result.recorded === 1 ? 'conversion' : 'conversions'} recorded for this file`
      )
    },
    onError: (e) => {
      setConfirming(false)
      toast('danger', serverMessage(e, 'Could not save the units for this file'))
    },
  })

  const anything =
    Object.values(bases).some(Boolean) ||
    newUnits.length > 0 ||
    Object.values(factors).some((f) => Number(f) > 0)
  useModalDirty(anything)

  if (rows.length === 0) return null
  return (
    <section className="space-y-2" aria-label="Units across this file">
      <h3 className="text-sm font-semibold">Units across this file</h3>
      <p className="text-[13px] text-text-muted">
        These ingredients are written in units that do not reach the unit they are counted in, here
        or in other recipes of the same file. Settle each once: choose the unit a new ingredient is
        counted in, and say how much one of every other unit is. Every recipe of the file then uses
        it. Any amount may be left blank; its lines are kept with no quantity and cost nothing until
        it is filled in.
      </p>
      <Table>
        <THead>
          <TR>
            <TH>Ingredient</TH>
            <TH>Counted in</TH>
            <TH>Written as</TH>
            <TH className="text-right">One of it is</TH>
          </TR>
        </THead>
        <TBody>
          {rows.map((row) => {
            const base = baseOf(row)
            const missing = needed(row)
            const span = Math.max(1, missing.length)
            const counted = row.ingredientId ? (
              <span>{row.unit}</span>
            ) : (
              <select
                aria-label={`Unit ${row.name} is counted in`}
                className={inputCls}
                value={base}
                disabled={!can('manager')}
                onChange={(e) => setBases((b) => ({ ...b, [row.key]: e.target.value }))}
              >
                <option value="">Choose a unit</option>
                {row.choices.map((unit) => (
                  <option key={unit} value={unit}>
                    {units.find((u) => u.value === unit)?.label ?? unit} ({unit})
                  </option>
                ))}
              </select>
            )
            const head = (
              <>
                <TD rowSpan={span} className="font-medium">
                  {row.name}
                  {!row.ingredientId && (
                    <span className="ml-1 text-[12px] text-text-muted">(new)</span>
                  )}
                </TD>
                <TD rowSpan={span} className="w-52 min-w-44">
                  {counted}
                </TD>
              </>
            )
            if (missing.length === 0)
              return (
                <TR key={row.key}>
                  {head}
                  <TD colSpan={2} className="text-[13px] text-text-muted">
                    {base
                      ? `Every line reaches ${base} now`
                      : `Choose the unit ${row.name} is counted in, then say how much one of every other unit is`}
                  </TD>
                </TR>
              )
            return (
              <Fragment key={row.key}>
                {missing.map((u, i) => (
                  <TR key={`${row.key}:${u.unit}`}>
                    {i === 0 && head}
                    <TD>
                      {u.unit}
                      <span className="ml-1 text-[12px] text-text-muted">
                        ({u.lines} {u.lines === 1 ? 'line' : 'lines'})
                      </span>
                      {u.known === false && (
                        <Checkbox
                          className="mt-1"
                          label={`Add ${u.unit} as a unit`}
                          disabled={!can('manager')}
                          checked={!!adopted[u.unit]}
                          onChange={(e) =>
                            setAdopted((a) => ({ ...a, [u.unit]: e.target.checked }))
                          }
                        />
                      )}
                    </TD>
                    <TD className="text-right">
                      <span className="inline-flex items-center gap-2">
                        <NumericInput
                          label={`How many ${base} one ${u.unit} of ${row.name} is`}
                          className={`${inputCls} w-24 text-right`}
                          allowEmpty
                          disabled={!usable(u)}
                          value={factors[factorKey(row, u.unit)]}
                          onValue={(n) =>
                            setFactors((f) => ({ ...f, [factorKey(row, u.unit)]: n }))
                          }
                        />
                        {base}
                      </span>
                    </TD>
                  </TR>
                ))}
              </Fragment>
            )
          })}
        </TBody>
      </Table>
      {can('manager') ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={!anything || save.isPending}
          onClick={() => (newUnits.length > 0 ? setConfirming(true) : save.mutate())}
        >
          Save units for this file
        </Button>
      ) : (
        <p className="text-[13px] text-text-muted">
          A manager records units and conversions; ask one to settle these, then confirm.
        </p>
      )}
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => save.mutate()}
        title={
          newUnits.length === 1
            ? `"${newUnits[0]}" is not a unit of your organization yet. Add it?`
            : `Add ${newUnits.length} units?`
        }
        confirmLabel={newUnits.length === 1 ? 'Add the unit' : 'Add the units'}
        tone="primary"
        busy={save.isPending}
      >
        {newUnits.join(', ')} {newUnits.length === 1 ? 'becomes a unit' : 'become units'} of the
        organization, listed under Settings and offered wherever a unit is chosen. Each is costed
        through the conversions recorded here.
      </ConfirmDialog>
    </section>
  )
}
