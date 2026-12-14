import { Injectable } from '@nestjs/common'
import { Workbook } from 'exceljs'
import JSZip from 'jszip'
import sharp from 'sharp'
import WordExtractor from 'word-extractor'
import { Readable } from 'node:stream'
import { convertQuantity } from '../../costing/units'
import { dayOrderOf, numericDay } from './payload.schema'
import { invoiceUnit } from './invoice-units'
import { pdfLines, pdfPhotos, type PdfReader, type Run } from './pdf-photos'
import { isCompoundFile, readXls, XlsUnreadable } from './xls'
import { assertZipWithinLimits } from './zip-limits'
import {
  invoicesOf,
  pdfRoute,
  readAsOther,
  recipesOf,
  transcribe,
  type Answer,
  type Ask,
  type Piece,
  type Source,
} from './transcribe'

/* ===== Extraction payloads ===== */

export interface InvoiceLine {
  rawName: string
  sku?: string
  quantity: number
  unit: string
  unitPrice?: number
  priceUnit?: string
  lineTotal?: number
  kind?: 'product' | 'charge' | 'credit'
  /* why the line must be checked against the paper before it is confirmed; shown on the review screen */
  check?: string
}
export interface InvoicePayload {
  kind: 'invoice'
  vendorName?: string
  number?: string
  invoiceDate?: string
  subtotal?: number | null
  total?: number | null
  items: InvoiceLine[]
}

export interface SalesLine {
  menuItemName: string
  quantity: number
  unitPrice: number
}
export interface SalesPayload {
  kind: 'sales'
  date?: string
  items: SalesLine[]
}

export interface RecipeLine {
  rawName: string
  quantity: number
  unit: string
  quantityText?: string
  amountMissing?: boolean
  /* why the line must be checked against the paper before it is confirmed; shown on the review screen */
  check?: string
}
export interface SubRecipe {
  name: string
  portions?: number
  yieldQty?: number
  yieldUnit?: string
  items: RecipeLine[]
}
export interface RecipePayload extends SubRecipe {
  kind: 'recipe'
  subRecipes?: SubRecipe[]
}

export interface MenuLine {
  name: string
  price: number
  section?: string
}
export interface MenuPayload {
  kind: 'menu'
  name: string
  items: MenuLine[]
}

export type DocumentType = 'invoice' | 'recipe' | 'menu' | 'sales'

export type ExtractionPayload = InvoicePayload | SalesPayload | RecipePayload | MenuPayload

export interface ReadBy {
  model: string
  promptVersion: string
  inputTokens: number
  outputTokens: number
}

export interface ExtractionResult {
  payload: ExtractionPayload
  confidence: number | null
  readBy: ReadBy
  refused?: string
}

export interface ExtractInput {
  type: DocumentType
  fileName: string
  mimeType: string
  buffer: Buffer
}

export interface DocumentExtractor {
  extract(input: ExtractInput): Promise<ExtractionResult[]>
}

export const DOCUMENT_EXTRACTOR = Symbol('DOCUMENT_EXTRACTOR')

/* ===== Spreadsheet parsing (CSV, XLSX) ===== */

function plainNumber(value: unknown): string {
  let text = String(value ?? '').replace(/[$€£¥₴\s]/g, '')
  const credit = /^\(.*\)$/.test(text) || /^[^-].*-$/.test(text)
  text = text
    .replace(/^\((.*)\)$/, '$1')
    .replace(/-$/, '')
    .replace(/^(usd|eur|gbp|uah)/i, '')
    .replace(/(?:\/|per)[a-z]+\.?$/i, '')
    .replace(/[a-z]+\.?$/i, '')
  const sign = credit && !text.startsWith('-') ? '-' : ''
  if (/^-?\d+,\d{1,2}$/.test(text) || /^-?0,\d+$/.test(text)) return sign + text.replace(',', '.')
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(text))
    return sign + text.replace(/\./g, '').replace(',', '.')
  return text ? sign + text.replace(/,/g, '') : ''
}

function num(value: unknown): number {
  const n = Number(plainNumber(value))
  return Number.isFinite(n) ? n : 0
}

function stated(value: unknown): number | undefined {
  const text = plainNumber(value)
  if (!text) return undefined
  const n = Number(text)
  return Number.isFinite(n) ? n : undefined
}

const SUMMARY_ROW =
  /^(?:sub[\s-]?total|grand\s+total|invoice\s+total|total(?:\s+(?:due|amount|sales))?|amount\s+due|balance(?:\s+due)?|(?:sales\s+)?tax(?:es)?|vat|gst|hst|pst|tips?|gratuity)(?:\s*\(?\s*[\d.,]+\s*%\s*\)?)?\s*:?$/i

const isSummaryRow = (name: string) => SUMMARY_ROW.test(name)

const PRINTED_TOTAL = /^(?:total|invoice\s+total|amount\s+due)\s*:?$/i

function printedTotal(row: unknown[]): number | undefined {
  const at = row.findIndex((cell) => PRINTED_TOTAL.test(String(cell ?? '').trim()))
  if (at === -1) return undefined
  return row
    .slice(at + 1)
    .map(stated)
    .filter((n): n is number => n !== undefined)
    .at(-1)
}

const CHARGE = /\b(?:fuel|surcharge|delivery|deposit|freight|levy)/i

const blank = (cell: unknown) => plainNumber(cell) === ''

const CURRENCY = /^(usd|eur|gbp|uah)$/i

function unitAfter(cell: unknown, marked: boolean): string {
  const m = (
    marked ? /\d\s*(?:\/|\bper\s+)\s*([a-z][a-z ]*?)\.?\s*$/i : /\d\s*([a-z][a-z ]*?)\.?\s*$/i
  ).exec(String(cell ?? '').trim())
  return m && !CURRENCY.test(m[1]) ? m[1].trim() : ''
}

const tableUnit = (written: string) => invoiceUnit(written) ?? written

export function pricedPer(price: number, priceUnit: string, lineUnit: string): number | null {
  if (!priceUnit || !lineUnit) return price
  const share = convertQuantity(1, lineUnit, priceUnit)
  return share === null ? null : Number((price * share).toPrecision(12))
}

const sameText = (a: unknown, b: unknown) =>
  String(a ?? '')
    .trim()
    .toLowerCase() ===
  String(b ?? '')
    .trim()
    .toLowerCase()

function header(row: unknown[]): Map<string, number> {
  const map = new Map<string, number>()
  row.forEach((cell, i) => {
    const key = String(cell ?? '')
      .trim()
      .toLowerCase()
    if (key) map.set(key, i)
  })
  return map
}

const TYPE_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  csv: 'text/csv',
  json: 'application/json',
}

/** The file names an upload is accepted under: every one a reader exists for, and no other. */
export function readableFileName(fileName: string): boolean {
  return Object.hasOwn(TYPE_BY_EXTENSION, extensionOf(fileName)) && fileName.includes('.')
}

/** The formats an upload is refused with, named the way the upload screen names them. */
export const READABLE_FORMATS = Object.keys(TYPE_BY_EXTENSION)
  .filter((extension) => extension !== 'jpeg')
  .map((extension) => extension.toUpperCase())

const extensionOf = (fileName: string): string => fileName.split('.').pop()?.toLowerCase() ?? ''

export async function prepareInput(input: ExtractInput): Promise<ExtractInput> {
  const generic = !input.mimeType || input.mimeType === 'application/octet-stream'
  const mimeType = (generic && TYPE_BY_EXTENSION[extensionOf(input.fileName)]) || input.mimeType
  if (mimeType !== 'image/avif') return { ...input, mimeType }
  try {
    return { ...input, mimeType: 'image/png', buffer: await sharp(input.buffer).png().toBuffer() }
  } catch (e) {
    throw unreadable(input, (e as Error).message)
  }
}

