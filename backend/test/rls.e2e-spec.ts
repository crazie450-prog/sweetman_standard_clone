import { Client } from 'pg'
import { PrismaService } from '../src/prisma/prisma.service'
import { asSystem, tenantStorage, type TenantContext } from '../src/tenancy/tenant-context'
import { configWith } from './config'

jest.setTimeout(30000)

const OWNER_URL = configWith().getOrThrow('DATABASE_SYSTEM_URL', { infer: true })

const APP_URL = (() => {
  const url = new URL(OWNER_URL)
  url.username = 'nexus_app'
  url.password = 'nexus_app_dev'
  return url.toString()
})()

describe('RLS (layer 3)', () => {
  let db: Client
  let bellaCucina = ''
  let goldenFork = ''

  beforeAll(async () => {
    const owner = new Client({ connectionString: OWNER_URL })
    await owner.connect()
    const res = await owner.query<{ id: string; name: string }>(
      'SELECT id, name FROM "Organization" ORDER BY name',
    )
    bellaCucina = res.rows.find((r) => r.name.includes('Bella'))!.id
    goldenFork = res.rows.find((r) => r.name.includes('Golden'))!.id
    await owner.end()

    db = new Client({ connectionString: APP_URL })
    await db.connect()
  })

  afterAll(async () => {
    await db.end()
  })

  const setOrg = (id: string | null) =>
    db.query('SELECT set_config($1, $2, false)', ['app.current_org', id ?? ''])

  test('without an organization context no row is visible', async () => {
    await setOrg(null)
    for (const table of [
      'Vendor',
      'Ingredient',
      'Recipe',
      'Sale',
      'IngredientPriceHistory',
      'VendorProduct',
      'PurchaseDraft',
      'DeliverySchedule',
      'DemandForecast',
      'PurchaseRejection',
      'MeasurementUnit',
    ]) {
      const res = await db.query<{ count: string }>(`SELECT count(*) FROM "${table}"`)
      expect(Number(res.rows[0].count)).toBe(0)
    }
  })

  test('with a context exactly one organization is visible — its own', async () => {
    await setOrg(goldenFork)
    const res = await db.query<{ orgs: string; total: string }>(
      'SELECT count(DISTINCT "organizationId") AS orgs, count(*) AS total FROM "Vendor"',
    )
    expect(Number(res.rows[0].total)).toBeGreaterThan(0)
    expect(Number(res.rows[0].orgs)).toBe(1)

    const foreign = await db.query('SELECT id FROM "Vendor" WHERE "organizationId" = $1', [
      bellaCucina,
    ])
    expect(foreign.rowCount).toBe(0)
  })

  test('switching the context switches the visible set', async () => {
    await setOrg(bellaCucina)
    const a = await db.query<{ count: string }>('SELECT count(*) FROM "Vendor"')
    await setOrg(goldenFork)
    const b = await db.query<{ count: string }>('SELECT count(*) FROM "Vendor"')
    expect(Number(a.rows[0].count)).toBeGreaterThan(0)
    expect(Number(b.rows[0].count)).toBeGreaterThan(0)
    expect(a.rows[0].count).not.toBe(b.rows[0].count)
  })

  test('every table in the schema is under a policy, child tables included', async () => {
    const res = await db.query<{ relname: string }>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`,
    )
    const unprotected = res.rows.map((r) => r.relname).filter((t) => t !== '_prisma_migrations')
    expect(unprotected).toEqual([])
  })

  test('tables that reach their tenant through a parent are scoped too', async () => {
    await setOrg(null)
    for (const table of [
      'RecipeIngredient',
      'RecipeComponent',
      'Instruction',
      'MenuItemRecipe',
      'MenuItemOnMenu',
      'MenuOnLocation',
      'SaleItem',
      'IngredientLocationStock',
      'IngredientLocationSettings',
      'UserLocation',
      'UserSession',
      'InvoiceItem',
      'PurchaseDraftLine',
      'Organization',
    ]) {
      const res = await db.query<{ count: string }>(`SELECT count(*) FROM "${table}"`)
      expect(Number(res.rows[0].count)).toBe(0)
    }
  })

  test('a vendor product is visible only through its own organization', async () => {
    await setOrg(goldenFork)
    const own = await db.query<{ count: string }>('SELECT count(*) FROM "VendorProduct"')
    expect(Number(own.rows[0].count)).toBeGreaterThan(0)

    await setOrg(bellaCucina)
    const other = await db.query<{ count: string }>(
      'SELECT count(*) FROM "VendorProduct" WHERE "organizationId" = $1',
      [goldenFork],
    )
    expect(Number(other.rows[0].count)).toBe(0)
  })

  test('a sale line item is visible only through its own organization', async () => {
    await setOrg(goldenFork)
    const own = await db.query<{ count: string }>('SELECT count(*) FROM "SaleItem"')
    expect(Number(own.rows[0].count)).toBeGreaterThan(0)

    await setOrg(bellaCucina)
    const other = await db.query<{ count: string }>('SELECT count(*) FROM "SaleItem"')
    expect(Number(other.rows[0].count)).toBe(0)
  })

  test('WITH CHECK blocks writing a row into a foreign organization', async () => {
    await setOrg(goldenFork)
    await expect(
      db.query(
        `INSERT INTO "Vendor" (id, "organizationId", name, status, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'active', now(), now())`,
        ['rls-test-vendor', bellaCucina, 'Smuggled Vendor'],
      ),
    ).rejects.toThrow(/row-level security/i)
  })

  test('the fingerprint of a document is read only inside its own organization', async () => {
    const owner = new Client({ connectionString: OWNER_URL })
    await owner.connect()
    const id = `rls-fingerprint-${Date.now()}`
    const fingerprint = `rls-${Date.now()}`
    try {
      await owner.query(
        `INSERT INTO "Document" (id, "organizationId", type, "fileKey", "fileName", "mimeType", size, status, fingerprint, "createdAt", "updatedAt")
         VALUES ($1, $2, 'invoice', $3, 'rls.csv', 'text/csv', 1, 'requires_review', $4, now(), now())`,
        [id, goldenFork, `rls/${id}`, fingerprint],
      )
      await setOrg(bellaCucina)
      const foreign = await db.query('SELECT fingerprint FROM "Document" WHERE fingerprint = $1', [
        fingerprint,
      ])
      expect(foreign.rowCount).toBe(0)
      const theirs = await db.query<{ count: string }>(
        'SELECT count(*) FROM "Document" WHERE "organizationId" = $1',
        [goldenFork],
      )
      expect(Number(theirs.rows[0].count)).toBe(0)
      await setOrg(goldenFork)
      const own = await db.query<{ fingerprint: string }>(
        'SELECT fingerprint FROM "Document" WHERE id = $1',
        [id],
      )
      expect(own.rows.map((r) => r.fingerprint)).toEqual([fingerprint])
    } finally {
      await owner.query('DELETE FROM "Document" WHERE id = $1', [id])
      await owner.end()
    }
  })
})

describe('RLS for the application client', () => {
  let prisma: PrismaService
  let owner: Client
  let bellaCucina = ''
  let goldenFork = ''

  const inOrganization = <T>(organizationId: string, fn: () => Promise<T>) =>
    tenantStorage.run(
      {
        organizationId,
        locationId: null,
        userId: 'rls-test',
        role: 'owner',
        isPlatformAdmin: false,
      } satisfies TenantContext,
      async () => await fn(),
    )

  beforeAll(async () => {
    prisma = new PrismaService(configWith())
    await prisma.onModuleInit()
    owner = new Client({ connectionString: OWNER_URL })
    await owner.connect()
    const res = await owner.query<{ id: string; name: string }>(
      'SELECT id, name FROM "Organization" ORDER BY name',
    )
    bellaCucina = res.rows.find((r) => r.name.includes('Bella'))!.id
    goldenFork = res.rows.find((r) => r.name.includes('Golden'))!.id
  })

  afterAll(async () => {
    await prisma.onModuleDestroy()
    await owner.end()
  })

  test("a tenant request reads only its organization's rows when the tenant extension is not in the way", async () => {
    const seen = await inOrganization(
      goldenFork,
      () =>
        prisma.client.$queryRaw<{ organizationId: string }[]>`
        SELECT DISTINCT "organizationId" FROM "Recipe"`,
    )
    expect(seen).toEqual([{ organizationId: goldenFork }])
  })

  test('a tenant request cannot write a row into another organization', async () => {
    await expect(
      inOrganization(
        goldenFork,
        () =>
          prisma.client.$executeRaw`
          INSERT INTO "Vendor" (id, "organizationId", name, status, "createdAt", "updatedAt")
          VALUES ('rls-app-vendor', ${bellaCucina}, 'Smuggled Vendor', 'active', now(), now())`,
      ),
    ).rejects.toThrow(/row-level security/i)
  })

  test('an interactive transaction in a tenant request sees only its organization', async () => {
    const seen = await inOrganization(bellaCucina, () =>
      prisma.client.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ organizationId: string }[]>`
          SELECT DISTINCT "organizationId" FROM "Ingredient"`
        const foreign = await tx.$queryRaw<{ count: bigint }[]>`
          SELECT count(*) FROM "Ingredient" WHERE "organizationId" = ${goldenFork}`
        return { rows, foreign: Number(foreign[0].count) }
      }),
    )
    expect(seen).toEqual({ rows: [{ organizationId: bellaCucina }], foreign: 0 })
  })

  test('inside an interactive transaction the tenant layer still stamps writes, and the client outside it still reads its organization', async () => {
    const seen = await inOrganization(goldenFork, () =>
      prisma.client
        .$transaction(async (tx) => {
          const vendor = await (
            tx.vendor.create as unknown as (a: object) => Promise<{ organizationId: string }>
          )({ data: { name: 'RLS Stamped Vendor' } })
          const outside = await prisma.client.recipe.count()
          throw Object.assign(new Error('rollback'), { seen: [vendor.organizationId, outside] })
        })
        .catch((e: { seen?: [string, number] }) => e.seen),
    )
    expect(seen?.[0]).toBe(goldenFork)
    expect(seen?.[1]).toBeGreaterThan(0)
  })

  test('outside any tenant context and outside the system scope nothing is read', async () => {
    expect(await prisma.client.recipe.count()).toBe(0)
    expect(await asSystem(() => prisma.client.recipe.count())).toBeGreaterThan(0)
  })

  test('the table owner without BYPASSRLS sees no rows while row-level security is forced', async () => {
    const asOwnerWithout = async (force: boolean) => {
      await owner.query('BEGIN')
      try {
        await owner.query('CREATE ROLE rls_probe_owner NOLOGIN NOBYPASSRLS')
        await owner.query('ALTER TABLE "Recipe" OWNER TO rls_probe_owner')
        if (!force) await owner.query('ALTER TABLE "Recipe" NO FORCE ROW LEVEL SECURITY')
        await owner.query('SET LOCAL ROLE rls_probe_owner')
        const res = await owner.query<{ count: string }>('SELECT count(*) FROM "Recipe"')
        return Number(res.rows[0].count)
      } finally {
        await owner.query('ROLLBACK')
      }
    }
    expect(await asOwnerWithout(true)).toBe(0)
    expect(await asOwnerWithout(false)).toBeGreaterThan(0)
  })
})
