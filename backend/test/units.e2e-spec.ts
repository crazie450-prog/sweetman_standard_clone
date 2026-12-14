import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { AppModule } from '../src/app.module'
import { configureApp } from '../src/app-setup'
import { PrismaService } from '../src/prisma/prisma.service'

type Unit = { value: string; label: string; dimension: string; id?: string }
type Failure = { error: { code: string; message: string } }

describe('Units an organization names (e2e)', () => {
  let app: INestApplication
  let prisma: PrismaService
  let http: ReturnType<INestApplication['getHttpServer']>
  let owner = ''
  let organizationId = ''
  let ingredientId = ''
  const stamp = Date.now().toString(36).slice(-4).replace(/s$/, 'x')

  const login = async (email: string): Promise<string> => {
    const res = await request(http)
      .post('/api/auth/login')
      .send({ email, password: 'Nexus_dev1' })
      .expect(200)
    const raw = res.headers['set-cookie']
    const cookies = Array.isArray(raw) ? raw : [raw]
    return cookies.map((c) => c.split(';')[0]).join('; ')
  }

  const catalogue = async (cookie: string) =>
    (await request(http).get('/api/units').set('Cookie', cookie).expect(200)).body as Unit[]

  const addUnit = (name: string, cookie = owner) =>
    request(http).post('/api/units').set('Cookie', cookie).send({ name })

  const addRule = (fromUnit: string, factor = 0.05) =>
    request(http)
      .post('/api/unit-conversions')
      .set('Cookie', owner)
      .send({ ingredientId, fromUnit, toUnit: 'kg', factor })

  const addShared = (fromUnit: string, toUnit: string, factor = 0.2) =>
    request(http)
      .post('/api/unit-conversions')
      .set('Cookie', owner)
      .send({ fromUnit, toUnit, factor })

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    http = app.getHttpServer()
    prisma = app.get(PrismaService)
    owner = await login('owner@goldenfork.com')
    const org = await prisma.system.organization.findUniqueOrThrow({
      where: { slug: 'golden-fork' },
    })
    organizationId = org.id
    const ingredient = await prisma.system.ingredient.create({
      data: { organizationId, name: `Pepper Probe ${stamp}`, unit: 'kg', costPerUnit: 20 },
    })
    ingredientId = ingredient.id
  })

  afterAll(async () => {
    await prisma.system.recipe.deleteMany({
      where: { name: { startsWith: `Pepper Probe ${stamp}` } },
    })
    await prisma.system.unitConversion.deleteMany({ where: { ingredientId } })
    await prisma.system.ingredient.delete({ where: { id: ingredientId } })
    await prisma.system.measurementUnit.deleteMany({
      where: {
        OR: [
          { label: { contains: stamp } },
          { organizationId, code: { in: ['mass', 'volume', 'weight'] } },
        ],
      },
    })
    await app.close()
  })

  test('a unit the organization names joins its catalogue, and only its own', async () => {
    const created = await addUnit(`to taste ${stamp}`).expect(201)
    const unit = created.body as Unit
    expect(unit.value).toBe(`to taste ${stamp}`)
    expect(unit.dimension).toBe(unit.value)

    expect((await catalogue(owner)).some((u) => u.value === unit.value)).toBe(true)
    expect((await catalogue(owner)).some((u) => u.value === 'kg')).toBe(true)
    const other = await login('owner@bellacucina.com')
    expect((await catalogue(other)).some((u) => u.value === unit.value)).toBe(false)
  })

  test('a unit the catalogue already carries, or one named twice, is refused', async () => {
    const known = await addUnit('Kilos').expect(409)
    expect((known.body as Failure).error.code).toBe('UNIT_ALREADY_KNOWN')
    for (const measure of ['Volume', 'mass', 'Weight']) {
      const kind = await addUnit(measure).expect(409)
      expect((kind.body as Failure).error.code).toBe('UNIT_ALREADY_KNOWN')
    }

    await addUnit(`${stamp} handful`).expect(201)
    const twice = await addUnit(`${stamp.toUpperCase()} HANDFULS`).expect(409)
    expect((twice.body as Failure).error.code).toBe('UNIT_ALREADY_RECORDED')
    const spaced = await addUnit(`${stamp}   handful`).expect(409)
    expect((spaced.body as Failure).error.code).toBe('UNIT_ALREADY_RECORDED')
  })

  test('a chef reads the units and does not add them', async () => {
    const chef = await login('ken@goldenfork.com')
    expect((await catalogue(chef)).length).toBeGreaterThan(0)
    await addUnit(`pinchful ${stamp}`, chef).expect(403)
  })

  test('an ingredient converts its own unit and a recipe is costed through it', async () => {
    const unit = `dash of ${stamp}`
    await addUnit(unit).expect(201)
    await addRule(unit, 0.05).expect(201)

    const recipe = await request(http)
      .post('/api/recipes')
      .set('Cookie', owner)
      .send({
        name: `Pepper Probe ${stamp} Steak`,
        portions: 1,
        ingredients: [{ ingredientId, quantity: 2, unit }],
      })
      .expect(201)
    const costed = await prisma.system.recipe.findUniqueOrThrow({
      where: { id: (recipe.body as { id: string }).id },
    })
    expect(Number(costed.totalCost)).toBeCloseTo(2, 3)
  })

  test('a unit of the organization has one value for an ingredient, so it bridges no measures', async () => {
    const unit = `scoop of ${stamp}`
    await addUnit(unit).expect(201)
    const rule = (fromUnit: string, toUnit: string) =>
      request(http)
        .post('/api/unit-conversions')
        .set('Cookie', owner)
        .send({ ingredientId, fromUnit, toUnit, factor: 0.05 })
    const both = await Promise.all([rule(unit, 'kg'), rule(unit, 'l')])
    expect(both.map((res) => res.status).sort()).toEqual([201, 400])
    const refused = both.find((res) => res.status === 400)!
    expect((refused.body as Failure).error.code).toBe('CONVERSION_ALREADY_RECORDED')
    expect(
      await prisma.system.unitConversion.count({ where: { ingredientId, fromUnit: unit } }),
    ).toBe(1)

    const later = await rule(unit, both[0].status === 201 ? 'l' : 'kg').expect(400)
    expect((later.body as Failure).error.message).toContain(unit)
  })

  test('a unit nothing names is not a unit a rule may use', async () => {
    const res = await addRule(`spoonful ${stamp}`).expect(400)
    expect((res.body as Failure).error.code).toBe('UNIT_NOT_IN_CATALOGUE')
  })

  test('a unit is kept while a rule uses it, and goes once nothing does', async () => {
    const unit = (await addUnit(`knob ${stamp}`).expect(201)).body as Unit
    const rule = await addRule(unit.value).expect(201)

    const kept = await request(http)
      .delete(`/api/units/${unit.id}`)
      .set('Cookie', owner)
      .expect(400)
    expect((kept.body as Failure).error.code).toBe('UNIT_IN_USE')
    expect((kept.body as Failure).error.message).toContain(`Pepper Probe ${stamp}`)

    await request(http)
      .delete(`/api/unit-conversions/${(rule.body as { id: string }).id}`)
      .set('Cookie', owner)
      .expect(200)
    await request(http).delete(`/api/units/${unit.id}`).set('Cookie', owner).expect(200)
    expect((await catalogue(owner)).some((u) => u.value === unit.value)).toBe(false)
  })

  test('a recipe line keeps its unit however the line spells it', async () => {
    const unit = (await addUnit(`${stamp} ladle`).expect(201)).body as Unit
    const recipe = await prisma.system.recipe.create({
      data: {
        organizationId,
        name: `Pepper Probe ${stamp} Ladled`,
        ingredients: {
          create: { ingredientId, quantity: 2, unit: `${stamp.toUpperCase()} LADLES` },
        },
      },
    })
    try {
      const kept = await request(http)
        .delete(`/api/units/${unit.id}`)
        .set('Cookie', owner)
        .expect(400)
      expect((kept.body as Failure).error.code).toBe('UNIT_IN_USE')
      expect((kept.body as Failure).error.message).toContain(`Pepper Probe ${stamp} Ladled`)
    } finally {
      await prisma.system.recipe.delete({ where: { id: recipe.id } })
    }
  })

  test("another organization's unit is not found", async () => {
    const unit = (await addUnit(`sprinkle of ${stamp}`).expect(201)).body as Unit
    const other = await login('owner@bellacucina.com')
    await request(http).delete(`/api/units/${unit.id}`).set('Cookie', other).expect(404)
  })

  test('a rule written while its unit is removed is refused, not left naming nothing', async () => {
    const unit = (await addUnit(`smidgen ${stamp}`).expect(201)).body as Unit
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let held = () => {}
    const holding = new Promise<void>((resolve) => (held = resolve))
    const removing = prisma.system.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "MeasurementUnit" WHERE "id" = ${unit.id} FOR UPDATE`
        await tx.measurementUnit.delete({ where: { id: unit.id } })
        held()
        await released
      },
      { timeout: 20000 },
    )
    await holding
    const answered = addRule(unit.value).then((res) => res)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    release()
    await removing
    expect((await answered).status).toBe(400)
    expect(
      await prisma.system.unitConversion.count({ where: { ingredientId, fromUnit: unit.value } }),
    ).toBe(0)
  })

  test('a unit removed while a rule naming it is written is kept', async () => {
    const unit = (await addUnit(`drop ${stamp}`).expect(201)).body as Unit
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let held = () => {}
    const holding = new Promise<void>((resolve) => (held = resolve))
    const writing = prisma.system.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "MeasurementUnit" WHERE "id" = ${unit.id} FOR SHARE`
        await tx.unitConversion.create({
          data: { organizationId, ingredientId, fromUnit: unit.value, toUnit: 'kg', factor: 0.01 },
        })
        held()
        await released
      },
      { timeout: 20000 },
    )
    await holding
    const answered = request(http)
      .delete(`/api/units/${unit.id}`)
      .set('Cookie', owner)
      .then((res) => res)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    release()
    await writing
    expect((await answered).status).toBe(400)
    expect(await prisma.system.measurementUnit.count({ where: { id: unit.id } })).toBe(1)
  })

  test('a rule between a weight and a volume for every ingredient is refused', async () => {
    const made: string[] = []
    try {
      for (const [fromUnit, toUnit] of [
        ['cup', 'kg'],
        ['g', 'ml'],
      ] as const) {
        const res = await addShared(fromUnit, toUnit)
        if (res.status === 201) made.push((res.body as { id: string }).id)
        expect(res.status).toBe(400)
        expect((res.body as Failure).error.code).toBe('CONVERSION_NEEDS_INGREDIENT')
        expect((res.body as Failure).error.message).toBe(
          `A conversion between ${fromUnit} and ${toUnit} differs from one ingredient to the next; choose the ingredient it is for`,
        )
      }
    } finally {
      for (const id of made)
        await request(http).delete(`/api/unit-conversions/${id}`).set('Cookie', owner)
    }
  })

  test('a rule that is not between a weight and a volume keeps its ingredient optional', async () => {
    const same = await addShared('g', 'kg', 0.001).expect(400)
    expect((same.body as Failure).error.code).toBe('CONVERSION_NOT_NEEDED')

    const counted = await addShared('dozen', 'kg', 0.6).expect(201)
    await request(http)
      .delete(`/api/unit-conversions/${(counted.body as { id: string }).id}`)
      .set('Cookie', owner)
      .expect(200)
  })

  test('a weight for one cup of an ingredient costs that ingredient and no other', async () => {
    const tomatoes = await prisma.system.ingredient.create({
      data: { organizationId, name: `Pepper Probe ${stamp} Tomatoes`, unit: 'kg', costPerUnit: 4 },
    })
    try {
      await request(http)
        .post('/api/unit-conversions')
        .set('Cookie', owner)
        .send({ ingredientId, fromUnit: 'cup', toUnit: 'kg', factor: 0.2 })
        .expect(201)
      const recipe = (name: string, lineIngredient: string) =>
        request(http)
          .post('/api/recipes')
          .set('Cookie', owner)
          .send({
            name: `Pepper Probe ${stamp} ${name}`,
            portions: 1,
            ingredients: [{ ingredientId: lineIngredient, quantity: 1, unit: 'cup' }],
          })
      const peppered = await recipe('Cup', ingredientId).expect(201)
      const costed = await prisma.system.recipe.findUniqueOrThrow({
        where: { id: (peppered.body as { id: string }).id },
      })
      expect(Number(costed.totalCost)).toBeCloseTo(4, 3)

      const refused = await recipe('Tomato Cup', tomatoes.id).expect(400)
      expect((refused.body as Failure).error.message).toContain('does not convert')
    } finally {
      await prisma.system.ingredient.delete({ where: { id: tomatoes.id } })
    }
  })

  test('an older rule between a weight and a volume for every ingredient still applies, and is changed only by naming one', async () => {
    const older = await prisma.system.unitConversion.create({
      data: { organizationId, fromUnit: 'tbsp', toUnit: 'kg', factor: 0.01 },
    })
    const name = `Pepper Probe ${stamp} Spoonful`
    try {
      const listed = await request(http)
        .get('/api/unit-conversions')
        .set('Cookie', owner)
        .expect(200)
      expect((listed.body as { id: string }[]).find((r) => r.id === older.id)).toMatchObject({
        ingredientId: null,
        recipeId: null,
        fromUnit: 'tbsp',
        toUnit: 'kg',
      })

      const recipe = await request(http)
        .post('/api/recipes')
        .set('Cookie', owner)
        .send({ name, portions: 1, ingredients: [{ ingredientId, quantity: 2, unit: 'tbsp' }] })
        .expect(201)
      const costed = await prisma.system.recipe.findUniqueOrThrow({
        where: { id: (recipe.body as { id: string }).id },
      })
      expect(Number(costed.totalCost)).toBeCloseTo(0.4, 3)

      const kept = await request(http)
        .patch(`/api/unit-conversions/${older.id}`)
        .set('Cookie', owner)
        .send({ factor: 0.02 })
        .expect(400)
      expect((kept.body as Failure).error.code).toBe('CONVERSION_NEEDS_INGREDIENT')

      await request(http)
        .patch(`/api/unit-conversions/${older.id}`)
        .set('Cookie', owner)
        .send({ ingredientId })
        .expect(200)
      const widened = await request(http)
        .patch(`/api/unit-conversions/${older.id}`)
        .set('Cookie', owner)
        .send({ ingredientId: null })
        .expect(400)
      expect((widened.body as Failure).error.code).toBe('CONVERSION_NEEDS_INGREDIENT')
    } finally {
      await prisma.system.recipe.deleteMany({ where: { name } })
      await request(http).delete(`/api/unit-conversions/${older.id}`).set('Cookie', owner)
      await prisma.system.unitConversion.deleteMany({ where: { id: older.id } })
    }
  })

  test('a cup line against an ingredient priced by the piece is refused until a conversion bridges it', async () => {
    const fish = await prisma.system.ingredient.create({
      data: { organizationId, name: `Pepper Probe ${stamp} Kanpachi`, unit: 'ea', costPerUnit: 12 },
    })
    const name = `Pepper Probe ${stamp} Crudo`
    const save = () =>
      request(http)
        .post('/api/recipes')
        .set('Cookie', owner)
        .send({
          name,
          portions: 1,
          ingredients: [{ ingredientId: fish.id, quantity: 2, unit: 'cup' }],
        })
    try {
      const refused = await save().expect(400)
      expect((refused.body as Failure).error.code).toBe('UNIT_NOT_CONVERTIBLE')
      expect((refused.body as Failure).error.message).toContain(fish.name)

      await request(http)
        .post('/api/unit-conversions')
        .set('Cookie', owner)
        .send({ ingredientId: fish.id, fromUnit: 'ea', toUnit: 'ml', factor: 250 })
        .expect(201)

      const made = await save().expect(201)
      const costed = await prisma.system.recipe.findUniqueOrThrow({
        where: { id: (made.body as { id: string }).id },
      })
      expect(Number(costed.totalCost)).toBeCloseTo(((2 * 236.5882365) / 250) * 12, 2)
    } finally {
      await prisma.system.recipe.deleteMany({ where: { name } })
      await prisma.system.ingredient.delete({ where: { id: fish.id } })
    }
  })

  test('a cup line reaches a gram price through millilitres and a recorded weight', async () => {
    const oil = await prisma.system.ingredient.create({
      data: { organizationId, name: `Pepper Probe ${stamp} Oil`, unit: 'g', costPerUnit: 0.02 },
    })
    const name = `Pepper Probe ${stamp} Dressing`
    const save = () =>
      request(http)
        .post('/api/recipes')
        .set('Cookie', owner)
        .send({
          name,
          portions: 1,
          ingredients: [{ ingredientId: oil.id, quantity: 1, unit: 'cup' }],
        })
    try {
      const refused = await save().expect(400)
      expect((refused.body as Failure).error.code).toBe('UNIT_NOT_CONVERTIBLE')

      await request(http)
        .post('/api/unit-conversions')
        .set('Cookie', owner)
        .send({ ingredientId: oil.id, fromUnit: 'ml', toUnit: 'g', factor: 0.92 })
        .expect(201)

      const made = await save().expect(201)
      const costed = await prisma.system.recipe.findUniqueOrThrow({
        where: { id: (made.body as { id: string }).id },
      })
      expect(Number(costed.totalCost)).toBeCloseTo(236.5882365 * 0.92 * 0.02, 2)
    } finally {
      await prisma.system.recipe.deleteMany({ where: { name } })
      await prisma.system.ingredient.delete({ where: { id: oil.id } })
    }
  })
})
