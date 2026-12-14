'use client'

import { useCallback, useState, useSyncExternalStore } from 'react'
import { useQueryClient, type Query } from '@tanstack/react-query'
import { ApiError } from '@/lib/api/client'
import { failureIsShown, watchShownFailures } from '@/lib/api/shown-failures'
import { Button } from '@/components/ui'

function unanswered(query: Query): boolean {
  if (query.state.status !== 'error' || query.getObserversCount() === 0) return false
  const error = query.state.error
  if (error instanceof ApiError && error.status === 401) return false
  return !failureIsShown(error)
}

export function LoadFailures() {
  const queryClient = useQueryClient()
  const [retrying, setRetrying] = useState(false)

  const subscribe = useCallback(
    (listener: () => void) => {
      const offCache = queryClient.getQueryCache().subscribe(listener)
      const offShown = watchShownFailures(listener)
      return () => {
        offCache()
        offShown()
      }
    },
    [queryClient]
  )
  const failed = useSyncExternalStore(
    subscribe,
    () => queryClient.getQueryCache().findAll({ predicate: unanswered }).length,
    () => 0
  )

  if (failed === 0) return null

  async function retry() {
    setRetrying(true)
    try {
      await queryClient.refetchQueries({ predicate: unanswered })
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-danger-200 bg-danger-50 px-4 py-2 text-sm text-danger-800 sm:px-6 dark:border-danger-900/40 dark:bg-danger-900/20 dark:text-danger-100"
    >
      <p className="min-w-0 flex-1">
        Part of this screen could not be loaded, so what it shows may be incomplete or out of date.
        An empty list here does not mean there is nothing to show.
      </p>
      <Button size="sm" variant="secondary" loading={retrying} onClick={() => void retry()}>
        Retry
      </Button>
    </div>
  )
}
