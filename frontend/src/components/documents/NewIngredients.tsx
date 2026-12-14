'use client'

import { Fragment, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Checkbox, Table, TBody, TD, TH, THead, TR } from '@/components/ui'
import type { ExtractionPayload, NewIngredientChoice, NewName } from '@/lib/api/types'
import { queries } from '@/lib/api/queries'
import { useUnits } from '@/lib/api/useUnits'
import { unitLabel } from '@/lib/utils/options'
import { CarryUnits } from './CarryUnits'
import { PhoneLabel, cardCell, cardRow, inputCls } from './ExtractionEditor'

type At = NewName['at'][number]

export type NewIngredientRow = { create: boolean; unit: string; categoryId: string }

const nameKey = (name: string) => name.trim().toLowerCase()

export function namedLines(payload: ExtractionPayload | null): { rawName: string }[] {
  if (payload?.kind === 'invoice') return payload.items
  if (payload?.kind === 'recipe')
    return [payload, ...(payload.subRecipes ?? [])].flatMap((recipe) => recipe.items)
  return []
}

const writtenAs = (payload: ExtractionPayload | null, key: string) =>
  namedLines(payload).find((line) => nameKey(line.rawName) === key)?.rawName

export function rowsCarried(
  rows: Record<string, NewIngredientRow>,
  payload: ExtractionPayload | null
): Record<string, NewIngredientRow> {
  return Object.fromEntries(
    Object.entries(rows).filter(([key]) => writtenAs(payload, key) !== undefined)
  )
}

function lineAt(payload: ExtractionPayload, at: At) {
  if (payload.kind === 'invoice') return at.part === null ? payload.items[at.line] : undefined
  if (payload.kind === 'recipe')
    return (at.part === null ? payload : payload.subRecipes?.[at.part])?.items[at.line]
  return undefined
}

function positionsOf(payload: ExtractionPayload, key: string): At[] {
  const carrying =
    (part: number | null) =>
    (items: { rawName: string }[]): At[] =>
      items.flatMap((line, i) => (nameKey(line.rawName) === key ? [{ part, line: i }] : []))
  if (payload.kind === 'invoice') return carrying(null)(payload.items)
  if (payload.kind === 'recipe')
    return [
      ...carrying(null)(payload.items),
      ...(payload.subRecipes ?? []).flatMap((sub, part) => carrying(part)(sub.items)),
    ]
  return []
}

function renamed(payload: ExtractionPayload, at: At[], rawName: string): ExtractionPayload {
  const named =
    (part: number | null) =>
    <T extends { rawName: string }>(items: T[]) =>
      items.map((line, i) =>
        at.some((a) => a.part === part && a.line === i) ? { ...line, rawName } : line
      )
  if (payload.kind === 'invoice') return { ...payload, items: named(null)(payload.items) }
  if (payload.kind === 'recipe')
    return {
      ...payload,
      items: named(null)(payload.items),
      ...(payload.subRecipes && {
        subRecipes: payload.subRecipes.map((sub, part) => ({
          ...sub,
          items: named(part)(sub.items),
        })),
      }),
    }
  return payload
}

export function createNamesOf(
  rows: Record<string, NewIngredientRow>,
  payload: ExtractionPayload | null
): NewIngredientChoice[] {
  return Object.entries(rows).flatMap(([key, row]) => {
    const name = row.create ? writtenAs(payload, key)?.trim() : undefined
    return name ? [{ name, unit: row.unit, categoryId: row.categoryId || null }] : []
  })
}

