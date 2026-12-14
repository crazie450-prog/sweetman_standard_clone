import { Card } from '@/components/ui'
import type { FoodCostVariance } from '@/lib/api/types'
import { cn } from '@/lib/utils/cn'
import { formatMoney } from '@/lib/utils/format'
import { NOT_ENOUGH_DATA, ingredientCount } from './coverage'

function Line({ label, value, total = false }: { label: string; value: number; total?: boolean }) {
  return (
    <div
      className={cn(
        'flex items-baseline justify-between gap-4 py-1.5',
        total && 'mt-1 border-t border-border pt-2.5 font-semibold'
      )}
    >
      <dt className={total ? undefined : 'text-text-muted'}>{label}</dt>
      <dd className="tabular-nums">{formatMoney(value)}</dd>
    </div>
  )
}

export function ActualBasis({ report }: { report: FoodCostVariance }) {
  const { basis, coverage } = report

  if (coverage.state === 'none') {
    return (
      <Card className="mb-6">
        <h2 className="section-title mb-1 text-base font-semibold">{NOT_ENOUGH_DATA}</h2>
        <p className="text-sm text-text-muted">
          Actual food cost is opening stock plus purchases minus closing stock, so it needs a
          physical stock count where each ingredient is kept. No count is on record up to the end of
          this range
          {coverage.insufficient > 0 && ` (${ingredientCount(coverage.insufficient)} left out)`}.
          Record a physical count on the Inventory screen to see the actual cost.
        </p>
      </Card>
    )
  }

  return (
    <Card className="mb-6">
      <h2 className="section-title mb-1 text-base font-semibold">Actual Cost Basis</h2>
      <p className="mb-4 text-[13px] text-text-muted">
        {coverage.state === 'complete'
          ? `${ingredientCount(coverage.counted)} counted, none left out.`
          : `${ingredientCount(coverage.counted)} counted. ${ingredientCount(coverage.insufficient)} left out of the actual cost: ${NOT_ENOUGH_DATA.toLowerCase()}, with no stock count where they are kept.`}
      </p>
      <div className="grid grid-cols-1 gap-x-10 gap-y-4 text-sm lg:grid-cols-2">
        <dl>
          <Line label="Opening stock" value={basis.opening} />
          <Line label="+ Purchases" value={basis.received} />
          <Line label="− Closing stock" value={basis.closing} />
          <Line label="= Actual cost" value={report.actualCost} total />
        </dl>
        <dl>
          <Line label="Recorded use" value={basis.used} />
          <Line label="Waste" value={report.wasteCost} />
          <Line label="Count corrections and other movements" value={basis.corrections} />
          <Line label="= Actual cost" value={report.actualCost} total />
        </dl>
      </div>
    </Card>
  )
}
