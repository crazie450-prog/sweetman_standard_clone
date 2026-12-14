export type SalesDailyRow = {
  date: string
  sales: number
  revenue: number
  cost: number
  profit: number
}

export type SaleRow = {
  id: string
  item: string
  qty: number
  price: number
  date: string
}

export type ProductionBatch = {
  id: string
  recipe: string
  qty: string
  madeBy: string
  date: string
  cost: number
}

export type PurchaseRecommendation = {
  ingredientId: string
  name: string
  category: string
  unit: string
  onHand: number
  onOrder: number
  reorderLevel: number
  salesQty: number
  useQty: number
  wasteQty: number
  receivedQty: number
  basis: 'sales' | 'usage' | 'waste' | 'receipts' | 'none'
  dailyRate: number
  coverDays: number | null
  daysToCover: number
  nextDelivery: string | null
  forecast: number
  packName: string | null
  packSize: number | null
  packs: number | null
  suggested: number
  vendorId: string | null
  vendorName: string | null
  productName: string | null
  sku: string | null
  unitPrice: number
  estimatedCost: number
  status: 'pending' | 'approved' | 'rejected'
  draftId: string | null
  draftQuantity: number | null
  rejectedUntil: string | null
}

export type PurchaseRecommendations = {
  days: number
  horizon: number
  from: string
  to: string
  calculatedAt: string
  examined: number
  rows: PurchaseRecommendation[]
}

export type PurchaseDraftLine = {
  id: string
  ingredientId: string
  name: string
  productName: string | null
  sku: string | null
  packName: string | null
  packSize: number | null
  unit: string
  quantity: number
  received: number
  unitPrice: number | null
  lineTotal: number | null
  suggested: number
  onHand: number
}

export type PurchaseOrderStatus = 'draft' | 'approved' | 'delivered' | 'cancelled'

export type PurchaseDraftSummary = {
  id: string
  reference: string
  status: PurchaseOrderStatus
  vendorId: string | null
  vendorName: string | null
  note: string
  days: number
  horizon: number
  expectedOn: string | null
  lines: number
  received: number
  total: number
  created: string
  approvedAt: string | null
  deliveredAt: string | null
  cancelledAt: string | null
}

export type PurchaseDraft = Omit<PurchaseDraftSummary, 'lines' | 'received'> & {
  lines: PurchaseDraftLine[]
}

export type WasteIngredient = {
  id: string
  name: string
  unit: string
  isActive: boolean
  unitCost: number
  onHand: number
}

export type WasteReason = {
  value: string
  label: string
}

export type WasteEntry = {
  id: string
  ingredient: string
  qty: number
  unit: string
  reason: string
  date: string
  value: number
}

export type ProductionSummary = {
  batches: number
  cost: number
  average: number
  recipes: number
}

export type SaleLinesParams = {
  limit?: number
  offset?: number
  from?: string
  to?: string
  sort?: 'date' | 'total'
  dir?: 'asc' | 'desc'
  minTotal?: number
  maxTotal?: number
}