export function NewIngredients({
  documentId,
  names,
  rows,
  onRows,
  payload,
  onPayload,
}: {
  documentId?: string
  names: NewName[]
  rows: Record<string, NewIngredientRow>
  onRows: (next: Record<string, NewIngredientRow>) => void
  payload: ExtractionPayload
  onPayload: (next: ExtractionPayload) => void
}) {
  const catalogue = useUnits()
  const units = catalogue.filter((u) => !u.id)
  const dimensionOf = (unit: string) => catalogue.find((u) => u.value === unit)?.dimension ?? null
  const carriedBy = (n: NewName, base: string) =>
    (n.units ?? [])
      .filter(
        (unit) =>
          unit !== base && (dimensionOf(unit) === null || dimensionOf(unit) !== dimensionOf(base))
      )
      .map((unit) => ({ unit, known: dimensionOf(unit) !== null }))
  const { data: categories = [] } = useQuery(queries.categories('ingredient'))
  const [movedTo, setMovedTo] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<{ offered: string; at: At[] } | null>(null)
  const keyOf = (n: NewName) => {
    const offered = nameKey(n.rawName)
    const moved = movedTo[offered]
    return moved !== undefined && writtenAs(payload, offered) === undefined ? moved : offered
  }
  const listed = names.filter((n) => writtenAs(payload, keyOf(n)) !== undefined)
  if (listed.length === 0) return null
  const always = payload.kind === 'recipe'
  const rowOf = (n: NewName): NewIngredientRow => {
    const row = rows[keyOf(n)] ?? { create: false, unit: n.unit ?? '', categoryId: '' }
    return always ? { ...row, create: true } : row
  }
  const change = (n: NewName, patch: Partial<NewIngredientRow>) =>
    onRows({ ...rows, [keyOf(n)]: { ...rowOf(n), ...patch } })
  const rename = (n: NewName, rawName: string) => {
    const offered = nameKey(n.rawName)
    const from = keyOf(n)
    const to = nameKey(rawName)
    const at = editing?.offered === offered ? editing.at : positionsOf(payload, from)
    onPayload(renamed(payload, at, rawName))
    if (from !== to && rows[from]) {
      const { [from]: moving, ...others } = rows
      onRows({ ...others, [to]: moving })
    }
    setMovedTo({ ...movedTo, [offered]: to })
  }
  return (
    <section aria-label="New ingredients" className="space-y-2">
      <h3 className="text-sm font-semibold">New ingredients</h3>
      <p className="text-[13px] text-text-muted">
        {payload.kind === 'invoice'
          ? 'Tick a name to add it to the catalogue in the unit and category chosen for it; it is received at the price on its line. A name left unticked is not added.'
          : 'Every name the catalogue lacks is added with the recipe, without a price yet, counted in the unit its lines are written in unless another is chosen here. If the catalogue already holds it under another name, map it instead.'}
      </p>
      <Table className="max-md:block md:[&_td]:px-3 md:[&_th]:px-3">
        <THead className="max-md:hidden">
          <TR>
            {!always && <TH>Create</TH>}
            <TH>Name</TH>
            <TH>Unit</TH>
            <TH>Category</TH>
          </TR>
        </THead>
        <TBody className="max-md:block">
          {listed.map((n) => {
            const offered = nameKey(n.rawName)
            const row = rowOf(n)
            const name =
              (editing?.offered === offered && editing.at[0]
                ? lineAt(payload, editing.at[0])?.rawName
                : writtenAs(payload, keyOf(n))) ?? n.rawName
            const shown = name.trim() || n.rawName
            const carry =
              documentId && payload.kind === 'recipe' && row.create && row.unit
                ? carriedBy(n, row.unit)
                : []
            return (
              <Fragment key={offered}>
                <TR className={cardRow}>
                  {!always && (
                    <TD className={`${cardCell} max-md:order-last max-md:col-span-2`}>
                      <Checkbox
                        label="Create"
                        aria-label={`Create ${shown}`}
                        className="max-md:min-h-11 max-md:min-w-11"
                        checked={row.create}
                        onChange={(e) => change(n, { create: e.target.checked })}
                      />
                    </TD>
                  )}
                  <TD className={`min-w-48 ${cardCell} max-md:col-span-2`}>
                    <PhoneLabel>Name</PhoneLabel>
                    <input
                      aria-label={`Name of new ${shown}`}
                      className={inputCls}
                      value={name}
                      onFocus={() => setEditing({ offered, at: positionsOf(payload, keyOf(n)) })}
                      onBlur={() => setEditing(null)}
                      onChange={(e) => rename(n, e.target.value)}
                    />
                    {n.name !== shown && (
                      <p className="mt-1 text-xs text-text-muted">Added as {n.name}</p>
                    )}
                  </TD>
                  <TD className={`min-w-32 ${cardCell}`}>
                    <PhoneLabel>Unit</PhoneLabel>
                    <select
                      aria-label={`Unit of new ${shown}`}
                      className={inputCls}
                      value={row.unit}
                      onChange={(e) => change(n, { unit: e.target.value })}
                    >
                      <option value="">{always ? 'As the file writes it' : 'Choose a unit'}</option>
                      {units.map((u) => (
                        <option key={u.value} value={u.value}>
                          {unitLabel(u)}
                        </option>
                      ))}
                    </select>
                  </TD>
                  <TD className={`min-w-36 ${cardCell}`}>
                    <PhoneLabel>Category</PhoneLabel>
                    <select
                      aria-label={`Category of ${shown}`}
                      className={inputCls}
                      value={row.categoryId}
                      onChange={(e) => change(n, { categoryId: e.target.value })}
                    >
                      <option value="">Uncategorized</option>
                      {categories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </TD>
                </TR>
                {carry.length > 0 && documentId && (
                  <tr data-carry className="max-md:block">
                    <td colSpan={4} className="px-3 pb-3 pt-0 max-md:block">
                      <CarryUnits
                        key={`${row.unit}:${carry.map((u) => u.unit).join('|')}`}
                        documentId={documentId}
                        name={shown}
                        ingredientId={null}
                        base={row.unit}
                        categoryId={row.categoryId}
                        units={carry}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </TBody>
      </Table>
    </section>
  )
}