const isOldWorkbook = (input: ExtractInput) =>
  input.mimeType === 'application/vnd.ms-excel' || /\.xls$/i.test(input.fileName)

export function looksTabular(input: ExtractInput): boolean {
  return (
    input.mimeType.includes('csv') ||
    input.mimeType.includes('sheet') ||
    isOldWorkbook(input) ||
    /\.(csv|xlsx?)$/i.test(input.fileName)
  )
}

export class ExtractionRefused extends Error {}

export class CutShort extends ExtractionRefused {}

export class NotThisType extends ExtractionRefused {}

function unreadable(input: ExtractInput, reason: string): Error {
  return new ExtractionRefused(`Could not read ${input.fileName}: ${reason}`)
}

const readLocally = (model: string): ReadBy => ({
  model,
  promptVersion: PROMPT_VERSION,
  inputTokens: 0,
  outputTokens: 0,
})

const resultsOf = (payloads: ExtractionPayload[], readBy: ReadBy): ExtractionResult[] =>
  payloads.map((payload) => ({ payload, confidence: null, readBy }))

interface Sheet {
  name: string
  rows: unknown[][]
}

function plainCell(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || value instanceof Date) return value
  const cell = value as {
    result?: unknown
    richText?: { text: string }[]
    text?: unknown
    error?: unknown
  }
  if ('richText' in cell && Array.isArray(cell.richText))
    return cell.richText.map((run) => run.text).join('')
  if ('text' in cell) return plainCell(cell.text)
  if ('formula' in cell || 'sharedFormula' in cell) return plainCell(cell.result ?? null)
  return null
}

function csvText(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(buffer.subarray(2))
  if (buffer[0] === 0xfe && buffer[1] === 0xff)
    return new TextDecoder('utf-16be').decode(buffer.subarray(2))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return new TextDecoder('windows-1252').decode(buffer)
  }
}

