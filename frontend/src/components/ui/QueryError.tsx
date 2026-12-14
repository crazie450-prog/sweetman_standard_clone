'use client'

import { useLayoutEffect, useState } from 'react'
import { serverMessage } from '@/lib/api/error'
import { showingFailure } from '@/lib/api/shown-failures'
import { Button } from './Button'
import { EmptyState } from './EmptyState'
import { Icon } from './Icon'

type QueryErrorProps = {
  title: string
  error: unknown
  onRetry: () => Promise<unknown>
}

export function QueryError({ title, error, onRetry }: QueryErrorProps) {
  const [retrying, setRetrying] = useState(false)

  useLayoutEffect(() => showingFailure(error), [error])

  async function retry() {
    setRetrying(true)
    try {
      await onRetry()
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div role="alert">
      <EmptyState
        icon={<Icon name="alert" />}
        title={title}
        hint={serverMessage(error)}
        action={
          <Button loading={retrying} onClick={() => void retry()}>
            Retry
          </Button>
        }
      />
    </div>
  )
}

export function QueryErrorRow({ colSpan, ...props }: QueryErrorProps & { colSpan: number }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-4">
        <div className="sticky left-4 w-[calc(100vw-5rem)] sm:static sm:w-auto">
          <QueryError {...props} />
        </div>
      </td>
    </tr>
  )
}
