'use client'

import { useState } from 'react'
import { Badge, Button, Checkbox, Table, TBody, TD, TH, THead, TR } from '@/components/ui'
import { useRestaurantDay } from '@/lib/utils/restaurant-day'
import type {
  ExtractionPayload,
  InvoiceLineKind,
  LineMatch,
  MatchKind,
  ReviewIssue,
  SubRecipe,
} from '@/lib/api/types'
import { roundMoney, roundRate } from '@/lib/utils/money'
import { useUnits } from '@/lib/api/useUnits'
import { CarryUnits } from './CarryUnits'
import { IssueNotes, LineWithNotes, issuesAt, markOf } from './issues'
import { unitLabel } from '@/lib/utils/options'

export const inputCls =
  'w-full rounded-lg border border-border bg-bg px-2.5 py-1.5 text-sm focus:border-primary-500 focus:outline-none'

const LINE_KINDS: { value: InvoiceLineKind; label: string }[] = [
  { value: 'product', label: 'Product' },
  { value: 'charge', label: 'Charge' },
  { value: 'credit', label: 'Credit' },
]

const kindCls =
  'rounded-lg border border-border bg-bg px-2 py-1 text-[13px] focus:border-primary-500 focus:outline-none'

export const cardRow = 'max-md:grid max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-2 max-md:p-3'
export const cardCell = 'max-md:block max-md:w-auto max-md:min-w-0 max-md:p-0'
const removeCls =
  'text-text-muted hover:text-danger-700 max-md:inline-flex max-md:size-11 max-md:items-center max-md:justify-center max-md:rounded-lg max-md:border max-md:border-border'
const addCls = 'max-md:h-11 max-md:min-w-11'

export function PhoneLabel({ children }: { children: string }) {
  return (
    <span aria-hidden className="mb-1 block text-xs text-text-muted md:hidden">
      {children}
    </span>
  )
}

const MATCHED_BY: Record<MatchKind, string> = {
  sku: 'SKU',
  vendorProduct: 'vendor product',
  name: 'name',
  alias: 'alias',
  plural: 'plural',
  prep: 'prep',
}

function MatchedTo({
  name,
  match,
  accepted,
  onAccept,
}: {
  name: string
  match?: LineMatch
  accepted?: string
  onAccept?: (ingredientId: string | null) => void
}) {
  const ingredient = match?.ingredient
  if (!match || !ingredient) return <span className="text-text-muted">—</span>
  if (match.conflict)
    return (
      <div className="space-y-1">
        <p className="break-words text-[13px] text-warning-700 dark:text-warning-100">
          Code: {ingredient.name}; name: {match.conflict.name}
        </p>
        {onAccept && (
          <select
            aria-label={`Ingredient for ${name}`}
            className={kindCls}
            value={accepted ?? ''}
            onChange={(e) => onAccept(e.target.value || null)}
          >
            <option value="">Choose one</option>
            <option value={ingredient.id}>{ingredient.name} (code)</option>
            <option value={match.conflict.id}>{match.conflict.name} (name)</option>
          </select>
        )}
      </div>
    )
  return (
    <div className="space-y-1">
      <p className="break-words">
        {ingredient.name}{' '}
        <span className="text-text-muted">({MATCHED_BY[match.via ?? 'name']})</span>
      </p>
      {match.needsAccept && onAccept && (
        <Checkbox
          label="Accept"
          aria-label={`Accept ${ingredient.name} for ${name}`}
          checked={accepted === ingredient.id}
          onChange={(e) => onAccept(e.target.checked ? ingredient.id : null)}
        />
      )}
    </div>
  )
}