function delimiterOf(text: string): string {
  const lines = text
    .slice(0, 4096)
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(0, 5)
  const count = (sep: string) =>
    lines.reduce((n, l) => n + l.replace(/"[^"]*"/g, '').split(sep).length - 1, 0)
  return [',', ';', '\t'].reduce((best, sep) => (count(sep) > count(best) ? sep : best), ',')
}

async function readSheets(input: ExtractInput): Promise<Sheet[]> {
  // An Excel 97-2003 workbook (.xls). One saved as .xlsx under the old name is read as .xlsx below.
  if (isOldWorkbook(input) && isCompoundFile(input.buffer)) {
    try {
      return readXls(input.buffer)
    } catch (e) {
      throw unreadable(input, e instanceof XlsUnreadable ? e.message : (e as Error).message)
    }
  }
  const wb = new Workbook()
  const isCsv = input.mimeType.includes('csv') || input.fileName.toLowerCase().endsWith('.csv')
  try {
    if (isCsv) {
      const text = csvText(input.buffer)
      await wb.csv.read(Readable.from(Buffer.from(text, 'utf8')), {
        map: (value: unknown) => value,
        parserOptions: { delimiter: delimiterOf(text) },
      })
    } else {
      assertZipWithinLimits(input.buffer)
      await wb.xlsx.load(input.buffer as unknown as ArrayBuffer)
    }
  } catch (e) {
    throw unreadable(input, (e as Error).message)
  }
  return wb.worksheets.map((sheet) => {
    const rows: unknown[][] = []
    sheet.eachRow((row) => {
      const values = row.values as unknown[]
      rows.push(
        Array.isArray(values)
          ? values.slice(1).map((value, i) => {
              const cell = row.getCell(i + 1)
              return cell.isMerged && cell.master.address !== cell.address ? '' : plainCell(value)
            })
          : [],
      )
    })
    return { name: sheet.name, rows }
  })
}

const COLUMN = {
  dish: /^(?:menu\s+item(?:\s+name)?|item(?:\s+name)?|name|dish|product)$/,
  product:
    /^(?:item|item\s+(?:description|name)|description(?:\s+of\s+goods)?|ingredient|product(?:\s+(?:name|description))?)$/,
  quantity:
    /^(?:qty|quantity)\.?(?:\s+(?:ship(?:ped)?|delivered|received|invoiced|sold|ordered))?$|^(?:shipped|delivered|received|sold|items\s+sold)(?:\s+qty)?$/,
  unit: /^(?:unit|uom|u\/m|unit\s+of\s+measure)$/,
  price: /^(?:unit\s+)?(?:price|cost|rate)(?:\s+(?:each|per\s+unit))?$|^(?:each|price\s+each)$/,
  total:
    /^(?:total(?:\s+price)?|line\s+(?:total|amount)|ext(?:ended|\.)?(?:\s+(?:price|amount|total|cost))?|amount)$/,
  described: /^(?:(?:item|product)\s+(?:description|name)|description(?:\s+of\s+goods)?)$/,
  takings: /^(?:(?:net|gross)\s+)?(?:sales|amount|revenue)$|^total(?:\s+sales)?$/,
  vendor: /^(?:vendor|supplier|distributor|seller)(?:\s+name)?$/,
  invoiceNumber: /^(?:invoice|inv\.?)(?:\s*(?:#|no\.?|num(?:ber)?))?$/,
  invoiceDate: /^(?:invoice\s+)?date$/,
  sku: /^(?:sku|item\s*(?:#|no\.?|code|number)|product\s+code|code)$/,
}

/* "unit_price", "Unit-Price" and "unit price" name the same column */
function columnOf(cols: Map<string, number>, pattern: RegExp): number | undefined {
  return [...cols].find(([key]) => pattern.test(key.replace(/[\s_-]+/g, ' ').trim()))?.[1]
}

const NO_QUANTITY =
  'no quantity column; a sales report needs a column of the portions sold, such as Qty, Quantity, Sold or Items sold'

const namesColumn = (rows: unknown[][], pattern: RegExp) =>
  rows.some((row) => columnOf(header(row), pattern) !== undefined)

const takingsOnly = (rows: unknown[][]) =>
  !namesColumn(rows, COLUMN.quantity) &&
  rows.some((row) => {
    const cols = header(row)
    return (
      columnOf(cols, COLUMN.dish) !== undefined &&
      (columnOf(cols, COLUMN.takings) !== undefined || columnOf(cols, COLUMN.price) !== undefined)
    )
  })

const DATE_COLUMNS = ['date', 'sale date', 'sales date', 'business date', 'day']

function dayIn(cell: unknown): string {
  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return ''
    const local = cell.getHours() === 0 && cell.getMinutes() === 0
    const pad = (n: number) => String(n).padStart(2, '0')
    return local
      ? `${cell.getFullYear()}-${pad(cell.getMonth() + 1)}-${pad(cell.getDate())}`
      : cell.toISOString().slice(0, 10)
  }
  return String(cell ?? '').trim()
}

const salesHeaderAt = (rows: unknown[][]) =>
  rows.findIndex((row) => {
    const cols = header(row)
    return (
      columnOf(cols, COLUMN.dish) !== undefined && columnOf(cols, COLUMN.quantity) !== undefined
    )
  })

function preambleDay(rows: unknown[][]): string | undefined {
  const labelled = labelledPreamble(rows).date
  if (labelled && numericDay(labelled)) return numericDay(labelled)
  for (const cell of rows.flat()) {
    const day = numericDay(dayIn(cell))
    if (day) return day
  }
  return undefined
}

async function salesTables(
  input: ExtractInput,
): Promise<{ payloads: SalesPayload[]; uncounted: string[] }> {
  const sheets = (await readSheets(input)).filter((s) => s.rows.length > 0)
  if (!sheets.some((s) => namesColumn(s.rows, COLUMN.quantity))) {
    throw unreadable(input, NO_QUANTITY)
  }
  const labelled = sheets.filter((s) => salesHeaderAt(s.rows) !== -1)
  const uncounted = sheets.filter((s) => takingsOnly(s.rows)).map((s) => s.name)
  if (labelled.length === 0) return { payloads: [], uncounted }
  const byDay = new Map<string, SalesLine[]>()
  for (const sheet of labelled) {
    const headerAt = salesHeaderAt(sheet.rows)
    salesOfSheet(sheet.rows.slice(headerAt), preambleDay(sheet.rows.slice(0, headerAt)), byDay)
  }
  const payloads: SalesPayload[] =
    byDay.size === 0
      ? [{ kind: 'sales', items: [] }]
      : [...byDay].map(([date, items]) =>
          date ? { kind: 'sales', date, items } : { kind: 'sales', items },
        )
  return { payloads, uncounted }
}

export async function parseSalesTables(input: ExtractInput): Promise<SalesPayload[]> {
  return (await salesTables(input)).payloads
}

async function salesResults(input: ExtractInput, readBy: ReadBy): Promise<ExtractionResult[]> {
  const { payloads, uncounted } = await salesTables(input)
  return [
    ...resultsOf(payloads, readBy),
    ...uncounted.map((sheet) => ({
      payload: { kind: 'sales' as const, items: [] },
      confidence: null,
      readBy,
      refused: `Could not read ${input.fileName}, sheet ${sheet}: ${NO_QUANTITY}`,
    })),
  ]
}

function salesOfSheet(
  rows: unknown[][],
  titled: string | undefined,
  byDay: Map<string, SalesLine[]>,
) {
  if (rows.length === 0) return
  const cols = header(rows[0])
  const nameCol = columnOf(cols, COLUMN.dish) ?? 0
  const qtyCol = columnOf(cols, COLUMN.quantity)
  if (qtyCol === undefined) return
  const takingsCol = columnOf(cols, COLUMN.takings)
  const priceCol = columnOf(cols, COLUMN.price) ?? (takingsCol === undefined ? 2 : undefined)
  const dateCol = DATE_COLUMNS.map((c) => cols.get(c)).find((i) => i !== undefined)

  const order =
    dateCol === undefined
      ? 'mdy'
      : (rows
          .slice(1)
          .map((row) => dayOrderOf(dayIn(row[dateCol])))
          .find((o) => o !== null) ?? 'mdy')
  for (const row of rows.slice(1)) {
    const name = String(row[nameCol] ?? '').trim()
    if (!name || isSummaryRow(name) || sameText(name, rows[0][nameCol])) continue
    const quantity = Math.round(num(row[qtyCol]))
    const unitPrice =
      priceCol !== undefined
        ? num(row[priceCol])
        : quantity === 0
          ? 0
          : Number((num(row[takingsCol!]) / quantity).toPrecision(12))
    if (blank(row[qtyCol]) && blank(row[priceCol ?? takingsCol!])) continue
    const written = dateCol === undefined ? '' : dayIn(row[dateCol])
    const day = numericDay(written, order) ?? (written || titled || '')
    const lines = byDay.get(day) ?? []
    lines.push({ menuItemName: name, quantity, unitPrice })
    byDay.set(day, lines)
  }
}

const invoiceNumberIn = (cell: string): string | undefined => {
  const match =
    /(?:\binvoice\b\s*(?:no\.?|num(?:ber)?|#)?\s*[:#]?\s*|#\s*)([a-z0-9][\w/.-]*)/i.exec(cell)
  return match && /\d/.test(match[1]) ? match[1] : undefined
}

function invoiceHeaderAt(rows: unknown[][]): number {
  return rows.findIndex((row) => {
    const cols = header(row)
    return (
      columnOf(cols, COLUMN.product) !== undefined &&
      columnOf(cols, COLUMN.quantity) !== undefined &&
      (columnOf(cols, COLUMN.price) !== undefined || columnOf(cols, COLUMN.total) !== undefined)
    )
  })
}

export async function parseInvoiceTables(input: ExtractInput): Promise<InvoicePayload[]> {
  const read = (await readSheets(input))
    .filter((s) => invoiceHeaderAt(s.rows) !== -1)
    .flatMap((s) => invoicesOfSheet(s.rows))
    .filter((payload) => payload.items.length > 0)
  return read.length > 0 ? read : [{ kind: 'invoice', items: [] }]
}

export async function parseInvoiceTable(input: ExtractInput): Promise<InvoicePayload> {
  return (await parseInvoiceTables(input))[0]
}

/* A vendor's export may state the paper on every row, and hold several papers one after another */
function papersOf(rows: unknown[][], headerAt: number) {
  const cols = header(rows[headerAt])
  const at = {
    vendorName: columnOf(cols, COLUMN.vendor),
    number: columnOf(cols, COLUMN.invoiceNumber),
    invoiceDate: columnOf(cols, COLUMN.invoiceDate),
  }
  const papers = new Map<string, { stated: Partial<InvoicePayload>; rows: unknown[][] }>()
  const last = { vendorName: '', number: '', invoiceDate: '' }
  for (const row of rows.slice(headerAt + 1)) {
    for (const key of ['vendorName', 'number', 'invoiceDate'] as const) {
      const col = at[key]
      const cell = col === undefined ? '' : dayIn(row[col])
      if (cell) last[key] = key === 'invoiceDate' ? (numericDay(cell) ?? cell) : cell
    }
    const key = JSON.stringify(last)
    const paper = papers.get(key) ?? {
      stated: Object.fromEntries(Object.entries(last).filter(([, value]) => value)),
      rows: [] as unknown[][],
    }
    paper.rows.push(row)
    papers.set(key, paper)
  }
  return [...papers.values()]
}

function invoicesOfSheet(rows: unknown[][]): InvoicePayload[] {
  const headerAt = invoiceHeaderAt(rows)
  return papersOf(rows, headerAt).map(({ stated, rows: own }) => {
    const read = invoiceOfSheet([...rows.slice(0, headerAt + 1), ...own])
    const { items, ...paper } = read
    return { ...paper, ...stated, items }
  })
}

function invoiceOfSheet(rows: unknown[][]): InvoicePayload {
  const headerAt = invoiceHeaderAt(rows)

  const cols = header(rows[headerAt])
  const nameCol = columnOf(cols, COLUMN.described) ?? columnOf(cols, COLUMN.product) ?? 0
  const qtyCol = columnOf(cols, COLUMN.quantity) ?? 1
  const unitCol = columnOf(cols, COLUMN.unit)
  const priceCol = columnOf(cols, COLUMN.price) ?? -1
  const totalCol = columnOf(cols, COLUMN.total)
  const skuCol = columnOf(cols, COLUMN.sku)

  const items: InvoiceLine[] = []
  let total: number | undefined
  for (const row of rows.slice(headerAt + 1)) {
    if (total === undefined) {
      const printed = printedTotal(row)
      if (printed !== undefined) {
        total = printed
        continue
      }
    }
    const rawName = String(row[nameCol] ?? '').trim()
    if (!rawName || isSummaryRow(rawName) || sameText(rawName, rows[headerAt][nameCol])) continue
    if (
      blank(row[qtyCol]) &&
      blank(row[priceCol]) &&
      (totalCol === undefined || blank(row[totalCol]))
    )
      continue
    const lineTotal = totalCol === undefined ? undefined : stated(row[totalCol])
    const sku = skuCol === undefined ? '' : String(row[skuCol] ?? '').trim()
    const priceUnit = tableUnit(unitAfter(row[priceCol], true))
    const unit = tableUnit(
      (unitCol === undefined ? '' : String(row[unitCol] ?? '').trim()) ||
        unitAfter(row[qtyCol], false) ||
        priceUnit,
    )
    const unitPrice = priceCol === -1 ? undefined : pricedPer(num(row[priceCol]), priceUnit, unit)
    items.push({
      rawName,
      ...(sku ? { sku } : {}),
      quantity: num(row[qtyCol]),
      unit,
      ...(typeof unitPrice === 'number' ? { unitPrice } : {}),
      ...(unitPrice === null ? { priceUnit } : {}),
      ...(lineTotal === undefined ? {} : { lineTotal }),
      ...(CHARGE.test(rawName) ? { kind: 'charge' as const } : {}),
    })
  }

  const labelled = labelledPreamble(rows.slice(0, headerAt))
  const preamble = rows
    .slice(0, headerAt)
    .flat()
    .map((c) => dayIn(c))
  const vendorName =
    labelled.vendor ??
    preamble.find((c) => c && !/invoice|date|#/i.test(c) && !PREAMBLE_LABEL.test(c))
  const number = labelled.number ?? preamble.map(invoiceNumberIn).find((n): n is string => !!n)
  const invoiceDate = labelled.date

  return {
    kind: 'invoice',
    ...(vendorName ? { vendorName } : {}),
    ...(number ? { number } : {}),
    ...(invoiceDate ? { invoiceDate } : {}),
    ...(total === undefined ? {} : { total }),
    items,
  }
}

const PREAMBLE_LABEL =
  /^(vendor|supplier|seller|sold by|from|invoice|invoice\s*(no\.?|number|#)|inv\.?\s*(no\.?|#)?|number|no\.?|(invoice\s*)?date|dated|issued)\s*[:#]?$/i

function labelledPreamble(rows: unknown[][]) {
  const out: { vendor?: string; number?: string; date?: string } = {}
  const kindOf = (label: string): 'vendor' | 'number' | 'date' | null => {
    const key = label
      .trim()
      .toLowerCase()
      .replace(/[:#]\s*$/, '')
      .trim()
    if (/^(vendor|supplier|seller|sold by|from)$/.test(key)) return 'vendor'
    if (/^((invoice\s*)?date|dated|issued)$/.test(key)) return 'date'
    if (/^(invoice(\s*(no\.?|number|#))?|inv\.?(\s*(no\.?|#))?|number|no\.?)$/.test(key))
      return 'number'
    return null
  }
  const take = (kind: 'vendor' | 'number' | 'date', value: string) => {
    const text = value.trim()
    if (!text || out[kind]) return
    out[kind] = kind === 'date' ? (numericDay(text) ?? text) : text
  }
  for (const row of rows) {
    const cells = row.map((c) => dayIn(c))
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]
      if (!cell) continue
      const colon = cell.indexOf(':')
      if (colon > 0) {
        const kind = kindOf(cell.slice(0, colon))
        const value = cell.slice(colon + 1)
        if (kind && value.trim()) {
          take(kind, value)
          continue
        }
      }
      const kind = kindOf(cell)
      if (!kind) continue
      const next = cells.slice(i + 1).find((c) => c)
      if (next !== undefined && kindOf(next) === null) take(kind, next)
    }
  }
  return out
}

/* ===== Reading a file into text the model can be given ===== */

const REMOVED = '<w:removed/>'
const DELETED = /<w:del\b[^>]*\/>|<w:del\b[^>]*>[\s\S]*?<\/w:del>/g
const RUN = /<w:r(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/w:r>/g
const PARAGRAPH = /<w:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/w:p>/g

const switchedOn = (props: string, name: string) => {
  const found = new RegExp(`<w:${name}\\b([^>]*)>`).exec(props)
  return !!found && !/w:val="(?:false|0|off)"/.test(found[1])
}

function unseen(run: string): boolean {
  const own = run.replace(/<w:rPrChange\b[\s\S]*?<\/w:rPrChange>/g, '')
  const props = /<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/.exec(own)?.[1] ?? ''
  return switchedOn(props, 'vanish') || switchedOn(props, 'strike')
}

const withoutUnseen = (xml: string) =>
  xml.replace(DELETED, '').replace(RUN, (run) => (unseen(run) ? '' : run))

const seenParagraphs = (xml: string) =>
  xml.replace(PARAGRAPH, (paragraph) => {
    const kept = withoutUnseen(paragraph)
    if (kept === paragraph) return paragraph
    return kept.replace(/<[^>]+>/g, '').trim() ? kept : REMOVED
  })

/* Word draws the numbers of an automatic list itself; they are not in the text. A recipe typed as a numbered list
 * ("1" + Tab + "cup sugar" with the 1 made by Word) would reach the model as "cup sugar". The numbers are written
 * into each listed paragraph as Word would show them. */
type ListLevel = { format: string; text: string; start: number }

function listLevels(numbering: string) {
  const abstractOf = new Map<string, string>()
  for (const m of numbering.matchAll(
    /<w:num w:numId="(\d+)"[^>]*>[\s\S]*?<w:abstractNumId w:val="(\d+)"\s*\/>/g,
  ))
    abstractOf.set(m[1], m[2])
  const levels = new Map<string, ListLevel>()
  for (const a of numbering.matchAll(
    /<w:abstractNum\b[^>]*w:abstractNumId="(\d+)"[\s\S]*?<\/w:abstractNum>/g,
  )) {
    for (const l of a[0].matchAll(/<w:lvl w:ilvl="(\d+)"[\s\S]*?<\/w:lvl>/g)) {
      levels.set(`${a[1]}:${l[1]}`, {
        format: /<w:numFmt w:val="(\w+)"/.exec(l[0])?.[1] ?? 'decimal',
        text: /<w:lvlText w:val="([^"]*)"/.exec(l[0])?.[1] ?? '%1',
        start: Number(/<w:start w:val="(\d+)"/.exec(l[0])?.[1] ?? 1),
      })
    }
  }
  return (numId: string, level: string) => levels.get(`${abstractOf.get(numId)}:${level}`)
}

function roman(n: number): string {
  const marks: [number, string][] = [
    [1000, 'M'],
    [900, 'CM'],
    [500, 'D'],
    [400, 'CD'],
    [100, 'C'],
    [90, 'XC'],
    [50, 'L'],
    [40, 'XL'],
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ]
  let out = ''
  let left = n
  for (const [value, mark] of marks)
    while (left >= value) {
      out += mark
      left -= value
    }
  return out
}

function listLabel(n: number, format: string): string {
  if (format === 'bullet') return '•'
  if (format === 'none') return ''
  if (format === 'lowerLetter') return String.fromCharCode(96 + (((n - 1) % 26) + 1))
  if (format === 'upperLetter') return String.fromCharCode(64 + (((n - 1) % 26) + 1))
  if (format === 'lowerRoman') return roman(n).toLowerCase()
  if (format === 'upperRoman') return roman(n)
  return String(n)
}

function withListNumbers(xml: string, numbering: string): string {
  if (!numbering) return xml
  const levelOf = listLevels(numbering)
  const counters = new Map<string, number>()
  return xml.replace(/<w:p\b(?:[^>]*\/>|[\s\S]*?<\/w:p>)/g, (paragraph) => {
    const numId = /<w:numId w:val="(\d+)"/.exec(paragraph)?.[1]
    if (!numId || numId === '0') return paragraph
    const ilvl = /<w:ilvl w:val="(\d+)"/.exec(paragraph)?.[1] ?? '0'
    const level = levelOf(numId, ilvl) ?? { format: 'decimal', text: '%1', start: 1 }
    const key = `${numId}:${ilvl}`
    counters.set(key, (counters.get(key) ?? level.start - 1) + 1)
    for (const k of [...counters.keys()])
      if (k.startsWith(`${numId}:`) && Number(k.split(':')[1]) > Number(ilvl)) counters.delete(k)
    const label = level.text
      .replace(/%(\d)/g, (_, d: string) => {
        const at = `${numId}:${Number(d) - 1}`
        const lv = levelOf(numId, String(Number(d) - 1)) ?? level
        return listLabel(counters.get(at) ?? lv.start, lv.format)
      })
      .trim()
    if (!label) return paragraph
    return paragraph.replace(
      /<w:p\b[^>]*>/,
      (open) => `${open}<w:r><w:t xml:space="preserve">${label} </w:t></w:r>`,
    )
  })
}

const LINE_BREAK = /<w:(?:br|cr)\b(?![^>]*w:type="(?:page|column)")[^>]*\/>/g

export async function docxToText(input: ExtractInput): Promise<string> {
  let xml: string | undefined
  let numbering: string
  try {
    assertZipWithinLimits(input.buffer)
    const zip = await JSZip.loadAsync(input.buffer)
    xml = await zip.file('word/document.xml')?.async('string')
    numbering = (await zip.file('word/numbering.xml')?.async('string')) ?? ''
  } catch (e) {
    throw unreadable(input, (e as Error).message)
  }
  if (!xml) throw unreadable(input, 'no word/document.xml inside')
  // a line break typed inside a paragraph (Shift+Enter) separates two printed lines
  xml = withListNumbers(xml, numbering).replace(LINE_BREAK, '<w:t>\n</w:t>')
  let body = withoutUnseen(seenParagraphs(xml))
  for (let inner = INNERMOST_TABLE; inner.test(body);)
    body = body.replace(inner, (table) => {
      const rows = tableRows(table)
      return rows || !table.includes(REMOVED) ? `<w:p >${rows}</w:p>` : REMOVED
    })
  return body
    .replace(/<w:p[ >]/g, '\n<w:p ')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => xmlEntity(entity))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const INNERMOST_TABLE = /<w:tbl\b[^>]*>(?:(?!<w:tbl\b)[\s\S])*?<\/w:tbl>/g

const linesOf = (cell: string) =>
  [...cell.matchAll(/<w:p\b(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/w:p>)/g)].map(([, inner = '']) =>
    inner
      .replace(/<w:tab\b[^>]*\/>/g, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  )

function tableRows(table: string): string {
  const out: string[] = []
  for (const [row] of table.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
    const cells = [...row.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)]
      .map(([cell]) => cell)
      .filter((cell) => !cell.includes(REMOVED) || /<w:p\b/.test(cell))
      .map(linesOf)
    const depth = Math.max(0, ...cells.map((lines) => lines.length))
    for (let i = 0; i < depth; i++) {
      const line = cells
        .map((lines) => lines[i] ?? '')
        .join(' | ')
        .replace(/(\s\|\s*)+$/, '')
        .trim()
      if (line) out.push(line)
    }
  }
  return out.join('\n')
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function xmlEntity(entity: string): string {
  const lower = entity.toLowerCase()
  if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16))
  if (lower.startsWith('#')) return String.fromCodePoint(Number(lower.slice(1)))
  return NAMED_ENTITIES[lower]
}

function readableUtf16(low: number, high: number): boolean {
  if (high === 0)
    return low === 0x09 || (low >= 0x20 && low !== 0x7f && (low < 0x80 || low >= 0xa0))
  return high === 0x20 || high === 0x21
}

export function utf16Text(buffer: Buffer): string {
  const runs: string[] = []
  let i = 0
  while (i + 1 < buffer.length) {
    let run = ''
    let j = i
    while (j + 1 < buffer.length && readableUtf16(buffer[j], buffer[j + 1])) {
      run += String.fromCharCode(buffer[j] | (buffer[j + 1] << 8))
      j += 2
    }
    if (/[A-Za-z].*[A-Za-z]/.test(run)) {
      runs.push(run.trim())
      i = j
    } else {
      i += 1
    }
  }
  return runs.join('\n')
}

const isWord97 = (input: ExtractInput): boolean =>
  /\.doc$/i.test(input.fileName) || input.mimeType === 'application/msword'

export async function docToText(input: ExtractInput): Promise<string> {
  let body: string
  try {
    body = (await new WordExtractor().extract(input.buffer)).getBody()
  } catch (e) {
    throw unreadable(input, (e as Error).message)
  }
  if (body.replace(/\s/g, '').length >= 20) return body.trim()
  return utf16Text(input.buffer)
}

function rowsToText(rows: unknown[][]): string {
  return rows.map((row) => row.map((cell) => String(cell ?? '').trim()).join('\t')).join('\n')
}

function sheetText(sheet: Sheet): string {
  return `Sheet: ${sheet.name}\n${rowsToText(sheet.rows)}`
}

export async function textFor(input: ExtractInput): Promise<string> {
  if (/\.docx$/i.test(input.fileName) || input.mimeType.includes('wordprocessingml')) {
    return docxToText(input)
  }
  if (isWord97(input)) return docToText(input)
  if (looksTabular(input)) {
    const sheets = (await readSheets(input)).filter((s) => s.rows.length > 0)
    return sheets.length === 1 ? rowsToText(sheets[0].rows) : sheets.map(sheetText).join('\n\n')
  }
  return input.buffer.toString('utf8')
}

const PART_CHARS = 20000
const MAX_PARTS = 16

const sheetLines = (sheet: Sheet): string[] => rowsToText(sheet.rows).split('\n')

function sheetParts(sheet: Sheet, budget: number): string[] {
  const whole = sheetText(sheet)
  if (whole.length <= budget) return [whole]
  const title = `Sheet: ${sheet.name}`
  const parts: string[] = []
  let current = title
  for (const row of sheetLines(sheet)) {
    const line = row.slice(0, budget - title.length - 1)
    if (current.length + 1 + line.length > budget) {
      parts.push(current)
      current = title
    }
    current += `\n${line}`
  }
  if (current !== title) parts.push(current)
  return parts
}

export async function textChunks(
  input: ExtractInput,
  budget = PART_CHARS,
  maxParts = MAX_PARTS,
): Promise<string[]> {
  if (!looksTabular(input)) return [await textFor(input)]
  const parts = (await readSheets(input))
    .filter((s) => s.rows.some((row) => row.some((cell) => String(cell ?? '').trim())))
    .flatMap((s) => sheetParts(s, budget))
  if (parts.reduce((sum, part) => sum + part.length, 0) > budget * maxParts) {
    throw unreadable(
      input,
      'it is too large to read in one upload; split it into smaller workbooks',
    )
  }
  return parts
}

/* ===== Stub extractor ===== */

@Injectable()
export class StubExtractor implements DocumentExtractor {
  async extract(input: ExtractInput): Promise<ExtractionResult[]> {
    const readBy = readLocally('stub')
    if (looksTabular(input)) {
      if (input.type === 'sales') {
        return salesResults(input, readBy)
      }
      if (input.type === 'invoice') {
        return resultsOf(await parseInvoiceTables(input), readBy)
      }
    }

    const fromJson = this.tryJson(input, readBy)
    if (fromJson) return fromJson

    if (!MODEL_READS.test(input.mimeType)) {
      throw unreadable(input, 'no extraction model is configured for this format')
    }
    return [{ payload: canned(input.type), confidence: 0.5, readBy }]
  }

  private tryJson(input: ExtractInput, readBy: ReadBy): ExtractionResult[] | null {
    if (!input.mimeType.includes('json') && !/\.json$/i.test(input.fileName)) return null
    try {
      const parsed = JSON.parse(input.buffer.toString('utf8')) as unknown
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const payloads = list.filter(
        (p): p is ExtractionPayload => !!p && (p as ExtractionPayload).kind === input.type,
      )
      return payloads.length ? resultsOf(payloads, readBy) : null
    } catch {
      return null
    }
  }
}

/* ===== Model extractors ===== */

const MODEL_TIMEOUT_MS = 180_000
const WORTH_ANOTHER_TRY = new Set([408, 409, 425, 429])

function refusedBy(source: string, status: number, detail: string): Error {
  const message = `${source} ${status}: ${detail.slice(0, 300)}`
  return status >= 500 || WORTH_ANOTHER_TRY.has(status)
    ? new Error(message)
    : new ExtractionRefused(message)
}

function answerOf(source: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new CutShort(
      `${source} answered with values that could not be read: ${(e as Error).message}`,
    )
  }
}

export interface ModelConfig {
  apiKey: string
  model: string
  effort?: 'low' | 'medium' | 'high'
  fetch?: typeof fetch
  pdf?: PdfReader
  run?: Run
  /* how long to wait before asking a busy or briefly unavailable model again (tests set no wait) */
  retryWaitMs?: number[]
  trace?: (step: string, detail: Record<string, unknown>) => void
}

const RECIPE_FIELDS = {
  name: { type: 'STRING' },
  portions: { type: 'NUMBER' },
  yieldQty: { type: 'NUMBER' },
  yieldUnit: { type: 'STRING' },
  items: {
    type: 'ARRAY',
    items: {
      type: 'OBJECT',
      properties: {
        rawName: { type: 'STRING' },
        quantity: { type: 'NUMBER', nullable: true },
        unit: { type: 'STRING' },
        quantityText: { type: 'STRING' },
        note: { type: 'STRING' },
      },
      required: ['rawName'],
    },
  },
}

const RESPONSE_SCHEMAS: Record<DocumentType, object> = {
  invoice: {
    type: 'OBJECT',
    properties: {
      vendorName: { type: 'STRING' },
      number: { type: 'STRING' },
      invoiceDate: { type: 'STRING' },
      subtotal: { type: 'NUMBER' },
      total: { type: 'NUMBER' },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            rawName: { type: 'STRING' },
            sku: { type: 'STRING' },
            quantity: { type: 'NUMBER' },
            unit: { type: 'STRING' },
            unitPrice: { type: 'NUMBER' },
            lineTotal: { type: 'NUMBER' },
            kind: { type: 'STRING', enum: ['product', 'charge', 'credit'] },
          },
          required: ['rawName', 'quantity', 'unit'],
        },
      },
    },
    required: ['items'],
  },
  sales: {
    type: 'OBJECT',
    properties: {
      date: { type: 'STRING' },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            menuItemName: { type: 'STRING' },
            quantity: { type: 'NUMBER' },
            unitPrice: { type: 'NUMBER' },
          },
          required: ['menuItemName', 'quantity', 'unitPrice'],
        },
      },
    },
    required: ['items'],
  },
  recipe: {
    type: 'OBJECT',
    properties: {
      ...RECIPE_FIELDS,
      subRecipes: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: RECIPE_FIELDS, required: ['name', 'items'] },
      },
    },
    required: ['name', 'items'],
  },
  menu: {
    type: 'OBJECT',
    properties: {
      name: { type: 'STRING' },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            name: { type: 'STRING' },
            price: { type: 'NUMBER' },
            section: { type: 'STRING' },
          },
          required: ['name', 'price'],
        },
      },
    },
    required: ['items'],
  },
}

