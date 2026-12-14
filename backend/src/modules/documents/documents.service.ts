import { modelReading } from './model-reading'
import { createHash } from 'node:crypto'
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common'
import type { DocumentStatus } from '../../generated/prisma/client'
import { dayKey, endOfDay, recordedAt, startOfDay } from '../../common/utils/calendar'
import { zoneOf } from '../../tenancy/organization-zone'
import { PrismaService } from '../../prisma/prisma.service'
import { receiveAgainstOrders } from '../../rules/orders'
import { componentMeasure } from '../../rules/recipes'
import { assertLocationOpen, soleLocation } from '../../rules/locations'
import { menuNameFrom, reviewedPayload, storedPayload } from './payload.schema'
import { StorageService } from '../../storage/storage.service'
import {
  assertChangesHere,
  changesHere,
  reachedLocations,
  requireLocation,
  requireTenant,
  worksAt,
} from '../../tenancy/tenant-context'
import { lockKey, serialized, type Serial } from '../../common/utils/serialize'
import { assertCategoryKind, assertReferencesOwned } from '../../tenancy/references'
import { money, num, numOrNull, rate } from '../../common/utils/decimal'
import type {
  DocumentType,
  ExtractionPayload,
  InvoiceLine,
  InvoicePayload,
  MenuPayload,
  RecipeLine,
  RecipePayload,
  SalesPayload,
  SubRecipe,
} from './extraction'
import { readableFileName, READABLE_FORMATS } from './extraction'
import { DocumentsQueue } from './documents.queue'
import { splitPrep } from './prep'
import { isAmountPhrase, mayBeLeftOut, plainAmount, readMeasure, withoutAmount } from './measures'
import {
  assertCatalogued,
  nameableUnit,
  ownUnitCode,
  ownUnitLabel,
  ownUnitLock,
  ownUnits,
} from '../../rules/units'
import { UnitsService } from '../units/units.service'
import {
  conversionRules,
  CostingService,
  recipeCostsAt,
  type RulesFor,
} from '../../costing/costing.service'
import {
  bridgedConversion,
  convertQuantity,
  dimensionOf,
  isBuiltInUnit,
  isConvertible,
  isMeasureName,
  normalizeUnit,
} from '../../costing/units'
import { dishCost } from '../../costing/costing.core'
import {
  catalogueLock,
  ingredientAliasLock,
  menuShapeLock,
  nameLock,
  recipeGraphLock,
  unitRulesLock,
  dishPlaceLock,
  salesAliasLock,
  sameName,
  sameKitchen,
  refuseTakenInKitchen,
} from '../../rules/names'
import { costHere, deliveryPrice, tooFine } from '../ingredients/pricing'
import { assertPaperNew, invoiceNumberLock } from '../../rules/invoices'
import { quantityTooFine } from '../../rules/stock'
import { refuseSalesNameTaken, salesNamesBound, salesNameTaken } from '../../rules/menus'
import {
  anyOf,
  DishBook,
  IngredientBook,
  key,
  Parking,
  sameWord,
  spellings,
  WEAK_MATCHES,
  type Match,
  type MatchKind,
} from './names'
import { Delivery } from './delivery'
import { ValidationFailed } from '../../common/filters/http-exception.filter'
import { pageOf, pageWindow } from '../../common/dto/pagination.dto'
import {
  DOCUMENT_STATUSES,
  DOCUMENT_TYPES,
  type DocumentsQuery,
  type DocumentsTypeQuery,
  type FileUnitsDto,
} from './dto/documents.dto'

/* ===== Constants ===== */

export const DOC_TYPES = DOCUMENT_TYPES
export const MAX_SIZE = 15 * 1024 * 1024

export const tooLarge = () =>
  new PayloadTooLargeException({ code: 'FILE_TOO_LARGE', message: 'File exceeds 15 MB' })
const MAX_NAME_BYTES = 200
const APPLY_TIMEOUT_MS = 30_000
const APPLIED = new Set<string>(['confirmed', 'partially_processed'])

const EVERY_LOCATION_KINDS = new Set<string>(['recipe', 'menu'])

type ApplyTarget = {
  organizationId: string
  locationId: string | null
  fileKey: string
  fileName: string
}

type Settled = {
  unmapped?: number | string
  unconverted?: number | string
  credits?: number | string
  charges?: number | string
}
type Seal = (tx: Serial, counts: Settled) => Promise<void>

function settledAs(counts: Settled): DocumentStatus {
  return Number(counts.unmapped ?? 0) > 0 ||
    Number(counts.unconverted ?? 0) > 0 ||
    Number(counts.credits ?? 0) > 0 ||
    Number(counts.charges ?? 0) > 0
    ? 'partially_processed'
    : 'confirmed'
}

const namesIn = (payload: ExtractionPayload | null): string[] => {
  if (!payload) return []
  if (payload.kind === 'invoice') {
    const received = payload.items.filter((i) => !isCharge(i) && !isCredit(i))
    return [...new Set(received.map((i) => i.rawName.trim()).filter(Boolean))]
  }
  if (payload.kind === 'recipe') {
    return [
      ...new Set(
        ownLines(payload)
          .map((i) => i.rawName.trim())
          .filter(Boolean),
      ),
    ]
  }
  return []
}

const ownLines = (payload: RecipePayload): RecipeLine[] => {
  const recipes = [payload, ...(payload.subRecipes ?? [])]
  const inside = new Set(recipes.map((r) => sameWord(r.name ?? '')))
  return recipes.flatMap((r) =>
    (r.items ?? []).filter((line) => {
      const named = sameWord(line.rawName)
      return named === sameWord(r.name ?? '') || !inside.has(named)
    }),
  )
}

const lineMoney = (line: InvoicePayload['items'][number]) => {
  const stated = line.lineTotal
  if (stated === undefined || !Number.isFinite(stated))
    return money(line.quantity * (line.unitPrice ?? 0))
  return money(line.quantity < 0 ? -Math.abs(stated) : stated)
}

const invoiceTotal = (items: InvoicePayload['items']) =>
  money(items.reduce((sum, line) => sum + lineMoney(line), 0))

const isCharge = (line: InvoiceLine) => line.kind === 'charge'

const isCredit = (line: InvoiceLine) =>
  line.kind === 'credit' || (!isCharge(line) && (line.quantity < 0 || lineMoney(line) < 0))

const unitPriceOf = (line: InvoiceLine) =>
  line.unitPrice ?? (line.quantity === 0 ? 0 : rate(lineMoney(line) / line.quantity))

const lineCalled = (line: InvoiceLine, index: number) =>
  `${line.rawName.trim()} (line ${index + 1})`

function priceRefusal(line: InvoiceLine, index: number) {
  if (line.unitPrice !== undefined) return null
  if (line.priceUnit && convertQuantity(1, line.unit, line.priceUnit) === null)
    return {
      code: 'PRICE_UNIT_UNCONVERTIBLE',
      message: `${lineCalled(line, index)} is priced per ${line.priceUnit}, and its quantity is in ${line.unit || 'no unit'}: a price per ${line.priceUnit} is not applied to the whole line; enter the price per ${line.unit || 'unit'} the paper means, or the quantity in ${line.priceUnit}`,
      line: index,
      field: 'unitPrice',
    }
  if (line.lineTotal === undefined)
    return {
      code: 'LINE_PRICE_MISSING',
      message: `${lineCalled(line, index)} states neither a unit price nor a line total; enter the price the paper states`,
      line: index,
      field: 'unitPrice',
    }
  return null
}

const weighed = (unit: string) => {
  const kind = dimensionOf(unit)
  return kind === 'mass' || kind === 'volume'
}

const unitRequired = (
  line: InvoiceLine,
  index: number,
  ingredient: { name: string; unit: string },
) => ({
  code: 'UNIT_REQUIRED',
  message: `${lineCalled(line, index)} states no unit, and ${ingredient.name} is counted in ${ingredient.unit}: a quantity with no unit is not received as ${ingredient.unit}; write the unit the paper states`,
  line: index,
  field: 'unit',
})

const MATCHED_BY: Record<MatchKind, string> = {
  sku: 'its code',
  vendorProduct: "the vendor's name for it",
  name: 'its name',
  alias: 'a name mapped to it earlier',
  plural: 'a plural or singular spelling of its name',
  prep: 'its name without the preparation',
}

function matchRefusal(line: InvoiceLine, index: number, match: Match | null, pick?: string) {
  if (!match || isCharge(line) || isCredit(line)) return null
  if (match.conflict)
    return pick === match.ingredient.id || pick === match.conflict.id
      ? null
      : {
          code: 'MATCH_CONFLICT',
          message: `${lineCalled(line, index)} carries code ${line.sku?.trim() ?? ''}, which is ${match.ingredient.name}, and its name reads as ${match.conflict.name}; choose which of the two this line is`,
          line: index,
          field: 'rawName',
        }
  if (!WEAK_MATCHES.has(match.via) || pick === match.ingredient.id) return null
  return {
    code: 'MATCH_NOT_ACCEPTED',
    message: `${lineCalled(line, index)} reads as ${match.ingredient.name} through ${MATCHED_BY[match.via]}; accept that match, or map the line to the ingredient it means`,
    line: index,
    field: 'rawName',
  }
}

export type AcceptedMatch = { line: number; ingredientId: string }

const picksOf = (accepted?: AcceptedMatch[]) =>
  new Map((accepted ?? []).map((a) => [a.line, a.ingredientId] as const))

const chosen = (match: Match | null, pick?: string) =>
  match?.conflict && pick === match.conflict.id ? match.conflict : (match?.ingredient ?? null)

type MatchedIngredient = { id: string; name: string; unit: string }

export type LineMatch = {
  line: number
  ingredient: MatchedIngredient | null
  via: MatchKind | null
  conflict: MatchedIngredient | null
  needsAccept: boolean
}

const matchedOf = (i: MatchedIngredient): MatchedIngredient => ({
  id: i.id,
  name: i.name,
  unit: i.unit,
})

const lineMatch = (line: InvoiceLine, index: number, match: Match | null): LineMatch => ({
  line: index,
  ingredient: match ? matchedOf(match.ingredient) : null,
  via: match?.via ?? null,
  conflict: match?.conflict ? matchedOf(match.conflict) : null,
  needsAccept: matchRefusal(line, index, match) !== null,
})

const ownedName = (name: string, dish: string, taken: (name: string) => boolean) => {
  const base = sameWord(dish) === sameWord(name) ? name : `${name} (${dish.trim()})`
  if (base !== name && !taken(base)) return base
  let n = 2
  while (taken(`${base} (${n})`)) n++
  return `${base} (${n})`
}

const withinCent = (a: number, b: number) =>
  Math.abs(Math.round(money(a) * 100) - Math.round(money(b) * 100)) <= 1

export interface UploadedMulterFile {
  originalname: string
  mimetype: string
  size: number
  buffer: Buffer
}

/* ===== Service ===== */

export interface ConfirmOptions {
  createNames?: NewIngredient[]
  recipesInFile?: Set<string>
  unreviewed?: Set<string>
  acceptedPriceJumps?: number[]
  acceptedMatches?: AcceptedMatch[]
}

export type UnitCarry = {
  ingredientId: string | null
  name: string
  unit: string
  base: string
  known: boolean
}

export type ReviewIssue = {
  severity: 'error' | 'warning'
  code: string
  message: string
  part?: number | null
  line?: number
  field?: string
  carry?: UnitCarry
}

const NEW_RECIPE = 'recipe-being-confirmed'
const PRICE_JUMP = 2

function severalDishes(name: string, places: string[]) {
  return `${name.trim()} is a separate dish at ${places.join(' and ')}, and a menu for every location cannot tell which one it means; upload this menu with the location chosen in the header, or give the dish a name of its own`
}

function stockUnitFor(unit: string): string {
  const written = normalizeUnit(unit)
  if (!written) return 'ea'
  const kind = dimensionOf(written)
  if (kind === 'mass') return 'kg'
  if (kind === 'volume') return 'l'
  if (kind === 'count') return 'ea'
  return written.slice(0, 20)
}

const STOCK_UNITS = ['kg', 'l', 'ea']

function stockChoices(units: { unit: string }[], orgUnits: ReadonlySet<string>): string[] {
  const measured = [
    ...new Set(units.filter((u) => !orgUnits.has(u.unit)).map((u) => stockUnitFor(u.unit))),
  ]
  return measured.length > 0 ? measured : STOCK_UNITS
}

const addable = (line: { rawName: string; quantity: number }) =>
  line.quantity > 0 && line.rawName.trim() !== ''

function newStockUnits(lines: RecipeLine[], orgUnits: ReadonlySet<string> = new Set()) {
  const stated = new Map<string, string>()
  const sized = new Map<string, string>()
  for (const written of lines) {
    const { line, note, unmeasured } = readMeasure(written)
    if (unmeasured || !line.unit.trim()) continue
    if (orgUnits.has(normalizeUnit(line.unit)) || dimensionOf(line.unit) === null) continue
    const stock = sameWord(splitPrep(line.rawName).name)
    const into = note ? sized : stated
    if (!into.has(stock)) into.set(stock, stockUnitFor(line.unit))
  }
  for (const [stock, unit] of sized) if (!stated.has(stock)) stated.set(stock, unit)
  return stated
}

export type NewIngredient = { name: string; unit: string; categoryId?: string | null }

export type NewName = {
  rawName: string
  name: string
  unit: string | null
  units?: string[]
  at: { part: number | null; line: number }[]
}

type Wanted = { name: string; unit: string; categoryId: string | null }

const productOf = (rawName: string) => splitPrep(withoutAmount(rawName)).name

const invoiceUnitFor = (unit: string) => (dimensionOf(unit) === null ? null : stockUnitFor(unit))

function wantedBy(
  entries: NewIngredient[] | undefined,
  keyOf: (name: string) => string,
  nameOf: (name: string) => string,
) {
  const out = new Map<string, Wanted>()
  for (const entry of entries ?? []) {
    const k = keyOf(entry.name)
    if (!k || out.has(k)) continue
    out.set(k, {
      name: nameOf(entry.name).trim(),
      unit: entry.unit.trim() ? normalizeUnit(entry.unit) : '',
      categoryId: entry.categoryId || null,
    })
  }
  return out
}

const invoiceWanted = (entries?: NewIngredient[]) => wantedBy(entries, sameWord, (name) => name)

const recipeWanted = (entries?: NewIngredient[]) =>
  wantedBy(entries, (name) => sameWord(productOf(name)), productOf)

const unitNotChosen = (rawName: string, name: string, line: number, part?: number | null) => ({
  code: 'INGREDIENT_UNIT_REQUIRED',
  message: `${rawName.trim()} (line ${line + 1}) is to be added as ${name}, and no unit is chosen for it; choose kg, l or ea for ${name} before it is added`,
  ...(part !== undefined && { part }),
  line,
  field: 'rawName',
})

function namesFound(
  found: {
    rawName: string
    name: string
    unit: string | null
    units?: string[]
    part: number | null
    line: number
  }[],
): NewName[] {
  const out = new Map<string, NewName>()
  for (const f of found) {
    const k = f.rawName.trim().toLowerCase()
    const known = out.get(k)
    if (known) {
      known.at.push({ part: f.part, line: f.line })
      if (f.units?.length) known.units = [...new Set([...(known.units ?? []), ...f.units])]
    } else
      out.set(k, {
        rawName: f.rawName.trim(),
        name: f.name,
        unit: f.unit,
        ...(f.units && { units: [...new Set(f.units)] }),
        at: [{ part: f.part, line: f.line }],
      })
  }
  return [...out.values()]
}