export function UnitPicker({
  value,
  onUnit,
  label,
  mark = '',
  kind,
  written,
  writtenRefused = false,
  title,
}: {
  value: string
  onUnit: (next: string) => void
  label: string
  mark?: string
  kind?: string | null
  written?: string
  writtenRefused?: boolean
  title?: string
}) {
  const units = useUnits()
  const offered = kind ? units.filter((u) => u.dimension === kind) : units
  const listed = (unit: string) => offered.some((u) => u.value === unit)
  const spelled = value.trim().toLowerCase()
  const alias = units.find(
    (u) =>
      u.value !== value &&
      [u.value, u.label.toLowerCase()].some((name) => spelled === name || spelled === `${name}s`)
  )
  const portion = spelled === 'portion' || spelled === 'portions'
  const known = !value || portion || !!alias || units.some((u) => u.value === value)
  const invalid = mark.includes('danger')
  return (
    <select
      aria-label={label}
      aria-invalid={invalid}
      title={title}
      className={`${inputCls} ${mark}`}
      value={value}
      onChange={(e) => onUnit(e.target.value)}
    >
      <option value="">No unit</option>
      {written === undefined ? (
        <>
          {!known && <option value={value}>{value} (as written)</option>}
          {portion && <option value={value}>Portion ({value})</option>}
          {alias && (
            <option value={value}>
              {alias.label} ({value})
            </option>
          )}
        </>
      ) : (
        <>
          {written && !listed(written) && (
            <option value={written} disabled={writtenRefused}>
              {written} ({writtenRefused ? 'not accepted' : 'as written'})
            </option>
          )}
          {value && value !== written && !listed(value) && <option value={value}>{value}</option>}
        </>
      )}
      {offered.map((u) => (
        <option key={u.value} value={u.value}>
          {unitLabel(u)}
        </option>
      ))}
    </select>
  )
}

export function NumericInput({
  value,
  onValue,
  className,
  allowEmpty = false,
  label,
  disabled,
  placeholder,
}: {
  value: number | undefined
  onValue: (next: number | undefined) => void
  className?: string
  allowEmpty?: boolean
  label?: string
  disabled?: boolean
  placeholder?: string
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      inputMode="decimal"
      aria-label={label}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      value={draft ?? (value === undefined ? '' : String(value))}
      onChange={(e) => {
        const raw = e.target.value
        setDraft(raw)
        if (raw.trim() === '') {
          if (allowEmpty) onValue(undefined)
          return
        }
        const parsed = Number(raw.replace(',', '.'))
        if (Number.isFinite(parsed)) onValue(parsed)
      }}
      onBlur={() => setDraft(null)}
    />
  )
}

export type Conversion = {
  from: { quantity: number; unit: string; unitPrice?: number }
  to: string
  amount?: number
}

export function withoutLine<T>(byLine: Record<number, T>, removed: number): Record<number, T> {
  return Object.fromEntries(
    Object.entries(byLine).flatMap(([at, value]) => {
      const line = Number(at)
      if (line === removed) return []
      return [[line > removed ? line - 1 : line, value]]
    })
  )
}

const KIND_WORDS: Record<string, string> = {
  mass: 'a weight',
  volume: 'a volume',
  count: 'a count',
}

function LineUnit({
  name,
  unit,
  written,
  ingredient,
  refused,
  conversion,
  mark,
  onUnit,
  onAmount,
}: {
  name: string
  unit: string
  written?: string
  ingredient?: { name: string; unit: string } | null
  refused: boolean
  conversion?: Conversion
  mark: string
  onUnit: (next: string) => void
  onAmount: (amount: number | undefined) => void
}) {
  const units = useUnits()
  const kindOf = (value: string) => units.find((u) => u.value === value)?.dimension ?? null
  const shown = conversion?.to ?? unit
  const kind = kindOf(shown)
  const title = [
    `${shown || 'No unit'}: ${kind ? (KIND_WORDS[kind] ?? `a unit of its own (${kind})`) : 'not a unit of measure'}`,
    ingredient ? `${ingredient.name} is counted in ${ingredient.unit}` : null,
  ]
    .filter(Boolean)
    .join('; ')
  return (
    <div className="space-y-1">
      <UnitPicker
        label={`Unit of ${name}`}
        value={shown}
        onUnit={onUnit}
        mark={mark}
        kind={ingredient ? kindOf(ingredient.unit) : null}
        written={written ?? unit}
        writtenRefused={refused}
        title={title}
      />
      {conversion && (
        <div
          role="group"
          aria-label={`Convert ${name} to ${conversion.to}`}
          className="flex flex-wrap items-center gap-1 text-[13px]"
        >
          <span>
            {conversion.from.quantity} {conversion.from.unit} =
          </span>
          <NumericInput
            allowEmpty
            label={`${conversion.from.quantity} ${conversion.from.unit} of ${name} in ${conversion.to}`}
            className={`${inputCls} w-24 text-right`}
            value={conversion.amount}
            onValue={onAmount}
          />
          <span>{conversion.to}</span>
        </div>
      )}
    </div>
  )
}