const RECIPE_READ =
  'Extract this recipe as JSON: its name, how many portions it makes if the document states it, the yield quantity and unit if stated, and one entry per ingredient with the ingredient name exactly as written, the quantity as a number and the measurement unit as the line writes it, or an empty unit when the line states none; never choose a unit the line does not write. When one printed line or sentence lists several ingredients (separated by commas, "and", "+" or a colon after a component name, for example Sauce: 1 cup soy, 2 tbsp honey, 1 tsp salt), return one entry for each ingredient, each with its own name, quantity and unit. When the quantity is a range or a choice (2 or 4, 2-3, 1 to 2), give its first figure as the quantity and copy the quantity exactly as written into quantityText; otherwise leave quantityText out. A line the paper gives no amount keeps its name, with no quantity and the phrase as written (to taste, to fry, for garnish) in note, or no note when there is none; never drop such a line and never write 0 for it.'

const RECIPE_COMPONENTS =
  ' A component the file writes out with an ingredient list of its own (a sauce, dressing, dough or garnish) belongs to the recipe that uses it: return it under the subRecipes of that recipe, never as a separate entry in "documents", and keep a line for it among the items of that recipe, named as the component is named, with the quantity printed on that line, or no quantity if none is printed.'

const RECIPE_ENTRY =
  ' One entry is one dish or one preparation printed with an ingredient list of its own. A heading that only groups what is printed under it (a course, a chapter, a menu section, or the event, menu or collection the file is named after) is not a recipe: it gets no entry, and each dish printed under it is returned as its own entry, with its components under its own subRecipes.'