const unitNotCarried = ({ ingredientId, name, unit, base }: UnitCarry) =>
  `${name} is ${ingredientId ? `counted in ${base} and` : `new, counted in ${base}, and`} has no "${unit}"; add how much one "${unit}" is in ${base}`

const partOf = (fileName: string) => Number(/\((\d+)\/\d+\)$/.exec(fileName)?.[1] ?? 0)

/* A line the reading marked for review (see line-checks.ts): it is shown amber with the reason, until the line is
 * edited. It does not block the confirmation; it asks the reviewer to look at the paper. */
export function paperChecks(payload: ExtractionPayload): ReviewIssue[] {
  const marked = (check: string | undefined, line: number, part?: number | null): ReviewIssue[] =>
    check
      ? [
          {
            severity: 'warning',
            code: 'LINE_TO_CHECK',
            field: 'rawName',
            message: `Check this line against the paper: ${check}`,
            line,
            ...(part !== undefined && { part }),
          },
        ]
      : []
  if (payload.kind === 'recipe')
    return [
      ...payload.items.flatMap((l, i) => marked(l.check, i, null)),
      ...(payload.subRecipes ?? []).flatMap((sub, part) =>
        sub.items.flatMap((l, i) => marked(l.check, i, part)),
      ),
    ]
  if (payload.kind === 'invoice') return payload.items.flatMap((l, i) => marked(l.check, i))
  return []
}

function issueOf(e: HttpException): Omit<ReviewIssue, 'severity'> {
  const body = e.getResponse()
  const { part, line, field } = (typeof body === 'object' ? body : {}) as {
    part?: number | null
    line?: number
    field?: string
  }
  const { code, error } = failureOf(e)
  return {
    code,
    message: error,
    ...(part !== undefined && { part }),
    ...(line !== undefined && { line }),
    ...(field && { field }),
  }
}

