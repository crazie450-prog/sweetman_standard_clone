'use client'

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  ConfirmDialog,
  QueryError,
  Table,
  TBody,
  TD,
  TDNum,
  TextField,
  TH,
  THead,
  TR,
  useModalDirty,
  useToast,
} from '@/components/ui'
import { purchasingService } from '@/lib/api/services'
import type { PurchaseDraft } from '@/lib/api/types'
import { serverMessage } from '@/lib/api/error'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { queries } from '@/lib/api/queries'
import { differs } from '@/lib/utils/differs'
import { formatDate, formatMoney } from '@/lib/utils/format'
import { orderedAs } from '@/lib/utils/packs'
import { OrderStatusBadge } from './OrderStatusBadge'
import { QuantityField } from './QuantityField'

const quantitiesOf = (order: PurchaseDraft) =>
  Object.fromEntries(order.lines.map((l) => [l.ingredientId, l.quantity]))

const STANDING: Record<PurchaseDraft['status'], (order: PurchaseDraft) => string> = {
  draft: () =>
    'Approve the order when you send it: from then on it counts as on its way. No stock moves until the delivery is received through its invoice.',
  approved: (o) =>
    `Approved ${formatDate(o.approvedAt)}. It is held against new recommendations until it is delivered; what arrives on an invoice is taken off it.`,
  delivered: (o) => `Delivered ${formatDate(o.deliveredAt)}`,
  cancelled: (o) => `Cancelled ${formatDate(o.cancelledAt)}`,
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-text-muted">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  )
}