const RECIPE_LISTED =
  ' Return only lines printed in an ingredient list; never add an ingredient that is only mentioned in the method or that the document does not list; if there is no ingredient list return no items.'

const PROMPTS: Record<DocumentType, string> = {
  invoice:
    "Extract this vendor invoice as JSON. Keep each line item's raw ingredient name exactly as written. Quantities, units and unit prices are numbers; unit is copied exactly as printed in the unit-of-measure column (for example CS, EA, LB). Give sku only when the line prints an item code of its own, unitPrice only when the line prints a price per unit, and lineTotal only when the line states its own total; copy them as written rather than recomputing or inventing them. Subtotal, tax and total rows are not line items and produce no line; copy the printed subtotal into subtotal and the printed invoice total into total when the paper states them, and leave them out otherwise. Give kind charge for a line that is a charge rather than goods (a fuel surcharge, delivery fee, deposit, freight or a levy), and kind product for goods. Give invoiceDate as YYYY-MM-DD.",
  sales:
    'Extract this sales report as JSON: the date of the sales it reports as YYYY-MM-DD, and one line per menu item sold, with the item name exactly as written, the quantity sold and the unit selling price as numbers. Lines that are not a menu item (category or department totals, taxes, discounts, tips, payments, deposits) produce no line.',
  recipe: `${RECIPE_READ}${RECIPE_COMPONENTS}${RECIPE_ENTRY}${RECIPE_LISTED}`,
  menu: 'Extract this menu as JSON: the name the menu prints for itself, if any, and one entry per dish with the dish name exactly as written, its selling price as a number, and the menu section it is listed under if the menu has sections.',
}

