'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  KpiCard,
  Modal,
  PageHeader,
  SelectField,
  Table,
  TableEmpty,
  QueryErrorRow,
  TBody,
  TD,
  TDNum,
  TextField,
  TH,
  THead,
  TR,
  useToast,
  PAGE_SIZE,
  Pager,
  usePageOffset,
} from '@/components/ui'
import { ORDER_STATUS, OrderStatusBadge } from '@/components/purchasing/OrderStatusBadge'
import { OrderWindow } from '@/components/purchasing/OrderWindow'
import { QuantityField } from '@/components/purchasing/QuantityField'
import { purchasingService } from '@/lib/api/services'
import type { PurchaseOrderStatus, PurchaseRecommendation } from '@/lib/api/types'
import { serverMessage } from '@/lib/api/error'
import { useActiveLocationId } from '@/lib/api/useActiveLocation'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { formatDate, formatDateTime, formatDayShort, formatMoney } from '@/lib/utils/format'
import { wholeCount } from '@/lib/utils/money'
import { orderedAs, packCount } from '@/lib/utils/packs'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { queries } from '@/lib/api/queries'

const DAYS_DEFAULT = 28
const HORIZON_DEFAULT = 7
const COLUMNS = 9
const NO_VENDOR = 'none'

const basisLabel: Record<PurchaseRecommendation['basis'], string> = {
  sales: 'from sales',
  usage: 'from recorded use',
  waste: 'waste only',
  receipts: 'from deliveries received',
  none: 'below reorder level',
}

const ITEM_STATUS: Record<
  PurchaseRecommendation['status'],
  { label: string; tone: 'warning' | 'success' | 'neutral' }
> = {
  pending: { label: 'Pending', tone: 'warning' },
  approved: { label: 'Approved', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'neutral' },
}

function cover(days: number | null) {
  if (days === null) return null
  if (days === 0) return 'out of stock'
  return `lasts ${days} d`
}

const vendorKey = (r: PurchaseRecommendation) => r.vendorId ?? NO_VENDOR

