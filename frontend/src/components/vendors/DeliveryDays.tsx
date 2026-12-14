'use client'

import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  Button,
  ModalCancel,
  QueryError,
  SelectField,
  TextField,
  useModalDirty,
  useToast,
} from '@/components/ui'
import { vendorsService } from '@/lib/api/services'
import type { DeliverySchedule, Vendor } from '@/lib/api/types'
import { serverMessage } from '@/lib/api/error'
import { queries } from '@/lib/api/queries'
import { useActiveLocationId } from '@/lib/api/useActiveLocation'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { cn } from '@/lib/utils/cn'
import { differs } from '@/lib/utils/differs'
import { formatDate } from '@/lib/utils/format'

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

type Days = { weekdays: number[]; everyWeeks: number; weekOf: string }

const today = () => {
  const now = new Date()
  const two = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
}

const asDays = (s?: DeliverySchedule): Days => ({
  weekdays: s?.weekdays ?? [],
  everyWeeks: s?.everyWeeks ?? 1,
  weekOf: s?.weekOf ?? today(),
})

export function deliveryDaysText(s: Pick<Days, 'weekdays' | 'everyWeeks'>): string {
  const days = s.weekdays.map((d) => DAYS[d - 1]).join(', ')
  return s.everyWeeks > 1 ? `${days}, every ${s.everyWeeks} weeks` : days
}

/** On which days a vendor comes to each kitchen the person works at, one row per location. */
export function DeliveryDays({ vendor, onClose }: { vendor: Vendor; onClose: () => void }) {
  const toast = useToast()
  const invalidate = useInvalidate()
  const active = useActiveLocationId()
  const { changesHere } = useCurrentUser()
  const { data: locations = [] } = useQuery(queries.locations())
  const schedules = useQuery(queries.deliverySchedules())
  const [edits, setEdits] = useState<Record<string, Days>>({})

  const own = (locationId: string) =>
    schedules.data?.find((s) => s.vendorId === vendor.id && s.locationId === locationId)
  const shown = locations.filter((l) => changesHere(l.id) && (!active || l.id === active))
  const changed = shown.filter((l) => edits[l.id] && differs(edits[l.id], asDays(own(l.id))))
  useModalDirty(changed.length > 0)

  const save = useMutation({
    mutationFn: async () => {
      for (const { id } of changed) {
        const days = edits[id]
        if (days.weekdays.length > 0) await vendorsService.saveSchedule(vendor.id, id, days)
        else if (own(id)) await vendorsService.removeSchedule(vendor.id, id)
      }
    },
    onSuccess: async () => {
      await invalidate('delivery-schedules')
      toast('success', 'Delivery days saved')
      onClose()
    },
    onError: (e) => {
      void invalidate('delivery-schedules')
      toast('danger', serverMessage(e, 'Could not save the delivery days'))
    },
  })

  if (schedules.isLoadingError)
    return (
      <QueryError
        title="The delivery days could not be loaded."
        error={schedules.error}
        onRetry={schedules.refetch}
      />
    )
  if (schedules.isLoading) return <p className="text-sm text-text-muted">Loading delivery days…</p>

  return (
    <>
      <p className="mb-4 text-sm text-text-muted">
        Purchasing recommends what the kitchen needs until the next of these days. With no day
        chosen, it covers the general number of days set on the Purchasing screen.
      </p>
      <div className="space-y-4">
        {shown.map((l) => {
          const days = edits[l.id] ?? asDays(own(l.id))
          const set = (next: Partial<Days>) =>
            setEdits((was) => ({ ...was, [l.id]: { ...days, ...next } }))
          const next = own(l.id)?.nextDelivery
          return (
            <fieldset key={l.id} className="rounded-xl border border-border p-4">
              <legend className="px-1 text-sm font-semibold">{l.name}</legend>
              <div className="flex flex-wrap gap-1.5">
                {DAYS.map((label, i) => {
                  const day = i + 1
                  const on = days.weekdays.includes(day)
                  return (
                    <button
                      key={label}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        set({
                          weekdays: on
                            ? days.weekdays.filter((d) => d !== day)
                            : [...days.weekdays, day].sort((a, b) => a - b),
                        })
                      }
                      className={cn(
                        'h-9 min-w-12 rounded-lg border px-2 text-sm font-medium transition-colors',
                        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600',
                        on
                          ? 'border-primary-600 bg-primary-600 text-white'
                          : 'border-border-strong bg-surface text-text-muted hover:text-text'
                      )}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
              {days.weekdays.length > 0 && (
                <div className="mt-3 flex flex-wrap items-end gap-3">
                  <SelectField
                    label="Repeats"
                    value={String(days.everyWeeks)}
                    onChange={(e) => set({ everyWeeks: Number(e.target.value) })}
                    options={[1, 2, 3, 4].map((n) => ({
                      value: String(n),
                      label: n === 1 ? 'Every week' : `Every ${n} weeks`,
                    }))}
                    className="w-40"
                  />
                  {days.everyWeeks > 1 && (
                    <TextField
                      label="A week with deliveries"
                      type="date"
                      value={days.weekOf}
                      onChange={(e) => e.target.value && set({ weekOf: e.target.value })}
                      className="w-44"
                    />
                  )}
                </div>
              )}
              {next && !changed.includes(l) && (
                <p className="mt-3 text-sm text-text-muted">Next delivery {formatDate(next)}</p>
              )}
            </fieldset>
          )
        })}
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <ModalCancel onClick={onClose} />
        <Button onClick={() => save.mutate()} disabled={save.isPending || changed.length === 0}>
          Save delivery days
        </Button>
      </div>
    </>
  )
}