export function OrderWindow({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient()
  const invalidate = useInvalidate()
  const toast = useToast()
  const { can } = useCurrentUser()
  const {
    data: order,
    isLoading,
    isLoadingError,
    error,
    refetch,
  } = useQuery(queries.purchaseDraft(id))
  const [quantities, setQuantities] = useState<Record<string, number>>({})
  const [note, setNote] = useState('')
  const [syncedFor, setSyncedFor] = useState<string | null>(null)
  const [asking, setAsking] = useState<'approve' | 'delete' | 'deliver' | 'cancel' | null>(null)

  if (order && syncedFor !== order.id) {
    setSyncedFor(order.id)
    setQuantities(quantitiesOf(order))
    setNote(order.note)
  }
  const edited =
    !!order &&
    syncedFor === order.id &&
    (note !== order.note || differs(quantities, quantitiesOf(order)))
  useModalDirty(edited)

  const settle = (next: PurchaseDraft) => {
    qc.setQueryData(queries.purchaseDraft(id).queryKey, next)
    void invalidate('purchasing')
  }

  const save = useMutation({
    mutationFn: () =>
      purchasingService.updateDraft(id, {
        note,
        lines: Object.entries(quantities).map(([ingredientId, quantity]) => ({
          ingredientId,
          quantity,
        })),
      }),
    onSuccess: (next) => {
      settle(next)
      setSyncedFor(null)
      toast('success', 'Draft order saved')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not save the draft')),
  })

  const decide = useMutation({
    mutationFn: ({ act }: { act: (id: string) => Promise<PurchaseDraft>; done: string }) => act(id),
    onSuccess: (next, { done }) => {
      settle(next)
      setAsking(null)
      toast('success', done)
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not change the order')),
  })

  const remove = useMutation({
    mutationFn: () => purchasingService.deleteDraft(id),
    onSuccess: () => {
      void invalidate('purchasing')
      toast('info', 'Draft order deleted')
      onClose()
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not delete the draft')),
  })

  const download = useMutation({
    mutationFn: () => purchasingService.orderWorkbook(id),
    onSuccess: (file) => {
      const url = URL.createObjectURL(file)
      const link = document.createElement('a')
      link.href = url
      const vendor = (order?.vendorName ?? 'order').replace(/[^\w-]+/g, '-')
      link.download = `${order?.reference}-${vendor}.xlsx`
      link.click()
      URL.revokeObjectURL(url)
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not prepare the file')),
  })

  const copy = useMutation({
    mutationFn: async () => {
      const { text } = await purchasingService.orderMessage(id)
      await navigator.clipboard.writeText(text)
    },
    onSuccess: () => toast('success', 'Order copied; paste it into an email or a message'),
    onError: (e) => toast('danger', serverMessage(e, 'Could not copy the order')),
  })

  if (isLoadingError)
    return <QueryError title="The order could not be loaded." error={error} onRetry={refetch} />
  if (isLoading || !order) return <p className="text-sm text-text-muted">Loading order…</p>

  const draft = order.status === 'draft'
  const open = order.status === 'approved'
  const editable = draft && can('staff')
  const remaining = Object.values(quantities).filter((q) => q > 0).length
  const quantityOf = (l: PurchaseDraft['lines'][number]) =>
    editable ? (quantities[l.ingredientId] ?? 0) : l.quantity
  const total = editable
    ? order.lines.reduce((sum, l) => sum + quantityOf(l) * (l.unitPrice ?? 0), 0)
    : order.total
  const notArrived = order.lines.filter((l) => l.received === 0).length

  return (
    <>
      <dl className="mb-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
        <Fact label="Order">{order.reference}</Fact>
        <Fact label="Supplier">{order.vendorName ?? 'No vendor on file'}</Fact>
        <Fact label="Status">
          <OrderStatusBadge status={order.status} />
        </Fact>
        <Fact label="Expected delivery">
          {order.expectedOn ? formatDate(order.expectedOn) : 'No delivery days set'}
        </Fact>
        <Fact label="Based on">
          {order.days} days of history, {order.horizon} {order.horizon === 1 ? 'day' : 'days'} to
          cover
        </Fact>
      </dl>

      <Table compact>
        <THead>
          <TR>
            <TH>Product</TH>
            <TH>SKU</TH>
            <TH className="text-right">Pack size</TH>
            <TH className="text-right">Suggested</TH>
            <TH className="text-right">Quantity</TH>
            {!draft && <TH className="text-right">Received</TH>}
            <TH className="text-right">Unit price</TH>
            <TH className="text-right">Line total</TH>
            {editable && <TH className="text-right">Actions</TH>}
          </TR>
        </THead>
        <TBody>
          {order.lines.map((l) => {
            const qty = quantityOf(l)
            return (
              <TR key={l.id} className={qty <= 0 ? 'opacity-50' : undefined}>
                <TD>
                  <p className="font-medium">{l.name}</p>
                  {l.productName && <p className="text-xs text-text-muted">{l.productName}</p>}
                </TD>
                <TD className="whitespace-nowrap">{l.sku ?? '—'}</TD>
                <TDNum className="whitespace-nowrap">
                  {l.packSize ? `${l.packSize} ${l.unit}` : '—'}
                </TDNum>
                <TDNum className="whitespace-nowrap">{orderedAs(l.suggested, l)}</TDNum>
                <TDNum className="whitespace-nowrap">
                  {editable ? (
                    <QuantityField
                      item={l}
                      value={qty}
                      onValue={(next) => setQuantities((q) => ({ ...q, [l.ingredientId]: next }))}
                    />
                  ) : (
                    orderedAs(l.quantity, l)
                  )}
                  {l.packSize && (
                    <p className="text-xs text-text-muted">
                      {qty} {l.unit}
                    </p>
                  )}
                </TDNum>
                {!draft && (
                  <TDNum className="whitespace-nowrap">
                    {l.received} {l.unit}
                  </TDNum>
                )}
                <TDNum className="whitespace-nowrap">
                  {l.unitPrice === null ? '—' : `${formatMoney(l.unitPrice)} / ${l.unit}`}
                  {l.unitPrice !== null && l.packSize && (
                    <p className="text-xs text-text-muted">
                      {formatMoney(l.unitPrice * l.packSize)} / {l.packName ?? 'pack'}
                    </p>
                  )}
                </TDNum>
                <TDNum>{l.unitPrice === null ? '—' : formatMoney(qty * l.unitPrice)}</TDNum>
                {editable && (
                  <TD className="text-right">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setQuantities((q) => ({ ...q, [l.ingredientId]: 0 }))}
                      disabled={qty <= 0}
                    >
                      Remove
                    </Button>
                  </TD>
                )}
              </TR>
            )
          })}
        </TBody>
      </Table>
      <p className="mt-3 text-right text-sm">
        <span className="text-text-muted">Estimated total </span>
        <span className="text-base font-semibold tabular-nums">{formatMoney(total)}</span>
      </p>

      <div className="mt-4">
        <TextField
          label="Note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          readOnly={!editable}
          placeholder="Delivery day, packaging, anything the person ordering should know"
        />
      </div>

      <p className="mt-4 text-sm text-text-muted">{STANDING[order.status](order)}</p>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            onClick={() => download.mutate()}
            disabled={edited || download.isPending}
            title={edited ? 'Save the changes first' : undefined}
          >
            Download Excel
          </Button>
          <Button
            variant="secondary"
            onClick={() => copy.mutate()}
            disabled={edited || copy.isPending}
            title={edited ? 'Save the changes first' : undefined}
          >
            Copy as text
          </Button>
        </div>
        <div className="flex flex-wrap gap-2">
          {draft && can('manager') && (
            <Button
              variant="danger"
              onClick={() => setAsking('delete')}
              disabled={remove.isPending}
            >
              Delete
            </Button>
          )}
          {editable && (
            <Button
              variant="secondary"
              onClick={() => save.mutate()}
              disabled={save.isPending || remaining === 0}
            >
              Save
            </Button>
          )}
          {draft && can('manager') && (
            <Button variant="primary" onClick={() => setAsking('approve')}>
              Approve
            </Button>
          )}
          {open && can('manager') && (
            <>
              <Button variant="danger" onClick={() => setAsking('cancel')}>
                Cancel order
              </Button>
              <Button variant="primary" onClick={() => setAsking('deliver')}>
                Mark delivered
              </Button>
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={asking === 'approve'}
        onClose={() => setAsking(null)}
        onConfirm={() =>
          decide.mutate({
            act: purchasingService.approveDraft,
            done: 'Order approved. Send it to the supplier; stock will move when the delivery is confirmed.',
          })
        }
        title="Approve this order?"
        confirmLabel="Approve"
        tone="primary"
        busy={decide.isPending}
      >
        The order counts as on its way, so its items are not recommended again, and it can no longer
        be changed. Nothing is sent to the supplier: download or copy the order and send it
        yourself. No stock moves; the delivery is received through its invoice, as before.
        {edited ? ' Unsaved changes are not part of it, so save first.' : ''}
      </ConfirmDialog>

      <ConfirmDialog
        open={asking === 'deliver'}
        onClose={() => setAsking(null)}
        onConfirm={() =>
          decide.mutate({
            act: purchasingService.deliverOrder,
            done: 'Order marked as delivered',
          })
        }
        title="Mark this order as delivered?"
        confirmLabel="Mark delivered"
        tone="primary"
        busy={decide.isPending}
      >
        Nothing more is expected on this order. This moves no stock: goods are added when their
        invoice is confirmed, and an order whose goods have all arrived closes by itself.
        {notArrived > 0 &&
          ` ${notArrived} ${notArrived === 1 ? 'item has' : 'items have'} not been received yet and will be recommended again until the invoice is confirmed.`}
      </ConfirmDialog>

      <ConfirmDialog
        open={asking === 'cancel'}
        onClose={() => setAsking(null)}
        onConfirm={() =>
          decide.mutate({ act: purchasingService.cancelOrder, done: 'Order cancelled' })
        }
        title="Cancel this order?"
        confirmLabel="Cancel order"
        busy={decide.isPending}
      >
        The order stays on record as cancelled and its items are recommended again. The supplier is
        not told: let them know yourself if the order was already sent.
      </ConfirmDialog>

      <ConfirmDialog
        open={asking === 'delete'}
        onClose={() => setAsking(null)}
        onConfirm={() => remove.mutate()}
        title="Delete this draft order?"
        busy={remove.isPending}
      >
        The draft and its lines are removed. Its items go back to the recommendations.
      </ConfirmDialog>
    </>
  )
}