export function ExtractionEditor({
  documentId,
  payload,
  onChange,
  issues = [],
  accepted = {},
  onAccept,
  matches,
  acceptedMatches = {},
  onAcceptMatch,
  written = {},
  converting = {},
  onConverting,
  onRemoveLine,
}: {
  documentId?: string
  payload: ExtractionPayload
  onChange: (next: ExtractionPayload) => void
  issues?: ReviewIssue[]
  accepted?: Record<number, string>
  onAccept?: (line: number, message: string | null) => void
  matches?: LineMatch[]
  acceptedMatches?: Record<number, string>
  onAcceptMatch?: (line: number, ingredientId: string | null) => void
  written?: Record<number, string>
  converting?: Record<number, Conversion>
  onConverting?: (next: Record<number, Conversion>) => void
  onRemoveLine?: (line: number) => void
}) {
  const { latest } = useRestaurantDay()
  const units = useUnits()
  const at = (line: number | undefined, field?: string) => issuesAt(issues, { line, field })
  if (payload.kind === 'invoice') {
    // an edited line has been looked at: the reading's review flag goes
    const setItem = (i: number, patch: Partial<(typeof payload.items)[number]>) =>
      onChange({
        ...payload,
        items: payload.items.map((it, j) => (j === i ? { ...it, ...patch, check: undefined } : it)),
      })
    const setPricing = (i: number, patch: { quantity?: number; unitPrice?: number }) => {
      const line = { ...payload.items[i], ...patch }
      setItem(
        i,
        line.lineTotal === undefined || line.unitPrice === undefined
          ? patch
          : { ...patch, lineTotal: roundMoney(line.quantity * line.unitPrice) }
      )
    }
    const kindOf = (unit: string) => units.find((u) => u.value === unit)?.dimension ?? null
    const pickedOf = (i: number) => {
      const match = matches?.[i]
      return match?.conflict && acceptedMatches[i] === match.conflict.id
        ? match.conflict
        : match?.ingredient
    }
    const others = (i: number) =>
      Object.fromEntries(Object.entries(converting).filter(([at]) => Number(at) !== i))
    const unitOf = (i: number, next: string) => {
      const it = payload.items[i]
      const was = converting[i]?.from ?? {
        quantity: it.quantity,
        unit: it.unit,
        unitPrice: it.unitPrice,
      }
      const same = !!kindOf(next) && kindOf(next) === kindOf(was.unit)
      if (!onConverting || next === was.unit || !was.unit || same) {
        onConverting?.(others(i))
        setItem(i, next === was.unit ? was : { ...was, unit: next })
        return
      }
      onConverting({ ...others(i), [i]: { from: was, to: next } })
      setItem(i, was)
    }
    const amountOf = (i: number, amount: number | undefined) => {
      const conversion = converting[i]
      if (!conversion || !onConverting) return
      onConverting({ ...converting, [i]: { ...conversion, amount } })
      const { from, to } = conversion
      setItem(
        i,
        amount !== undefined && amount > 0
          ? {
              quantity: amount,
              unit: to,
              unitPrice:
                from.unitPrice === undefined
                  ? undefined
                  : roundRate((from.unitPrice * from.quantity) / amount),
            }
          : from
      )
    }
    return (
      <div className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="text-sm">
            <span className="mb-1 block text-text-muted">Vendor</span>
            <input
              className={`${inputCls} ${markOf(at(undefined, 'vendorName'))}`}
              value={payload.vendorName ?? ''}
              onChange={(e) => onChange({ ...payload, vendorName: e.target.value })}
            />
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-text-muted">Invoice number</span>
            <input
              className={`${inputCls} ${markOf(at(undefined, 'number'))}`}
              value={payload.number ?? ''}
              onChange={(e) => onChange({ ...payload, number: e.target.value })}
            />
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-text-muted">Invoice date</span>
            <input
              type="date"
              className={`${inputCls} ${markOf(at(undefined, 'invoiceDate'))}`}
              max={latest}
              value={payload.invoiceDate ?? ''}
              onChange={(e) => onChange({ ...payload, invoiceDate: e.target.value || undefined })}
            />
          </label>
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="text-sm">
            <span className="mb-1 block text-text-muted">Printed subtotal</span>
            <NumericInput
              allowEmpty
              className={`${inputCls} text-right ${markOf(at(undefined, 'subtotal'))}`}
              value={payload.subtotal ?? undefined}
              onValue={(n) => onChange({ ...payload, subtotal: n })}
            />
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-text-muted">Printed total</span>
            <NumericInput
              allowEmpty
              className={`${inputCls} text-right ${markOf(at(undefined, 'total'))}`}
              value={payload.total ?? undefined}
              onValue={(n) => onChange({ ...payload, total: n })}
            />
          </label>
        </div>
        <IssueNotes
          issues={[
            ...at(undefined, 'vendorName'),
            ...at(undefined, 'number'),
            ...at(undefined, 'invoiceDate'),
            ...at(undefined, 'subtotal'),
            ...at(undefined, 'total'),
          ]}
        />
        <Table className="max-md:block">
          <THead className="max-md:hidden">
            <TR>
              <TH>Item</TH>
              <TH>Code</TH>
              {matches && <TH>Matched to</TH>}
              <TH className="text-right">Qty</TH>
              <TH>Unit</TH>
              <TH className="text-right">Unit price</TH>
              <TH className="text-right">Total price</TH>
              <TH />
            </TR>
          </THead>
          <TBody className="max-md:block">
            {payload.items.map((it, i) => {
              const name = it.rawName.trim() || `line ${i + 1}`
              return (
                <LineWithNotes
                  key={i}
                  issues={at(i)}
                  span={matches ? 8 : 7}
                  stacked
                  extra={(() => {
                    const jump = at(i).find((issue) => issue.code === 'PRICE_FAR_FROM_USUAL')
                    if (!jump || !onAccept) return undefined
                    return (
                      <Checkbox
                        className="mt-1.5"
                        label="Accept this price"
                        aria-label={`Accept the price of ${name}`}
                        checked={accepted[i] === jump.message}
                        onChange={(e) => onAccept(i, e.target.checked ? jump.message : null)}
                      />
                    )
                  })()}
                >
                  <TR className={cardRow}>
                    <TD className={`w-1/3 min-w-48 ${cardCell} max-md:col-span-2`}>
                      <PhoneLabel>Item</PhoneLabel>
                      <input
                        aria-label={`Name of line ${i + 1}`}
                        className={`${inputCls} ${markOf(at(i, 'rawName'))}`}
                        value={it.rawName}
                        onChange={(e) => setItem(i, { rawName: e.target.value })}
                      />
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <select
                          aria-label={`Kind of ${name}`}
                          className={kindCls}
                          value={it.kind ?? 'product'}
                          onChange={(e) =>
                            setItem(i, {
                              kind: LINE_KINDS.find((k) => k.value === e.target.value)?.value,
                            })
                          }
                        >
                          {LINE_KINDS.map((k) => (
                            <option key={k.value} value={k.value}>
                              {k.label}
                            </option>
                          ))}
                        </select>
                        {it.kind === 'charge' && <Badge tone="warning">charge, not stock</Badge>}
                      </div>
                    </TD>
                    <TD className={`min-w-24 ${cardCell}`}>
                      <PhoneLabel>Code</PhoneLabel>
                      <input
                        aria-label={`Code of ${name}`}
                        className={inputCls}
                        value={it.sku ?? ''}
                        onChange={(e) => setItem(i, { sku: e.target.value })}
                      />
                    </TD>
                    {matches && (
                      <TD className={`min-w-40 ${cardCell}`}>
                        <PhoneLabel>Matched to</PhoneLabel>
                        <MatchedTo
                          name={name}
                          match={matches[i]}
                          accepted={acceptedMatches[i]}
                          onAccept={
                            onAcceptMatch
                              ? (ingredientId) => onAcceptMatch(i, ingredientId)
                              : undefined
                          }
                        />
                      </TD>
                    )}
                    <TD className={`min-w-24 ${cardCell}`}>
                      <PhoneLabel>Qty</PhoneLabel>
                      <NumericInput
                        label={`Quantity of ${name}`}
                        className={`${inputCls} text-right ${markOf(at(i, 'quantity'))}`}
                        value={it.quantity}
                        onValue={(n) => setPricing(i, { quantity: n ?? 0 })}
                      />
                    </TD>
                    <TD className={`min-w-32 ${cardCell}`}>
                      <PhoneLabel>Unit</PhoneLabel>
                      <LineUnit
                        name={name}
                        unit={it.unit}
                        written={written[i]}
                        ingredient={pickedOf(i)}
                        refused={at(i, 'unit').some((issue) => issue.severity === 'error')}
                        conversion={converting[i]}
                        mark={markOf(at(i, 'unit'))}
                        onUnit={(next) => unitOf(i, next)}
                        onAmount={(amount) => amountOf(i, amount)}
                      />
                    </TD>
                    <TD className={`min-w-28 ${cardCell}`}>
                      <PhoneLabel>Unit price</PhoneLabel>
                      <NumericInput
                        allowEmpty
                        label={`Unit price of ${name}`}
                        className={`${inputCls} text-right ${markOf(at(i, 'unitPrice'))}`}
                        value={it.unitPrice}
                        onValue={(n) => setPricing(i, { unitPrice: n })}
                      />
                    </TD>
                    <TD className={`min-w-28 ${cardCell}`}>
                      <PhoneLabel>Total price</PhoneLabel>
                      <NumericInput
                        allowEmpty
                        label={`Total price of ${name}`}
                        className={`${inputCls} text-right ${markOf(at(i, 'lineTotal'))}`}
                        value={it.lineTotal}
                        onValue={(n) => setItem(i, { lineTotal: n })}
                      />
                    </TD>
                    <TD className={`w-10 text-right ${cardCell} max-md:col-span-2`}>
                      <button
                        type="button"
                        aria-label="Remove line"
                        className={removeCls}
                        onClick={() =>
                          onRemoveLine
                            ? onRemoveLine(i)
                            : onChange({
                                ...payload,
                                items: payload.items.filter((_, j) => j !== i),
                              })
                        }
                      >
                        ✕
                      </button>
                    </TD>
                  </TR>
                </LineWithNotes>
              )
            })}
          </TBody>
        </Table>
        <Button
          size="sm"
          variant="secondary"
          className={addCls}
          onClick={() =>
            onChange({
              ...payload,
              items: [...payload.items, { rawName: '', quantity: 0, unit: '', unitPrice: 0 }],
            })
          }
        >
          Add line
        </Button>
      </div>
    )
  }

  if (payload.kind === 'sales') {
    const setItem = (i: number, patch: Partial<(typeof payload.items)[number]>) =>
      onChange({
        ...payload,
        items: payload.items.map((it, j) => (j === i ? { ...it, ...patch } : it)),
      })
    return (
      <div className="space-y-3">
        <label className="block text-sm sm:w-56">
          <span className="mb-1 block text-text-muted">Sales date</span>
          <input
            type="date"
            className={`${inputCls} ${markOf(at(undefined, 'date'))}`}
            max={latest}
            value={payload.date ?? ''}
            onChange={(e) => onChange({ ...payload, date: e.target.value || undefined })}
          />
          <span className="mt-1 block text-xs text-text-muted">
            Empty records the sales on the day they are confirmed
          </span>
        </label>
        <IssueNotes issues={at(undefined, 'date')} />
        <Table>
          <THead>
            <TR>
              <TH>Menu item</TH>
              <TH className="text-right">Qty</TH>
              <TH className="text-right">Unit price</TH>
              <TH />
            </TR>
          </THead>
          <TBody>
            {payload.items.map((it, i) => (
              <LineWithNotes key={i} issues={at(i)} span={4}>
                <TR>
                  <TD>
                    <input
                      className={`${inputCls} ${markOf(at(i, 'menuItemName'))}`}
                      value={it.menuItemName}
                      onChange={(e) => setItem(i, { menuItemName: e.target.value })}
                    />
                  </TD>
                  <TD className="min-w-24">
                    <NumericInput
                      className={`${inputCls} text-right ${markOf(at(i, 'quantity'))}`}
                      value={it.quantity}
                      onValue={(n) => setItem(i, { quantity: n ?? 0 })}
                    />
                  </TD>
                  <TD className="min-w-28">
                    <NumericInput
                      className={`${inputCls} text-right`}
                      value={it.unitPrice}
                      onValue={(n) => setItem(i, { unitPrice: n ?? 0 })}
                    />
                  </TD>
                  <TD className="w-10 text-right">
                    <button
                      type="button"
                      aria-label="Remove line"
                      className={removeCls}
                      onClick={() =>
                        onChange({ ...payload, items: payload.items.filter((_, j) => j !== i) })
                      }
                    >
                      ✕
                    </button>
                  </TD>
                </TR>
              </LineWithNotes>
            ))}
          </TBody>
        </Table>
        <Button
          size="sm"
          variant="secondary"
          className={addCls}
          onClick={() =>
            onChange({
              ...payload,
              items: [...payload.items, { menuItemName: '', quantity: 0, unitPrice: 0 }],
            })
          }
        >
          Add line
        </Button>
      </div>
    )
  }

  if (payload.kind === 'recipe') {
    const subs = payload.subRecipes ?? []
    const setSub = (i: number, next: SubRecipe) =>
      onChange({ ...payload, subRecipes: subs.map((s, j) => (j === i ? next : s)) })
    return (
      <div className="space-y-5">
        <RecipeFields
          recipe={payload}
          onRecipe={(next) => onChange({ ...payload, ...next })}
          title="Recipe name"
          part={null}
          issues={issues}
          documentId={documentId}
        />
        {subs.map((sub, i) => (
          <section
            key={i}
            aria-label={`Sub-recipe ${sub.name || i + 1}`}
            className="space-y-3 rounded-lg border border-border p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium">
                Sub-recipe, used in {payload.name || 'this recipe'}
              </p>
              <button
                type="button"
                className="shrink-0 whitespace-nowrap text-sm text-text-muted hover:text-danger-700 max-md:min-h-11 max-md:px-2"
                onClick={() => onChange({ ...payload, subRecipes: subs.filter((_, j) => j !== i) })}
              >
                Remove sub-recipe
              </button>
            </div>
            <RecipeFields
              recipe={sub}
              onRecipe={(next) => setSub(i, next)}
              title="Name of the sub-recipe"
              part={i}
              issues={issues}
              documentId={documentId}
            />
          </section>
        ))}
      </div>
    )
  }

  const setDish = (i: number, patch: Partial<(typeof payload.items)[number]>) =>
    onChange({
      ...payload,
      items: payload.items.map((it, j) => (j === i ? { ...it, ...patch } : it)),
    })

  return (
    <div className="space-y-3">
      <label className="block text-sm">
        <span className="mb-1 block text-text-muted">Menu name</span>
        <input
          className={`${inputCls} ${markOf(at(undefined, 'name'))}`}
          value={payload.name}
          onChange={(e) => onChange({ ...payload, name: e.target.value })}
        />
        <IssueNotes issues={at(undefined, 'name')} />
      </label>
      <Table>
        <THead>
          <TR>
            <TH>Dish</TH>
            <TH className="text-right">Price</TH>
            <TH>Section</TH>
            <TH />
          </TR>
        </THead>
        <TBody>
          {payload.items.map((it, i) => (
            <LineWithNotes key={i} issues={at(i)} span={4}>
              <TR>
                <TD className="w-3/5 min-w-48">
                  <input
                    aria-label={`Dish ${i + 1}`}
                    className={`${inputCls} ${markOf(at(i, 'name'))}`}
                    value={it.name}
                    onChange={(e) => setDish(i, { name: e.target.value })}
                  />
                </TD>
                <TD className="w-28 min-w-24">
                  <NumericInput
                    label={`Price of dish ${i + 1}`}
                    className={`${inputCls} text-right ${markOf(at(i, 'price'))}`}
                    value={it.price}
                    onValue={(n) => setDish(i, { price: n ?? 0 })}
                  />
                </TD>
                <TD className="w-40 min-w-32">
                  <input
                    aria-label={`Section of dish ${i + 1}`}
                    className={inputCls}
                    value={it.section ?? ''}
                    onChange={(e) => setDish(i, { section: e.target.value })}
                  />
                </TD>
                <TD className="w-10 text-right">
                  <button
                    type="button"
                    aria-label="Remove dish"
                    className={removeCls}
                    onClick={() =>
                      onChange({ ...payload, items: payload.items.filter((_, j) => j !== i) })
                    }
                  >
                    ✕
                  </button>
                </TD>
              </TR>
            </LineWithNotes>
          ))}
        </TBody>
      </Table>
      <Button
        size="sm"
        variant="secondary"
        className={addCls}
        onClick={() => onChange({ ...payload, items: [...payload.items, { name: '', price: 0 }] })}
      >
        Add dish
      </Button>
    </div>
  )
}

