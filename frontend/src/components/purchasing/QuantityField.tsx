'use client'

import { inputCls, NumericInput } from '@/components/documents/ExtractionEditor'
import { cn } from '@/lib/utils/cn'
import { fromPacks, inPacks } from '@/lib/utils/packs'

/** An order quantity: typed in the vendor's packs where they are known, kept in the stock unit. */
export function QuantityField({
  item,
  value,
  onValue,
}: {
  item: { name: string; unit: string; packName: string | null; packSize: number | null }
  value: number
  onValue: (next: number) => void
}) {
  const { packSize } = item
  return (
    <span className="inline-flex items-center gap-1.5">
      <NumericInput
        label={`Quantity of ${item.name}`}
        value={packSize ? inPacks(value, packSize) : value}
        onValue={(next) =>
          onValue(Math.max(0, packSize ? fromPacks(next ?? 0, packSize) : (next ?? 0)))
        }
        className={cn(inputCls, 'w-16! px-2! text-right')}
      />
      <span className="min-w-10 text-left text-text-muted">
        {packSize ? (item.packName ?? 'pack') : item.unit}
      </span>
    </span>
  )
}
