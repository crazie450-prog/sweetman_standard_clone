import { BadRequestException, Logger, NotFoundException } from '@nestjs/common'
import type { CostingService } from '../../costing/costing.service'
import type { PrismaService } from '../../prisma/prisma.service'
import { tenantStorage, type TenantContext } from '../../tenancy/tenant-context'
import { RecipesService } from './recipes.service'

const RECIPE_ID = 'cl0000000000000000000001'

const nothingHolds = { usedIn: [], menuUsage: [], _count: { productions: 0 } }

function serviceWith(options: { holders?: unknown; deleted?: () => Promise<unknown> }) {
  const findUnique = jest.fn(async (args: { select: Record<string, unknown> }) =>
    'locationId' in args.select
      ? { name: 'Quail filling', locationId: null, yieldAmount: null, yieldUnit: null }
      : 'holders' in options
        ? options.holders
        : nothingHolds,
  )
  const del = jest.fn(options.deleted ?? (async () => ({})))
  const recalc = jest.fn(async () => undefined)
  const service = new RecipesService(
    { client: { recipe: { findUnique, delete: del } } } as unknown as PrismaService,
    { recalcOrganization: recalc } as unknown as CostingService,
  )
  const inTenant = <T>(fn: () => Promise<T>) =>
    tenantStorage.run(
      {
        organizationId: 'org',
        locationId: null,
        userId: 'user',
        role: 'owner',
        isPlatformAdmin: false,
        assignedLocationIds: [],
      } satisfies TenantContext,
      fn,
    )
  return { service, del, recalc, inTenant }
}

const prismaError = (code: string, message = code) => Object.assign(new Error(message), { code })

describe('RecipesService.remove', () => {
  let logged: jest.SpyInstance

  beforeEach(() => {
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    logged.mockRestore()
  })

  test('a failure nobody expected is logged with the recipe id and thrown again, not turned into not found', async () => {
    const failure = prismaError('P1017', 'connection reset')
    const { service, inTenant } = serviceWith({
      deleted: async () => {
        throw failure
      },
    })
    const error: unknown = await inTenant(() => service.remove(RECIPE_ID)).catch((e: unknown) => e)
    expect(error).toBe(failure)
    expect(error).not.toBeInstanceOf(NotFoundException)
    expect(logged).toHaveBeenCalledTimes(1)
    expect(String(logged.mock.calls[0][0])).toContain(RECIPE_ID)
  })

  test('a record that is already gone is not found, and nothing is logged', async () => {
    const { service, inTenant } = serviceWith({
      deleted: async () => {
        throw prismaError('P2025')
      },
    })
    const error: unknown = await inTenant(() => service.remove(RECIPE_ID)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NotFoundException)
    expect((error as NotFoundException).getResponse()).toMatchObject({ code: 'RECIPE_NOT_FOUND' })
    expect(logged).not.toHaveBeenCalled()
  })

  test('a foreign key refusal that slips past the read is still a recipe in use', async () => {
    const { service, inTenant } = serviceWith({
      deleted: async () => {
        throw prismaError('P2003')
      },
    })
    const error: unknown = await inTenant(() => service.remove(RECIPE_ID)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BadRequestException)
    expect((error as BadRequestException).getResponse()).toMatchObject({ code: 'RECIPE_IN_USE' })
    expect(logged).not.toHaveBeenCalled()
  })

  test('a recipe that is a sub-recipe is refused by name before anything is deleted', async () => {
    const { service, del, recalc, inTenant } = serviceWith({
      holders: {
        usedIn: [{ parent: { name: 'Quail Pancakes' } }],
        menuUsage: [],
        _count: { productions: 0 },
      },
    })
    const error: unknown = await inTenant(() => service.remove(RECIPE_ID)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BadRequestException)
    expect((error as BadRequestException).getResponse()).toEqual({
      code: 'RECIPE_IN_USE',
      message:
        'Quail filling is a sub-recipe of Quail Pancakes; remove it from Quail Pancakes or delete Quail Pancakes first',
      details: [{ field: 'parentRecipe', message: 'Quail Pancakes' }],
    })
    expect(del).not.toHaveBeenCalled()
    expect(recalc).not.toHaveBeenCalled()
  })

  test('a recipe nothing holds is deleted and the costs are recalculated', async () => {
    const { service, del, recalc, inTenant } = serviceWith({})
    await expect(inTenant(() => service.remove(RECIPE_ID))).resolves.toEqual({ ok: true })
    expect(del).toHaveBeenCalledWith({ where: { id: RECIPE_ID } })
    expect(recalc).toHaveBeenCalledWith('org')
  })

  test('a recipe that vanishes between the reach and the read is not found', async () => {
    const { service, del, inTenant } = serviceWith({ holders: null })
    const error: unknown = await inTenant(() => service.remove(RECIPE_ID)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NotFoundException)
    expect(del).not.toHaveBeenCalled()
  })
})
