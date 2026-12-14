import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Workbook } from 'exceljs'
import request from 'supertest'
import { AppModule } from '../src/app.module'
import { configureApp } from '../src/app-setup'
import { dateOfDay, dayKey, daysBetween } from '../src/common/utils/calendar'
import { addDays } from '../src/costing/deliveries'
import { ForecastService } from '../src/modules/purchasing/forecast.service'
import { PrismaService } from '../src/prisma/prisma.service'

jest.setTimeout(120000)

type Row = {
  ingredientId: string
  status: string
  onHand: number
  onOrder: number
  forecast: number
  dailyRate: number
  daysToCover: number
  reorderLevel: number
  nextDelivery: string | null
  packSize: number | null
  packs: number | null
  suggested: number
  draftId: string | null
  rejectedUntil: string | null
  sku: string | null
}
type Order = {
  id: string
  reference: string
  status: string
  expectedOn: string | null
  vendorId: string | null
  total: number
  deliveredAt: string | null
  lines: { ingredientId: string; quantity: number; received: number; packSize: number | null }[]
}

/*
 * A vendor, two ingredients and their history of its own, so nothing here depends on what the
 * seeded kitchen happens to hold on the weekday the suite runs.
 */
describe('Predictive ordering follows the next delivery (e2e)', () => {
  const stamp = Date.now()
  const ZONE = 'America/New_York'
  const today = () => dayKey(new Date(), ZONE)
  const weekdayOf = (key: string) => new Date(`${key}T00:00:00Z`).getUTCDay() || 7

  let app: INestApplication
  let http: ReturnType<INestApplication['getHttpServer']>
  let prisma: PrismaService
  let organizationId = ''
  let downtown = ''
  let riverside = ''
  let vendorId = ''
  let rice = ''
  let oil = ''
  const cookies: Record<string, string> = {}

  const signIn = async (email: string) => {
    const res = await request(http)
      .post('/api/auth/login')
      .send({ email, password: 'Nexus_dev1' })
      .expect(200)
    const raw = res.headers['set-cookie'] as unknown as string[]
    return raw.map((c) => c.split(';')[0]).join('; ')
  }
  const as = (who: string, locationId = downtown) => ({
    Cookie: cookies[who],
    'X-Location-Id': locationId,
  })
  const get = (path: string, who = 'manager', locationId = downtown) =>
    request(http).get(`/api/purchasing${path}`).set(as(who, locationId))
  const post = (path: string, body: object = {}, who = 'manager') =>
    request(http).post(`/api/purchasing${path}`).set(as(who)).send(body)

  const row = async (ingredientId: string, query = '') => {
    const res = await get(`/recommendations${query}`).expect(200)
    return (res.body as { rows: Row[] }).rows.find((r) => r.ingredientId === ingredientId)
  }
  const move = (type: string, ingredientId: string, quantity: number) =>
    request(http)
      .post('/api/inventory/transactions')
      .set(as('owner'))
      .send({ type, ingredientId, quantity })
      .expect(201)
  const recalculate = () => post('/forecast').expect(201)
  const approveItem = async (ingredientId: string, quantity: number) => {
    const res = await post('/recommendations/approve', {
      lines: [{ ingredientId, quantity }],
    }).expect(201)
    return (res.body as Order[])[0]
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication({ rawBody: true })
    configureApp(app)
    await app.init()
    http = app.getHttpServer()
    prisma = app.get(PrismaService)
    cookies.owner = await signIn('owner@goldenfork.com')
    cookies.manager = await signIn('maria@goldenfork.com')
    cookies.chef = await signIn('ken@goldenfork.com')
    const db = prisma.system
    organizationId = (await db.organization.findUniqueOrThrow({ where: { slug: 'golden-fork' } }))
      .id
    const locations = await db.location.findMany({ where: { organizationId } })
    downtown = locations.find((l) => l.name.includes('Downtown'))!.id
    riverside = locations.find((l) => l.name.includes('Riverside'))!.id
    vendorId = (
      await db.vendor.create({
        data: { organizationId, name: `Probe Supply ${stamp}`, contact: 'orders@probe.test' },
      })
    ).id
    const ingredient = async (name: string, unit: string, reorderLevel: number) =>
      (
        await db.ingredient.create({
          data: {
            organizationId,
            name: `${name} ${stamp}`,
            unit,
            costPerUnit: 2,
            reorderLevel,
            vendorId,
          },
        })
      ).id
    rice = await ingredient('Probe rice', 'kg', 5)
    oil = await ingredient('Probe oil', 'l', 3)
  })

  beforeEach(async () => {
    const db = prisma.system
    const ingredientId = { in: [rice, oil] }
    await db.purchaseDraft.deleteMany({ where: { vendorId } })
    await db.purchaseRejection.deleteMany({ where: { ingredientId } })
    await db.vendorProduct.deleteMany({ where: { vendorId } })
    await db.deliverySchedule.deleteMany({ where: { vendorId } })
    await db.inventoryTransaction.deleteMany({ where: { ingredientId } })
    await db.ingredientLocationStock.deleteMany({ where: { ingredientId } })
    // 56 kg used over the four weeks is 2 kg a day; 10 kg are on the shelf.
    await db.ingredientLocationStock.createMany({
      data: [rice, oil].map((id) => ({ ingredientId: id, locationId: downtown, onHand: 10 })),
    })
    await db.inventoryTransaction.createMany({
      data: [rice, oil].map((id) => ({
        organizationId,
        locationId: downtown,
        ingredientId: id,
        type: 'USE' as const,
        quantity: -56,
        unit: id === rice ? 'kg' : 'l',
        createdAt: new Date(Date.now() - 10 * 86400000),
      })),
    })
    await recalculate()
  })

  afterAll(async () => {
    const db = prisma.system
    const ingredientId = { in: [rice, oil] }
    await db.purchaseDraft.deleteMany({ where: { vendorId } })
    await db.document.deleteMany({ where: { fileName: { contains: `probe-${stamp}` } } })
    await db.invoice.deleteMany({ where: { vendorId } })
    await db.inventoryTransaction.deleteMany({ where: { ingredientId } })
    await db.ingredientPriceHistory.deleteMany({ where: { ingredientId } })
    await db.ingredientLocationSettings.deleteMany({ where: { ingredientId } })
    await db.ingredientLocationStock.deleteMany({ where: { ingredientId } })
    await db.ingredient.deleteMany({ where: { id: ingredientId } })
    await db.vendor.delete({ where: { id: vendorId } })
    await db.demandForecast.deleteMany({ where: { organizationId } })
    await app.close()
  })

  const schedule = (locationId: string, body: object, who = 'manager') =>
    request(http)
      .put(`/api/vendors/${vendorId}/schedules/${locationId}`)
      .set('Cookie', cookies[who])
      .send(body)

  test('demand + minimum − stock, over the days until the vendor comes next', async () => {
    expect(await row(rice)).toMatchObject({
      status: 'pending',
      dailyRate: 2,
      nextDelivery: null,
      daysToCover: 7,
      forecast: 14,
      onHand: 10,
      onOrder: 0,
      reorderLevel: 5,
      suggested: 9,
    })
    expect(await row(rice, '?horizon=10')).toMatchObject({ daysToCover: 10, suggested: 15 })

    const inThree = addDays(today(), 3)
    await schedule(downtown, { weekdays: [weekdayOf(inThree)] }).expect(200)
    const scheduled = {
      nextDelivery: inThree,
      daysToCover: 3,
      forecast: 6,
      suggested: 1,
    }
    expect(await row(rice)).toMatchObject(scheduled)
    // the general number of days is only for a vendor whose delivery days are not known
    expect(await row(rice, '?horizon=10')).toMatchObject(scheduled)
  })

  test('delivery days belong to one vendor at one location', async () => {
    const tomorrow = addDays(today(), 1)
    const inFive = addDays(today(), 5)
    await schedule(downtown, { weekdays: [weekdayOf(tomorrow)] }).expect(200)
    await schedule(riverside, { weekdays: [weekdayOf(inFive)] }, 'owner').expect(200)

    const listed = await request(http)
      .get('/api/vendors/schedules')
      .set('Cookie', cookies.owner)
      .expect(200)
    const mine = (
      listed.body as { vendorId: string; locationId: string; nextDelivery: string }[]
    ).filter((s) => s.vendorId === vendorId)
    expect(new Map(mine.map((s) => [s.locationId, s.nextDelivery]))).toEqual(
      new Map([
        [downtown, tomorrow],
        [riverside, inFive],
      ]),
    )

    // Maria manages Downtown only: she neither sees nor changes the days of another kitchen
    const hers = await request(http)
      .get('/api/vendors/schedules')
      .set('Cookie', cookies.manager)
      .expect(200)
    expect(
      (hers.body as { locationId: string }[]).filter((s) => s.locationId !== downtown),
    ).toEqual([])
    await schedule(riverside, { weekdays: [1] }).expect(403)
    await request(http)
      .delete(`/api/vendors/${vendorId}/schedules/${riverside}`)
      .set('Cookie', cookies.manager)
      .expect(403)

    await request(http)
      .delete(`/api/vendors/${vendorId}/schedules/${downtown}`)
      .set('Cookie', cookies.manager)
      .expect(200)
    expect(await row(rice)).toMatchObject({ nextDelivery: null, daysToCover: 7 })
  })

  test('a schedule names real weekdays and a real week', async () => {
    for (const body of [
      { weekdays: [] },
      { weekdays: [0] },
      { weekdays: [8] },
      { weekdays: [1, 1] },
      { weekdays: [1], everyWeeks: 5 },
      { weekdays: [1], everyWeeks: 2, weekOf: '2026-02-31' },
    ]) {
      await schedule(downtown, body).expect(400)
    }
    const inTwoWeeks = addDays(today(), 14)
    await schedule(downtown, {
      weekdays: [weekdayOf(today())],
      everyWeeks: 2,
      weekOf: today(),
    }).expect(200)
    expect(await row(rice)).toMatchObject({ nextDelivery: inTwoWeeks, daysToCover: 14 })
  })

  test('the suggestion is whole packs of what the vendor sells', async () => {
    const product = (ingredientId: string, body: object) =>
      request(http)
        .post('/api/vendor-products')
        .set('Cookie', cookies.owner)
        .send({ vendorId, ingredientId, name: `PROBE ${Math.random()}`, ...body })
    await product(rice, {
      sku: `RICE-${stamp}`,
      packSize: 10,
      packUnit: 'lb',
      packName: 'bag',
    }).expect(201)
    // 9 kg are needed; a 10 lb bag holds 4.536 kg, so two bags
    expect(await row(rice)).toMatchObject({
      packSize: 4.536,
      packs: 2,
      suggested: 9.072,
      sku: `RICE-${stamp}`,
    })

    const unreached = await product(oil, { packSize: 2, packUnit: 'kg' }).expect(400)
    expect(unreached.body.error.code).toBe('PACK_UNIT_UNREACHED')
    await product(oil, { packSize: 0, packUnit: 'l' }).expect(400)
    const loose = await product(oil, {}).expect(201)
    expect(loose.body).toMatchObject({ packSize: null, packName: null, packUnit: null })
    expect(await row(oil)).toMatchObject({ packSize: null, packs: null, suggested: 7 })
  })

  test('approved items gather on one draft per vendor and are not offered twice', async () => {
    const first = await approveItem(rice, 9)
    const second = await approveItem(oil, 7)
    expect(second.id).toBe(first.id)
    expect(second.lines.map((l) => l.quantity).sort()).toEqual([7, 9])
    expect(await row(rice)).toMatchObject({ status: 'approved', draftId: first.id, onOrder: 0 })

    const again = await post('/recommendations/approve', {
      lines: [{ ingredientId: rice, quantity: 1 }],
    }).expect(409)
    expect(again.body.error.code).toBe('ITEM_ALREADY_APPROVED')
    await post('/recommendations/approve', {
      lines: [{ ingredientId: rice, quantity: 0 }],
    }).expect(400)
    await post(
      '/recommendations/approve',
      { lines: [{ ingredientId: oil, quantity: 1 }] },
      'chef',
    ).expect(403)
  })

  test('a rejected item waits for the next delivery, or until somebody restores it', async () => {
    const inThree = addDays(today(), 3)
    await schedule(downtown, { weekdays: [weekdayOf(inThree)] }).expect(200)
    await post('/recommendations/reject', { ingredientIds: [rice] }).expect(201)
    await post('/recommendations/reject', { ingredientIds: [rice] }).expect(201)
    expect(await row(rice)).toMatchObject({ status: 'rejected', rejectedUntil: inThree })
    await recalculate()
    expect((await row(rice))!.status).toBe('rejected')

    await post('/recommendations/restore', { ingredientIds: [rice] }).expect(201)
    expect((await row(rice))!.status).toBe('pending')

    await post('/recommendations/reject', { ingredientIds: [rice] }).expect(201)
    await prisma.system.purchaseRejection.updateMany({
      where: { ingredientId: rice },
      data: { until: dateOfDay(today()) },
    })
    expect((await row(rice))!.status).toBe('pending')

    await post('/recommendations/reject', { ingredientIds: [] }).expect(400)
    await post('/recommendations/reject', { ingredientIds: ['nobody'] }).expect(400)
    await post('/recommendations/reject', { ingredientIds: [rice] }, 'chef').expect(403)
  })

  test('an approved order counts as on its way; a draft, a cancelled and a delivered one do not', async () => {
    const order = await approveItem(rice, 4)
    expect(await row(rice)).toMatchObject({ onOrder: 0, suggested: 9 })
    const early = await post(`/drafts/${order.id}/deliver`).expect(409)
    expect(early.body.error.code).toBe('ORDER_NOT_OPEN')

    await post(`/drafts/${order.id}/approve`).expect(201)
    expect(await row(rice)).toMatchObject({
      status: 'pending',
      onHand: 10,
      onOrder: 4,
      suggested: 5,
    })
    await post(`/drafts/${order.id}/cancel`, {}, 'chef').expect(403)

    const cancelled = await post(`/drafts/${order.id}/cancel`).expect(201)
    expect(cancelled.body).toMatchObject({ status: 'cancelled' })
    expect(await row(rice)).toMatchObject({ onOrder: 0, suggested: 9 })
    await post(`/drafts/${order.id}/cancel`).expect(409)
    await post(`/drafts/${order.id}/approve`).expect(409)
    await request(http)
      .patch(`/api/purchasing/drafts/${order.id}`)
      .set(as('manager'))
      .send({ note: 'too late' })
      .expect(409)
    await request(http).delete(`/api/purchasing/drafts/${order.id}`).set(as('manager')).expect(409)

    const next = await approveItem(rice, 20)
    await post(`/drafts/${next.id}/approve`).expect(201)
    expect(await row(rice)).toBeUndefined()
    const delivered = await post(`/drafts/${next.id}/deliver`).expect(201)
    expect(delivered.body).toMatchObject({ status: 'delivered' })
    expect(await row(rice)).toMatchObject({ onHand: 10, onOrder: 0, suggested: 9 })

    const list = await get('/drafts?status=cancelled').expect(200)
    expect((list.body as { data: Order[] }).data.map((d) => d.id)).toContain(order.id)
  })

  test('what arrives is taken off the open order, and a complete order closes itself', async () => {
    const both = await post('/recommendations/approve', {
      lines: [
        { ingredientId: rice, quantity: 20 },
        { ingredientId: oil, quantity: 7 },
      ],
    }).expect(201)
    const { id } = (both.body as Order[])[0]
    await post(`/drafts/${id}/approve`).expect(201)

    await move('RECEIVE', rice, 8)
    // 12 kg of rice are still to come, and 18 kg are on the shelf: nothing more is needed
    const detail = async () => (await get(`/drafts/${id}`).expect(200)).body as Order
    expect((await detail()).lines.find((l) => l.ingredientId === rice)!.received).toBe(8)
    expect(await row(rice, '?horizon=20')).toMatchObject({ onHand: 18, onOrder: 12 })

    // a delivery weighed 2% under the order is the order
    await move('RECEIVE', rice, 11.6)
    expect((await detail()).status).toBe('approved')
    expect(await row(rice, '?horizon=20')).toMatchObject({ onOrder: 0 })
    await move('RECEIVE', oil, 9)
    const done = await detail()
    expect(done).toMatchObject({ status: 'delivered' })
    expect(done.deliveredAt).not.toBeNull()
    expect(done.lines.find((l) => l.ingredientId === oil)!.received).toBe(7)
  })

  test('a confirmed invoice settles the order of its own vendor only', async () => {
    const other = await prisma.system.vendor.create({
      data: { organizationId, name: `Probe Rival ${stamp}` },
    })
    const invoiceFrom = async (vendorName: string, number: string) => {
      const csv = `vendor,number,date,item,quantity,unit,unit price\n${vendorName},${number},${today()},Probe rice ${stamp},9,kg,2\n`
      const res = await request(http)
        .post('/api/documents')
        .set(as('owner'))
        .field('type', 'invoice')
        .attach('file', Buffer.from(csv), {
          filename: `probe-${stamp}-${number}.csv`,
          contentType: 'text/csv',
        })
        .expect(201)
      const { id } = res.body as { id: string }
      for (let i = 0; i < 60; i++) {
        const doc = await prisma.system.document.findUniqueOrThrow({
          where: { id },
          include: { extractions: true },
        })
        if (doc.status === 'requires_review') {
          const payload = doc.extractions[0].payload as Record<string, unknown>
          await request(http)
            .post(`/api/documents/${id}/confirm`)
            .set(as('owner'))
            .send({ payload: { ...payload, vendorName, number } })
            .expect(201)
          return
        }
        if (doc.status === 'failed') throw new Error(doc.error ?? 'failed')
        await new Promise((r) => setTimeout(r, 250))
      }
      throw new Error('the invoice was never read')
    }
    try {
      const { id } = await approveItem(rice, 9)
      await post(`/drafts/${id}/approve`).expect(201)
      await invoiceFrom(other.name, `R-${stamp}`)
      const open = (await get(`/drafts/${id}`).expect(200)).body as Order
      expect(open).toMatchObject({ status: 'approved' })
      expect(open.lines[0].received).toBe(0)

      await invoiceFrom(`Probe Supply ${stamp}`, `S-${stamp}`)
      const closed = (await get(`/drafts/${id}`).expect(200)).body as Order
      expect(closed).toMatchObject({ status: 'delivered' })
      expect(closed.lines[0].received).toBe(9)
    } finally {
      await prisma.system.invoice.deleteMany({ where: { vendorId: other.id } })
      await prisma.system.ingredientPriceHistory.deleteMany({ where: { vendorId: other.id } })
      await prisma.system.vendor.delete({ where: { id: other.id } })
    }
  })

  test('the forecast is kept for the day: a manager recalculates it, stock is always read now', async () => {
    const calculatedAt = async () =>
      ((await get('/recommendations').expect(200)).body as { calculatedAt: string }).calculatedAt
    const before = await calculatedAt()
    await move('USE', rice, 4)
    // the pace is the one calculated for today, the shelf is the one of this minute
    expect(await calculatedAt()).toBe(before)
    expect(await row(rice)).toMatchObject({ dailyRate: 2, onHand: 6, suggested: 13 })

    await post('/forecast', {}, 'chef').expect(403)
    const after = (await recalculate()).body as { calculatedAt: string }
    expect(after.calculatedAt > before).toBe(true)
    expect(await calculatedAt()).toBe(after.calculatedAt)
    expect((await row(rice))!.dailyRate).toBeCloseTo(60 / 28, 2)

    // another length of history is calculated on the spot and replaces nothing
    expect((await row(rice, '?days=7'))!.dailyRate).toBeCloseTo(4 / 7, 2)
    expect(await calculatedAt()).toBe(after.calculatedAt)
  })

  test('waste dated today counts from the moment it is logged, not from midday', async () => {
    await request(http)
      .post('/api/waste')
      .set(as('owner'))
      .send({ ingredientId: rice, quantity: 2.8, unit: 'kg', reason: 'spoilage', date: today() })
      .expect(201)
    await recalculate()
    expect((await row(rice))!.dailyRate).toBeCloseTo(2.1, 3)
    await prisma.system.wasteEntry.deleteMany({ where: { ingredientId: rice } })
  })

  test('once a day every open location gets a forecast, after four in the morning of its own day', async () => {
    const forecasts = app.get(ForecastService)
    const stored = () =>
      prisma.system.demandForecast.findMany({ where: { location: { isActive: true } } })
    const yesterday = dateOfDay(addDays(today(), -1))
    await prisma.system.demandForecast.updateMany({ data: { day: yesterday } })

    const early = new Date(`${today()}T07:00:00Z`) // two or three at night in New York
    await forecasts.calculateDue(early)
    const golden = (await stored()).filter((f) => f.organizationId === organizationId)
    expect(golden.every((f) => daysBetween(today(), f.day.toISOString().slice(0, 10)) < 0)).toBe(
      true,
    )

    const noon = new Date(`${today()}T17:00:00Z`)
    expect(await forecasts.calculateDue(noon)).toBeGreaterThan(0)
    const open = await prisma.system.location.count({
      where: { isActive: true, organization: { isActive: true } },
    })
    expect((await stored()).length).toBe(open)
    const here = (await stored()).find((f) => f.locationId === downtown)!
    expect(here.day.toISOString().slice(0, 10)).toBe(today())
    expect(here.rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ ingredientId: rice, dailyRate: 2 })]),
    )
    // The run stamps the real clock; a run made past four in the morning is the one that counts
    await prisma.system.demandForecast.updateMany({ data: { calculatedAt: noon } })
    expect(await forecasts.calculateDue(noon)).toBe(0)
  })

  test('a forecast somebody opened before four in the morning is redone once the day starts', async () => {
    const forecasts = app.get(ForecastService)
    const noon = new Date(`${today()}T17:00:00Z`)
    await forecasts.calculateDue(noon)
    await prisma.system.demandForecast.updateMany({ data: { calculatedAt: noon } })
    const night = new Date(`${today()}T06:30:00Z`) // half past one or two at night in New York
    await prisma.system.demandForecast.updateMany({
      where: { locationId: downtown },
      data: { day: dateOfDay(today()), calculatedAt: night },
    })
    expect(await forecasts.calculateDue(noon)).toBe(1)
    const here = await prisma.system.demandForecast.findFirstOrThrow({
      where: { locationId: downtown },
    })
    expect(here.calculatedAt.getTime()).toBeGreaterThan(night.getTime())
  })

  test("a chef's draft joins the vendor's open draft and never orders an item twice", async () => {
    const approved = await approveItem(rice, 9)
    const drafted = await request(http)
      .post('/api/purchasing/drafts')
      .set(as('chef'))
      .send({ lines: [{ ingredientId: oil, quantity: 4 }] })
      .expect(201)
    expect((drafted.body as Order[]).map((d) => d.id)).toEqual([approved.id])
    const twice = await request(http)
      .post('/api/purchasing/drafts')
      .set(as('chef'))
      .send({ lines: [{ ingredientId: rice, quantity: 2 }] })
      .expect(409)
    expect(twice.body.error.code).toBe('ITEM_ALREADY_APPROVED')
    expect(await prisma.system.purchaseDraft.count({ where: { vendorId, status: 'draft' } })).toBe(
      1,
    )
  })

  test('a vendor with an open order is not deleted', async () => {
    await approveItem(rice, 9)
    const refused = await request(http)
      .delete(`/api/vendors/${vendorId}`)
      .set(as('owner'))
      .expect(400)
    expect(refused.body.error.code).toBe('VENDOR_IN_USE')
  })

  test('the delivery days of another kitchen are removed from the path, not the open kitchen', async () => {
    await schedule(riverside, { weekdays: [2] }, 'owner').expect(200)
    // the owner has Downtown open on the screen and removes Riverside's days
    await request(http)
      .delete(`/api/vendors/${vendorId}/schedules/${riverside}`)
      .set(as('owner', downtown))
      .expect(200)
    expect(
      await prisma.system.deliverySchedule.count({ where: { vendorId, locationId: riverside } }),
    ).toBe(0)
    await request(http)
      .delete(`/api/vendors/${vendorId}/schedules/${riverside}`)
      .set(as('owner', downtown))
      .expect(404)
  })

  test('the order leaves as an Excel file and as text, with what the vendor needs to fill it', async () => {
    await request(http)
      .post('/api/vendor-products')
      .set('Cookie', cookies.owner)
      .send({
        vendorId,
        ingredientId: rice,
        name: `JASMINE 5KG ${stamp}`,
        sku: 'J-5',
        packSize: 5,
        packUnit: 'kg',
        packName: 'bag',
      })
      .expect(201)
    const inThree = addDays(today(), 3)
    await schedule(downtown, { weekdays: [weekdayOf(inThree)] }).expect(200)
    const order = await approveItem(rice, 15)
    expect(order).toMatchObject({ expectedOn: inThree, total: 30 })
    expect(order.reference).toMatch(/^PO-\d{6}-[0-9A-Z]{4}$/)

    const draft = await get(`/drafts/${order.id}/message`).expect(200)
    expect((draft.body as { text: string }).text).toMatch(/DRAFT, NOT APPROVED/)
    await post(`/drafts/${order.id}/approve`).expect(201)
    const text = ((await get(`/drafts/${order.id}/message`).expect(200)).body as { text: string })
      .text
    expect(text).not.toMatch(/DRAFT/)
    expect(text).toContain(`JASMINE 5KG ${stamp} (Probe rice ${stamp}) [J-5]: 3 bag of 5 kg`)

    const file = await get(`/drafts/${order.id}/workbook`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => done(null, Buffer.concat(chunks)))
      })
      .expect(200)
    expect(file.headers['content-type']).toMatch(/spreadsheetml/)
    expect(file.headers['content-disposition']).toContain(`${order.reference}-Probe-Supply`)
    const book = new Workbook()
    await book.xlsx.load(file.body as never)
    const rows: unknown[][] = []
    book.worksheets[0].eachRow((r) => rows.push((r.values as unknown[]).slice(1)))
    expect(rows).toContainEqual([
      'Product',
      'SKU',
      'Pack size',
      'Quantity',
      'Unit',
      'Unit price',
      'Line total',
    ])
    expect(rows).toContainEqual([
      `JASMINE 5KG ${stamp} (Probe rice ${stamp})`,
      'J-5',
      '5 kg',
      3,
      'bag',
      10,
      30,
    ])
    expect(rows[rows.length - 1].slice(-2)).toEqual(['Estimated total', 30])

    await get(`/drafts/${order.id}/workbook`, 'owner', riverside).expect(404)
  })
})