export default function PurchasingPage() {
  const invalidate = useInvalidate()
  const toast = useToast()
  const { can } = useCurrentUser()
  const locationId = useActiveLocationId()

  const [days, setDays] = useState(String(DAYS_DEFAULT))
  const [horizon, setHorizon] = useState(String(HORIZON_DEFAULT))
  const [applied, setApplied] = useState<{ days?: number; horizon: number }>({
    horizon: HORIZON_DEFAULT,
  })
  const [vendor, setVendor] = useState('')
  const [status, setStatus] = useState<PurchaseRecommendation['status'] | ''>('')
  const [orderStatus, setOrderStatus] = useState<PurchaseOrderStatus | ''>('')
  // A typed quantity belongs to the suggestion it was typed over; a new suggestion replaces it.
  const [typed, setTyped] = useState<Record<string, { over: number; quantity: number }>>({})
  const [left, setLeft] = useState<Record<string, boolean>>({})
  const [openId, setOpenId] = useState<string | null>(null)

  const recs = useQuery({
    ...queries.purchaseRecommendations(applied),
    enabled: !!locationId,
  })
  const [draftOffset, setDraftOffset] = usePageOffset(orderStatus)
  const {
    data: draftPage,
    isLoading: draftsLoading,
    isLoadingError: draftsFailed,
    error: draftsError,
    refetch: refetchDrafts,
  } = useQuery({
    ...queries.purchaseDrafts({
      offset: draftOffset,
      limit: PAGE_SIZE,
      status: orderStatus || undefined,
    }),
    enabled: !!locationId,
  })
  const drafts = draftPage?.data ?? []

  const all = recs.data?.rows ?? []
  const vendorOptions = [
    ...new Map(all.map((r) => [vendorKey(r), r.vendorName ?? 'No vendor'])),
  ].sort((a, b) => a[1].localeCompare(b[1]))
  const shownVendor = vendorOptions.some(([key]) => key === vendor) ? vendor : ''
  const rows = all.filter(
    (r) => (!shownVendor || vendorKey(r) === shownVendor) && (!status || r.status === status)
  )
  const quantityOf = (r: PurchaseRecommendation) => {
    const own = typed[r.ingredientId]
    return own && own.over === r.suggested ? own.quantity : r.suggested
  }
  const pending = rows.filter((r) => r.status === 'pending')
  const ticked = (r: PurchaseRecommendation) => !left[r.ingredientId] && quantityOf(r) > 0
  const chosen = pending.filter(ticked)
  const everything = pending.length > 0 && chosen.length === pending.length
  const estimated = chosen.reduce((sum, r) => sum + quantityOf(r) * r.unitPrice, 0)
  const vendors = new Set(chosen.map(vendorKey)).size
  const linesOf = (items: PurchaseRecommendation[]) =>
    items
      .filter((r) => quantityOf(r) > 0)
      .map((r) => ({ ingredientId: r.ingredientId, quantity: quantityOf(r) }))

  // What was typed was decided on; the same suggestion coming back later starts afresh.
  const settled = (decided: PurchaseRecommendation[]) => {
    const ids = new Set(decided.map((r) => r.ingredientId))
    setTyped((was) => Object.fromEntries(Object.entries(was).filter(([id]) => !ids.has(id))))
  }

  const change = useMutation({
    mutationFn: ({ act }: { act: () => Promise<unknown>; done: string; failed: string }) => act(),
    onSuccess: async (_, { done }) => {
      await invalidate('purchasing')
      toast('success', done)
    },
    onError: (e, { failed }) => {
      void invalidate('purchasing')
      toast('danger', serverMessage(e, failed))
    },
  })

  const create = useMutation({
    mutationFn: () => purchasingService.createDrafts({ ...applied, lines: linesOf(chosen) }),
    onSuccess: async (created) => {
      settled(chosen)
      await invalidate('purchasing')
      toast(
        'success',
        created.length === 1
          ? 'One draft order created'
          : `${created.length} draft orders created, one per vendor`
      )
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not create the draft orders')),
  })

  const items = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`
  const approve = (picked: PurchaseRecommendation[]) =>
    change.mutate({
      act: async () => {
        await purchasingService.approveItems({ ...applied, lines: linesOf(picked) })
        settled(picked)
      },
      done: `${items(picked.length)} approved and added to the draft orders below`,
      failed: 'Could not approve the items',
    })
  const reject = (picked: PurchaseRecommendation[]) =>
    change.mutate({
      act: async () => {
        await purchasingService.rejectItems(picked.map((r) => r.ingredientId))
        settled(picked)
      },
      done: `${items(picked.length)} rejected until the next delivery`,
      failed: 'Could not reject the items',
    })
  const restore = (r: PurchaseRecommendation) =>
    change.mutate({
      act: () => purchasingService.restoreItems([r.ingredientId]),
      done: `${r.name} is pending again`,
      failed: 'Could not restore the item',
    })
  const recalculate = () =>
    change.mutate({
      act: () => purchasingService.recalculateForecast(),
      done: 'Forecast updated',
      failed: 'Could not update the forecast',
    })
  const busy = change.isPending || create.isPending

  const apply = () => {
    const d = wholeCount(days)
    const h = wholeCount(horizon)
    if (d === null || h === null || d < 7 || d > 90 || h > 60) {
      toast('danger', 'History is 7 to 90 whole days, cover is 1 to 60 whole days')
      return
    }
    setApplied({ days: d === DAYS_DEFAULT ? undefined : d, horizon: h })
  }

  const manages = can('manager')

  return (
    <>
      <PageHeader
        title="Purchasing"
        subtitle="What to order for this location: the demand forecast until each supplier's next delivery, plus the minimum stock, less what is on the shelf and already on order. Demand comes from what was sold, used, wasted and received here. Nothing is sent to a supplier."
        actions={
          locationId && recs.data ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-text-muted">
                Forecast updated {formatDateTime(recs.data.calculatedAt)}
              </p>
              {manages && (
                <Button variant="secondary" onClick={recalculate} disabled={busy}>
                  Update forecast
                </Button>
              )}
            </div>
          ) : undefined
        }
      />

      {!locationId ? (
        <EmptyState
          title="Choose a location in the header"
          hint="A recommendation is made for one kitchen: its stock, its sales and the vendor it buys from."
        />
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <KpiCard
              label="Ingredients examined"
              value={recs.data?.examined ?? 0}
              tone="slate"
              hint={
                recs.data
                  ? `${formatDayShort(recs.data.from)} to ${formatDayShort(recs.data.to)}`
                  : undefined
              }
            />
            <KpiCard
              label="Pending"
              value={all.filter((r) => r.status === 'pending').length}
              tone="warning"
            />
            <KpiCard label="Chosen" value={chosen.length} tone="primary" />
            <KpiCard
              label="Estimated cost"
              value={formatMoney(estimated)}
              tone="info"
              hint={vendors > 0 ? `${vendors} vendor${vendors === 1 ? '' : 's'}` : undefined}
            />
          </div>

          <div className="mb-4 flex flex-wrap items-end gap-3">
            <SelectField
              label="Supplier"
              value={shownVendor}
              onChange={(e) => setVendor(e.target.value)}
              options={[
                { value: '', label: 'All suppliers' },
                ...vendorOptions.map(([value, label]) => ({ value, label })),
              ]}
              className="w-52"
            />
            <SelectField
              label="Status"
              value={status}
              onChange={(e) => setStatus(e.target.value as typeof status)}
              options={[
                { value: '', label: 'All statuses' },
                ...Object.entries(ITEM_STATUS).map(([value, { label }]) => ({ value, label })),
              ]}
              className="w-40"
            />
            <TextField
              label="Days of history"
              type="number"
              min={7}
              max={90}
              value={days}
              onChange={(e) => setDays(e.target.value)}
              className="w-32"
            />
            <TextField
              label="Days to cover"
              title="For suppliers with no delivery days set at this location"
              type="number"
              min={1}
              max={60}
              value={horizon}
              onChange={(e) => setHorizon(e.target.value)}
              className="w-32"
            />
            <Button variant="secondary" onClick={apply} disabled={recs.isFetching}>
              Apply
            </Button>
          </div>
          <p className="mb-3 text-sm text-text-muted">
            Days to cover apply only to suppliers with no delivery days at this location. Set those
            under{' '}
            <Link href="/vendors" className="font-medium text-primary-700 hover:underline">
              Vendors
            </Link>
            .
          </p>

          <Table compact>
            <THead>
              <TR>
                <TH>
                  <Checkbox
                    label=""
                    aria-label="Choose all pending items"
                    checked={everything}
                    disabled={pending.length === 0}
                    onChange={(e) =>
                      setLeft((was) => ({
                        ...was,
                        ...Object.fromEntries(
                          pending.map((r) => [r.ingredientId, !e.target.checked])
                        ),
                      }))
                    }
                  />
                </TH>
                <TH>Ingredient</TH>
                <TH>Supplier, SKU</TH>
                <TH className="text-right whitespace-normal!">Current stock</TH>
                <TH className="text-right whitespace-normal!">Forecasted demand</TH>
                <TH className="text-right whitespace-normal!">Minimum stock</TH>
                <TH className="text-right whitespace-normal!">Suggested quantity</TH>
                <TH className="text-right">Est. cost</TH>
                <TH>Status</TH>
              </TR>
            </THead>
            <TBody>
              {recs.isLoading && (
                <TableEmpty colSpan={COLUMNS}>Loading recommendations…</TableEmpty>
              )}
              {recs.isLoadingError && (
                <QueryErrorRow
                  colSpan={COLUMNS}
                  title="The recommendations could not be loaded."
                  error={recs.error}
                  onRetry={recs.refetch}
                />
              )}
              {!recs.isLoading && !recs.isLoadingError && rows.length === 0 && (
                <TableEmpty colSpan={COLUMNS}>
                  {all.length > 0
                    ? 'No recommendation matches these filters.'
                    : 'Nothing needs ordering: stock and open orders cover the demand until the next delivery above the minimum stock.'}
                </TableEmpty>
              )}
              {rows.map((r) => {
                const open = r.status === 'pending'
                const qty = open ? quantityOf(r) : (r.draftQuantity ?? r.suggested)
                const lasts = cover(r.coverDays)
                const stockPacks = packCount(r.onHand, r)
                return (
                  <TR key={r.ingredientId} className={open ? undefined : 'bg-surface-subtle/60'}>
                    <TD>
                      <Checkbox
                        label=""
                        aria-label={`Order ${r.name}`}
                        checked={open && ticked(r)}
                        disabled={!open}
                        onChange={(e) => {
                          setLeft((was) => ({ ...was, [r.ingredientId]: !e.target.checked }))
                          if (e.target.checked && qty <= 0)
                            setTyped((was) => ({
                              ...was,
                              [r.ingredientId]: { over: r.suggested, quantity: r.suggested },
                            }))
                        }}
                      />
                    </TD>
                    <TD className="min-w-36">
                      <p className="font-medium">{r.name}</p>
                      <p className="text-xs text-text-muted">
                        {r.category || 'Uncategorized'} · {basisLabel[r.basis]}
                      </p>
                    </TD>
                    <TD className="min-w-28">
                      <p>{r.vendorName ?? <span className="text-text-muted">No vendor</span>}</p>
                      {r.sku && <p className="text-xs text-text-muted">{r.sku}</p>}
                    </TD>
                    <TDNum className="whitespace-nowrap">
                      <p>
                        {r.onHand} {r.unit}
                        {r.onOrder > 0 && (
                          <span
                            className="font-medium text-info-700 dark:text-info-100"
                            title="Approved orders that have not arrived yet"
                          >
                            {' '}
                            (+{r.onOrder} {r.unit})
                          </span>
                        )}
                      </p>
                      {stockPacks && (
                        <p className="text-xs text-text-muted">
                          {stockPacks}
                          {r.onOrder > 0 && ` (+${packCount(r.onOrder, r)})`}
                        </p>
                      )}
                      {lasts && <p className="text-xs text-text-muted">{lasts}</p>}
                    </TDNum>
                    <TDNum className="whitespace-nowrap">
                      <p>
                        {r.forecast} {r.unit}
                      </p>
                      <p className="text-xs text-text-muted">
                        {r.nextDelivery
                          ? `until ${formatDayShort(r.nextDelivery)}`
                          : `for ${r.daysToCover} ${r.daysToCover === 1 ? 'day' : 'days'}`}
                      </p>
                    </TDNum>
                    <TDNum className="whitespace-nowrap">
                      {r.reorderLevel} {r.unit}
                    </TDNum>
                    <TDNum className="whitespace-nowrap">
                      {open && can('staff') ? (
                        <QuantityField
                          item={r}
                          value={qty}
                          onValue={(quantity) =>
                            setTyped((was) => ({
                              ...was,
                              [r.ingredientId]: { over: r.suggested, quantity },
                            }))
                          }
                        />
                      ) : (
                        orderedAs(qty, r)
                      )}
                      <p className="text-xs text-text-muted">
                        {[
                          r.packSize && `${qty} ${r.unit}`,
                          qty !== r.suggested && `suggested ${orderedAs(r.suggested, r)}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    </TDNum>
                    <TDNum>{formatMoney(qty * r.unitPrice)}</TDNum>
                    <TD className="whitespace-nowrap">
                      <Badge tone={ITEM_STATUS[r.status].tone}>{ITEM_STATUS[r.status].label}</Badge>
                      {r.rejectedUntil && (
                        <p className="mt-1 text-xs text-text-muted">
                          until {formatDayShort(r.rejectedUntil)}
                        </p>
                      )}
                      {manages && (
                        <div className="-ml-1.5 mt-1 flex">
                          {open && (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7! px-1.5!"
                                aria-label={`Approve ${r.name}`}
                                onClick={() => approve([r])}
                                disabled={busy || qty <= 0}
                              >
                                Approve
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7! px-1.5!"
                                aria-label={`Reject ${r.name}`}
                                onClick={() => reject([r])}
                                disabled={busy}
                              >
                                Reject
                              </Button>
                            </>
                          )}
                          {r.status === 'rejected' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7! px-1.5!"
                              aria-label={`Restore ${r.name}`}
                              onClick={() => restore(r)}
                              disabled={busy}
                            >
                              Restore
                            </Button>
                          )}
                          {r.draftId && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7! px-1.5!"
                              onClick={() => setOpenId(r.draftId)}
                            >
                              View order
                            </Button>
                          )}
                        </div>
                      )}
                    </TD>
                  </TR>
                )
              })}
            </TBody>
          </Table>

          {can('staff') && (
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              {manages ? (
                <>
                  <Button
                    variant="secondary"
                    onClick={() => reject(chosen)}
                    disabled={busy || chosen.length === 0}
                  >
                    Reject selected
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => approve(chosen)}
                    disabled={busy || chosen.length === 0}
                  >
                    {everything
                      ? `Approve all (${chosen.length})`
                      : `Approve selected (${chosen.length})`}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  onClick={() => create.mutate()}
                  disabled={busy || chosen.length === 0}
                >
                  Create draft orders
                </Button>
              )}
            </div>
          )}

          <section className="mt-10">
            <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">Orders</h2>
                <p className="text-sm text-text-muted">
                  One draft per supplier. Open it to adjust quantities, approve it and download it
                  for the supplier.
                </p>
              </div>
              <SelectField
                label="Order status"
                value={orderStatus}
                onChange={(e) => setOrderStatus(e.target.value as typeof orderStatus)}
                options={[
                  { value: '', label: 'All orders' },
                  ...Object.entries(ORDER_STATUS).map(([value, { label }]) => ({ value, label })),
                ]}
                className="w-40"
              />
            </div>
            <Table>
              <THead>
                <TR>
                  <TH>Order</TH>
                  <TH>Supplier</TH>
                  <TH>Status</TH>
                  <TH className="text-right">Items</TH>
                  <TH className="text-right">Total</TH>
                  <TH>Expected delivery</TH>
                  <TH>Created</TH>
                  <TH className="text-right">Actions</TH>
                </TR>
              </THead>
              <TBody>
                {draftsLoading && <TableEmpty colSpan={8}>Loading orders…</TableEmpty>}
                {draftsFailed && (
                  <QueryErrorRow
                    colSpan={8}
                    title="The orders could not be loaded."
                    error={draftsError}
                    onRetry={refetchDrafts}
                  />
                )}
                {!draftsLoading && !draftsFailed && drafts.length === 0 && (
                  <TableEmpty colSpan={8}>
                    {orderStatus
                      ? 'No order is in this status.'
                      : 'No orders yet. Approve recommendations above to create them.'}
                  </TableEmpty>
                )}
                {drafts.map((d) => (
                  <TR key={d.id}>
                    <TD className="whitespace-nowrap">{d.reference}</TD>
                    <TD className="font-medium">{d.vendorName ?? 'No vendor on file'}</TD>
                    <TD>
                      <OrderStatusBadge status={d.status} />
                    </TD>
                    <TDNum>
                      {d.status === 'approved' && d.received > 0
                        ? `${d.received} of ${d.lines} arrived`
                        : d.lines}
                    </TDNum>
                    <TDNum>{formatMoney(d.total)}</TDNum>
                    <TD className="whitespace-nowrap">
                      {d.expectedOn ? formatDate(d.expectedOn) : '—'}
                    </TD>
                    <TD className="whitespace-nowrap text-text-muted">{formatDate(d.created)}</TD>
                    <TD className="text-right">
                      <Button size="sm" variant="ghost" onClick={() => setOpenId(d.id)}>
                        Open
                      </Button>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            <Pager page={draftPage?.pagination} onOffset={setDraftOffset} label="Order pages" />
          </section>
        </>
      )}

      <Modal open={!!openId} onClose={() => setOpenId(null)} title="Purchase order" size="xl">
        {openId && <OrderWindow key={openId} id={openId} onClose={() => setOpenId(null)} />}
      </Modal>
    </>
  )
}