const MODEL_READS = /^(image\/|application\/pdf)/

async function textParts(input: ExtractInput): Promise<string[] | null> {
  return MODEL_READS.test(input.mimeType) ? null : textChunks(input)
}

async function requestsOf(input: ExtractInput, readPdf: PdfReader): Promise<Piece[][]> {
  const texts = await textParts(input)
  if (texts) return texts.map((text): Piece[] => [{ kind: 'text', text }])
  const whole: Piece = { kind: 'file', mimeType: input.mimeType, data: input.buffer }
  if (input.mimeType !== 'application/pdf') return [[whole]]
  const pdf = await readPdf(input.buffer)
  if (!pdf || pdf.photos.length === 0) return [[whole]]
  const photos = pdf.photos.map((photo): Piece => ({ kind: 'photo', ...photo }))
  return [pdf.text ? [whole, ...photos] : photos]
}

function geminiPart(piece: Piece): object {
  if (piece.kind === 'text') return { text: piece.text }
  const inline = { inline_data: { mime_type: piece.mimeType, data: piece.data.toString('base64') } }
  return piece.kind === 'photo'
    ? { ...inline, media_resolution: { level: 'MEDIA_RESOLUTION_MEDIUM' } }
    : inline
}

function claudePart(piece: Piece): object {
  if (piece.kind === 'text') return { type: 'text', text: piece.text }
  const source = { type: 'base64', media_type: piece.mimeType, data: piece.data.toString('base64') }
  return piece.kind === 'file' && piece.mimeType === 'application/pdf'
    ? { type: 'document', source }
    : { type: 'image', source }
}

