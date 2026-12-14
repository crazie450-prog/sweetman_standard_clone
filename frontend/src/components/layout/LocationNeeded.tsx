'use client'

import { cn } from '@/lib/utils/cn'

export const LOCATION_PICKER_ID = 'location-picker'

function openLocationPicker() {
  const picker = document.getElementById(LOCATION_PICKER_ID)
  if (!(picker instanceof HTMLSelectElement)) return
  picker.focus()
  try {
    picker.showPicker()
  } catch {}
}

export function LocationNeeded({ action, className }: { action: string; className?: string }) {
  return (
    <p className={cn('text-sm text-text-muted', className)}>
      To {action},{' '}
      <button
        type="button"
        onClick={openLocationPicker}
        className="font-semibold text-primary-700 underline hover:text-primary-800 dark:text-primary-300"
      >
        choose a location
      </button>{' '}
      in the header.
    </p>
  )
}
