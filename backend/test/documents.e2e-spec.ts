import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { ConfigService } from '@nestjs/config'
import { AppModule } from '../src/app.module'
import type { AppConfig } from '../src/config/env.validation'
import { configureApp } from '../src/app-setup'
import { PrismaService } from '../src/prisma/prisma.service'
import { StorageService } from '../src/storage/storage.service'
import { DocumentsQueue } from '../src/modules/documents/documents.queue'
import {
  DOCUMENT_EXTRACTOR,
  PROMPT_VERSION,
  type DocumentExtractor,
} from '../src/modules/documents/extraction'
import { recalcOrganizationWith } from '../src/costing/costing.service'
import { dayKey, endOfDay, startOfDay } from '../src/common/utils/calendar'
import { unitRulesLock } from '../src/rules/names'
import { lockKey } from '../src/common/utils/serialize'
import sharp from 'sharp'
import { Workbook } from 'exceljs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

jest.setTimeout(40000)

const onDay = (key: string) => ({
  gte: startOfDay(key, 'America/New_York'),
  lte: endOfDay(key, 'America/New_York'),
})

describe('Document ingestion pipeline (e2e)', () => {
  let app: INestApplication
  let prisma: PrismaService
  let storage: StorageService
  let http: ReturnType<INestApplication['getHttpServer']>
  let goldenForkCookie = ''
  let bellaCucinaCookie = ''
  let staffCookie = ''
  let platformCookie = ''
  let locationId = ''

  const login = async (email: string): Promise<string> => {
    const res = await request(http)
      .post('/api/auth/login')
      .send({ email, password: 'Nexus_dev1' })
      .expect(200)
    const raw = res.headers['set-cookie']
    const cookies = Array.isArray(raw) ? raw : [raw]
    return cookies.map((c) => c.split(';')[0]).join('; ')
  }

  const waitForStatus = async (id: string, cookie: string, target: string): Promise<string> => {
    for (let i = 0; i < 40; i++) {
      const res = await request(http).get(`/api/documents/${id}`).set('Cookie', cookie).expect(200)
      const status = (res.body as { status: string }).status
      if (status === target || status === 'failed') return status
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error(`document ${id} never reached ${target}`)
  }

  const upload = async (
    type: string,
    fileName: string,
    contentType: string,
    body: Buffer,
    at?: string,
  ) => {
    const res = await request(http)
      .post('/api/documents')
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', at ?? locationId)
      .field('type', type)
      .attach('file', body, { filename: fileName, contentType })
      .expect(201)
    return (res.body as { id: string }).id
  }

  const snapshotIngredient = async (ingredientId: string) => ({
    row: await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ingredientId } }),
    stock: await prisma.system.ingredientLocationStock.findMany({ where: { ingredientId } }),
    settings: await prisma.system.ingredientLocationSettings.findMany({ where: { ingredientId } }),
    history: (
      await prisma.system.ingredientPriceHistory.findMany({
        where: { ingredientId },
        select: { id: true },
      })
    ).map((record) => record.id),
    movements: (
      await prisma.system.inventoryTransaction.findMany({
        where: { ingredientId },
        select: { id: true },
      })
    ).map((record) => record.id),
  })

  const restoreIngredient = async (snap: Awaited<ReturnType<typeof snapshotIngredient>>) => {
    const ingredientId = snap.row.id
    await prisma.system.ingredient.update({
      where: { id: ingredientId },
      data: { onHand: snap.row.onHand, costPerUnit: snap.row.costPerUnit },
    })
    for (const held of snap.stock) {
      await prisma.system.ingredientLocationStock.update({
        where: {
          ingredientId_locationId: { ingredientId, locationId: held.locationId },
        },
        data: { onHand: held.onHand },
      })
    }
    await prisma.system.ingredientLocationStock.deleteMany({
      where: { ingredientId, locationId: { notIn: snap.stock.map((held) => held.locationId) } },
    })
    for (const settings of snap.settings) {
      await prisma.system.ingredientLocationSettings.update({
        where: {
          ingredientId_locationId: { ingredientId, locationId: settings.locationId },
        },
        data: { costPerUnit: settings.costPerUnit },
      })
    }
    await prisma.system.ingredientLocationSettings.deleteMany({
      where: {
        ingredientId,
        locationId: { notIn: snap.settings.map((settings) => settings.locationId) },
      },
    })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId, id: { notIn: snap.history } },
    })
    await prisma.system.inventoryTransaction.deleteMany({
      where: { ingredientId, id: { notIn: snap.movements } },
    })
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    http = app.getHttpServer()
    prisma = app.get(PrismaService)
    storage = app.get(StorageService)
    goldenForkCookie = await login('owner@goldenfork.com')
    bellaCucinaCookie = await login('owner@bellacucina.com')
    staffCookie = await login('ken@goldenfork.com')
    platformCookie = await login('platform@nexus.app')
    const location = await prisma.system.location.findFirstOrThrow({
      where: { name: 'Golden Fork — Downtown' },
    })
    locationId = location.id
  })

  afterAll(async () => {
    await app.close()
  })

  test('an invoice is queued, extracted, then applied on confirm — prices and stock move', async () => {
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'All-Purpose Flour' },
    })
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)
    const beforeStock = await prisma.system.ingredientLocationStock.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })

    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number: 'E2E-1',
        items: [{ rawName: 'All-Purpose Flour', quantity: 5, unit: ing.unit, unitPrice: 9.99 }],
      }),
    )
    const id = await upload('invoice', 'inv.json', 'application/json', body)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

    const detail = await request(http)
      .get(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .expect(200)
    expect((detail.body as { extraction: { kind: string } }).extraction.kind).toBe('invoice')

    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .send({ acceptedPriceJumps: [0] })
      .expect(201)

    const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    expect(Number(after.onHand)).toBeCloseTo(beforeOnHand + 5, 3)
    expect(Number(after.costPerUnit)).toBeCloseTo(beforeCost, 2)
    const pricedHere = await prisma.system.ingredientLocationSettings.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    expect(Number(pricedHere.costPerUnit)).toBeCloseTo(9.99, 2)
    const tx = await prisma.system.inventoryTransaction.findFirst({
      where: { ingredientId: ing.id, type: 'RECEIVE', notes: 'Invoice E2E-1' },
    })
    expect(tx).not.toBeNull()

    // A confirmed document does not apply twice.
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(409)

    // Restore so downstream suites see the seeded flour cost.
    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: 'Invoice E2E-1' } })
    await prisma.system.invoice.deleteMany({ where: { number: 'E2E-1' } })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, source: 'receipt', costPerUnit: 9.99 },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: beforeCost },
    })
    if (beforeSettings) {
      await prisma.system.ingredientLocationSettings.update({
        where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
        data: { costPerUnit: beforeSettings.costPerUnit },
      })
    } else {
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: ing.id, locationId },
      })
    }
    if (beforeStock) {
      await prisma.system.ingredientLocationStock.update({
        where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
        data: { onHand: beforeStock.onHand },
      })
    } else {
      await prisma.system.ingredientLocationStock.deleteMany({
        where: { ingredientId: ing.id, locationId },
      })
    }
    await prisma.system.document.delete({ where: { id } })
  })

  test('a price below a cent per unit is kept to four places, not rounded away', async () => {
    const stamp = Date.now()
    const ingredient = (
      await request(http)
        .post('/api/ingredients')
        .set('Cookie', goldenForkCookie)
        .send({ name: `Probe Tiny Price ${stamp}`, unit: 'g', costPerUnit: 0.01 })
        .expect(201)
    ).body.id as string
    const number = `TINY-${stamp}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number,
        items: [
          {
            rawName: `Probe Tiny Price ${stamp}`,
            quantity: 1000,
            unit: 'g',
            unitPrice: 0.003,
            lineTotal: 3,
          },
        ],
      }),
    )
    const id = await upload('invoice', 'tiny.json', 'application/json', body)
    try {
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ acceptedPriceJumps: [0] })
        .expect(201)
      const here = await prisma.system.ingredientLocationSettings.findUnique({
        where: { ingredientId_locationId: { ingredientId: ingredient, locationId } },
      })
      expect(here?.costPerUnit?.toNumber()).toBe(0.003)
      const history = await prisma.system.ingredientPriceHistory.findMany({
        where: { ingredientId: ingredient, source: 'receipt' },
      })
      expect(history.map((h) => h.costPerUnit.toNumber())).toEqual([0.003])
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.inventoryTransaction.deleteMany({ where: { ingredientId: ingredient } })
      await prisma.system.ingredientPriceHistory.deleteMany({ where: { ingredientId: ingredient } })
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: ingredient },
      })
      await prisma.system.ingredientLocationStock.deleteMany({
        where: { ingredientId: ingredient },
      })
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.ingredient.deleteMany({ where: { id: ingredient } })
    }
  })

  test('a sales spreadsheet flows through review and records a sale on confirm', async () => {
    const csv = Buffer.from('Menu Item,Quantity,Unit Price\nSteak Frites,2,34\n')
    const id = await upload('sales', 'sales.csv', 'text/csv', csv)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

    const salesBefore = await prisma.system.sale.count({
      where: { organization: { slug: 'golden-fork' } },
    })
    const res = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    expect((res.body as { applied: number }).applied).toBe(1)

    const salesAfter = await prisma.system.sale.count({
      where: { organization: { slug: 'golden-fork' } },
    })
    expect(salesAfter).toBe(salesBefore + 1)

    const sale = await prisma.system.sale.findFirst({
      where: { organization: { slug: 'golden-fork' } },
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    })
    const dish = await prisma.system.menuItem.findUniqueOrThrow({
      where: { id: sale!.items[0].menuItemId },
      include: { recipes: { include: { recipe: true } } },
    })
    const standard = dish.recipes.reduce(
      (sum, r) => sum + (r.recipe.totalCost.toNumber() / r.recipe.portions) * r.portions.toNumber(),
      0,
    )
    expect(standard).toBeGreaterThan(0)
    expect(sale!.items[0].unitCost.toNumber()).toBe(Math.round(standard * 100) / 100)
    await prisma.system.sale.delete({ where: { id: sale!.id } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('a sales sheet that states only the money taken fails with no quantity column, and no portions are read', async () => {
    const csv = Buffer.from('Dish,Net Sales\nPasta Marinara,150.00\nCaesar,80.00\n')
    const id = await upload('sales', 'net-sales.csv', 'text/csv', csv)
    try {
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('failed')
      const doc = await prisma.system.document.findUniqueOrThrow({
        where: { id },
        include: { extractions: true },
      })
      expect(doc.error).toContain('Could not read net-sales.csv: no quantity column')
      expect(doc.extractions).toHaveLength(0)
    } finally {
      await prisma.system.document.delete({ where: { id } })
    }
  })

  test('an extraction row says what read it: the stub, the prompt version and no tokens; a row from before says nothing', async () => {
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number: `READ-BY-${Date.now()}`,
        items: [{ rawName: 'All-Purpose Flour', quantity: 1, unit: 'kg', unitPrice: 2 }],
      }),
    )
    const id = await upload('invoice', 'read-by.json', 'application/json', body)
    try {
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const read = await prisma.system.extraction.findFirstOrThrow({ where: { documentId: id } })
      expect(read).toMatchObject({
        model: 'stub',
        promptVersion: PROMPT_VERSION,
        inputTokens: 0,
        outputTokens: 0,
      })
      const older = await prisma.system.extraction.create({
        data: {
          organizationId: read.organizationId,
          documentId: id,
          payload: read.payload as object,
        },
      })
      expect(older).toMatchObject({
        model: null,
        promptVersion: null,
        inputTokens: null,
        outputTokens: null,
      })
    } finally {
      await prisma.system.document.delete({ where: { id } })
    }
  })

  test('a workbook keeps the sheet that counts portions and fails the sheet that states only money, with the reason', async () => {
    const wb = new Workbook()
    wb.addWorksheet('Mon').addRows([
      ['Item', 'Qty', 'Price'],
      ['Steak Frites', 2, 34],
    ])
    wb.addWorksheet('Tue').addRows([
      ['Dish', 'Net Sales'],
      ['Steak Frites', 68],
    ])
    const id = await upload(
      'sales',
      'week.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      Buffer.from(await wb.xlsx.writeBuffer()),
    )
    const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
    try {
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const parts = await prisma.system.document.findMany({
        where: { fileKey },
        orderBy: { fileName: 'asc' },
      })
      expect(parts.map((d) => [d.fileName, d.status])).toEqual([
        ['week.xlsx (1/2)', 'requires_review'],
        ['week.xlsx (2/2)', 'failed'],
      ])
      expect(parts[1].error).toContain('Could not read week.xlsx, sheet Tue: no quantity column')
    } finally {
      await prisma.system.document.deleteMany({ where: { fileKey } })
    }
  })

  test('a sales line is placed on the dish of the location the file came from', async () => {
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const elsewhere = await prisma.system.location.findFirstOrThrow({
      where: { organizationId: org.id, isActive: true, id: { not: locationId } },
    })
    const NAME = 'Probe Two-Site Dish'
    const here = await prisma.system.menuItem.create({
      data: { organizationId: org.id, locationId, name: NAME, price: 21 },
    })
    const there = await prisma.system.menuItem.create({
      data: { organizationId: org.id, locationId: elsewhere.id, name: NAME, price: 26 },
    })

    const body = Buffer.from(
      JSON.stringify({
        kind: 'sales',
        items: [{ menuItemName: NAME, quantity: 3, unitPrice: 21 }],
      }),
    )
    const id = await upload('sales', 'two-site.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    const placed = await prisma.system.saleItem.findMany({
      where: { menuItemId: { in: [here.id, there.id] } },
    })
    expect(placed).toHaveLength(1)
    expect(placed[0].menuItemId).toBe(here.id)

    await prisma.system.sale.delete({ where: { id: placed[0].saleId } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.menuItem.deleteMany({ where: { id: { in: [here.id, there.id] } } })
  })

  test('retrying a document that has not failed is refused', async () => {
    const body = Buffer.from(JSON.stringify({ kind: 'menu', name: 'E2E Special', price: 20 }))
    const id = await upload('menu', 'menu.json', 'application/json', body)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
    await request(http)
      .post(`/api/documents/${id}/retry`)
      .set('Cookie', goldenForkCookie)
      .expect(409)
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    await prisma.system.menu.deleteMany({ where: { name: 'menu' } })
    await prisma.system.menuItem.deleteMany({ where: { name: 'E2E Special' } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('a file holding several documents is split into independent review items', async () => {
    const body = Buffer.from(
      JSON.stringify([
        {
          kind: 'invoice',
          number: 'SPLIT-A',
          items: [{ rawName: 'Split Probe A', quantity: 1, unit: 'kg', unitPrice: 2 }],
        },
        {
          kind: 'invoice',
          number: 'SPLIT-B',
          items: [{ rawName: 'Split Probe B', quantity: 1, unit: 'kg', unitPrice: 3 }],
        },
      ]),
    )
    const id = await upload('invoice', 'batch.json', 'application/json', body)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

    const original = await prisma.system.document.findUniqueOrThrow({ where: { id } })
    const siblings = await prisma.system.document.findMany({
      where: { fileKey: original.fileKey },
      include: { extractions: true },
      orderBy: { fileName: 'asc' },
    })
    expect(siblings).toHaveLength(2)
    for (const d of siblings) {
      expect(d.status).toBe('requires_review')
      expect(d.extractions).toHaveLength(1)
      expect((d.extractions[0].payload as { kind: string }).kind).toBe('invoice')
    }
    expect(siblings.map((d) => d.fileName)).toEqual(['batch.json (1/2)', 'batch.json (2/2)'])

    await prisma.system.document.deleteMany({ where: { fileKey: original.fileKey } })
  })

  test('an invoice line is received in the unit the ingredient is counted in', async () => {
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    expect(ing.unit).toBe('kg')
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })

    // Two kilograms written as two thousand grams, at a cent a gram.
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number: 'E2E-UNIT',
        items: [{ rawName: 'Unsalted Butter', quantity: 2000, unit: 'g', unitPrice: 0.01 }],
      }),
    )
    const id = await upload('invoice', 'grams.json', 'application/json', body)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

    const confirmed = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    expect(confirmed.body).toMatchObject({ applied: 1, unconverted: 0 })

    const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    // Two kilograms, not two thousand.
    expect(Number(after.onHand)).toBeCloseTo(beforeOnHand + 2, 3)
    expect(Number(after.costPerUnit)).toBeCloseTo(beforeCost, 2)
    // Ten dollars a kilogram, not a cent — at the location that received it.
    const pricedHere = await prisma.system.ingredientLocationSettings.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    expect(Number(pricedHere.costPerUnit)).toBeCloseTo(10, 2)

    const movement = await prisma.system.inventoryTransaction.findFirstOrThrow({
      where: { ingredientId: ing.id, notes: 'Invoice E2E-UNIT' },
    })
    expect(Number(movement.quantity)).toBeCloseTo(2, 3)
    expect(movement.unit).toBe('kg')
    // The money the invoice states is unchanged by the conversion.
    expect(Number(movement.cost)).toBeCloseTo(20, 2)

    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: 'Invoice E2E-UNIT' } })
    await prisma.system.invoice.deleteMany({ where: { number: 'E2E-UNIT' } })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, source: 'receipt', costPerUnit: 10 },
    })
    await prisma.system.ingredientLocationStock.update({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
      data: { onHand: { decrement: 2 } },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: beforeCost },
    })
    if (beforeSettings) {
      await prisma.system.ingredientLocationSettings.update({
        where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
        data: { costPerUnit: beforeSettings.costPerUnit },
      })
    } else {
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: ing.id, locationId },
      })
    }
    await prisma.system.document.delete({ where: { id } })
  })

  test('a line in a unit nothing bridges is left alone rather than guessed at', async () => {
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)

    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number: 'E2E-NOBRIDGE',
        items: [{ rawName: 'Unsalted Butter', quantity: 3, unit: 'ea', unitPrice: 4 }],
      }),
    )
    const id = await upload('invoice', 'each.json', 'application/json', body)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

    const confirmed = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    expect(confirmed.body).toMatchObject({ applied: 0, unconverted: 1 })

    const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    expect(Number(after.onHand)).toBeCloseTo(beforeOnHand, 3)
    expect(Number(after.costPerUnit)).toBeCloseTo(beforeCost, 3)

    await prisma.system.invoice.deleteMany({ where: { number: 'E2E-NOBRIDGE' } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('an invoice uploaded with no location is refused rather than stranded', async () => {
    const before = await prisma.system.document.count()
    const body = Buffer.from(JSON.stringify({ kind: 'invoice', number: 'NOWHERE-1', items: [] }))
    const res = await request(http)
      .post('/api/documents')
      .set('Cookie', goldenForkCookie)
      .field('type', 'invoice')
      .attach('file', body, { filename: 'nowhere.json', contentType: 'application/json' })
      .expect(400)
    expect((res.body as { error: { message: string } }).error.message).toMatch(/location/i)
    expect(await prisma.system.document.count()).toBe(before)
  })

  test('a document that has not been confirmed can be deleted, file and all', async () => {
    const body = Buffer.from(JSON.stringify({ kind: 'menu', name: 'Delete Probe', price: 5 }))
    const id = await upload('menu', 'delete-me.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    await request(http)
      .delete(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)

    expect(await prisma.system.document.findUnique({ where: { id } })).toBeNull()
    expect(await prisma.system.extraction.count({ where: { documentId: id } })).toBe(0)
  })

  test('a chef deletes a document they uploaded by mistake, and a team member who reads may not', async () => {
    const body = Buffer.from(JSON.stringify({ kind: 'menu', name: 'Chef Delete Probe', price: 5 }))
    const id = await upload('menu', 'chef-delete.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const ken = await prisma.system.user.findUniqueOrThrow({
      where: { email: 'ken@goldenfork.com' },
    })
    await prisma.system.user.update({ where: { id: ken.id }, data: { role: 'viewer' } })
    try {
      const viewer = await login('ken@goldenfork.com')
      await request(http)
        .delete(`/api/documents/${id}`)
        .set('Cookie', viewer)
        .set('X-Location-Id', locationId)
        .expect(403)
    } finally {
      await prisma.system.user.update({ where: { id: ken.id }, data: { role: ken.role } })
    }
    expect(await prisma.system.document.findUnique({ where: { id } })).not.toBeNull()

    await request(http)
      .delete(`/api/documents/${id}`)
      .set('Cookie', await login('ken@goldenfork.com'))
      .set('X-Location-Id', locationId)
      .expect(200)
    expect(await prisma.system.document.findUnique({ where: { id } })).toBeNull()
  })

  test('a confirmed document is the record of what it moved, so it stays', async () => {
    const body = Buffer.from(JSON.stringify({ kind: 'menu', name: 'Kept Probe', price: 5 }))
    const id = await upload('menu', 'kept.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    await request(http)
      .delete(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(409)

    expect(await prisma.system.document.findUnique({ where: { id } })).not.toBeNull()
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.menu.deleteMany({ where: { name: 'kept' } })
    await prisma.system.menuItem.deleteMany({ where: { name: 'Kept Probe' } })
  })

  test('deleting one of two documents that share a file leaves the other readable', async () => {
    const body = Buffer.from(
      JSON.stringify([
        { kind: 'menu', name: 'Shared A', price: 4 },
        { kind: 'menu', name: 'Shared B', price: 6 },
      ]),
    )
    const first = await upload('menu', 'shared.json', 'application/json', body)
    await waitForStatus(first, goldenForkCookie, 'requires_review')
    const doc = await prisma.system.document.findUniqueOrThrow({ where: { id: first } })
    const sibling = await prisma.system.document.findFirstOrThrow({
      where: { fileKey: doc.fileKey, id: { not: first } },
    })

    await request(http)
      .delete(`/api/documents/${first}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)

    const kept = await request(http)
      .get(`/api/documents/${sibling.id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    expect((kept.body as { extraction: unknown }).extraction).not.toBeNull()
    await expect(storage.get(doc.fileKey)).resolves.toBeInstanceOf(Buffer)

    await request(http)
      .delete(`/api/documents/${sibling.id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    await expect(storage.get(doc.fileKey)).rejects.toBeDefined()
  })

  test('an invoice spreadsheet is read, not stood in for', async () => {
    const csv = 'Item,Quantity,Unit,Unit Price\nBeef Tenderloin,2,kg,61.5\n'
    const id = await upload('invoice', 'invoice.csv', 'text/csv', Buffer.from(csv))
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const res = await request(http)
      .get(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    const payload = (res.body as { extraction: { items: { rawName: string }[] } }).extraction
    expect(payload.items).toEqual([
      { rawName: 'Beef Tenderloin', quantity: 2, unit: 'kg', unitPrice: 61.5 },
    ])

    await prisma.system.document.delete({ where: { id } })
  })

  test('a file that cannot be read fails on its first attempt with a reason and may be retried', async () => {
    const id = await upload(
      'invoice',
      'broken.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      Buffer.from('this is not a Word document'),
    )
    const status = await waitForStatus(id, goldenForkCookie, 'failed')
    expect(status).toBe('failed')

    const res = await request(http)
      .get(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    expect((res.body as { error: string }).error).toMatch(/Could not read broken\.docx/)
    const { jobId } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
    expect((await app.get(DocumentsQueue).jobInfo(jobId!))?.attemptsMade).toBe(1)

    await request(http)
      .post(`/api/documents/${id}/retry`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    await waitForStatus(id, goldenForkCookie, 'failed')
    await prisma.system.document.delete({ where: { id } })
  })

  test('a format nothing can read is refused at the door', async () => {
    const res = await request(http)
      .post('/api/documents')
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .field('type', 'invoice')
      .attach('file', Buffer.from('legacy'), {
        filename: 'old.ods',
        contentType: 'application/vnd.oasis.opendocument.spreadsheet',
      })
      .expect(400)
    expect((res.body as { error: { message: string } }).error.message).toMatch(/XLSX/)
  })

  test('WEBP and AVIF images and Word 97 files are taken in and read', async () => {
    const pixel = sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } })
    const files = [
      {
        filename: 'menu.webp',
        contentType: 'image/webp',
        buffer: await pixel.clone().webp().toBuffer(),
      },
      {
        filename: 'invoice.avif',
        contentType: 'application/octet-stream',
        buffer: await pixel.clone().avif().toBuffer(),
      },
      {
        filename: 'sauce.doc',
        contentType: 'application/msword',
        buffer: readFileSync(join(__dirname, 'fixtures/brown-butter-sauce.doc')),
      },
    ]
    const ids: string[] = []
    for (const f of files) {
      const res = await request(http)
        .post('/api/documents')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .field('type', 'recipe')
        .attach('file', f.buffer, { filename: f.filename, contentType: f.contentType })
        .expect(201)
      ids.push((res.body as { id: string }).id)
    }
    expect(await waitForStatus(ids[0], goldenForkCookie, 'requires_review')).toBe('requires_review')
    expect(await waitForStatus(ids[1], goldenForkCookie, 'requires_review')).toBe('requires_review')
    expect(await waitForStatus(ids[2], goldenForkCookie, 'failed')).toBe('failed')
    const word = await prisma.system.document.findUniqueOrThrow({ where: { id: ids[2] } })
    expect(word.error).toMatch(/no extraction model is configured for this format/)
    await prisma.system.document.deleteMany({ where: { id: { in: ids } } })
  })

  test('confirming an invoice leaves the invoice behind, vendor, number and date', async () => {
    const number = `E2E-${Date.now()}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        vendorName: 'Prime Meats Co.',
        number,
        invoiceDate: '2026-08-10',
        items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 41 }],
      }),
    )
    const startedAt = new Date()
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Beef Tenderloin' },
    })
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    const beforeStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })

    const id = await upload('invoice', 'vendor.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    const invoice = await prisma.system.invoice.findFirstOrThrow({
      where: { number },
      include: { items: true, vendor: { select: { name: true } } },
    })
    expect(invoice.vendor?.name).toBe('Prime Meats Co.')
    expect(invoice.invoiceDate.toISOString().slice(0, 10)).toBe('2026-08-10')
    expect(invoice.documentKey).toBeTruthy()
    expect(Number(invoice.total)).toBeCloseTo(41, 2)
    expect(invoice.items).toHaveLength(1)
    expect(Number(invoice.items[0].lineTotal)).toBeCloseTo(41, 2)

    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
    })
    const where = { ingredientId_locationId: { ingredientId: ing.id, locationId } }
    if (beforeSettings) {
      await prisma.system.ingredientLocationSettings.update({
        where,
        data: { costPerUnit: beforeSettings.costPerUnit },
      })
    } else {
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: ing.id, locationId },
      })
    }
    await prisma.system.ingredientLocationStock.update({
      where,
      data: { onHand: beforeStock.onHand },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: beforeCost },
    })
  })

  test('a line total the paper states is the money the line moved', async () => {
    const number = `E2E-TOTAL-${Date.now()}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        vendorName: 'Prime Meats Co.',
        number,
        invoiceDate: '2026-08-11',
        items: [
          { rawName: 'Beef Tenderloin', quantity: 4, unit: 'kg', unitPrice: 12, lineTotal: 44 },
        ],
      }),
    )
    const startedAt = new Date()
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Beef Tenderloin' },
    })
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    const beforeStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })

    const id = await upload('invoice', 'discounted.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .send({ acceptedPriceJumps: [0] })
      .expect(201)

    const invoice = await prisma.system.invoice.findFirstOrThrow({
      where: { number },
      include: { items: true },
    })
    expect(Number(invoice.items[0].lineTotal)).toBeCloseTo(44, 2)
    expect(Number(invoice.total)).toBeCloseTo(44, 2)

    const movement = await prisma.system.inventoryTransaction.findFirstOrThrow({
      where: { notes: `Invoice ${number}` },
    })
    expect(Number(movement.cost)).toBeCloseTo(44, 2)

    const here = await prisma.system.ingredientLocationSettings.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    expect(Number(here.costPerUnit)).toBeCloseTo(11, 2)

    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
    })
    const where = { ingredientId_locationId: { ingredientId: ing.id, locationId } }
    if (beforeSettings) {
      await prisma.system.ingredientLocationSettings.update({
        where,
        data: { costPerUnit: beforeSettings.costPerUnit },
      })
    } else {
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: ing.id, locationId },
      })
    }
    await prisma.system.ingredientLocationStock.update({
      where,
      data: { onHand: beforeStock.onHand },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: beforeCost },
    })
  })

  test('a line that costs nothing adds stock and leaves the price where it was', async () => {
    const number = `E2E-FREE-${Date.now()}`
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Beef Tenderloin' },
    })
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    const beforeStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    const beforeHistory = await prisma.system.ingredientPriceHistory.count({
      where: { ingredientId: ing.id },
    })

    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        vendorName: 'Prime Meats Co.',
        number,
        items: [
          { rawName: 'Beef Tenderloin', quantity: 2, unit: 'kg', unitPrice: 0, lineTotal: 0 },
        ],
      }),
    )
    const id = await upload('invoice', 'free-sample.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    const afterStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    expect(Number(afterStock.onHand)).toBeCloseTo(Number(beforeStock.onHand) + 2, 3)

    const afterSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    expect(Number(afterSettings?.costPerUnit ?? 0)).toBeCloseTo(
      Number(beforeSettings?.costPerUnit ?? 0),
      2,
    )
    expect(
      await prisma.system.ingredientPriceHistory.count({ where: { ingredientId: ing.id } }),
    ).toBe(beforeHistory)

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
    await prisma.system.ingredientLocationStock.update({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
      data: { onHand: beforeStock.onHand },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: { decrement: 2 } },
    })
  })

  test('a line that reached no ingredient is still on the invoice', async () => {
    const number = `E2E-UNMAPPED-${Date.now()}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number,
        items: [{ rawName: 'Nothing Like This Exists', quantity: 2, unit: 'kg', unitPrice: 3 }],
      }),
    )
    const id = await upload('invoice', 'unmapped.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    const res = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    expect((res.body as { status: string }).status).toBe('partially_processed')

    const invoice = await prisma.system.invoice.findFirstOrThrow({
      where: { number },
      include: { items: true },
    })
    expect(invoice.items).toHaveLength(1)
    expect(invoice.items[0].ingredientId).toBeNull()

    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(409)
    await request(http)
      .delete(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(409)

    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.ingredientAlias.deleteMany({
      where: { rawName: 'Nothing Like This Exists' },
    })
  })

  test('the same invoice number from the same vendor is refused, and stock stays put', async () => {
    const number = `E2E-DUP-${Date.now()}`
    const line = { rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 44 }
    const body = Buffer.from(
      JSON.stringify({ kind: 'invoice', vendorName: 'Prime Meats Co.', number, items: [line] }),
    )
    const startedAt = new Date()
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Beef Tenderloin' },
    })
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    const beforeStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })

    const first = await upload('invoice', 'dup-1.json', 'application/json', body)
    await waitForStatus(first, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${first}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    const afterFirst = Number(
      (await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })).onHand,
    )

    const second = await upload('invoice', 'dup-2.json', 'application/json', body)
    await waitForStatus(second, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${second}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(409)

    const afterSecond = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    expect(Number(afterSecond.onHand)).toBeCloseTo(afterFirst, 3)

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.deleteMany({ where: { id: { in: [first, second] } } })
    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
    })
    const where = { ingredientId_locationId: { ingredientId: ing.id, locationId } }
    if (beforeSettings) {
      await prisma.system.ingredientLocationSettings.update({
        where,
        data: { costPerUnit: beforeSettings.costPerUnit },
      })
    } else {
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: ing.id, locationId },
      })
    }
    await prisma.system.ingredientLocationStock.update({
      where,
      data: { onHand: beforeStock.onHand },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: beforeCost },
    })
  })

  test('the price a delivery records credits the vendor the invoice names', async () => {
    const number = `E2E-VENDOR-${Date.now()}`
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const delivering = await prisma.system.vendor.findFirstOrThrow({
      where: { organizationId: org.id, name: 'Prime Meats Co.' },
    })
    const configured = await prisma.system.vendor.findFirstOrThrow({
      where: { organizationId: org.id, name: 'Green Valley Produce' },
    })
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'Beef Tenderloin' },
    })
    const startedAt = new Date()
    const beforeOnHand = Number(ing.onHand)
    const beforeCost = Number(ing.costPerUnit)
    const where = { ingredientId_locationId: { ingredientId: ing.id, locationId } }
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({ where })
    const beforeStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })

    await prisma.system.ingredientLocationSettings.upsert({
      where,
      create: { ingredientId: ing.id, locationId, vendorId: configured.id },
      update: { vendorId: configured.id },
    })

    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        vendorName: 'Prime Meats Co.',
        number,
        items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 47 }],
      }),
    )
    const id = await upload('invoice', 'vendor-credit.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    try {
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)

      const recorded = await prisma.system.ingredientPriceHistory.findFirstOrThrow({
        where: { ingredientId: ing.id, source: 'receipt', recordedAt: { gte: startedAt } },
        orderBy: { recordedAt: 'desc' },
      })
      expect(recorded.vendorId).toBe(delivering.id)
      expect(recorded.vendorId).not.toBe(configured.id)
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
      })
      if (beforeSettings) {
        await prisma.system.ingredientLocationSettings.update({
          where,
          data: { vendorId: beforeSettings.vendorId, costPerUnit: beforeSettings.costPerUnit },
        })
      } else {
        await prisma.system.ingredientLocationSettings.deleteMany({
          where: { ingredientId: ing.id, locationId },
        })
      }
      await prisma.system.ingredientLocationStock.update({
        where,
        data: { onHand: beforeStock.onHand },
      })
      await prisma.system.ingredient.update({
        where: { id: ing.id },
        data: { onHand: beforeOnHand, costPerUnit: beforeCost },
      })
    }
  })

  test('a line the paper states as a credit moves no stock and says so', async () => {
    const number = `E2E-CREDIT-${Date.now()}`
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'Beef Tenderloin' },
    })
    const startedAt = new Date()
    const where = { ingredientId_locationId: { ingredientId: ing.id, locationId } }
    const beforeOnHand = Number(ing.onHand)
    const beforeStock = Number(
      (await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })).onHand,
    )

    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        vendorName: 'Prime Meats Co.',
        number,
        items: [{ rawName: 'Beef Tenderloin', quantity: -2, unit: 'kg', unitPrice: 44 }],
      }),
    )
    const id = await upload('invoice', 'credit-note.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    try {
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(res.body).toMatchObject({ applied: 0, credits: 1, status: 'partially_processed' })

      const afterStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })
      expect(Number(afterStock.onHand)).toBeCloseTo(beforeStock, 3)
      const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
      expect(Number(after.onHand)).toBeCloseTo(beforeOnHand, 3)

      const invoice = await prisma.system.invoice.findFirstOrThrow({
        where: { number },
        include: { items: true },
      })
      expect(Number(invoice.items[0].quantity)).toBeCloseTo(-2, 3)
      expect(Number(invoice.items[0].lineTotal)).toBeCloseTo(-88, 2)
      expect(Number(invoice.total)).toBeCloseTo(-88, 2)
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
      })
      await prisma.system.ingredientLocationStock.update({ where, data: { onHand: beforeStock } })
      await prisma.system.ingredient.update({
        where: { id: ing.id },
        data: { onHand: beforeOnHand },
      })
    }
  })

  test('a discount line is kept on the invoice as the paper states it, and moves nothing', async () => {
    const number = `E2E-DISCOUNT-${Date.now()}`
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'Beef Tenderloin' },
    })
    const startedAt = new Date()
    const where = { ingredientId_locationId: { ingredientId: ing.id, locationId } }
    const beforeOnHand = Number(ing.onHand)
    const beforeStock = Number(
      (await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })).onHand,
    )
    const before = await prisma.system.ingredientLocationSettings.findUnique({ where })

    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        vendorName: 'Prime Meats Co.',
        number,
        items: [
          { rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 40 },
          { rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: -5 },
          { rawName: 'Volume discount', quantity: 1, unit: '', unitPrice: -3 },
        ],
      }),
    )
    const id = await upload('invoice', 'discount.json', 'application/json', body)
    expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
    try {
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(res.body).toMatchObject({
        applied: 1,
        credits: 2,
        unmapped: 0,
        status: 'partially_processed',
      })
      const afterStock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })
      expect(Number(afterStock.onHand)).toBeCloseTo(beforeStock + 1, 3)
      const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
      expect(Number(invoice.total)).toBeCloseTo(32, 2)
      expect(
        await prisma.system.ingredientAlias.count({ where: { rawName: 'Volume discount' } }),
      ).toBe(0)
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
      })
      await prisma.system.ingredientAlias.deleteMany({ where: { rawName: 'Volume discount' } })
      await prisma.system.ingredientLocationStock.update({ where, data: { onHand: beforeStock } })
      await prisma.system.ingredient.update({
        where: { id: ing.id },
        data: { onHand: beforeOnHand },
      })
      if (before) {
        await prisma.system.ingredientLocationSettings.update({
          where,
          data: { costPerUnit: before.costPerUnit },
        })
      } else {
        await prisma.system.ingredientLocationSettings.deleteMany({
          where: { ingredientId: ing.id, locationId },
        })
      }
    }
  })

  test('with a single location the price a delivery brings is the shared price', async () => {
    const bella = await prisma.system.organization.findFirstOrThrow({
      where: { name: 'Bella Cucina LLC' },
      include: { locations: { select: { id: true } } },
    })
    expect(bella.locations).toHaveLength(1)
    const bellaLocation = bella.locations[0].id
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: bella.id, name: 'Beef Tenderloin' },
    })
    const recipe = await prisma.system.recipe.findFirstOrThrow({
      where: { organizationId: bella.id, name: 'Marinara Sauce' },
    })
    const beforePrice = Number(ing.costPerUnit)
    const snap = await snapshotIngredient(ing.id)
    const beforeCost = Number(recipe.totalCost)

    const number = `E2E-ALONE-${Date.now()}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number,
        items: [
          { rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: beforePrice * 2 },
        ],
      }),
    )
    const res = await request(http)
      .post('/api/documents')
      .set('Cookie', bellaCucinaCookie)
      .set('X-Location-Id', bellaLocation)
      .field('type', 'invoice')
      .attach('file', body, { filename: 'alone.json', contentType: 'application/json' })
      .expect(201)
    const id = (res.body as { id: string }).id
    await waitForStatus(id, bellaCucinaCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', bellaCucinaCookie)
      .set('X-Location-Id', bellaLocation)
      .send({ acceptedPriceJumps: [0] })
      .expect(201)

    const moved = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    expect(Number(moved.costPerUnit)).toBeCloseTo(beforePrice * 2, 2)
    const recosted = await prisma.system.recipe.findUniqueOrThrow({ where: { id: recipe.id } })
    expect(Number(recosted.totalCost)).toBeGreaterThan(beforeCost)

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await restoreIngredient(snap)
    await recalcOrganizationWith(prisma.system, bella.id)
    const restored = await prisma.system.recipe.findUniqueOrThrow({ where: { id: recipe.id } })
    expect(Number(restored.totalCost)).toBeCloseTo(beforeCost, 2)
  })

  test('with more than one location the shared base is left where it was', async () => {
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { name: 'Button Mushrooms' },
    })
    const beforePrice = Number(ing.costPerUnit)
    const snap = await snapshotIngredient(ing.id)

    const number = `E2E-NOTALONE-${Date.now()}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number,
        items: [
          { rawName: 'Button Mushrooms', quantity: 1, unit: 'kg', unitPrice: beforePrice * 3 },
        ],
      }),
    )
    const id = await upload('invoice', 'notalone.json', 'application/json', body)
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .send({ acceptedPriceJumps: [0] })
      .expect(201)

    const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    expect(Number(after.costPerUnit)).toBeCloseTo(beforePrice, 2)
    const here = await prisma.system.ingredientLocationSettings.findUniqueOrThrow({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
    })
    expect(Number(here.costPerUnit)).toBeCloseTo(beforePrice * 3, 2)

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await restoreIngredient(snap)
  })

  test('a name no ingredient answers to parks for mapping, and mapping teaches the next document', async () => {
    const rawName = `Probe Creamery Butter ${Date.now()}`
    const startedAt = new Date()
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const beforeOnHand = Number(ing.onHand)
    const line = { rawName, quantity: 2, unit: 'kg', unitPrice: 9 }

    const first = await upload(
      'invoice',
      'park.json',
      'application/json',
      Buffer.from(
        JSON.stringify({ kind: 'invoice', number: `E2E-MAP-A-${Date.now()}`, items: [line] }),
      ),
    )
    await waitForStatus(first, goldenForkCookie, 'requires_review')
    const parked = await request(http)
      .post(`/api/documents/${first}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    expect((parked.body as { status: string }).status).toBe('partially_processed')

    const listed = await request(http)
      .get('/api/documents/ingredient-aliases')
      .set('Cookie', goldenForkCookie)
      .expect(200)
    const alias = (
      listed.body as { id: string; rawName: string; ingredientId: string | null; lines: number }[]
    ).find((a) => a.rawName === rawName)
    expect(alias).toBeDefined()
    expect(alias?.ingredientId).toBeNull()
    expect(alias?.lines).toBe(1)

    await request(http)
      .post(`/api/documents/ingredient-aliases/${alias?.id}`)
      .set('Cookie', goldenForkCookie)
      .send({ ingredientId: ing.id })
      .expect(201)

    const second = await upload(
      'invoice',
      'mapped.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `E2E-MAP-B-${Date.now()}`,
          items: [{ ...line, rawName: rawName.toUpperCase() }],
        }),
      ),
    )
    await waitForStatus(second, goldenForkCookie, 'requires_review')
    const unaccepted = await request(http)
      .post(`/api/documents/${second}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(400)
    expect((unaccepted.body as { error: { code: string } }).error.code).toBe('MATCH_NOT_ACCEPTED')
    const reviewed = await request(http)
      .get(`/api/documents/${second}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    expect((reviewed.body as { matches: unknown[] }).matches[0]).toMatchObject({
      via: 'alias',
      ingredient: { id: ing.id, name: 'Unsalted Butter' },
      needsAccept: true,
    })
    const applied = await request(http)
      .post(`/api/documents/${second}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .send({ acceptedMatches: [{ line: 0, ingredientId: ing.id }] })
      .expect(201)
    expect(applied.body).toMatchObject({ status: 'confirmed', applied: 1, unmapped: 0 })

    const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
    expect(Number(after.onHand)).toBeCloseTo(beforeOnHand + 2, 4)

    await prisma.system.invoiceItem.deleteMany({
      where: { description: { in: [rawName, rawName.toUpperCase()] } },
    })
    await prisma.system.invoice.deleteMany({ where: { number: { startsWith: 'E2E-MAP-' } } })
    await prisma.system.document.deleteMany({ where: { id: { in: [first, second] } } })
    await prisma.system.inventoryTransaction.deleteMany({
      where: { ingredientId: ing.id, notes: { startsWith: 'Invoice E2E-MAP-' } },
    })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
    })
    await prisma.system.ingredientLocationSettings.deleteMany({ where: { ingredientId: ing.id } })
    await prisma.system.ingredientLocationStock.update({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
      data: { onHand: { decrement: 2 } },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: Number(ing.costPerUnit) },
    })
    await prisma.system.ingredientAlias.deleteMany({
      where: { rawName: { in: [rawName, rawName.toUpperCase()] } },
    })
  })

  test('an ingredient written in another case is the same ingredient', async () => {
    const startedAt = new Date()
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'All-Purpose Flour' },
    })
    const beforeOnHand = Number(ing.onHand)
    const number = `E2E-CASE-${Date.now()}`
    const id = await upload(
      'invoice',
      'case.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName: 'all-purpose FLOUR', quantity: 3, unit: 'kg', unitPrice: 1.4 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    const res = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    expect(res.body).toMatchObject({ status: 'confirmed', applied: 1, unmapped: 0 })

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.inventoryTransaction.deleteMany({
      where: { ingredientId: ing.id, notes: `Invoice ${number}` },
    })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
    })
    await prisma.system.ingredientLocationStock.update({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
      data: { onHand: { decrement: 3 } },
    })
    await prisma.system.ingredientLocationSettings.deleteMany({ where: { ingredientId: ing.id } })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: Number(ing.costPerUnit) },
    })
    await prisma.system.ingredientAlias.deleteMany({ where: { rawName: 'all-purpose FLOUR' } })
  })

  test('an alternative name can be recorded before any document carries it', async () => {
    const rawName = `Probe Alias ${Date.now()}`
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'All-Purpose Flour' },
    })

    const created = await request(http)
      .post('/api/documents/ingredient-aliases')
      .set('Cookie', goldenForkCookie)
      .send({ rawName, ingredientId: ing.id })
      .expect(201)
    const id = (created.body as { id: string }).id

    await request(http)
      .post('/api/documents/ingredient-aliases')
      .set('Cookie', goldenForkCookie)
      .send({ rawName: rawName.toUpperCase(), ingredientId: ing.id })
      .expect(409)

    await request(http)
      .post('/api/documents/ingredient-aliases')
      .set('Cookie', goldenForkCookie)
      .send({ rawName: `${rawName} II`, ingredientId: 'not-an-ingredient' })
      .expect(400)

    await request(http)
      .post(`/api/documents/ingredient-aliases/${id}`)
      .set('Cookie', goldenForkCookie)
      .send({ ingredientId: null })
      .expect(201)
    const unmapped = await prisma.system.ingredientAlias.findUniqueOrThrow({ where: { id } })
    expect(unmapped.ingredientId).toBeNull()

    await request(http)
      .delete(`/api/documents/ingredient-aliases/${id}`)
      .set('Cookie', goldenForkCookie)
      .expect(200)
    expect(await prisma.system.ingredientAlias.findUnique({ where: { id } })).toBeNull()
  })

  test('a chef may not map ingredient names', async () => {
    await request(http)
      .get('/api/documents/ingredient-aliases')
      .set('Cookie', staffCookie)
      .expect(403)
    await request(http)
      .post('/api/documents/ingredient-aliases')
      .set('Cookie', staffCookie)
      .send({ rawName: 'Chef Probe' })
      .expect(403)
  })

  test('an alternative name an ingredient already answers to in the plural is refused', async () => {
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const leek = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name: `E2E ${Date.now()} Leek`, unit: 'kg' },
    })
    const flour = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'All-Purpose Flour' },
    })
    try {
      const answered = await request(http)
        .post('/api/documents/ingredient-aliases')
        .set('Cookie', goldenForkCookie)
        .send({ rawName: `${leek.name}s`, ingredientId: flour.id })
      expect(answered.status).toBe(409)
      expect((answered.body as { error: { message: string } }).error.message).toContain(leek.name)
    } finally {
      await prisma.system.ingredientAlias.deleteMany({ where: { rawName: `${leek.name}s` } })
      await prisma.system.ingredient.delete({ where: { id: leek.id } })
    }
  })

  test('a parked name an ingredient answers to cannot be mapped to another ingredient', async () => {
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const parked = await prisma.system.ingredientAlias.create({
      data: { organizationId: org.id, rawName: `E2E ${stamp} Leeks` },
    })
    const leek = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name: `E2E ${stamp} Leek`, unit: 'kg' },
    })
    const flour = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'All-Purpose Flour' },
    })
    try {
      const elsewhere = await request(http)
        .post(`/api/documents/ingredient-aliases/${parked.id}`)
        .set('Cookie', goldenForkCookie)
        .send({ ingredientId: flour.id })
      expect(elsewhere.status).toBe(409)
      expect((elsewhere.body as { error: { message: string } }).error.message).toContain(leek.name)
      await request(http)
        .post(`/api/documents/ingredient-aliases/${parked.id}`)
        .set('Cookie', goldenForkCookie)
        .send({ ingredientId: leek.id })
        .expect(201)
    } finally {
      await prisma.system.ingredientAlias.delete({ where: { id: parked.id } })
      await prisma.system.ingredient.delete({ where: { id: leek.id } })
    }
  })

  test('a parked sales name a dish there is called cannot be mapped to another dish', async () => {
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const rawName = `E2E Parked Dish ${stamp}`
    const parked = await prisma.system.menuItemAlias.create({
      data: { organizationId: org.id, locationId, rawName },
    })
    const named = await prisma.system.menuItem.create({
      data: { organizationId: org.id, locationId, name: rawName, price: 9 },
    })
    const other = await prisma.system.menuItem.create({
      data: { organizationId: org.id, locationId, name: `E2E Other Dish ${stamp}`, price: 9 },
    })
    try {
      const elsewhere = await request(http)
        .post(`/api/documents/menu-item-aliases/${parked.id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ menuItemId: other.id })
      expect(elsewhere.status).toBe(409)
    } finally {
      await prisma.system.menuItemAlias.delete({ where: { id: parked.id } })
      await prisma.system.menuItem.deleteMany({ where: { id: { in: [named.id, other.id] } } })
    }
  })

  test('another organization sees none of our alternative names', async () => {
    const rawName = `Probe Isolation ${Date.now()}`
    const created = await request(http)
      .post('/api/documents/ingredient-aliases')
      .set('Cookie', goldenForkCookie)
      .send({ rawName })
      .expect(201)
    const id = (created.body as { id: string }).id

    const theirs = await request(http)
      .get('/api/documents/ingredient-aliases')
      .set('Cookie', bellaCucinaCookie)
      .expect(200)
    expect((theirs.body as { rawName: string }[]).map((a) => a.rawName)).not.toContain(rawName)

    await request(http)
      .delete(`/api/documents/ingredient-aliases/${id}`)
      .set('Cookie', bellaCucinaCookie)
      .expect(404)

    await prisma.system.ingredientAlias.delete({ where: { id } })
  })

  test('the admin queue carries the values extracted from that very document', async () => {
    const one = await upload(
      'invoice',
      'admin-a.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          vendorName: 'Prime Meats Co.',
          number: `E2E-ADMIN-A-${Date.now()}`,
          items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 40 }],
        }),
      ),
    )
    const two = await upload(
      'invoice',
      'admin-b.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          vendorName: 'Green Valley Produce',
          number: `E2E-ADMIN-B-${Date.now()}`,
          items: [{ rawName: 'Button Mushrooms', quantity: 2, unit: 'kg', unitPrice: 7 }],
        }),
      ),
    )
    await waitForStatus(one, goldenForkCookie, 'requires_review')
    await waitForStatus(two, goldenForkCookie, 'requires_review')

    const first = await request(http)
      .get(`/api/admin/queue/${one}`)
      .set('Cookie', platformCookie)
      .expect(200)
    const second = await request(http)
      .get(`/api/admin/queue/${two}`)
      .set('Cookie', platformCookie)
      .expect(200)

    const payloadOf = (res: { body: unknown }) =>
      (res.body as { payload: { vendorName?: string } }).payload
    expect(payloadOf(first).vendorName).toBe('Prime Meats Co.')
    expect(payloadOf(second).vendorName).toBe('Green Valley Produce')
    expect((first.body as { versions: number }).versions).toBe(1)
    expect((first.body as { ingredients: unknown[] }).ingredients.length).toBeGreaterThan(0)

    await prisma.system.document.deleteMany({ where: { id: { in: [one, two] } } })
  })

  test('an administrator correction is what the tenant then reviews', async () => {
    const id = await upload(
      'invoice',
      'admin-fix.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          vendorName: 'Wrongly Read Vendor',
          number: `E2E-ADMIN-FIX-${Date.now()}`,
          items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 999 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const corrected = {
      kind: 'invoice',
      vendorName: 'Prime Meats Co.',
      number: 'CORRECTED-1',
      items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 40 }],
    }
    const saved = await request(http)
      .patch(`/api/admin/queue/${id}/extraction`)
      .set('Cookie', platformCookie)
      .send({ payload: corrected })
      .expect(200)
    expect((saved.body as { versions: number }).versions).toBe(2)

    const tenant = await request(http)
      .get(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .expect(200)
    expect((tenant.body as { extraction: { number: string } }).extraction.number).toBe(
      'CORRECTED-1',
    )

    await request(http)
      .patch(`/api/admin/queue/${id}/extraction`)
      .set('Cookie', platformCookie)
      .send({ payload: { kind: 'menu', name: 'Not an invoice', price: 1 } })
      .expect(400)

    await prisma.system.document.delete({ where: { id } })
  })

  test('values a tenant has already applied are no longer editable', async () => {
    const number = `E2E-ADMIN-DONE-${Date.now()}`
    const id = await upload(
      'invoice',
      'admin-done.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName: 'Nothing Answers To This', quantity: 1, unit: 'kg', unitPrice: 2 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)

    await request(http)
      .patch(`/api/admin/queue/${id}/extraction`)
      .set('Cookie', platformCookie)
      .send({ payload: { kind: 'invoice', number, items: [] } })
      .expect(409)

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.ingredientAlias.deleteMany({
      where: { rawName: 'Nothing Answers To This' },
    })
  })

  test('a correction that arrives while the tenant confirms is refused, not left as values nobody applied', async () => {
    const number = `E2E-ADMIN-RACE-${Date.now()}`
    const id = await upload(
      'invoice',
      'admin-race.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 2 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    const original = prisma.system.document.findUnique.bind(prisma.system.document)
    const read = jest.spyOn(prisma.system.document, 'findUnique').mockImplementationOnce((async (
      args: Parameters<typeof original>[0],
    ) => {
      const seen = await original(args)
      await prisma.system.document.update({ where: { id }, data: { status: 'confirmed' } })
      return seen
    }) as never)
    try {
      const corrected = await request(http)
        .patch(`/api/admin/queue/${id}/extraction`)
        .set('Cookie', platformCookie)
        .send({ payload: { kind: 'invoice', number, items: [] } })
      const versions = await prisma.system.extraction.count({ where: { documentId: id } })
      expect([corrected.status, versions]).toEqual([409, 1])
    } finally {
      read.mockRestore()
      await prisma.system.document.delete({ where: { id } })
    }
  })

  test('an administrator cannot map a name onto another organization ingredient', async () => {
    const rawName = `Admin Probe ${Date.now()}`
    const id = await upload(
      'invoice',
      'admin-iso.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `E2E-ADMIN-ISO-${Date.now()}`,
          items: [{ rawName, quantity: 1, unit: 'kg', unitPrice: 3 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const theirs = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: { not: 'golden-fork' } } },
    })
    await request(http)
      .post(`/api/admin/queue/${id}/map`)
      .set('Cookie', platformCookie)
      .send({ rawName, ingredientId: theirs.id })
      .expect(400)
    expect(await prisma.system.ingredientAlias.findFirst({ where: { rawName } })).toBeNull()

    await prisma.system.document.delete({ where: { id } })
  })

  test('an administrator binding a vendor name writes it into the tenant own catalogue', async () => {
    const rawName = `Admin Vendor Wording ${Date.now()}`
    const golden = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: golden.id, name: 'Button Mushrooms' },
    })
    const id = await upload(
      'invoice',
      'admin-vendor-map.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `E2E-ADMIN-VP-${Date.now()}`,
          vendorName: 'Dairy Direct',
          items: [{ rawName, sku: 'ADMIN-77', quantity: 1, unit: 'kg', unitPrice: 6 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    await request(http)
      .post(`/api/admin/queue/${id}/map`)
      .set('Cookie', platformCookie)
      .send({ rawName, ingredientId: ing.id })
      .expect(201)

    const written = await prisma.system.vendorProduct.findMany({
      where: { name: rawName },
      include: { vendor: { select: { name: true, organizationId: true } } },
    })
    expect(written).toHaveLength(1)
    expect(written[0].organizationId).toBe(golden.id)
    expect(written[0].vendor.organizationId).toBe(golden.id)
    expect(written[0].vendor.name).toBe('Dairy Direct')
    expect(written[0].ingredientId).toBe(ing.id)
    expect(written[0].sku).toBe('ADMIN-77')
    expect(await prisma.system.ingredientAlias.findFirst({ where: { rawName } })).toBeNull()

    await prisma.system.vendorProduct.deleteMany({ where: { name: rawName } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('a name mapped by an administrator lets the tenant confirm place the line', async () => {
    const rawName = `Admin Wording ${Date.now()}`
    const startedAt = new Date()
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Button Mushrooms' },
    })
    const beforeOnHand = Number(ing.onHand)
    const number = `E2E-ADMIN-MAP-${Date.now()}`
    const id = await upload(
      'invoice',
      'admin-map.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName, quantity: 1, unit: 'kg', unitPrice: 6 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const before = await request(http)
      .get(`/api/admin/queue/${id}`)
      .set('Cookie', platformCookie)
      .expect(200)
    expect((before.body as { unresolved: { rawName: string }[] }).unresolved).toEqual([
      { rawName, lines: 0 },
    ])

    const after = await request(http)
      .post(`/api/admin/queue/${id}/map`)
      .set('Cookie', platformCookie)
      .send({ rawName, ingredientId: ing.id })
      .expect(201)
    expect((after.body as { unresolved: unknown[] }).unresolved).toHaveLength(0)

    const applied = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .send({ acceptedMatches: [{ line: 0, ingredientId: ing.id }] })
      .expect(201)
    expect(applied.body).toMatchObject({ status: 'confirmed', applied: 1, unmapped: 0 })

    const invoice = await prisma.system.invoice.findFirstOrThrow({ where: { number } })
    await prisma.system.invoice.delete({ where: { id: invoice.id } })
    await prisma.system.document.delete({ where: { id } })
    await prisma.system.inventoryTransaction.deleteMany({ where: { notes: `Invoice ${number}` } })
    await prisma.system.ingredientPriceHistory.deleteMany({
      where: { ingredientId: ing.id, recordedAt: { gte: startedAt } },
    })
    await prisma.system.ingredientLocationSettings.deleteMany({ where: { ingredientId: ing.id } })
    await prisma.system.ingredientLocationStock.update({
      where: { ingredientId_locationId: { ingredientId: ing.id, locationId } },
      data: { onHand: { decrement: 1 } },
    })
    await prisma.system.ingredient.update({
      where: { id: ing.id },
      data: { onHand: beforeOnHand, costPerUnit: Number(ing.costPerUnit) },
    })
    await prisma.system.ingredientAlias.deleteMany({ where: { rawName } })
  })

  test('a recipe document becomes a recipe with its lines, portions and a cost', async () => {
    const name = `E2E Recipe ${Date.now()}`
    const id = await upload(
      'recipe',
      'recipe-full.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name,
          portions: 8,
          yieldQty: 2,
          yieldUnit: 'l',
          items: [
            { rawName: 'San Marzano Tomatoes', quantity: 3, unit: 'kg' },
            { rawName: 'Unsalted Butter', quantity: 200, unit: 'g' },
          ],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const before = await request(http)
      .get(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .expect(200)
    expect((before.body as { unresolved: unknown[] }).unresolved).toHaveLength(0)

    const res = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    expect(res.body).toMatchObject({ status: 'confirmed', applied: 2 })

    const recipe = await prisma.system.recipe.findFirstOrThrow({
      where: { name },
      include: { ingredients: true },
    })
    expect(recipe.ingredients).toHaveLength(2)
    expect(recipe.status).toBe('published')
    expect(recipe.portions).toBe(8)
    expect(Number(recipe.yieldAmount)).toBeCloseTo(2, 3)
    expect(Number(recipe.totalCost)).toBeGreaterThan(0)

    await prisma.system.recipe.delete({ where: { id: recipe.id } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('a recipe naming an ingredient nobody knows adds it without a price, counted in the unit its line is written in', async () => {
    const rawName = `Probe Recipe Wording ${Date.now()}`
    const name = `E2E Unmapped Recipe ${Date.now()}`
    const id = await upload(
      'recipe',
      'recipe-unmapped.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name,
          items: [{ rawName, quantity: 6, unit: 'ea' }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    const listed = await request(http)
      .get(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .expect(200)
    expect((listed.body as { unresolved: { rawName: string }[] }).unresolved).toEqual([
      { rawName, lines: 0 },
    ])
    const checked = await request(http)
      .post(`/api/documents/${id}/check`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .send({})
      .expect(200)
    const issues = (checked.body as { issues: { severity: string; code: string }[] }).issues
    expect(issues.filter((i) => i.severity === 'error')).toEqual([])
    expect(issues.map((i) => i.code)).toContain('INGREDIENT_ADDED')

    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    const recipe = await prisma.system.recipe.findFirstOrThrow({
      where: { name },
      include: { ingredients: { include: { ingredient: true } } },
    })
    expect(recipe.ingredients).toHaveLength(1)
    const [line] = recipe.ingredients
    expect(line.ingredient).toMatchObject({ name: rawName, unit: 'ea' })
    expect(Number(line.ingredient.costPerUnit)).toBe(0)
    expect({ quantity: Number(line.quantity), unit: line.unit }).toEqual({
      quantity: 6,
      unit: 'ea',
    })

    await prisma.system.recipe.delete({ where: { id: recipe.id } })
    await prisma.system.ingredientAlias.deleteMany({ where: { ingredientId: line.ingredientId } })
    await prisma.system.ingredient.delete({ where: { id: line.ingredientId } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('a recipe line in a unit that reaches the priced unit by nothing is kept with no quantity, as written', async () => {
    const name = `E2E Unconvertible Recipe ${Date.now()}`
    const id = await upload(
      'recipe',
      'recipe-unit.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name,
          items: [{ rawName: 'Beef Tenderloin', quantity: 2, unit: 'l' }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(201)
    const recipe = await prisma.system.recipe.findFirstOrThrow({
      where: { name },
      include: { ingredients: true },
    })
    expect(
      recipe.ingredients.map((l) => ({
        quantity: Number(l.quantity),
        unit: l.unit,
        prepNote: l.prepNote,
      })),
    ).toEqual([{ quantity: 0, unit: 'kg', prepNote: 'as written: 2 l' }])
    expect(Number(recipe.totalCost)).toBe(0)

    const listed = await request(http)
      .get('/api/recipes')
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    expect(
      (listed.body as { id: string; unmeasured: number }[]).find((r) => r.id === recipe.id)
        ?.unmeasured,
    ).toBe(1)

    await prisma.system.recipe.delete({ where: { id: recipe.id } })
    await prisma.system.document.delete({ where: { id } })
  })

  test('a menu document files the dish under the section it was listed in', async () => {
    const section = `Probe Section ${Date.now()}`
    const first = `E2E Dish A ${Date.now()}`
    const second = `E2E Dish B ${Date.now()}`

    const confirmMenu = async (dish: string) => {
      const id = await upload(
        'menu',
        'menu-section.json',
        'application/json',
        Buffer.from(JSON.stringify({ kind: 'menu', name: dish, price: 21, section })),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      return id
    }

    const one = await confirmMenu(first)
    const two = await confirmMenu(second)

    const categories = await prisma.system.category.findMany({ where: { name: section } })
    expect(categories).toHaveLength(1)
    const dishes = await prisma.system.menuItem.findMany({
      where: { name: { in: [first, second] } },
    })
    expect(dishes).toHaveLength(2)
    expect(dishes.every((d) => d.categoryId === categories[0].id)).toBe(true)

    await prisma.system.menuItem.deleteMany({ where: { id: { in: dishes.map((d) => d.id) } } })
    await prisma.system.category.delete({ where: { id: categories[0].id } })
    await prisma.system.menu.deleteMany({ where: { name: 'menu-section' } })
    await prisma.system.document.deleteMany({ where: { id: { in: [one, two] } } })
  })

  test('a menu document becomes one menu holding every dish it lists, at the location that confirmed it', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const known = await prisma.system.menuItem.findFirstOrThrow({
      where: { organizationId: org.id, OR: [{ locationId }, { locationId: null }] },
    })
    const stamp = Date.now()
    const menuName = `E2E Dinner ${stamp}`
    const fresh = [`E2E Starter ${stamp}`, `E2E Main ${stamp}`]
    const id = await upload(
      'menu',
      'dinner.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'menu',
          name: menuName,
          items: [
            { name: fresh[0], price: 11, section: `E2E Starters ${stamp}` },
            { name: known.name.toUpperCase(), price: 999 },
            { name: fresh[1], price: 27.5 },
            { name: fresh[0], price: 11 },
          ],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    try {
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(res.body).toMatchObject({ status: 'confirmed', created: 2, existing: 1 })

      const menu = await prisma.system.menu.findFirstOrThrow({
        where: { organizationId: org.id, name: menuName },
        include: {
          items: { orderBy: { sortOrder: 'asc' }, include: { menuItem: true } },
          locations: true,
        },
      })
      expect(menu.items.map((i) => i.menuItem.name)).toEqual([fresh[0], known.name, fresh[1]])
      expect(menu.locations.map((l) => l.locationId)).toEqual([locationId])
      const reused = await prisma.system.menuItem.findUniqueOrThrow({ where: { id: known.id } })
      expect(Number(reused.price)).toBe(Number(known.price))
      const created = menu.items.filter((i) => fresh.includes(i.menuItem.name))
      expect(created.every((i) => i.menuItem.locationId === locationId)).toBe(true)
      expect(Number(created[1].menuItem.price)).toBe(27.5)
    } finally {
      await prisma.system.menu.deleteMany({ where: { organizationId: org.id, name: menuName } })
      await prisma.system.menuItem.deleteMany({
        where: { organizationId: org.id, name: { in: fresh } },
      })
      await prisma.system.category.deleteMany({
        where: { organizationId: org.id, name: `E2E Starters ${stamp}` },
      })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('the check says when a delivered price is too fine to keep per unit of the ingredient', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const spice = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name: `E2E Grams ${stamp}`, unit: 'g', costPerUnit: 0.0025 },
    })
    const id = await upload(
      'invoice',
      'fine.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          items: [{ rawName: spice.name, quantity: 2, unit: 'kg', unitPrice: 2.53 }],
        }),
      ),
    )
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const checked = await request(http)
        .post(`/api/documents/${id}/check`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(200)
      const issues = (checked.body as { issues: { code: string; line?: number }[] }).issues
      expect(issues.filter((i) => i.code === 'PRICE_TOO_FINE').map((i) => i.line)).toEqual([0])
    } finally {
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.ingredient.delete({ where: { id: spice.id } })
    }
  })

  test('a sales report none of whose dishes is known keeps the values the person confirmed', async () => {
    const stamp = Date.now()
    const read = `E2E Unknown Dish ${stamp}`
    const corrected = `E2E Corrected Dish ${stamp}`
    const id = await upload(
      'sales',
      'unknown-sales.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'sales',
          date: '2026-09-01',
          items: [{ menuItemName: read, quantity: 2, unitPrice: 10 }],
        }),
      ),
    )
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({
          payload: {
            kind: 'sales',
            date: '2026-09-01',
            items: [{ menuItemName: corrected, quantity: 2, unitPrice: 10 }],
          },
        })
        .expect(201)
      expect((res.body as { status: string }).status).toBe('partially_processed')
      const latest = await prisma.system.extraction.findFirstOrThrow({
        where: { documentId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
      expect(
        (latest.payload as { items: { menuItemName: string }[] }).items.map((i) => i.menuItemName),
      ).toEqual([corrected])
    } finally {
      await prisma.system.menuItemAlias.deleteMany({
        where: { rawName: { in: [read, corrected] } },
      })
      await prisma.system.extraction.deleteMany({ where: { documentId: id } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a menu does not file a dish under a name sales already read as another dish', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const known = await prisma.system.menuItem.create({
      data: { organizationId: org.id, locationId, name: `E2E Known ${stamp}`, price: 9 },
    })
    const rawName = `E2E POS ${stamp}`
    await prisma.system.menuItemAlias.create({
      data: { organizationId: org.id, locationId, rawName, menuItemId: known.id },
    })
    const menuName = `E2E Shadow ${stamp}`
    const id = await upload(
      'menu',
      'shadow.json',
      'application/json',
      Buffer.from(
        JSON.stringify({ kind: 'menu', name: menuName, items: [{ name: rawName, price: 5 }] }),
      ),
    )
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const checked = await request(http)
        .post(`/api/documents/${id}/check`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(200)
      expect((checked.body as { issues: { code: string }[] }).issues.map((i) => i.code)).toContain(
        'NAME_IS_SALES_NAME',
      )
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(409)
      expect(await prisma.system.menuItem.count({ where: { name: rawName } })).toBe(0)
    } finally {
      await prisma.system.menu.deleteMany({ where: { name: menuName } })
      await prisma.system.menuItemAlias.deleteMany({ where: { rawName } })
      await prisma.system.menuItem.deleteMany({ where: { name: { in: [rawName, known.name] } } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('the check says when a delivered quantity is too fine for the stock it lands in', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const saffron = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name: `E2E Kilos ${stamp}`, unit: 'kg', costPerUnit: 10000 },
    })
    const id = await upload(
      'invoice',
      'fine-quantity.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          items: [{ rawName: saffron.name, quantity: 0.5, unit: 'g', unitPrice: 5 }],
        }),
      ),
    )
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const checked = await request(http)
        .post(`/api/documents/${id}/check`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(200)
      const issues = (checked.body as { issues: { code: string; line?: number }[] }).issues
      expect(issues.filter((i) => i.code === 'QUANTITY_TOO_FINE').map((i) => i.line)).toEqual([0])
    } finally {
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.ingredient.delete({ where: { id: saffron.id } })
    }
  })

  test('one section a menu writes in two cases is one category', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const menuName = `E2E Cased ${stamp}`
    const fresh = [`E2E Cased A ${stamp}`, `E2E Cased B ${stamp}`]
    const id = await upload(
      'menu',
      'cased.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'menu',
          name: menuName,
          items: [
            { name: fresh[0], price: 11, section: `E2E Mains ${stamp}` },
            { name: fresh[1], price: 12, section: `E2E MAINS ${stamp}` },
          ],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    try {
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      const sections = await prisma.system.category.findMany({
        where: {
          organizationId: org.id,
          name: { equals: `E2E Mains ${stamp}`, mode: 'insensitive' },
        },
      })
      expect(sections).toHaveLength(1)
      const dishes = await prisma.system.menuItem.findMany({ where: { name: { in: fresh } } })
      expect(dishes.map((d) => d.categoryId)).toEqual([sections[0].id, sections[0].id])
    } finally {
      await prisma.system.menu.deleteMany({ where: { organizationId: org.id, name: menuName } })
      await prisma.system.menuItem.deleteMany({
        where: { organizationId: org.id, name: { in: fresh } },
      })
      await prisma.system.category.deleteMany({
        where: {
          organizationId: org.id,
          name: { equals: `E2E Mains ${stamp}`, mode: 'insensitive' },
        },
      })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a menu that prints no name is named after its file, and a second file of the same menu adds to it', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const fileMenu = `E2E Brunch ${stamp}`
    const dishes = [`E2E Waffles ${stamp}`, `E2E Omelette ${stamp}`]
    const ids: string[] = []
    try {
      for (const dish of dishes) {
        const id = await upload(
          'menu',
          `${fileMenu}.json`,
          'application/json',
          Buffer.from(JSON.stringify({ kind: 'menu', items: [{ name: dish, price: 14 }] })),
        )
        ids.push(id)
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        const detail = await request(http)
          .get(`/api/documents/${id}`)
          .set('Cookie', goldenForkCookie)
          .expect(200)
        expect((detail.body as { extraction: { name: string } }).extraction.name).toBe(fileMenu)
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
      }
      const menus = await prisma.system.menu.findMany({
        where: { organizationId: org.id, name: fileMenu },
        include: { items: { orderBy: { sortOrder: 'asc' }, include: { menuItem: true } } },
      })
      expect(menus).toHaveLength(1)
      expect(menus[0].items.map((i) => i.menuItem.name)).toEqual(dishes)
    } finally {
      await prisma.system.menu.deleteMany({ where: { organizationId: org.id, name: fileMenu } })
      await prisma.system.menuItem.deleteMany({
        where: { organizationId: org.id, name: { in: dishes } },
      })
      await prisma.system.document.deleteMany({ where: { id: { in: ids } } })
    }
  })

  test('a document that names nothing is refused rather than filed nameless', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })

    const recipe = await upload(
      'recipe',
      'nameless-recipe.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: '   ',
          portions: 2,
          items: [{ rawName: 'Unsalted Butter', quantity: 100, unit: 'g' }],
        }),
      ),
    )
    await waitForStatus(recipe, goldenForkCookie, 'requires_review')

    const menu = await upload(
      'menu',
      'nameless-menu.json',
      'application/json',
      Buffer.from(JSON.stringify({ kind: 'menu', name: '', price: 19.5, section: 'E2E Nameless' })),
    )
    await waitForStatus(menu, goldenForkCookie, 'requires_review')

    try {
      const first = await request(http)
        .post(`/api/documents/${recipe}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(400)
      expect((first.body as { error: { message: string } }).error.message).toMatch(/name/i)

      const second = await request(http)
        .post(`/api/documents/${menu}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(400)
      expect((second.body as { error: { message: string } }).error.message).toMatch(/name/i)

      const nameless = await prisma.system.menuItem.count({
        where: { organizationId: org.id, name: '' },
      })
      expect(nameless).toBe(0)
      const section = await prisma.system.category.count({
        where: { organizationId: org.id, name: 'E2E Nameless' },
      })
      expect(section).toBe(0)
    } finally {
      await prisma.system.menuItem.deleteMany({ where: { organizationId: org.id, name: '' } })
      await prisma.system.category.deleteMany({
        where: { organizationId: org.id, name: 'E2E Nameless' },
      })
      await prisma.system.recipe.deleteMany({ where: { organizationId: org.id, name: '' } })
      await prisma.system.document.deleteMany({ where: { id: { in: [recipe, menu] } } })
    }
  })

  test('a dish already on the books is put on the menu as it is, and no section is filed for it', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const taken = await prisma.system.menuItem.findFirstOrThrow({
      where: { organizationId: org.id, OR: [{ locationId }, { locationId: null }] },
    })
    const section = `E2E Orphan ${Date.now()}`

    const id = await upload(
      'menu',
      'clashing-menu.json',
      'application/json',
      Buffer.from(JSON.stringify({ kind: 'menu', name: taken.name, price: 99, section })),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    try {
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)

      const left = await prisma.system.category.count({
        where: { organizationId: org.id, name: section },
      })
      expect(left).toBe(0)
      const same = await prisma.system.menuItem.findMany({
        where: {
          organizationId: org.id,
          name: { equals: taken.name, mode: 'insensitive' },
          OR: [{ locationId }, { locationId: null }],
        },
      })
      expect(same.map((d) => d.id)).toEqual([taken.id])
      expect(Number(same[0].price)).toBe(Number(taken.price))
      const menu = await prisma.system.menu.findFirstOrThrow({
        where: { organizationId: org.id, name: 'clashing-menu' },
        include: { items: true },
      })
      expect(menu.items.map((i) => i.menuItemId)).toEqual([taken.id])
    } finally {
      await prisma.system.category.deleteMany({ where: { organizationId: org.id, name: section } })
      await prisma.system.menu.deleteMany({
        where: { organizationId: org.id, name: 'clashing-menu' },
      })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a document is invisible to another organization', async () => {
    const body = Buffer.from(JSON.stringify({ kind: 'menu', name: 'Iso Probe', price: 5 }))
    const id = await upload('menu', 'iso.json', 'application/json', body)
    const res = await request(http)
      .get('/api/documents')
      .set('Cookie', bellaCucinaCookie)
      .expect(200)
    const ids = (res.body as { data: { id: string }[] }).data.map((d) => d.id)
    expect(ids).not.toContain(id)
    await prisma.system.document.delete({ where: { id } })
  })

  test('a confirm that fails part way leaves no invoice and may be confirmed again', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const flour = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'All-Purpose Flour' },
    })
    const beef = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: org.id, name: 'Beef Tenderloin' },
    })
    const startedAt = new Date()
    const beforeOnHand = Number(flour.onHand)
    const where = { ingredientId_locationId: { ingredientId: flour.id, locationId } }
    const beforeStock = await prisma.system.ingredientLocationStock.findUnique({ where })
    const beforeSettings = await prisma.system.ingredientLocationSettings.findUnique({ where })

    const number = `E2E-ATOMIC-${Date.now()}`
    const readable = { rawName: flour.name, quantity: 2, unit: flour.unit, unitPrice: 3 }
    const overflowing = {
      kind: 'invoice',
      vendorName: 'Dairy Direct',
      number,
      items: [
        readable,
        { rawName: beef.name, quantity: 999999999, unit: beef.unit, unitPrice: 0.01 },
      ],
    }

    const id = await upload(
      'invoice',
      'atomic.json',
      'application/json',
      Buffer.from(JSON.stringify(overflowing)),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    try {
      const failed = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ payload: overflowing, acceptedPriceJumps: [0, 1] })
      expect(failed.status).toBeGreaterThanOrEqual(400)

      expect(await prisma.system.invoice.count({ where: { number } })).toBe(0)
      const untouched = await prisma.system.ingredient.findUniqueOrThrow({
        where: { id: flour.id },
      })
      expect(Number(untouched.onHand)).toBeCloseTo(beforeOnHand, 3)

      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({
          payload: { kind: 'invoice', vendorName: 'Dairy Direct', number, items: [readable] },
          acceptedPriceJumps: [0],
        })
        .expect(201)
      expect(await prisma.system.invoice.count({ where: { number } })).toBe(1)
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.inventoryTransaction.deleteMany({
        where: { ingredientId: flour.id, createdAt: { gte: startedAt } },
      })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: flour.id, recordedAt: { gte: startedAt } },
      })
      if (beforeSettings) {
        await prisma.system.ingredientLocationSettings.update({
          where,
          data: { costPerUnit: beforeSettings.costPerUnit },
        })
      } else {
        await prisma.system.ingredientLocationSettings.deleteMany({
          where: { ingredientId: flour.id, locationId },
        })
      }
      if (beforeStock) {
        await prisma.system.ingredientLocationStock.update({
          where,
          data: { onHand: beforeStock.onHand },
        })
      }
      await prisma.system.ingredient.update({
        where: { id: flour.id },
        data: { onHand: beforeOnHand },
      })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a location in the archive does not turn one location into a group', async () => {
    const bella = await prisma.system.organization.findFirstOrThrow({
      where: { name: 'Bella Cucina LLC' },
      include: { locations: { where: { isActive: true }, select: { id: true } } },
    })
    const bellaLocation = bella.locations[0].id
    const ing = await prisma.system.ingredient.findFirstOrThrow({
      where: { organizationId: bella.id, name: 'Beef Tenderloin' },
    })
    const beforePrice = Number(ing.costPerUnit)
    const snap = await snapshotIngredient(ing.id)
    const startedAt = new Date()
    const closed = await prisma.system.location.create({
      data: { organizationId: bella.id, name: `E2E Closed ${Date.now()}`, isActive: false },
    })

    const number = `E2E-ARCHIVED-${Date.now()}`
    const body = Buffer.from(
      JSON.stringify({
        kind: 'invoice',
        number,
        items: [
          { rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: beforePrice * 2 },
        ],
      }),
    )
    const res = await request(http)
      .post('/api/documents')
      .set('Cookie', bellaCucinaCookie)
      .set('X-Location-Id', bellaLocation)
      .field('type', 'invoice')
      .attach('file', body, { filename: 'archived.json', contentType: 'application/json' })
      .expect(201)
    const id = (res.body as { id: string }).id
    await waitForStatus(id, bellaCucinaCookie, 'requires_review')

    try {
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', bellaCucinaCookie)
        .set('X-Location-Id', bellaLocation)
        .send({ acceptedPriceJumps: [0] })
        .expect(201)

      const moved = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ing.id } })
      expect(Number(moved.costPerUnit)).toBeCloseTo(beforePrice * 2, 2)
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.location.delete({ where: { id: closed.id } })
      await prisma.system.inventoryTransaction.deleteMany({
        where: { ingredientId: ing.id, createdAt: { gte: startedAt } },
      })
      await restoreIngredient(snap)
      await request(http)
        .patch(`/api/ingredients/${ing.id}`)
        .set('Cookie', bellaCucinaCookie)
        .send({ costPerUnit: beforePrice })
        .expect(200)
      await recalcOrganizationWith(prisma.system, bella.id)
    }
  })

  test('a document waiting for review is counted for the person who has to review it', async () => {
    const before = await request(http)
      .get('/api/dashboard/kpis')
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    const started = (before.body as { pendingDocuments: number }).pendingDocuments

    const id = await upload(
      'menu',
      'pending.json',
      'application/json',
      Buffer.from(JSON.stringify({ kind: 'menu', name: `E2E Pending ${Date.now()}`, price: 12 })),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')

    try {
      const waiting = await request(http)
        .get('/api/dashboard/kpis')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      expect((waiting.body as { pendingDocuments: number }).pendingDocuments).toBe(started + 1)

      const elsewhere = await request(http)
        .get('/api/dashboard/kpis')
        .set('Cookie', bellaCucinaCookie)
        .expect(200)
      expect((elsewhere.body as { pendingDocuments: number }).pendingDocuments).toBe(0)
    } finally {
      await prisma.system.document.deleteMany({ where: { id } })
    }

    const after = await request(http)
      .get('/api/dashboard/kpis')
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(200)
    expect((after.body as { pendingDocuments: number }).pendingDocuments).toBe(started)
  })

  test('the administration panel can see the state of the queue itself', async () => {
    const res = await request(http)
      .get('/api/admin/queue/state')
      .set('Cookie', platformCookie)
      .expect(200)
    const state = res.body as {
      reachable: boolean
      waiting: number
      active: number
      delayed: number
      failed: number
    }
    expect(state.reachable).toBe(true)
    for (const count of [state.waiting, state.active, state.delayed, state.failed]) {
      expect(count).toBeGreaterThanOrEqual(0)
    }

    await request(http).get('/api/admin/queue/state').set('Cookie', goldenForkCookie).expect(404)
  })

  test('the administration panel says what each outside service runs on, and nobody else may ask', async () => {
    const res = await request(http)
      .get('/api/admin/integrations')
      .set('Cookie', platformCookie)
      .expect(200)
    const body = res.body as {
      environment: string
      services: { service: string; provider: string; live: boolean; note: string }[]
    }
    expect(body.environment).toBe('development')
    expect(body.services.map((s) => s.service)).toEqual([
      'documents',
      'storage',
      'mail',
      'billing',
      'errors',
    ])
    expect(body.services.find((s) => s.service === 'documents')).toMatchObject({
      provider: 'stub',
      live: false,
    })
    expect(body.services.find((s) => s.service === 'billing')).toMatchObject({
      provider: 'stub',
      live: false,
    })
    const secret = app.get<AppConfig>(ConfigService).get('BILLING_WEBHOOK_SECRET', { infer: true })
    if (secret) expect(JSON.stringify(body)).not.toContain(secret)

    await request(http).get('/api/admin/integrations').set('Cookie', goldenForkCookie).expect(404)
    await request(http).get('/api/admin/integrations').expect(401)
  })

  test('a name that already names an ingredient or a dish is not added to a mapping list, where it would never be read', async () => {
    const butter = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const ingredientName = await request(http)
      .post('/api/documents/ingredient-aliases')
      .set('Cookie', goldenForkCookie)
      .send({ rawName: 'unsalted butter' })
    expect(ingredientName.status).toBe(409)
    expect(JSON.stringify(ingredientName.body)).toMatch(/name of an ingredient/)

    const dish = await prisma.system.menuItem.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, locationId: null },
    })
    const dishName = await request(http)
      .post('/api/documents/menu-item-aliases')
      .set('Cookie', goldenForkCookie)
      .send({ rawName: dish.name.toUpperCase() })
    expect(dishName.status).toBe(409)
    expect(JSON.stringify(dishName.body)).toMatch(/name of a dish/)
    expect(butter.id).toBeTruthy()
  })

  test('an upload the queue cannot take is failed with a reason and can be retried', async () => {
    const queue = app.get(DocumentsQueue)
    const spy = jest
      .spyOn(queue, 'enqueue')
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    let id = ''
    try {
      const res = await request(http)
        .post('/api/documents')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .field('type', 'invoice')
        .attach(
          'file',
          Buffer.from(
            JSON.stringify({
              kind: 'invoice',
              items: [{ rawName: 'Probe Unqueued', quantity: 1, unit: 'kg', unitPrice: 2 }],
            }),
          ),
          { filename: 'unqueued.json', contentType: 'application/json' },
        )
        .expect(503)
      expect(JSON.stringify(res.body)).toMatch(/retry/i)
      const doc = await prisma.system.document.findFirstOrThrow({
        where: { fileName: 'unqueued.json' },
        orderBy: { createdAt: 'desc' },
      })
      id = doc.id
      expect(doc.status).toBe('failed')
      spy.mockRestore()
      await request(http)
        .post(`/api/documents/${id}/retry`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
    } finally {
      spy.mockRestore()
      if (id) await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a job delivered again does not reopen a document already past it', async () => {
    const id = await upload(
      'invoice',
      'redelivered.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          items: [{ rawName: 'Probe Redelivered', quantity: 1, unit: 'kg', unitPrice: 2 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await prisma.system.document.update({ where: { id }, data: { status: 'confirmed' } })
    const extractions = await prisma.system.extraction.count({ where: { documentId: id } })
    try {
      await app.get(DocumentsQueue).enqueue(id)
      await new Promise((r) => setTimeout(r, 3000))
      const doc = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      expect(doc.status).toBe('confirmed')
      expect(await prisma.system.extraction.count({ where: { documentId: id } })).toBe(extractions)
    } finally {
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.ingredientAlias.deleteMany({ where: { rawName: 'Probe Redelivered' } })
    }
  })

  test('a confirm whose status cannot be written moves nothing', async () => {
    const butter = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const snap = await snapshotIngredient(butter.id)
    const number = `E2E-SEALED-${Date.now()}`
    const id = await upload(
      'invoice',
      'sealed.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: 9.5 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await prisma.system.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION e2e_refuse_seal() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${id}' AND NEW.status IN ('confirmed', 'partially_processed') THEN
          RAISE EXCEPTION 'e2e refuses the status';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`)
    await prisma.system.$executeRawUnsafe(
      `CREATE TRIGGER e2e_refuse_seal BEFORE UPDATE ON "Document" FOR EACH ROW EXECUTE FUNCTION e2e_refuse_seal()`,
    )
    try {
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(await prisma.system.invoice.count({ where: { number } })).toBe(0)
      const stock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
        where: { ingredientId_locationId: { ingredientId: butter.id, locationId } },
      })
      const before = snap.stock.find((st) => st.locationId === locationId)
      expect(Number(stock.onHand)).toBe(Number(before?.onHand ?? 0))
      expect((await prisma.system.document.findUniqueOrThrow({ where: { id } })).status).toBe(
        'requires_review',
      )
    } finally {
      await prisma.system.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_refuse_seal ON "Document"')
      await prisma.system.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_refuse_seal()')
      await prisma.system.invoice.deleteMany({ where: { number } })
      await restoreIngredient(snap)
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a document confirmed with corrected values shows the values it applied, not the ones first read', async () => {
    const butter = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const snap = await snapshotIngredient(butter.id)
    const number = `E2E-APPLIED-${Date.now()}`
    const id = await upload(
      'invoice',
      'applied.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: 9.5 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    try {
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({
          payload: {
            kind: 'invoice',
            number,
            items: [{ rawName: 'Unsalted Butter', quantity: 3, unit: 'kg', unitPrice: 9.5 }],
          },
        })
        .expect(201)
      const recorded = await prisma.system.invoice.findFirstOrThrow({
        where: { number },
        include: { items: true },
      })
      const shown = await request(http)
        .get(`/api/documents/${id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      const extraction = (shown.body as { extraction: { items: { quantity: number }[] } })
        .extraction
      expect([Number(recorded.items[0].quantity), extraction.items[0].quantity]).toEqual([3, 3])
    } finally {
      await prisma.system.invoice.deleteMany({ where: { number } })
      await restoreIngredient(snap)
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('an extraction cut off half way is taken up again when its job comes back', async () => {
    const id = await upload(
      'invoice',
      'interrupted.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          items: [{ rawName: 'Probe Interrupted', quantity: 1, unit: 'kg', unitPrice: 2 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    await prisma.system.extraction.deleteMany({ where: { documentId: id } })
    await prisma.system.document.update({ where: { id }, data: { status: 'processing' } })
    try {
      await app.get(DocumentsQueue).enqueue(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      expect(await prisma.system.extraction.count({ where: { documentId: id } })).toBe(1)
    } finally {
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.ingredientAlias.deleteMany({ where: { rawName: 'Probe Interrupted' } })
    }
  })

  test('a sales report dated after today where the restaurant is is not confirmed', async () => {
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const dish = await prisma.system.menuItem.findFirstOrThrow({
      where: { organizationId: org.id, locationId: null },
    })
    const tomorrow = dayKey(new Date(Date.now() + 86400000), org.timezone)
    const before = await prisma.system.sale.count({ where: { organizationId: org.id } })
    const id = await upload(
      'sales',
      'tomorrow.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'sales',
          date: tomorrow,
          items: [{ menuItemName: dish.name, quantity: 1, unitPrice: 9 }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    const refused = await request(http)
      .post(`/api/documents/${id}/confirm`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
      .expect(400)
    expect(JSON.stringify(refused.body)).toMatch(/future/)
    expect(await prisma.system.sale.count({ where: { organizationId: org.id } })).toBe(before)
    await request(http)
      .delete(`/api/documents/${id}`)
      .set('Cookie', goldenForkCookie)
      .set('X-Location-Id', locationId)
  })

  test('a sales name mapped at a location wins over a dish of the same name served everywhere', async () => {
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const name = `Probe Bowl ${stamp}`
    const shared = await prisma.system.menuItem.create({
      data: { organizationId: org.id, name, price: 5 },
    })
    const own = await prisma.system.menuItem.create({
      data: { organizationId: org.id, locationId, name: `${name} Downtown`, price: 7 },
    })
    const alias = await prisma.system.menuItemAlias.create({
      data: { organizationId: org.id, locationId, rawName: name, menuItemId: own.id },
    })
    const day = '2026-08-03'
    try {
      const id = await upload(
        'sales',
        'bowl.json',
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'sales',
            date: day,
            items: [{ menuItemName: name, quantity: 2, unitPrice: 7 }],
          }),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      const sold = await prisma.system.saleItem.findMany({
        where: {
          sale: { organizationId: org.id, date: onDay(day) },
          menuItemId: { in: [shared.id, own.id] },
        },
      })
      expect(sold.map((s) => s.menuItemId)).toEqual([own.id])
    } finally {
      await prisma.system.sale.deleteMany({ where: { organizationId: org.id, date: onDay(day) } })
      await prisma.system.document.deleteMany({ where: { fileName: 'bowl.json' } })
      await prisma.system.menuItemAlias.delete({ where: { id: alias.id } })
      await prisma.system.menuItem.deleteMany({ where: { id: { in: [shared.id, own.id] } } })
    }
  })

  test('a sales name shared by every location is added, mapped and removed only by someone who works at all of them', async () => {
    const maria = await login('maria@goldenfork.com')
    const shared = await prisma.system.menuItemAlias.create({
      data: {
        organizationId: (
          await prisma.system.organization.findUniqueOrThrow({ where: { slug: 'golden-fork' } })
        ).id,
        rawName: 'PROBE SHARED POS NAME',
      },
    })
    try {
      const added = await request(http)
        .post('/api/documents/menu-item-aliases')
        .set('Cookie', maria)
        .send({ rawName: 'PROBE MARIA EVERYWHERE' })
      expect(added.status).toBe(403)
      const mapped = await request(http)
        .post(`/api/documents/menu-item-aliases/${shared.id}`)
        .set('Cookie', maria)
        .send({ menuItemId: null })
      expect(mapped.status).toBe(403)
      const removed = await request(http)
        .delete(`/api/documents/menu-item-aliases/${shared.id}`)
        .set('Cookie', maria)
      expect(removed.status).toBe(403)

      const own = await request(http)
        .post('/api/documents/menu-item-aliases')
        .set('Cookie', maria)
        .set('X-Location-Id', locationId)
        .send({ rawName: 'PROBE MARIA HERE' })
      expect(own.status).toBe(201)
    } finally {
      await prisma.system.menuItemAlias.deleteMany({ where: { rawName: { startsWith: 'PROBE ' } } })
    }
  })

  test('names and ids sent to the mapping routes are checked like every other body', async () => {
    const send = (path: string, body: object, cookie = goldenForkCookie) =>
      request(http).post(path).set('Cookie', cookie).set('X-Location-Id', locationId).send(body)
    const long = 'x'.repeat(201)
    for (const [path, body, cookie] of [
      ['/api/documents/ingredient-aliases', { rawName: { text: 'Butter' } }],
      ['/api/documents/ingredient-aliases', { rawName: long }],
      ['/api/documents/ingredient-aliases', { rawName: '   ' }],
      ['/api/documents/menu-item-aliases', { rawName: ['Burger'] }],
      ['/api/documents/menu-item-aliases', { rawName: long }],
      ['/api/documents/ingredient-aliases/nope', { ingredientId: { id: 7 } }],
      ['/api/documents/menu-item-aliases/nope', { menuItemId: { id: 7 } }],
      ['/api/documents/nope/map', { rawName: { text: 7 }, ingredientId: 'x' }],
      ['/api/documents/nope/map', { rawName: 'Butter' }],
      ['/api/admin/queue/nope/map', { rawName: { text: 7 }, ingredientId: 'x' }, platformCookie],
    ] as [string, object, string?][]) {
      const res = await send(path, body, cookie)
      expect([path, res.status]).toEqual([path, 400])
    }
    expect(await prisma.system.ingredientAlias.count({ where: { rawName: long } })).toBe(0)

    const vendorless = await request(http)
      .post('/api/vendor-products')
      .set('Cookie', goldenForkCookie)
      .send({ name: 'Probe Vendorless', vendorId: '' })
      .expect(400)
    expect(vendorless.body.error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(vendorless.body.error.details)).toMatch(/vendorId should not be empty/)
  })

  test('a menu document does not reach a menu served only where the person does not work', async () => {
    const organization = { slug: 'golden-fork' }
    const org = await prisma.system.organization.findFirstOrThrow({ where: organization })
    const airport = await prisma.system.location.findFirstOrThrow({
      where: { organization, name: { endsWith: 'Airport' } },
    })
    const downtown = await prisma.system.location.findFirstOrThrow({
      where: { organization, name: { endsWith: 'Downtown' } },
    })
    const name = `Probe Airport Supper ${Date.now()}`
    const menu = await prisma.system.menu.create({
      data: { organizationId: org.id, name, locations: { create: [{ locationId: airport.id }] } },
    })
    const maria = await login('maria@goldenfork.com')
    let doc = ''
    try {
      const res = await request(http)
        .post('/api/documents')
        .set('Cookie', maria)
        .set('X-Location-Id', downtown.id)
        .field('type', 'menu')
        .attach(
          'file',
          Buffer.from(
            JSON.stringify({
              kind: 'menu',
              name,
              items: [{ name: `Probe Supper Dish ${Date.now()}`, price: 9 }],
            }),
          ),
          { filename: 'supper.json', contentType: 'application/json' },
        )
        .expect(201)
      doc = (res.body as { id: string }).id
      await waitForStatus(doc, maria, 'requires_review')
      const refused = await request(http)
        .post(`/api/documents/${doc}/confirm`)
        .set('Cookie', maria)
        .set('X-Location-Id', downtown.id)
        .expect(409)
      expect(refused.body.error.message).toMatch(/another name/)
      const after = await prisma.system.menu.findUniqueOrThrow({
        where: { id: menu.id },
        include: { items: true, locations: true },
      })
      expect(after.items).toHaveLength(0)
      expect(after.locations.map((l) => l.locationId)).toEqual([airport.id])
    } finally {
      await prisma.system.document.deleteMany({ where: { id: doc } })
      await prisma.system.menuItemOnMenu.deleteMany({ where: { menuId: menu.id } })
      await prisma.system.menuOnLocation.deleteMany({ where: { menuId: menu.id } })
      await prisma.system.menu.deleteMany({ where: { id: menu.id } })
      await prisma.system.menuItem.deleteMany({
        where: { organizationId: org.id, name: { startsWith: 'Probe Supper Dish' } },
      })
    }
  })

  test('a document is not deleted while it is being confirmed', async () => {
    const doc = await upload(
      'menu',
      'midway.json',
      'application/json',
      Buffer.from(JSON.stringify({ kind: 'menu', name: `Probe Midway ${Date.now()}`, price: 5 })),
    )
    try {
      await waitForStatus(doc, goldenForkCookie, 'requires_review')
      await prisma.system.document.update({ where: { id: doc }, data: { status: 'processing' } })
      const refused = await request(http)
        .delete(`/api/documents/${doc}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(409)
      expect(refused.body.error.message).toMatch(/being/)
      expect(await prisma.system.document.count({ where: { id: doc } })).toBe(1)
    } finally {
      await prisma.system.document.deleteMany({ where: { id: doc } })
    }
  })

  test('a document of a location archived since it was read is not confirmed there', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const closing = await prisma.system.location.create({
      data: { organizationId: org.id, name: `Probe Closing Kitchen ${Date.now()}` },
    })
    let doc = ''
    try {
      doc = await upload(
        'recipe',
        'closing.json',
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'recipe',
            name: `Probe Closing Recipe ${Date.now()}`,
            items: [{ rawName: 'Unsalted Butter', quantity: 100, unit: 'g' }],
          }),
        ),
        closing.id,
      )
      await waitForStatus(doc, goldenForkCookie, 'requires_review')
      await prisma.system.location.update({ where: { id: closing.id }, data: { isActive: false } })
      const refused = await request(http)
        .post(`/api/documents/${doc}/confirm`)
        .set('Cookie', goldenForkCookie)
        .expect(403)
      expect(refused.body.error.message).toMatch(/archived/)
      const many = await request(http)
        .post('/api/documents/confirm-many')
        .set('Cookie', goldenForkCookie)
        .send({ ids: [doc] })
        .expect(201)
      expect((many.body as { results: { error?: string }[] }).results[0].error).toMatch(/archived/)
      expect(await prisma.system.recipe.count({ where: { locationId: closing.id } })).toBe(0)
      expect((await prisma.system.document.findUniqueOrThrow({ where: { id: doc } })).status).toBe(
        'requires_review',
      )
    } finally {
      await prisma.system.document.deleteMany({ where: { id: doc } })
      await prisma.system.location.deleteMany({ where: { id: closing.id } })
    }
  })

  test('a menu document leaves a menu served everywhere served everywhere', async () => {
    const organization = { slug: 'golden-fork' }
    const org = await prisma.system.organization.findFirstOrThrow({ where: organization })
    const airport = await prisma.system.location.findFirstOrThrow({
      where: { organization, name: { endsWith: 'Airport' } },
    })
    const downtown = await prisma.system.location.findFirstOrThrow({
      where: { organization, name: { endsWith: 'Downtown' } },
    })
    const stamp = Date.now()
    const name = `Probe Everywhere Lunch ${stamp}`
    const burger = await prisma.system.menuItem.create({
      data: {
        organizationId: org.id,
        locationId: airport.id,
        name: `Probe Everywhere Burger ${stamp}`,
        price: 12,
      },
    })
    const menu = await prisma.system.menu.create({
      data: {
        organizationId: org.id,
        name,
        items: { create: [{ menuItemId: burger.id, sortOrder: 0 }] },
      },
    })
    let doc = ''
    try {
      doc = await upload(
        'menu',
        'everywhere.json',
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'menu',
            name,
            items: [{ name: `Probe Everywhere Salad ${stamp}`, price: 9 }],
          }),
        ),
        downtown.id,
      )
      await waitForStatus(doc, goldenForkCookie, 'requires_review')
      await request(http)
        .post(`/api/documents/${doc}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', downtown.id)
        .expect(201)
      const after = await prisma.system.menu.findUniqueOrThrow({
        where: { id: menu.id },
        include: { items: true, locations: true },
      })
      expect(after.items).toHaveLength(2)
      expect(after.locations).toHaveLength(0)
      const listed = await request(http)
        .get('/api/menus')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', airport.id)
        .expect(200)
      expect((listed.body as { name: string }[]).map((m) => m.name)).toContain(name)
    } finally {
      await prisma.system.document.deleteMany({ where: { id: doc } })
      await prisma.system.menuItemOnMenu.deleteMany({ where: { menuId: menu.id } })
      await prisma.system.menuOnLocation.deleteMany({ where: { menuId: menu.id } })
      await prisma.system.menu.deleteMany({ where: { id: menu.id } })
      await prisma.system.menuItem.deleteMany({
        where: { organizationId: org.id, name: { startsWith: 'Probe Everywhere' } },
      })
    }
  })

  test('a sales line that sells nothing, a discount or a refund beyond the day, is kept for review and recorded as no sale', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const dish = await prisma.system.menuItem.findFirstOrThrow({
      where: { organizationId: org.id, locationId: null, isActive: true },
      select: { id: true, name: true },
    })
    const date = '2026-08-09'
    const report = Buffer.from(
      JSON.stringify({
        kind: 'sales',
        date,
        items: [
          { menuItemName: dish.name, quantity: 3, unitPrice: 12 },
          { menuItemName: 'Happy hour discount', quantity: 1, unitPrice: -4 },
        ],
      }),
    )
    const id = await upload('sales', 'discount-sales.json', 'application/json', report)
    try {
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(res.body).toMatchObject({
        applied: 1,
        credits: 1,
        unmapped: 0,
        status: 'partially_processed',
      })
      expect(
        await prisma.system.menuItemAlias.count({ where: { rawName: 'Happy hour discount' } }),
      ).toBe(0)
    } finally {
      await prisma.system.sale.deleteMany({ where: { organizationId: org.id, date: onDay(date) } })
      await prisma.system.document.deleteMany({ where: { id } })
      await prisma.system.menuItemAlias.deleteMany({ where: { rawName: 'Happy hour discount' } })
    }
  })

  test('the same sales report confirmed twice is refused the second time, and nothing is counted twice', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const dish = await prisma.system.menuItem.findFirstOrThrow({
      where: { organizationId: org.id, locationId: null, isActive: true },
      select: { name: true },
    })
    const date = '2026-08-03'
    const report = Buffer.from(
      JSON.stringify({
        kind: 'sales',
        date,
        items: [{ menuItemName: dish.name, quantity: 4, unitPrice: 12 }],
      }),
    )
    const documents: string[] = []
    try {
      for (const name of ['twice-a.json', 'twice-b.json']) {
        const id = await upload('sales', name, 'application/json', report)
        documents.push(id)
        await waitForStatus(id, goldenForkCookie, 'requires_review')
      }
      await request(http)
        .post(`/api/documents/${documents[0]}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      const again = await request(http)
        .post(`/api/documents/${documents[1]}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(409)
      expect(again.body.error.message).toMatch(/already recorded/)
      expect(
        await prisma.system.sale.count({ where: { organizationId: org.id, date: onDay(date) } }),
      ).toBe(1)

      const other = Buffer.from(
        JSON.stringify({
          kind: 'sales',
          date,
          items: [{ menuItemName: dish.name, quantity: 5, unitPrice: 12 }],
        }),
      )
      const third = await upload('sales', 'twice-c.json', 'application/json', other)
      documents.push(third)
      await waitForStatus(third, goldenForkCookie, 'requires_review')
      await request(http)
        .post(`/api/documents/${third}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
    } finally {
      await prisma.system.sale.deleteMany({ where: { organizationId: org.id, date: onDay(date) } })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    }
  })

  test('a dish name a sales file states is parked, mapped, and understood next time', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const dish = await prisma.system.menuItem.findFirstOrThrow({
      where: { organizationId: org.id },
      select: { id: true, name: true },
    })
    const stated = `POS ${dish.name.toUpperCase()} LG`
    const sales = (date: string) =>
      Buffer.from(
        JSON.stringify({
          kind: 'sales',
          date,
          items: [{ menuItemName: stated, quantity: 2, unitPrice: 10 }],
        }),
      )

    const first = await upload(
      'sales',
      'sales-unmapped.json',
      'application/json',
      sales('2026-09-01'),
    )
    await waitForStatus(first, goldenForkCookie, 'requires_review')

    try {
      const applied = await request(http)
        .post(`/api/documents/${first}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect((applied.body as { unmapped: number }).unmapped).toBe(1)

      const parked = await request(http)
        .get('/api/documents/menu-item-aliases')
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const row = (
        parked.body as { id: string; rawName: string; menuItemId: string | null }[]
      ).find((a) => a.rawName === stated)
      expect(row).toBeDefined()
      expect(row?.menuItemId).toBeNull()

      await request(http)
        .post(`/api/documents/menu-item-aliases/${row?.id}`)
        .set('Cookie', goldenForkCookie)
        .send({ menuItemId: dish.id })
        .expect(201)

      const second = await upload(
        'sales',
        'sales-mapped.json',
        'application/json',
        sales('2026-09-02'),
      )
      await waitForStatus(second, goldenForkCookie, 'requires_review')
      const understood = await request(http)
        .post(`/api/documents/${second}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(understood.body as { applied: number; unmapped: number }).toMatchObject({
        applied: 1,
        unmapped: 0,
      })

      const sale = await prisma.system.sale.findFirst({
        where: { organizationId: org.id, date: onDay('2026-09-02') },
        include: { items: true },
      })
      expect(sale?.items[0]?.menuItemId).toBe(dish.id)

      const theirs = await request(http)
        .get('/api/documents/menu-item-aliases')
        .set('Cookie', bellaCucinaCookie)
        .expect(200)
      expect((theirs.body as { rawName: string }[]).some((a) => a.rawName === stated)).toBe(false)
    } finally {
      await prisma.system.sale.deleteMany({
        where: {
          organizationId: org.id,
          OR: [{ date: onDay('2026-09-01') }, { date: onDay('2026-09-02') }],
        },
      })
      await prisma.system.menuItemAlias.deleteMany({ where: { rawName: stated } })
      await prisma.system.document.deleteMany({
        where: { OR: [{ id: first }, { fileName: 'sales-mapped.json' }] },
      })
    }
  })

  test('a parked dish name reads only as a dish sold where it was parked', async () => {
    const organization = { slug: 'golden-fork' }
    const org = await prisma.system.organization.findFirstOrThrow({ where: organization })
    const airport = await prisma.system.location.findFirstOrThrow({
      where: { organization, name: { endsWith: 'Airport' } },
    })
    const downtown = await prisma.system.location.findFirstOrThrow({
      where: { organization, name: { endsWith: 'Downtown' } },
    })
    const stamp = Date.now()
    const airportDish = await prisma.system.menuItem.create({
      data: {
        organizationId: org.id,
        locationId: airport.id,
        name: `Probe Airport Only ${stamp}`,
        price: 9,
      },
    })
    const sharedDish = await prisma.system.menuItem.create({
      data: { organizationId: org.id, name: `Probe Everywhere ${stamp}`, price: 9 },
    })
    const aliasName = `PROBE PARKED DOWNTOWN ${stamp}`
    try {
      const everywhere = await request(http)
        .post('/api/documents/menu-item-aliases')
        .set('Cookie', goldenForkCookie)
        .send({ rawName: `${aliasName} EVERYWHERE`, menuItemId: airportDish.id })
        .expect(400)
      expect(everywhere.body.error.message).toMatch(
        /sold only at Golden Fork — Airport.*parked for every location/,
      )

      const parked = await request(http)
        .post('/api/documents/menu-item-aliases')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', downtown.id)
        .send({ rawName: aliasName })
        .expect(201)
      const id = (parked.body as { id: string }).id

      const refused = await request(http)
        .post(`/api/documents/menu-item-aliases/${id}`)
        .set('Cookie', goldenForkCookie)
        .send({ menuItemId: airportDish.id })
        .expect(400)
      expect(refused.body.error.message).toMatch(
        /sold only at Golden Fork — Airport.*parked at another location/,
      )
      await request(http)
        .post(`/api/documents/menu-item-aliases/${id}`)
        .set('Cookie', goldenForkCookie)
        .send({ menuItemId: sharedDish.id })
        .expect(201)
    } finally {
      await prisma.system.menuItemAlias.deleteMany({
        where: { rawName: { startsWith: aliasName } },
      })
      await prisma.system.menuItem.deleteMany({
        where: { id: { in: [airportDish.id, sharedDish.id] } },
      })
    }
  })

  describe('a reviewed payload is validated before it moves anything', () => {
    let organizationId = ''
    let ingredient = ''
    const documents: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      organizationId = org.id
      ingredient = (
        await prisma.system.ingredient.findFirstOrThrow({
          where: { organizationId, name: 'All-Purpose Flour' },
        })
      ).id
    })

    afterAll(async () => {
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    })

    const line = { rawName: 'All-Purpose Flour', quantity: 1, unit: 'kg', unitPrice: 1 }
    const reviewable = async (name: string) => {
      const body = Buffer.from(JSON.stringify({ kind: 'invoice', number: name, items: [line] }))
      const id = await upload('invoice', `${name}.json`, 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      return id
    }
    const flour = async () =>
      Number(
        (await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ingredient } })).onHand,
      )
    const refused = async (id: string, payload: unknown) => {
      const before = await flour()
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ payload })
        .expect(400)
      expect(await flour()).toBe(before)
      const doc = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      expect(doc.status).toBe('requires_review')
      return JSON.stringify(res.body)
    }

    test('a quantity that is not a number is refused, naming the line', async () => {
      const id = await reviewable('PROBE-VAL-1')
      const answer = await refused(id, {
        kind: 'invoice',
        items: [{ ...line, quantity: 'abc' }],
      })
      expect(answer).toMatch(/items\[0\]\.quantity/)
    })

    test('a quantity the column cannot hold is refused, not thrown', async () => {
      const id = await reviewable('PROBE-VAL-2')
      const answer = await refused(id, {
        kind: 'invoice',
        items: [{ ...line, quantity: 1e12 }],
      })
      expect(answer).toMatch(/items\[0\]\.quantity/)
    })

    test('a payload with no lines at all is refused', async () => {
      const id = await reviewable('PROBE-VAL-3')
      const answer = await refused(id, { kind: 'invoice', number: 'PROBE-VAL-3' })
      expect(answer).toMatch(/items/)
    })

    test('a date that is not a date is refused before it reaches the database', async () => {
      const id = await reviewable('PROBE-VAL-4')
      const answer = await refused(id, {
        kind: 'invoice',
        invoiceDate: 'not-a-date',
        items: [line],
      })
      expect(answer).toMatch(/invoiceDate/)
    })

    test('an administrator correction is held to the same rule', async () => {
      const id = await reviewable('PROBE-VAL-5')
      const res = await request(http)
        .patch(`/api/admin/queue/${id}/extraction`)
        .set('Cookie', platformCookie)
        .send({ payload: { kind: 'invoice', items: [{ ...line, unitPrice: 1e12 }] } })
        .expect(400)
      expect(JSON.stringify(res.body)).toMatch(/items\[0\]\.unitPrice/)
      expect(await prisma.system.extraction.count({ where: { documentId: id } })).toBe(1)
    })

    test('a model answer that cannot be read fails the job with the reason', async () => {
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: 'PROBE-VAL-6',
          items: [{ ...line, quantity: 'abc' }],
        }),
      )
      const id = await upload('invoice', 'PROBE-VAL-6.json', 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('failed')
      const doc = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      expect(doc.error).toMatch(/could not be read/)
      expect(doc.error).toMatch(/items\[0\]\.quantity/)
    })
  })

  describe('a location is a boundary for a record reached by id, not only in a list', () => {
    let managerCookie = ''
    let airport = ''
    let elsewhere = ''

    beforeAll(async () => {
      managerCookie = await login('maria@goldenfork.com')
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      airport = (
        await prisma.system.location.findFirstOrThrow({
          where: { organizationId: org.id, name: { contains: 'Airport' } },
        })
      ).id
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `E2E-REACH-${Date.now()}`,
          vendorName: 'Dairy Direct',
          items: [{ rawName: 'All-Purpose Flour', quantity: 1, unit: 'kg', unitPrice: 2 }],
        }),
      )
      elsewhere = await upload('invoice', 'reach.json', 'application/json', body, airport)
      expect(await waitForStatus(elsewhere, goldenForkCookie, 'requires_review')).toBe(
        'requires_review',
      )
    })

    afterAll(async () => {
      await prisma.system.document.deleteMany({ where: { id: elsewhere } })
    })

    test('the list already hides it', async () => {
      const res = await request(http).get('/api/documents').set('Cookie', managerCookie).expect(200)
      expect((res.body as { data: { id: string }[] }).data.some((d) => d.id === elsewhere)).toBe(
        false,
      )
    })

    test('reading it by id is refused too', async () => {
      await request(http)
        .get(`/api/documents/${elsewhere}`)
        .set('Cookie', managerCookie)
        .expect(404)
    })

    test('and it cannot be applied from a location they do work at', async () => {
      await request(http)
        .post(`/api/documents/${elsewhere}/confirm`)
        .set('Cookie', managerCookie)
        .set('X-Location-Id', locationId)
        .expect(404)
      const untouched = await prisma.system.document.findUniqueOrThrow({
        where: { id: elsewhere },
      })
      expect(untouched.status).toBe('requires_review')
    })

    test('someone who works everywhere still reaches it', async () => {
      await request(http)
        .get(`/api/documents/${elsewhere}`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
    })
  })

  describe('a chef finishes the document in front of them and curates nothing', () => {
    let vendorId = ''
    let ingredientId = ''
    const rawName = 'CHEF PROBE WORDING'
    const documents: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      vendorId = (
        await prisma.system.vendor.findFirstOrThrow({
          where: { organizationId: org.id, name: 'Dairy Direct' },
        })
      ).id
      ingredientId = (
        await prisma.system.ingredient.findFirstOrThrow({
          where: { organizationId: org.id, name: 'Unsalted Butter' },
        })
      ).id
    })

    afterAll(async () => {
      await prisma.system.vendorProduct.deleteMany({ where: { name: rawName } })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    })

    test('the catalogue itself is closed to them', async () => {
      await request(http)
        .post('/api/vendor-products')
        .set('Cookie', staffCookie)
        .send({ vendorId, name: 'Chef Probe Curation' })
        .expect(403)
    })

    test('a name their own document carries is theirs to place', async () => {
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `E2E-CHEF-${Date.now()}`,
          vendorName: 'Dairy Direct',
          items: [{ rawName, quantity: 1, unit: 'kg', unitPrice: 5 }],
        }),
      )
      const id = await upload('invoice', 'chef-map.json', 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

      await request(http)
        .post(`/api/documents/${id}/map`)
        .set('Cookie', staffCookie)
        .set('X-Location-Id', locationId)
        .send({ rawName, ingredientId })
        .expect(201)

      const written = await prisma.system.vendorProduct.findFirstOrThrow({
        where: { vendorId, name: rawName },
      })
      expect(written.ingredientId).toBe(ingredientId)
    })

    test('a name the document does not carry is not theirs to remap through it', async () => {
      const elsewhereName = 'CHEF PROBE NOT ON THIS PAPER'
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `E2E-CHEF-OFF-${Date.now()}`,
          vendorName: 'Dairy Direct',
          items: [{ rawName, quantity: 1, unit: 'kg', unitPrice: 5 }],
        }),
      )
      const id = await upload('invoice', 'chef-map-off.json', 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

      const res = await request(http)
        .post(`/api/documents/${id}/map`)
        .set('Cookie', staffCookie)
        .set('X-Location-Id', locationId)
        .send({ rawName: elsewhereName, ingredientId })
        .expect(400)
      expect((res.body as { error: { code: string } }).error.code).toBe('NAME_NOT_ON_DOCUMENT')
      expect(
        await prisma.system.vendorProduct.findFirst({ where: { vendorId, name: elsewhereName } }),
      ).toBeNull()
    })
  })

  describe('an invoice number is claimed once by the vendor that wrote it', () => {
    let organizationId = ''
    let airport = ''
    let ingredient = ''
    let seeded: Awaited<ReturnType<typeof snapshotIngredient>> | null = null
    const documents: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      organizationId = org.id
      airport = (
        await prisma.system.location.findFirstOrThrow({
          where: { organizationId, name: { contains: 'Airport' } },
        })
      ).id
      ingredient = (
        await prisma.system.ingredient.findFirstOrThrow({
          where: { organizationId, name: 'All-Purpose Flour' },
        })
      ).id
      seeded = await snapshotIngredient(ingredient)
    })

    afterAll(async () => {
      await prisma.system.invoice.deleteMany({
        where: { organizationId, number: { startsWith: 'PROBE-NUM-' } },
      })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
      await prisma.system.inventoryTransaction.deleteMany({
        where: { ingredientId: ingredient, notes: { startsWith: 'Invoice PROBE-NUM-' } },
      })
      if (seeded) await restoreIngredient(seeded)
    })

    const send = async (number: string, vendorName: string, at: string, expected: number) => {
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          vendorName,
          items: [{ rawName: 'All-Purpose Flour', quantity: 1, unit: 'kg', unitPrice: 1 }],
        }),
      )
      const id = await upload('invoice', `${number}-${at}.json`, 'application/json', body, at)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      return request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', at)
        .expect(expected)
    }

    test('the same paper cannot be received twice, even at another location', async () => {
      await send('PROBE-NUM-1', 'Dairy Direct', locationId, 201)
      const again = await send('PROBE-NUM-1', 'Dairy Direct', airport, 409)
      expect(JSON.stringify(again.body)).toMatch(/already recorded/)
    })

    test('two vendors may each write the same number', async () => {
      await send('PROBE-NUM-2', 'Dairy Direct', locationId, 201)
      await send('PROBE-NUM-2', 'Prime Meats Co.', locationId, 201)
    })

    test('a paper naming no vendor is held to its number among the papers with no vendor', async () => {
      await send('PROBE-NUM-3', '', locationId, 201)
      await send('PROBE-NUM-3', '', locationId, 409)
      await send('PROBE-NUM-3', 'Dairy Direct', locationId, 201)
    })

    test('a vendor not in the catalogue is held to its number by the name the paper prints', async () => {
      await send('PROBE-NUM-4', 'Probe Unlisted Supplier', locationId, 201)
      await send('PROBE-NUM-4', 'probe unlisted supplier', locationId, 409)
      await send('PROBE-NUM-4', 'Probe Other Unlisted', locationId, 201)
    })
  })

  describe('an invoice a confirm left is the record of what it moved', () => {
    let organizationId = ''
    let ingredient = ''
    let seeded: Awaited<ReturnType<typeof snapshotIngredient>> | null = null
    const documents: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      organizationId = org.id
      ingredient = (
        await prisma.system.ingredient.findFirstOrThrow({
          where: { organizationId, name: 'All-Purpose Flour' },
        })
      ).id
      seeded = await snapshotIngredient(ingredient)
    })

    afterAll(async () => {
      await prisma.system.invoice.deleteMany({
        where: { organizationId, number: { startsWith: 'PROBE-REC-' } },
      })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
      await prisma.system.inventoryTransaction.deleteMany({
        where: { ingredientId: ingredient, notes: { startsWith: 'Invoice PROBE-REC-' } },
      })
      if (seeded) await restoreIngredient(seeded)
    })

    const confirmPaper = async (number: string) => {
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          vendorName: 'Dairy Direct',
          items: [{ rawName: 'All-Purpose Flour', quantity: 1, unit: 'kg', unitPrice: 1 }],
        }),
      )
      const id = await upload('invoice', `${number}.json`, 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ acceptedPriceJumps: [0] })
        .expect(201)
      return prisma.system.invoice.findFirstOrThrow({ where: { organizationId, number } })
    }

    test('two lines of one ingredient move its stock by both and leave the price of the later', async () => {
      const where = { ingredientId_locationId: { ingredientId: ingredient, locationId } }
      const stockBefore = Number(
        (await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })).onHand,
      )
      const historyBefore = await prisma.system.ingredientPriceHistory.count({
        where: { ingredientId: ingredient },
      })
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: 'PROBE-REC-TWICE',
          vendorName: 'Dairy Direct',
          items: [
            { rawName: 'All-Purpose Flour', quantity: 2, unit: 'kg', unitPrice: 1.5 },
            { rawName: 'all-purpose flour', quantity: 500, unit: 'g', unitPrice: 0.002 },
          ],
        }),
      )
      const id = await upload('invoice', 'PROBE-REC-TWICE.json', 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect(res.body).toMatchObject({ status: 'confirmed', applied: 2 })

      expect(
        Number((await prisma.system.ingredientLocationStock.findUniqueOrThrow({ where })).onHand),
      ).toBeCloseTo(stockBefore + 2.5, 3)
      expect(
        Number(
          (await prisma.system.ingredientLocationSettings.findUniqueOrThrow({ where })).costPerUnit,
        ),
      ).toBe(2)
      const history = await prisma.system.ingredientPriceHistory.findMany({
        where: { ingredientId: ingredient },
        orderBy: { recordedAt: 'asc' },
        skip: historyBefore,
      })
      expect(history.map((h) => Number(h.costPerUnit))).toEqual([1.5, 2])
      const moves = await prisma.system.inventoryTransaction.findMany({
        where: { ingredientId: ingredient, notes: 'Invoice PROBE-REC-TWICE' },
        select: { quantity: true },
      })
      expect(moves.map((m) => Number(m.quantity)).sort()).toEqual([0.5, 2])
    })

    test('it cannot be deleted, so the same paper cannot be received a second time', async () => {
      const invoice = await confirmPaper('PROBE-REC-1')

      const refused = await request(http)
        .delete(`/api/invoices/${invoice.id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(409)
      expect(JSON.stringify(refused.body)).toMatch(/record of what it moved/)

      expect(await prisma.system.invoice.findUnique({ where: { id: invoice.id } })).not.toBeNull()

      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: 'PROBE-REC-1',
          vendorName: 'Dairy Direct',
          items: [{ rawName: 'All-Purpose Flour', quantity: 1, unit: 'kg', unitPrice: 1 }],
        }),
      )
      const twin = await upload('invoice', 'PROBE-REC-1-twin.json', 'application/json', body)
      documents.push(twin)
      expect(await waitForStatus(twin, goldenForkCookie, 'requires_review')).toBe('requires_review')
      await request(http)
        .post(`/api/documents/${twin}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ acceptedPriceJumps: [0] })
        .expect(409)
    })

    test('nor can its number be rewritten', async () => {
      const invoice = await confirmPaper('PROBE-REC-2')

      await request(http)
        .patch(`/api/invoices/${invoice.id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ number: 'PROBE-REC-2-EDITED' })
        .expect(409)

      const still = await prisma.system.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
      expect(still.number).toBe('PROBE-REC-2')
    })

    test('an invoice entered by hand moved nothing, so it stays deletable', async () => {
      const created = await request(http)
        .post('/api/invoices')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({
          number: 'PROBE-REC-3',
          invoiceDate: '2026-09-01',
          items: [{ description: 'Typed by hand', quantity: 1, unit: 'kg', unitPrice: 1 }],
        })
        .expect(201)

      await request(http)
        .delete(`/api/invoices/${(created.body as { id: string }).id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
    })
  })

  test('a POS wording parked at a location is curated only by those who work there', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const airport = await prisma.system.location.findFirstOrThrow({
      where: { organizationId: org.id, name: { endsWith: 'Airport' } },
    })
    const alias = await prisma.system.menuItemAlias.create({
      data: {
        organizationId: org.id,
        locationId: airport.id,
        rawName: `PROBE AIRPORT WORDING ${Date.now()}`,
      },
    })
    try {
      const maria = await login('maria@goldenfork.com')
      const listed = await request(http)
        .get('/api/documents/menu-item-aliases')
        .set('Cookie', maria)
        .expect(200)
      expect((listed.body as { id: string }[]).map((a) => a.id)).not.toContain(alias.id)
      await request(http)
        .post(`/api/documents/menu-item-aliases/${alias.id}`)
        .set('Cookie', maria)
        .send({ menuItemId: null })
        .expect(404)
      await request(http)
        .delete(`/api/documents/menu-item-aliases/${alias.id}`)
        .set('Cookie', maria)
        .expect(404)
      expect(await prisma.system.menuItemAlias.count({ where: { id: alias.id } })).toBe(1)
    } finally {
      await prisma.system.menuItemAlias.deleteMany({ where: { id: alias.id } })
    }
  })

  describe('a POS wording means what this location serves', () => {
    let organizationId = ''
    let airport = ''
    let downtown = ''
    let airportDish = ''
    let downtownDish = ''
    const documents: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      organizationId = org.id
      airport = (
        await prisma.system.location.findFirstOrThrow({
          where: { organizationId, name: { contains: 'Airport' } },
        })
      ).id
      downtown = locationId
      airportDish = (
        await prisma.system.menuItem.create({
          data: { organizationId, locationId: airport, name: 'Probe Only Here', price: 40 },
        })
      ).id
      downtownDish = (
        await prisma.system.menuItem.create({
          data: { organizationId, locationId: downtown, name: 'Probe Only Here', price: 30 },
        })
      ).id
    })

    afterAll(async () => {
      await prisma.system.sale.deleteMany({
        where: { organizationId, date: onDay('2026-09-06') },
      })
      await prisma.system.menuItemAlias.deleteMany({ where: { rawName: 'POS PROBE WORDING' } })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
      await prisma.system.menuItem.deleteMany({
        where: { id: { in: [airportDish, downtownDish] } },
      })
    })

    test('a wording bound at one location does not cost a sale at another', async () => {
      await prisma.system.menuItemAlias.create({
        data: {
          organizationId,
          locationId: airport,
          rawName: 'POS PROBE WORDING',
          menuItemId: airportDish,
        },
      })

      const body = Buffer.from(
        JSON.stringify({
          kind: 'sales',
          date: '2026-09-06',
          items: [{ menuItemName: 'POS PROBE WORDING', quantity: 2, unitPrice: 30 }],
        }),
      )
      const id = await upload('sales', 'pos-probe.json', 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const applied = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', downtown)
        .expect(201)
      expect((applied.body as { unmapped: number }).unmapped).toBe(1)

      const sold = await prisma.system.saleItem.findMany({
        where: { menuItemId: airportDish },
      })
      expect(sold).toHaveLength(0)
    })

    test('the wording parks at the location that could not place it', async () => {
      const res = await request(http)
        .get('/api/documents/menu-item-aliases')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', downtown)
        .expect(200)
      const rows = res.body as {
        id: string
        rawName: string
        locationId: string | null
        menuItemId: string | null
      }[]
      const parked = rows.filter((r) => r.rawName === 'POS PROBE WORDING')
      expect(parked).toHaveLength(1)
      expect(parked[0].locationId).toBe(downtown)
      expect(parked[0].menuItemId).toBeNull()

      await request(http)
        .post(`/api/documents/menu-item-aliases/${parked[0].id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', downtown)
        .send({ menuItemId: downtownDish })
        .expect(201)

      const again = await request(http)
        .post('/api/documents/menu-item-aliases')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', downtown)
        .send({ rawName: 'pos probe wording', menuItemId: downtownDish })
        .expect(409)
      expect(JSON.stringify(again.body)).toMatch(/already on the list/)
    })

    test('the same wording still resolves to each location own dish', async () => {
      const at = async (location: string, dish: string) => {
        const body = Buffer.from(
          JSON.stringify({
            kind: 'sales',
            date: '2026-09-06',
            items: [{ menuItemName: 'POS PROBE WORDING', quantity: 1, unitPrice: 30 }],
          }),
        )
        const id = await upload('sales', `pos-${location}.json`, 'application/json', body, location)
        documents.push(id)
        expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', location)
          .expect(201)
        const sold = await prisma.system.saleItem.findMany({ where: { menuItemId: dish } })
        expect(sold.length).toBeGreaterThan(0)
      }

      await at(downtown, downtownDish)
      await at(airport, airportDish)
    })
  })

  describe('a line is read in the catalogue of the vendor that sent it', () => {
    const PRODUCT = 'PV MYSTERY GOODS 1LB'
    let organizationId = ''
    let vendorId = ''
    let otherVendorName = ''
    let ingredientId = ''
    const documents: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      organizationId = org.id
      vendorId = (
        await prisma.system.vendor.create({
          data: { organizationId, name: 'Probe Vendor Catalogue' },
        })
      ).id
      otherVendorName = (
        await prisma.system.vendor.findFirstOrThrow({
          where: { organizationId, id: { not: vendorId } },
          orderBy: { name: 'asc' },
        })
      ).name
      ingredientId = (
        await prisma.system.ingredient.create({
          data: { organizationId, name: 'Probe Catalogue Ingredient', unit: 'kg', costPerUnit: 3 },
        })
      ).id
      await prisma.system.vendorProduct.create({
        data: {
          organizationId,
          vendorId,
          ingredientId,
          name: PRODUCT,
          sku: 'PV-9',
        },
      })
    })

    afterAll(async () => {
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
      await prisma.system.invoice.deleteMany({
        where: { organizationId, number: { startsWith: 'PROBE-CAT-' } },
      })
      await prisma.system.vendorProduct.deleteMany({ where: { name: PRODUCT } })
      await prisma.system.ingredient.delete({ where: { id: ingredientId } })
      await prisma.system.vendor.delete({ where: { id: vendorId } })
    })

    const confirmInvoice = async (number: string, vendorName: string, rawName: string) => {
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          vendorName,
          items: [{ rawName, quantity: 4, unit: 'kg', unitPrice: 3 }],
        }),
      )
      const id = await upload('invoice', `${number}.json`, 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const res = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      return res.body as { status: string; unmapped: number }
    }

    test('the name the vendor prints reaches the ingredient it stands for', async () => {
      const before = Number(
        (await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ingredientId } })).onHand,
      )
      const applied = await confirmInvoice('PROBE-CAT-1', 'Probe Vendor Catalogue', PRODUCT)
      expect(applied.status).toBe('confirmed')
      const after = await prisma.system.ingredient.findUniqueOrThrow({
        where: { id: ingredientId },
      })
      expect(Number(after.onHand)).toBeCloseTo(before + 4, 3)
    })

    test('a code and a name that read as two ingredients wait for the reviewer to choose, and the choice is received', async () => {
      const other = await prisma.system.ingredient.create({
        data: {
          organizationId,
          name: 'Probe Catalogue Decoy',
          unit: 'kg',
          costPerUnit: 3,
        },
      })
      await prisma.system.vendorProduct.create({
        data: {
          organizationId,
          vendorId,
          ingredientId: other.id,
          name: 'ZZ DECOY NAME',
          sku: 'ZZ-999',
        },
      })
      const before = Number(
        (await prisma.system.ingredient.findUniqueOrThrow({ where: { id: ingredientId } })).onHand,
      )

      const number = 'PROBE-CAT-3'
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          vendorName: 'Probe Vendor Catalogue',
          items: [{ rawName: 'ZZ DECOY NAME', sku: 'PV-9', quantity: 4, unit: 'kg', unitPrice: 3 }],
        }),
      )
      const id = await upload('invoice', `${number}.json`, 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      const refused = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(400)
      expect((refused.body as { error: { code: string; message: string } }).error).toMatchObject({
        code: 'MATCH_CONFLICT',
        message: expect.stringContaining('Probe Catalogue Decoy'),
      })
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ acceptedMatches: [{ line: 0, ingredientId }] })
        .expect(201)

      const decoy = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: other.id } })
      const target = await prisma.system.ingredient.findUniqueOrThrow({
        where: { id: ingredientId },
      })
      expect(Number(decoy.onHand)).toBe(0)
      expect(Number(target.onHand)).toBeCloseTo(before + 4, 3)

      await prisma.system.vendorProduct.deleteMany({ where: { name: 'ZZ DECOY NAME' } })
      await prisma.system.ingredient.delete({ where: { id: other.id } })
    })

    test('a name mapped while reviewing belongs to the vendor that wrote it', async () => {
      const WORDING = 'PV BOUND WORDING'
      const number = 'PROBE-CAT-6'
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          vendorName: 'Probe Vendor Catalogue',
          items: [{ rawName: WORDING, quantity: 2, unit: 'kg', unitPrice: 3 }],
        }),
      )
      const id = await upload('invoice', `${number}.json`, 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')

      await request(http)
        .post(`/api/documents/${id}/map`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ rawName: WORDING, ingredientId })
        .expect(201)

      const bound = await prisma.system.vendorProduct.findFirst({
        where: { organizationId, vendorId, name: WORDING },
      })
      expect(bound?.ingredientId).toBe(ingredientId)
      const loose = await prisma.system.ingredientAlias.findFirst({
        where: { organizationId, rawName: WORDING },
      })
      expect(loose).toBeNull()

      const applied = await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      expect((applied.body as { status: string }).status).toBe('confirmed')

      const elsewhere = await confirmInvoice('PROBE-CAT-7', otherVendorName, WORDING)
      expect(elsewhere.status).toBe('partially_processed')

      await prisma.system.vendorProduct.deleteMany({ where: { name: WORDING } })
    })

    test('parking two lines that print one code leaves that code on one product', async () => {
      const body = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: 'PROBE-CAT-5',
          vendorName: 'Probe Vendor Catalogue',
          items: [
            { rawName: 'Probe Dup One', sku: 'DUP-1', quantity: 1, unit: 'kg', unitPrice: 1 },
            { rawName: 'Probe Dup Two', sku: 'DUP-1', quantity: 1, unit: 'kg', unitPrice: 1 },
          ],
        }),
      )
      const id = await upload('invoice', 'PROBE-CAT-5.json', 'application/json', body)
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)

      const coded = await prisma.system.vendorProduct.findMany({
        where: { organizationId, vendorId, sku: 'DUP-1' },
      })
      expect(coded).toHaveLength(1)
      const parked = await prisma.system.vendorProduct.findMany({
        where: { organizationId, vendorId, name: { startsWith: 'Probe Dup' } },
      })
      expect(parked).toHaveLength(2)
    })

    test('a product taken off the catalogue still reads a document that names it', async () => {
      await prisma.system.vendorProduct.updateMany({
        where: { organizationId, vendorId, name: PRODUCT },
        data: { isActive: false },
      })
      try {
        const applied = await confirmInvoice('PROBE-CAT-4', 'Probe Vendor Catalogue', PRODUCT)
        expect(applied.status).toBe('confirmed')
      } finally {
        await prisma.system.vendorProduct.updateMany({
          where: { organizationId, vendorId, name: PRODUCT },
          data: { isActive: true },
        })
      }
    })

    test('the same name from another vendor reaches nothing and is parked under that vendor', async () => {
      const applied = await confirmInvoice('PROBE-CAT-2', otherVendorName, PRODUCT)
      expect(applied.status).toBe('partially_processed')
      expect(applied.unmapped).toBe(1)

      const parked = await prisma.system.vendorProduct.findFirstOrThrow({
        where: { organizationId, name: PRODUCT, vendor: { name: otherVendorName } },
      })
      expect(parked.ingredientId).toBeNull()
    })
  })
  describe('a workbook of many recipes does not hide the documents still waiting', () => {
    const prefix = `e2e-many-${Date.now()}`
    const waiting: string[] = []

    beforeAll(async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const base = {
        organizationId: org.id,
        locationId,
        type: 'recipe' as const,
        mimeType: 'text/plain',
        size: 1,
      }
      const start = Date.now() - 1_000_000
      for (let i = 0; i < 3; i++) {
        const doc = await prisma.system.document.create({
          data: {
            ...base,
            fileKey: `${prefix}/book`,
            fileName: 'book.xlsx',
            status: 'requires_review',
            createdAt: new Date(start + i),
          },
        })
        waiting.push(doc.id)
      }
      await prisma.system.document.createMany({
        data: Array.from({ length: 201 }, (_, i) => ({
          ...base,
          fileKey: `${prefix}/done-${i}`,
          fileName: `done-${i}.xlsx`,
          status: 'confirmed' as const,
          createdAt: new Date(start + 1000 + i),
        })),
      })
    })

    afterAll(async () => {
      await prisma.system.document.deleteMany({ where: { fileKey: { startsWith: prefix } } })
    })

    test('every document still waiting for review is one filter away, numbered within its whole file', async () => {
      const res = await request(http)
        .get('/api/documents?status=requires_review&limit=200')
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const rows = (
        res.body as {
          data: {
            id: string
            status: string
            part: { index: number; of: number; group: string } | null
          }[]
        }
      ).data
      expect(rows.every((d) => d.status === 'requires_review')).toBe(true)
      const listed = rows.filter((d) => waiting.includes(d.id))
      expect(new Set(listed.map((d) => d.part?.group))).toEqual(new Set([waiting[0]]))
      expect(listed.map((d) => d.part && { index: d.part.index, of: d.part.of })).toEqual([
        { index: 3, of: 3 },
        { index: 2, of: 3 },
        { index: 1, of: 3 },
      ])
    })

    test('the finished documents are all counted and read a page at a time', async () => {
      const first = await request(http)
        .get('/api/documents?status=confirmed')
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const page = first.body as { data: unknown[]; pagination: { total: number } }
      expect(page.data).toHaveLength(50)
      expect(page.pagination.total).toBeGreaterThanOrEqual(201)
      const summary = await request(http)
        .get('/api/documents/summary')
        .set('Cookie', goldenForkCookie)
        .expect(200)
      expect(summary.body.requires_review).toBeGreaterThanOrEqual(3)
      expect(summary.body.confirmed).toBe(page.pagination.total)
    })
  })
  describe('one part a model could not read does not take the rest of the file with it', () => {
    let fileKey = ''

    afterAll(async () => {
      if (fileKey) await prisma.system.document.deleteMany({ where: { fileKey } })
    })

    test('a line naming nothing and a name too long are fitted, and an unreadable part fails alone', async () => {
      const stamp = Date.now()
      const long = `E2E Fitted ${stamp} ${'and a very long description '.repeat(8)}`
      const body = Buffer.from(
        JSON.stringify([
          {
            kind: 'recipe',
            name: `E2E Whole ${stamp}`,
            items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg' }],
          },
          {
            kind: 'recipe',
            name: long,
            yieldQty: 2,
            yieldUnit: 'a batch of about two litres',
            items: [
              { rawName: '', quantity: 1, unit: 'g' },
              { rawName: 'Unsalted Butter', quantity: 50, unit: 'g' },
            ],
          },
          { kind: 'recipe', name: `E2E Broken ${stamp}`, items: 'see the attached sheet' },
        ]),
      )
      const id = await upload('recipe', `fitted-${stamp}.json`, 'application/json', body)
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      fileKey = (await prisma.system.document.findUniqueOrThrow({ where: { id } })).fileKey
      let parts: { id: string; status: string; fileName: string; error: string | null }[] = []
      for (let i = 0; i < 40 && parts.length < 3; i++) {
        parts = await prisma.system.document.findMany({
          where: { fileKey },
          select: { id: true, status: true, fileName: true, error: true },
          orderBy: { fileName: 'asc' },
        })
        if (parts.length < 3) await new Promise((r) => setTimeout(r, 250))
      }
      expect(parts.map((p) => p.status).sort()).toEqual([
        'failed',
        'requires_review',
        'requires_review',
      ])
      const failed = parts.find((p) => p.status === 'failed')!
      expect(failed.fileName).toMatch(/\(3\/3\)$/)
      expect(failed.error).toMatch(/could not be read: items/)
      const again = await request(http)
        .post(`/api/documents/${failed.id}/retry`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(409)
      expect((again.body as { error: { code: string } }).error.code).toBe(
        'DOCUMENT_PART_NOT_RETRIED',
      )

      const stored = await prisma.system.extraction.findMany({ where: { document: { fileKey } } })
      const second = stored
        .map((e) => e.payload as { name: string; yieldUnit?: string; items: unknown[] })
        .find((p) => p.name.startsWith(`E2E Fitted ${stamp}`))!
      expect(second.name.length).toBeLessThanOrEqual(120)
      expect(second.yieldUnit).toBeUndefined()
      expect(second.items).toHaveLength(1)
    })
  })

  describe('a file from a real kitchen is read as the kitchen wrote it', () => {
    const fileKeys: string[] = []
    const stamp = Date.now()

    afterAll(async () => {
      const recipes = await prisma.system.recipe.findMany({
        where: { name: { contains: `E2E Kitchen ${stamp}` } },
        select: { id: true },
      })
      const ids = recipes.map((r) => r.id)
      await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: { in: ids } } })
      await prisma.system.recipeComponent.deleteMany({
        where: { OR: [{ parentId: { in: ids } }, { componentId: { in: ids } }] },
      })
      await prisma.system.recipe.deleteMany({ where: { id: { in: ids } } })
      await prisma.system.ingredient.deleteMany({
        where: { name: { contains: `E2E Kitchen ${stamp}` } },
      })
      await prisma.system.document.deleteMany({ where: { fileKey: { in: fileKeys } } })
    })

    const uploaded = async (type: string, name: string, payloads: unknown[]) => {
      const id = await upload(type, name, 'application/json', Buffer.from(JSON.stringify(payloads)))
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      fileKeys.push(fileKey)
      for (let i = 0; i < 40; i++) {
        const parts = await prisma.system.document.findMany({
          where: { fileKey },
          include: { extractions: { take: 1, orderBy: { createdAt: 'desc' } } },
        })
        if (parts.length >= payloads.length || i === 39)
          return new Map(
            parts.map((d) => [(d.extractions[0]?.payload as { name?: string })?.name ?? '', d.id]),
          )
        await new Promise((r) => setTimeout(r, 250))
      }
      return new Map<string, string>()
    }
    const confirm = (id: string, createNames: object[] = []) =>
      request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ createNames })

    test('a recipe confirmed alone waits for a recipe of its file instead of buying it as an ingredient', async () => {
      const shared = `E2E Kitchen ${stamp} Compound Butter`
      const docs = await uploaded('recipe', `kitchen-${stamp}.json`, [
        {
          kind: 'recipe',
          name: `E2E Kitchen ${stamp} Pilaf`,
          items: [{ rawName: shared, quantity: 2, unit: 'tbsp' }],
        },
        {
          kind: 'recipe',
          name: `E2E Kitchen ${stamp} Corn`,
          items: [{ rawName: shared, quantity: 1, unit: 'tbsp' }],
        },
        {
          kind: 'recipe',
          name: shared,
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg' }],
        },
      ])
      const res = await confirm(docs.get(`E2E Kitchen ${stamp} Pilaf`)!, [
        { name: shared, unit: 'kg' },
      ]).expect(400)
      expect((res.body as { error: { code: string } }).error.code).toBe(
        'RECIPE_COMPONENTS_UNCONFIRMED',
      )
      expect(await prisma.system.ingredient.count({ where: { name: shared } })).toBe(0)
    })

    test('a line naming a catalogue ingredient in the singular or with how it is cut reaches it', async () => {
      const before = await prisma.system.ingredient.count()
      const name = `E2E Kitchen ${stamp} Omelette`
      const docs = await uploaded('recipe', `eggs-${stamp}.json`, [
        { kind: 'recipe', name, items: [{ rawName: 'Egg, whole', quantity: 2, unit: 'ea' }] },
      ])
      await confirm(docs.get(name)!).expect(201)
      expect(await prisma.system.ingredient.count()).toBe(before)
      const lines = await prisma.system.recipeIngredient.findMany({
        where: { recipe: { name } },
        include: { ingredient: { select: { name: true } } },
      })
      expect(lines.map((l) => l.ingredient.name)).toEqual(['Eggs'])
    })

    test('a document with nothing read on it is not recorded as confirmed', async () => {
      const id = await upload(
        'sales',
        `empty-${stamp}.json`,
        'application/json',
        Buffer.from(JSON.stringify({ kind: 'sales', date: '2026-10-01', items: [] })),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      fileKeys.push((await prisma.system.document.findUniqueOrThrow({ where: { id } })).fileKey)
      const res = await confirm(id).expect(400)
      expect((res.body as { error: { code: string } }).error.code).toBe('DOCUMENT_EMPTY')
      expect((await prisma.system.document.findUniqueOrThrow({ where: { id } })).status).toBe(
        'requires_review',
      )
    })

    test('a price far from what the location pays is pointed out before it is confirmed', async () => {
      const id = await upload(
        'invoice',
        `jump-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'invoice',
            number: `E2E-JUMP-${stamp}`,
            items: [
              { rawName: 'Unsalted Butter', quantity: 2, unit: 'kg', unitPrice: 20230450 },
              { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.4 },
            ],
          }),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      fileKeys.push((await prisma.system.document.findUniqueOrThrow({ where: { id } })).fileKey)
      const res = await request(http)
        .get(`/api/documents/${id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      const jumps = (
        res.body as { priceJumps: { rawName: string; stated: number; now: number; unit: string }[] }
      ).priceJumps
      expect(jumps.map((j) => j.rawName)).toEqual(['Unsalted Butter'])
      expect(jumps[0]).toMatchObject({ stated: 20230450, unit: 'kg' })
      expect(jumps[0].now).toBeGreaterThan(0)
    })
  })

  describe('the review says what would stop a confirm, line by line, before it is pressed', () => {
    const fileKeys: string[] = []
    const stamp = Date.now()
    type Issue = {
      severity: string
      code: string
      message: string
      part?: number | null
      line?: number
      field?: string
      carry?: {
        ingredientId: string | null
        name: string
        unit: string
        base: string
        known: boolean
      }
    }

    afterAll(async () => {
      await prisma.system.ingredientAlias.deleteMany({
        where: { rawName: { contains: `E2E Check ${stamp}` } },
      })
      await prisma.system.document.deleteMany({ where: { fileKey: { in: fileKeys } } })
    })

    const uploaded = async (type: string, payload: unknown) => {
      const id = await upload(
        type,
        `check-${type}-${stamp}-${fileKeys.length}.json`,
        'application/json',
        Buffer.from(JSON.stringify(payload)),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      fileKeys.push((await prisma.system.document.findUniqueOrThrow({ where: { id } })).fileKey)
      return id
    }
    const check = async (id: string, body: object = {}) =>
      (
        (
          await request(http)
            .post(`/api/documents/${id}/check`)
            .set('Cookie', goldenForkCookie)
            .set('X-Location-Id', locationId)
            .send(body)
            .expect(200)
        ).body as { issues: Issue[] }
      ).issues

    test('each problem of a recipe is named on its own line and field as a warning, and nothing is written', async () => {
      const unknown = `E2E Check ${stamp} Saffron`
      const recipe = {
        kind: 'recipe',
        name: `E2E Check ${stamp} Paella`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'a handful' },
          { rawName: unknown, quantity: 1, unit: 'g' },
          { rawName: 'Unsalted Butter', quantity: 2, unit: 'cup' },
          { rawName: 'Eggs', quantity: 0, unit: 'ea' },
        ],
      }
      const id = await uploaded('recipe', recipe)
      const aliases = await prisma.system.ingredientAlias.count()
      const issues = await check(id)
      expect(
        issues.map(({ severity, code, part, line, field }) => ({
          severity,
          code,
          part,
          line,
          field,
        })),
      ).toEqual([
        { severity: 'warning', code: 'UNIT_NOT_A_UNIT', part: null, line: 0, field: 'unit' },
        { severity: 'warning', code: 'UNIT_NOT_CARRIED', part: null, line: 2, field: 'unit' },
        { severity: 'warning', code: 'INGREDIENT_ADDED', part: null, line: 1, field: 'rawName' },
        { severity: 'warning', code: 'QUANTITY_MISSING', part: null, line: 3, field: 'quantity' },
      ])
      expect(issues[1].message).toBe(
        'Unsalted Butter is counted in kg and has no "cup"; add how much one "cup" is in kg; until then it is kept with no quantity and adds nothing to the cost until it is set',
      )
      expect(await prisma.system.ingredientAlias.count()).toBe(aliases)
      expect((await prisma.system.document.findUniqueOrThrow({ where: { id } })).status).toBe(
        'requires_review',
      )
    })

    test('the values being edited are checked, and a recipe the check passes is confirmed', async () => {
      const name = `E2E Check ${stamp} Shortbread`
      const id = await uploaded('recipe', {
        kind: 'recipe',
        name,
        items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'a handful' }],
      })
      expect((await check(id)).map((i) => i.code)).toEqual(['UNIT_NOT_A_UNIT'])
      const fixed = {
        kind: 'recipe',
        name,
        items: [{ rawName: 'Unsalted Butter', quantity: 200, unit: 'g' }],
      }
      expect(await check(id, { payload: fixed })).toEqual([])
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ payload: fixed })
        .expect(201)
      const made = await prisma.system.recipe.findFirstOrThrow({ where: { name } })
      await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
      await prisma.system.recipe.delete({ where: { id: made.id } })
    })

    test('a new ingredient written in two kinds of unit is pointed at before the confirm', async () => {
      const onion = `E2E Check ${stamp} Onion`
      const id = await uploaded('recipe', {
        kind: 'recipe',
        name: `E2E Check ${stamp} Soup`,
        subRecipes: [],
        items: [
          { rawName: onion, quantity: 2, unit: 'cup' },
          { rawName: `${onion}, diced`, quantity: 1, unit: 'lb' },
        ],
      })
      const issues = await check(id, { createNames: [{ name: onion, unit: 'l' }] })
      expect(issues).toEqual([
        {
          severity: 'warning',
          code: 'UNIT_NOT_CONVERTIBLE',
          part: null,
          line: 1,
          field: 'unit',
          message: `${onion} is new and will be counted in l, and lb does not convert to it; it is kept with no quantity and adds nothing to the cost until it is set, or choose another unit for it`,
        },
        {
          severity: 'warning',
          code: 'INGREDIENT_ADDED',
          part: null,
          line: 0,
          field: 'rawName',
          message: `${onion} is not in the catalogue and will be added, counted in l, without a price yet`,
        },
      ])
    })

    test('a recipe of the same file is named as waiting, and a sub-recipe problem names its part', async () => {
      const butter = `E2E Check ${stamp} Herb Butter`
      const ids = await Promise.all([
        uploaded('recipe', [
          {
            kind: 'recipe',
            name: `E2E Check ${stamp} Steak`,
            items: [{ rawName: butter, quantity: 1, unit: 'tbsp' }],
            subRecipes: [
              {
                name: `E2E Check ${stamp} Jus`,
                items: [{ rawName: 'Eggs', quantity: 1, unit: 'a handful' }],
              },
            ],
          },
          {
            kind: 'recipe',
            name: `E2E Check ${stamp} Fish`,
            items: [{ rawName: butter, quantity: 1, unit: 'tbsp' }],
          },
          {
            kind: 'recipe',
            name: butter,
            items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg' }],
          },
        ]),
      ])
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id: ids[0] } })
      let steak: string | undefined
      for (let i = 0; i < 40 && !steak; i++) {
        const parts = await prisma.system.document.findMany({
          where: { fileKey },
          include: { extractions: { take: 1, orderBy: { createdAt: 'desc' } } },
        })
        steak = parts.find(
          (d) =>
            (d.extractions[0]?.payload as { name?: string })?.name === `E2E Check ${stamp} Steak`,
        )?.id
        if (!steak) await new Promise((r) => setTimeout(r, 250))
      }
      const issues = await check(steak!)
      expect(issues.map(({ code, part, line, field }) => ({ code, part, line, field }))).toEqual([
        { code: 'RECIPE_COMPONENTS_UNCONFIRMED', part: null, line: 0, field: 'rawName' },
        { code: 'UNIT_NOT_A_UNIT', part: 0, line: 0, field: 'unit' },
        { code: 'QUANTITY_MISSING', part: null, line: 1, field: 'quantity' },
      ])
    })

    test('a line to fry is kept with no cost until its unit is added to the ingredient, then it is costed', async () => {
      const name = `E2E Check ${stamp} Fried Eggs`
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organizationId: org.id, name: 'Unsalted Butter' },
      })
      const recipe = {
        kind: 'recipe',
        name,
        items: [
          { rawName: 'Eggs', quantity: 2, unit: 'large' },
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'to fry' },
        ],
      }
      const id = await uploaded('recipe', recipe)
      const confirm = () =>
        request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
      try {
        expect(await check(id)).toEqual([
          {
            severity: 'warning',
            code: 'UNIT_NOT_CARRIED',
            message:
              '"to fry": kept with no quantity, so it adds nothing to the cost; to cost it, add how much one "to fry" is in kg',
            part: null,
            line: 1,
            field: 'unit',
            carry: {
              ingredientId: butter.id,
              name: 'Unsalted Butter',
              unit: 'to fry',
              base: 'kg',
              known: false,
            },
          },
        ])
        const saved = await request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({
            units: ['to fry'],
            conversions: [{ ingredientId: butter.id, fromUnit: 'to fry', factor: 0.05 }],
          })
          .expect(201)
        expect(saved.body).toEqual({ added: 0, recorded: 1, units: 1 })
        expect(await check(id)).toEqual([])
        await confirm().expect(201)
        const made = await prisma.system.recipe.findFirstOrThrow({
          where: { name },
          include: { ingredients: { orderBy: { order: 'asc' }, include: { ingredient: true } } },
        })
        try {
          expect(
            made.ingredients.map((l) => ({
              name: l.ingredient.name,
              quantity: Number(l.quantity),
              unit: l.unit,
              prep: l.prepNote,
            })),
          ).toEqual([
            { name: 'Eggs', quantity: 2, unit: 'ea', prep: 'large' },
            { name: 'Unsalted Butter', quantity: 1, unit: 'to fry', prep: null },
          ])
        } finally {
          await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
          await prisma.system.recipe.delete({ where: { id: made.id } })
        }
      } finally {
        await prisma.system.unitConversion.deleteMany({
          where: { ingredientId: butter.id, fromUnit: 'to fry' },
        })
        await prisma.system.measurementUnit.deleteMany({
          where: { organizationId: org.id, code: 'to fry' },
        })
      }
    })

    test('lines to taste, to fry, to garnish and an optional one nobody stocks do not hold the confirm', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const [fish, salt, oil] = await Promise.all(
        [
          ['Kanpachi', 'kg', 40],
          ['Sea Salt', 'kg', 2],
          ['Cashew Oil', 'l', 12],
        ].map(([word, unit, costPerUnit]) =>
          prisma.system.ingredient.create({
            data: {
              organizationId: org.id,
              name: `E2E Check ${stamp} ${word}`,
              unit: unit as string,
              costPerUnit: costPerUnit as number,
            },
          }),
        ),
      )
      const salad = `E2E Check ${stamp} Cucumber Salad`
      const name = `E2E Check ${stamp} Kanpachi Tartare`
      try {
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [
            { rawName: fish.name, quantity: 0.2, unit: 'kg' },
            { rawName: salt.name, quantity: null, unit: '', note: 'to taste' },
            { rawName: oil.name, quantity: 0, unit: 'to fry' },
            { rawName: fish.name, quantity: 0, unit: 'garnish' },
            { rawName: salad, quantity: 0, unit: 'optional' },
          ],
        })
        const issues = await check(id)
        expect(issues.every((i) => i.severity === 'warning')).toBe(true)
        expect(issues.map(({ code, line }) => ({ code, line }))).toEqual([
          { code: 'UNIT_NOT_CARRIED', line: 1 },
          { code: 'UNIT_NOT_CARRIED', line: 2 },
          { code: 'UNIT_NOT_CARRIED', line: 3 },
          { code: 'LINE_LEFT_OUT', line: 4 },
        ])
        expect(issues[3].message).toBe(
          `${salad} (optional) is not in the catalogue and has no quantity, so it is left out of the recipe; map it, or tick it under New ingredients, to keep it`,
        )
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
        const made = await prisma.system.recipe.findFirstOrThrow({
          where: { name },
          include: { ingredients: { orderBy: { order: 'asc' } } },
        })
        expect(
          made.ingredients.map((l) => ({
            ingredientId: l.ingredientId,
            quantity: Number(l.quantity),
            unit: l.unit,
          })),
        ).toEqual([
          { ingredientId: fish.id, quantity: 0.2, unit: 'kg' },
          { ingredientId: salt.id, quantity: 0, unit: 'kg' },
          { ingredientId: oil.id, quantity: 0, unit: 'l' },
          { ingredientId: fish.id, quantity: 0, unit: 'kg' },
        ])
        expect(Number(made.totalCost)).toBeCloseTo(8, 3)
        expect(await prisma.system.ingredient.count({ where: { name: salad } })).toBe(0)
      } finally {
        const made = await prisma.system.recipe.findFirst({ where: { name } })
        if (made) {
          await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
          await prisma.system.recipe.delete({ where: { id: made.id } })
        }
        await prisma.system.ingredient.deleteMany({
          where: { id: { in: [fish.id, salt.id, oil.id] } },
        })
      }
    })

    test('a line in a unit of the organization is costed through the conversion its ingredient keeps, and held without one', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const [pepper, salt] = await Promise.all(
        ['Pepper', 'Salt'].map((word) =>
          prisma.system.ingredient.create({
            data: {
              organizationId: org.id,
              name: `E2E Check ${stamp} ${word}`,
              unit: 'kg',
              costPerUnit: 20,
            },
          }),
        ),
      )
      await prisma.system.unitConversion.create({
        data: {
          organizationId: org.id,
          ingredientId: pepper.id,
          fromUnit: 'to taste',
          toUnit: 'kg',
          factor: 0.05,
        },
      })
      const name = `E2E Check ${stamp} Peppered Steak`
      try {
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [
            { rawName: pepper.name, quantity: null, unit: '', note: 'to taste' },
            { rawName: salt.name, quantity: null, unit: '', note: 'to taste' },
          ],
        })
        expect(await check(id)).toEqual([
          expect.objectContaining({
            severity: 'warning',
            code: 'UNIT_NOT_CARRIED',
            line: 1,
            field: 'unit',
            carry: {
              ingredientId: salt.id,
              name: salt.name,
              unit: 'to taste',
              base: 'kg',
              known: true,
            },
          }),
        ])
        const detail = await request(http)
          .get(`/api/documents/${id}`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect((detail.body as { unconverted: unknown[] }).unconverted).toEqual([
          expect.objectContaining({ rawName: salt.name, from: 'to taste', to: 'kg' }),
        ])
        expect(
          (
            detail.body as { extraction: { items: { quantity: number; unit: string }[] } }
          ).extraction.items.map(({ quantity, unit }) => ({ quantity, unit })),
        ).toEqual([
          { quantity: 1, unit: 'to taste' },
          { quantity: 0, unit: 'to taste' },
        ])
        await prisma.system.unitConversion.create({
          data: {
            organizationId: org.id,
            ingredientId: salt.id,
            fromUnit: 'to taste',
            toUnit: 'kg',
            factor: 0.05,
          },
        })
        expect(await check(id)).toEqual([])
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
        const made = await prisma.system.recipe.findFirstOrThrow({
          where: { name },
          include: { ingredients: { orderBy: { order: 'asc' } } },
        })
        expect(
          made.ingredients.map((l) => ({ quantity: Number(l.quantity), unit: l.unit })),
        ).toEqual([
          { quantity: 1, unit: 'to taste' },
          { quantity: 1, unit: 'to taste' },
        ])
        expect(Number(made.totalCost)).toBeCloseTo(2, 3)
      } finally {
        const made = await prisma.system.recipe.findFirst({ where: { name } })
        if (made) {
          await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
          await prisma.system.recipe.delete({ where: { id: made.id } })
        }
        await prisma.system.unitConversion.deleteMany({ where: { ingredientId: pepper.id } })
        await prisma.system.ingredient.deleteMany({ where: { id: { in: [pepper.id, salt.id] } } })
      }
    })

    test('a new ingredient is not counted in a unit of the organization, and its line is kept as written', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const code = `scoop ${stamp}`
      const unit = await prisma.system.measurementUnit.create({
        data: { organizationId: org.id, code, label: code },
      })
      const fresh = `E2E Check ${stamp} Sorbet Base`
      try {
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name: `E2E Check ${stamp} Sorbet`,
          items: [{ rawName: fresh, quantity: 2, unit: code }],
        })
        expect(await check(id, { createNames: [{ name: fresh, unit: 'kg' }] })).toEqual([
          expect.objectContaining({ code: 'UNIT_NOT_A_UNIT', line: 0, field: 'unit' }),
          expect.objectContaining({ code: 'INGREDIENT_ADDED', line: 0 }),
        ])
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ createNames: [{ name: fresh, unit: 'kg' }] })
          .expect(201)
        const added = await prisma.system.ingredient.findFirstOrThrow({ where: { name: fresh } })
        expect(added.unit).toBe('kg')
        const line = await prisma.system.recipeIngredient.findFirstOrThrow({
          where: { ingredientId: added.id },
        })
        expect({
          quantity: Number(line.quantity),
          unit: line.unit,
          prepNote: line.prepNote,
        }).toEqual({ quantity: 0, unit: 'kg', prepNote: `as written: 2 ${code}` })
      } finally {
        const made = await prisma.system.recipe.findFirst({
          where: { name: `E2E Check ${stamp} Sorbet` },
        })
        if (made) await prisma.system.recipe.delete({ where: { id: made.id } })
        await prisma.system.ingredient.deleteMany({ where: { name: fresh } })
        await prisma.system.measurementUnit.delete({ where: { id: unit.id } })
      }
    })

    test('a phrase no unit answers to is offered as a unit, and once confirmed the line is costed', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const broth = await prisma.system.ingredient.create({
        data: {
          organizationId: org.id,
          name: `E2E Check ${stamp} Broth`,
          unit: 'l',
          costPerUnit: 20,
        },
      })
      const name = `E2E Check ${stamp} Ladled Soup`
      try {
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [
            { rawName: broth.name, quantity: 2, unit: 'ladles' },
            { rawName: broth.name, quantity: 1, unit: 'chilled' },
          ],
        })
        const offered = await request(http)
          .get(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect((offered.body as { ingredients: unknown[] }).ingredients).toEqual([
          expect.objectContaining({
            ingredientId: broth.id,
            units: [{ unit: 'ladle', dimension: null, lines: 1, reaches: false, known: false }],
          }),
        ])

        const saved = await request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({
            units: ['ladle'],
            conversions: [{ ingredientId: broth.id, fromUnit: 'ladle', factor: 0.1 }],
          })
          .expect(201)
        expect(saved.body).toEqual({ added: 0, recorded: 1, units: 1 })

        expect((await check(id)).filter((i) => i.severity === 'error')).toEqual([])
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
        const made = await prisma.system.recipe.findFirstOrThrow({
          where: { name },
          include: { ingredients: { orderBy: { order: 'asc' } } },
        })
        expect(made.ingredients.map((l) => [Number(l.quantity), l.unit])).toEqual([
          [2, 'ladle'],
          [0, 'l'],
        ])
        expect(Number(made.totalCost)).toBeCloseTo(4, 3)
      } finally {
        const made = await prisma.system.recipe.findFirst({ where: { name } })
        if (made) {
          await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
          await prisma.system.recipe.delete({ where: { id: made.id } })
        }
        await prisma.system.unitConversion.deleteMany({ where: { ingredientId: broth.id } })
        await prisma.system.ingredient.delete({ where: { id: broth.id } })
        await prisma.system.measurementUnit.deleteMany({
          where: { organizationId: org.id, code: 'ladle' },
        })
      }
    })

    describe('a unit an ingredient does not carry', () => {
      const created: { recipes: string[]; ingredients: string[]; units: string[] } = {
        recipes: [],
        ingredients: [],
        units: [],
      }
      const golden = () =>
        prisma.system.organization.findUniqueOrThrow({ where: { slug: 'golden-fork' } })
      const stocked = async (name: string, unit: string, costPerUnit = 10) => {
        const org = await golden()
        created.ingredients.push(name)
        return prisma.system.ingredient.create({
          data: { organizationId: org.id, name, unit, costPerUnit },
        })
      }
      const confirmOf = (id: string, body: object = {}) =>
        request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send(body)
      const saveUnits = (id: string, body: object, cookie = goldenForkCookie) =>
        request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', cookie)
          .set('X-Location-Id', locationId)
          .send(body)

      afterAll(async () => {
        const org = await golden()
        const made = await prisma.system.recipe.findMany({
          where: { name: { in: created.recipes } },
          select: { id: true },
        })
        const ids = made.map((r) => r.id)
        await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: { in: ids } } })
        await prisma.system.recipe.deleteMany({ where: { id: { in: ids } } })
        await prisma.system.unitConversion.deleteMany({
          where: { ingredient: { name: { in: created.ingredients } } },
        })
        await prisma.system.ingredient.deleteMany({ where: { name: { in: created.ingredients } } })
        await prisma.system.measurementUnit.deleteMany({
          where: { organizationId: org.id, code: { in: created.units } },
        })
      })

      test('an ingredient in l written "to fry" is kept uncosted until one "to fry" is saved on it, and a second file asks nothing', async () => {
        const org = await golden()
        try {
          const oil = await stocked(`E2E Check ${stamp} Cashew Oil`, 'l')
          const first = `E2E Check ${stamp} Fried Cashews`
          const second = `E2E Check ${stamp} Fried Almonds`
          created.recipes.push(first, second)
          created.units.push('to fry')
          const line = { rawName: oil.name, quantity: 1, unit: 'to fry' }
          const one = await uploaded('recipe', { kind: 'recipe', name: first, items: [line] })
          expect(await check(one)).toEqual([
            {
              severity: 'warning',
              code: 'UNIT_NOT_CARRIED',
              message:
                '"to fry": kept with no quantity, so it adds nothing to the cost; to cost it, add how much one "to fry" is in l',
              part: null,
              line: 0,
              field: 'unit',
              carry: {
                ingredientId: oil.id,
                name: oil.name,
                unit: 'to fry',
                base: 'l',
                known: false,
              },
            },
          ])

          await saveUnits(one, {
            units: ['to fry'],
            conversions: [{ ingredientId: oil.id, fromUnit: 'to fry', factor: 0.05 }],
          }).expect(201)
          expect(await check(one)).toEqual([])
          await confirmOf(one).expect(201)
          const made = await prisma.system.recipe.findFirstOrThrow({
            where: { name: first },
            include: { ingredients: true },
          })
          expect(made.ingredients.map((l) => [Number(l.quantity), l.unit])).toEqual([[1, 'to fry']])
          expect(Number(made.totalCost)).toBeCloseTo(0.5, 3)

          const two = await uploaded('recipe', { kind: 'recipe', name: second, items: [line] })
          expect(await check(two)).toEqual([])
          await confirmOf(two).expect(201)
          const again = await prisma.system.recipe.findFirstOrThrow({ where: { name: second } })
          expect(Number(again.totalCost)).toBeCloseTo(0.5, 3)
        } finally {
          await prisma.system.measurementUnit.deleteMany({
            where: { organizationId: org.id, code: 'to fry' },
          })
        }
      })

      test('a line in grams of an ingredient in kg passes, and a line in cups asks for a conversion without holding the confirm', async () => {
        const flour = await stocked(`E2E Check ${stamp} Rye Flour`, 'kg', 4)
        const name = `E2E Check ${stamp} Rye Bread`
        created.recipes.push(name)
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [
            { rawName: flour.name, quantity: 250, unit: 'g' },
            { rawName: flour.name, quantity: 1, unit: 'cup' },
          ],
        })
        expect(await check(id)).toEqual([
          expect.objectContaining({
            severity: 'warning',
            code: 'UNIT_NOT_CARRIED',
            line: 1,
            field: 'unit',
            carry: {
              ingredientId: flour.id,
              name: flour.name,
              unit: 'cup',
              base: 'kg',
              known: true,
            },
          }),
        ])
        await confirmOf(id).expect(201)
      })

      test('a conversion sent without the unit does not add a word unit to the organization', async () => {
        const salt = await stocked(`E2E Check ${stamp} Sear Salt`, 'kg')
        const org = await golden()
        const name = `E2E Check ${stamp} Seared Steak`
        created.recipes.push(name)
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [{ rawName: salt.name, quantity: 1, unit: 'to sear' }],
        })
        await saveUnits(id, {
          conversions: [{ ingredientId: salt.id, fromUnit: 'to sear', factor: 0.01 }],
        }).expect(400)
        expect(
          await prisma.system.measurementUnit.count({
            where: { organizationId: org.id, code: 'to sear' },
          }),
        ).toBe(0)
        expect(await prisma.system.unitConversion.count({ where: { ingredientId: salt.id } })).toBe(
          0,
        )
      })

      test('staff cannot save the conversion, and the line stays held', async () => {
        const oil = await stocked(`E2E Check ${stamp} Staff Oil`, 'l')
        const name = `E2E Check ${stamp} Staff Fry`
        created.recipes.push(name)
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [{ rawName: oil.name, quantity: 1, unit: 'to fry' }],
        })
        await saveUnits(
          id,
          {
            units: ['to fry'],
            conversions: [{ ingredientId: oil.id, fromUnit: 'to fry', factor: 0.05 }],
          },
          staffCookie,
        ).expect(403)
        expect(await prisma.system.unitConversion.count({ where: { ingredientId: oil.id } })).toBe(
          0,
        )
        expect((await check(id)).map((i) => i.code)).toEqual(['UNIT_NOT_CARRIED'])
      })

      test('a new ingredient with no unit chosen for it is counted in ea, and the file is not held', async () => {
        const fresh = `E2E Check ${stamp} Fresh Frying Oil`
        const name = `E2E Check ${stamp} Fresh Fry`
        created.recipes.push(name)
        created.ingredients.push(fresh)
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [{ rawName: fresh, quantity: 1, unit: 'to fry' }],
        })
        const read = (
          await request(http)
            .post(`/api/documents/${id}/check`)
            .set('Cookie', goldenForkCookie)
            .set('X-Location-Id', locationId)
            .send({})
            .expect(200)
        ).body as { newNames: { rawName: string; unit: string | null; units?: string[] }[] }
        expect(read.newNames).toEqual([
          expect.objectContaining({ rawName: fresh, unit: null, units: ['to fry'] }),
        ])
        const blank = await check(id, { createNames: [{ name: fresh, unit: '' }] })
        expect(blank).toEqual([
          expect.objectContaining({
            severity: 'warning',
            code: 'UNIT_NOT_CARRIED',
            line: 0,
            field: 'unit',
            message:
              '"to fry": kept with no quantity, so it adds nothing to the cost; to cost it, add how much one "to fry" is in ea',
            carry: { ingredientId: null, name: fresh, unit: 'to fry', base: 'ea', known: false },
          }),
          expect.objectContaining({ code: 'INGREDIENT_ADDED', severity: 'warning' }),
        ])
        await confirmOf(id, { createNames: [{ name: fresh, unit: '' }] }).expect(201)
        const added = await prisma.system.ingredient.findMany({ where: { name: fresh } })
        expect(added.map((i) => i.unit)).toEqual(['ea'])
      })
    })

    test('a name spaced differently on the paper reads as the ingredient, and is not added twice', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const butter = await prisma.system.ingredient.create({
        data: {
          organizationId: org.id,
          name: `E2E Check ${stamp} Spaced Butter`,
          unit: 'kg',
          costPerUnit: 10,
        },
      })
      const name = `E2E Check ${stamp} Spaced Toast`
      try {
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name,
          items: [
            { rawName: `  e2e check  ${stamp}  SPACED butter `, quantity: 0.1, unit: 'kg' },
            { rawName: `E2E Check ${stamp} Spaced Butter`, quantity: 0.2, unit: 'kg' },
          ],
        })
        expect((await check(id)).filter((i) => i.severity === 'error')).toEqual([])

        const twice = await request(http)
          .post('/api/ingredients')
          .set('Cookie', goldenForkCookie)
          .send({ name: `E2E Check  ${stamp} spaced  butter`, unit: 'kg', costPerUnit: 10 })
          .expect(409)
        expect((twice.body as { error: { code: string } }).error.code).toBe('NAME_TAKEN')

        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
        const made = await prisma.system.recipe.findFirstOrThrow({
          where: { name },
          include: { ingredients: true },
        })
        expect(made.ingredients.map((l) => l.ingredientId)).toEqual([butter.id, butter.id])
      } finally {
        const made = await prisma.system.recipe.findFirst({ where: { name } })
        if (made) {
          await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
          await prisma.system.recipe.delete({ where: { id: made.id } })
        }
        const spacedProbe = {
          organizationId: org.id,
          AND: [
            { name: { contains: `${stamp}`, mode: 'insensitive' as const } },
            { name: { contains: 'spaced', mode: 'insensitive' as const } },
          ],
        }
        await prisma.system.ingredientAlias.deleteMany({
          where: {
            organizationId: org.id,
            AND: [
              { rawName: { contains: `${stamp}`, mode: 'insensitive' } },
              { rawName: { contains: 'spaced', mode: 'insensitive' } },
            ],
          },
        })
        await prisma.system.ingredient.deleteMany({ where: spacedProbe })
      }
    })

    test('the name of a kind of measure is not offered as a unit, nor taken as one', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const broth = await prisma.system.ingredient.create({
        data: {
          organizationId: org.id,
          name: `E2E Check ${stamp} Measured Broth`,
          unit: 'l',
          costPerUnit: 20,
        },
      })
      try {
        const id = await uploaded('recipe', {
          kind: 'recipe',
          name: `E2E Check ${stamp} Measured Soup`,
          items: [
            { rawName: broth.name, quantity: 2, unit: 'Volume' },
            { rawName: broth.name, quantity: 1, unit: 'weight' },
          ],
        })
        const offered = await request(http)
          .get(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect((offered.body as { ingredients: unknown[] }).ingredients).toEqual([])

        const refused = await request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({
            units: ['Volume'],
            conversions: [{ ingredientId: broth.id, fromUnit: 'volume', factor: 1 }],
          })
          .expect(400)
        expect((refused.body as { error: { code: string } }).error.code).toBe('UNIT_NAME_INVALID')
        expect(
          await prisma.system.measurementUnit.count({
            where: { organizationId: org.id, code: { in: ['volume', 'weight'] } },
          }),
        ).toBe(0)
      } finally {
        await prisma.system.unitConversion.deleteMany({ where: { ingredientId: broth.id } })
        await prisma.system.ingredient.delete({ where: { id: broth.id } })
      }
    })

    test('a fraction the paper writes is not pointed out as another amount, a choice still is', async () => {
      const id = await uploaded('recipe', {
        kind: 'recipe',
        name: `E2E Check ${stamp} Fractions`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 0.333, unit: 'kg', quantityText: '⅓' },
          { rawName: 'Unsalted Butter', quantity: 1.333, unit: 'kg', quantityText: '1-1/3' },
          { rawName: 'Unsalted Butter', quantity: 0.5, unit: 'kg', quantityText: '2/4' },
          { rawName: 'Eggs', quantity: 2, unit: 'ea', quantityText: '2-3' },
        ],
      })
      const written = (await check(id)).filter((i) => i.code === 'QUANTITY_AS_WRITTEN')
      expect(written.map((i) => i.line)).toEqual([3])
    })

    test('a quantity the paper writes as a choice is pointed out, and a serving word is kept as a note', async () => {
      const name = `E2E Check ${stamp} Chilled Eggs`
      const id = await uploaded('recipe', {
        kind: 'recipe',
        name,
        items: [
          { rawName: 'Eggs', quantity: 2, unit: 'ea', quantityText: '2 or 4' },
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'chilled' },
        ],
      })
      expect(await check(id)).toEqual([
        {
          severity: 'warning',
          code: 'QUANTITY_UNMEASURED',
          message:
            '"chilled": kept with no quantity, so it adds nothing to the cost; give it a quantity and a unit to cost it',
          part: null,
          line: 1,
          field: 'quantity',
        },
        {
          severity: 'warning',
          code: 'QUANTITY_AS_WRITTEN',
          message: 'The paper writes "2 or 4"; 2 is taken, correct it if another is meant',
          part: null,
          line: 0,
          field: 'quantity',
        },
      ])
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name },
        include: { ingredients: { orderBy: { order: 'asc' }, include: { ingredient: true } } },
      })
      try {
        expect(
          made.ingredients.map((l) => ({
            name: l.ingredient.name,
            quantity: Number(l.quantity),
            prep: l.prepNote,
          })),
        ).toEqual([
          { name: 'Eggs', quantity: 2, prep: null },
          { name: 'Unsalted Butter', quantity: 0, prep: 'chilled' },
        ])
      } finally {
        await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
        await prisma.system.recipe.delete({ where: { id: made.id } })
      }
    })

    test('a new name written only to taste is counted in ea when no unit is chosen, and a new one is counted in the unit chosen', async () => {
      const salt = `E2E Check ${stamp} Smoked Salt`
      const onion = `E2E Check ${stamp} Red Onion`
      const id = await uploaded('recipe', {
        kind: 'recipe',
        name: `E2E Check ${stamp} Salad`,
        items: [
          { rawName: salt, quantity: 1, unit: 'to taste' },
          { rawName: onion, quantity: 1, unit: 'large' },
          { rawName: `${onion}, sliced`, quantity: 1, unit: 'cup' },
        ],
      })
      const issues = await check(id, {
        createNames: [
          { name: salt, unit: '' },
          { name: onion, unit: 'l' },
        ],
      })
      expect(issues.map(({ severity, code, line }) => ({ severity, code, line }))).toEqual([
        { severity: 'warning', code: 'UNIT_NOT_CARRIED', line: 0 },
        { severity: 'warning', code: 'UNIT_NOT_CONVERTIBLE', line: 1 },
        { severity: 'warning', code: 'INGREDIENT_ADDED', line: 0 },
        { severity: 'warning', code: 'INGREDIENT_ADDED', line: 1 },
      ])
      expect(issues[0].carry).toMatchObject({ name: salt, unit: 'to taste', base: 'ea' })
      expect(issues[1].message).toContain(`${onion} is new and will be counted in l`)
    })

    test('a line for frying with no amount is left out unless it is added, never in cups, and a counted line stays each', async () => {
      const cashew = `E2E Check ${stamp} Cashew Oil`
      const peanut = `E2E Check ${stamp} Peanut Oil`
      const quail = `E2E Check ${stamp} Quail Eggs`
      const name = `E2E Check ${stamp} Fried Tofu`
      const id = await uploaded('recipe', {
        kind: 'recipe',
        name,
        items: [
          { rawName: cashew, quantity: null, unit: 'cup', note: 'for frying' },
          { rawName: `${peanut}, for frying`, quantity: 0, unit: 'cup' },
          { rawName: 'Unsalted Butter', quantity: 0.1, unit: 'kg' },
          { rawName: quail, quantity: 2, unit: 'large' },
        ],
      })
      const send = (path: string, body: object) =>
        request(http)
          .post(`/api/documents/${id}/${path}`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send(body)
      try {
        const detail = await request(http)
          .get(`/api/documents/${id}`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect(
          (
            detail.body as {
              extraction: { items: { rawName: string; quantity: number; unit: string }[] }
            }
          ).extraction.items
            .slice(0, 3)
            .map(({ rawName, quantity, unit }) => ({ rawName, quantity, unit })),
        ).toEqual([
          { rawName: cashew, quantity: 0, unit: 'for frying' },
          { rawName: `${peanut}, for frying`, quantity: 0, unit: '' },
          { rawName: 'Unsalted Butter', quantity: 0.1, unit: 'kg' },
        ])
        const first = (await send('check', {}).expect(200)).body as {
          issues: Issue[]
          newNames: { rawName: string; name: string; unit: string | null; units?: string[] }[]
        }
        expect(
          first.newNames.map(({ rawName, name, unit, units }) => ({ rawName, name, unit, units })),
        ).toEqual([
          { rawName: cashew, name: cashew, unit: null, units: ['for frying'] },
          { rawName: `${peanut}, for frying`, name: peanut, unit: null, units: ['for frying'] },
          { rawName: quail, name: quail, unit: null, units: ['ea'] },
        ])
        expect(first.issues.filter((i) => i.severity === 'error')).toEqual([])
        expect(
          first.issues.filter((i) => i.code === 'INGREDIENT_ADDED').map((i) => i.line),
        ).toEqual([3])
        expect(
          first.issues
            .filter((i) => i.code === 'LINE_LEFT_OUT')
            .map(({ severity, line }) => ({ severity, line })),
        ).toEqual([
          { severity: 'warning', line: 0 },
          { severity: 'warning', line: 1 },
        ])

        const createNames = [
          { name: cashew, unit: 'l' },
          { name: `${peanut}, for frying`, unit: 'l' },
          { name: quail, unit: 'ea' },
        ]
        expect(
          ((await send('check', { createNames }).expect(200)).body as { issues: Issue[] }).issues
            .filter((i) => i.severity === 'error')
            .map((i) => i.code),
        ).toEqual([])

        await send('file-units', {
          ingredients: [
            { name: cashew, unit: 'l' },
            { name: peanut, unit: 'l' },
          ],
          units: ['for frying'],
          conversions: [
            { name: cashew, fromUnit: 'for frying', factor: 0.05 },
            { name: peanut, fromUnit: 'for frying', factor: 0.05 },
          ],
        }).expect(201)
        await send('confirm', { createNames }).expect(201)
        const added = await prisma.system.ingredient.findMany({
          where: { name: { in: [cashew, peanut, `${peanut}, for frying`, quail] } },
          orderBy: { name: 'asc' },
        })
        expect(added.map((i) => [i.name, i.unit])).toEqual([
          [cashew, 'l'],
          [peanut, 'l'],
          [quail, 'ea'],
        ])
        const made = await prisma.system.recipe.findFirstOrThrow({
          where: { name },
          include: { ingredients: { include: { ingredient: true }, orderBy: { order: 'asc' } } },
        })
        expect(made.ingredients.some((l) => l.unit === 'cup')).toBe(false)
        expect(
          made.ingredients.map((l) => [l.ingredient.name, Number(l.quantity), l.unit]),
        ).toEqual([
          [cashew, 1, 'for frying'],
          [peanut, 1, 'for frying'],
          ['Unsalted Butter', 0.1, 'kg'],
          [quail, 2, 'ea'],
        ])
      } finally {
        const made = await prisma.system.recipe.findFirst({ where: { name } })
        if (made) {
          await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: made.id } })
          await prisma.system.recipe.delete({ where: { id: made.id } })
        }
        await prisma.system.unitConversion.deleteMany({
          where: { ingredient: { name: { in: [cashew, peanut] } } },
        })
        await prisma.system.ingredient.deleteMany({
          where: { name: { in: [cashew, peanut, `${peanut}, for frying`, quail] } },
        })
        await prisma.system.measurementUnit.deleteMany({
          where: { organization: { slug: 'golden-fork' }, code: 'for frying' },
        })
      }
    })

    test('an invoice says which number is already recorded and which price is far from usual', async () => {
      const number = `E2E-CHECK-${stamp}`
      const vendor = await prisma.system.vendor.findFirstOrThrow({
        where: { organization: { name: 'The Golden Fork Group' } },
      })
      const invoice = await prisma.system.invoice.create({
        data: {
          organizationId: vendor.organizationId,
          vendorId: vendor.id,
          vendorName: vendor.name,
          number,
          status: 'draft',
          invoiceDate: new Date('2026-10-01'),
        },
      })
      try {
        const id = await uploaded('invoice', {
          kind: 'invoice',
          vendorName: vendor.name,
          number,
          items: [
            { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.4 },
            { rawName: 'Unsalted Butter', quantity: 2, unit: 'kg', unitPrice: 20230450 },
          ],
        })
        const issues = await check(id)
        expect(
          issues.map(({ severity, code, line, field }) => ({ severity, code, line, field })),
        ).toEqual([
          { severity: 'error', code: 'INVOICE_ALREADY_RECORDED', line: undefined, field: 'number' },
          { severity: 'warning', code: 'DATE_MISSING', line: undefined, field: 'invoiceDate' },
          { severity: 'error', code: 'PRICE_FAR_FROM_USUAL', line: 1, field: 'unitPrice' },
        ])
      } finally {
        await prisma.system.invoice.delete({ where: { id: invoice.id } })
      }
    })

    test('an invoice line that would receive no stock is marked, and its conversion is offered', async () => {
      const id = await uploaded('invoice', {
        kind: 'invoice',
        number: `E2E-UNITS-${stamp}`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'case', unitPrice: 40 },
          { rawName: `E2E Check ${stamp} Delivery Fee`, quantity: 1, unit: 'ea', unitPrice: 5 },
          { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.4 },
        ],
      })
      const issues = await check(id)
      expect(
        issues.map(({ severity, code, line, field }) => ({ severity, code, line, field })),
      ).toEqual([
        { severity: 'warning', code: 'DATE_MISSING', line: undefined, field: 'invoiceDate' },
        { severity: 'warning', code: 'VENDOR_MISSING', line: undefined, field: 'vendorName' },
        { severity: 'error', code: 'UNIT_NOT_CONVERTIBLE', line: 0, field: 'unit' },
        { severity: 'warning', code: 'INVOICE_LINE_UNMAPPED', line: 1, field: 'rawName' },
      ])
      const detail = await request(http)
        .get(`/api/documents/${id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      expect((detail.body as { unconverted: { from: string; to: string }[] }).unconverted).toEqual([
        expect.objectContaining({ rawName: 'Unsalted Butter', from: 'case', to: 'kg' }),
      ])
    })

    test('a sales line naming no dish of the location is pointed at before it is lost', async () => {
      const id = await uploaded('sales', {
        kind: 'sales',
        date: '2026-10-01',
        items: [{ menuItemName: `E2E Check ${stamp} Mystery Dish`, quantity: 2, unitPrice: 10 }],
      })
      expect(
        (await check(id)).map(({ severity, code, line, field }) => ({
          severity,
          code,
          line,
          field,
        })),
      ).toEqual([{ severity: 'warning', code: 'DISH_UNMAPPED', line: 0, field: 'menuItemName' }])
    })

    test('a sales report already recorded for its day is an error before it is confirmed', async () => {
      const price = 30 + (stamp % 1000) / 100
      const report = {
        kind: 'sales',
        date: '2026-09-30',
        items: [{ menuItemName: 'Steak Frites', quantity: 1, unitPrice: price }],
      }
      const first = await uploaded('sales', report)
      expect(await check(first)).toEqual([])
      await request(http)
        .post(`/api/documents/${first}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(201)
      try {
        const second = await uploaded('sales', report)
        expect(
          (await check(second)).map(({ severity, code, field }) => ({ severity, code, field })),
        ).toEqual([{ severity: 'error', code: 'SALES_ALREADY_RECORDED', field: 'date' }])
      } finally {
        const sales = await prisma.system.sale.findMany({
          where: { locationId, items: { some: { unitPrice: price } } },
          select: { id: true },
        })
        await prisma.system.saleItem.deleteMany({
          where: { saleId: { in: sales.map((x) => x.id) } },
        })
        await prisma.system.sale.deleteMany({ where: { id: { in: sales.map((x) => x.id) } } })
      }
    })

    test('a menu named like one the person cannot change is an error before it is confirmed', async () => {
      const name = `E2E Check ${stamp} Brunch`
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const menu = await prisma.system.menu.create({ data: { organizationId: org.id, name } })
      try {
        const id = await uploaded('menu', {
          kind: 'menu',
          name,
          items: [{ name: `E2E Check ${stamp} Toast`, price: 5 }],
        })
        const maria = await login('maria@goldenfork.com')
        const asMaria = (
          await request(http)
            .post(`/api/documents/${id}/check`)
            .set('Cookie', maria)
            .set('X-Location-Id', locationId)
            .send({})
            .expect(200)
        ).body as { issues: Issue[] }
        expect(asMaria.issues.map(({ code, field }) => ({ code, field }))).toEqual([
          { code: 'MENU_NAME_TAKEN', field: 'name' },
        ])
        expect(await check(id)).toEqual([])
      } finally {
        await prisma.system.menu.delete({ where: { id: menu.id } })
      }
    })

    test('a document with nothing read on it is an error before it is confirmed', async () => {
      const id = await uploaded('sales', { kind: 'sales', date: '2026-10-01', items: [] })
      expect((await check(id)).map((i) => i.code)).toEqual(['DOCUMENT_EMPTY'])
    })

    const brief = (issues: Issue[]) =>
      issues.map(({ severity, code, line, field }) => ({ severity, code, line, field }))
    const goldenVendor = () =>
      prisma.system.vendor.findFirstOrThrow({
        where: { organization: { name: 'The Golden Fork Group' } },
      })

    test('an invoice dated in the future is an error, and a paper with no date says it will be today', async () => {
      const vendor = await goldenVendor()
      const lines = [{ rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.4 }]
      const paper = {
        kind: 'invoice',
        vendorName: vendor.name,
        number: `E2E-FUTURE-${stamp}`,
        invoiceDate: '2099-01-01',
        items: lines,
      }
      const read = await uploaded('invoice', paper)
      expect(brief(await check(read))).toEqual([
        { severity: 'warning', code: 'DATE_MISSING', line: undefined, field: 'invoiceDate' },
      ])
      const typed = await check(read, { payload: paper })
      expect(brief(typed)).toEqual([
        { severity: 'error', code: 'PAYLOAD_INVALID', line: undefined, field: 'invoiceDate' },
      ])
      expect(typed[0].message).toBe('invoiceDate cannot be in the future')
      const wrong = await check(read, {
        payload: {
          ...paper,
          invoiceDate: undefined,
          items: [{ ...lines[0], quantity: 'a dozen' }],
        },
      })
      expect(brief(wrong)).toEqual([
        { severity: 'error', code: 'PAYLOAD_INVALID', line: 0, field: 'quantity' },
      ])
      const sales = await uploaded('sales', {
        kind: 'sales',
        items: [
          { menuItemName: 'Steak Frites', quantity: 1, unitPrice: 77 + (stamp % 1000) / 100 },
        ],
      })
      expect(brief(await check(sales))).toEqual([
        { severity: 'warning', code: 'DATE_MISSING', line: undefined, field: 'date' },
      ])
    })

    test('a vendor the organization does not have, or none at all, is pointed at before the invoice is recorded', async () => {
      const lines = [{ rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.4 }]
      const unknown = await uploaded('invoice', {
        kind: 'invoice',
        vendorName: `E2E Check ${stamp} Fresh Farms`,
        number: `E2E-VENDOR-${stamp}`,
        invoiceDate: '2026-10-01',
        items: lines,
      })
      const said = await check(unknown)
      expect(brief(said)).toEqual([
        { severity: 'warning', code: 'VENDOR_UNKNOWN', line: undefined, field: 'vendorName' },
      ])
      expect(said[0].message).toContain(`E2E Check ${stamp} Fresh Farms is not one of your vendors`)
      const none = await uploaded('invoice', {
        kind: 'invoice',
        number: `E2E-NOVENDOR-${stamp}`,
        invoiceDate: '2026-10-01',
        items: lines,
      })
      expect(brief(await check(none))).toEqual([
        { severity: 'warning', code: 'VENDOR_MISSING', line: undefined, field: 'vendorName' },
      ])
    })

    test('a menu says when a dish keeps the price on file, has no price, or is written twice', async () => {
      const steak = await prisma.system.menuItem.findFirstOrThrow({
        where: {
          name: 'Steak Frites',
          organization: { slug: 'golden-fork' },
          OR: [{ locationId }, { locationId: null }],
        },
      })
      const id = await uploaded('menu', {
        kind: 'menu',
        name: `E2E Check ${stamp} Lunch`,
        items: [
          { name: 'Steak Frites', price: Number(steak.price) + 7 },
          { name: `E2E Check ${stamp} Toast`, price: 0 },
          { name: `E2E Check ${stamp} toast`, price: 4 },
        ],
      })
      expect(brief(await check(id))).toEqual([
        { severity: 'warning', code: 'DISH_PRICE_KEPT', line: 0, field: 'price' },
        { severity: 'warning', code: 'PRICE_MISSING', line: 1, field: 'price' },
        { severity: 'warning', code: 'DISH_REPEATED', line: 2, field: 'name' },
      ])
    })

    test('a sales line sold in part of a portion says it is rounded, and a report with no dish says what it lacks', async () => {
      const id = await uploaded('sales', {
        kind: 'sales',
        date: '2026-10-02',
        items: [
          { menuItemName: 'Steak Frites', quantity: 1.5, unitPrice: 55 + (stamp % 1000) / 100 },
        ],
      })
      const said = await check(id)
      expect(brief(said)).toEqual([
        { severity: 'warning', code: 'QUANTITY_ROUNDED', line: 0, field: 'quantity' },
      ])
      expect(said[0].message).toContain('recorded as 2')
      const empty = await uploaded('sales', { kind: 'sales', date: '2026-10-01', items: [] })
      const none = await check(empty)
      expect(none.map((i) => i.code)).toEqual(['DOCUMENT_EMPTY'])
      expect(none[0].message).toContain('by dish')
    })

    test('an invoice adds the names the catalogue lacks when asked, and receives them', async () => {
      const vendor = await goldenVendor()
      const yuzu = `E2E Check ${stamp} Yuzu Juice`
      const number = `E2E-ADD-${stamp}`
      const id = await uploaded('invoice', {
        kind: 'invoice',
        vendorName: vendor.name,
        number,
        invoiceDate: '2026-10-01',
        items: [
          { rawName: yuzu, quantity: 2, unit: 'l', unitPrice: 12 },
          { rawName: `E2E Check ${stamp} Delivery Fee`, quantity: 1, unit: '', unitPrice: 5 },
        ],
      })
      expect(brief(await check(id))).toEqual([
        { severity: 'warning', code: 'INVOICE_LINE_UNMAPPED', line: 0, field: 'rawName' },
        { severity: 'warning', code: 'INVOICE_LINE_UNMAPPED', line: 1, field: 'rawName' },
      ])
      expect(brief(await check(id, { createNames: [{ name: yuzu, unit: 'l' }] }))).toEqual([
        { severity: 'warning', code: 'INGREDIENT_ADDED', line: 0, field: 'rawName' },
        { severity: 'warning', code: 'INVOICE_LINE_UNMAPPED', line: 1, field: 'rawName' },
      ])
      try {
        const done = await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ createNames: [{ name: yuzu, unit: 'l' }] })
          .expect(201)
        expect(done.body).toEqual(expect.objectContaining({ applied: 1, unmapped: 1, added: 1 }))
        const added = await prisma.system.ingredient.findFirstOrThrow({ where: { name: yuzu } })
        expect(added.unit).toBe('l')
        const stock = await prisma.system.ingredientLocationStock.findFirstOrThrow({
          where: { ingredientId: added.id, locationId },
        })
        expect(Number(stock.onHand)).toBe(2)
      } finally {
        const added = await prisma.system.ingredient.findMany({ where: { name: yuzu } })
        const ids = added.map((a) => a.id)
        await prisma.system.inventoryTransaction.deleteMany({
          where: { ingredientId: { in: ids } },
        })
        await prisma.system.ingredientLocationStock.deleteMany({
          where: { ingredientId: { in: ids } },
        })
        await prisma.system.ingredientLocationSettings.deleteMany({
          where: { ingredientId: { in: ids } },
        })
        await prisma.system.ingredientPriceHistory.deleteMany({
          where: { ingredientId: { in: ids } },
        })
        await prisma.system.invoiceItem.deleteMany({ where: { invoice: { number } } })
        await prisma.system.invoice.deleteMany({ where: { number } })
        await prisma.system.vendorProduct.deleteMany({
          where: { name: { contains: `E2E Check ${stamp}` } },
        })
        await prisma.system.ingredientAlias.deleteMany({ where: { ingredientId: { in: ids } } })
        await prisma.system.ingredient.deleteMany({ where: { id: { in: ids } } })
      }
    })
  })

  test('a recipe document does not write a line in the unit its ingredient had before a change that landed first', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const name = `E2E Unit Race ${stamp}`
    const stock = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name: `E2E Unit Race Stock ${stamp}`, unit: 'kg' },
    })
    const id = await upload(
      'recipe',
      'race.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name,
          items: [{ rawName: stock.name, quantity: 100, unit: 'g' }],
        }),
      ),
    )
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let taken = () => {}
    const holding = new Promise<void>((resolve) => (taken = resolve))
    let running: Promise<unknown> = Promise.resolve()
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      running = prisma.system.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${unitRulesLock(org.id)}))`
          taken()
          await released
          await tx.ingredient.update({ where: { id: stock.id }, data: { unit: 'l' } })
        },
        { timeout: 20000 },
      )
      await holding
      const confirming = request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
      const answered = confirming.then((res) => res)
      await new Promise((resolve) => setTimeout(resolve, 1000))
      release()
      await running
      const res = await answered
      expect(res.status).toBe(409)
      expect(
        await prisma.system.recipeIngredient.count({ where: { ingredientId: stock.id } }),
      ).toBe(0)
    } finally {
      release()
      await running.catch(() => undefined)
      const made = await prisma.system.recipe.findMany({ where: { name }, select: { id: true } })
      await prisma.system.recipeIngredient.deleteMany({
        where: { recipeId: { in: made.map((r) => r.id) } },
      })
      await prisma.system.recipe.deleteMany({ where: { name } })
      await prisma.system.ingredientAlias.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredient.delete({ where: { id: stock.id } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  }, 40000)

  test('an invoice receives in the unit its ingredient is counted in when it writes, not when it was read', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const stamp = Date.now()
    const number = `RACE-${stamp}`
    const stock = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name: `E2E Unit Race Flour ${stamp}`, unit: 'kg' },
    })
    const id = await upload(
      'invoice',
      'race-invoice.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number,
          items: [{ rawName: stock.name, quantity: 2, unit: 'kg', unitPrice: 3 }],
        }),
      ),
    )
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let taken = () => {}
    const holding = new Promise<void>((resolve) => (taken = resolve))
    let running: Promise<unknown> = Promise.resolve()
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      running = prisma.system.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey('invoice-number', org.id, number)}))`
          taken()
          await released
          await tx.ingredient.update({ where: { id: stock.id }, data: { unit: 'g' } })
        },
        { timeout: 20000 },
      )
      await holding
      const answered = request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .then((res) => res)
      await new Promise((resolve) => setTimeout(resolve, 1000))
      release()
      await running
      const res = await answered
      const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: stock.id } })
      if (res.status === 201) expect(Number(after.onHand)).toBe(2000)
      else expect(Number(after.onHand)).toBe(0)
    } finally {
      release()
      await running.catch(() => undefined)
      await prisma.system.invoiceItem.deleteMany({ where: { invoice: { number } } })
      await prisma.system.invoice.deleteMany({ where: { number } })
      await prisma.system.inventoryTransaction.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredientPriceHistory.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredientLocationStock.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: stock.id },
      })
      await prisma.system.ingredientAlias.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredient.delete({ where: { id: stock.id } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  }, 40000)

  test('one name written singular and plural on a document adds one ingredient, not two', async () => {
    const stamp = Date.now()
    const one = `E2E Plural ${stamp} Shallot`
    const recipeId = await upload(
      'recipe',
      'plural.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `E2E Plural Jam ${stamp}`,
          items: [
            { rawName: one, quantity: 1, unit: 'ea' },
            { rawName: `${one}s`, quantity: 2, unit: 'ea' },
          ],
        }),
      ),
    )
    const invoiceId = await upload(
      'invoice',
      'plural-invoice.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `PLURAL-${stamp}`,
          items: [
            { rawName: `E2E Plural ${stamp} Leek`, quantity: 1, unit: 'kg', unitPrice: 2 },
            { rawName: `E2E Plural ${stamp} Leeks`, quantity: 2, unit: 'kg', unitPrice: 2 },
          ],
        }),
      ),
    )
    try {
      const chosen = new Map([
        [recipeId, [{ name: one, unit: 'ea' }]],
        [invoiceId, [{ name: `E2E Plural ${stamp} Leek`, unit: 'kg' }]],
      ])
      for (const [id, createNames] of chosen) {
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ createNames })
          .expect(201)
      }
      const added = await prisma.system.ingredient.findMany({
        where: { name: { contains: `${stamp}` } },
        select: { name: true },
      })
      expect(added.map((i) => i.name).sort()).toEqual([`E2E Plural ${stamp} Leek`, one])
    } finally {
      const ids = (
        await prisma.system.ingredient.findMany({
          where: { name: { contains: `${stamp}` } },
          select: { id: true },
        })
      ).map((i) => i.id)
      const made = await prisma.system.recipe.findMany({
        where: { name: { contains: `${stamp}` } },
        select: { id: true },
      })
      await prisma.system.recipeIngredient.deleteMany({
        where: { recipeId: { in: made.map((r) => r.id) } },
      })
      await prisma.system.recipe.deleteMany({ where: { id: { in: made.map((r) => r.id) } } })
      await prisma.system.invoiceItem.deleteMany({
        where: { invoice: { number: `PLURAL-${stamp}` } },
      })
      await prisma.system.invoice.deleteMany({ where: { number: `PLURAL-${stamp}` } })
      await prisma.system.inventoryTransaction.deleteMany({ where: { ingredientId: { in: ids } } })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: { in: ids } },
      })
      await prisma.system.ingredientLocationStock.deleteMany({
        where: { ingredientId: { in: ids } },
      })
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: { in: ids } },
      })
      await prisma.system.ingredientAlias.deleteMany({ where: { ingredientId: { in: ids } } })
      await prisma.system.ingredient.deleteMany({ where: { id: { in: ids } } })
      await prisma.system.document.deleteMany({ where: { id: { in: [recipeId, invoiceId] } } })
    }
  })

  test('a recipe named in the singular of one the kitchen keeps in the plural is not filed beside it', async () => {
    const stamp = Date.now()
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    const kept = await prisma.system.recipe.create({
      data: { organizationId: org.id, locationId, name: `E2E Twin ${stamp} Pickled Onions` },
    })
    const id = await upload(
      'recipe',
      'twin-recipe.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `E2E Twin ${stamp} Pickled Onion`,
          items: [{ rawName: 'Unsalted Butter', quantity: 0.01, unit: 'kg' }],
        }),
      ),
    )
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const checked = await request(http)
        .post(`/api/documents/${id}/check`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(200)
      expect(
        (checked.body as { issues: { code: string; message: string }[] }).issues.find(
          (i) => i.code === 'NAME_TAKEN',
        )?.message,
      ).toContain(kept.name)
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(409)
      expect(
        await prisma.system.recipe.count({ where: { name: { contains: `E2E Twin ${stamp}` } } }),
      ).toBe(1)
    } finally {
      const made = await prisma.system.recipe.findMany({
        where: { name: { contains: `E2E Twin ${stamp}` } },
        select: { id: true },
      })
      const ids = made.map((r) => r.id)
      await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: { in: ids } } })
      await prisma.system.recipe.deleteMany({ where: { id: { in: ids } } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('a line naming its sub-recipe in the plural is joined to it, not added as an ingredient', async () => {
    const stamp = Date.now()
    const dish = `E2E Plural ${stamp} Burger`
    const sub = `E2E Plural ${stamp} Pickled Onion`
    const id = await upload(
      'recipe',
      'plural-sub.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: dish,
          items: [
            { rawName: `${sub}s`, quantity: 30, unit: 'g' },
            { rawName: 'Unsalted Butter', quantity: 0.01, unit: 'kg' },
          ],
          subRecipes: [
            {
              name: sub,
              yieldQty: 500,
              yieldUnit: 'g',
              items: [{ rawName: 'Unsalted Butter', quantity: 0.1, unit: 'kg' }],
            },
          ],
        }),
      ),
    )
    try {
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      await request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ createNames: [{ name: `${sub}s`, unit: 'g' }] })
        .expect(201)
      const burger = await prisma.system.recipe.findFirstOrThrow({
        where: { name: dish },
        include: { components: { include: { component: true } }, ingredients: true },
      })
      expect(burger.components.map((c) => [c.component.name, Number(c.quantity), c.unit])).toEqual([
        [sub, 30, 'g'],
      ])
      expect(burger.ingredients).toHaveLength(1)
      expect(
        await prisma.system.ingredient.count({ where: { name: { contains: `${stamp}` } } }),
      ).toBe(0)
    } finally {
      const made = await prisma.system.recipe.findMany({
        where: { name: { contains: `${stamp}` } },
        select: { id: true },
      })
      const ids = made.map((r) => r.id)
      await prisma.system.recipeComponent.deleteMany({
        where: { OR: [{ parentId: { in: ids } }, { componentId: { in: ids } }] },
      })
      await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: { in: ids } } })
      await prisma.system.recipe.deleteMany({ where: { id: { in: ids } } })
      const added = await prisma.system.ingredient.findMany({
        where: { name: { contains: `${stamp}` } },
        select: { id: true },
      })
      await prisma.system.ingredientAlias.deleteMany({
        where: {
          OR: [
            { ingredientId: { in: added.map((i) => i.id) } },
            { rawName: { contains: `${stamp}` } },
          ],
        },
      })
      await prisma.system.ingredient.deleteMany({ where: { id: { in: added.map((i) => i.id) } } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  test('two invoices of one vendor with no number read are both received', async () => {
    const butter = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const snap = await snapshotIngredient(butter.id)
    const ids: string[] = []
    try {
      for (const n of [1, 2]) {
        const id = await upload(
          'invoice',
          `unnumbered-${n}.json`,
          'application/json',
          Buffer.from(
            JSON.stringify({
              kind: 'invoice',
              vendorName: 'Dairy Direct',
              number: '',
              invoiceDate: '2026-09-0' + n,
              items: [{ rawName: 'Unsalted Butter', quantity: n, unit: 'kg', unitPrice: 9 + n }],
            }),
          ),
        )
        ids.push(id)
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        const res = await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
        expect([res.status, res.body?.error?.message]).toEqual([201, undefined])
      }
    } finally {
      const files = await prisma.system.document.findMany({
        where: { id: { in: ids } },
        select: { fileKey: true },
      })
      const invoices = await prisma.system.invoice.findMany({
        where: { documentKey: { in: files.map((f) => f.fileKey) } },
        select: { id: true },
      })
      await prisma.system.invoiceItem.deleteMany({
        where: { invoiceId: { in: invoices.map((i) => i.id) } },
      })
      await prisma.system.invoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } })
      await prisma.system.document.deleteMany({ where: { id: { in: ids } } })
      await restoreIngredient(snap)
    }
  })

  test('two invoices entered by hand for one vendor with the number left blank are both kept', async () => {
    const vendor = await prisma.system.vendor.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Dairy Direct' },
    })
    const made: string[] = []
    try {
      for (const n of [1, 2]) {
        const res = await request(http)
          .post('/api/invoices')
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({
            vendorId: vendor.id,
            number: '  ',
            invoiceDate: `2026-09-1${n}`,
            items: [{ description: 'Probe blank number', quantity: 1, unit: 'kg', unitPrice: n }],
          })
        expect(res.status).toBe(201)
        made.push((res.body as { id: string }).id)
        expect((res.body as { number: string }).number).toBe('')
      }
    } finally {
      await prisma.system.invoiceItem.deleteMany({ where: { invoiceId: { in: made } } })
      await prisma.system.invoice.deleteMany({ where: { id: { in: made } } })
    }
  })

  test('the same invoice number written with a hash or in other letters is the same paper', async () => {
    const butter = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    const snap = await snapshotIngredient(butter.id)
    const number = `INV-${Date.now()}`
    const ids: string[] = []
    const send = async (written: string) => {
      const id = await upload(
        'invoice',
        `${written}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'invoice',
            vendorName: 'Dairy Direct',
            number: written,
            invoiceDate: '2026-09-03',
            items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: 9.5 }],
          }),
        ),
      )
      ids.push(id)
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      return request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
    }
    try {
      expect((await send(number)).status).toBe(201)
      const again = await send(`#${number.toLowerCase()}`)
      expect(again.status).toBe(409)
      expect((again.body as { error: { code: string } }).error.code).toBe(
        'INVOICE_ALREADY_RECORDED',
      )
    } finally {
      const files = await prisma.system.document.findMany({
        where: { id: { in: ids } },
        select: { fileKey: true },
      })
      const invoices = await prisma.system.invoice.findMany({
        where: { documentKey: { in: files.map((f) => f.fileKey) } },
        select: { id: true },
      })
      await prisma.system.invoiceItem.deleteMany({
        where: { invoiceId: { in: invoices.map((i) => i.id) } },
      })
      await prisma.system.invoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } })
      await prisma.system.document.deleteMany({ where: { id: { in: ids } } })
      await restoreIngredient(snap)
    }
  })

  test('usage in the week an ingredient changed its unit is not added across the two units', async () => {
    const org = await prisma.system.organization.findFirstOrThrow({
      where: { slug: 'golden-fork' },
    })
    const name = `E2E Usage Rebased ${Date.now()}`
    const stock = await prisma.system.ingredient.create({
      data: { organizationId: org.id, name, unit: 'kg', costPerUnit: 2, onHand: 5 },
    })
    await prisma.system.ingredientLocationStock.create({
      data: { ingredientId: stock.id, locationId, onHand: 5 },
    })
    const move = (quantity: number) =>
      request(http)
        .post('/api/inventory/transactions')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ ingredientId: stock.id, type: 'USE', quantity })
        .expect(201)
    try {
      await move(1)
      await request(http)
        .patch(`/api/ingredients/${stock.id}`)
        .set('Cookie', goldenForkCookie)
        .send({ unit: 'g' })
        .expect(200)
      await move(500)
      const res = await request(http)
        .get('/api/reports/usage')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      const rows = (res.body as { ingredient: string; used: number; unit: string }[])
        .filter((r) => r.ingredient === name)
        .map((r) => [r.used, r.unit])
        .sort()
      expect(rows).toEqual([
        [1, 'kg'],
        [500, 'g'],
      ])
    } finally {
      await prisma.system.inventoryTransaction.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredientPriceHistory.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredientLocationStock.deleteMany({ where: { ingredientId: stock.id } })
      await prisma.system.ingredient.delete({ where: { id: stock.id } })
    }
  })

  describe('the units a whole file needs are settled once, in one table', () => {
    const stamp = Date.now()
    const leek = `E2E Units ${stamp} Leek`
    const soup = `E2E Units ${stamp} Leek Soup`
    const gratin = `E2E Units ${stamp} Leek Gratin`
    const fileKeys: string[] = []

    afterAll(async () => {
      const made = await prisma.system.recipe.findMany({
        where: { name: { in: [soup, gratin] } },
        select: { id: true },
      })
      await prisma.system.recipeIngredient.deleteMany({
        where: { recipeId: { in: made.map((r) => r.id) } },
      })
      await prisma.system.recipe.deleteMany({ where: { id: { in: made.map((r) => r.id) } } })
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
      })
      await prisma.system.unitConversion.deleteMany({
        where: {
          OR: [{ ingredient: { name: leek } }, { ingredientId: butter.id, fromUnit: 'cup' }],
        },
      })
      await prisma.system.ingredient.deleteMany({ where: { name: leek } })
      await prisma.system.document.deleteMany({ where: { fileKey: { in: fileKeys } } })
    })

    test('a file lists what its lines need, a manager settles it, and every recipe of it confirms', async () => {
      const id = await upload(
        'recipe',
        `units-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify([
            {
              kind: 'recipe',
              name: soup,
              items: [
                { rawName: 'Unsalted Butter', quantity: 1, unit: 'cup' },
                { rawName: leek, quantity: 2, unit: 'ea' },
              ],
            },
            {
              kind: 'recipe',
              name: gratin,
              items: [
                { rawName: leek, quantity: 1, unit: 'lb' },
                { rawName: `${leek}, sliced`, quantity: 1, unit: 'cup' },
              ],
            },
          ]),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      fileKeys.push(fileKey)
      let parts: string[] = []
      for (let i = 0; i < 40 && parts.length < 2; i++) {
        parts = (
          await prisma.system.document.findMany({ where: { fileKey }, select: { id: true } })
        ).map((d) => d.id)
        if (parts.length < 2) await new Promise((r) => setTimeout(r, 250))
      }
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
      })

      const listed = await request(http)
        .get(`/api/documents/${parts[0]}/file-units`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      expect(listed.body).toEqual({
        ingredients: [
          {
            key: leek.toLowerCase(),
            name: leek,
            ingredientId: null,
            unit: 'ea',
            unitDimension: 'count',
            choices: ['ea', 'kg', 'l'],
            units: [
              { unit: 'ea', dimension: 'count', lines: 1, reaches: true, known: true },
              { unit: 'lb', dimension: 'mass', lines: 1, reaches: false, known: true },
              { unit: 'cup', dimension: 'volume', lines: 1, reaches: false, known: true },
            ],
          },
          {
            key: butter.id,
            name: 'Unsalted Butter',
            ingredientId: butter.id,
            unit: 'kg',
            unitDimension: 'mass',
            choices: [],
            units: [{ unit: 'cup', dimension: 'volume', lines: 1, reaches: false, known: true }],
          },
        ].sort((a, b) => a.name.localeCompare(b.name)),
      })

      const settle = {
        ingredients: [{ name: leek, unit: 'kg' }],
        conversions: [
          { name: leek, fromUnit: 'ea', factor: 0.15 },
          { name: leek, fromUnit: 'cup', factor: 0.09 },
          { ingredientId: butter.id, fromUnit: 'cup', factor: 0.227 },
        ],
      }
      await request(http)
        .post(`/api/documents/${parts[0]}/file-units`)
        .set('Cookie', staffCookie)
        .set('X-Location-Id', locationId)
        .send(settle)
        .expect(403)
      const saved = await request(http)
        .post(`/api/documents/${parts[0]}/file-units`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(settle)
        .expect(201)
      expect(saved.body).toEqual({ added: 1, recorded: 3, units: 0 })
      expect(
        (await prisma.system.ingredient.findFirstOrThrow({ where: { name: leek } })).unit,
      ).toBe('kg')
      expect(
        await prisma.system.ingredientLocationSettings.count({
          where: { ingredient: { name: leek } },
        }),
      ).toBe(0)

      const after = await request(http)
        .get(`/api/documents/${parts[0]}/file-units`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      expect(after.body).toEqual({ ingredients: [] })

      const res = await request(http)
        .post('/api/documents/confirm-many')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ ids: parts })
        .expect(201)
      expect((res.body as { results: { status?: string }[] }).results.map((r) => r.status)).toEqual(
        ['confirmed', 'confirmed'],
      )
    })

    test('a table refused part way writes nothing, so the same table can be sent again', async () => {
      const shallot = `E2E Units ${stamp} Shallot`
      const id = await upload(
        'recipe',
        `units-half-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'recipe',
            name: `E2E Units ${stamp} Shallot Jam`,
            items: [{ rawName: shallot, quantity: 2, unit: 'ea' }],
          }),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      fileKeys.push(fileKey)
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
      })
      const send = (conversions: object[]) =>
        request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ ingredients: [{ name: shallot, unit: 'kg' }], conversions })
      const ruleCount = () =>
        prisma.system.unitConversion.count({
          where: { OR: [{ ingredient: { name: shallot } }, { ingredientId: butter.id }] },
        })
      const rulesBefore = await ruleCount()
      try {
        await send([
          { name: shallot, fromUnit: 'ea', factor: 0.03 },
          { ingredientId: butter.id, fromUnit: 'g', factor: 0.001 },
        ]).expect(400)
        expect(await prisma.system.ingredient.findFirst({ where: { name: shallot } })).toBeNull()
        expect(await ruleCount()).toBe(rulesBefore)

        const saved = await send([{ name: shallot, fromUnit: 'ea', factor: 0.03 }]).expect(201)
        expect(saved.body).toEqual({ added: 1, recorded: 1, units: 0 })
      } finally {
        await prisma.system.unitConversion.deleteMany({ where: { ingredient: { name: shallot } } })
        await prisma.system.ingredient.deleteMany({ where: { name: shallot } })
      }
    })

    test('a new ingredient written only in a unit of the organization is settled in the table on the first upload', async () => {
      const salt = `E2E Units ${stamp} Sea Salt`
      const id = await upload(
        'recipe',
        `units-taste-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'recipe',
            name: `E2E Units ${stamp} Salted Tartare`,
            items: [{ rawName: salt, note: 'to taste' }],
          }),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      fileKeys.push(fileKey)
      try {
        const listed = await request(http)
          .get(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect(listed.body).toEqual({
          ingredients: [
            {
              key: salt.toLowerCase(),
              name: salt,
              ingredientId: null,
              unit: 'kg',
              unitDimension: 'mass',
              choices: ['kg', 'l', 'ea'],
              units: [
                { unit: 'to taste', dimension: 'to taste', lines: 1, reaches: false, known: true },
              ],
            },
          ],
        })

        const saved = await request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({
            ingredients: [{ name: salt, unit: 'kg' }],
            conversions: [{ name: salt, fromUnit: 'to taste', factor: 0.005 }],
          })
          .expect(201)
        expect(saved.body).toEqual({ added: 1, recorded: 1, units: 0 })

        const detail = await request(http)
          .get(`/api/documents/${id}`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect(detail.body.extraction.items[0]).toMatchObject({ quantity: 1, unit: 'to taste' })
      } finally {
        await prisma.system.unitConversion.deleteMany({ where: { ingredient: { name: salt } } })
        await prisma.system.ingredient.deleteMany({ where: { name: salt } })
      }
    })

    test('a new ingredient saved from the review keeps the category chosen for it, and an existing one keeps its own', async () => {
      const basil = `E2E Units ${stamp} Holy Basil`
      const mint = `E2E Units ${stamp} Mint`
      const org = { organization: { slug: 'golden-fork' } }
      const [produce, mains, dairy] = await Promise.all([
        prisma.system.category.findFirstOrThrow({
          where: { ...org, name: 'Produce', kind: 'ingredient' },
        }),
        prisma.system.category.findFirstOrThrow({
          where: { ...org, name: 'Mains', kind: 'recipe' },
        }),
        prisma.system.category.findFirstOrThrow({
          where: { ...org, kind: 'ingredient', NOT: { name: 'Produce' } },
        }),
      ])
      const id = await upload(
        'recipe',
        `units-category-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'recipe',
            name: `E2E Units ${stamp} Herb Salad`,
            items: [{ rawName: basil, quantity: 1, unit: 'cup' }],
          }),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      fileKeys.push(fileKey)
      const save = (body: object) =>
        request(http)
          .post(`/api/documents/${id}/file-units`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send(body)
      try {
        const refused = await save({
          ingredients: [{ name: basil, unit: 'kg', categoryId: mains.id }],
        }).expect(400)
        expect((refused.body as { error: { code: string } }).error.code).toBe(
          'CATEGORY_KIND_MISMATCH',
        )
        expect(await prisma.system.ingredient.count({ where: { name: basil } })).toBe(0)

        await save({
          ingredients: [{ name: basil, unit: 'kg', categoryId: produce.id }],
        }).expect(201)
        const added = await prisma.system.ingredient.findFirstOrThrow({ where: { name: basil } })
        expect([added.unit, added.categoryId]).toEqual(['kg', produce.id])

        await save({
          ingredients: [{ name: basil, unit: 'kg', categoryId: dairy.id }],
        }).expect(201)
        expect(
          (await prisma.system.ingredient.findFirstOrThrow({ where: { name: basil } })).categoryId,
        ).toBe(produce.id)

        await save({ ingredients: [{ name: mint, unit: 'kg' }] }).expect(201)
        expect(
          (await prisma.system.ingredient.findFirstOrThrow({ where: { name: mint } })).categoryId,
        ).toBeNull()
      } finally {
        await prisma.system.ingredient.deleteMany({ where: { name: { in: [basil, mint] } } })
      }
    })

    test('a line the paper gives no amount needs no unit to be confirmed against a catalogued ingredient', async () => {
      const id = await upload(
        'recipe',
        `units-garnish-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'recipe',
            name: `E2E Units ${stamp} Garnished Toast`,
            items: [{ rawName: 'Unsalted Butter' }, { rawName: 'Eggs', quantity: 2, unit: 'ea' }],
          }),
        ),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      fileKeys.push(fileKey)
      const checked = await request(http)
        .post(`/api/documents/${id}/check`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(200)
      const errors = (checked.body as { issues: { severity: string; code: string }[] }).issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.code)
      expect(errors).toEqual([])
    })
  })

  describe('a workbook of recipes is confirmed the way a kitchen writes it', () => {
    const stamp = Date.now()
    const names: string[] = []
    const created: string[] = []

    const uploadRecipes = async (recipes: unknown[]) => {
      const first = await upload(
        'recipe',
        `book-${stamp}.json`,
        'application/json',
        Buffer.from(JSON.stringify(recipes)),
      )
      await waitForStatus(first, goldenForkCookie, 'requires_review')
      const doc = await prisma.system.document.findUniqueOrThrow({ where: { id: first } })
      const siblings = await prisma.system.document.findMany({
        where: { fileKey: doc.fileKey },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
      for (const d of siblings) await waitForStatus(d.id, goldenForkCookie, 'requires_review')
      return siblings.map((d) => d.id)
    }

    const confirmMany = (ids: string[], createNames?: object[]) =>
      request(http)
        .post('/api/documents/confirm-many')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({ ids, ...(createNames === undefined ? {} : { createNames }) })

    afterAll(async () => {
      const recipes = await prisma.system.recipe.findMany({
        where: { name: { in: names } },
        select: { id: true },
      })
      const ids = recipes.map((r) => r.id)
      await prisma.system.recipeComponent.deleteMany({
        where: { OR: [{ parentId: { in: ids } }, { componentId: { in: ids } }] },
      })
      await prisma.system.recipe.deleteMany({ where: { id: { in: ids } } })
      await prisma.system.ingredient.deleteMany({ where: { name: { in: created } } })
      await prisma.system.ingredientAlias.deleteMany({ where: { rawName: { in: created } } })
      await prisma.system.document.deleteMany({
        where: { fileName: { startsWith: `book-${stamp}` } },
      })
    })

    const confirmOne = (id: string, body: object = {}) =>
      request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(body)

    test('a component the file writes out arrives inside the recipe that uses it, and is linked to it on confirm', async () => {
      const parent = `E2E Kanpachi ${stamp}`
      const child = `E2E Soy Lime Vinaigrette ${stamp}`
      names.push(parent, child)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: parent,
          items: [
            { rawName: 'Unsalted Butter', quantity: 100, unit: 'g' },
            { rawName: child.toUpperCase(), quantity: 2, unit: 'oz' },
          ],
        },
        {
          kind: 'recipe',
          name: child,
          portions: 4,
          yieldQty: 16,
          yieldUnit: 'oz',
          items: [{ rawName: 'Unsalted Butter', quantity: 200, unit: 'g' }],
        },
      ])

      expect(ids).toHaveLength(1)
      const detail = await request(http)
        .get(`/api/documents/${ids[0]}`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const body = detail.body as {
        unresolved: unknown[]
        extraction: { name: string; subRecipes?: { name: string }[] }
      }
      expect(body.extraction.name).toBe(parent)
      expect(body.extraction.subRecipes?.map((s) => s.name)).toEqual([child])
      expect(body.unresolved).toEqual([])

      const res = await confirmOne(ids[0]).expect(201)
      expect((res.body as { status: string }).status).toBe('confirmed')
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: parent },
        include: { ingredients: true, components: { include: { component: true } } },
      })
      expect(made.ingredients).toHaveLength(1)
      expect(made.components.map((c) => c.component.name)).toEqual([child])
      expect(Number(made.components[0].quantity)).toBe(2)
      const sub = await prisma.system.recipe.findFirstOrThrow({
        where: { name: child },
        include: { ingredients: true },
      })
      expect([sub.portions, Number(sub.yieldAmount), sub.yieldUnit]).toEqual([4, 16, 'oz'])
      expect(sub.ingredients).toHaveLength(1)
      expect(sub.locationId).toBe(made.locationId)

      const [again] = await uploadRecipes([
        {
          kind: 'recipe',
          name: `${parent} Again`,
          items: [{ rawName: child, quantity: 1, unit: 'oz' }],
        },
      ])
      const later = await request(http)
        .get(`/api/documents/${again}`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
      expect((later.body as { unresolved: unknown[] }).unresolved).toEqual([])
    })

    test('ingredients the catalogue lacks are added once each, without a price, in the unit their lines are written in', async () => {
      const recipe = `E2E Chard Greens ${stamp}`
      const chard = `Probe Chard ${stamp}`
      const twine = `Probe Twine ${stamp}`
      names.push(recipe)
      created.push(chard, twine)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: recipe,
          items: [
            { rawName: chard, quantity: 2, unit: 'cups' },
            { rawName: twine, quantity: 1, unit: 'each' },
            { rawName: chard.toLowerCase(), quantity: 1, unit: 'T' },
          ],
        },
      ])

      const res = await confirmMany(ids).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
      ])
      const added = await prisma.system.ingredient.findMany({
        where: { name: { in: [chard, twine], mode: 'insensitive' } },
        orderBy: { name: 'asc' },
      })
      expect(added.map((i) => [i.name, i.unit, Number(i.costPerUnit)])).toEqual([
        [chard, 'l', 0],
        [twine, 'ea', 0],
      ])
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: recipe },
        include: { ingredients: true },
      })
      expect(made.ingredients).toHaveLength(3)
    })

    test('confirming a whole file says which documents it could not confirm and why', async () => {
      const good = `E2E Good Recipe ${stamp}`
      names.push(good)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: good,
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'g' }],
        },
        {
          kind: 'recipe',
          name: '',
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'g' }],
        },
      ])
      const foreign = await prisma.system.document
        .findFirstOrThrow({
          where: { organization: { slug: { not: 'golden-fork' } } },
          select: { id: true },
        })
        .catch(() => ({ id: 'no-such-document' }))

      const res = await confirmMany([...ids, foreign.id, ids[0]]).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
        {
          id: ids[1],
          code: 'RECIPE_NAME_REQUIRED',
          error: 'Give the recipe a name before confirming it',
        },
        { id: foreign.id, code: 'DOCUMENT_NOT_FOUND', error: 'Document not found' },
        { id: ids[0], code: 'DOCUMENT_ALREADY_CONFIRMED', error: 'Document is already confirmed' },
      ])
    })

    test('a nested recipe measured by weight or volume is costed against the yield it states', async () => {
      const parent = `E2E Crudo ${stamp}`
      const child = `E2E Citrus Dressing ${stamp}`
      names.push(parent, child)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: parent,
          items: [
            { rawName: 'Unsalted Butter', quantity: 100, unit: 'g' },
            { rawName: child, quantity: 2, unit: 'oz' },
          ],
        },
        {
          kind: 'recipe',
          name: child,
          portions: 4,
          items: [{ rawName: 'Unsalted Butter', quantity: 200, unit: 'g' }],
        },
      ])
      expect(ids).toHaveLength(1)
      const checked = await request(http)
        .post(`/api/documents/${ids[0]}/check`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({})
        .expect(200)
      const held = (
        checked.body as { issues: { severity: string; code: string; message: string }[] }
      ).issues.filter((i) => i.code === 'COMPONENT_UNIT_INVALID')
      expect(held).toEqual([
        expect.objectContaining({
          severity: 'warning',
          message: expect.stringMatching(new RegExp(`${child}.*states no yield in oz`)),
        }),
      ])

      const stored = await prisma.system.extraction.findFirstOrThrow({
        where: { documentId: ids[0] },
        orderBy: { createdAt: 'desc' },
      })
      const reviewed = stored.payload as { subRecipes: Record<string, unknown>[] }
      reviewed.subRecipes[0] = { ...reviewed.subRecipes[0], yieldQty: 32, yieldUnit: 'oz' }
      const retry = await confirmOne(ids[0], { payload: reviewed }).expect(201)
      expect((retry.body as { status: string }).status).toBe('confirmed')
      const dressing = await prisma.system.recipe.findFirstOrThrow({ where: { name: child } })
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: parent },
        include: { components: true },
      })
      expect(made.components.map((c) => [c.unit, Number(c.quantity)])).toEqual([['oz', 2]])
      const card = await request(http)
        .get(`/api/recipes/${made.id}/detail`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const share = (card.body as { components: { cost: number }[] }).components[0].cost
      expect(share).toBeCloseTo(Number(dressing.totalCost) / 16, 2)
    })

    test('a recipe document states a yield the recipe form can save again, and an amount with no unit is left out', async () => {
      const unstated = `E2E Zero Yield ${stamp}`
      const unitless = `E2E Unitless Yield ${stamp}`
      names.push(unstated, unitless)
      const butter = { rawName: 'Unsalted Butter', quantity: 200, unit: 'g' }
      const ids = await uploadRecipes([
        { kind: 'recipe', name: unstated, yieldQty: 0, yieldUnit: 'kg', items: [butter] },
        { kind: 'recipe', name: unitless, yieldQty: 5, items: [butter] },
      ])
      const res = await confirmMany(ids).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
        { id: ids[1], status: 'confirmed' },
      ])
      for (const name of [unstated, unitless]) {
        const made = await prisma.system.recipe.findFirstOrThrow({ where: { name } })
        expect([made.yieldAmount, made.yieldUnit]).toEqual([null, null])
      }
    })

    test('recipes nested three deep arrive as one dish and are created deepest first', async () => {
      const top = `E2E Plated Tartare ${stamp}`
      const middle = `E2E Tartare Base ${stamp}`
      const deepest = `E2E Chili Oil ${stamp}`
      names.push(top, middle, deepest)
      const butter = { rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: top,
          items: [butter, { rawName: middle, quantity: 1, unit: 'portion' }],
        },
        {
          kind: 'recipe',
          name: middle,
          items: [butter, { rawName: deepest, quantity: 1, unit: 'portion' }],
        },
        { kind: 'recipe', name: deepest, items: [butter] },
      ])
      expect(ids).toHaveLength(1)
      await confirmOne(ids[0]).expect(201)
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: middle },
        include: { components: { include: { component: true } } },
      })
      expect(made.components.map((c) => c.component.name)).toEqual([deepest])
    })

    test('a side that is the product itself is made of that product, and the dishes that use it follow', async () => {
      const side = `E2E Chorizo Sausage ${stamp}`
      const plate = `E2E Two Eggs Any Style ${stamp}`
      names.push(side, plate)
      created.push(side)
      const ids = await uploadRecipes([
        { kind: 'recipe', name: plate, items: [{ rawName: side, quantity: 1, unit: 'portion' }] },
        { kind: 'recipe', name: side, items: [{ rawName: side, quantity: 6, unit: 'oz.' }] },
      ])
      expect(ids).toHaveLength(1)
      const res = await confirmMany(ids, [{ name: side, unit: 'kg' }]).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
      ])
      const product = await prisma.system.ingredient.findFirstOrThrow({ where: { name: side } })
      expect(product.unit).toBe('kg')
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: plate },
        include: { components: { include: { component: true } } },
      })
      expect(made.components.map((c) => c.component.name)).toEqual([side])
    })

    test('a line with no unit is counted when the ingredient is counted, and kept as written when it is not', async () => {
      const counted = `E2E Two Eggs ${stamp}`
      const weighed = `E2E Butter Without Unit ${stamp}`
      names.push(counted, weighed)
      const eggs = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Eggs' },
      })
      expect(eggs.unit).toBe('ea')
      const ids = await uploadRecipes([
        { kind: 'recipe', name: counted, items: [{ rawName: 'Eggs', quantity: 2, unit: '' }] },
        {
          kind: 'recipe',
          name: weighed,
          items: [{ rawName: 'Unsalted Butter', quantity: 2, unit: ' ' }],
        },
      ])
      const res = await confirmMany(ids).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
        { id: ids[1], status: 'confirmed' },
      ])
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: counted },
        include: { ingredients: true },
      })
      expect(made.ingredients.map((i) => i.unit)).toEqual(['ea'])
      const kept = await prisma.system.recipe.findFirstOrThrow({
        where: { name: weighed },
        include: { ingredients: true },
      })
      expect(
        kept.ingredients.map((i) => ({
          quantity: Number(i.quantity),
          unit: i.unit,
          prepNote: i.prepNote,
        })),
      ).toEqual([{ quantity: 0, unit: 'kg', prepNote: 'as written: 2' }])
    })

    test('a sub-recipe with a line it cannot cost is filed with that line kept as written, and its name never becomes an ingredient', async () => {
      const parent = `E2E Parent Of A Failure ${stamp}`
      const child = `E2E Broken Child ${stamp}`
      names.push(parent)
      created.push(child)
      const ids = await uploadRecipes([
        { kind: 'recipe', name: parent, items: [{ rawName: child, quantity: 1, unit: 'cup' }] },
        {
          kind: 'recipe',
          name: child,
          items: [{ rawName: 'Beef Tenderloin', quantity: 2, unit: 'l' }],
        },
      ])
      expect(ids).toHaveLength(1)
      names.push(child)
      const res = await confirmMany(ids, [{ name: child, unit: 'kg' }]).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
      ])
      expect(await prisma.system.ingredient.findFirst({ where: { name: child } })).toBeNull()
      const filed = await prisma.system.recipe.findFirstOrThrow({
        where: { name: child },
        include: { ingredients: true },
      })
      expect(
        filed.ingredients.map((i) => ({
          quantity: Number(i.quantity),
          unit: i.unit,
          prepNote: i.prepNote,
        })),
      ).toEqual([{ quantity: 0, unit: 'kg', prepNote: 'as written: 2 l' }])
      expect(
        await prisma.system.recipe.count({
          where: { name: parent, components: { some: { componentId: filed.id } } },
        }),
      ).toBe(1)
      expect(
        await prisma.system.ingredientAlias.findFirst({
          where: { rawName: { equals: child, mode: 'insensitive' } },
        }),
      ).toBeNull()
    })

    test('a recipe whose ingredients have no price yet says how many, so its cost is not read as final', async () => {
      const recipe = `E2E Partly Priced ${stamp}`
      const fennel = `Probe Fennel ${stamp}`
      const saffron = `Probe Saffron ${stamp}`
      names.push(recipe)
      created.push(fennel, saffron)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: recipe,
          items: [
            { rawName: 'Unsalted Butter', quantity: 100, unit: 'g' },
            { rawName: fennel, quantity: 200, unit: 'g' },
            { rawName: saffron, quantity: 1, unit: 'g' },
          ],
        },
      ])
      await confirmMany(ids, [
        { name: fennel, unit: 'g' },
        { name: saffron, unit: 'g' },
      ]).expect(201)
      const list = await request(http)
        .get('/api/recipes')
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const row = (list.body as { name: string; unpriced: number }[]).find((r) => r.name === recipe)
      expect(row?.unpriced).toBe(2)
      const priced = (list.body as { name: string; unpriced: number }[]).find(
        (r) => r.name === 'Marinara Sauce',
      )
      expect(priced?.unpriced).toBe(0)
    })

    test('a line naming how an ingredient is cut reaches the ingredient, and the cut is kept on the line', async () => {
      const recipe = `E2E Prepared Lines ${stamp}`
      const grass = `Probe Lemongrass ${stamp}`
      names.push(recipe)
      created.push(grass)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: recipe,
          items: [
            { rawName: 'brunoise Unsalted Butter', quantity: 20, unit: 'g' },
            { rawName: `minced ${grass}`, quantity: 10, unit: 'g' },
            { rawName: `${grass}, finely chopped`, quantity: 5, unit: 'g' },
          ],
        },
      ])
      const detail = await request(http)
        .get(`/api/documents/${ids[0]}`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
      expect(
        (detail.body as { unresolved: { rawName: string }[] }).unresolved.map((u) => u.rawName),
      ).toEqual([`minced ${grass}`, `${grass}, finely chopped`])

      const res = await confirmMany(ids, [{ name: grass, unit: 'g' }]).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
      ])
      const added = await prisma.system.ingredient.findMany({
        where: { name: { contains: `Lemongrass ${stamp}` }, organization: { slug: 'golden-fork' } },
      })
      expect(added.map((i) => i.name)).toEqual([grass])
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: recipe },
        include: { ingredients: { include: { ingredient: true }, orderBy: { order: 'asc' } } },
      })
      expect(made.ingredients.map((l) => [l.ingredient.name, l.prepNote])).toEqual([
        ['Unsalted Butter', 'brunoise'],
        [grass, 'minced'],
        [grass, 'finely chopped'],
      ])
    })

    test('a recipe the reading found no lines in is not filed as a recipe costing nothing', async () => {
      const empty = `E2E Nothing Read ${stamp}`
      names.push(empty)
      const ids = await uploadRecipes([{ kind: 'recipe', name: empty, items: [] }])
      const res = await confirmMany(ids).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        {
          id: ids[0],
          code: 'RECIPE_INGREDIENTS_REQUIRED',
          error: 'The recipe lists no ingredients; add at least one before confirming it',
        },
      ])
      expect(await prisma.system.recipe.findFirst({ where: { name: empty } })).toBeNull()
    })

    test('an ingredient added from one recipe is counted in one kind of unit, and a line of another kind is kept as written', async () => {
      const recipe = `E2E Two Kinds Of Garlic ${stamp}`
      const garlic = `Probe Garlic ${stamp}`
      names.push(recipe)
      created.push(garlic)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: recipe,
          items: [
            { rawName: garlic, quantity: 20, unit: 'g' },
            { rawName: garlic.toLowerCase(), quantity: 1, unit: 'cup' },
          ],
        },
      ])
      const res = await confirmMany(ids, [{ name: garlic, unit: 'kg' }]).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: ids[0], status: 'confirmed' },
      ])
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name: recipe },
        include: { ingredients: { orderBy: { order: 'asc' } } },
      })
      expect(
        made.ingredients.map((i) => ({
          quantity: Number(i.quantity),
          unit: i.unit,
          prepNote: i.prepNote,
        })),
      ).toEqual([
        { quantity: 20, unit: 'g', prepNote: null },
        { quantity: 0, unit: 'kg', prepNote: 'as written: 1 cup' },
      ])
      const added = await prisma.system.ingredient.findMany({
        where: { name: { equals: garlic, mode: 'insensitive' } },
      })
      expect(added.map((i) => i.unit)).toEqual(['kg'])
    })

    test('a file nesting recipes deeper than the editor allows stops at the limit and says so', async () => {
      const chain = Array.from({ length: 7 }, (_, i) => `E2E Level ${i} ${stamp}`)
      names.push(...chain)
      const ids = await uploadRecipes(
        chain.map((name, i) => ({
          kind: 'recipe',
          name,
          items:
            i === chain.length - 1
              ? [{ rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }]
              : [{ rawName: chain[i + 1], quantity: 1, unit: 'portion' }],
        })),
      )
      expect(ids).toHaveLength(1)
      const res = await confirmMany(ids).expect(201)
      const results = (res.body as { results: { status?: string; error?: string }[] }).results
      expect(results).toEqual([
        {
          id: ids[0],
          code: 'RECIPE_NESTING_TOO_DEEP',
          error: 'Nesting too deep: 6 levels (maximum 5)',
        },
      ])
      expect(await prisma.system.recipe.count({ where: { name: { in: chain } } })).toBe(0)
    })

    test('a component two dishes of the file share stays a recipe of its own, confirmed first', async () => {
      const one = `E2E Ramen ${stamp}`
      const two = `E2E Udon ${stamp}`
      const stock = `E2E Dashi ${stamp}`
      names.push(one, two, stock)
      const butter = { rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: one,
          items: [butter, { rawName: stock, quantity: 1, unit: 'portion' }],
        },
        {
          kind: 'recipe',
          name: two,
          items: [butter, { rawName: stock, quantity: 2, unit: 'portion' }],
        },
        { kind: 'recipe', name: stock, items: [butter] },
      ])
      expect(ids).toHaveLength(3)
      const res = await confirmMany(ids).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual(
        ids.map((id) => ({ id, status: 'confirmed' })),
      )
      const linked = await prisma.system.recipeComponent.count({
        where: { component: { name: stock } },
      })
      expect(linked).toBe(2)
    })

    test('a component the paper gives no amount for is kept with no quantity like any other line, and costed at the amount entered', async () => {
      const glazed = async (tag: string) => {
        const parent = `E2E Glazed Carrots ${tag} ${stamp}`
        const child = `E2E Honey Glaze ${tag} ${stamp}`
        names.push(parent, child)
        const [id] = await uploadRecipes([
          {
            kind: 'recipe',
            name: parent,
            items: [{ rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }],
            subRecipes: [
              {
                name: child,
                yieldQty: 1,
                yieldUnit: 'cup',
                items: [{ rawName: 'Unsalted Butter', quantity: 320, unit: 'g' }],
              },
            ],
          },
        ])
        return { id, parent, child }
      }
      const issuesOf = async (id: string, body: object) =>
        (
          (
            await request(http)
              .post(`/api/documents/${id}/check`)
              .set('Cookie', goldenForkCookie)
              .set('X-Location-Id', locationId)
              .send(body)
              .expect(200)
          ).body as {
            issues: { severity: string; code: string; part: number | null; line?: number }[]
          }
        ).issues
      const componentsOf = async (name: string) =>
        (
          await prisma.system.recipe.findFirstOrThrow({
            where: { name },
            include: { components: true },
          })
        ).components.map((c) => [c.unit, Number(c.quantity), c.prepNote])

      const kept = await glazed('kept')
      const stored = await prisma.system.extraction.findFirstOrThrow({
        where: { documentId: kept.id },
        orderBy: { createdAt: 'desc' },
      })
      const flagged = stored.payload as { items: Record<string, unknown>[] }
      expect(flagged.items[1]).toEqual({
        rawName: kept.child,
        quantity: 1,
        unit: 'portion',
        amountMissing: true,
      })
      const issues = await issuesOf(kept.id, {})
      expect(issues.filter((i) => i.severity === 'error')).toEqual([])
      expect(
        issues
          .filter((i) => i.part === null && i.line === 1)
          .map(({ severity, code }) => ({ severity, code })),
      ).toEqual([{ severity: 'warning', code: 'QUANTITY_MISSING' }])
      const res = await confirmOne(kept.id, { payload: flagged }).expect(201)
      expect((res.body as { status: string }).status).toBe('confirmed')
      expect(await componentsOf(kept.parent)).toEqual([['portion', 0, null]])
      const card = await request(http)
        .get(
          `/api/recipes/${(await prisma.system.recipe.findFirstOrThrow({ where: { name: kept.parent } })).id}/detail`,
        )
        .set('Cookie', goldenForkCookie)
        .expect(200)
      expect((card.body as { components: { cost: number }[] }).components[0].cost).toBe(0)

      const entered = await glazed('entered')
      const reviewed = {
        ...flagged,
        name: entered.parent,
        subRecipes: [
          {
            ...(flagged as unknown as { subRecipes: object[] }).subRecipes[0],
            name: entered.child,
          },
        ],
        items: [flagged.items[0], { rawName: entered.child, quantity: 3, unit: 'tbsp' }],
      }
      expect(
        (await issuesOf(entered.id, { payload: reviewed })).filter(
          (i) => i.code === 'QUANTITY_MISSING',
        ),
      ).toEqual([])
      const done = await confirmOne(entered.id, { payload: reviewed }).expect(201)
      expect((done.body as { status: string }).status).toBe('confirmed')
      const glaze = await prisma.system.recipe.findFirstOrThrow({ where: { name: entered.child } })
      const made = await prisma.system.recipe.findFirstOrThrow({ where: { name: entered.parent } })
      expect(await componentsOf(entered.parent)).toEqual([['tbsp', 3, null]])
      const priced = await request(http)
        .get(`/api/recipes/${made.id}/detail`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
      const share = (priced.body as { components: { cost: number }[] }).components[0].cost
      expect(share).toBeCloseTo((Number(glaze.totalCost) * 3) / 16, 2)
    })

    test('a sub-recipe named like a recipe the kitchen already has is filed under the name of its dish, and the kitchen recipe is left alone', async () => {
      const parent = `E2E Poke Bowl ${stamp}`
      const own = `Marinara Sauce (${parent})`
      names.push(parent, own)
      const marinara = { name: 'Marinara Sauce', organization: { slug: 'golden-fork' } }
      const kept = await prisma.system.recipe.findFirstOrThrow({
        where: marinara,
        include: { ingredients: true },
      })
      const before = await prisma.system.recipe.count({ where: marinara })
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: parent,
          items: [{ rawName: 'Marinara Sauce', quantity: 1, unit: 'portion' }],
          subRecipes: [
            {
              name: 'Marinara Sauce',
              items: [{ rawName: 'Unsalted Butter', quantity: 5, unit: 'g' }],
            },
          ],
        },
      ])
      const issues = (
        (
          await request(http)
            .post(`/api/documents/${ids[0]}/check`)
            .set('Cookie', goldenForkCookie)
            .set('X-Location-Id', locationId)
            .send({})
            .expect(200)
        ).body as { issues: { severity: string; code: string; message: string }[] }
      ).issues
      expect(issues.filter((i) => i.severity === 'error')).toEqual([])
      expect(issues.find((i) => i.code === 'SUB_RECIPE_RENAMED')?.message).toMatch(
        new RegExp(
          `^Marinara Sauce is already a recipe .+; this one is filed as ${own.replace(/[()]/g, '\\$&')}$`,
        ),
      )
      await confirmOne(ids[0]).expect(201)
      const dish = await prisma.system.recipe.findFirstOrThrow({
        where: { name: parent },
        include: { components: { include: { component: true } } },
      })
      expect(dish.components.map((c) => c.component.name)).toEqual([own])
      const sub = await prisma.system.recipe.findFirstOrThrow({
        where: { name: own },
        include: { ingredients: { include: { ingredient: true } } },
      })
      expect(sub.ingredients.map((l) => [l.ingredient.name, Number(l.quantity), l.unit])).toEqual([
        ['Unsalted Butter', 5, 'g'],
      ])
      const after = await prisma.system.recipe.findFirstOrThrow({
        where: marinara,
        include: { ingredients: true },
      })
      expect(await prisma.system.recipe.count({ where: marinara })).toBe(before)
      expect(after.ingredients).toEqual(kept.ingredients)
    })

    test('a name inside a sub-recipe that reaches no ingredient is offered for mapping, and added when it is not mapped', async () => {
      const parent = `E2E Taro Cups ${stamp}`
      const child = `E2E Ponzu ${stamp}`
      const yuzu = `Probe Yuzu ${stamp}`
      names.push(parent, child)
      created.push(yuzu)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: parent,
          items: [
            { rawName: 'Unsalted Butter', quantity: 10, unit: 'g' },
            { rawName: child, quantity: 1, unit: 'portion' },
          ],
          subRecipes: [{ name: child, items: [{ rawName: yuzu, quantity: 20, unit: 'ml' }] }],
        },
      ])
      const detail = await request(http)
        .get(`/api/documents/${ids[0]}`)
        .set('Cookie', goldenForkCookie)
        .expect(200)
      expect(
        (detail.body as { unresolved: { rawName: string }[] }).unresolved.map((u) => u.rawName),
      ).toEqual([yuzu])
      await confirmOne(ids[0]).expect(201)
      const sub = await prisma.system.recipe.findFirstOrThrow({
        where: { name: child },
        include: { ingredients: { include: { ingredient: true } } },
      })
      expect(
        sub.ingredients.map((l) => [
          l.ingredient.name,
          l.ingredient.unit,
          Number(l.quantity),
          l.unit,
        ]),
      ).toEqual([[yuzu, 'l', 20, 'ml']])
    })

    test('the page may send the one document it edited along with the rest', async () => {
      const edited = `E2E Edited In Review ${stamp}`
      names.push(edited)
      const ids = await uploadRecipes([
        {
          kind: 'recipe',
          name: 'As Extracted',
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'g' }],
        },
      ])
      await request(http)
        .post('/api/documents/confirm-many')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send({
          ids,
          edited: {
            id: ids[0],
            payload: {
              kind: 'recipe',
              name: edited,
              items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'g' }],
            },
          },
        })
        .expect(201)
      expect(await prisma.system.recipe.findFirst({ where: { name: edited } })).not.toBeNull()
    })

    describe('confirming many is held to the same boundaries as confirming one', () => {
      const made: string[] = []
      const planted = async (
        organizationSlug: string,
        locationName: string | null,
        name: string,
      ) => {
        const org = await prisma.system.organization.findUniqueOrThrow({
          where: { slug: organizationSlug },
        })
        const at = locationName
          ? (
              await prisma.system.location.findFirstOrThrow({
                where: { organizationId: org.id, name: locationName },
              })
            ).id
          : null
        const doc = await prisma.system.document.create({
          data: {
            organizationId: org.id,
            locationId: at,
            type: 'recipe',
            fileKey: `e2e-boundary/${name}`,
            fileName: `${name}.json`,
            mimeType: 'application/json',
            size: 1,
            status: 'requires_review',
          },
        })
        await prisma.system.extraction.create({
          data: {
            organizationId: org.id,
            documentId: doc.id,
            payload: {
              kind: 'recipe',
              name,
              items: [{ rawName: `Probe Boundary ${name}`, quantity: 1, unit: 'g' }],
            },
          },
        })
        names.push(name)
        created.push(`Probe Boundary ${name}`)
        made.push(doc.id)
        return doc.id
      }
      const untouched = async (id: string, name: string) => {
        expect((await prisma.system.document.findUniqueOrThrow({ where: { id } })).status).toBe(
          'requires_review',
        )
        expect(await prisma.system.recipe.findFirst({ where: { name } })).toBeNull()
        expect(
          await prisma.system.ingredient.findFirst({ where: { name: `Probe Boundary ${name}` } }),
        ).toBeNull()
      }

      afterAll(async () => {
        await prisma.system.extraction.deleteMany({ where: { documentId: { in: made } } })
        await prisma.system.document.deleteMany({ where: { id: { in: made } } })
      })

      test("another organization's document is not found, and nothing is written in it", async () => {
        const name = `E2E Foreign ${stamp}`
        const id = await planted('bella-cucina', null, name)
        const res = await confirmMany(
          [id],
          [{ name: `Probe Boundary ${name}`, unit: 'kg' }],
        ).expect(201)
        expect((res.body as { results: unknown[] }).results).toEqual([
          { id, code: 'DOCUMENT_NOT_FOUND', error: 'Document not found' },
        ])
        await untouched(id, name)
      })

      test('a manager of one location cannot confirm a document of another', async () => {
        const name = `E2E Airport Only ${stamp}`
        const id = await planted('golden-fork', 'Golden Fork — Airport', name)
        const maria = await login('maria@goldenfork.com')
        const res = await request(http)
          .post('/api/documents/confirm-many')
          .set('Cookie', maria)
          .set('X-Location-Id', locationId)
          .send({ ids: [id], createNames: [{ name: `Probe Boundary ${name}`, unit: 'kg' }] })
          .expect(201)
        expect((res.body as { results: unknown[] }).results).toEqual([
          { id, code: 'DOCUMENT_NOT_FOUND', error: 'Document not found' },
        ])
        await untouched(id, name)
      })

      test('a team member who only reads is refused, and a chef may confirm and add what is missing', async () => {
        const name = `E2E Chef Confirms ${stamp}`
        const id = await planted('golden-fork', 'Golden Fork — Downtown', name)
        const ken = await prisma.system.user.findUniqueOrThrow({
          where: { email: 'ken@goldenfork.com' },
        })
        await prisma.system.user.update({ where: { id: ken.id }, data: { role: 'viewer' } })
        try {
          const viewer = await login('ken@goldenfork.com')
          await request(http)
            .post('/api/documents/confirm-many')
            .set('Cookie', viewer)
            .set('X-Location-Id', locationId)
            .send({ ids: [id], createNames: [{ name: `Probe Boundary ${name}`, unit: 'kg' }] })
            .expect(403)
          await untouched(id, name)
        } finally {
          await prisma.system.user.update({ where: { id: ken.id }, data: { role: ken.role } })
        }
        const chef = await login('ken@goldenfork.com')
        const res = await request(http)
          .post('/api/documents/confirm-many')
          .set('Cookie', chef)
          .set('X-Location-Id', locationId)
          .send({ ids: [id], createNames: [{ name: `Probe Boundary ${name}`, unit: 'kg' }] })
          .expect(201)
        expect((res.body as { results: unknown[] }).results).toEqual([{ id, status: 'confirmed' }])
        const added = await prisma.system.ingredient.findFirstOrThrow({
          where: { name: `Probe Boundary ${name}` },
        })
        expect(added.organizationId).toBe(ken.organizationId)
      })
    })

    test('the request is held to a list of ids and a real yes', async () => {
      await confirmMany([]).expect(400)
      await request(http)
        .post('/api/documents/confirm-many')
        .set('Cookie', goldenForkCookie)
        .send({ ids: ['x'], createMissing: 'false' })
        .expect(400)
      const edited = (value: unknown) =>
        request(http)
          .post('/api/documents/confirm-many')
          .set('Cookie', goldenForkCookie)
          .send({ ids: ['x'], edited: value })
          .expect(400)
      await edited({ id: 7, payload: {} })
      await edited({ id: 'y', payload: {} })
    })
  })

  describe('a file name the storage cannot hold is refused, not thrown', () => {
    test('a very long file name answers 400 naming the problem', async () => {
      const before = await prisma.system.document.count()
      const res = await request(http)
        .post('/api/documents')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .field('type', 'invoice')
        .attach('file', Buffer.from('Item,Qty,Unit,Unit Price\n'), {
          filename: `${'x'.repeat(300)}.csv`,
          contentType: 'text/csv',
        })
        .expect(400)
      expect((res.body as { error: { message: string } }).error.message).toMatch(/file name/i)
      expect(await prisma.system.document.count()).toBe(before)
    })
  })

  describe('with every location active', () => {
    const sendAll = (cookie: string, type: string, body: object, name: string) =>
      request(http)
        .post('/api/documents')
        .set('Cookie', cookie)
        .field('type', type)
        .attach('file', Buffer.from(JSON.stringify(body)), {
          filename: name,
          contentType: 'application/json',
        })

    test('a recipe is uploaded for the whole organization and confirmed as one', async () => {
      const name = `E2E Everywhere Recipe ${Date.now()}`
      const res = await sendAll(
        goldenForkCookie,
        'recipe',
        {
          kind: 'recipe',
          name,
          portions: 2,
          items: [{ rawName: 'Unsalted Butter', quantity: 0.1, unit: 'kg' }],
        },
        'everywhere.json',
      ).expect(201)
      const id = (res.body as { id: string }).id
      try {
        expect((await prisma.system.document.findUniqueOrThrow({ where: { id } })).locationId).toBe(
          null,
        )
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .expect(201)
        const recipe = await prisma.system.recipe.findFirstOrThrow({ where: { name } })
        expect(recipe.locationId).toBe(null)
        await prisma.system.recipe.delete({ where: { id: recipe.id } })
      } finally {
        await prisma.system.document.deleteMany({ where: { id } })
      }
    })

    test('an invoice or a sales report still needs the location that received it', async () => {
      for (const type of ['invoice', 'sales']) {
        await sendAll(goldenForkCookie, type, { kind: type, items: [] }, `${type}.json`).expect(400)
      }
    })

    test('the check says a document of an archived location cannot be confirmed, as the confirm does', async () => {
      const riverside = await prisma.system.location.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: { endsWith: 'Riverside' } },
      })
      const id = await upload(
        'recipe',
        'closed.json',
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'recipe',
            name: `E2E Closed Kitchen ${Date.now()}`,
            items: [{ rawName: 'Unsalted Butter', quantity: 0.1, unit: 'kg' }],
          }),
        ),
        riverside.id,
      )
      try {
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        await prisma.system.location.update({
          where: { id: riverside.id },
          data: { isActive: false },
        })
        const checked = await request(http)
          .post(`/api/documents/${id}/check`)
          .set('Cookie', goldenForkCookie)
          .send({})
          .expect(200)
        expect((checked.body as { issues: unknown[] }).issues).toEqual([
          expect.objectContaining({ severity: 'error', code: 'LOCATION_ARCHIVED' }),
        ])
        const refused = await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .expect(403)
        expect((refused.body as { error: { code: string } }).error.code).toBe('LOCATION_ARCHIVED')
      } finally {
        await prisma.system.location.update({
          where: { id: riverside.id },
          data: { isActive: true },
        })
        await prisma.system.document.deleteMany({ where: { id } })
      }
    })

    test('a menu naming a dish two locations each keep is not given one of them at random', async () => {
      const organization = { slug: 'golden-fork' }
      const org = await prisma.system.organization.findFirstOrThrow({ where: organization })
      const airport = await prisma.system.location.findFirstOrThrow({
        where: { organization, name: { endsWith: 'Airport' } },
      })
      const stamp = Date.now()
      const dish = `E2E Twin Caesar ${stamp}`
      const menuName = `E2E Twin Menu ${stamp}`
      await prisma.system.menuItem.createMany({
        data: [
          { organizationId: org.id, locationId, name: dish, price: 12 },
          { organizationId: org.id, locationId: airport.id, name: dish, price: 15 },
        ],
      })
      const res = await sendAll(
        goldenForkCookie,
        'menu',
        { kind: 'menu', name: menuName, items: [{ name: dish, price: 14 }] },
        'twin.json',
      ).expect(201)
      const id = (res.body as { id: string }).id
      try {
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        const checked = await request(http)
          .post(`/api/documents/${id}/check`)
          .set('Cookie', goldenForkCookie)
          .send({})
          .expect(200)
        const issues = (
          checked.body as { issues: { severity: string; code: string; message: string }[] }
        ).issues
        expect(issues).toEqual([
          expect.objectContaining({ severity: 'error', code: 'DISH_AT_SEVERAL_LOCATIONS' }),
        ])
        expect(issues[0].message).toMatch(/Airport/)
        expect(issues[0].message).toMatch(/Downtown/)
        const refused = await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .expect(409)
        expect((refused.body as { error: { code: string } }).error.code).toBe(
          'DISH_AT_SEVERAL_LOCATIONS',
        )
        expect(await prisma.system.menu.findFirst({ where: { name: menuName } })).toBeNull()
      } finally {
        const menu = await prisma.system.menu.findFirst({ where: { name: menuName } })
        if (menu) {
          await prisma.system.menuItemOnMenu.deleteMany({ where: { menuId: menu.id } })
          await prisma.system.menu.delete({ where: { id: menu.id } })
        }
        await prisma.system.menuItem.deleteMany({ where: { name: dish } })
        await prisma.system.document.deleteMany({ where: { id } })
      }
    })

    test('someone who works at some locations only still chooses one', async () => {
      const maria = await login('maria@goldenfork.com')
      await sendAll(
        maria,
        'menu',
        { kind: 'menu', name: 'Not hers to place', items: [] },
        'menu.json',
      ).expect(400)
    })
  })

  describe('a phrase written where a unit belongs', () => {
    const reviewable = async (name: string, items: object[]) => {
      const id = await upload(
        'recipe',
        'phrase.json',
        'application/json',
        Buffer.from(JSON.stringify({ kind: 'recipe', name, portions: 4, items })),
      )
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      return id
    }

    const linesOf = async (name: string) => {
      const made = await prisma.system.recipe.findFirstOrThrow({
        where: { name },
        include: { ingredients: { include: { ingredient: true } } },
      })
      return {
        id: made.id,
        lines: made.ingredients.map((l) => ({
          name: l.ingredient.name,
          base: l.ingredient.unit,
          quantity: Number(l.quantity),
          unit: l.unit,
          prepNote: l.prepNote,
        })),
      }
    }

    test('does not become the unit of an ingredient the recipe adds, and the line is kept as written', async () => {
      const stamp = Date.now()
      const oil = `Probe Cashew Oil ${stamp}`
      const name = `E2E Fried ${stamp}`
      const id = await reviewable(name, [{ rawName: oil, quantity: 1, unit: 'a splash' }])
      let made: string | undefined
      try {
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ createNames: [{ name: oil, unit: 'l' }] })
          .expect(201)
        const read = await linesOf(name)
        made = read.id
        expect(read.lines).toEqual([
          { name: oil, base: 'l', quantity: 0, unit: 'l', prepNote: 'as written: 1 a splash' },
        ])
      } finally {
        if (made) await prisma.system.recipe.delete({ where: { id: made } })
        await prisma.system.ingredient.deleteMany({ where: { name: oil } })
        await prisma.system.document.deleteMany({ where: { id } })
      }
    })

    test('is named as not a unit on an ingredient the catalogue has, and the line is kept as written', async () => {
      const stamp = Date.now()
      const name = `E2E Seasoned ${stamp}`
      const id = await reviewable(name, [
        { rawName: 'Unsalted Butter', quantity: 1, unit: 'a handful' },
      ])
      let made: string | undefined
      try {
        const checked = await request(http)
          .post(`/api/documents/${id}/check`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({})
          .expect(200)
        expect(
          (checked.body as { issues: { severity: string; message: string }[] }).issues,
        ).toEqual([
          expect.objectContaining({
            severity: 'warning',
            message: expect.stringMatching(/a handful.*not a unit/i),
          }),
        ])
        await request(http)
          .post(`/api/documents/${id}/confirm`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
        const read = await linesOf(name)
        made = read.id
        expect(read.lines).toEqual([
          {
            name: 'Unsalted Butter',
            base: 'kg',
            quantity: 0,
            unit: 'kg',
            prepNote: 'as written: 1 a handful',
          },
        ])
      } finally {
        if (made) await prisma.system.recipe.delete({ where: { id: made } })
        await prisma.system.document.deleteMany({ where: { id } })
      }
    })
  })

  test('a recipe line in a unit its ingredient does not convert to is named before confirming, and a conversion clears it', async () => {
    const stamp = Date.now()
    const id = await upload(
      'recipe',
      'cups.json',
      'application/json',
      Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `E2E Buttered ${stamp}`,
          items: [{ rawName: 'Unsalted Butter', quantity: 0.5, unit: 'cups' }],
        }),
      ),
    )
    await waitForStatus(id, goldenForkCookie, 'requires_review')
    const butter = await prisma.system.ingredient.findFirstOrThrow({
      where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
    })
    let rule = ''
    try {
      const before = await request(http)
        .get(`/api/documents/${id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      expect((before.body as { unconverted: unknown[] }).unconverted).toEqual([
        {
          rawName: 'Unsalted Butter',
          ingredientId: butter.id,
          ingredient: 'Unsalted Butter',
          from: 'cup',
          to: butter.unit,
        },
      ])
      rule = (
        await request(http)
          .post('/api/unit-conversions')
          .set('Cookie', goldenForkCookie)
          .send({ ingredientId: butter.id, fromUnit: 'cup', toUnit: butter.unit, factor: 0.227 })
          .expect(201)
      ).body.id as string
      const after = await request(http)
        .get(`/api/documents/${id}`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .expect(200)
      expect((after.body as { unconverted: unknown[] }).unconverted).toEqual([])
    } finally {
      if (rule) await prisma.system.unitConversion.deleteMany({ where: { id: rule } })
      await prisma.system.document.deleteMany({ where: { id } })
    }
  })

  describe('an invoice line is read in its own unit, priced from the paper, and checked before it moves stock', () => {
    type Said = { severity: string; code: string; message: string; line?: number; field?: string }
    const stamp = Date.now()
    const named = (what: string) => `E2E Paper ${stamp} ${what}`
    const ingredients: string[] = []
    const documents: string[] = []

    const stocked = async (what: string, unit: string, costPerUnit: number) => {
      const org = await prisma.system.organization.findFirstOrThrow({
        where: { slug: 'golden-fork' },
      })
      const made = await prisma.system.ingredient.create({
        data: { organizationId: org.id, name: named(what), unit, costPerUnit },
        select: { id: true, name: true },
      })
      ingredients.push(made.id)
      return made
    }

    const read = async (fileName: string, contentType: string, body: string) => {
      const id = await upload('invoice', fileName, contentType, Buffer.from(body))
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      return id
    }
    const fromJson = (items: object[], paper: object = {}) =>
      read(
        `paper-${stamp}-${documents.length}.json`,
        'application/json',
        JSON.stringify({ kind: 'invoice', ...paper, items }),
      )
    const fromCsv = (rows: string) =>
      read(`paper-${stamp}-${documents.length}.csv`, 'text/csv', rows)

    const extracted = async (id: string) =>
      (
        await request(http)
          .get(`/api/documents/${id}`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
      ).body as {
        extraction: Record<string, unknown> & { items: Record<string, unknown>[] }
        unresolved: { rawName: string }[]
        priceJumps: { line: number }[]
      }
    const said = async (id: string, body: object = {}) =>
      (
        (
          await request(http)
            .post(`/api/documents/${id}/check`)
            .set('Cookie', goldenForkCookie)
            .set('X-Location-Id', locationId)
            .send(body)
            .expect(200)
        ).body as { issues: Said[] }
      ).issues
    const confirmed = (id: string, body: object = {}) =>
      request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(body)
    const statusOf = async (id: string) =>
      (await prisma.system.document.findUniqueOrThrow({ where: { id } })).status
    const invoiceOf = async (id: string) => {
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      return prisma.system.invoice.findFirst({
        where: { documentKey: fileKey },
        include: { items: true },
      })
    }
    const pricedHere = async (ingredientId: string) => {
      const here = await prisma.system.ingredientLocationSettings.findUnique({
        where: { ingredientId_locationId: { ingredientId, locationId } },
      })
      return here?.costPerUnit === null || here?.costPerUnit === undefined
        ? null
        : Number(here.costPerUnit)
    }
    const history = async (ingredientId: string) =>
      (
        await prisma.system.ingredientPriceHistory.findMany({
          where: { ingredientId },
          orderBy: { recordedAt: 'asc' },
        })
      ).map((h) => Number(h.costPerUnit))
    const onHandHere = async (ingredientId: string) => {
      const held = await prisma.system.ingredientLocationStock.findUnique({
        where: { ingredientId_locationId: { ingredientId, locationId } },
      })
      return held ? Number(held.onHand) : 0
    }

    afterAll(async () => {
      const keys = (
        await prisma.system.document.findMany({
          where: { id: { in: documents } },
          select: { fileKey: true },
        })
      ).map((d) => d.fileKey)
      await prisma.system.invoice.deleteMany({ where: { documentKey: { in: keys } } })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
      const all = [
        ...ingredients,
        ...(
          await prisma.system.ingredient.findMany({
            where: { name: { contains: `E2E Paper ${stamp}` } },
            select: { id: true },
          })
        ).map((i) => i.id),
      ]
      const owned = { ingredientId: { in: all } }
      await prisma.system.inventoryTransaction.deleteMany({ where: owned })
      await prisma.system.ingredientLocationStock.deleteMany({ where: owned })
      await prisma.system.ingredientLocationSettings.deleteMany({ where: owned })
      await prisma.system.ingredientPriceHistory.deleteMany({ where: owned })
      await prisma.system.ingredientAlias.deleteMany({
        where: { rawName: { contains: `E2E Paper ${stamp}` } },
      })
      await prisma.system.vendorProduct.deleteMany({
        where: { name: { contains: `E2E Paper ${stamp}` } },
      })
      await prisma.system.ingredient.deleteMany({ where: { id: { in: all } } })
    })

    test('a CS line is read as a case, and confirming it does not move the oil price', async () => {
      const oil = await stocked('Canola Oil', 'l', 8)
      const id = await fromCsv(
        `Item,Qty,Unit,Price\n${named('TOMATO ROMA 25 LB')},2,CS,31.50\n${oil.name},1,CS,$48\n`,
      )
      expect((await extracted(id)).extraction.items.map((line) => line.unit)).toEqual([
        'case',
        'case',
      ])
      expect(await said(id)).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          code: 'UNIT_NOT_CONVERTIBLE',
          line: 1,
          field: 'unit',
        }),
      )
      const done = await confirmed(id).expect(201)
      expect(done.body).toMatchObject({
        status: 'partially_processed',
        unconverted: 1,
        unmapped: 1,
      })
      const after = await prisma.system.ingredient.findUniqueOrThrow({ where: { id: oil.id } })
      expect(Number(after.costPerUnit)).toBe(8)
      expect(await pricedHere(oil.id)).toBeNull()
      expect(await history(oil.id)).toEqual([])
    })

    test('a bare c on an invoice is no cup: the review names it as no unit of measure', async () => {
      const oil = await stocked('Sunflower Oil', 'l', 8)
      const id = await fromJson([{ rawName: oil.name, quantity: 2, unit: 'c', unitPrice: 4 }])
      expect((await extracted(id)).extraction.items[0].unit).toBe('c')
      const issue = (await said(id)).find((i) => i.code === 'UNIT_NOT_CONVERTIBLE')
      expect(issue).toMatchObject({ severity: 'error', line: 0, field: 'unit' })
      expect(issue?.message).toContain('"c" is not a unit of measure')
      await confirmed(id).expect(201)
      expect(await pricedHere(oil.id)).toBeNull()
      expect(await history(oil.id)).toEqual([])
    })

    test('a line that states only a total is priced by that total over the quantity received', async () => {
      const lemons = await stocked('Lemons', 'ea', 0.75)
      const id = await fromCsv(`Item,Qty,Unit,Total\n${lemons.name},2,ea,1.60\n`)
      const [line] = (await extracted(id)).extraction.items
      expect(line).not.toHaveProperty('unitPrice')
      expect(line).toMatchObject({ quantity: 2, unit: 'ea', lineTotal: 1.6 })
      expect(await said(id)).toContainEqual(
        expect.objectContaining({
          severity: 'warning',
          code: 'PRICE_FROM_TOTAL',
          line: 0,
          field: 'unitPrice',
        }),
      )
      const done = await confirmed(id).expect(201)
      expect(done.body).toMatchObject({ status: 'confirmed', applied: 1 })
      expect(await pricedHere(lemons.id)).toBe(0.8)
      expect(await history(lemons.id)).toEqual([0.8])
      expect(Number((await invoiceOf(id))?.items[0].unitPrice)).toBe(0.8)
    })

    test('one lemon stated only by its total of 2.40 is priced at 2.40 each, not 0.80', async () => {
      const lemon = await stocked('Meyer Lemon', 'ea', 2.3)
      const id = await fromJson([{ rawName: lemon.name, quantity: 1, unit: 'ea', lineTotal: 2.4 }])
      await confirmed(id).expect(201)
      expect(await pricedHere(lemon.id)).toBe(2.4)
      expect(await history(lemon.id)).toEqual([2.4])
      expect(Number((await invoiceOf(id))?.items[0].unitPrice)).toBe(2.4)
    })

    test('a price per pound on a case line is refused, not applied to the whole case', async () => {
      const id = await fromCsv(`Item,Qty,Unit,Price\n${named('Beef Chuck')},1,case,$9.50/lb\n`)
      const [line] = (await extracted(id)).extraction.items
      expect(line).toMatchObject({ quantity: 1, unit: 'case', priceUnit: 'lb' })
      expect(line).not.toHaveProperty('unitPrice')
      const issues = await said(id)
      expect(issues).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          code: 'PRICE_UNIT_UNCONVERTIBLE',
          line: 0,
          field: 'unitPrice',
        }),
      )
      expect(issues.map((i) => i.code)).not.toContain('LINE_PRICE_MISSING')
      const refused = await confirmed(id).expect(400)
      expect(refused.body.error.code).toBe('PRICE_UNIT_UNCONVERTIBLE')
      expect(await statusOf(id)).toBe('requires_review')
      expect(await invoiceOf(id)).toBeNull()
    })

    test('a line with neither a price nor a total is refused and the document stays in review', async () => {
      const id = await fromJson([{ rawName: named('Mystery Crate'), quantity: 2, unit: 'kg' }])
      expect(await said(id)).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          code: 'LINE_PRICE_MISSING',
          line: 0,
          field: 'unitPrice',
        }),
      )
      const refused = await confirmed(id).expect(400)
      expect(refused.body.error.code).toBe('LINE_PRICE_MISSING')
      expect(await statusOf(id)).toBe('requires_review')
      expect(await invoiceOf(id)).toBeNull()
    })

    test('a free line with only a zero total receives its stock and sets no price', async () => {
      const limes = await stocked('Free Limes', 'ea', 0.5)
      const id = await fromJson([{ rawName: limes.name, quantity: 3, unit: 'ea', lineTotal: 0 }])
      await confirmed(id).expect(201)
      expect(await onHandHere(limes.id)).toBe(3)
      expect(await pricedHere(limes.id)).toBeNull()
      expect(await history(limes.id)).toEqual([])
    })

    test('a line with no unit for a cheese priced by the kilogram is refused, and stays refused', async () => {
      const parmesan = await stocked('Parmesan', 'kg', 25)
      const id = await fromJson([{ rawName: parmesan.name, quantity: 2, unit: '', unitPrice: 60 }])
      const issue = (await said(id)).find((i) => i.code === 'UNIT_REQUIRED')
      expect(issue).toMatchObject({ severity: 'error', line: 0, field: 'unit' })
      expect(issue?.message).toContain(parmesan.name)
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await confirmed(id).expect(400)
        expect(refused.body.error.code).toBe('UNIT_REQUIRED')
        expect(refused.body.error.message).toContain('line 1')
      }
      expect(await statusOf(id)).toBe('requires_review')
      expect(await onHandHere(parmesan.id)).toBe(0)
      expect(await pricedHere(parmesan.id)).toBeNull()
      expect(await history(parmesan.id)).toEqual([])
      expect(
        await prisma.system.inventoryTransaction.count({ where: { ingredientId: parmesan.id } }),
      ).toBe(0)
    })

    test('an ingredient counted in each takes a line with no unit as its count', async () => {
      const limes = await stocked('Key Limes', 'ea', 0.5)
      const id = await fromJson([{ rawName: limes.name, quantity: 6, unit: '', unitPrice: 0.5 }])
      expect((await said(id)).map((i) => i.code)).not.toContain('UNIT_REQUIRED')
      await confirmed(id).expect(201)
      expect(await onHandHere(limes.id)).toBe(6)
    })

    test('a line with no unit that names no ingredient is added only in a unit the reviewer chooses', async () => {
      const unknown = named('Unknown Powder')
      const id = await fromJson([{ rawName: unknown, quantity: 2, unit: '', unitPrice: 3 }])
      const issues = await said(id)
      expect(issues).toContainEqual(
        expect.objectContaining({ severity: 'warning', code: 'INVOICE_LINE_UNMAPPED', line: 0 }),
      )
      expect(issues.map((i) => i.code)).not.toContain('UNIT_REQUIRED')
      const unchosen = { createNames: [{ name: unknown, unit: '' }] }
      expect(await said(id, unchosen)).toContainEqual(
        expect.objectContaining({ severity: 'error', code: 'INGREDIENT_UNIT_REQUIRED', line: 0 }),
      )
      await confirmed(id, unchosen).expect(400)
      const done = await confirmed(id).expect(201)
      expect(done.body).toMatchObject({ unmapped: 1, added: 0 })
      expect(await prisma.system.ingredient.count({ where: { name: unknown } })).toBe(0)
    })

    test('a price 2.4 times what the location pays is held until that line is accepted', async () => {
      const parmesan = await stocked('Aged Parmesan', 'kg', 25)
      const id = await fromJson([
        { rawName: parmesan.name, quantity: 2, unit: 'kg', unitPrice: 60 },
      ])
      const jump = (await said(id)).find((i) => i.code === 'PRICE_FAR_FROM_USUAL')
      expect(jump).toMatchObject({ severity: 'error', line: 0, field: 'unitPrice' })
      expect(jump?.message).toContain('60')
      expect(jump?.message).toContain('25')
      const held = await confirmed(id).expect(400)
      expect(held.body.error.code).toBe('PRICE_JUMP_NOT_ACCEPTED')
      expect(held.body.error.message).toContain(`${parmesan.name} on line 1`)
      expect(await statusOf(id)).toBe('requires_review')
      expect(await onHandHere(parmesan.id)).toBe(0)
      expect(await history(parmesan.id)).toEqual([])
      await confirmed(id, { acceptedPriceJumps: [0] }).expect(201)
      expect(await pricedHere(parmesan.id)).toBe(60)
      expect(await onHandHere(parmesan.id)).toBe(2)
    })

    test('a price is held from twice or half what the location pays, and not inside that', async () => {
      const cheese = await stocked('Pecorino', 'kg', 10)
      const id = await fromJson(
        [20, 19, 5, 5.5].map((unitPrice) => ({
          rawName: cheese.name,
          quantity: 1,
          unit: 'kg',
          unitPrice,
        })),
      )
      const held = (await said(id)).filter((i) => i.code === 'PRICE_FAR_FROM_USUAL')
      expect(held.map((i) => [i.line, i.severity])).toEqual([
        [0, 'error'],
        [2, 'error'],
      ])
      expect((await extracted(id)).priceJumps.map((j) => j.line)).toEqual([0, 2])
    })

    test('accepting one line accepts no other, an index that no longer jumps is ignored, and a held confirm moves nothing', async () => {
      const ham = await stocked('Ham', 'kg', 10)
      const cod = await stocked('Cod', 'kg', 10)
      const items = [
        { rawName: ham.name, quantity: 1, unit: 'kg', unitPrice: 10 },
        { rawName: cod.name, quantity: 1, unit: 'kg', unitPrice: 10 },
        { rawName: ham.name, quantity: 1, unit: 'kg', unitPrice: 30 },
        { rawName: cod.name, quantity: 1, unit: 'kg', unitPrice: 10 },
        { rawName: cod.name, quantity: 1, unit: 'kg', unitPrice: 40 },
      ]
      const id = await fromJson(items)
      const held = await confirmed(id, { acceptedPriceJumps: [2] }).expect(400)
      expect(held.body.error.code).toBe('PRICE_JUMP_NOT_ACCEPTED')
      expect(held.body.error.message).toContain(`${cod.name} on line 5`)
      expect(await statusOf(id)).toBe('requires_review')
      for (const stock of [ham, cod]) {
        expect(await onHandHere(stock.id)).toBe(0)
        expect(await history(stock.id)).toEqual([])
        expect(
          await prisma.system.inventoryTransaction.count({ where: { ingredientId: stock.id } }),
        ).toBe(0)
      }
      const corrected = {
        kind: 'invoice',
        items: items.map((line, i) => (i === 4 ? { ...line, unitPrice: 10 } : line)),
      }
      await confirmed(id, { payload: corrected, acceptedPriceJumps: [2, 4] }).expect(201)
      expect(await onHandHere(ham.id)).toBe(2)
      expect(await onHandHere(cod.id)).toBe(3)
    })

    test('accepted lines that are not a list of line indexes are refused', async () => {
      const id = await fromJson([
        { rawName: named('Nothing Here'), quantity: 1, unit: 'kg', unitPrice: 1 },
      ])
      for (const acceptedPriceJumps of ['all', [1.5], [-1], [true]]) {
        const refused = await confirmed(id, { acceptedPriceJumps }).expect(400)
        expect(refused.body.error.code).toBe('VALIDATION_ERROR')
      }
      expect(await statusOf(id)).toBe('requires_review')
    })

    test('a line whose total is not its quantity times its price is pointed at, and confirms once corrected', async () => {
      const chicken = await stocked('Chicken Thigh', 'kg', 4.5)
      const line = { rawName: chicken.name, quantity: 2, unit: 'kg', unitPrice: 4.5 }
      const id = await fromJson([{ ...line, lineTotal: 90 }])
      const issue = (await said(id)).find((i) => i.code === 'LINE_ARITHMETIC')
      expect(issue).toMatchObject({ severity: 'warning', line: 0, field: 'lineTotal' })
      expect(issue?.message).toContain('9.00')
      expect(issue?.message).toContain('90.00')
      const corrected = { kind: 'invoice', items: [{ ...line, lineTotal: 9 }] }
      expect((await said(id, { payload: corrected })).map((i) => i.code)).not.toContain(
        'LINE_ARITHMETIC',
      )
      await confirmed(id, { payload: corrected }).expect(201)
      expect(await pricedHere(chicken.id)).toBe(4.5)
    })

    test('a line within a cent of its arithmetic, or with no stated total, is not pointed at', async () => {
      const id = await fromJson(
        [
          { rawName: named('Rounded A'), quantity: 3, unit: 'kg', unitPrice: 0.333, lineTotal: 1 },
          { rawName: named('Rounded B'), quantity: 1, unit: 'kg', unitPrice: 2, lineTotal: 2.01 },
          { rawName: named('No Total'), quantity: 2, unit: 'kg', unitPrice: 4 },
        ],
        { total: 11.02 },
      )
      const codes = (await said(id)).map((i) => i.code)
      expect(codes).not.toContain('LINE_ARITHMETIC')
      expect(codes).not.toContain('INVOICE_TOTAL_MISMATCH')
    })

    test('a printed total that is not the sum of the lines is pointed at, and the invoice keeps the printed figures', async () => {
      const id = await fromJson(
        [
          { rawName: named('Total A'), quantity: 1, unit: 'kg', unitPrice: 10 },
          { rawName: named('Total B'), quantity: 1, unit: 'kg', unitPrice: 20 },
        ],
        { subtotal: 30, total: 33 },
      )
      const issue = (await said(id)).find((i) => i.code === 'INVOICE_TOTAL_MISMATCH')
      expect(issue).toMatchObject({ severity: 'warning', field: 'total' })
      expect(issue?.message).toContain('30.00')
      expect(issue?.message).toContain('33.00')
      await confirmed(id).expect(201)
      const invoice = await invoiceOf(id)
      expect(Number(invoice?.printedSubtotal)).toBe(30)
      expect(Number(invoice?.printedTotal)).toBe(33)
      expect(Number(invoice?.subtotal)).toBe(30)
      expect(Number(invoice?.total)).toBe(30)
    })

    test('an invoice with no printed total keeps the sum of its lines and raises no total warning', async () => {
      const id = await fromJson([
        { rawName: named('Plain'), quantity: 1, unit: 'kg', unitPrice: 10 },
      ])
      expect((await said(id)).map((i) => i.code)).not.toContain('INVOICE_TOTAL_MISMATCH')
      await confirmed(id).expect(201)
      const invoice = await invoiceOf(id)
      expect(invoice?.printedTotal).toBeNull()
      expect(invoice?.printedSubtotal).toBeNull()
      expect(Number(invoice?.total)).toBe(10)
    })

    test('a fuel surcharge stays on the invoice and in its total, and is never made an ingredient', async () => {
      const lemons = await stocked('Charge Lemons', 'ea', 0.5)
      const surcharge = named('Fuel Surcharge')
      const id = await fromCsv(
        `Item,Qty,Unit,Price\n${surcharge},1,each,12.00\n${lemons.name},10,ea,0.50\n`,
      )
      const read = await extracted(id)
      expect(read.extraction.items[0]).toMatchObject({ rawName: surcharge, kind: 'charge' })
      expect(read.extraction.items[1]).not.toHaveProperty('kind')
      expect(read.unresolved.map((u) => u.rawName)).not.toContain(surcharge)
      expect(
        (await said(id, { createNames: [{ name: surcharge, unit: 'ea' }] })).filter(
          (i) => i.line === 0,
        ),
      ).toEqual([])
      const done = await confirmed(id, { createNames: [{ name: surcharge, unit: 'ea' }] }).expect(
        201,
      )
      expect(done.body).toMatchObject({
        status: 'partially_processed',
        applied: 1,
        charges: 1,
        added: 0,
      })
      expect(
        await prisma.system.ingredient.count({
          where: { name: { equals: surcharge, mode: 'insensitive' } },
        }),
      ).toBe(0)
      const invoice = await invoiceOf(id)
      expect(Number(invoice?.total)).toBe(17)
      expect(invoice?.items.find((i) => i.description === surcharge)?.ingredientId).toBeNull()
      expect(await onHandHere(lemons.id)).toBe(10)
    })

    test('a line marked charge receives no stock and writes no price, even when its name is an ingredient', async () => {
      const crates = await stocked('Crate Deposit', 'ea', 1)
      const id = await fromJson([
        { rawName: crates.name, quantity: 2, unit: 'ea', unitPrice: 1, kind: 'charge' },
      ])
      const done = await confirmed(id).expect(201)
      expect(done.body).toMatchObject({ status: 'partially_processed', applied: 0, charges: 1 })
      expect(await onHandHere(crates.id)).toBe(0)
      expect(await history(crates.id)).toEqual([])
      expect(
        await prisma.system.inventoryTransaction.count({ where: { ingredientId: crates.id } }),
      ).toBe(0)
      expect((await invoiceOf(id))?.items[0].ingredientId).toBeNull()
    })

    test('a charge with no keyword and no kind stays a product line the reviewer can see', async () => {
      const id = await fromCsv(`Item,Qty,Unit,Price\n${named('Handling')},1,ea,4\n`)
      expect((await extracted(id)).extraction.items[0]).not.toHaveProperty('kind')
      expect(await said(id)).toContainEqual(
        expect.objectContaining({ code: 'INVOICE_LINE_UNMAPPED', line: 0 }),
      )
    })

    test('a line in a unit of another kind with no conversion is marked, and confirm records it unconverted without moving stock', async () => {
      const flour = await stocked('Bread Flour', 'kg', 2)
      const id = await fromJson([{ rawName: flour.name, quantity: 2, unit: 'cup', unitPrice: 0.5 }])
      expect(await said(id)).toContainEqual(
        expect.objectContaining({ severity: 'error', code: 'UNIT_NOT_CONVERTIBLE', line: 0 }),
      )
      const done = await confirmed(id).expect(201)
      expect(done.body).toMatchObject({ status: 'partially_processed', applied: 0, unconverted: 1 })
      expect(await onHandHere(flour.id)).toBe(0)
    })
  })

  describe('confirm all applies only the parts the reviewer opened', () => {
    const stamp = Date.now()
    const named = (what: string) => `E2E Opened ${stamp} ${what}`
    const fileKeys: string[] = []

    afterAll(async () => {
      const recipes = await prisma.system.recipe.findMany({
        where: { name: { startsWith: `E2E Opened ${stamp}` } },
        select: { id: true },
      })
      const recipeIds = recipes.map((r) => r.id)
      await prisma.system.recipeIngredient.deleteMany({ where: { recipeId: { in: recipeIds } } })
      await prisma.system.recipeComponent.deleteMany({
        where: { OR: [{ parentId: { in: recipeIds } }, { componentId: { in: recipeIds } }] },
      })
      await prisma.system.recipe.deleteMany({ where: { id: { in: recipeIds } } })
      await prisma.system.invoiceItem.deleteMany({
        where: { invoice: { number: { startsWith: `E2E-OPENED-${stamp}` } } },
      })
      await prisma.system.invoice.deleteMany({
        where: { number: { startsWith: `E2E-OPENED-${stamp}` } },
      })
      const added = await prisma.system.ingredient.findMany({
        where: { name: { startsWith: `E2E Opened ${stamp}` } },
        select: { id: true },
      })
      const ingredientIds = added.map((i) => i.id)
      await prisma.system.inventoryTransaction.deleteMany({
        where: { ingredientId: { in: ingredientIds } },
      })
      await prisma.system.ingredientLocationStock.deleteMany({
        where: { ingredientId: { in: ingredientIds } },
      })
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: { in: ingredientIds } },
      })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: { in: ingredientIds } },
      })
      await prisma.system.ingredientAlias.deleteMany({
        where: { rawName: { startsWith: `E2E Opened ${stamp}` } },
      })
      await prisma.system.vendorProduct.deleteMany({
        where: { name: { startsWith: `E2E Opened ${stamp}` } },
      })
      await prisma.system.ingredient.deleteMany({ where: { id: { in: ingredientIds } } })
      await prisma.system.document.deleteMany({ where: { fileKey: { in: fileKeys } } })
    })

    const parts = async (type: string, fileName: string, payloads: unknown[]) => {
      const first = await upload(
        type,
        fileName,
        'application/json',
        Buffer.from(JSON.stringify(payloads)),
      )
      await waitForStatus(first, goldenForkCookie, 'requires_review')
      const { fileKey } = await prisma.system.document.findUniqueOrThrow({ where: { id: first } })
      fileKeys.push(fileKey)
      for (let i = 0; i < 40; i++) {
        const found = await prisma.system.document.findMany({ where: { fileKey } })
        if (found.length >= payloads.length)
          return found.sort((a, b) => a.fileName.localeCompare(b.fileName)).map((d) => d.id)
        await new Promise((r) => setTimeout(r, 250))
      }
      throw new Error(`${fileName} was never split into ${payloads.length} parts`)
    }
    const confirmMany = (body: object) =>
      request(http)
        .post('/api/documents/confirm-many')
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(body)
    const confirmOne = (id: string, body: object) =>
      request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(body)

    test('a part nobody opened stays in review with its reading, and none of its names is added', async () => {
      const [one, two] = await parts('invoice', `opened-${stamp}.json`, [
        {
          kind: 'invoice',
          number: `E2E-OPENED-${stamp}-A`,
          items: [{ rawName: named('Saffron'), quantity: 1, unit: 'kg', unitPrice: 4 }],
        },
        {
          kind: 'invoice',
          number: `E2E-OPENED-${stamp}-B`,
          items: [{ rawName: named('Sumac'), quantity: 2, unit: 'kg', unitPrice: 3 }],
        },
      ])
      const before = await prisma.system.extraction.findFirstOrThrow({
        where: { documentId: two },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })

      const res = await confirmMany({
        ids: [one],
        createNames: [
          { name: named('Saffron'), unit: 'kg' },
          { name: named('Sumac'), unit: 'kg' },
        ],
      }).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: one, status: 'confirmed' },
      ])
      expect((await prisma.system.document.findUniqueOrThrow({ where: { id: two } })).status).toBe(
        'requires_review',
      )
      const after = await prisma.system.extraction.findFirstOrThrow({
        where: { documentId: two },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
      expect(after.id).toBe(before.id)
      expect(after.payload).toEqual(before.payload)
      expect(await prisma.system.ingredient.count({ where: { name: named('Saffron') } })).toBe(1)
      expect(await prisma.system.ingredient.count({ where: { name: named('Sumac') } })).toBe(0)

      await confirmOne(two, { createNames: [{ name: named('Sumac'), unit: 'kg' }] }).expect(201)
      expect(await prisma.system.ingredient.count({ where: { name: named('Sumac') } })).toBe(1)
    })

    test('a recipe of a part nobody opened is not added as an ingredient by the part that names it', async () => {
      const pesto = named('Pesto')
      const [pasta, , sauce] = await parts('recipe', `opened-recipes-${stamp}.json`, [
        {
          kind: 'recipe',
          name: named('Pasta'),
          items: [
            { rawName: pesto, quantity: 30, unit: 'g' },
            { rawName: 'Unsalted Butter', quantity: 10, unit: 'g' },
          ],
        },
        {
          kind: 'recipe',
          name: named('Bruschetta'),
          items: [{ rawName: pesto, quantity: 20, unit: 'g' }],
        },
        {
          kind: 'recipe',
          name: pesto,
          yieldQty: 200,
          yieldUnit: 'g',
          items: [{ rawName: named('Pine Nut'), quantity: 50, unit: 'g' }],
        },
      ])

      const refused = await confirmMany({
        ids: [pasta],
        createNames: [{ name: pesto, unit: 'g' }],
      }).expect(201)
      expect((refused.body as { results: unknown[] }).results).toEqual([
        {
          id: pasta,
          code: 'INGREDIENT_NOT_CREATED_UNREVIEWED',
          error: expect.stringContaining(pesto),
        },
      ])
      expect(
        await prisma.system.ingredient.count({
          where: { name: { in: [pesto, named('Pine Nut')] } },
        }),
      ).toBe(0)
      expect(
        (await prisma.system.document.findUniqueOrThrow({ where: { id: sauce } })).status,
      ).toBe('requires_review')

      await confirmOne(sauce, { createNames: [{ name: named('Pine Nut'), unit: 'g' }] }).expect(201)
      expect(await prisma.system.ingredient.count({ where: { name: named('Pine Nut') } })).toBe(1)

      const later = await confirmMany({
        ids: [pasta],
        createNames: [{ name: pesto, unit: 'g' }],
      }).expect(201)
      expect((later.body as { results: unknown[] }).results).toEqual([
        { id: pasta, status: 'confirmed' },
      ])
      expect(await prisma.system.ingredient.count({ where: { name: pesto } })).toBe(0)
    })

    test('an id that is not a part of the file is refused, and stays in review', async () => {
      const [one] = await parts('invoice', `opened-one-${stamp}.json`, [
        {
          kind: 'invoice',
          number: `E2E-OPENED-${stamp}-C`,
          items: [{ rawName: named('Mace'), quantity: 1, unit: 'kg', unitPrice: 2 }],
        },
      ])
      const [stranger] = await parts('invoice', `opened-other-${stamp}.json`, [
        {
          kind: 'invoice',
          number: `E2E-OPENED-${stamp}-D`,
          items: [{ rawName: named('Clove'), quantity: 1, unit: 'kg', unitPrice: 2 }],
        },
      ])
      const res = await confirmMany({ ids: [one, stranger] }).expect(201)
      expect((res.body as { results: unknown[] }).results).toEqual([
        { id: one, status: 'partially_processed' },
        {
          id: stranger,
          code: 'DOCUMENT_NOT_IN_FILE',
          error: expect.stringContaining('not a part of the file'),
        },
      ])
      expect(
        (await prisma.system.document.findUniqueOrThrow({ where: { id: stranger } })).status,
      ).toBe('requires_review')
      expect(
        await prisma.system.invoice.count({ where: { number: `E2E-OPENED-${stamp}-D` } }),
      ).toBe(0)
    })

    test('each opened part is confirmed with the matches accepted on it, and accepted names each document of ids once', async () => {
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
      })
      const before = await snapshotIngredient(butter.id)
      try {
        const [one, two] = await parts('invoice', `opened-accepts-${stamp}.json`, [
          {
            kind: 'invoice',
            number: `E2E-OPENED-${stamp}-E`,
            items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: 9.5 }],
          },
          {
            kind: 'invoice',
            number: `E2E-OPENED-${stamp}-F`,
            items: [{ rawName: 'Unsalted Butters', quantity: 1, unit: 'kg', unitPrice: 9.5 }],
          },
        ])
        const accepted = [{ id: two, acceptedMatches: [{ line: 0, ingredientId: butter.id }] }]
        const refusedWith = (res: request.Response) =>
          (res.body as { error: { code: string } }).error.code
        const codes = (res: request.Response) =>
          (res.body as { results: { code?: string }[] }).results.map((r) => r.code)

        const stranger = await confirmMany({ ids: [one], accepted }).expect(400)
        expect(refusedWith(stranger)).toBe('VALIDATION_ERROR')
        const twice = [...accepted, ...accepted]
        const repeated = await confirmMany({ ids: [one, two], accepted: twice }).expect(400)
        expect(refusedWith(repeated)).toBe('VALIDATION_ERROR')

        expect(codes(await confirmMany({ ids: [two] }).expect(201))).toEqual(['MATCH_NOT_ACCEPTED'])
        const { payload } = await prisma.system.extraction.findFirstOrThrow({
          where: { documentId: two },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
        const overruled = await confirmMany({
          ids: [two],
          edited: { id: two, payload, acceptedMatches: [] },
          accepted,
        }).expect(201)
        expect(codes(overruled)).toEqual(['MATCH_NOT_ACCEPTED'])

        const done = await confirmMany({ ids: [one, two], accepted }).expect(201)
        expect((done.body as { results: unknown[] }).results).toEqual([
          { id: one, status: 'confirmed' },
          { id: two, status: 'confirmed' },
        ])
      } finally {
        await restoreIngredient(before)
      }
    })
  })

  describe('new ingredients are added one by one, each in the unit chosen for it', () => {
    const stamp = Date.now()
    const named = (what: string) => `E2E Chosen ${stamp} ${what}`
    const documents: string[] = []
    type Said = {
      issues: { severity: string; code: string; message: string; line?: number }[]
      newNames: {
        rawName: string
        name: string
        unit: string | null
        at: { part: number | null; line: number }[]
      }[]
    }

    afterAll(async () => {
      await prisma.system.invoiceItem.deleteMany({
        where: { invoice: { number: { startsWith: `E2E-CHOSEN-${stamp}` } } },
      })
      await prisma.system.invoice.deleteMany({
        where: { number: { startsWith: `E2E-CHOSEN-${stamp}` } },
      })
      const added = await prisma.system.ingredient.findMany({
        where: { name: { startsWith: `E2E Chosen ${stamp}` } },
        select: { id: true },
      })
      const ids = added.map((i) => i.id)
      await prisma.system.inventoryTransaction.deleteMany({ where: { ingredientId: { in: ids } } })
      await prisma.system.ingredientLocationStock.deleteMany({
        where: { ingredientId: { in: ids } },
      })
      await prisma.system.ingredientLocationSettings.deleteMany({
        where: { ingredientId: { in: ids } },
      })
      await prisma.system.ingredientPriceHistory.deleteMany({
        where: { ingredientId: { in: ids } },
      })
      await prisma.system.ingredientAlias.deleteMany({
        where: { rawName: { startsWith: `E2E Chosen ${stamp}` } },
      })
      await prisma.system.ingredient.deleteMany({ where: { id: { in: ids } } })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    })

    const reviewable = async (payload: unknown) => {
      const id = await upload(
        'invoice',
        `chosen-${stamp}-${documents.length}.json`,
        'application/json',
        Buffer.from(JSON.stringify(payload)),
      )
      documents.push(id)
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      return id
    }
    const said = async (id: string, body: object = {}) =>
      (
        await request(http)
          .post(`/api/documents/${id}/check`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send(body)
          .expect(200)
      ).body as Said
    const confirmed = (id: string, body: object = {}) =>
      request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(body)

    test('only the names listed are added, each in the unit and category chosen for it', async () => {
      const basil = named('Thai Basil')
      const lime = named('Lime Leaf')
      const produce = await prisma.system.category.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Produce', kind: 'ingredient' },
      })
      const mains = await prisma.system.category.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Mains', kind: 'recipe' },
      })
      const id = await reviewable({
        kind: 'invoice',
        number: `E2E-CHOSEN-${stamp}-1`,
        items: [
          { rawName: basil, quantity: 2, unit: 'kg', unitPrice: 6 },
          { rawName: lime, quantity: 1, unit: 'l', unitPrice: 3 },
        ],
      })
      expect((await said(id)).newNames).toEqual([
        { rawName: basil, name: basil, unit: 'kg', at: [{ part: null, line: 0 }] },
        { rawName: lime, name: lime, unit: 'l', at: [{ part: null, line: 1 }] },
      ])
      const listed = { createNames: [{ name: basil, unit: 'g', categoryId: produce.id }] }
      expect(
        (await said(id, listed)).issues
          .filter((i) => i.line !== undefined)
          .map(({ severity, code, line }) => ({ severity, code, line })),
      ).toEqual([
        { severity: 'warning', code: 'INGREDIENT_ADDED', line: 0 },
        { severity: 'warning', code: 'INVOICE_LINE_UNMAPPED', line: 1 },
      ])

      const wrongKind = await confirmed(id, {
        createNames: [{ name: basil, unit: 'g', categoryId: mains.id }],
      }).expect(400)
      expect((wrongKind.body as { error: { code: string } }).error.code).toBe(
        'CATEGORY_KIND_MISMATCH',
      )
      const notAUnit = await confirmed(id, {
        createNames: [{ name: basil, unit: 'bushel' }],
      }).expect(400)
      expect((notAUnit.body as { error: { code: string } }).error.code).toBe(
        'UNIT_NOT_IN_CATALOGUE',
      )

      const done = await confirmed(id, listed).expect(201)
      expect(done.body).toMatchObject({ applied: 1, unmapped: 1, added: 1 })
      const added = await prisma.system.ingredient.findFirstOrThrow({ where: { name: basil } })
      expect([added.unit, added.categoryId]).toEqual(['g', produce.id])
      const stock = await prisma.system.ingredientLocationStock.findUniqueOrThrow({
        where: { ingredientId_locationId: { ingredientId: added.id, locationId } },
      })
      expect(Number(stock.onHand)).toBe(2000)
      expect(await prisma.system.ingredient.count({ where: { name: lime } })).toBe(0)
    })

    test('a request that still sends createMissing is refused, naming createNames', async () => {
      const galangal = named('Galangal')
      const id = await reviewable({
        kind: 'invoice',
        number: `E2E-CHOSEN-${stamp}-2`,
        items: [{ rawName: galangal, quantity: 1, unit: 'kg', unitPrice: 5 }],
      })
      const refused = [
        await request(http)
          .post(`/api/documents/${id}/check`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ createMissing: true })
          .expect(400),
        await confirmed(id, { createMissing: true }).expect(400),
        await confirmed(id, { createMissing: false }).expect(400),
        await request(http)
          .post('/api/documents/confirm-many')
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .send({ ids: [id], createMissing: true })
          .expect(400),
      ]
      for (const res of refused) expect(JSON.stringify(res.body)).toContain('createNames')
      expect(await prisma.system.ingredient.count({ where: { name: galangal } })).toBe(0)
      expect((await prisma.system.document.findUniqueOrThrow({ where: { id } })).status).toBe(
        'requires_review',
      )
    })

    test('a name listed that is already in the catalogue is not added a second time', async () => {
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
      })
      const snap = await snapshotIngredient(butter.id)
      const id = await reviewable({
        kind: 'invoice',
        number: `E2E-CHOSEN-${stamp}-3`,
        items: [
          {
            rawName: 'Unsalted Butter',
            quantity: 1,
            unit: 'kg',
            unitPrice: Number(butter.costPerUnit) || 9.5,
          },
        ],
      })
      try {
        const done = await confirmed(id, {
          createNames: [{ name: 'Unsalted Butter', unit: 'kg' }],
          acceptedPriceJumps: [0],
        }).expect(201)
        expect(done.body).toMatchObject({ applied: 1, added: 0 })
        expect(
          await prisma.system.ingredient.count({
            where: {
              organizationId: butter.organizationId,
              name: { equals: 'Unsalted Butter', mode: 'insensitive' },
            },
          }),
        ).toBe(1)
      } finally {
        await restoreIngredient(snap)
      }
    })
  })
  describe('a file uploaded twice is recognised by its bytes', () => {
    const stamp = Date.now()
    const made: string[] = []
    const csv = (what: string) =>
      Buffer.from(`Item,Qty,Unit,Price\nE2E Twice ${stamp} ${what},2,kg,3.00\n`)
    type Sent = {
      id: string
      status: string
      duplicateOf: { id: string; file: string; uploadedAt: string; status: string }[]
    }
    const send = async (
      fileName: string,
      body: Buffer,
      cookie = goldenForkCookie,
      at = locationId,
      contentType = 'text/csv',
    ) => {
      const res = await request(http)
        .post('/api/documents')
        .set('Cookie', cookie)
        .set('X-Location-Id', at)
        .field('type', 'invoice')
        .attach('file', body, { filename: fileName, contentType })
        .expect(201)
      const sent = res.body as Sent
      made.push(sent.id)
      return sent
    }
    const latest = (documentId: string) =>
      prisma.system.extraction.findFirstOrThrow({
        where: { documentId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
    const spied = () => jest.spyOn(app.get<DocumentExtractor>(DOCUMENT_EXTRACTOR), 'extract')
    const readsOf = (spy: ReturnType<typeof spied>, prefix: string) =>
      spy.mock.calls.filter(([input]) => input.fileName.startsWith(prefix)).length

    afterAll(async () => {
      await prisma.system.document.deleteMany({ where: { id: { in: made } } })
    })

    test('the same bytes under another name are flagged with the earlier document and read once', async () => {
      const read = spied()
      try {
        const first = await send(`twice-a-${stamp}.csv`, csv('Basil'))
        expect(first.duplicateOf).toEqual([])
        await waitForStatus(first.id, goldenForkCookie, 'requires_review')
        const second = await send(`twice-b-${stamp}.csv`, csv('Basil'))
        expect(second.duplicateOf).toEqual([
          {
            id: first.id,
            file: `twice-a-${stamp}.csv`,
            uploadedAt: expect.any(String),
            status: 'requires_review',
          },
        ])
        expect(await waitForStatus(second.id, goldenForkCookie, 'requires_review')).toBe(
          'requires_review',
        )
        expect(readsOf(read, 'twice-')).toBe(1)
        const copied = await latest(second.id)
        expect(copied.reusedFrom).toBe(first.id)
        expect(copied.payload).toEqual((await latest(first.id)).payload)
        const listed = await request(http)
          .get('/api/documents?limit=200')
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        const row = (
          listed.body as { data: { id: string; reusedFrom: string | null }[] }
        ).data.find((d) => d.id === second.id)
        expect(row?.reusedFrom).toBe(first.id)
        const detail = await request(http)
          .get(`/api/documents/${second.id}`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(200)
        expect((detail.body as { reusedFrom: string | null }).reusedFrom).toBe(first.id)
      } finally {
        read.mockRestore()
      }
    })

    test('reading again calls the model for that document only, and the earlier one keeps its reading', async () => {
      const read = spied()
      try {
        const first = await send(`again-a-${stamp}.csv`, csv('Dill'))
        await waitForStatus(first.id, goldenForkCookie, 'requires_review')
        const second = await send(`again-b-${stamp}.csv`, csv('Dill'))
        await waitForStatus(second.id, goldenForkCookie, 'requires_review')
        expect(readsOf(read, 'again-')).toBe(1)
        const earlier = await latest(first.id)

        const res = await request(http)
          .post(`/api/documents/${second.id}/read-again`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(201)
        expect(res.body).toEqual({ id: second.id, status: 'queued' })
        expect(await waitForStatus(second.id, goldenForkCookie, 'requires_review')).toBe(
          'requires_review',
        )
        expect(readsOf(read, 'again-')).toBe(2)
        expect(
          read.mock.calls.filter(([input]) => input.fileName === `again-b-${stamp}.csv`),
        ).toHaveLength(1)
        expect((await latest(second.id)).reusedFrom).toBeNull()
        expect(await latest(first.id)).toEqual(earlier)

        const refused = await request(http)
          .post(`/api/documents/${first.id}/read-again`)
          .set('Cookie', goldenForkCookie)
          .set('X-Location-Id', locationId)
          .expect(409)
        expect((refused.body as { error: { code: string } }).error.code).toBe('DOCUMENT_NOT_REUSED')
      } finally {
        read.mockRestore()
      }
    })

    test('two different files under one name are not flagged', async () => {
      const first = await send(`same-name-${stamp}.csv`, csv('Chive'))
      await waitForStatus(first.id, goldenForkCookie, 'requires_review')
      const second = await send(`same-name-${stamp}.csv`, csv('Chervil'))
      expect(second.duplicateOf).toEqual([])
      await waitForStatus(second.id, goldenForkCookie, 'requires_review')
      expect((await latest(second.id)).reusedFrom).toBeNull()
    })

    test('the same file in another organization is neither reported nor reused', async () => {
      const bella = await prisma.system.location.findFirstOrThrow({
        where: { organization: { slug: 'bella-cucina' } },
      })
      const ours = await send(`shared-${stamp}.csv`, csv('Sorrel'))
      await waitForStatus(ours.id, goldenForkCookie, 'requires_review')
      const theirs = await send(`shared-${stamp}.csv`, csv('Sorrel'), bellaCucinaCookie, bella.id)
      expect(theirs.duplicateOf).toEqual([])
      expect(await waitForStatus(theirs.id, bellaCucinaCookie, 'requires_review')).toBe(
        'requires_review',
      )
      expect((await latest(theirs.id)).reusedFrom).toBeNull()
    })

    test("a person's correction is never what a later upload of the same file reuses", async () => {
      const read = spied()
      try {
        const first = await send(`corrected-a-${stamp}.csv`, csv('Lovage'))
        await waitForStatus(first.id, goldenForkCookie, 'requires_review')
        const model = await latest(first.id)
        await prisma.system.extraction.create({
          data: {
            organizationId: model.organizationId,
            documentId: first.id,
            payload: { kind: 'invoice', items: [] },
            model: null,
          },
        })
        const second = await send(`corrected-b-${stamp}.csv`, csv('Lovage'))
        await waitForStatus(second.id, goldenForkCookie, 'requires_review')
        expect(readsOf(read, 'corrected-')).toBe(1)
        const copied = await latest(second.id)
        expect(copied.reusedFrom).toBe(first.id)
        expect(copied.payload).toEqual(model.payload)
      } finally {
        read.mockRestore()
      }
    })

    test('a file that was read as several parts is flagged but read again, not reused', async () => {
      const read = spied()
      try {
        const body = Buffer.from(
          JSON.stringify([
            {
              kind: 'invoice',
              number: `E2E-TWICE-${stamp}-A`,
              items: [{ rawName: `E2E Twice ${stamp} Rue`, quantity: 1, unit: 'kg', unitPrice: 2 }],
            },
            {
              kind: 'invoice',
              number: `E2E-TWICE-${stamp}-B`,
              items: [
                { rawName: `E2E Twice ${stamp} Mace`, quantity: 1, unit: 'kg', unitPrice: 2 },
              ],
            },
          ]),
        )
        const first = await send(
          `several-a-${stamp}.json`,
          body,
          goldenForkCookie,
          locationId,
          'application/json',
        )
        await waitForStatus(first.id, goldenForkCookie, 'requires_review')
        const { fileKey } = await prisma.system.document.findUniqueOrThrow({
          where: { id: first.id },
        })
        for (let i = 0; i < 40; i++) {
          if ((await prisma.system.document.count({ where: { fileKey } })) >= 2) break
          await new Promise((r) => setTimeout(r, 250))
        }
        const earlierParts = await prisma.system.document.findMany({ where: { fileKey } })
        made.push(...earlierParts.map((d) => d.id))
        expect(earlierParts.length).toBeGreaterThanOrEqual(2)

        const second = await send(
          `several-b-${stamp}.json`,
          body,
          goldenForkCookie,
          locationId,
          'application/json',
        )
        expect(second.duplicateOf.length).toBeGreaterThan(0)
        await waitForStatus(second.id, goldenForkCookie, 'requires_review')
        expect(readsOf(read, 'several-')).toBe(2)
        const secondKey = (
          await prisma.system.document.findUniqueOrThrow({ where: { id: second.id } })
        ).fileKey
        for (let i = 0; i < 40; i++) {
          if ((await prisma.system.document.count({ where: { fileKey: secondKey } })) >= 2) break
          await new Promise((r) => setTimeout(r, 250))
        }
        const laterParts = await prisma.system.document.findMany({ where: { fileKey: secondKey } })
        made.push(...laterParts.map((d) => d.id))
        for (const part of laterParts) expect((await latest(part.id)).reusedFrom).toBeNull()
      } finally {
        read.mockRestore()
      }
    })

    test('a document from before fingerprints is never flagged or reused', async () => {
      const org = await prisma.system.organization.findUniqueOrThrow({
        where: { slug: 'golden-fork' },
      })
      const old = await prisma.system.document.create({
        data: {
          organizationId: org.id,
          locationId,
          type: 'invoice',
          fileKey: `e2e-unprinted/${stamp}`,
          fileName: `unprinted-${stamp}.csv`,
          mimeType: 'text/csv',
          size: 1,
          status: 'requires_review',
          extractions: {
            create: {
              organizationId: org.id,
              payload: { kind: 'invoice', items: [] },
              model: 'stub',
            },
          },
        },
      })
      made.push(old.id)
      const sent = await send(`unprinted-new-${stamp}.csv`, csv('Tarragon'))
      expect(sent.duplicateOf.map((d) => d.id)).not.toContain(old.id)
      await waitForStatus(sent.id, goldenForkCookie, 'requires_review')
      expect((await latest(sent.id)).reusedFrom).toBeNull()
    })

    test('the same file at another location is neither reported nor reused, and is read there', async () => {
      const read = spied()
      try {
        const riverside = await prisma.system.location.findFirstOrThrow({
          where: { organization: { slug: 'golden-fork' }, name: { endsWith: 'Riverside' } },
        })
        const first = await send(`elsewhere-a-${stamp}.csv`, csv('Fennel'))
        await waitForStatus(first.id, goldenForkCookie, 'requires_review')
        const second = await send(
          `elsewhere-b-${stamp}.csv`,
          csv('Fennel'),
          goldenForkCookie,
          riverside.id,
        )
        expect(second.duplicateOf).toEqual([])
        expect(await waitForStatus(second.id, goldenForkCookie, 'requires_review')).toBe(
          'requires_review',
        )
        expect(readsOf(read, 'elsewhere-')).toBe(2)
        expect((await latest(second.id)).reusedFrom).toBeNull()
      } finally {
        read.mockRestore()
      }
    })

    test('the same recipe file twice under All locations is flagged and its reading reused', async () => {
      const read = spied()
      const body = Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `E2E Twice ${stamp} Gremolata`,
          items: [{ rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }],
        }),
      )
      const everywhere = async (fileName: string) => {
        const res = await request(http)
          .post('/api/documents')
          .set('Cookie', goldenForkCookie)
          .field('type', 'recipe')
          .attach('file', body, { filename: fileName, contentType: 'application/json' })
          .expect(201)
        const sent = res.body as Sent
        made.push(sent.id)
        return sent
      }
      try {
        const first = await everywhere(`everywhere-a-${stamp}.json`)
        await waitForStatus(first.id, goldenForkCookie, 'requires_review')
        const second = await everywhere(`everywhere-b-${stamp}.json`)
        expect(second.duplicateOf.map((d) => d.id)).toEqual([first.id])
        expect(await waitForStatus(second.id, goldenForkCookie, 'requires_review')).toBe(
          'requires_review',
        )
        expect(readsOf(read, 'everywhere-')).toBe(1)
        expect((await latest(second.id)).reusedFrom).toBe(first.id)
      } finally {
        read.mockRestore()
      }
    })
  })

  describe('the review shows what each invoice line matched, and a weak match waits for an accept', () => {
    const stamp = Date.now()
    const documents: string[] = []

    afterAll(async () => {
      await prisma.system.invoiceItem.deleteMany({
        where: { invoice: { number: { startsWith: `E2E-MATCH-${stamp}` } } },
      })
      await prisma.system.invoice.deleteMany({
        where: { number: { startsWith: `E2E-MATCH-${stamp}` } },
      })
      await prisma.system.ingredientAlias.deleteMany({
        where: { rawName: { startsWith: `E2E Match ${stamp}` } },
      })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    })

    test('a plural match carries via plural and is refused until that ingredient is accepted', async () => {
      const organization = { slug: 'golden-fork' }
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Unsalted Butter' },
      })
      const eggs = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Eggs' },
      })
      const butterBefore = await snapshotIngredient(butter.id)
      const eggsBefore = await snapshotIngredient(eggs.id)
      const id = await upload(
        'invoice',
        `match-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'invoice',
            number: `E2E-MATCH-${stamp}-1`,
            items: [
              { rawName: 'Unsalted Butters', quantity: 1, unit: 'kg', unitPrice: 9.5 },
              { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.35 },
              { rawName: `E2E Match ${stamp} Mystery`, quantity: 1, unit: 'kg', unitPrice: 2 },
            ],
          }),
        ),
      )
      documents.push(id)
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const as = (req: request.Test) =>
        req.set('Cookie', goldenForkCookie).set('X-Location-Id', locationId)
      try {
        const detail = await as(request(http).get(`/api/documents/${id}`)).expect(200)
        expect((detail.body as { matches: unknown[] }).matches).toEqual([
          {
            line: 0,
            ingredient: { id: butter.id, name: 'Unsalted Butter', unit: butter.unit },
            via: 'plural',
            conflict: null,
            needsAccept: true,
          },
          {
            line: 1,
            ingredient: { id: eggs.id, name: 'Eggs', unit: eggs.unit },
            via: 'name',
            conflict: null,
            needsAccept: false,
          },
          { line: 2, ingredient: null, via: null, conflict: null, needsAccept: false },
        ])

        const said = async (body: object) =>
          (
            (
              await as(request(http).post(`/api/documents/${id}/check`))
                .send(body)
                .expect(200)
            ).body as { issues: { code: string; line?: number }[] }
          ).issues
        expect(await said({})).toContainEqual(
          expect.objectContaining({ code: 'MATCH_NOT_ACCEPTED', line: 0 }),
        )
        expect(
          (await said({ acceptedMatches: [{ line: 0, ingredientId: butter.id }] })).map(
            (i) => i.code,
          ),
        ).not.toContain('MATCH_NOT_ACCEPTED')

        const confirm = (body: object) =>
          as(request(http).post(`/api/documents/${id}/confirm`)).send({
            acceptedPriceJumps: [0, 1],
            ...body,
          })
        const refused = await confirm({}).expect(400)
        expect((refused.body as { error: { code: string; message: string } }).error).toMatchObject({
          code: 'MATCH_NOT_ACCEPTED',
          message: expect.stringContaining('Unsalted Butters (line 1) reads as Unsalted Butter'),
        })
        const elsewhere = await confirm({
          acceptedMatches: [{ line: 0, ingredientId: eggs.id }],
        }).expect(400)
        expect((elsewhere.body as { error: { code: string } }).error.code).toBe(
          'MATCH_NOT_ACCEPTED',
        )
        expect(await snapshotIngredient(butter.id)).toEqual(butterBefore)

        const done = await confirm({
          acceptedMatches: [{ line: 0, ingredientId: butter.id }],
        }).expect(201)
        expect(done.body).toMatchObject({ applied: 2, unmapped: 1 })
      } finally {
        await restoreIngredient(butterBefore)
        await restoreIngredient(eggsBefore)
      }
    })

    test('an accept stops counting when the line is mapped to another ingredient, and confirm-many carries it', async () => {
      const organization = { slug: 'golden-fork' }
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Unsalted Butter' },
      })
      const eggs = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Eggs' },
      })
      const butterBefore = await snapshotIngredient(butter.id)
      const eggsBefore = await snapshotIngredient(eggs.id)
      const id = await upload(
        'invoice',
        `match-moved-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'invoice',
            number: `E2E-MATCH-${stamp}-2`,
            items: [{ rawName: 'Unsalted Butters', quantity: 1, unit: 'kg', unitPrice: 9.5 }],
          }),
        ),
      )
      documents.push(id)
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const as = (req: request.Test) =>
        req.set('Cookie', goldenForkCookie).set('X-Location-Id', locationId)
      try {
        const detail = await as(request(http).get(`/api/documents/${id}`)).expect(200)
        const payload = (detail.body as { extraction: { items: object[] } }).extraction
        const moved = {
          ...payload,
          items: [{ ...payload.items[0], rawName: 'Egg' }],
        }
        const accepted = [{ line: 0, ingredientId: butter.id }]
        const codes = async (body: object) =>
          (
            (
              await as(request(http).post(`/api/documents/${id}/check`))
                .send(body)
                .expect(200)
            ).body as { issues: { code: string }[] }
          ).issues.map((i) => i.code)
        expect(await codes({ payload, acceptedMatches: accepted })).not.toContain(
          'MATCH_NOT_ACCEPTED',
        )
        expect(await codes({ payload: moved, acceptedMatches: accepted })).toContain(
          'MATCH_NOT_ACCEPTED',
        )

        const refused = await as(request(http).post('/api/documents/confirm-many'))
          .send({ ids: [id], edited: { id, payload } })
          .expect(201)
        expect(
          (refused.body as { results: { code?: string }[] }).results.map((r) => r.code),
        ).toEqual(['MATCH_NOT_ACCEPTED'])
        const done = await as(request(http).post('/api/documents/confirm-many'))
          .send({ ids: [id], edited: { id, payload, acceptedMatches: accepted } })
          .expect(201)
        expect((done.body as { results: { status?: string }[] }).results[0].status).toBe(
          'confirmed',
        )
      } finally {
        await restoreIngredient(butterBefore)
        await restoreIngredient(eggsBefore)
      }
    })
  })

  describe('a vendor code that reads as another ingredient than the printed name', () => {
    const stamp = Date.now()
    const documents: string[] = []

    afterAll(async () => {
      await prisma.system.invoiceItem.deleteMany({
        where: { invoice: { number: { startsWith: `E2E-CONFLICT-${stamp}` } } },
      })
      await prisma.system.invoice.deleteMany({
        where: { number: { startsWith: `E2E-CONFLICT-${stamp}` } },
      })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    })

    test('is refused until one of the two is chosen, and nothing moves while it waits', async () => {
      const organization = { slug: 'golden-fork' }
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Unsalted Butter' },
      })
      const cream = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Heavy Cream 33%' },
      })
      const eggs = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization, name: 'Eggs' },
      })
      const butterBefore = await snapshotIngredient(butter.id)
      const creamBefore = await snapshotIngredient(cream.id)
      const onHere = async (ingredientId: string) =>
        Number(
          (
            await prisma.system.ingredientLocationStock.findUnique({
              where: { ingredientId_locationId: { ingredientId, locationId } },
            })
          )?.onHand ?? 0,
        )
      const creamHere = await onHere(cream.id)
      const id = await upload(
        'invoice',
        `conflict-${stamp}.json`,
        'application/json',
        Buffer.from(
          JSON.stringify({
            kind: 'invoice',
            vendorName: 'Dairy Direct',
            number: `E2E-CONFLICT-${stamp}`,
            items: [
              {
                rawName: 'Heavy Cream 33%',
                sku: 'DD-1147',
                quantity: 2,
                unit: 'l',
                unitPrice: Number(cream.costPerUnit) || 3.6,
              },
            ],
          }),
        ),
      )
      documents.push(id)
      await waitForStatus(id, goldenForkCookie, 'requires_review')
      const as = (req: request.Test) =>
        req.set('Cookie', goldenForkCookie).set('X-Location-Id', locationId)
      try {
        const detail = await as(request(http).get(`/api/documents/${id}`)).expect(200)
        expect((detail.body as { matches: unknown[] }).matches[0]).toMatchObject({
          via: 'sku',
          ingredient: { id: butter.id, name: 'Unsalted Butter' },
          conflict: { id: cream.id, name: 'Heavy Cream 33%' },
          needsAccept: true,
        })
        const confirm = (body: object) =>
          as(request(http).post(`/api/documents/${id}/confirm`)).send({
            acceptedPriceJumps: [0],
            ...body,
          })
        const refused = await confirm({}).expect(400)
        const error = (refused.body as { error: { code: string; message: string } }).error
        expect(error.code).toBe('MATCH_CONFLICT')
        expect(error.message).toContain('Unsalted Butter')
        expect(error.message).toContain('Heavy Cream 33%')
        await confirm({ acceptedMatches: [{ line: 0, ingredientId: eggs.id }] }).expect(400)
        expect(await snapshotIngredient(butter.id)).toEqual(butterBefore)
        expect(await snapshotIngredient(cream.id)).toEqual(creamBefore)

        await confirm({ acceptedMatches: [{ line: 0, ingredientId: cream.id }] }).expect(201)
        expect(await onHere(cream.id)).toBeCloseTo(creamHere + 2, 3)
        expect(await snapshotIngredient(butter.id)).toEqual(butterBefore)
      } finally {
        await restoreIngredient(butterBefore)
        await restoreIngredient(creamBefore)
      }
    })

    test('does not hold a line whose name reads as the same ingredient as its code', async () => {
      const butter = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Unsalted Butter' },
      })
      const before = await snapshotIngredient(butter.id)
      const here = async () =>
        Number(
          (
            await prisma.system.ingredientLocationStock.findUnique({
              where: { ingredientId_locationId: { ingredientId: butter.id, locationId } },
            })
          )?.onHand ?? 0,
        )
      const start = await here()
      const as = (req: request.Test) =>
        req.set('Cookie', goldenForkCookie).set('X-Location-Id', locationId)
      try {
        const paper = {
          kind: 'invoice',
          vendorName: 'Dairy Direct',
          number: `E2E-CONFLICT-${stamp}-same`,
          items: [
            {
              rawName: 'Unsalted Butter',
              sku: 'DD-1147',
              quantity: 1,
              unit: 'kg',
              unitPrice: Number(butter.costPerUnit) || 8,
            },
          ],
        }
        const id = await upload(
          'invoice',
          `conflict-same-${stamp}.json`,
          'application/json',
          Buffer.from(JSON.stringify(paper)),
        )
        documents.push(id)
        await waitForStatus(id, goldenForkCookie, 'requires_review')
        const checked = await as(request(http).post(`/api/documents/${id}/check`))
          .send({ payload: paper })
          .expect(200)
        const body = checked.body as {
          issues: { code: string }[]
          matches: { via: string; conflict: unknown; needsAccept: boolean }[]
        }
        expect(body.matches[0]).toMatchObject({ via: 'sku', conflict: null, needsAccept: false })
        expect(body.issues.map((i) => i.code)).not.toContain('MATCH_CONFLICT')
        await as(request(http).post(`/api/documents/${id}/confirm`))
          .send({ payload: paper, acceptedPriceJumps: [0] })
          .expect(201)
        expect(await here()).toBeCloseTo(start + 1, 3)
      } finally {
        await restoreIngredient(before)
      }
    })
  })

  describe('a sub-recipe made by a confirmed recipe file refuses its deletion and names its parent', () => {
    const stamp = Date.now()
    const parent = `E2E Quail ${stamp} Pancakes`
    const batter = `E2E Quail ${stamp} Pancake batter`
    const filling = `E2E Quail ${stamp} Quail filling`
    let documentId = ''
    let maria = ''
    let mariasLocation = ''
    const recipeIds: Record<string, string> = {}

    const refusal = `${filling} is a sub-recipe of ${parent}; remove it from ${parent} or delete ${parent} first`
    const refuse = async (cookie: string, at: string | null) => {
      const req = request(http).delete(`/api/recipes/${recipeIds[filling]}`).set('Cookie', cookie)
      if (at) req.set('X-Location-Id', at)
      const res = await req
      return { status: res.status, error: (res.body as { error: unknown }).error }
    }

    beforeAll(async () => {
      maria = await login('maria@goldenfork.com')
      const user = await prisma.system.user.findUniqueOrThrow({
        where: { email: 'maria@goldenfork.com' },
        include: { locationAccess: true },
      })
      mariasLocation = user.locationAccess[0].locationId
      const paper = {
        kind: 'recipe',
        name: parent,
        items: [
          { rawName: batter, quantity: 1, unit: '' },
          { rawName: filling, quantity: 1, unit: '' },
        ],
        subRecipes: [
          {
            name: batter,
            yieldQty: 1,
            yieldUnit: 'portion',
            items: [
              { rawName: 'All-Purpose Flour', quantity: 0.2, unit: 'kg' },
              { rawName: 'Eggs', quantity: 2, unit: 'ea' },
            ],
          },
          {
            name: filling,
            yieldQty: 1,
            yieldUnit: 'portion',
            items: [
              { rawName: 'All-Purpose Flour', quantity: 0.1, unit: 'kg' },
              { rawName: 'Eggs', quantity: 1, unit: 'ea' },
            ],
          },
        ],
      }
      documentId = await upload(
        'recipe',
        `quail-${stamp}.json`,
        'application/json',
        Buffer.from(JSON.stringify(paper)),
        mariasLocation,
      )
      await waitForStatus(documentId, goldenForkCookie, 'requires_review')
      await request(http)
        .post(`/api/documents/${documentId}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', mariasLocation)
        .send({})
        .expect(201)
      const made = await prisma.system.recipe.findMany({
        where: { name: { in: [parent, batter, filling] } },
      })
      for (const r of made) recipeIds[r.name] = r.id
      expect(Object.keys(recipeIds)).toHaveLength(3)
    })

    afterAll(async () => {
      await prisma.system.recipe.deleteMany({ where: { name: { in: [parent, batter, filling] } } })
      await prisma.system.document.deleteMany({ where: { id: documentId } })
    })

    test.each([
      ['the owner with the location header', 'owner', true],
      ['the owner without the location header', 'owner', false],
      ['a manager of that location with the header', 'maria', true],
      ['a manager of that location without the header', 'maria', false],
    ])('%s is refused with the parent named, and the recipe stays', async (_label, who, header) => {
      const answer = await refuse(
        who === 'owner' ? goldenForkCookie : maria,
        header ? mariasLocation : null,
      )
      expect(answer).toEqual({
        status: 400,
        error: expect.objectContaining({ code: 'RECIPE_IN_USE', message: refusal }),
      })
      expect(await prisma.system.recipe.count({ where: { id: recipeIds[filling] } })).toBe(1)
    })

    test('the parent goes first, then the sub-recipes', async () => {
      for (const name of [parent, filling, batter]) {
        await request(http)
          .delete(`/api/recipes/${recipeIds[name]}`)
          .set('Cookie', goldenForkCookie)
          .expect(200)
      }
      expect(
        await prisma.system.recipe.count({ where: { name: { in: [parent, batter, filling] } } }),
      ).toBe(0)
    })
  })

  describe('a recipe file is confirmed as it was read', () => {
    const stamp = Date.now()
    const recipeNames: string[] = []
    const ingredientNames: string[] = []
    const documents: string[] = []

    const reviewed = async (payload: object) => {
      const id = await upload(
        'recipe',
        `as-read-${stamp}-${documents.length}.json`,
        'application/json',
        Buffer.from(JSON.stringify(payload)),
      )
      documents.push(id)
      expect(await waitForStatus(id, goldenForkCookie, 'requires_review')).toBe('requires_review')
      return id
    }
    type Issue = {
      severity: string
      code: string
      message: string
      part?: number | null
      line?: number
    }
    const check = async (id: string, body: object = {}) =>
      (
        (
          await request(http)
            .post(`/api/documents/${id}/check`)
            .set('Cookie', goldenForkCookie)
            .set('X-Location-Id', locationId)
            .send(body)
            .expect(200)
        ).body as { issues: Issue[] }
      ).issues
    const confirm = (id: string, body: object = {}) =>
      request(http)
        .post(`/api/documents/${id}/confirm`)
        .set('Cookie', goldenForkCookie)
        .set('X-Location-Id', locationId)
        .send(body)
    const recipeOf = (name: string) =>
      prisma.system.recipe.findFirstOrThrow({
        where: { name },
        include: {
          ingredients: { include: { ingredient: true }, orderBy: { order: 'asc' } },
          components: { include: { component: true }, orderBy: { order: 'asc' } },
        },
      })
    const linesOf = (recipe: Awaited<ReturnType<typeof recipeOf>>) =>
      recipe.ingredients.map((l) => ({
        name: l.ingredient.name,
        base: l.ingredient.unit,
        quantity: Number(l.quantity),
        unit: l.unit,
        prepNote: l.prepNote,
      }))
    const listed = async (id: string) =>
      (
        (
          await request(http)
            .get('/api/recipes')
            .set('Cookie', goldenForkCookie)
            .set('X-Location-Id', locationId)
            .expect(200)
        ).body as { id: string; unpriced: number; unmeasured: number }[]
      ).find((r) => r.id === id)

    afterAll(async () => {
      const made = await prisma.system.recipe.findMany({
        where: { name: { in: recipeNames } },
        select: { id: true },
      })
      const ids = made.map((r) => r.id)
      await prisma.system.recipeComponent.deleteMany({
        where: { OR: [{ parentId: { in: ids } }, { componentId: { in: ids } }] },
      })
      await prisma.system.recipe.deleteMany({ where: { id: { in: ids } } })
      const stock = await prisma.system.ingredient.findMany({
        where: { name: { in: ingredientNames, mode: 'insensitive' } },
        select: { id: true },
      })
      await prisma.system.ingredientAlias.deleteMany({
        where: { ingredientId: { in: stock.map((i) => i.id) } },
      })
      await prisma.system.ingredient.deleteMany({ where: { id: { in: stock.map((i) => i.id) } } })
      await prisma.system.document.deleteMany({ where: { id: { in: documents } } })
    })

    test('a file whose names the catalogue lacks is confirmed at once, each added in the unit its line is written in', async () => {
      const name = `E2E As Read ${stamp} Crepes`
      const n = (s: string) => `E2E As Read ${stamp} ${s}`
      recipeNames.push(name)
      ingredientNames.push(
        ...[
          'Yeast',
          'Warm Milk',
          'Large Egg',
          'Smoked Trout',
          'Chives',
          'Sour Cream',
          'Trout Roe',
        ].map(n),
      )
      const id = await reviewed({
        kind: 'recipe',
        name,
        items: [
          { rawName: n('Yeast'), quantity: 0.333, unit: 'tsp' },
          { rawName: n('Warm Milk'), quantity: 0.333, unit: 'cup' },
          { rawName: n('Large Egg'), quantity: 1, unit: '' },
          { rawName: `sliced ${n('Smoked Trout')}`, quantity: 6, unit: 'slice' },
          { rawName: `${n('Chives')}, thinly sliced`, quantity: 0.333, unit: 'bunch' },
          { rawName: n('Sour Cream'), quantity: 0, unit: '' },
          { rawName: n('Trout Roe'), quantity: 1, unit: 'oz' },
        ],
      })
      const issues = await check(id)
      expect(issues.filter((i) => i.severity === 'error')).toEqual([])
      expect(issues.filter((i) => i.code === 'INGREDIENT_ADDED')).toHaveLength(7)

      await confirm(id).expect(201)
      const recipe = await recipeOf(name)
      expect(linesOf(recipe)).toEqual([
        { name: n('Yeast'), base: 'l', quantity: 0.333, unit: 'tsp', prepNote: null },
        { name: n('Warm Milk'), base: 'l', quantity: 0.333, unit: 'cup', prepNote: null },
        { name: n('Large Egg'), base: 'ea', quantity: 1, unit: 'ea', prepNote: null },
        { name: n('Smoked Trout'), base: 'slice', quantity: 6, unit: 'slice', prepNote: 'sliced' },
        {
          name: n('Chives'),
          base: 'bunch',
          quantity: 0.333,
          unit: 'bunch',
          prepNote: 'thinly sliced',
        },
        { name: n('Sour Cream'), base: 'ea', quantity: 0, unit: 'ea', prepNote: null },
        { name: n('Trout Roe'), base: 'kg', quantity: 1, unit: 'oz', prepNote: null },
      ])
      expect(recipe.ingredients.every((l) => Number(l.ingredient.costPerUnit) === 0)).toBe(true)
      expect(await listed(recipe.id)).toMatchObject({ unpriced: 7, unmeasured: 1 })
    })

    test('a second file naming the same new names is read against the ingredients the first one added', async () => {
      const first = `E2E As Read ${stamp} Pickles`
      const second = `E2E As Read ${stamp} More Pickles`
      const dill = `E2E As Read ${stamp} Dill`
      recipeNames.push(first, second)
      ingredientNames.push(dill)
      await confirm(
        await reviewed({
          kind: 'recipe',
          name: first,
          items: [{ rawName: dill, quantity: 1, unit: 'bunch' }],
        }),
      ).expect(201)
      const id = await reviewed({
        kind: 'recipe',
        name: second,
        items: [{ rawName: dill.toUpperCase(), quantity: 2, unit: 'bunch' }],
      })
      expect((await check(id)).map((i) => i.code)).toEqual([])
      await confirm(id).expect(201)
      expect(
        await prisma.system.ingredient.count({
          where: { name: { equals: dill, mode: 'insensitive' } },
        }),
      ).toBe(1)
      expect(linesOf(await recipeOf(second))).toEqual([
        { name: dill, base: 'bunch', quantity: 2, unit: 'bunch', prepNote: null },
      ])
    })

    test('a unit and a category chosen in the review are kept instead of the ones the line suggests', async () => {
      const name = `E2E As Read ${stamp} Rice`
      const rice = `E2E As Read ${stamp} Jasmine Rice`
      recipeNames.push(name)
      ingredientNames.push(rice)
      const category = await prisma.system.category.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, kind: 'ingredient' },
      })
      const id = await reviewed({
        kind: 'recipe',
        name,
        items: [{ rawName: rice, quantity: 2, unit: 'cup' }],
      })
      await confirm(id, {
        createNames: [{ name: rice, unit: 'kg', categoryId: category.id }],
      }).expect(201)
      const added = await prisma.system.ingredient.findFirstOrThrow({ where: { name: rice } })
      expect({ unit: added.unit, categoryId: added.categoryId }).toEqual({
        unit: 'kg',
        categoryId: category.id,
      })
      expect(linesOf(await recipeOf(name))).toEqual([
        { name: rice, base: 'kg', quantity: 0, unit: 'kg', prepNote: 'as written: 2 cup' },
      ])
    })

    test('a line of an ingredient the catalogue has keeps its preparation beside what the paper wrote', async () => {
      const name = `E2E As Read ${stamp} Butter Cake`
      recipeNames.push(name)
      const id = await reviewed({
        kind: 'recipe',
        name,
        items: [
          { rawName: 'Unsalted Butter, softened', quantity: 1, unit: 'cup' },
          { rawName: 'Eggs', quantity: 2, unit: 'ea' },
        ],
      })
      const issues = await check(id)
      expect(issues.map(({ severity, code, line }) => ({ severity, code, line }))).toEqual([
        { severity: 'warning', code: 'UNIT_NOT_CARRIED', line: 0 },
      ])
      await confirm(id).expect(201)
      const recipe = await recipeOf(name)
      expect(linesOf(recipe)).toEqual([
        {
          name: 'Unsalted Butter',
          base: 'kg',
          quantity: 0,
          unit: 'kg',
          prepNote: 'softened, as written: 1 cup',
        },
        { name: 'Eggs', base: 'ea', quantity: 2, unit: 'ea', prepNote: null },
      ])
      const eggs = await prisma.system.ingredient.findFirstOrThrow({
        where: { organization: { slug: 'golden-fork' }, name: 'Eggs' },
      })
      expect(Number(recipe.totalCost)).toBeCloseTo(2 * Number(eggs.costPerUnit), 2)
      expect(await listed(recipe.id)).toMatchObject({ unmeasured: 1 })
    })

    test('a sub-recipe measured against a yield it does not state is kept with no amount and a note', async () => {
      const name = `E2E As Read ${stamp} Dressed Leaves`
      const oil = `E2E As Read ${stamp} Herb Oil`
      recipeNames.push(name, oil)
      const id = await reviewed({
        kind: 'recipe',
        name,
        items: [
          { rawName: 'Eggs', quantity: 1, unit: 'ea' },
          { rawName: oil, quantity: 2, unit: 'tbsp' },
        ],
        subRecipes: [
          { name: oil, items: [{ rawName: 'Unsalted Butter', quantity: 50, unit: 'g' }] },
        ],
      })
      expect(
        (await check(id)).map(({ severity, code, line }) => ({ severity, code, line })),
      ).toEqual([{ severity: 'warning', code: 'COMPONENT_UNIT_INVALID', line: 1 }])
      await confirm(id).expect(201)
      const recipe = await recipeOf(name)
      expect(
        recipe.components.map((c) => ({
          name: c.component.name,
          quantity: Number(c.quantity),
          unit: c.unit,
          prepNote: c.prepNote,
        })),
      ).toEqual([{ name: oil, quantity: 0, unit: 'portion', prepNote: 'as written: 2 tbsp' }])
      expect(await listed(recipe.id)).toMatchObject({ unmeasured: 1 })
    })

    test('a sub-recipe repeating the name of its dish is filed under a name of its own, and the dish uses it', async () => {
      const name = `E2E As Read ${stamp} Green Salad`
      recipeNames.push(name, `${name} (2)`)
      const id = await reviewed({
        kind: 'recipe',
        name,
        items: [
          { rawName: 'Eggs', quantity: 1, unit: 'ea' },
          { rawName: name, quantity: 1, unit: 'portion' },
        ],
        subRecipes: [{ name, items: [{ rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }] }],
      })
      const issues = await check(id)
      expect(issues.filter((i) => i.severity === 'error')).toEqual([])
      expect(issues.find((i) => i.code === 'SUB_RECIPE_RENAMED')).toMatchObject({
        severity: 'warning',
        part: 0,
        message: `${name} is listed twice in this recipe; this one is filed as ${name} (2)`,
      })
      await confirm(id).expect(201)
      const dish = await recipeOf(name)
      expect(dish.components.map((c) => c.component.name)).toEqual([`${name} (2)`])
      expect(linesOf(await recipeOf(`${name} (2)`))).toEqual([
        { name: 'Unsalted Butter', base: 'kg', quantity: 10, unit: 'g', prepNote: null },
      ])
    })

    test('two sub-recipes of one name: the second is filed under the name of its dish', async () => {
      const name = `E2E As Read ${stamp} Ramen`
      const broth = `E2E As Read ${stamp} Broth`
      recipeNames.push(name, broth, `${broth} (${name})`)
      const id = await reviewed({
        kind: 'recipe',
        name,
        items: [{ rawName: broth, quantity: 1, unit: 'portion' }],
        subRecipes: [
          { name: broth, items: [{ rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }] },
          { name: broth, items: [{ rawName: 'Unsalted Butter', quantity: 20, unit: 'g' }] },
        ],
      })
      const issues = await check(id)
      expect(issues.filter((i) => i.severity === 'error')).toEqual([])
      expect(issues.find((i) => i.code === 'SUB_RECIPE_RENAMED')).toMatchObject({
        severity: 'warning',
        part: 1,
        message: `${broth} is listed twice in this recipe; this one is filed as ${broth} (${name})`,
      })
      await confirm(id).expect(201)
      expect(linesOf(await recipeOf(`${broth} (${name})`))).toEqual([
        { name: 'Unsalted Butter', base: 'kg', quantity: 20, unit: 'g', prepNote: null },
      ])
    })

    test('a yield with no unit and a line naming nothing are left out without holding the recipe', async () => {
      const name = `E2E As Read ${stamp} Toast`
      recipeNames.push(name)
      const id = await reviewed({
        kind: 'recipe',
        name,
        yieldQty: 4,
        items: [
          { rawName: 'Eggs', quantity: 1, unit: 'ea' },
          { rawName: '  ', quantity: 2, unit: 'g' },
        ],
      })
      const issues = await check(id)
      expect(issues.map(({ severity, code }) => ({ severity, code }))).toEqual([
        { severity: 'warning', code: 'YIELD_INCOMPLETE' },
      ])
      expect(issues.filter((i) => i.severity === 'error')).toEqual([])
      await confirm(id).expect(201)
      const recipe = await recipeOf(name)
      expect({ yieldAmount: recipe.yieldAmount, yieldUnit: recipe.yieldUnit }).toEqual({
        yieldAmount: null,
        yieldUnit: null,
      })
      expect(linesOf(recipe).map((l) => l.name)).toEqual(['Eggs'])
    })

    test('what still stops a recipe: no name, no lines, a name the kitchen already uses, a recipe that contains itself', async () => {
      const taken = `E2E As Read ${stamp} Taken`
      recipeNames.push(taken)
      await confirm(
        await reviewed({
          kind: 'recipe',
          name: taken,
          items: [{ rawName: 'Eggs', quantity: 1, unit: 'ea' }],
        }),
      ).expect(201)
      const errors = async (payload: object) =>
        (await check(await reviewed(payload)))
          .filter((i) => i.severity === 'error')
          .map((i) => i.code)
      expect(
        await errors({
          kind: 'recipe',
          name: '',
          items: [{ rawName: 'Eggs', quantity: 1, unit: 'ea' }],
        }),
      ).toEqual(['RECIPE_NAME_REQUIRED'])
      expect(
        await errors({ kind: 'recipe', name: `E2E As Read ${stamp} Empty`, items: [] }),
      ).toEqual(['RECIPE_INGREDIENTS_REQUIRED'])
      expect(
        await errors({
          kind: 'recipe',
          name: taken,
          items: [{ rawName: 'Eggs', quantity: 2, unit: 'ea' }],
        }),
      ).toEqual(['NAME_TAKEN'])
      const a = `E2E As Read ${stamp} Loop A`
      const b = `E2E As Read ${stamp} Loop B`
      expect(
        await errors({
          kind: 'recipe',
          name: `E2E As Read ${stamp} Loop`,
          items: [{ rawName: a, quantity: 1, unit: 'portion' }],
          subRecipes: [
            { name: a, items: [{ rawName: b, quantity: 1, unit: 'portion' }] },
            { name: b, items: [{ rawName: a, quantity: 1, unit: 'portion' }] },
          ],
        }),
      ).toEqual(['RECIPE_CYCLE'])
    })
  })
})
