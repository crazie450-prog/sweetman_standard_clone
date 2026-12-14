import { Workbook } from 'exceljs'
import { rounded } from '../../common/utils/decimal'

export interface OrderSheet {
  reference: string
  status: 'draft' | 'approved' | 'delivered' | 'cancelled'
  restaurant: string
  location: string
  address: string | null
  phone: string | null
  vendor: string | null
  vendorContact: string | null
  vendorPhone: string | null
  orderedOn: string
  expectedOn: string | null
  currency: string
  note: string
  total: number
  lines: {
    name: string
    productName: string | null
    sku: string | null
    quantity: number
    unit: string
    packName: string | null
    packSize: number | null
    unitPrice: number | null
    lineTotal: number | null
  }[]
}

const STANDING: Record<OrderSheet['status'], string | null> = {
  draft: 'DRAFT, NOT APPROVED',
  approved: null,
  delivered: 'Delivered',
  cancelled: 'CANCELLED',
}

const day = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' })
const shown = (key: string) => day.format(new Date(`${key}T00:00:00Z`))

/** A line the way a vendor takes it: whole packs where the pack is known, the stock unit otherwise. */
function asOrdered(line: OrderSheet['lines'][number]) {
  const { packSize, packName, quantity, unit, unitPrice } = line
  if (!packSize) return { quantity, unit, pack: '', price: unitPrice }
  return {
    quantity: rounded(quantity / packSize, 2),
    unit: packName ?? 'pack',
    pack: `${packSize} ${unit}`,
    price: unitPrice === null ? null : unitPrice * packSize,
  }
}

const productOf = (line: OrderSheet['lines'][number]) =>
  line.productName && line.productName.toLowerCase() !== line.name.toLowerCase()
    ? `${line.productName} (${line.name})`
    : line.name

function moneyFormat(currency: string): string {
  const symbol =
    new Intl.NumberFormat('en-US', { style: 'currency', currency })
      .formatToParts(0)
      .find((p) => p.type === 'currency')?.value ?? currency
  return `"${symbol}"#,##0.00`
}

export async function orderWorkbook(order: OrderSheet): Promise<Buffer> {
  const book = new Workbook()
  const sheet = book.addWorksheet('Purchase order', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  })
  sheet.columns = [44, 16, 14, 12, 12, 14, 16].map((width) => ({ width }))

  sheet.addRow([`Purchase order ${order.reference}`]).font = { bold: true, size: 16 }
  const standing = STANDING[order.status]
  if (standing) sheet.addRow([standing]).font = { bold: true, color: { argb: 'FFB91C1C' } }
  sheet.addRow([])
  const facts: [string, string | null][] = [
    ['Supplier', order.vendor],
    ['Supplier contact', [order.vendorContact, order.vendorPhone].filter(Boolean).join(', ')],
    ['Deliver to', `${order.restaurant}, ${order.location}`],
    ['Address', [order.address, order.phone].filter(Boolean).join(', ')],
    ['Order date', shown(order.orderedOn)],
    ['Expected delivery', order.expectedOn ? shown(order.expectedOn) : null],
    ['Note', order.note],
  ]
  for (const [label, value] of facts) {
    if (!value) continue
    sheet.addRow([`${label}: ${value}`])
  }
  sheet.addRow([])

  const head = sheet.addRow([
    'Product',
    'SKU',
    'Pack size',
    'Quantity',
    'Unit',
    'Unit price',
    'Line total',
  ])
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } }
  })
  const price = moneyFormat(order.currency)
  const thin = { style: 'thin' as const, color: { argb: 'FFD1D5DB' } }
  for (const line of order.lines) {
    const o = asOrdered(line)
    const row = sheet.addRow([
      productOf(line),
      line.sku ?? '',
      o.pack,
      o.quantity,
      o.unit,
      o.price,
      line.lineTotal,
    ])
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.border = { bottom: thin }
    })
    row.getCell(1).alignment = { wrapText: true }
    for (const at of [6, 7]) row.getCell(at).numFmt = price
  }
  const total = sheet.addRow(['', '', '', '', '', 'Estimated total', order.total])
  total.font = { bold: true }
  total.getCell(7).numFmt = price
  for (const at of [4, 6, 7]) sheet.getColumn(at).alignment = { horizontal: 'right' }
  sheet.views = [{ state: 'frozen', ySplit: head.number }]

  return Buffer.from(await book.xlsx.writeBuffer())
}

/** The same order as plain text, to paste into an email or a messenger. */
export function orderText(order: OrderSheet): string {
  const standing = STANDING[order.status]
  return [
    `Purchase order ${order.reference}${standing ? ` (${standing})` : ''}`,
    `Deliver to: ${order.restaurant}, ${order.location}${order.address ? `, ${order.address}` : ''}`,
    ...(order.expectedOn ? [`Expected delivery: ${shown(order.expectedOn)}`] : []),
    '',
    ...order.lines.map((line) => {
      const o = asOrdered(line)
      const pack = o.pack ? ` of ${o.pack}` : ''
      return `- ${productOf(line)}${line.sku ? ` [${line.sku}]` : ''}: ${o.quantity} ${o.unit}${pack}`
    }),
    ...(order.note ? ['', `Note: ${order.note}`] : []),
  ].join('\n')
}