function tabular(input: ExtractInput): Promise<ExtractionResult[]> | null {
  if (!looksTabular(input)) return null
  const readBy = readLocally('spreadsheet')
  if (input.type === 'sales') {
    return salesResults(input, readBy).then((results) =>
      results.filter((r) => r.refused || (r.payload as SalesPayload).items.length > 0),
    )
  }
  if (input.type === 'invoice') {
    return parseInvoiceTables(input).then((payloads) =>
      resultsOf(
        payloads.filter((p) => p.items.length > 0),
        readBy,
      ),
    )
  }
  return null
}

const WHAT: Record<DocumentType, string> = {
  invoice: 'invoice',
  sales: 'sales report',
  recipe: 'recipe',
  menu: 'menu',
}

const A_DOCUMENT: Record<DocumentType, string> = {
  invoice: 'an invoice',
  sales: 'a sales report',
  recipe: 'a recipe',
  menu: 'a menu',
}

function instruction(type: DocumentType, workbook: boolean): string {
  const base = `${PROMPTS[type]} A single file may hold more than one; return each as a separate entry in "documents". When the file is not ${A_DOCUMENT[type]} at all, return no entry in "documents" and set "notThisType" to one sentence saying what the file is instead; otherwise leave "notThisType" null.`
  if (!workbook) return base
  return `${base} The text comes from a workbook, one sheet after another under "Sheet:" headings. Sheets that hold no ${WHAT[type]} (a table of contents, stock counts, order guides, schedules) produce no entry.`
}

function documentsSchema(type: DocumentType): object {
  return {
    type: 'OBJECT',
    properties: {
      documents: { type: 'ARRAY', items: RESPONSE_SCHEMAS[type] },
      notThisType: { type: 'STRING', nullable: true },
    },
    required: ['documents'],
  }
}

export const PROMPT_VERSION = '2026-11-16.1'

function asResults(type: DocumentType, parsed: unknown, source: string): ExtractionPayload[] {
  const answer = parsed as { documents?: unknown; notThisType?: unknown } | null
  const documents = answer?.documents
  if (!Array.isArray(documents)) throw new ExtractionRefused(`${source} returned no documents`)
  const reason = typeof answer?.notThisType === 'string' ? answer.notThisType.trim() : ''
  if (documents.length === 0 && reason) {
    throw new NotThisType(`This file is not ${A_DOCUMENT[type]}: ${reason}`)
  }
  return documents.map(
    (d) => ({ ...(d as Record<string, unknown>), kind: type }) as ExtractionPayload,
  )
}

export function jsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(jsonSchema)
  if (!schema || typeof schema !== 'object') return schema
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      key === 'type' && typeof value === 'string' ? value.toLowerCase() : jsonSchema(value),
    ]),
  )
}

const PARALLEL_PARTS = 4

async function inParallel<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const lane = async () => {
    while (!failed && next < items.length) {
      const at = next++
      try {
        out[at] = await work(items[at])
      } catch (e) {
        failed = true
        throw e
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return out
}

interface Reading {
  payloads: ExtractionPayload[]
  inputTokens: number
  outputTokens: number
}

function readOf(
  model: string,
  readings: Reading[],
  promptVersion = PROMPT_VERSION,
): ExtractionResult[] {
  const readBy: ReadBy = {
    model,
    promptVersion,
    inputTokens: readings.reduce((sum, r) => sum + r.inputTokens, 0),
    outputTokens: readings.reduce((sum, r) => sum + r.outputTokens, 0),
  }
  return readings.flatMap((r) => resultsOf(r.payloads, readBy))
}

async function readEach<T>(
  parts: readonly T[],
  read: (part: T) => Promise<Reading>,
): Promise<Reading[]> {
  const once = (part: T) =>
    read(part).catch((e: unknown) => {
      if (e instanceof CutShort) return read(part)
      throw e
    })
  const reads = await inParallel(parts, PARALLEL_PARTS, (part) =>
    once(part).catch((e: unknown) => {
      if (parts.length > 1 && e instanceof NotThisType) return e
      throw e
    }),
  )
  const readings = reads.filter((r): r is Reading => !(r instanceof NotThisType))
  const refused = reads.find((r): r is NotThisType => r instanceof NotThisType)
  if (refused && readings.every((r) => r.payloads.length === 0)) throw refused
  return readings
}

/* ===== Recipes and invoices: read by transcription (transcribe.ts) ===== */

const transcribed = (type: DocumentType) => type === 'recipe' || type === 'invoice'

async function largestDocxImage(input: ExtractInput): Promise<Piece | null> {
  try {
    assertZipWithinLimits(input.buffer)
    const zip = await JSZip.loadAsync(input.buffer)
    const media = Object.keys(zip.files).filter((n) => /^word\/media\/.+\.(png|jpe?g)$/i.test(n))
    let best: { name: string; data: Buffer } | null = null
    for (const name of media) {
      const data = Buffer.from(await zip.file(name)!.async('nodebuffer'))
      if (!best || data.length > best.data.length) best = { name, data }
    }
    return best
      ? {
          kind: 'photo',
          mimeType: /\.png$/i.test(best.name) ? 'image/png' : 'image/jpeg',
          data: best.data,
        }
      : null
  } catch {
    return null
  }
}

export async function sourceOf(
  input: ExtractInput,
  readPdf: PdfReader,
  run?: Run,
): Promise<Source> {
  if (input.mimeType.startsWith('image/'))
    return {
      route: 'image',
      pieces: [{ kind: 'photo', mimeType: input.mimeType, data: input.buffer }],
      layer: null,
    }
  if (input.mimeType === 'application/pdf') {
    const [layer, pdf] = await Promise.all([pdfLines(input.buffer, run), readPdf(input.buffer)])
    const photos = (pdf?.photos ?? []).map((photo): Piece => ({ kind: 'photo', ...photo }))
    return pdfRoute(layer, photos, { kind: 'file', mimeType: input.mimeType, data: input.buffer })
  }
  const texts = await textChunks(input)
  // a Word file that holds only a picture of the recipe is read from the picture
  if (/\.docx$/i.test(input.fileName) || input.mimeType.includes('wordprocessingml')) {
    if (texts.join('').replace(/\s/g, '').length < 80) {
      const image = await largestDocxImage(input)
      if (image) return { route: 'image', pieces: [image], layer: null }
    }
  }
  // a workbook: one reading per sheet, so a sheet that holds no recipe cannot decide for the others
  const pieces = looksTabular(input) ? texts.flatMap((t) => t.split(/\n\n(?=Sheet: )/)) : texts
  return { route: 'lines', texts: pieces, typed: true }
}

const titleOf = (fileName: string) =>
  fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_]+/g, ' ')
    .trim()
    .slice(0, 160) || 'Imported recipe'

async function readTranscribed(
  input: ExtractInput,
  ask: Ask,
  model: string,
  readPdf: PdfReader,
  run?: Run,
): Promise<ExtractionResult[]> {
  const recipe = input.type === 'recipe'
  const t = await transcribe(await sourceOf(input, readPdf, run), recipe, ask)
  const payloads = (recipe
    ? recipesOf(t, titleOf(input.fileName))
    : invoicesOf(t)) as unknown as ExtractionPayload[]
  if (payloads.length === 0) {
    const other = readAsOther(t, recipe)
    if (other) throw new NotThisType(`This file is not ${A_DOCUMENT[input.type]}: ${other}`)
  }
  return readOf(model, [{ payloads, inputTokens: t.inputTokens, outputTokens: t.outputTokens }])
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504])
const RETRY_WAIT_MS = [3000, 9000]

/* A busy or briefly unavailable model is asked again twice before the job fails over to the queue's retries. */
async function withRetries(
  call: () => Promise<Response>,
  waits = RETRY_WAIT_MS,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await call()
    if (res.ok || !RETRY_STATUS.has(res.status) || attempt >= waits.length) return res
    await res.text().catch(() => '')
    await new Promise((r) => setTimeout(r, waits[attempt]))
  }
}

