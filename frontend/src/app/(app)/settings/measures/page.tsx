'use client'

import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { RequireRole } from '@/components/layout/RequireRole'
import {
  Button,
  Card,
  ConfirmDialog,
  PageHeader,
  QueryError,
  TextField,
  useToast,
} from '@/components/ui'
import { unitsService, type UnitDescriptor } from '@/lib/api/services'
import { serverMessage } from '@/lib/api/error'
import { useCurrentUser } from '@/lib/api/useCurrentUser'
import { useInvalidate } from '@/lib/api/useInvalidate'
import { useUnits } from '@/lib/api/useUnits'
import { queries } from '@/lib/api/queries'

const GROUPS: { title: string; holds: (u: UnitDescriptor) => boolean }[] = [
  { title: 'Weight', holds: (u) => u.dimension === 'mass' },
  { title: 'Volume', holds: (u) => u.dimension === 'volume' },
  { title: 'Count', holds: (u) => u.dimension === 'count' },
  {
    title: 'Packs and pieces',
    holds: (u) => !u.id && !['mass', 'volume', 'count'].includes(u.dimension),
  },
]

function MeasuresPage() {
  const units = useUnits()
  const { isLoadingError, error, refetch } = useQuery({ ...queries.units(), staleTime: Infinity })
  const own = units.filter((u) => u.id)
  const invalidate = useInvalidate()
  const toast = useToast()
  const { can } = useCurrentUser()
  const [name, setName] = useState('')
  const [pending, setPending] = useState<UnitDescriptor | null>(null)

  const adding = useMutation({
    mutationFn: (named: string) => unitsService.create(named),
    onSuccess: async (created) => {
      await invalidate('unit-catalogue')
      toast('success', `${created.label} added`)
      setName('')
    },
    onError: (e) => toast('danger', serverMessage(e, 'Could not add the unit')),
  })

  const removal = useMutation({
    mutationFn: (unit: UnitDescriptor) => unitsService.remove(unit.id!),
    onSuccess: async (_, unit) => {
      await invalidate('unit-catalogue')
      toast('success', `${unit.label} removed`)
      setPending(null)
    },
    onError: (e) => {
      toast('danger', serverMessage(e, 'Could not remove the unit'))
      setPending(null)
    },
  })

  function add() {
    if (!name.trim()) {
      toast('danger', 'Type a name for the unit')
      return
    }
    adding.mutate(name.trim())
  }

  return (
    <>
      <PageHeader
        title="Units"
        subtitle="The units recipes, invoices and stock are written in. Weight, volume and count convert on their own. A unit of your own, such as to taste or handful, is costed through a conversion an ingredient keeps: set it in the ingredient, or under Unit Conversions."
      />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card role="region" aria-label="Your units" className="xl:col-span-3">
          <h2 className="section-title font-semibold">Your units</h2>
          {can('manager') && (
            <div className="mt-3 flex items-end gap-2">
              <TextField
                label="New unit"
                hideLabel
                placeholder="to taste, handful, scoop"
                className="flex-1"
                value={name}
                maxLength={16}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') add()
                }}
              />
              <Button onClick={add} disabled={adding.isPending}>
                Add
              </Button>
            </div>
          )}
          <div className="mt-4">
            {isLoadingError ? (
              <QueryError title="The units could not be loaded." error={error} onRetry={refetch} />
            ) : own.length === 0 ? (
              <p className="text-sm text-text-muted">No units of your own yet.</p>
            ) : (
              <ul className="divide-y divide-border">
                {own.map((u) => (
                  <li key={u.id} className="flex items-center gap-3 py-2.5">
                    <p className="min-w-0 flex-1 truncate font-medium" title={u.label}>
                      {u.label}
                    </p>
                    {can('manager') && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove ${u.label}`}
                        onClick={() => setPending(u)}
                      >
                        Remove
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
        {GROUPS.map((group) => (
          <Card key={group.title} role="region" aria-label={group.title}>
            <h2 className="section-title font-semibold">{group.title}</h2>
            <ul className="mt-3 divide-y divide-border text-sm">
              {units.filter(group.holds).map((u) => (
                <li key={u.value} className="flex justify-between gap-3 py-2">
                  <span>{u.label}</span>
                  <span className="text-text-muted">{u.value}</span>
                </li>
              ))}
            </ul>
          </Card>
        ))}
      </div>
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        onConfirm={() => pending && removal.mutate(pending)}
        title={`Remove ${pending?.label ?? ''}?`}
        confirmLabel="Remove"
        busy={removal.isPending}
      >
        A unit a conversion or a recipe line still uses is kept; the answer names them.
      </ConfirmDialog>
    </>
  )
}

export default function Page() {
  return (
    <RequireRole minRole="manager">
      <MeasuresPage />
    </RequireRole>
  )
}