function RecipeFields({
  recipe,
  onRecipe,
  title,
  part,
  issues,
  documentId,
}: {
  recipe: SubRecipe
  onRecipe: (next: SubRecipe) => void
  title: string
  part: number | null
  issues: ReviewIssue[]
  documentId?: string
}) {
  const at = (line: number | undefined, field?: string) => issuesAt(issues, { part, line, field })
  // an edited line has been looked at: the reading's review flag goes
  const setItem = (i: number, patch: Partial<SubRecipe['items'][number]>) =>
    onRecipe({
      ...recipe,
      items: recipe.items.map((it, j) => (j === i ? { ...it, ...patch, check: undefined } : it)),
    })
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-4">
        <label className="text-sm sm:col-span-4">
          <span className="mb-1 block text-text-muted">{title}</span>
          <input
            className={`${inputCls} ${markOf(at(undefined, 'name'))}`}
            value={recipe.name}
            onChange={(e) => onRecipe({ ...recipe, name: e.target.value })}
          />
          <IssueNotes issues={at(undefined, 'name')} />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-text-muted">Portions</span>
          <NumericInput
            allowEmpty
            className={inputCls}
            value={recipe.portions}
            onValue={(n) => onRecipe({ ...recipe, portions: n })}
          />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-text-muted">Yield qty</span>
          <NumericInput
            allowEmpty
            className={inputCls}
            value={recipe.yieldQty}
            onValue={(n) => onRecipe({ ...recipe, yieldQty: n })}
          />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-text-muted">Yield unit</span>
          <UnitPicker
            label={`Yield unit of ${recipe.name || 'the recipe'}`}
            value={recipe.yieldUnit ?? ''}
            onUnit={(unit) => onRecipe({ ...recipe, yieldUnit: unit })}
            mark={markOf(at(undefined, 'yield'))}
          />
        </label>
        <div className="sm:col-span-4">
          <IssueNotes issues={at(undefined, 'yield')} />
        </div>
      </div>
      <Table>
        <THead>
          <TR>
            <TH>Ingredient</TH>
            <TH className="text-right">Qty</TH>
            <TH>Unit</TH>
            <TH />
          </TR>
        </THead>
        <TBody>
          {recipe.items.map((it, i) => (
            <LineWithNotes
              key={i}
              issues={at(i)}
              span={4}
              extra={at(i).flatMap((issue) =>
                documentId && issue.code === 'UNIT_NOT_CARRIED' && issue.carry?.ingredientId
                  ? [
                      <CarryUnits
                        key={issue.carry.unit}
                        documentId={documentId}
                        name={issue.carry.name}
                        ingredientId={issue.carry.ingredientId}
                        base={issue.carry.base}
                        units={[{ unit: issue.carry.unit, known: issue.carry.known }]}
                        optional={issue.severity === 'warning'}
                      />,
                    ]
                  : []
              )}
            >
              <TR>
                <TD className="w-3/5 min-w-48">
                  <input
                    aria-label={`Line ${i + 1} name`}
                    className={`${inputCls} ${markOf(at(i, 'rawName'))}`}
                    value={it.rawName}
                    onChange={(e) => setItem(i, { rawName: e.target.value })}
                  />
                </TD>
                <TD className="w-28 min-w-24">
                  <NumericInput
                    className={`${inputCls} text-right ${markOf(at(i, 'quantity'))}`}
                    value={it.amountMissing ? undefined : it.quantity}
                    placeholder="no amount"
                    allowEmpty
                    onValue={(n) =>
                      setItem(i, {
                        quantity: n ?? 0,
                        quantityText: undefined,
                        amountMissing: n === undefined ? true : undefined,
                      })
                    }
                  />
                </TD>
                <TD className="w-56 min-w-48">
                  <UnitPicker
                    label={`Unit of ${it.rawName || `line ${i + 1}`}`}
                    value={it.unit}
                    onUnit={(unit) => setItem(i, { unit, amountMissing: undefined })}
                    mark={markOf(at(i, 'unit'))}
                  />
                </TD>
                <TD className="w-10 text-right">
                  <button
                    type="button"
                    aria-label="Remove line"
                    className={removeCls}
                    onClick={() =>
                      onRecipe({ ...recipe, items: recipe.items.filter((_, j) => j !== i) })
                    }
                  >
                    ✕
                  </button>
                </TD>
              </TR>
            </LineWithNotes>
          ))}
        </TBody>
      </Table>
      <Button
        size="sm"
        variant="secondary"
        className={addCls}
        onClick={() =>
          onRecipe({ ...recipe, items: [...recipe.items, { rawName: '', quantity: 0, unit: '' }] })
        }
      >
        Add line
      </Button>
    </div>
  )
}