@Injectable()
export class GeminiExtractor implements DocumentExtractor {
  constructor(private readonly cfg: ModelConfig) {}

  async extract(input: ExtractInput): Promise<ExtractionResult[]> {
    const table = await tabular(input)
    if (table?.length) return table
    if (transcribed(input.type))
      return readTranscribed(
        input,
        this.transcriber,
        this.cfg.model,
        this.cfg.pdf ?? pdfPhotos,
        this.cfg.run,
      )

    const workbook = looksTabular(input)
    const requests = await requestsOf(input, this.cfg.pdf ?? pdfPhotos)
    const readings = await readEach(requests, (pieces) =>
      this.ask(input.type, pieces.map(geminiPart), instruction(input.type, workbook)),
    )
    return readOf(this.cfg.model, readings)
  }

  /* one transcription call; a cut-short answer is asked once more */
  private readonly transcriber: Ask = async (system, pieces, schema, thinking) => {
    const once = () =>
      this.answer(pieces.map(geminiPart), schema, { system, thinking, maxOutputTokens: 32768 })
    return once().catch((e: unknown) => {
      if (e instanceof CutShort) return once()
      throw e
    }) as Promise<Answer>
  }

  private async ask(type: DocumentType, files: object[], prompt: string): Promise<Reading> {
    const said = await this.answer([{ text: prompt }, ...files], documentsSchema(type))
    return {
      payloads: asResults(type, said.parsed, 'Gemini'),
      inputTokens: said.inputTokens,
      outputTokens: said.outputTokens,
    }
  }

  private async answer(
    parts: object[],
    schema: object,
    options: { system?: string; thinking?: 'minimal' | 'low'; maxOutputTokens?: number } = {},
  ) {
    const body = {
      ...(options.system ? { systemInstruction: { parts: [{ text: options.system }] } } : {}),
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: schema,
        thinkingConfig: { thinkingLevel: options.thinking ?? 'low' },
        maxOutputTokens: options.maxOutputTokens ?? 16384,
      },
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.cfg.model}:generateContent?key=${this.cfg.apiKey}`
    const res = await withRetries(
      () =>
        (this.cfg.fetch ?? fetch)(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
        }),
      this.cfg.retryWaitMs,
    )
    if (!res.ok) throw refusedBy('Gemini', res.status, await res.text().catch(() => ''))
    const data = (await res.json()) as {
      candidates?: {
        finishReason?: string
        content?: { parts?: { text?: string; thought?: boolean }[] }
      }[]
      usageMetadata?: {
        promptTokenCount?: number
        candidatesTokenCount?: number
        thoughtsTokenCount?: number
      }
    }
    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .filter((part) => !part.thought && part.text)
      .map((part) => part.text)
      .join('')
    if (data.candidates?.[0]?.finishReason === 'MAX_TOKENS')
      throw new CutShort('Gemini reached its token limit, so the answer was cut short')
    if (!text) throw new Error('Gemini returned no content')
    const usage = data.usageMetadata
    return {
      parsed: answerOf('Gemini', text),
      inputTokens: usage?.promptTokenCount ?? 0,
      outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    }
  }
}

function strictSchema(schema: unknown): unknown {
  const read = jsonSchema(schema)
  const closed = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(closed)
    if (!node || typeof node !== 'object') return node
    // Claude takes plain JSON Schema: Gemini's propertyOrdering is left out
    const { nullable, ...rest } = node as Record<string, unknown>
    delete rest.propertyOrdering
    const out = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, closed(v)]))
    if (nullable === true) out.type = [out.type, 'null']
    return out.type === 'object' ? { ...out, additionalProperties: false } : out
  }
  return closed(read)
}

@Injectable()
export class ClaudeExtractor implements DocumentExtractor {
  constructor(private readonly cfg: ModelConfig) {}

  async extract(input: ExtractInput): Promise<ExtractionResult[]> {
    const table = await tabular(input)
    if (table?.length) return table
    if (transcribed(input.type))
      return readTranscribed(
        input,
        this.transcriber,
        this.cfg.model,
        this.cfg.pdf ?? pdfPhotos,
        this.cfg.run,
      )

    const workbook = looksTabular(input)
    const requests = await requestsOf(input, this.cfg.pdf ?? pdfPhotos)
    const readings = await readEach(requests, (pieces) =>
      this.ask(input.type, pieces.map(claudePart), workbook),
    )
    return readOf(this.cfg.model, readings)
  }

  private readonly transcriber: Ask = async (system, pieces, schema) => {
    const once = () =>
      this.call({
        system,
        content: pieces.map(claudePart),
        schema: strictSchema(schema),
        maxTokens: 32000,
      })
    const said = await once().catch((e: unknown) => {
      if (e instanceof CutShort) return once()
      throw e
    })
    return {
      parsed: answerOf('Claude', said.text),
      inputTokens: said.inputTokens,
      outputTokens: said.outputTokens,
    }
  }

  private async ask(type: DocumentType, files: object[], workbook: boolean): Promise<Reading> {
    const said = await this.call({
      content: [...files, { type: 'text', text: instruction(type, workbook) }],
      schema: strictSchema(documentsSchema(type)),
      maxTokens: 16000,
    })
    return {
      payloads: asResults(type, answerOf('Claude', said.text), 'Claude'),
      inputTokens: said.inputTokens,
      outputTokens: said.outputTokens,
    }
  }

  private async call(request: {
    system?: string
    content: object[]
    schema: unknown
    maxTokens: number
  }) {
    const body = {
      model: this.cfg.model,
      max_tokens: request.maxTokens,
      thinking: { type: 'adaptive' },
      ...(request.system ? { system: request.system } : {}),
      output_config: {
        effort: this.cfg.effort ?? 'low',
        format: { type: 'json_schema', schema: request.schema },
      },
      messages: [{ role: 'user', content: request.content }],
    }

    const res = await withRetries(
      () =>
        (this.cfg.fetch ?? fetch)('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': this.cfg.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
        }),
      this.cfg.retryWaitMs,
    )
    if (!res.ok) throw refusedBy('Claude', res.status, await res.text().catch(() => ''))
    const data = (await res.json()) as {
      stop_reason?: string
      content?: { type?: string; text?: string }[]
      usage?: { input_tokens?: number; output_tokens?: number }
    }
    if (data.stop_reason === 'refusal')
      throw new ExtractionRefused('Claude declined to read this file')
    if (data.stop_reason === 'max_tokens')
      throw new CutShort('Claude reached its token limit, so the answer was cut short')
    const text = data.content?.find((c) => c.type === 'text' && c.text)?.text
    if (!text) throw new Error('Claude returned no content')
    return {
      text,
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    }
  }
}

function canned(type: ExtractInput['type']): ExtractionPayload {
  switch (type) {
    case 'invoice':
      return {
        kind: 'invoice',
        vendorName: 'Sample Vendor',
        number: 'SAMPLE-001',
        items: [
          { rawName: 'Sample Ingredient', quantity: 10, unit: 'kg', unitPrice: 4.5, lineTotal: 45 },
        ],
      }
    case 'sales':
      return {
        kind: 'sales',
        items: [{ menuItemName: 'Sample Item', quantity: 1, unitPrice: 9.5 }],
      }
    case 'recipe':
      return {
        kind: 'recipe',
        name: 'Sample Recipe',
        portions: 4,
        yieldQty: 1,
        yieldUnit: 'portion',
        items: [{ rawName: 'Sample Ingredient', quantity: 0.5, unit: 'kg' }],
      }
    case 'menu':
      return {
        kind: 'menu',
        name: 'Sample Menu',
        items: [
          { name: 'Sample Menu Item', price: 12, section: 'Mains' },
          { name: 'Sample Dessert', price: 7, section: 'Desserts' },
        ],
      }
  }
}
