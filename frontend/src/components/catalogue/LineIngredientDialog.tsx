'use client'

import type { Dispatch, SetStateAction } from 'react'
import type { Ingredient } from '@/lib/api/services'
import { NewIngredientDialog } from './NewIngredientDialog'
import { placeOnLine, type IngredientStart } from './startFromLine'

export function LineIngredientDialog<L>({
  start,
  onClose,
  setLines,
  toLine,
}: {
  start: IngredientStart | null
  onClose: () => void
  setLines: Dispatch<SetStateAction<L[]>>
  toLine: (created: Ingredient) => L
}) {
  return (
    <NewIngredientDialog
      key={start ? `${start.line}:${start.name}:${start.unit}` : 'closed'}
      open={start !== null}
      name={start?.name}
      unit={start?.unit}
      onClose={onClose}
      onCreated={(created) => setLines((ls) => placeOnLine(ls, start?.line ?? -1, toLine(created)))}
    />
  )
}
