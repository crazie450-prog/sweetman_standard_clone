import { Badge } from '@/components/ui'
import type { PurchaseOrderStatus } from '@/lib/api/types'

export const ORDER_STATUS: Record<
  PurchaseOrderStatus,
  { label: string; tone: 'info' | 'warning' | 'success' | 'neutral' }
> = {
  draft: { label: 'Draft', tone: 'info' },
  approved: { label: 'Approved', tone: 'warning' },
  delivered: { label: 'Delivered', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
}

export function OrderStatusBadge({ status }: { status: PurchaseOrderStatus }) {
  const { label, tone } = ORDER_STATUS[status]
  return <Badge tone={tone}>{label}</Badge>
}
