import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { AppModule } from '../src/app.module'
import { configureApp } from '../src/app-setup'
import { PrismaService } from '../src/prisma/prisma.service'

jest.setTimeout(30000)

describe('Deleting a recipe says what holds it (e2e)', () => {
  let app: INestApplication
  let prisma: PrismaService
  let http: ReturnType<INestApplication['getHttpServer']>
  let ownerCookie = ''
  let organizationId = ''
  let downtown = ''
  let elsewhere = ''
  const stamp = Date.now()
  const made = {
    recipes: [] as string[],
    dishes: [] as string[],
    batches: [] as string[],
  }

  const login = async (email: string): Promise<string> => {
    const res = await request(http)
      .post('/api/auth/login')
      .send({ email, password: 'Nexus_dev1' })
      .expect(200)
    const raw = res.headers['set-cookie']
    const cookies = Array.isArray(raw) ? raw : [raw]
    return cookies.map((c) => c.split(';')[0]).join('; ')
  }

  const recipe = async (name: string) => {
    const row = await prisma.system.recipe.create({
      data: { organizationId, name: `${name} ${stamp}`, portions: 2 },
    })
    made.recipes.push(row.id)
    return row
  }

  const remove = (id: string, at?: string) => {
    const req = request(http).delete(`/api/recipes/${id}`).set('Cookie', ownerCookie)
    return at ? req.set('X-Location-Id', at) : req
  }

  const errorOf = (res: { body: unknown }) =>
    (res.body as { error: { code: string; message: string; details?: unknown } }).error

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    http = app.getHttpServer()
    prisma = app.get(PrismaService)
    ownerCookie = await login('owner@goldenfork.com')
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    organizationId = org.id
    const locations = await prisma.system.location.findMany({
      where: { organizationId },
      orderBy: { name: 'asc' },
    })
    downtown = locations.find((l) => l.name === 'Golden Fork — Downtown')!.id
    elsewhere = locations.find((l) => l.id !== downtown)!.id
  })

  afterAll(async () => {
    await prisma.system.production.deleteMany({ where: { id: { in: made.batches } } })
    await prisma.system.menuItem.deleteMany({ where: { id: { in: made.dishes } } })
    await prisma.system.recipe.deleteMany({ where: { id: { in: made.recipes } } })
    await app.close()
  })

  test('a sub-recipe is refused with its parent named, and stays', async () => {
    const parent = await recipe('Probe Parent')
    const child = await recipe('Probe Child')
    await prisma.system.recipeComponent.create({
      data: { parentId: parent.id, componentId: child.id, quantity: 1, unit: 'portion' },
    })
    const res = await remove(child.id).expect(400)
    expect(errorOf(res)).toEqual({
      code: 'RECIPE_IN_USE',
      message: `${child.name} is a sub-recipe of ${parent.name}; remove it from ${parent.name} or delete ${parent.name} first`,
      details: [{ field: 'parentRecipe', message: parent.name }],
    })
    expect(await prisma.system.recipe.count({ where: { id: child.id } })).toBe(1)
  })

  test('a recipe on a menu item is refused with the menu item named', async () => {
    const onMenu = await recipe('Probe On Menu')
    const dish = await prisma.system.menuItem.create({
      data: { organizationId, name: `Probe Plate ${stamp}`, price: 9 },
    })
    made.dishes.push(dish.id)
    await prisma.system.menuItemRecipe.create({
      data: { menuItemId: dish.id, recipeId: onMenu.id, portions: 1 },
    })
    const res = await remove(onMenu.id).expect(400)
    expect(errorOf(res)).toEqual({
      code: 'RECIPE_IN_USE',
      message: `${onMenu.name} is on the menu item Probe Plate ${stamp}; take it off it first`,
      details: [{ field: 'menuItem', message: `Probe Plate ${stamp}` }],
    })
    expect(await prisma.system.recipe.count({ where: { id: onMenu.id } })).toBe(1)
  })

  test('a recipe with production recorded is refused with the number of batches, wherever the request is made', async () => {
    const produced = await recipe('Probe Produced')
    for (const minutes of [1, 2]) {
      const batch = await prisma.system.production.create({
        data: {
          organizationId,
          locationId: downtown,
          recipeId: produced.id,
          quantity: 1,
          unit: 'portion',
          date: new Date(Date.now() - minutes * 60_000),
        },
      })
      made.batches.push(batch.id)
    }
    const message = `${produced.name} has 2 production batches recorded and cannot be deleted`
    for (const at of [undefined, elsewhere]) {
      const res = await remove(produced.id, at).expect(400)
      expect(errorOf(res)).toEqual({
        code: 'RECIPE_IN_USE',
        message,
        details: [{ field: 'productionBatches', message: '2' }],
      })
    }
    expect(await prisma.system.recipe.count({ where: { id: produced.id } })).toBe(1)
  })

  test('the parent is deleted first and then the sub-recipe', async () => {
    const parent = await recipe('Probe First')
    const child = await recipe('Probe Second')
    await prisma.system.recipeComponent.create({
      data: { parentId: parent.id, componentId: child.id, quantity: 1, unit: 'portion' },
    })
    await remove(parent.id).expect(200)
    await remove(child.id).expect(200)
    expect(await prisma.system.recipe.count({ where: { id: { in: [parent.id, child.id] } } })).toBe(
      0,
    )
  })

  test('a recipe that does not exist is not found', async () => {
    const res = await remove('cl0000000000000000000000').expect(404)
    expect(errorOf(res)).toMatchObject({ code: 'RECIPE_NOT_FOUND', message: 'Recipe not found' })
  })
})
