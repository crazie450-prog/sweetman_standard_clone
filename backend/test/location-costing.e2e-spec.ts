import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { AppModule } from '../src/app.module'
import { configureApp } from '../src/app-setup'
import { PrismaService } from '../src/prisma/prisma.service'

jest.setTimeout(60000)

describe('recipe and dish costs follow the price of the location in the header', () => {
  let app: INestApplication
  let prisma: PrismaService
  let http: ReturnType<INestApplication['getHttpServer']>
  let cookie = ''
  const stamp = Date.now()
  const name = (what: string) => `LC ${stamp} ${what}`
  let here = ''
  let there = ''
  let ingredientId = ''
  let baseId = ''
  let parentId = ''
  let dishId = ''

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    http = app.getHttpServer()
    prisma = app.get(PrismaService)
    const res = await request(http)
      .post('/api/auth/login')
      .send({ email: 'owner@goldenfork.com', password: 'Nexus_dev1' })
      .expect(200)
    const raw = res.headers['set-cookie']
    cookie = (Array.isArray(raw) ? raw : [raw]).map((c) => c.split(';')[0]).join('; ')

    const org = await prisma.system.user.findUniqueOrThrow({
      where: { email: 'owner@goldenfork.com' },
      select: { organizationId: true },
    })
    const locations = await prisma.system.location.findMany({
      where: { organizationId: org.organizationId, isActive: true },
      orderBy: { name: 'asc' },
      take: 2,
    })
    here = locations[0].id
    there = locations[1].id

    ingredientId = (
      await request(http)
        .post('/api/ingredients')
        .set('Cookie', cookie)
        .send({ name: name('Saffron'), unit: 'kg', costPerUnit: 10 })
        .expect(201)
    ).body.id
    baseId = (
      await request(http)
        .post('/api/recipes')
        .set('Cookie', cookie)
        .send({
          name: name('Base'),
          portions: 1,
          ingredients: [{ ingredientId, quantity: 1, unit: 'kg' }],
        })
        .expect(201)
    ).body.id
    parentId = (
      await request(http)
        .post('/api/recipes')
        .set('Cookie', cookie)
        .send({ name: name('Parent'), portions: 2 })
        .expect(201)
    ).body.id
    await request(http)
      .post(`/api/recipes/${parentId}/components`)
      .set('Cookie', cookie)
      .send({ componentId: baseId, quantity: 1, unit: 'portion' })
      .expect(201)
    dishId = (
      await request(http)
        .post('/api/menu-items')
        .set('Cookie', cookie)
        .send({ name: name('Dish'), price: 40, recipes: [{ recipeId: parentId, portions: 1 }] })
        .expect(201)
    ).body.id

    await request(http)
      .patch(`/api/ingredients/${ingredientId}`)
      .set('Cookie', cookie)
      .set('X-Location-Id', here)
      .send({ costPerUnit: 14 })
      .expect(200)
  })

  afterAll(async () => {
    await prisma.system.saleItem.deleteMany({ where: { menuItemId: dishId } })
    await prisma.system.sale.deleteMany({ where: { items: { none: {} } } })
    await prisma.system.production.deleteMany({ where: { recipeId: { in: [baseId, parentId] } } })
    await prisma.system.menuItem.deleteMany({ where: { id: dishId } })
    await prisma.system.recipe.deleteMany({ where: { id: parentId } })
    await prisma.system.recipe.deleteMany({ where: { id: baseId } })
    await prisma.system.ingredientPriceHistory.deleteMany({ where: { ingredientId } })
    await prisma.system.ingredientLocationSettings.deleteMany({ where: { ingredientId } })
    await prisma.system.ingredient.deleteMany({ where: { id: ingredientId } })
    await app.close()
  })

  const recipeCost = async (id: string, location?: string) => {
    const req = request(http).get('/api/recipes').set('Cookie', cookie)
    if (location) req.set('X-Location-Id', location)
    const rows = (await req.expect(200)).body as { id: string; cost: number }[]
    return rows.find((r) => r.id === id)?.cost
  }

  it('a recipe costs what its ingredients cost at the location in the header', async () => {
    expect(await recipeCost(baseId, here)).toBe(14)
    expect(await recipeCost(baseId, there)).toBe(10)
    expect(await recipeCost(baseId)).toBe(10)
  })

  it('a parent recipe carries the location price of its sub-recipe', async () => {
    expect(await recipeCost(parentId, here)).toBe(14)
    expect(await recipeCost(parentId, there)).toBe(10)
  })

  it('one recipe and its detail lines agree on the location price', async () => {
    const one = await request(http)
      .get(`/api/recipes/${parentId}`)
      .set('Cookie', cookie)
      .set('X-Location-Id', here)
      .expect(200)
    expect(one.body.cost).toBe(14)
    expect(one.body.foodCostPct).toBe(17.5)

    const base = await request(http)
      .get(`/api/recipes/${baseId}/detail`)
      .set('Cookie', cookie)
      .set('X-Location-Id', here)
      .expect(200)
    expect(base.body.cost).toBe(14)
    expect(base.body.ingredients[0].cost).toBe(14)

    const parent = await request(http)
      .get(`/api/recipes/${parentId}/detail`)
      .set('Cookie', cookie)
      .set('X-Location-Id', there)
      .expect(200)
    expect(parent.body.cost).toBe(10)
    expect(parent.body.components[0].cost).toBe(10)
  })

  it('a dish is costed at the location in the header, and the shared base stays as it was', async () => {
    const dishCost = async (location?: string) => {
      const req = request(http).get('/api/menu-items').set('Cookie', cookie)
      if (location) req.set('X-Location-Id', location)
      const rows = (await req.expect(200)).body as { id: string; cost: number }[]
      return rows.find((r) => r.id === dishId)?.cost
    }
    expect(await dishCost(here)).toBe(7)
    expect(await dishCost(there)).toBe(5)
    expect(await dishCost()).toBe(5)

    const stored = await prisma.system.recipe.findUniqueOrThrow({ where: { id: baseId } })
    expect(stored.totalCost.toNumber()).toBe(10)
  })

  it('a batch and a sale recorded at a location are costed at its price', async () => {
    const batch = await request(http)
      .post('/api/production')
      .set('Cookie', cookie)
      .set('X-Location-Id', here)
      .send({ recipeId: baseId, quantity: 1, unit: 'portion' })
      .expect(201)
    expect(Number(batch.body.cost)).toBe(14)

    const sale = await request(http)
      .post('/api/sales')
      .set('Cookie', cookie)
      .set('X-Location-Id', there)
      .send({ items: [{ menuItemId: dishId, quantity: 2 }] })
      .expect(201)
    expect(Number(sale.body.items[0].unitCost)).toBe(5)

    const saleHere = await request(http)
      .post('/api/sales')
      .set('Cookie', cookie)
      .set('X-Location-Id', here)
      .send({ items: [{ menuItemId: dishId, quantity: 1 }] })
      .expect(201)
    expect(Number(saleHere.body.items[0].unitCost)).toBe(7)
  })

  it('food-cost variance prices the standard cost of a dish at the location in the header', async () => {
    const standard = async (location: string) => {
      const res = await request(http)
        .get('/api/analytics/food-cost-variance')
        .set('Cookie', cookie)
        .set('X-Location-Id', location)
        .expect(200)
      const rows = res.body.byDish as { menuItemId: string; standardCost: number }[]
      return rows.find((r) => r.menuItemId === dishId)?.standardCost
    }
    expect(await standard(here)).toBe(7)
    expect(await standard(there)).toBe(10)
  })
})