function failureOf(e: HttpException): { code: string; error: string } {
  const body = e.getResponse()
  if (typeof body === 'string') return { code: 'BAD_REQUEST', error: body }
  const { code, message } = body as { code?: unknown; message?: unknown }
  const error =
    e instanceof ValidationFailed
      ? e.details.map((d) => d.message).join('; ')
      : Array.isArray(message)
        ? message.join('; ')
        : String(message ?? e.message)
  return { code: typeof code === 'string' ? code : 'BAD_REQUEST', error }
}

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger('DocumentsService')

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly queue: DocumentsQueue,
    private readonly costing: CostingService,
    private readonly units: UnitsService,
  ) {}

  async list(query: DocumentsQuery) {
    const where = {
      ...(query.type ? { type: query.type } : {}),
      ...(query.status ? { status: query.status } : {}),
    }
    const [docs, total] = await Promise.all([
      this.prisma.client.document.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...pageWindow(query),
        include: {
          extractions: {
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 1,
            select: { reusedFrom: true },
          },
        },
      }),
      this.prisma.client.document.count({ where }),
    ])
    const siblings = await this.siblingsOf(docs.map((d) => d.fileKey))
    return pageOf(
      docs.map((d) => {
        const parts = (siblings.get(d.fileKey) ?? []).map((p) => p.id)
        return {
          id: d.id,
          file: d.fileName,
          type: d.type,
          vendor: null as string | null,
          uploadedAt: d.createdAt.toISOString(),
          status: d.status,
          error: d.status === 'failed' ? d.error : null,
          reusedFrom: d.extractions[0]?.reusedFrom ?? null,
          part:
            parts.length > 1
              ? { index: parts.indexOf(d.id) + 1, of: parts.length, group: parts[0] }
              : null,
        }
      }),
      total,
      query,
    )
  }

  async summary(query: DocumentsTypeQuery) {
    const rows = await this.prisma.client.document.groupBy({
      by: ['status'],
      where: query.type ? { type: query.type } : {},
      _count: true,
    })
    const counts = Object.fromEntries(DOCUMENT_STATUSES.map((s) => [s, 0])) as Record<
      DocumentStatus,
      number
    >
    for (const row of rows) counts[row.status] = row._count
    return {
      ...counts,
      total: rows.reduce((sum, row) => sum + row._count, 0),
      reading: counts.queued + counts.processing,
    }
  }

  private async siblingsOf(fileKeys: string[]) {
    const related = await this.prisma.client.document.findMany({
      where: { fileKey: { in: [...new Set(fileKeys)] } },
      select: { id: true, fileKey: true, fileName: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    const siblings = new Map<string, typeof related>()
    for (const d of related) siblings.set(d.fileKey, [...(siblings.get(d.fileKey) ?? []), d])
    return siblings
  }

  async detail(id: string) {
    const doc = await this.prisma.client.document.findUnique({
      where: { id },
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] } },
    })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    const payload = await this.countedInOwnUnits(
      doc.organizationId,
      storedPayload(doc.extractions[0]?.payload),
    )
    return {
      id: doc.id,
      file: doc.fileName,
      type: doc.type,
      status: doc.status,
      error: doc.error,
      uploadedAt: doc.createdAt.toISOString(),
      reusedFrom: doc.extractions[0]?.reusedFrom ?? null,
      reading: modelReading(doc.extractions),
      extraction: payload,
      unresolved: await this.unresolvedNames(doc.organizationId, payload, doc.locationId),
      unconverted: await this.unconvertedLines(doc.organizationId, payload, doc.locationId),
      priceJumps: await this.priceJumps(doc.organizationId, payload, doc.locationId),
      matches:
        payload?.kind === 'invoice'
          ? (await this.invoiceLines(doc.organizationId, payload)).map(({ line, index, match }) =>
              lineMatch(line, index, match),
            )
          : [],
      siblings: ((await this.siblingsOf([doc.fileKey])).get(doc.fileKey) ?? [])
        .filter((d) => d.id !== doc.id)
        .map((d) => ({ id: d.id, file: d.fileName, status: d.status })),
    }
  }

  async mapName(id: string, rawName: string, ingredientId: string) {
    const doc = await this.prisma.client.document.findUnique({ where: { id } })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    await assertReferencesOwned(this.prisma.client, { ingredientId })
    // Mapping is open to staff because it is part of reviewing a document, so it reaches only the names
    // that document carries; the organization's name lists as a whole are a manager's to curate.
    const name = (rawName ?? '').trim().toLowerCase()
    if (name && !namesIn(await this.latestPayload(doc.id)).some((n) => n.toLowerCase() === name)) {
      throw new BadRequestException({
        code: 'NAME_NOT_ON_DOCUMENT',
        message: 'That name is not on this document',
      })
    }
    await this.bindOn(doc.id, doc.organizationId, rawName, ingredientId)
    return this.detail(id)
  }

  async bindOn(documentId: string, organizationId: string, rawName: string, ingredientId: string) {
    const name = (rawName ?? '').trim()
    if (!name)
      throw new BadRequestException({ code: 'NAME_REQUIRED', message: 'A name is required' })

    const payload = await this.latestPayload(documentId)
    const vendorId = await this.statedVendor(organizationId, payload)
    if (!vendorId) return this.bindName(organizationId, name, ingredientId)

    const sku =
      payload?.kind === 'invoice'
        ? payload.items.find((i) => i.rawName.trim().toLowerCase() === name.toLowerCase())?.sku
        : undefined
    await serialized(this.prisma.client, catalogueLock(organizationId, vendorId), async (tx) => {
      const known = await tx.vendorProduct.findFirst({
        where: { organizationId, vendorId, name: sameName(name) },
        select: { id: true },
      })
      if (known) {
        await tx.vendorProduct.update({
          where: { id: known.id },
          data: { ingredientId },
        })
        return
      }
      await tx.vendorProduct.create({
        data: {
          organizationId,
          vendorId,
          ingredientId,
          name,
          sku: await this.freeCode(tx, organizationId, vendorId, sku),
        },
      })
    })
  }

  private async freeCode(tx: Serial, organizationId: string, vendorId: string, sku?: string) {
    const code = sku?.trim()
    if (!code) return null
    const claimed = await tx.vendorProduct.findFirst({
      where: { organizationId, vendorId, sku: sameName(code) },
      select: { id: true },
    })
    return claimed ? null : code
  }

  private async latestPayload(documentId: string) {
    const extraction = await this.prisma.client.extraction.findFirst({
      where: { documentId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    return storedPayload(extraction?.payload)
  }

  async bindName(organizationId: string, rawName: string, ingredientId: string) {
    const name = (rawName ?? '').trim()
    if (!name)
      throw new BadRequestException({ code: 'NAME_REQUIRED', message: 'A name is required' })
    await serialized(this.prisma.client, ingredientAliasLock(organizationId, name), async (tx) => {
      const known = await tx.ingredientAlias.findFirst({
        where: { organizationId, rawName: sameName(name) },
        select: { id: true },
      })
      if (known) {
        await tx.ingredientAlias.update({
          where: { id: known.id },
          data: { ingredientId },
        })
        return
      }
      await tx.ingredientAlias.create({
        data: { organizationId, rawName: name, ingredientId },
      })
    })
  }

  private async nestedRecipes(
    organizationId: string,
    locationId: string | null,
    rawNames: string[],
    own: string,
  ) {
    const found = await this.prisma.client.recipe.findMany({
      where: {
        organizationId,
        name: anyOf(rawNames.flatMap(spellings)),
        ...sameKitchen(locationId),
      },
      orderBy: [{ locationId: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      select: { id: true, name: true, yieldAmount: true, yieldUnit: true },
    })
    const byName = new Map<string, (typeof found)[number]>()
    for (const recipe of found) {
      if (sameWord(recipe.name) !== sameWord(own) && !byName.has(sameWord(recipe.name))) {
        byName.set(sameWord(recipe.name), recipe)
      }
    }
    return (rawName: string) => byName.get(sameWord(rawName)) ?? null
  }

  async unresolvedNames(
    organizationId: string,
    payload: ExtractionPayload | null,
    locationId: string | null = null,
  ) {
    const names = namesIn(payload)
    if (names.length === 0) return []
    const vendorId = await this.statedVendor(organizationId, payload)
    const codes = new Map(
      payload?.kind === 'invoice'
        ? payload.items.map((i) => [i.rawName.trim(), i.sku] as const)
        : [],
    )
    const waiting = await this.prisma.client.invoiceItem.groupBy({
      by: ['description'],
      where: { ingredientId: null, invoice: { organizationId } },
      _count: { _all: true },
    })
    const lines = new Map(waiting.map((w) => [w.description.trim().toLowerCase(), w._count._all]))

    const book = await IngredientBook.read(
      this.prisma.client,
      organizationId,
      names.map((rawName) => ({ rawName, sku: codes.get(rawName) })),
      vendorId,
    )
    const nested =
      payload?.kind === 'recipe'
        ? await this.nestedRecipes(organizationId, locationId, names, payload.name ?? '')
        : () => null
    const out: { rawName: string; lines: number }[] = []
    for (const rawName of names) {
      if (book.find(rawName, codes.get(rawName))) continue
      if (payload?.kind === 'recipe' && book.prepared(rawName).ingredient) continue
      if (nested(rawName)) continue
      out.push({ rawName, lines: lines.get(rawName.toLowerCase()) ?? 0 })
    }
    return out
  }

  private async countedInOwnUnits(
    organizationId: string,
    payload: ExtractionPayload | null,
  ): Promise<ExtractionPayload | null> {
    if (payload?.kind !== 'recipe') return payload
    const orgUnits = await ownUnits(this.prisma.client, organizationId)
    const lines = ownLines(payload)
    const unstated = (line: RecipeLine) =>
      !(line.quantity > 0) && orgUnits.has(readMeasure(line, orgUnits).line.unit)
    if (!lines.some(unstated)) return payload
    const [book, conversions] = await Promise.all([
      IngredientBook.read(this.prisma.client, organizationId, lines),
      conversionRules(this.prisma.client, organizationId),
    ])
    const counted = (line: RecipeLine): RecipeLine => {
      if (!unstated(line)) return line
      const named = readMeasure(line, orgUnits).line
      const { ingredient } = book.prepared(line.rawName)
      return ingredient && isConvertible(named.unit, ingredient.unit, conversions(ingredient.id))
        ? { ...line, quantity: named.quantity, amountMissing: undefined }
        : line
    }
    return {
      ...payload,
      items: payload.items.map(counted),
      ...(payload.subRecipes && {
        subRecipes: payload.subRecipes.map((sub) => ({ ...sub, items: sub.items.map(counted) })),
      }),
    }
  }

  async unconvertedLines(
    organizationId: string,
    payload: ExtractionPayload | null,
    locationId: string | null = null,
  ) {
    if (payload?.kind === 'invoice') return this.unconvertedOnInvoice(organizationId, payload)
    if (payload?.kind !== 'recipe') return []
    const lines = ownLines(payload)
    if (lines.length === 0) return []
    const names = lines.map((line) => line.rawName)
    const [book, conversions, nested, orgUnits] = await Promise.all([
      IngredientBook.read(this.prisma.client, organizationId, lines),
      conversionRules(this.prisma.client, organizationId),
      this.nestedRecipes(organizationId, locationId, names, payload.name ?? ''),
      ownUnits(this.prisma.client, organizationId),
    ])
    const out: {
      rawName: string
      ingredientId: string
      ingredient: string
      from: string
      to: string
    }[] = []
    for (const line of lines) {
      const { ingredient } = book.prepared(line.rawName)
      const from = line.unit.trim()
      if (!ingredient || !from || dimensionOf(from, orgUnits) === null || nested(line.rawName))
        continue
      if (isConvertible(from, ingredient.unit, conversions(ingredient.id))) continue
      if (out.some((o) => o.ingredientId === ingredient.id && o.from === normalizeUnit(from)))
        continue
      out.push({
        rawName: line.rawName.trim(),
        ingredientId: ingredient.id,
        ingredient: ingredient.name,
        from: normalizeUnit(from),
        to: ingredient.unit,
      })
    }
    return out
  }

  private async invoiceLines(
    organizationId: string,
    payload: InvoicePayload,
    picks: ReadonlyMap<number, string> = new Map(),
  ) {
    const vendorId = await this.statedVendor(organizationId, payload)
    const [book, conversions] = await Promise.all([
      IngredientBook.read(this.prisma.client, organizationId, payload.items, vendorId),
      conversionRules(this.prisma.client, organizationId),
    ])
    return payload.items.map((line, index) => {
      const match = isCharge(line) ? null : book.find(line.rawName, line.sku)
      const ingredient = chosen(match, picks.get(index))
      const credit = isCharge(line) || isCredit(line)
      const received =
        ingredient && !credit && line.unit
          ? bridgedConversion(line.quantity, line.unit, ingredient.unit, conversions(ingredient.id))
          : null
      return { line, index, match, ingredient, credit, reaches: !line.unit || received !== null }
    })
  }

  private async unconvertedOnInvoice(organizationId: string, payload: InvoicePayload) {
    const orgUnits = await ownUnits(this.prisma.client, organizationId)
    const out: {
      rawName: string
      ingredientId: string
      ingredient: string
      from: string
      to: string
    }[] = []
    for (const { line, ingredient, credit, reaches } of await this.invoiceLines(
      organizationId,
      payload,
    )) {
      if (!ingredient || credit || reaches || dimensionOf(line.unit, orgUnits) === null) continue
      const from = normalizeUnit(line.unit)
      if (out.some((o) => o.ingredientId === ingredient.id && o.from === from)) continue
      out.push({
        rawName: line.rawName.trim(),
        ingredientId: ingredient.id,
        ingredient: ingredient.name,
        from,
        to: ingredient.unit,
      })
    }
    return out
  }

  async priceJumps(
    organizationId: string,
    payload: ExtractionPayload | null,
    locationId: string | null,
    picks: ReadonlyMap<number, string> = new Map(),
  ) {
    return (await this.pricedLines(organizationId, payload, locationId, picks))
      .flatMap((p) => (p.stated === null ? [] : [{ ...p, stated: p.stated }]))
      .filter(
        ({ stated, now }) => now > 0 && !(stated / now < PRICE_JUMP && now / stated < PRICE_JUMP),
      )
      .map(({ line, index, ingredient, stated, now }) => ({
        line: index,
        rawName: line.rawName.trim(),
        ingredient: ingredient.name,
        stated: money(stated),
        now: money(now),
        unit: ingredient.unit,
      }))
  }

  private async pricedLines(
    organizationId: string,
    payload: ExtractionPayload | null,
    locationId: string | null,
    picks: ReadonlyMap<number, string> = new Map(),
  ) {
    if (payload?.kind !== 'invoice' || payload.items.length === 0) return []
    const vendorId = await this.statedVendor(organizationId, payload)
    const [book, conversions] = await Promise.all([
      IngredientBook.read(this.prisma.client, organizationId, payload.items, vendorId),
      conversionRules(this.prisma.client, organizationId),
    ])
    const found = payload.items.flatMap((line, index) => {
      const ingredient = chosen(book.find(line.rawName, line.sku), picks.get(index))
      return ingredient && !isCharge(line) && line.kind !== 'credit'
        ? [{ line, index, ingredient }]
        : []
    })
    if (found.length === 0) return []
    const settings = locationId
      ? await this.prisma.client.ingredientLocationSettings.findMany({
          where: { locationId, ingredientId: { in: found.map((f) => f.ingredient.id) } },
          select: { ingredientId: true, costPerUnit: true },
        })
      : []
    const out: {
      line: (typeof found)[number]['line']
      index: number
      ingredient: (typeof found)[number]['ingredient']
      received: number
      stated: number | null
      now: number
    }[] = []
    for (const { line, index, ingredient } of found) {
      const received = bridgedConversion(
        line.quantity,
        line.unit,
        ingredient.unit,
        conversions(ingredient.id),
      )
      if (received === null || received <= 0) continue
      const paid = line.lineTotal ?? line.quantity * (line.unitPrice ?? 0)
      const stated = paid > 0 ? paid / received : null
      const now = costHere({
        costPerUnit: ingredient.costPerUnit,
        perLocation: settings.flatMap((s) =>
          s.ingredientId === ingredient.id && s.costPerUnit !== null
            ? [{ costPerUnit: s.costPerUnit }]
            : [],
        ),
      })
      out.push({ line, index, ingredient, received, stated, now })
    }
    return out
  }

  private async statedVendor(organizationId: string, payload: ExtractionPayload | null) {
    const stated = payload?.kind === 'invoice' ? payload.vendorName?.trim() : ''
    if (!stated) return null
    const vendor = await this.prisma.client.vendor.findFirst({
      where: { organizationId, name: sameName(stated) },
      select: { id: true },
    })
    return vendor?.id ?? null
  }

  async create(file: UploadedMulterFile, type: string) {
    if (!DOC_TYPES.includes(type as DocumentType)) {
      throw new BadRequestException({
        code: 'DOCUMENT_TYPE_INVALID',
        message: `type must be one of ${DOC_TYPES.join(', ')}`,
      })
    }
    if (!file) throw new BadRequestException({ code: 'FILE_REQUIRED', message: 'file is required' })
    if (!readableFileName(file.originalname)) {
      throw new BadRequestException({
        code: 'FILE_TYPE_UNSUPPORTED',
        message: `Unsupported file type: ${READABLE_FORMATS.slice(0, -1).join(', ')} and ${READABLE_FORMATS.at(-1)} can be read`,
      })
    }
    if (Buffer.byteLength(file.originalname) > MAX_NAME_BYTES) {
      throw new BadRequestException({
        code: 'FILE_NAME_TOO_LONG',
        message: 'The file name is too long; shorten it and upload again',
      })
    }

    const ctx = requireTenant()
    const locationId =
      EVERY_LOCATION_KINDS.has(type) && !ctx.locationId && changesHere(null)
        ? null
        : requireLocation()
    const fingerprint = createHash('sha256').update(file.buffer).digest('hex')
    const earlier = await this.prisma.client.document.findMany({
      where: { organizationId: ctx.organizationId, fingerprint },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, fileName: true, createdAt: true, status: true },
    })
    const fileKey = `documents/${ctx.organizationId}/${Date.now()}-${file.originalname}`
    await this.storage.put(fileKey, file.buffer, file.mimetype)

    const doc = await this.prisma.client.document.create({
      data: {
        organizationId: ctx.organizationId,
        locationId,
        type: type as DocumentType,
        fileKey,
        fileName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        fingerprint,
        status: 'queued',
        uploadedById: ctx.userId,
      },
    })
    await this.queued(doc.id)
    return {
      id: doc.id,
      status: doc.status,
      duplicateOf: earlier.map((d) => ({
        id: d.id,
        file: d.fileName,
        uploadedAt: d.createdAt.toISOString(),
        status: d.status,
      })),
    }
  }

  private async queued(id: string, fresh = false) {
    let jobId: string
    try {
      jobId = await this.queue.enqueue(id, fresh)
    } catch (error) {
      this.logger.error(`document ${id} could not be queued: ${(error as Error).message}`)
      const { count } = await this.prisma.client.document.updateMany({
        where: {
          id,
          OR: [{ status: 'queued' }, { status: 'processing', extractions: { none: {} } }],
        },
        data: {
          status: 'failed',
          error: 'The processing queue could not be reached; retry the document in a moment',
        },
      })
      if (count === 0) return
      throw new ServiceUnavailableException(
        'The document is saved, but the processing queue could not be reached; retry it in a moment',
      )
    }
    await this.prisma.client.document.update({ where: { id }, data: { jobId } })
  }

  async retry(id: string) {
    const doc = await this.prisma.client.document.findUnique({ where: { id } })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    if (doc.status !== 'failed') {
      throw new ConflictException({
        code: 'DOCUMENT_NOT_FAILED',
        message: 'Only a failed document can be retried',
      })
    }
    const siblings = await this.prisma.client.document.count({
      where: { fileKey: doc.fileKey, NOT: { id } },
    })
    if (siblings > 0) {
      throw new ConflictException({
        code: 'DOCUMENT_PART_NOT_RETRIED',
        message:
          'This part was read together with the rest of its file; reading it again would read the whole file a second time. Upload the file again, or enter this part by hand',
      })
    }
    const claimed = await this.prisma.client.document.updateMany({
      where: { id, status: 'failed' },
      data: { status: 'queued', error: null },
    })
    if (claimed.count === 0) {
      throw new ConflictException({
        code: 'DOCUMENT_NOT_FAILED',
        message: 'Only a failed document can be retried',
      })
    }
    await this.queued(id)
    return { id, status: 'queued' }
  }

  async readAgain(id: string) {
    const doc = await this.prisma.client.document.findUnique({
      where: { id },
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
    })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    const notReused = new ConflictException({
      code: 'DOCUMENT_NOT_REUSED',
      message:
        'Only a document waiting for review whose reading was reused from an earlier upload of the same file is read again',
    })
    if (doc.status !== 'requires_review' || !doc.extractions[0]?.reusedFrom) throw notReused
    const claimed = await this.prisma.client.document.updateMany({
      where: { id, status: 'requires_review' },
      data: { status: 'queued', error: null },
    })
    if (claimed.count === 0) throw notReused
    await this.queued(id, true)
    return { id, status: 'queued' }
  }

  async remove(id: string) {
    const doc = await this.prisma.client.document.findUnique({ where: { id } })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    if (APPLIED.has(doc.status)) {
      throw new ConflictException({
        code: 'DOCUMENT_CONFIRMED_KEPT',
        message: 'A confirmed document is the record of what it moved, so it cannot be deleted',
      })
    }
    const removed = await this.prisma.client.document.deleteMany({
      where: { id, status: { notIn: ['confirmed', 'partially_processed', 'processing'] } },
    })
    if (removed.count === 0) {
      throw new ConflictException({
        code: 'DOCUMENT_PROCESSING',
        message: 'This document is being processed; delete it once that is done',
      })
    }
    const shared = await this.prisma.client.document.count({ where: { fileKey: doc.fileKey } })
    if (shared === 0) await this.storage.remove(doc.fileKey)
    return { id, deleted: true }
  }

  private async assertNewIngredients(entries: NewIngredient[] = []) {
    for (const entry of entries) if (entry.unit.trim()) assertCatalogued(entry.unit)
    const categories = [...new Set(entries.flatMap((e) => (e.categoryId ? [e.categoryId] : [])))]
    await assertReferencesOwned(this.prisma.client, { categoryId: categories })
    for (const categoryId of categories)
      await assertCategoryKind(this.prisma.client, categoryId, 'ingredient')
  }

  async confirm(id: string, override?: ExtractionPayload, options: ConfirmOptions = {}) {
    const doc = await this.prisma.client.document.findUnique({
      where: { id },
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
    })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    if (APPLIED.has(doc.status)) {
      throw new ConflictException({
        code: 'DOCUMENT_ALREADY_CONFIRMED',
        message: 'Document is already confirmed',
      })
    }
    if (doc.status !== 'requires_review') {
      throw new ConflictException({
        code: 'DOCUMENT_NOT_READY',
        message: 'Document is not ready for review',
      })
    }
    await assertLocationOpen(this.prisma.client, doc.locationId)
    const stored = storedPayload(doc.extractions[0]?.payload) ?? undefined
    if (!override && !stored)
      throw new BadRequestException({
        code: 'EXTRACTION_MISSING',
        message: 'No extracted data to apply',
      })
    const payload = reviewedPayload(override ?? stored, doc.type)
    if (payload.kind !== 'recipe' && payload.items.length === 0) {
      throw new BadRequestException({
        code: 'DOCUMENT_EMPTY',
        message:
          'Nothing was read on this document, so there is nothing to apply; add its lines in the review, or delete it',
      })
    }
    await this.assertNewIngredients(options.createNames)
    const picks = picksOf(options.acceptedMatches)
    if (payload.kind === 'invoice') {
      const refused = (await this.invoiceLines(doc.organizationId, payload, picks))
        .map(({ line, index, match }) => matchRefusal(line, index, match, picks.get(index)))
        .find((r) => r !== null)
      if (refused) throw new BadRequestException(refused)
    }
    const accepted = new Set(options.acceptedPriceJumps ?? [])
    const jump = (await this.priceJumps(doc.organizationId, payload, doc.locationId, picks)).find(
      (j) => !accepted.has(j.line),
    )
    if (jump)
      throw new BadRequestException({
        code: 'PRICE_JUMP_NOT_ACCEPTED',
        message: `${jump.rawName} on line ${jump.line + 1} is priced at ${jump.stated} per ${jump.unit}, where this location pays ${jump.now} per ${jump.unit}; accept the price of that line, or correct it`,
        line: jump.line,
        field: 'unitPrice',
      })
    const recipesInFile =
      options.recipesInFile ??
      (payload.kind === 'recipe'
        ? await this.recipesWaitingBeside(doc.fileKey, [doc.id])
        : undefined)

    const claimed = await this.prisma.client.document.updateMany({
      where: { id, status: 'requires_review' },
      data: { status: 'processing' },
    })
    if (claimed.count === 0) {
      throw new ConflictException({
        code: 'DOCUMENT_CONFIRMING',
        message: 'Document is already being confirmed',
      })
    }
    let sealed: DocumentStatus | null = null
    const seal: Seal = async (tx, counts) => {
      const status = settledAs(counts)
      const done = await tx.document.updateMany({
        where: { id, status: 'processing' },
        data: { status },
      })
      if (done.count === 0)
        throw new ConflictException({
          code: 'DOCUMENT_CONFIRMING',
          message: 'Document is already being confirmed',
        })
      if (override)
        await tx.extraction.create({
          data: { organizationId: doc.organizationId, documentId: id, payload: payload as object },
        })
      sealed = status
    }
    let summary: Awaited<ReturnType<DocumentsService['apply']>>
    try {
      summary = await this.apply(doc, payload, { ...options, recipesInFile }, seal)
    } catch (error) {
      await this.prisma.client.document.updateMany({
        where: { id, status: 'processing' },
        data: { status: 'requires_review' },
      })
      throw error
    }
    const status = sealed ?? settledAs(summary)
    if (sealed === null)
      await this.prisma.client.document.update({ where: { id }, data: { status } })
    return { id, status, ...summary }
  }

  private async recipesWaitingBeside(fileKey: string, besides: string[]) {
    const waiting = await this.prisma.client.document.findMany({
      where: {
        fileKey,
        type: 'recipe',
        status: 'requires_review',
        id: { notIn: besides },
      },
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
    })
    const names = new Set<string>()
    for (const d of waiting) {
      const read = storedPayload(d.extractions[0]?.payload)
      if (read?.kind === 'recipe' && read.name.trim()) names.add(sameWord(read.name))
    }
    return names
  }

  async check(id: string, override?: unknown, options: ConfirmOptions = {}) {
    const doc = await this.prisma.client.document.findUnique({
      where: { id },
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
    })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    const stated = override ?? storedPayload(doc.extractions[0]?.payload)
    const issues: ReviewIssue[] = []
    const newNames: NewName[] = []
    const matches: LineMatch[] = []
    const picks = picksOf(options.acceptedMatches)
    const answer = () => ({ issues, newNames, matches })
    if (!stated) return answer()
    let payload: ExtractionPayload
    try {
      payload = reviewedPayload(stated, doc.type)
      await assertLocationOpen(this.prisma.client, doc.locationId)
      await this.assertNewIngredients(options.createNames)
    } catch (e) {
      if (!(e instanceof HttpException)) throw e
      issues.push({ severity: 'error', ...issueOf(e) })
      return answer()
    }
    if (payload.kind !== 'recipe' && payload.items.length === 0) {
      issues.push({
        severity: 'error',
        code: 'DOCUMENT_EMPTY',
        message:
          payload.kind === 'sales'
            ? 'No dish was read on this report. Sales are recorded by dish sold, and a report of totals by category (food, beverages, tax) names no dish to record; add the dishes sold, or delete it'
            : 'Nothing was read on this document; add its lines, or delete it',
      })
      return answer()
    }
    issues.push(...paperChecks(payload))
    const zone = await zoneOf(this.prisma, doc.organizationId)
    const dated = (stated: string | undefined, field: string, paper: string) => {
      if (!stated) {
        issues.push({
          severity: 'warning',
          code: 'DATE_MISSING',
          message: `No date was read: the ${paper} will be recorded on today's date; enter the date printed on it`,
          field,
        })
        return
      }
      try {
        recordedAt(stated, zone)
      } catch (e) {
        if (!(e instanceof HttpException)) throw e
        issues.push({ severity: 'error', field, ...issueOf(e) })
      }
    }
    if (payload.kind === 'recipe') {
      const read = await this.recipeIssues(doc.organizationId, doc.locationId, payload, {
        ...options,
        recipesInFile: await this.recipesWaitingBeside(doc.fileKey, [doc.id]),
      })
      newNames.push(...read.newNames)
      issues.push(...read.issues)
    }
    if (payload.kind === 'invoice') {
      const vendorName = payload.vendorName?.trim() || null
      const vendor = vendorName
        ? await this.prisma.client.vendor.findFirst({
            where: { organizationId: doc.organizationId, name: sameName(vendorName) },
            select: { id: true },
          })
        : null
      try {
        await assertPaperNew(this.prisma.client, doc.organizationId, {
          number: payload.number,
          vendorId: vendor?.id ?? null,
          vendorName,
        })
      } catch (e) {
        if (!(e instanceof HttpException)) throw e
        issues.push({ severity: 'error', field: 'number', ...issueOf(e) })
      }
      dated(payload.invoiceDate, 'invoiceDate', 'invoice')
      if (!vendorName)
        issues.push({
          severity: 'warning',
          code: 'VENDOR_MISSING',
          message:
            'No vendor was read: the invoice is recorded with no vendor, its lines are not read in a vendor catalogue, and its number is checked only against other papers with no vendor; enter the vendor',
          field: 'vendorName',
        })
      else if (!vendor)
        issues.push({
          severity: 'warning',
          code: 'VENDOR_UNKNOWN',
          message: `${vendorName} is not one of your vendors: the invoice is recorded under that name with no vendor, so its lines are not read in a vendor catalogue and their prices name no vendor; add the vendor, or correct the name to one you have`,
          field: 'vendorName',
        })
      payload.items.forEach((line, index) => {
        const refused = priceRefusal(line, index)
        if (refused) issues.push({ severity: 'error', ...refused })
      })
      const listed = invoiceWanted(options.createNames)
      const unknown: Parameters<typeof namesFound>[0] = []
      for (const { line, index, match, ingredient, credit, reaches } of await this.invoiceLines(
        doc.organizationId,
        payload,
        picks,
      )) {
        matches.push(lineMatch(line, index, match))
        const refused = matchRefusal(line, index, match, picks.get(index))
        if (refused) issues.push({ severity: 'error', ...refused })
        if (!ingredient && !credit) {
          if (line.rawName.trim())
            unknown.push({
              rawName: line.rawName,
              name: line.rawName.trim(),
              unit: invoiceUnitFor(line.unit),
              part: null,
              line: index,
            })
          const wanted = addable(line) ? listed.get(sameWord(line.rawName)) : undefined
          if (wanted && !wanted.unit)
            issues.push({ severity: 'error', ...unitNotChosen(line.rawName, wanted.name, index) })
          else if (wanted && !line.unit && weighed(wanted.unit))
            issues.push({ severity: 'error', ...unitRequired(line, index, wanted) })
          else if (wanted)
            issues.push({
              severity: 'warning',
              code: 'INGREDIENT_ADDED',
              message: `${line.rawName.trim()} is not in the catalogue and will be added, counted in ${wanted.unit}, at the price this line states`,
              line: index,
              field: 'rawName',
            })
          else
            issues.push({
              severity: 'warning',
              code: 'INVOICE_LINE_UNMAPPED',
              message: `${line.rawName.trim()} is not in the catalogue: the line is recorded on the invoice but receives no stock; map it below, or tick it under New ingredients, to receive it`,
              line: index,
              field: 'rawName',
            })
        } else if (ingredient && !credit && !line.unit && weighed(ingredient.unit))
          issues.push({ severity: 'error', ...unitRequired(line, index, ingredient) })
        else if (ingredient && !credit && !reaches)
          issues.push({
            severity: 'error',
            code: 'UNIT_NOT_CONVERTIBLE',
            message:
              dimensionOf(line.unit) === null
                ? `"${line.unit}" is not a unit of measure, and ${ingredient.name} is counted in ${ingredient.unit}; write the quantity in a unit of measure`
                : `${ingredient.name} is counted in ${ingredient.unit}, and ${line.unit} does not convert to it; record a conversion below, or write the quantity in a unit of the same kind`,
            line: index,
            field: 'unit',
          })
      }
      newNames.push(...namesFound(unknown))
      for (const fine of await this.pricedLines(
        doc.organizationId,
        payload,
        doc.locationId,
        picks,
      )) {
        if (quantityTooFine(fine.received))
          issues.push({
            severity: 'warning',
            code: 'QUANTITY_TOO_FINE',
            message: `${fine.line.quantity} ${fine.line.unit} of ${fine.line.rawName.trim()} is ${fine.received} ${fine.ingredient.unit}, finer than the thousandth of a ${fine.ingredient.unit} stock is kept to; count ${fine.ingredient.name} in a smaller unit`,
            line: fine.index,
            field: 'quantity',
          })
        if (
          fine.line.unitPrice === undefined &&
          fine.stated !== null &&
          !priceRefusal(fine.line, fine.index)
        )
          issues.push({
            severity: 'warning',
            code: 'PRICE_FROM_TOTAL',
            message: `${fine.line.rawName.trim()} states only a total, so it is priced at ${rate(fine.stated)} per ${fine.ingredient.unit}: the total divided by the ${fine.received} ${fine.ingredient.unit} received`,
            line: fine.index,
            field: 'unitPrice',
          })
        if (fine.stated === null || !tooFine(fine.stated)) continue
        issues.push({
          severity: 'warning',
          code: 'PRICE_TOO_FINE',
          message: `${fine.line.rawName.trim()} comes to ${fine.stated.toPrecision(3)} per ${fine.ingredient.unit}, and prices are kept to four decimals, so ${fine.ingredient.name} is priced at ${rate(fine.stated)}; price it in a larger unit`,
          line: fine.index,
          field: 'unitPrice',
        })
      }
      for (const jump of await this.priceJumps(
        doc.organizationId,
        payload,
        doc.locationId,
        picks,
      )) {
        issues.push({
          severity: 'error',
          code: 'PRICE_FAR_FROM_USUAL',
          message: `${jump.rawName} at ${jump.stated} per ${jump.unit}, where this location pays ${jump.now} per ${jump.unit}; check the quantity, unit and price, and accept this line if the price is right`,
          line: jump.line,
          field: 'unitPrice',
        })
      }
      payload.items.forEach((line, index) => {
        if (line.lineTotal === undefined || line.unitPrice === undefined) return
        const computed = money(line.quantity * line.unitPrice)
        const stated = lineMoney(line)
        if (withinCent(computed, stated)) return
        issues.push({
          severity: 'warning',
          code: 'LINE_ARITHMETIC',
          message: `${line.rawName.trim()}: ${line.quantity} at ${line.unitPrice} comes to ${computed.toFixed(2)}, and the line states a total of ${stated.toFixed(2)}; check the quantity, the unit price and the total`,
          line: index,
          field: 'lineTotal',
        })
      })
      const printed = payload.total
      if (printed !== undefined && printed !== null) {
        const sum = invoiceTotal(payload.items)
        if (!withinCent(sum, printed))
          issues.push({
            severity: 'warning',
            code: 'INVOICE_TOTAL_MISMATCH',
            message: `The lines add up to ${sum.toFixed(2)}, and the invoice prints a total of ${printed.toFixed(2)}; check for a line that is missing, repeated or misread`,
            field: 'total',
          })
      }
    }
    if (payload.kind === 'sales') {
      const dishes = await DishBook.read(
        this.prisma.client,
        doc.organizationId,
        payload.items.map((line) => line.menuItemName),
        doc.locationId,
      )
      const sold: { menuItemId: string; quantity: number; unitPrice: number }[] = []
      for (const line of payload.items) {
        const dish = line.quantity < 0 || line.unitPrice < 0 ? null : dishes.find(line.menuItemName)
        if (dish)
          sold.push({
            menuItemId: dish.id,
            quantity: Math.round(line.quantity),
            unitPrice: money(line.unitPrice),
          })
      }
      dated(payload.date, 'date', 'report')
      try {
        const date = recordedAt(payload.date, zone)
        if (sold.length > 0)
          await this.assertNotRecorded(
            this.prisma.client,
            doc.organizationId,
            doc.locationId,
            date,
            zone,
            sold,
          )
      } catch (e) {
        if (!(e instanceof HttpException)) throw e
        if (!issues.some((i) => i.field === 'date' && i.severity === 'error'))
          issues.push({ severity: 'error', field: 'date', ...issueOf(e) })
      }
      payload.items.forEach((sold, line) => {
        if (
          sold.quantity >= 0 &&
          sold.unitPrice >= 0 &&
          dishes.find(sold.menuItemName) &&
          sold.quantity !== Math.round(sold.quantity)
        )
          issues.push({
            severity: 'warning',
            code: 'QUANTITY_ROUNDED',
            message: `${sold.quantity} sold is recorded as ${Math.round(sold.quantity)}: sales are counted in whole portions; correct the quantity if the paper means something else`,
            line,
            field: 'quantity',
          })
        if (sold.quantity < 0 || sold.unitPrice < 0 || dishes.find(sold.menuItemName)) return
        issues.push({
          severity: 'warning',
          code: 'DISH_UNMAPPED',
          message: `${sold.menuItemName.trim()} is no dish on this location's menu: the line is not recorded as a sale; map it in Sales Mapping, or correct the name`,
          line,
          field: 'menuItemName',
        })
      })
    }
    if (payload.kind === 'menu') {
      const menuName = payload.name?.trim() || menuNameFrom(doc.fileName)
      const named = await this.prisma.client.menu.findFirst({
        where: { organizationId: doc.organizationId, name: sameName(menuName) },
        select: { locations: { select: { locationId: true } } },
      })
      if (
        named &&
        ((named.locations.length > 0 && !named.locations.some((l) => worksAt(l.locationId))) ||
          (named.locations.length === 0 && !changesHere(null)))
      )
        issues.push({
          severity: 'error',
          code: 'MENU_NAME_TAKEN',
          message: `A menu named ${menuName} already exists where you cannot change it; give this menu another name`,
          field: 'name',
        })
      const onBooks = await this.menuDishes(
        this.prisma.client,
        doc.organizationId,
        payload.items.map((d) => d.name ?? ''),
        doc.locationId,
      )
      const salesNames = await salesNamesBound(
        this.prisma.client,
        doc.organizationId,
        payload.items.map((d) => d.name ?? ''),
        doc.locationId,
      )
      const listed = new Set<string>()
      payload.items.forEach((dish, line) => {
        if (!dish.name?.trim()) {
          issues.push({
            severity: 'error',
            code: 'DISH_NAME_REQUIRED',
            message: 'Give this dish a name, or remove it',
            line,
            field: 'name',
          })
          return
        }
        const named = key(dish.name)
        if (listed.has(named)) {
          issues.push({
            severity: 'warning',
            code: 'DISH_REPEATED',
            message: `${dish.name.trim()} is listed above already: only the first one is put on the menu`,
            line,
            field: 'name',
          })
          return
        }
        listed.add(named)
        const several = onBooks.several.get(named)
        if (several) {
          issues.push({
            severity: 'error',
            code: 'DISH_AT_SEVERAL_LOCATIONS',
            message: severalDishes(dish.name, several),
            line,
            field: 'name',
          })
          return
        }
        const kept = onBooks.found.get(named)
        const boundName = kept ? undefined : salesNames.get(named)
        if (boundName) {
          issues.push({
            severity: 'error',
            code: 'NAME_IS_SALES_NAME',
            message: salesNameTaken(boundName),
            line,
            field: 'name',
          })
          return
        }
        if (kept && money(Number(kept.price)) !== money(dish.price))
          issues.push({
            severity: 'warning',
            code: 'DISH_PRICE_KEPT',
            message: `${dish.name.trim()} is already on the books at ${money(Number(kept.price)).toFixed(2)}: the dish keeps that price; change it under Menu Items if the paper is right`,
            line,
            field: 'price',
          })
        else if (!kept && !(dish.price > 0))
          issues.push({
            severity: 'warning',
            code: 'PRICE_MISSING',
            message:
              'No price: the dish is added at 0, so its margin cannot be read; enter its price',
            line,
            field: 'price',
          })
      })
    }
    return answer()
  }

  private async recipeIssues(
    organizationId: string,
    locationId: string | null,
    payload: RecipePayload,
    options: ConfirmOptions,
  ): Promise<{ issues: ReviewIssue[]; newNames: NewName[] }> {
    let plan: Awaited<ReturnType<DocumentsService['planRecipe']>>
    try {
      plan = await this.planRecipe(organizationId, locationId, payload, options)
    } catch (e) {
      if (!(e instanceof HttpException)) throw e
      return { issues: [{ severity: 'error', ...issueOf(e) }], newNames: [] }
    }
    const issues: ReviewIssue[] = []
    const error = (
      at: { part: number | null; line: number },
      code: string,
      field: string,
      message: string,
      carry?: UnitCarry,
    ) =>
      issues.push({
        severity: 'error',
        code,
        message,
        part: at.part,
        line: at.line,
        field,
        ...(carry && { carry }),
      })

    for (const n of plan.notYetConfirmed)
      error(
        n.at,
        'RECIPE_COMPONENTS_UNCONFIRMED',
        'rawName',
        `${n.rawName} is a recipe of this file still waiting for review; confirm the whole file with Confirm all, or confirm ${n.rawName} first`,
      )
    const warn = (
      at: { part: number | null; line: number },
      code: string,
      field: string,
      message: string,
      carry?: UnitCarry,
    ) =>
      issues.push({
        severity: 'warning',
        code,
        message,
        part: at.part,
        line: at.line,
        field,
        ...(carry && { carry }),
      })
    const keptNote = 'it is kept with no quantity and adds nothing to the cost until it is set'
    const phrased = new Set<string>()
    for (const p of plan.phrases) {
      phrased.add(`${p.at.part}:${p.at.line}`)
      warn(
        p.at,
        'UNIT_NOT_A_UNIT',
        'unit',
        p.own
          ? `"${p.written}" is a unit of this organization, and a new ingredient is counted in a unit of measure; ${keptNote}, or choose a unit for ${p.rawName}`
          : `"${p.written}" is not a unit of measure; ${keptNote}, or choose a unit from the list`,
      )
    }
    const { unconverted, uncarried, uncosted, unmeasured } = plan.unreached(plan.conversions)
    const carried = new Set<string>()
    for (const u of uncarried) {
      carried.add(`${u.at.part}:${u.at.line}`)
      warn(
        u.at,
        'UNIT_NOT_CARRIED',
        'unit',
        `${unitNotCarried(u.carry)}; until then ${keptNote}`,
        u.carry,
      )
    }
    for (const u of uncosted) {
      carried.add(`${u.at.part}:${u.at.line}`)
      warn(
        u.at,
        'UNIT_NOT_CARRIED',
        'unit',
        `"${u.carry.unit}": kept with no quantity, so it adds nothing to the cost; to cost it, add how much one "${u.carry.unit}" is in ${u.carry.base}`,
        u.carry,
      )
    }
    for (const u of plan.leftOut)
      warn(
        u.at,
        'LINE_LEFT_OUT',
        'rawName',
        `${u.rawName} (${u.phrase}) is not in the catalogue and has no quantity, so it is left out of the recipe; map it, or tick it under New ingredients, to keep it`,
      )
    for (const u of plan.nameless)
      warn(
        u.at,
        'LINE_LEFT_OUT',
        'rawName',
        'This line names nothing, so it is left out of the recipe',
      )
    for (const u of unconverted) {
      if (phrased.has(`${u.at.part}:${u.at.line}`)) continue
      carried.add(`${u.at.part}:${u.at.line}`)
      const written = u.line.unit.trim()
      warn(
        u.at,
        'UNIT_NOT_CONVERTIBLE',
        'unit',
        !written
          ? `${u.name} is counted in ${u.unit} and this line has no unit; ${keptNote}`
          : u.isNew
            ? `${u.name} is new and will be counted in ${u.unit}, and ${written} does not convert to it; ${keptNote}, or choose another unit for it`
            : `${u.name} is counted in ${u.unit}, and ${written} does not convert to it; ${keptNote}, or record a conversion`,
      )
    }
    for (const u of unmeasured)
      warn(
        u.at,
        'COMPONENT_UNIT_INVALID',
        'unit',
        `${u.message}; until then it is kept with no amount`,
      )

    for (const draft of plan.drafts) {
      const clash = await this.prisma.client.recipe.findFirst({
        where: { organizationId, name: anyOf(spellings(draft.name)), ...sameKitchen(locationId) },
        orderBy: { name: 'asc' },
        select: { name: true, location: { select: { name: true } } },
      })
      if (clash)
        issues.push({
          severity: 'error',
          code: 'NAME_TAKEN',
          message: `${clash.name} is already a recipe ${clash.location ? `at ${clash.location.name}` : 'of the whole organization'}; rename it, or delete this document`,
          part: draft.part,
          field: 'name',
        })
    }
    for (const draft of plan.drafts) {
      if (draft.renamedFrom)
        issues.push({
          severity: 'warning',
          code: 'SUB_RECIPE_RENAMED',
          message: draft.takenAt
            ? `${draft.renamedFrom} is already a recipe ${draft.takenAt}; this one is filed as ${draft.name}`
            : `${draft.renamedFrom} is listed twice in this recipe; this one is filed as ${draft.name}`,
          part: draft.part,
          field: 'name',
        })
      if (draft.yieldDropped)
        issues.push({
          severity: 'warning',
          code: 'YIELD_INCOMPLETE',
          message: `${draft.yieldDropped}; a yield needs both an amount and a unit`,
          part: draft.part,
          field: 'yield',
        })
    }
    for (const stock of plan.missing.values())
      issues.push({
        severity: 'warning',
        code: 'INGREDIENT_ADDED',
        message: `${stock.name} is not in the catalogue and will be added, counted in ${stock.unit}, without a price yet`,
        part: stock.at.part,
        line: stock.at.line,
        field: 'rawName',
      })
    for (const p of plan.allLines)
      if (carried.has(`${p.at.part}:${p.at.line}`)) continue
      else if (p.unmeasured)
        issues.push({
          severity: 'warning',
          code: 'QUANTITY_UNMEASURED',
          message: `"${p.unmeasured}": kept with no quantity, so it adds nothing to the cost; give it a quantity and a unit to cost it`,
          part: p.at.part,
          line: p.at.line,
          field: 'quantity',
        })
      else if (!(p.line.quantity > 0))
        issues.push({
          severity: 'warning',
          code: 'QUANTITY_MISSING',
          message: 'No quantity; this line adds nothing to the cost',
          part: p.at.part,
          line: p.at.line,
          field: 'quantity',
        })
    for (const draft of plan.drafts)
      draft.items.forEach((written, line) => {
        const text = written.quantityText?.trim()
        const plain = text ? plainAmount(text) : null
        if (
          text &&
          text !== String(written.quantity) &&
          !(plain !== null && Math.abs(plain - written.quantity) < 0.01)
        )
          issues.push({
            severity: 'warning',
            code: 'QUANTITY_AS_WRITTEN',
            message: `The paper writes "${text}"; ${written.quantity} is taken, correct it if another is meant`,
            part: draft.part,
            line,
            field: 'quantity',
          })
      })
    return {
      issues,
      newNames: namesFound(
        plan.unknown.map((u) => ({
          rawName: u.rawName,
          name: u.name,
          unit: u.unit,
          units: u.units,
          part: u.at.part,
          line: u.at.line,
        })),
      ),
    }
  }

  async fileUnits(id: string) {
    const doc = await this.prisma.client.document.findUnique({ where: { id } })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    const waiting = await this.prisma.client.document.findMany({
      where: {
        fileKey: doc.fileKey,
        type: 'recipe',
        OR: [{ id }, { status: 'requires_review' }],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
    })
    waiting.sort((a, b) => partOf(a.fileName) - partOf(b.fileName))
    const recipes = waiting.flatMap((d) => {
      const read = storedPayload(d.extractions[0]?.payload)
      return read?.kind === 'recipe' ? [read] : []
    })
    const inFile = new Set(
      recipes
        .flatMap((r) => [r.name, ...(r.subRecipes ?? []).map((sub) => sub.name)])
        .map(sameWord),
    )
    const lines = recipes.flatMap((r) => [
      ...r.items,
      ...(r.subRecipes ?? []).flatMap((sub) => sub.items ?? []),
    ])
    const { organizationId, locationId } = doc
    const [book, conversions, nestedOf, orgUnits] = await Promise.all([
      IngredientBook.read(this.prisma.client, organizationId, lines),
      conversionRules(this.prisma.client, organizationId),
      this.nestedRecipes(
        organizationId,
        locationId,
        lines.map((l) => l.rawName),
        '',
      ),
      ownUnits(this.prisma.client, organizationId),
    ])
    type Row = {
      key: string
      name: string
      ingredientId: string | null
      unit: string
      written: Map<string, number>
      phrases: Set<string>
    }
    const newUnit = newStockUnits(lines)
    const rows = new Map<string, Row>()
    for (const written of lines) {
      const { line, unmeasured, note } = readMeasure(written, orgUnits)
      if (inFile.has(sameWord(line.rawName))) continue
      const stated = normalizeUnit(line.unit)
      const known = !unmeasured && !!stated && dimensionOf(stated, orgUnits) !== null
      const phrase = known
        ? ''
        : unmeasured
          ? note && isAmountPhrase(note)
            ? normalizeUnit(note)
            : ''
          : stated
      const unit = known ? stated : phrase
      if (!unit || (!known && (!nameableUnit(unit) || isMeasureName(unit)))) continue
      const { ingredient } = book.prepared(line.rawName)
      if (!ingredient && !known) continue
      const nested = nestedOf(line.rawName)
      if (
        nested &&
        !(ingredient && isConvertible(unit, ingredient.unit, conversions(ingredient.id)))
      )
        continue
      const product = splitPrep(line.rawName).name
      const rowKey = ingredient ? ingredient.id : sameWord(product)
      const row = rows.get(rowKey) ?? {
        key: rowKey,
        name: ingredient?.name ?? product,
        ingredientId: ingredient?.id ?? null,
        unit:
          ingredient?.unit ??
          newUnit.get(sameWord(product)) ??
          (orgUnits.has(unit) ? STOCK_UNITS[0] : stockUnitFor(unit)),
        written: new Map<string, number>(),
        phrases: new Set<string>(),
      }
      row.written.set(unit, (row.written.get(unit) ?? 0) + 1)
      if (!known) row.phrases.add(unit)
      rows.set(rowKey, row)
    }
    const ingredients = [...rows.values()].flatMap((row) => {
      const rules = conversions(row.ingredientId ?? undefined)
      const units = [...row.written.entries()].map(([unit, count]) => ({
        unit,
        dimension: dimensionOf(unit, orgUnits),
        lines: count,
        reaches: !row.phrases.has(unit) && isConvertible(unit, row.unit, rules),
        known: !row.phrases.has(unit),
      }))
      if (units.every((u) => u.reaches)) return []
      return [
        {
          key: row.key,
          name: row.name,
          ingredientId: row.ingredientId,
          unit: row.unit,
          unitDimension: dimensionOf(row.unit),
          choices: row.ingredientId ? [] : stockChoices(units, orgUnits),
          units,
        },
      ]
    })
    return { ingredients: ingredients.sort((a, b) => a.name.localeCompare(b.name)) }
  }

  async saveFileUnits(id: string, dto: FileUnitsDto) {
    const doc = await this.prisma.client.document.findUnique({ where: { id } })
    if (!doc)
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Document not found' })
    const { organizationId } = doc
    for (const added of dto.ingredients ?? []) {
      const unit = normalizeUnit(added.unit)
      if (!unit || dimensionOf(unit) === null)
        throw new BadRequestException({
          code: 'UNIT_NOT_A_UNIT',
          message: `${added.unit} is not a unit of measure; choose one from the list for ${added.name}`,
        })
    }
    const measure = (dto.units ?? []).find(isMeasureName)
    if (measure !== undefined)
      throw new BadRequestException({
        code: 'UNIT_NAME_INVALID',
        message: `${measure} names a kind of measure, not a unit; choose a unit for the lines written in it`,
      })
    const named = [
      ...new Map(
        (dto.units ?? []).map((label) => [ownUnitCode(label), ownUnitLabel(label)] as const),
      ).entries(),
    ].filter(([code]) => !isBuiltInUnit(code))
    const rules = dto.conversions ?? []
    const byId = rules.flatMap((rule) => (rule.ingredientId ? [rule.ingredientId] : []))
    for (const ingredientId of new Set(byId))
      await assertReferencesOwned(this.prisma.client, { ingredientId })
    for (const categoryId of new Set(
      (dto.ingredients ?? []).flatMap((added) => (added.categoryId ? [added.categoryId] : [])),
    )) {
      await assertReferencesOwned(this.prisma.client, { categoryId })
      await assertCategoryKind(this.prisma.client, categoryId, 'ingredient')
    }
    const priced = new Map(
      (byId.length
        ? await this.prisma.client.ingredient.findMany({
            where: { id: { in: byId } },
            select: { id: true, unit: true },
          })
        : []
      ).map((i) => [i.id, i.unit]),
    )
    let units = 0
    const made = await serialized(
      this.prisma.client,
      [
        ...named.map(([code]) => ownUnitLock(organizationId, code)),
        ...(dto.ingredients ?? []).flatMap((added) =>
          nameLock('ingredient', organizationId, added.name),
        ),
        ...rules.flatMap((rule) => {
          const unit = rule.ingredientId ? priced.get(rule.ingredientId) : undefined
          return rule.ingredientId && unit
            ? [
                this.units.ruleLock(
                  organizationId,
                  { ingredientId: rule.ingredientId, recipeId: null },
                  rule.fromUnit,
                  unit,
                ),
              ]
            : []
        }),
      ],
      async (tx) => {
        for (const [code, label] of named) {
          const taken = await tx.measurementUnit.findFirst({
            where: { organizationId, code },
            select: { id: true },
          })
          if (taken) continue
          await tx.measurementUnit.create({ data: { organizationId, code, label } })
          units += 1
        }
        const ids = new Map<string, string>()
        for (const added of dto.ingredients ?? []) {
          const name = added.name.trim()
          const taken = await tx.ingredient.findFirst({
            where: { organizationId, name: sameName(name) },
            select: { id: true },
          })
          const ingredient =
            taken ??
            (await tx.ingredient.create({
              data: {
                organizationId,
                name,
                unit: normalizeUnit(added.unit),
                categoryId: added.categoryId || null,
              },
              select: { id: true },
            }))
          if (!taken)
            await tx.ingredientAlias.updateMany({
              where: { organizationId, rawName: sameName(name), ingredientId: null },
              data: { ingredientId: ingredient.id },
            })
          ids.set(key(name), ingredient.id)
        }
        for (const rule of rules) {
          const ingredientId =
            rule.ingredientId ?? (rule.name ? ids.get(key(rule.name)) : undefined)
          if (!ingredientId)
            throw new BadRequestException({
              code: 'INGREDIENT_REQUIRED',
              message: `Say which ingredient the conversion from ${rule.fromUnit} is for`,
            })
          const ingredient = await tx.ingredient.findUnique({
            where: { id: ingredientId },
            select: { unit: true },
          })
          if (!ingredient)
            throw new NotFoundException({
              code: 'INGREDIENT_NOT_FOUND',
              message: 'Ingredient not found',
            })
          await this.units.record(
            tx,
            organizationId,
            { ingredientId, recipeId: null },
            rule.fromUnit,
            ingredient.unit,
            rule.factor,
          )
        }
        return ids
      },
    )
    const recorded = rules.length
    if (recorded > 0) await this.costing.recalcOrganization(organizationId)
    return { added: made.size, recorded, units }
  }

  async confirmMany(
    ids: string[],
    options: ConfirmOptions = {},
    edited?: { id: string; payload: unknown; acceptedMatches?: AcceptedMatch[] },
    accepted: { id: string; acceptedMatches: AcceptedMatch[] }[] = [],
  ) {
    const acceptedOn = new Map(accepted.map((a) => [a.id, a.acceptedMatches]))
    const docs = await this.prisma.client.document.findMany({
      where: { id: { in: ids } },
      include: { extractions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
    })
    const anchor = docs.find((d) => d.id === (edited?.id ?? ids[0]))
    const outside = new Set(docs.filter((d) => d.fileKey !== anchor?.fileKey).map((d) => d.id))
    const recipeOf = new Map<string, RecipePayload>()
    for (const d of docs) {
      if (outside.has(d.id)) continue
      const stated = d.id === edited?.id ? edited.payload : d.extractions[0]?.payload
      const read = storedPayload(stated)
      if (read?.kind === 'recipe') recipeOf.set(d.id, read)
    }
    const nameKey = (text: string | undefined) => sameWord(text ?? '')
    const byName = new Map<string, RecipePayload>()
    for (const r of recipeOf.values()) if (nameKey(r.name)) byName.set(nameKey(r.name), r)
    const depth = new Map<string, number>()
    const depthOf = (name: string, path: Set<string> = new Set()): number => {
      const known = depth.get(name)
      if (known !== undefined) return known
      if (path.has(name)) return 0
      path.add(name)
      const below = (byName.get(name)?.items ?? [])
        .map((line) => nameKey(line.rawName))
        .filter((line) => line !== name && byName.has(line))
        .map((line) => depthOf(line, path) + 1)
      path.delete(name)
      const found = Math.max(0, ...below)
      depth.set(name, found)
      return found
    }
    const levelOf = (id: string) => depthOf(nameKey(recipeOf.get(id)?.name))
    const order = ids
      .map((id, at) => ({ id, at, level: levelOf(id) }))
      .sort((a, b) => a.level - b.level || a.at - b.at)

    const recipesInFile = new Set(byName.keys())
    const unreviewed = anchor
      ? await this.recipesWaitingBeside(anchor.fileKey, ids)
      : new Set<string>()
    const results: { id: string; status?: string; code?: string; error?: string }[] = new Array(
      ids.length,
    )
    for (const { id, at } of order) {
      if (outside.has(id)) {
        results[at] = {
          id,
          code: 'DOCUMENT_NOT_IN_FILE',
          error:
            'This document is not a part of the file being confirmed, so it is not confirmed with it; open it from its own row to confirm it',
        }
        continue
      }
      try {
        const override = id === edited?.id ? (edited.payload as ExtractionPayload) : undefined
        const done = await this.confirm(id, override, {
          ...options,
          recipesInFile,
          unreviewed,
          acceptedMatches:
            (id === edited?.id ? edited.acceptedMatches : undefined) ?? acceptedOn.get(id),
        })
        results[at] = { id, status: done.status }
      } catch (e) {
        results[at] =
          e instanceof HttpException
            ? { id, ...failureOf(e) }
            : { id, code: 'INTERNAL_SERVER_ERROR', error: 'Could not be confirmed' }
        if (!(e instanceof HttpException))
          this.logger.error(`confirm ${id} failed: ${(e as Error).message}`)
      }
    }
    return { results }
  }

  private apply(
    doc: ApplyTarget,
    payload: ExtractionPayload,
    options: ConfirmOptions,
    seal: Seal,
  ): Promise<Record<string, number | string>> {
    switch (payload.kind) {
      case 'invoice':
        return this.applyInvoice(doc, payload, options, seal)
      case 'sales':
        return this.applySales(doc.organizationId, doc.locationId, payload, seal)
      case 'recipe':
        return this.applyRecipe(doc.organizationId, doc.locationId, payload, options, seal)
      case 'menu':
        return this.applyMenu(doc, payload, seal)
    }
  }

  private async applyInvoice(
    doc: ApplyTarget,
    payload: InvoicePayload,
    options: ConfirmOptions,
    seal: Seal,
  ) {
    const { organizationId, fileKey } = doc
    const locationId = doc.locationId
    if (!locationId)
      throw new BadRequestException({
        code: 'LOCATION_REQUIRED',
        message: 'Confirming an invoice needs a location',
      })

    const stated = payload.vendorName?.trim()
    const vendor = stated
      ? await this.prisma.client.vendor.findFirst({
          where: { organizationId, name: sameName(stated) },
          select: { id: true },
        })
      : null

    const paper = {
      number: payload.number,
      vendorId: vendor?.id ?? null,
      vendorName: stated || null,
    }
    await assertPaperNew(this.prisma.client, organizationId, paper)

    const conversions = await conversionRules(this.prisma.client, organizationId)

    const prepared: {
      line: InvoicePayload['items'][number]
      ingredient: { id: string; unit: string; vendorId: string | null } | null
      received: number | null
      credit: boolean
      charge?: boolean
      adds?: string
    }[] = []
    const listed = invoiceWanted(options.createNames)
    const adding = new Map<string, Wanted>()

    const book = await IngredientBook.read(
      this.prisma.client,
      organizationId,
      payload.items,
      vendor?.id ?? null,
    )
    const unknown: InvoicePayload['items'] = []
    const picks = picksOf(options.acceptedMatches)
    for (const [index, line] of payload.items.entries()) {
      const refused = priceRefusal(line, index)
      if (refused) throw new BadRequestException(refused)
      if (isCharge(line)) {
        prepared.push({ line, ingredient: null, received: null, credit: false, charge: true })
        continue
      }
      const credit = isCredit(line)
      const ingredient = chosen(book.find(line.rawName, line.sku), picks.get(index))
      if (!ingredient) {
        const adds = sameWord(line.rawName)
        const wanted = credit || !addable(line) ? undefined : listed.get(adds)
        if (wanted) {
          if (!wanted.unit)
            throw new BadRequestException(unitNotChosen(line.rawName, wanted.name, index))
          if (!line.unit && weighed(wanted.unit))
            throw new BadRequestException(unitRequired(line, index, wanted))
          if (!adding.has(adds)) adding.set(adds, wanted)
          prepared.push({ line, ingredient: null, received: null, credit, adds })
          continue
        }
        if (!credit) unknown.push(line)
        prepared.push({ line, ingredient: null, received: null, credit })
        continue
      }
      if (credit) {
        prepared.push({ line, ingredient, received: null, credit })
        continue
      }
      if (!line.unit && weighed(ingredient.unit))
        throw new BadRequestException(unitRequired(line, index, ingredient))
      const received = line.unit
        ? bridgedConversion(line.quantity, line.unit, ingredient.unit, conversions(ingredient.id))
        : line.quantity
      prepared.push({ line, ingredient, received, credit })
    }
    await new Parking(this.prisma.client, organizationId).ingredients(unknown, vendor?.id ?? null)

    const alone = (await soleLocation(this.prisma.client, organizationId)) !== null
    const zone = await zoneOf(this.prisma, organizationId)

    const moved = await serialized(
      this.prisma.client,
      [
        ...(paper.number ? [invoiceNumberLock(organizationId, paper.number)] : []),
        ...[...adding.values()].flatMap((stock) =>
          nameLock('ingredient', organizationId, stock.name),
        ),
        unitRulesLock(organizationId),
      ],
      async (tx) => {
        if (paper.number) await assertPaperNew(tx, organizationId, paper)
        const known = prepared.filter((p) => p.ingredient && !p.credit && p.line.unit)
        if (known.length > 0) {
          const [now, rules] = await Promise.all([
            tx.ingredient.findMany({
              where: { id: { in: [...new Set(known.map((p) => p.ingredient!.id))] } },
              select: { id: true, unit: true },
            }),
            conversionRules(tx, organizationId),
          ])
          const unitOf = new Map(now.map((i) => [i.id, i.unit]))
          for (const p of known) {
            const ingredient = {
              ...p.ingredient!,
              unit: unitOf.get(p.ingredient!.id) ?? p.ingredient!.unit,
            }
            p.ingredient = ingredient
            p.received = bridgedConversion(
              p.line.quantity,
              p.line.unit,
              ingredient.unit,
              rules(ingredient.id),
            )
          }
        }
        for (const [adds, stock] of adding) {
          const taken = await tx.ingredient.findFirst({
            where: { organizationId, name: sameName(stock.name) },
            select: { name: true },
          })
          if (taken) {
            throw new ConflictException({
              code: 'INGREDIENT_JUST_ADDED',
              message: `${taken.name} was just added to the ingredients; confirm the invoice again to receive it`,
            })
          }
          const ingredient = await tx.ingredient.create({
            data: {
              organizationId,
              name: stock.name,
              unit: stock.unit,
              categoryId: stock.categoryId,
            },
            select: { id: true, unit: true, vendorId: true },
          })
          await tx.ingredientAlias.updateMany({
            where: { organizationId, rawName: sameName(stock.name), ingredientId: null },
            data: { ingredientId: ingredient.id },
          })
          for (const p of prepared)
            if (p.adds === adds) {
              p.ingredient = ingredient
              p.received = p.line.unit
                ? bridgedConversion(p.line.quantity, p.line.unit, ingredient.unit, [])
                : p.line.quantity
            }
        }
        await tx.invoice.create({
          data: {
            organizationId,
            locationId,
            vendorId: vendor?.id ?? null,
            vendorName: paper.vendorName,
            number: payload.number,
            invoiceDate: recordedAt(payload.invoiceDate, zone),
            status: 'confirmed',
            subtotal: invoiceTotal(payload.items),
            total: invoiceTotal(payload.items),
            printedSubtotal: payload.subtotal ?? null,
            printedTotal: payload.total ?? null,
            documentKey: fileKey,
            items: {
              createMany: {
                data: prepared.map(({ line, ingredient }) => ({
                  ingredientId: ingredient?.id ?? null,
                  description: line.rawName,
                  quantity: line.quantity,
                  unit: line.unit,
                  unitPrice: unitPriceOf(line),
                  lineTotal: lineMoney(line),
                })),
              },
            },
          },
        })

        const delivery = new Delivery(
          organizationId,
          locationId,
          `Invoice ${payload.number ?? ''}`.trim(),
          vendor?.id ?? null,
          alone,
        )
        let unmapped = 0
        let unconverted = 0
        let credits = 0
        let charges = 0
        for (const { line, ingredient, received, credit, charge } of prepared) {
          if (credit) credits += 1
          else if (charge) charges += 1
          else if (!ingredient) unmapped += 1
          else if (received === null) unconverted += 1
          else {
            const cost = lineMoney(line)
            delivery.receive(
              ingredient,
              received,
              cost,
              deliveryPrice(cost, received, line.unitPrice),
            )
          }
        }
        await delivery.write(tx)
        await receiveAgainstOrders(
          tx,
          { organizationId, locationId, vendorId: vendor?.id ?? null },
          delivery.arrivals,
          conversions,
        )
        await seal(tx, { unmapped, unconverted, credits, charges })

        return {
          applied: delivery.count,
          unmapped,
          unconverted,
          credits,
          charges,
          baseMoved: delivery.baseMoved,
          added: adding.size,
        }
      },
      { timeout: APPLY_TIMEOUT_MS },
    )

    if (moved.baseMoved) await this.costing.recalcOrganization(organizationId)

    return {
      applied: moved.applied,
      unmapped: moved.unmapped,
      unconverted: moved.unconverted,
      credits: moved.credits,
      charges: moved.charges,
      added: moved.added,
      vendorUnmatched: stated && !vendor ? 1 : 0,
    }
  }

  private async applySales(
    organizationId: string,
    locationId: string | null,
    payload: SalesPayload,
    seal: Seal,
  ) {
    const zone = await zoneOf(this.prisma, organizationId)
    const date = recordedAt(payload.date, zone)
    const items: { menuItemId: string; quantity: number; unitPrice: number; unitCost: number }[] =
      []
    let unmapped = 0
    let credits = 0

    const dishes = await DishBook.read(
      this.prisma.client,
      organizationId,
      payload.items.map((line) => line.menuItemName),
      locationId,
    )
    const unparked: string[] = []
    for (const line of payload.items) {
      if (line.quantity < 0 || line.unitPrice < 0) {
        credits += 1
        continue
      }
      const menuItem = dishes.find(line.menuItemName)
      if (!menuItem) {
        unparked.push(line.menuItemName)
        unmapped += 1
        continue
      }
      items.push({
        menuItemId: menuItem.id,
        quantity: Math.round(line.quantity),
        unitPrice: money(line.unitPrice),
        unitCost: 0,
      })
    }
    await new Parking(this.prisma.client, organizationId).dishes(unparked, locationId)
    if (items.length === 0) {
      await this.prisma.client.$transaction((tx) => seal(tx, { unmapped, credits }))
      return { applied: 0, unmapped, credits }
    }

    const links = await this.prisma.client.menuItemRecipe.findMany({
      where: {
        menuItemId: { in: [...new Set(items.map((i) => i.menuItemId))] },
        menuItem: { organizationId },
      },
      select: {
        menuItemId: true,
        portions: true,
        recipeId: true,
        recipe: { select: { totalCost: true, portions: true } },
      },
    })
    const costHere = await recipeCostsAt(this.prisma.client, organizationId, locationId ?? null)
    for (const item of items) {
      item.unitCost = dishCost(
        links
          .filter((l) => l.menuItemId === item.menuItemId)
          .map((l) => ({
            portions: l.portions,
            recipe: {
              totalCost: costHere(l.recipeId, l.recipe.totalCost),
              portions: l.recipe.portions,
            },
          })),
      )
    }

    await serialized(
      this.prisma.client,
      lockKey('sales-report', organizationId, locationId ?? '', dayKey(date, zone)),
      async (tx) => {
        await this.assertNotRecorded(tx, organizationId, locationId, date, zone, items)
        await tx.sale.create({
          data: {
            organizationId,
            locationId,
            date,
            items: { create: items },
          },
        })
        await seal(tx, { unmapped, credits })
      },
    )
    return { applied: items.length, unmapped, credits }
  }

  private async assertNotRecorded(
    db: Serial,
    organizationId: string,
    locationId: string | null,
    date: Date,
    zone: string,
    items: { menuItemId: string; quantity: number; unitPrice: number }[],
  ) {
    const day = dayKey(date, zone)
    const fingerprint = (lines: { menuItemId: string; quantity: number; unitPrice: number }[]) =>
      lines
        .map((l) => `${l.menuItemId}|${l.quantity}|${money(l.unitPrice)}`)
        .sort()
        .join(';')
    const recorded = await db.sale.findMany({
      where: {
        organizationId,
        locationId,
        date: { gte: startOfDay(day, zone), lte: endOfDay(day, zone) },
      },
      select: { items: { select: { menuItemId: true, quantity: true, unitPrice: true } } },
    })
    const wanted = fingerprint(items)
    const twin = recorded.some(
      (sale) =>
        fingerprint(sale.items.map((l) => ({ ...l, unitPrice: num(l.unitPrice) }))) === wanted,
    )
    if (twin) {
      throw new ConflictException({
        code: 'SALES_ALREADY_RECORDED',
        message: `These sales are already recorded for ${day} at this location; a sales report is confirmed once`,
      })
    }
  }

  private recipeDrafts(payload: RecipePayload) {
    const read = (recipe: SubRecipe, part: number | null) => {
      const sub = part !== null
      const name = recipe.name?.trim()
      const whose = (sentence: string) => (sub ? `${name}: ${sentence}` : sentence)
      if (!name)
        throw new BadRequestException({
          code: 'RECIPE_NAME_REQUIRED',
          message: sub
            ? 'Give every sub-recipe a name before confirming the recipe'
            : 'Give the recipe a name before confirming it',
          part,
          field: 'name',
        })
      if ((recipe.items ?? []).length === 0) {
        throw new BadRequestException({
          code: 'RECIPE_INGREDIENTS_REQUIRED',
          message: sub
            ? `${name} lists no ingredients; add at least one, or remove the sub-recipe`
            : 'The recipe lists no ingredients; add at least one before confirming it',
          part,
          field: 'items',
        })
      }
      const stated = recipe.yieldQty && recipe.yieldQty > 0 ? recipe.yieldQty : null
      const statedUnit = stated === null ? null : recipe.yieldUnit?.trim() || null
      const yieldDropped = stated !== null && !statedUnit
      return {
        name,
        key: sameWord(name),
        sub,
        part,
        portions: Math.max(1, Math.round(recipe.portions ?? 1)),
        yieldAmount: yieldDropped ? null : stated,
        yieldUnit: statedUnit,
        yieldDropped: yieldDropped ? whose(`a yield of ${stated} with no unit is left out`) : null,
        renamedFrom: null as string | null,
        takenAt: undefined as string | undefined,
        items: (recipe.items ?? []).map((line) =>
          line.amountMissing ? { ...line, quantity: 0 } : line,
        ),
      }
    }
    const drafts = [read(payload, null), ...(payload.subRecipes ?? []).map((s, i) => read(s, i))]
    const seen = new Set<string>()
    for (const draft of drafts) {
      if (seen.has(draft.key)) {
        const was = draft.name
        draft.name = ownedName(was, drafts[0].name, (name) => seen.has(sameWord(name)))
        draft.key = sameWord(draft.name)
        draft.renamedFrom = was
        if (sameWord(was) === drafts[0].key)
          drafts[0].items = drafts[0].items.map((line) =>
            sameWord(line.rawName) === sameWord(was) ? { ...line, rawName: draft.name } : line,
          )
      }
      seen.add(draft.key)
    }

    const uses = (draft: (typeof drafts)[number]) =>
      draft.items
        .map((line) => sameWord(line.rawName))
        .filter((k) => k !== draft.key && seen.has(k))
    const byKey = new Map(drafts.map((d) => [d.key, d]))
    const ordered: typeof drafts = []
    const state = new Map<string, 'open' | 'done'>()
    const visit = (draft: (typeof drafts)[number], path: string[]) => {
      if (state.get(draft.key) === 'done') return
      if (state.get(draft.key) === 'open') {
        const loop = path.slice(path.indexOf(draft.key)).map((k) => byKey.get(k)!.name)
        throw new BadRequestException({
          code: 'RECIPE_CYCLE',
          message: `${loop.join(', ')} use one another; a recipe cannot contain itself`,
        })
      }
      state.set(draft.key, 'open')
      for (const k of uses(draft)) visit(byKey.get(k)!, [...path, draft.key])
      state.set(draft.key, 'done')
      ordered.push(draft)
    }
    for (const draft of [...drafts.slice(1), drafts[0]]) visit(draft, [])
    return ordered
  }

  private async planRecipe(
    organizationId: string,
    locationId: string | null,
    payload: RecipePayload,
    { createNames, recipesInFile, unreviewed }: ConfirmOptions,
  ) {
    const drafts = this.recipeDrafts(payload)
    const own = drafts[drafts.length - 1]
    const recipeTaken = (name: string) =>
      this.prisma.client.recipe.findFirst({
        where: { organizationId, name: anyOf(spellings(name)), ...sameKitchen(locationId) },
        select: { location: { select: { name: true } } },
      })
    for (const draft of drafts) {
      if (!draft.sub) continue
      const clash = await recipeTaken(draft.name)
      if (!clash) continue
      const was = draft.name
      const taken = new Set<string>()
      for (const d of drafts) if (d !== draft) taken.add(d.key)
      let name = was
      for (;;) {
        name = ownedName(was, own.name, (n) => taken.has(sameWord(n)))
        if (!(await recipeTaken(name))) break
        taken.add(sameWord(name))
      }
      draft.name = name
      draft.key = sameWord(name)
      draft.renamedFrom = was
      draft.takenAt = clash.location ? `at ${clash.location.name}` : 'of the whole organization'
      for (const d of drafts)
        d.items = d.items.map((line) =>
          sameWord(line.rawName) === sameWord(was) ? { ...line, rawName: name } : line,
        )
    }
    const siblings = new Map(drafts.map((d) => [d.key, d]))

    type Stock = { id: string; name: string; unit: string }
    type Measured = { name: string; yieldAmount: number | null; yieldUnit: string | null }
    type At = { part: number | null; line: number }
    type Line = { at: At; unmeasured: string | null } & (
      | { kind: 'ingredient'; line: RecipeLine; ingredient: Stock; prep: string | null }
      | { kind: 'recipe'; line: RecipeLine; recipeId: string; recipe: Measured }
      | { kind: 'sibling'; line: RecipeLine; key: string; recipe: Measured }
      | { kind: 'new'; line: RecipeLine; key: string; prep: string | null }
    )
    const leftOut: { at: At; rawName: string; phrase: string }[] = []
    const nameless: { at: At }[] = []
    const notYetConfirmed: { at: At; rawName: string }[] = []
    const unopened: { at: At; rawName: string }[] = []
    const listed = recipeWanted(createNames)
    const missing = new Map<string, Wanted & { at: At }>()
    const unknown: { at: At; rawName: string; name: string; unit: null; units: string[] }[] = []

    const conversions = await conversionRules(this.prisma.client, organizationId)
    const orgUnits = await ownUnits(this.prisma.client, organizationId)
    const everyLine = drafts.flatMap((d) => d.items)
    const stockUnits = newStockUnits(everyLine, orgUnits)
    const noted = (prep: string | null, note: string | null) =>
      [prep, note].filter(Boolean).join(', ') || null
    const book = await IngredientBook.read(this.prisma.client, organizationId, [
      ...everyLine,
      ...everyLine.map((line) => ({ ...line, rawName: withoutAmount(line.rawName) })),
    ])
    const nestedOf = await this.nestedRecipes(
      organizationId,
      locationId,
      everyLine.map((line) => line.rawName),
      own.name,
    )
    const plans = drafts.map((draft) => {
      const lines: Line[] = []
      draft.items.forEach((written, index) => {
        const at = { part: draft.part, line: index }
        const named = readMeasure(written, orgUnits)
        const whole = book.prepared(named.line.rawName)
        const found = whole.ingredient ? whole : book.prepared(withoutAmount(named.line.rawName))
        const ingredient = found.ingredient
        const measured =
          ingredient &&
          orgUnits.has(named.line.unit) &&
          isConvertible(named.line.unit, ingredient.unit, conversions(ingredient.id))
            ? named
            : readMeasure(written)
        const line = measured.line
        const unmeasured = measured.unmeasured ? measured.note : null
        const spelled = sameWord(line.rawName)
        const sibling = spelled !== draft.key ? siblings.get(spelled) : undefined
        if (sibling) {
          lines.push({ at, unmeasured, kind: 'sibling', line, key: sibling.key, recipe: sibling })
          return
        }
        const prep = noted(found.prep, measured.note)
        const nested = spelled !== draft.key ? nestedOf(line.rawName) : null
        if (ingredient) {
          const counted =
            !line.unit.trim() &&
            (unmeasured || !(line.quantity > 0) || dimensionOf(ingredient.unit) === 'count')
          const stated = counted ? { ...line, unit: ingredient.unit } : line
          if (!nested || isConvertible(stated.unit, ingredient.unit, conversions(ingredient.id))) {
            lines.push({ at, unmeasured, kind: 'ingredient', line: stated, ingredient, prep })
            return
          }
        }
        if (nested) {
          lines.push({
            at,
            unmeasured,
            kind: 'recipe',
            line,
            recipeId: nested.id,
            recipe: {
              name: nested.name,
              yieldAmount: numOrNull(nested.yieldAmount),
              yieldUnit: nested.yieldUnit,
            },
          })
          return
        }
        if (spelled !== draft.key && spelled !== own.key && unreviewed?.has(spelled)) {
          unopened.push({ at, rawName: line.rawName.trim() })
          return
        }
        if (spelled !== draft.key && spelled !== own.key && recipesInFile?.has(spelled)) {
          notYetConfirmed.push({ at, rawName: line.rawName.trim() })
          return
        }
        const product = productOf(line.rawName)
        const stockKey = sameWord(product)
        if (line.rawName.trim()) {
          const written = normalizeUnit(
            measured.unmeasured && measured.note && isAmountPhrase(measured.note)
              ? measured.note
              : line.unit,
          )
          unknown.push({
            at,
            rawName: line.rawName.trim(),
            name: product,
            unit: null,
            units: written ? [written] : [],
          })
        }
        const ticked = listed.get(stockKey)
        if (!ticked && measured.unmeasured && measured.note && mayBeLeftOut(measured.note)) {
          leftOut.push({ at, rawName: line.rawName.trim(), phrase: measured.note })
          return
        }
        if (!stockKey) {
          nameless.push({ at })
          return
        }
        const wanted = {
          name: ticked?.name || product.trim(),
          categoryId: ticked?.categoryId ?? null,
          unit: ticked?.unit || stockUnits.get(stockKey) || 'ea',
        }
        if (!missing.has(stockKey)) missing.set(stockKey, { ...wanted, at })
        lines.push({
          at,
          unmeasured,
          kind: 'new',
          line,
          key: stockKey,
          prep: noted(splitPrep(line.rawName).prep, measured.note),
        })
      })
      return { draft, lines }
    })
    const allLines = plans.flatMap((p) => p.lines)

    const phrases = allLines.flatMap(
      (p): { at: At; written: string; rawName: string; own: boolean }[] => {
        if (p.kind === 'recipe' || p.kind === 'sibling') return []
        const written = p.line.unit.trim()
        const unit = normalizeUnit(written)
        const own = p.kind === 'new' && orgUnits.has(unit)
        if (own) return [{ at: p.at, written, rawName: p.line.rawName.trim(), own }]
        if (!written || dimensionOf(written, orgUnits) !== null) return []
        const rules = conversions(p.kind === 'ingredient' ? p.ingredient.id : undefined)
        const named = rules.some(
          (r) => normalizeUnit(r.fromUnit) === unit || normalizeUnit(r.toUnit) === unit,
        )
        return named ? [] : [{ at: p.at, written, rawName: p.line.rawName.trim(), own }]
      },
    )

    const phrased = new Set(phrases.map((p) => `${p.at.part}:${p.at.line}`))
    const carryOf = (
      ingredientId: string | null,
      name: string,
      written: string,
      base: string,
    ): UnitCarry => {
      const unit = normalizeUnit(written)
      return { ingredientId, name, unit, base, known: dimensionOf(unit, orgUnits) !== null }
    }

    const unreached = (rules: RulesFor) => {
      type Unconverted = { at: At; line: RecipeLine; name: string; unit: string; isNew: boolean }
      const unconverted: Unconverted[] = []
      const uncarried: { at: At; carry: UnitCarry }[] = []
      const uncosted: { at: At; carry: UnitCarry }[] = []
      for (const p of allLines) {
        if (p.kind === 'ingredient') {
          const { id, name, unit: base } = p.ingredient
          const written = p.line.unit.trim()
          if (p.unmeasured && isAmountPhrase(p.unmeasured))
            uncosted.push({ at: p.at, carry: carryOf(id, name, p.unmeasured, base) })
          else if (isConvertible(p.line.unit, base, rules(id))) continue
          else if (written && !phrased.has(`${p.at.part}:${p.at.line}`))
            uncarried.push({ at: p.at, carry: carryOf(id, name, written, base) })
          else unconverted.push({ at: p.at, line: p.line, name, unit: base, isNew: false })
        } else if (p.kind === 'new') {
          const stock = missing.get(p.key)!
          const unit = p.line.unit.trim() || stock.unit
          if (p.unmeasured && isAmountPhrase(p.unmeasured))
            uncosted.push({ at: p.at, carry: carryOf(null, stock.name, p.unmeasured, stock.unit) })
          else if (!isConvertible(unit, stock.unit, rules()))
            unconverted.push({
              at: p.at,
              line: p.line,
              name: stock.name,
              unit: stock.unit,
              isNew: true,
            })
        }
      }
      const unmeasured = allLines.flatMap((p) => {
        if (p.kind !== 'recipe' && p.kind !== 'sibling') return []
        const problem = componentMeasure(p.recipe, p.line.unit.trim() || 'portion', rules())
        return problem ? [{ at: p.at, message: problem }] : []
      })
      const held = new Set(
        [...unconverted, ...uncarried, ...unmeasured, ...phrases].map(
          (u) => `${u.at.part}:${u.at.line}`,
        ),
      )
      return { unconverted, uncarried, uncosted, unmeasured, held }
    }

    return {
      drafts,
      plans,
      allLines,
      missing,
      conversions,
      notYetConfirmed,
      unopened,
      leftOut,
      nameless,
      phrases,
      unknown,
      unreached,
    }
  }

  private async applyRecipe(
    organizationId: string,
    locationId: string | null,
    payload: RecipePayload,
    options: ConfirmOptions,
    seal: Seal,
  ) {
    const plan = await this.planRecipe(organizationId, locationId, payload, options)
    const { drafts, plans, allLines, missing, notYetConfirmed } = plan
    type Stock = { id: string; name: string; unit: string }

    if (notYetConfirmed.length > 0) {
      const names = notYetConfirmed.map((n) => n.rawName)
      const one = names.length === 1
      throw new BadRequestException({
        code: 'RECIPE_COMPONENTS_UNCONFIRMED',
        message: `${names.join(', ')} ${one ? 'is a recipe' : 'are recipes'} of this file that ${one ? 'was' : 'were'} not confirmed; confirm ${one ? 'it' : 'them'} first`,
      })
    }
    if (plan.unopened.length > 0) {
      const names = [...new Set(plan.unopened.map((u) => u.rawName))]
      const one = names.length === 1
      throw new BadRequestException({
        code: 'INGREDIENT_NOT_CREATED_UNREVIEWED',
        message: `${names.join(', ')} ${one ? 'is a recipe' : 'are recipes'} of this file that nobody opened in this review, so ${one ? 'it is' : 'they are'} not added to the ingredients; open ${one ? 'it' : 'them'} and confirm ${one ? 'it' : 'them'} with this one, or confirm ${one ? 'it' : 'them'} first`,
      })
    }

    const locks = [
      ...drafts.flatMap((d) => nameLock('recipe', organizationId, d.name)),
      ...[...missing.values()].flatMap((stock) =>
        nameLock('ingredient', organizationId, stock.name),
      ),
      ...(allLines.some((p) => p.kind === 'recipe' || p.kind === 'sibling')
        ? [recipeGraphLock(organizationId)]
        : []),
      unitRulesLock(organizationId),
    ]
    const recipe = await serialized(
      this.prisma.client,
      locks,
      async (tx) => {
        const counted = allLines.flatMap((p) => (p.kind === 'ingredient' ? [p.ingredient] : []))
        if (counted.length > 0) {
          const now = await tx.ingredient.findMany({
            where: { id: { in: [...new Set(counted.map((i) => i.id))] } },
            select: { id: true, name: true, unit: true },
          })
          const moved = now.find((i) => counted.some((c) => c.id === i.id && c.unit !== i.unit))
          if (moved)
            throw new ConflictException({
              code: 'INGREDIENT_UNIT_CHANGED',
              message: `${moved.name} is now counted in ${moved.unit}, changed while this recipe was being confirmed; confirm it again`,
            })
        }
        const { held } = plan.unreached(await conversionRules(tx, organizationId))
        const keptAs = (p: { at: { part: number | null; line: number } }) =>
          held.has(`${p.at.part}:${p.at.line}`)
        const asWritten = (line: RecipeLine) =>
          [line.quantity > 0 ? String(line.quantity) : '', line.unit.trim()]
            .filter(Boolean)
            .join(' ')
        for (const { name } of drafts) {
          const clash = await tx.recipe.findFirst({
            where: { organizationId, name: anyOf(spellings(name)), ...sameKitchen(locationId) },
            orderBy: { name: 'asc' },
            select: { name: true, location: { select: { name: true } } },
          })
          if (clash) refuseTakenInKitchen('a recipe', clash.name, clash.location)
        }

        const added = new Map<string, Stock>()
        for (const [key, stock] of missing) {
          const taken = await tx.ingredient.findFirst({
            where: { organizationId, name: sameName(stock.name) },
            select: { name: true },
          })
          if (taken) {
            throw new ConflictException({
              code: 'INGREDIENT_JUST_ADDED',
              message: `${taken.name} was just added to the ingredients; confirm the recipe again to use it`,
            })
          }
          const ingredient = await tx.ingredient.create({
            data: {
              organizationId,
              name: stock.name,
              unit: stock.unit,
              categoryId: stock.categoryId,
            },
            select: { id: true, name: true, unit: true },
          })
          await tx.ingredientAlias.updateMany({
            where: { organizationId, rawName: sameName(stock.name), ingredientId: null },
            data: { ingredientId: ingredient.id },
          })
          added.set(key, ingredient)
        }
        await seal(tx, {})

        const made = new Map<string, string>()
        let last: { id: string } | null = null
        for (const { draft, lines } of plans) {
          const components = lines.flatMap((p) =>
            p.kind === 'recipe'
              ? [{ componentId: p.recipeId, line: p.line, at: p.at }]
              : p.kind === 'sibling'
                ? [{ componentId: made.get(p.key)!, line: p.line, at: p.at }]
                : [],
          )
          for (const { componentId } of components)
            await this.costing.assertEdgeAllowed(organizationId, NEW_RECIPE, componentId, tx)
          const stocked = lines.flatMap((p) => {
            if (p.kind !== 'ingredient' && p.kind !== 'new') return []
            const stock = p.kind === 'ingredient' ? p.ingredient : added.get(p.key)!
            if (keptAs(p)) {
              const written = asWritten(p.line)
              return [
                {
                  ingredientId: stock.id,
                  line: { ...p.line, quantity: 0 },
                  unit: stock.unit,
                  prep:
                    [p.prep, written && `as written: ${written}`].filter(Boolean).join(', ') ||
                    null,
                },
              ]
            }
            return [
              {
                ingredientId: stock.id,
                line: p.line,
                unit: p.line.unit.trim() || stock.unit,
                prep: p.prep,
              },
            ]
          })
          last = await tx.recipe.create({
            data: {
              organizationId,
              locationId,
              name: draft.name,
              status: 'published',
              portions: draft.portions,
              yieldAmount: draft.yieldAmount,
              yieldUnit: draft.yieldUnit,
              ingredients: {
                create: stocked.map(({ ingredientId, line, unit, prep }, order) => ({
                  ingredientId,
                  quantity: Math.abs(line.quantity),
                  unit,
                  prepNote: prep,
                  order,
                })),
              },
              components: {
                create: components.map(({ componentId, line, at }, order) => ({
                  componentId,
                  quantity: keptAs({ at }) ? 0 : Math.abs(line.quantity),
                  unit: keptAs({ at }) ? 'portion' : line.unit.trim() || 'portion',
                  ...(keptAs({ at }) &&
                    asWritten(line) && { prepNote: `as written: ${asWritten(line)}` }),
                  order,
                })),
              },
            },
            select: { id: true },
          })
          made.set(draft.key, last.id)
        }
        return last!
      },
      { timeout: APPLY_TIMEOUT_MS },
    )
    await this.costing.recalcOrganization(organizationId)
    const applied = plans[plans.length - 1].lines.length
    return { created: recipe.id, applied, added: missing.size, subRecipes: drafts.length - 1 }
  }

  private async menuDishes(
    db: Pick<Serial, 'menuItem'>,
    organizationId: string,
    names: string[],
    locationId: string | null,
  ) {
    const stated = names.filter((n) => n.trim())
    const rows = stated.length
      ? await db.menuItem.findMany({
          where: { organizationId, name: anyOf(stated), ...sameKitchen(locationId) },
          select: {
            id: true,
            name: true,
            price: true,
            locationId: true,
            location: { select: { name: true } },
          },
          orderBy: { id: 'asc' },
        })
      : []
    const found = new Map<string, (typeof rows)[number]>()
    const several = new Map<string, string[]>()
    for (const named of new Set(rows.map((m) => key(m.name)))) {
      const same = rows.filter((m) => key(m.name) === named)
      const chosen =
        same.find((m) => m.locationId === locationId) ??
        same.find((m) => m.locationId === null) ??
        (same.length === 1 ? same[0] : undefined)
      if (chosen) found.set(named, chosen)
      else several.set(named, same.map((m) => m.location?.name ?? '').sort())
    }
    return { found, several }
  }

  private async applyMenu(doc: ApplyTarget, payload: MenuPayload, seal: Seal) {
    const { organizationId, locationId } = doc
    if (payload.items.length === 0) {
      throw new BadRequestException({
        code: 'MENU_DISHES_REQUIRED',
        message: 'The menu lists no dishes; add at least one before confirming it',
      })
    }
    const blank = payload.items.findIndex((item) => !item.name?.trim())
    if (blank !== -1) {
      throw new BadRequestException({
        code: 'DISH_NAME_REQUIRED',
        message: `Give every dish a name before confirming the menu: dish ${blank + 1} has none`,
      })
    }
    const menuName = payload.name?.trim() || menuNameFrom(doc.fileName)
    const seen = new Set<string>()
    const dishes = payload.items.filter((item) => {
      if (seen.has(key(item.name))) return false
      seen.add(key(item.name))
      return true
    })
    const sectionNames = dishes.flatMap((d) => (d.section?.trim() ? [d.section] : []))
    const locks = [
      menuShapeLock(organizationId),
      ...nameLock('menu', organizationId, menuName),
      ...dishes.flatMap((d) => nameLock('menu-item', organizationId, d.name)),
      ...sectionNames.flatMap((section) => nameLock('category:menu', organizationId, section)),
    ]

    return serialized(
      this.prisma.client,
      locks,
      async (tx) => {
        const named = await tx.menu.findFirst({
          where: { organizationId, name: sameName(menuName) },
          select: {
            id: true,
            items: { select: { menuItemId: true, sortOrder: true } },
            locations: { select: { locationId: true } },
          },
        })
        if (
          named &&
          named.locations.length > 0 &&
          !named.locations.some((l) => worksAt(l.locationId))
        ) {
          throw new ConflictException({
            code: 'MENU_NAME_TAKEN',
            message: `A menu named ${menuName} is served only at locations you do not work at; give this menu another name before confirming it`,
          })
        }
        if (named && named.locations.length === 0 && !changesHere(null)) {
          throw new ConflictException({
            code: 'MENU_NAME_TAKEN',
            message: `A menu named ${menuName} is assigned to no location and is changed only by someone who works at every location; give this menu another name before confirming it`,
          })
        }
        const menu =
          named ??
          (await tx.menu.create({
            data: { organizationId, name: menuName },
            select: { id: true, items: { select: { menuItemId: true, sortOrder: true } } },
          }))
        const onMenu = new Set(menu.items.map((i) => i.menuItemId))
        let order = menu.items.reduce((max, i) => Math.max(max, i.sortOrder + 1), 0)

        const onBooks = await this.menuDishes(
          tx,
          organizationId,
          dishes.map((d) => d.name),
          locationId,
        )
        for (const [named, places] of onBooks.several) {
          const dish = dishes.find((d) => key(d.name) === named)!
          throw new ConflictException({
            code: 'DISH_AT_SEVERAL_LOCATIONS',
            message: severalDishes(dish.name, places),
          })
        }
        const dishIds = new Map([...onBooks.found].map(([named, m]) => [named, m.id]))
        const fresh = dishes.filter((d) => !dishIds.has(key(d.name)))
        const salesNames = await salesNamesBound(
          tx,
          organizationId,
          fresh.map((d) => d.name),
          locationId,
        )
        for (const d of fresh) {
          const bound = salesNames.get(key(d.name))
          if (bound) refuseSalesNameTaken(bound)
        }
        const stated = [
          ...new Map(
            fresh.flatMap((d) => (d.section?.trim() ? [[key(d.section), d.section.trim()]] : [])),
          ).values(),
        ]
        const sections = new Map(
          (stated.length
            ? await tx.category.findMany({
                where: { organizationId, kind: 'menu', name: anyOf(stated) },
                select: { id: true, name: true },
              })
            : []
          ).map((c) => [key(c.name), c.id]),
        )
        const unfiled = stated.filter((name) => !sections.has(key(name)))
        if (unfiled.length > 0) {
          const filed = await tx.category.createManyAndReturn({
            data: unfiled.map((name) => ({ organizationId, kind: 'menu' as const, name })),
            select: { id: true, name: true },
          })
          for (const c of filed) sections.set(key(c.name), c.id)
        }

        if (fresh.length > 0) {
          const made = await tx.menuItem.createManyAndReturn({
            data: fresh.map((d) => ({
              organizationId,
              locationId,
              name: d.name.trim(),
              price: money(d.price),
              categoryId: d.section?.trim() ? (sections.get(key(d.section)) ?? null) : null,
            })),
            select: { id: true, name: true },
          })
          for (const m of made) dishIds.set(key(m.name), m.id)
        }

        const added: { menuItemId: string; sortOrder: number }[] = []
        for (const dish of dishes) {
          const id = dishIds.get(key(dish.name))!
          if (!onMenu.has(id)) {
            onMenu.add(id)
            added.push({ menuItemId: id, sortOrder: order++ })
          }
        }
        const created = fresh.length
        const existing = dishes.length - fresh.length

        const everywhere = named !== null && named.locations.length === 0
        const served =
          locationId && !everywhere
            ? await tx.menuOnLocation.findFirst({
                where: { menuId: menu.id, locationId },
                select: { id: true },
              })
            : null
        await tx.menu.update({
          where: { id: menu.id },
          data: {
            items: { create: added },
            ...(locationId && !everywhere && !served
              ? { locations: { create: [{ locationId }] } }
              : {}),
          },
        })
        await seal(tx, {})
        return { menu: menu.id, created, existing }
      },
      { timeout: APPLY_TIMEOUT_MS },
    )
  }

  /* ===== Ingredient mapping (manual corrections) ===== */

  async aliases() {
    const { organizationId } = requireTenant()
    const rows = await this.prisma.client.ingredientAlias.findMany({
      orderBy: [{ ingredientId: { sort: 'asc', nulls: 'first' } }, { rawName: 'asc' }],
      include: { ingredient: { select: { id: true, name: true } } },
    })
    const waiting = await this.prisma.client.invoiceItem.groupBy({
      by: ['description'],
      where: { ingredientId: null, invoice: { organizationId } },
      _count: { _all: true },
    })
    const lines = new Map(waiting.map((w) => [w.description.trim().toLowerCase(), w._count._all]))
    return rows.map((a) => ({
      id: a.id,
      rawName: a.rawName,
      ingredientId: a.ingredientId,
      ingredientName: a.ingredient?.name ?? null,
      lines: lines.get(a.rawName.trim().toLowerCase()) ?? 0,
    }))
  }

  async createAlias(rawName: string, ingredientId?: string | null) {
    const { organizationId } = requireTenant()
    const name = (rawName ?? '').trim()
    if (!name)
      throw new BadRequestException({ code: 'NAME_REQUIRED', message: 'A name is required' })
    await assertReferencesOwned(this.prisma.client, { ingredientId })
    await this.assertNotAnIngredient(name, undefined)
    const alias = await serialized(
      this.prisma.client,
      ingredientAliasLock(organizationId, name),
      async (tx) => {
        const taken = await tx.ingredientAlias.findFirst({
          where: { rawName: sameName(name) },
        })
        if (taken)
          throw new ConflictException({
            code: 'ALIAS_TAKEN',
            message: 'That name is already on the list',
          })
        return tx.ingredientAlias.create({
          data: { organizationId, rawName: name, ingredientId: ingredientId || null },
        })
      },
    )
    return { id: alias.id, rawName: alias.rawName, ingredientId: alias.ingredientId }
  }

  async mapAlias(id: string, ingredientId: string | null) {
    const target = ingredientId || null
    await assertReferencesOwned(this.prisma.client, { ingredientId: target })
    const alias = await this.prisma.client.ingredientAlias.findUnique({ where: { id } })
    if (!alias) throw new NotFoundException({ code: 'ALIAS_NOT_FOUND', message: 'Alias not found' })
    if (target) await this.assertNotAnIngredient(alias.rawName, target)
    await this.prisma.client.ingredientAlias.update({
      where: { id },
      data: { ingredientId: target },
    })
    return { id, ingredientId: target }
  }

  private async assertNotAnIngredient(name: string, besides: string | undefined) {
    const named = await this.prisma.client.ingredient.findFirst({
      where: {
        name: anyOf(spellings(name)),
        ...(besides === undefined ? {} : { NOT: { id: besides } }),
      },
      orderBy: { name: 'asc' },
      select: { name: true },
    })
    if (named) {
      throw new ConflictException({
        code: 'NAME_IS_INGREDIENT',
        message: `${named.name} is already the name of an ingredient, and a document naming it reads as that ingredient`,
      })
    }
  }

  private async assertNotADish(name: string, locationId: string | null, besides?: string) {
    const dish = await this.prisma.client.menuItem.findFirst({
      where: {
        name: sameName(name),
        locationId,
        ...(besides === undefined ? {} : { NOT: { id: besides } }),
      },
      select: { name: true },
    })
    if (dish) {
      throw new ConflictException({
        code: 'NAME_IS_DISH',
        message: `${dish.name} is already the name of a dish ${locationId ? 'here' : 'served everywhere'}, and a sales file naming it reads as that dish`,
      })
    }
  }

  async menuAliases() {
    const reached = reachedLocations()
    const rows = await this.prisma.client.menuItemAlias.findMany({
      where: reached ? { OR: [{ locationId: { in: reached } }, { locationId: null }] } : {},
      orderBy: [{ menuItemId: { sort: 'asc', nulls: 'first' } }, { rawName: 'asc' }, { id: 'asc' }],
      include: {
        menuItem: { select: { id: true, name: true } },
        location: { select: { id: true, name: true } },
      },
    })
    return rows.map((a) => ({
      id: a.id,
      rawName: a.rawName,
      menuItemId: a.menuItemId,
      menuItemName: a.menuItem?.name ?? null,
      locationId: a.locationId,
      locationName: a.location?.name ?? null,
    }))
  }

  async createMenuAlias(rawName: string, menuItemId?: string | null) {
    const { organizationId, locationId } = requireTenant()
    const name = (rawName ?? '').trim()
    if (!name)
      throw new BadRequestException({ code: 'NAME_REQUIRED', message: 'A name is required' })
    assertChangesHere(locationId, 'A sales name')
    await assertReferencesOwned(this.prisma.client, { menuItemId })
    await this.assertNotADish(name, locationId)
    const alias = await serialized(
      this.prisma.client,
      [
        salesAliasLock(organizationId, name),
        ...(menuItemId ? [dishPlaceLock(organizationId, menuItemId)] : []),
      ],
      async (tx) => {
        await this.assertSoldWhereParked(locationId, menuItemId || null, tx)
        await this.assertMenuNameFree(organizationId, locationId, name, tx)
        return tx.menuItemAlias.create({
          data: { organizationId, locationId, rawName: name, menuItemId: menuItemId || null },
        })
      },
    )
    return {
      id: alias.id,
      rawName: alias.rawName,
      menuItemId: alias.menuItemId,
      locationId: alias.locationId,
    }
  }

  private async assertMenuNameFree(
    organizationId: string,
    locationId: string | null,
    name: string,
    db: Pick<Serial, 'menuItemAlias'>,
  ) {
    const taken = await db.menuItemAlias.findFirst({
      where: {
        organizationId,
        rawName: sameName(name),
        ...sameKitchen(locationId),
      },
      include: { location: { select: { name: true } } },
    })
    if (!taken) return
    throw new ConflictException({
      code: 'ALIAS_TAKEN',
      message: taken.location
        ? `${name} is already on the list at ${taken.location.name}`
        : `${name} is already on the list for every location`,
    })
  }

  async mapMenuAlias(id: string, menuItemId: string | null) {
    const target = menuItemId || null
    await assertReferencesOwned(this.prisma.client, { menuItemId: target })
    const alias = await this.prisma.client.menuItemAlias.findUnique({ where: { id } })
    if (!alias || !worksAt(alias.locationId))
      throw new NotFoundException({ code: 'ALIAS_NOT_FOUND', message: 'Alias not found' })
    assertChangesHere(alias.locationId, 'A sales name')
    if (target) await this.assertNotADish(alias.rawName, alias.locationId, target)
    await serialized(
      this.prisma.client,
      target ? [dishPlaceLock(requireTenant().organizationId, target)] : [],
      async (tx) => {
        await this.assertSoldWhereParked(alias.locationId, target, tx)
        await tx.menuItemAlias.update({ where: { id }, data: { menuItemId: target } })
      },
    )
    return { id, menuItemId: target }
  }

  private async assertSoldWhereParked(
    locationId: string | null,
    menuItemId: string | null,
    db: Pick<Serial, 'menuItem'>,
  ) {
    if (!menuItemId) return
    const dish = await db.menuItem.findUnique({
      where: { id: menuItemId },
      select: { name: true, locationId: true, location: { select: { name: true } } },
    })
    if (!dish || dish.locationId === null || dish.locationId === locationId) return
    throw new BadRequestException({
      code: 'DISH_NOT_SERVED_HERE',
      message: `${dish.name} is sold only at ${dish.location?.name ?? 'one location'}; a name parked ${locationId ? 'at another location' : 'for every location'} cannot read as it`,
    })
  }

  async removeMenuAlias(id: string) {
    const alias = await this.prisma.client.menuItemAlias.findUnique({ where: { id } })
    if (!alias || !worksAt(alias.locationId))
      throw new NotFoundException({ code: 'ALIAS_NOT_FOUND', message: 'Alias not found' })
    assertChangesHere(alias.locationId, 'A sales name')
    await this.prisma.client.menuItemAlias.delete({ where: { id } })
    return { id, deleted: true }
  }

  async removeAlias(id: string) {
    const alias = await this.prisma.client.ingredientAlias.findUnique({ where: { id } })
    if (!alias) throw new NotFoundException({ code: 'ALIAS_NOT_FOUND', message: 'Alias not found' })
    await this.prisma.client.ingredientAlias.delete({ where: { id } })
    return { id, deleted: true }
  }
}
