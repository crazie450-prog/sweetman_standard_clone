import { JwtService } from '@nestjs/jwt'
import type { Request, Response } from 'express'
import { TenantMiddleware } from './tenant.middleware'
import { tenantStorage, type TenantContext } from './tenant-context'
import type { PrismaService } from '../prisma/prisma.service'
import { configWith } from '../../test/config'

const config = configWith()
const jwt = new JwtService()
const GOLDEN = 'org-golden-fork'

const bella: TenantContext = {
  organizationId: 'org-bella-cucina',
  locationId: null,
  userId: 'user-bella',
  role: 'owner',
  isPlatformAdmin: false,
}

const golden: TenantContext = {
  organizationId: GOLDEN,
  locationId: 'location-downtown',
  userId: 'user-golden',
  role: 'manager',
  isPlatformAdmin: false,
}

interface StoredUser {
  organizationId: string
  isActive: boolean
  role: TenantContext['role']
  isPlatformAdmin: boolean
  organization: { isActive: boolean }
}

const stored: StoredUser = {
  organizationId: GOLDEN,
  isActive: true,
  role: 'manager',
  isPlatformAdmin: false,
  organization: { isActive: true },
}

const findUnique = jest.fn<Promise<StoredUser | null>, [unknown]>()
const prisma = { client: { user: { findUnique } } } as unknown as PrismaService
const middleware = new TenantMiddleware(jwt, config, prisma)

beforeEach(() => {
  findUnique.mockReset()
  findUnique.mockResolvedValue(stored)
})

const token = (
  claims: object = {},
  secret = config.getOrThrow('JWT_ACCESS_SECRET', { infer: true }),
) => jwt.sign({ sub: 'user-golden', org: GOLDEN, role: 'manager', ...claims }, { secret })

type Tenanted = Request & { tenant?: TenantContext }

const requestWith = (accessToken?: string) =>
  ({
    headers: { 'x-location-id': 'location-downtown' },
    cookies: accessToken === undefined ? {} : { access_token: accessToken },
  }) as unknown as Tenanted

async function handle(req: Tenanted, inside: () => void = () => {}) {
  const seen: (TenantContext | undefined)[] = []
  const next = jest.fn(() => {
    seen.push(tenantStorage.getStore())
    inside()
  })
  await middleware.use(req, {} as Response, next)
  return { next, seen }
}

const refused: [string, StoredUser | null][] = [
  ['an account that no longer exists', null],
  ['a deactivated account', { ...stored, isActive: false }],
  [
    'an account whose organization is deactivated',
    { ...stored, organization: { isActive: false } },
  ],
]

describe('TenantMiddleware', () => {
  test('a verified token holds its organization inside next and nowhere once use returns', async () => {
    await tenantStorage.exit(async () => {
      const req = requestWith(token())
      const { next, seen } = await handle(req)
      expect(tenantStorage.getStore()).toBeUndefined()
      expect(next).toHaveBeenCalledTimes(1)
      expect(seen).toEqual([golden])
      expect(seen[0]).toBe(req.tenant)
    })
  })

  test('what next starts asynchronously still holds the organization', async () => {
    let later: Promise<TenantContext | undefined> | undefined
    await tenantStorage.exit(() =>
      handle(requestWith(token()), () => {
        later = Promise.resolve().then(() => tenantStorage.getStore())
      }),
    )
    expect(await later).toEqual(golden)
  })

  test.each([
    ['no access cookie', undefined],
    ['an empty access cookie', ''],
    ['a malformed access cookie', 'not-a-token'],
    ['a token signed with another secret', token({}, 'another-secret-0123456789abcdefghij')],
    ['an expired token', token({ exp: Math.floor(Date.now() / 1000) - 60 })],
  ])(
    '%s: next sees no organization, not even the one around it, and no account is read',
    async (_, cookie) => {
      await tenantStorage.run(bella, async () => {
        const req = requestWith(cookie)
        const { next, seen } = await handle(req)
        expect(next).toHaveBeenCalledTimes(1)
        expect(seen).toEqual([undefined])
        expect(req.tenant).toBeUndefined()
        expect(tenantStorage.getStore()).toBe(bella)
      })
      expect(findUnique).not.toHaveBeenCalled()
    },
  )

  test('the role, the platform flag and the organization come from the stored account, not from the token', async () => {
    findUnique.mockResolvedValue({
      ...stored,
      organizationId: 'org-stored',
      role: 'staff',
      isPlatformAdmin: false,
    })
    const { seen } = await tenantStorage.exit(() =>
      handle(requestWith(token({ role: 'owner', pa: true }))),
    )
    expect(seen).toEqual([
      { ...golden, organizationId: 'org-stored', role: 'staff', isPlatformAdmin: false },
    ])
  })

  test.each(refused)('%s: a token that still verifies opens nothing', async (_, row) => {
    findUnique.mockResolvedValue(row)
    await tenantStorage.run(bella, async () => {
      const req = requestWith(token())
      const { next, seen } = await handle(req)
      expect(next).toHaveBeenCalledTimes(1)
      expect(seen).toEqual([undefined])
      expect(req.tenant).toBeUndefined()
      expect(tenantStorage.getStore()).toBe(bella)
    })
  })

  test('the account is read once, by the id its token names, outside every organization', async () => {
    const during: (TenantContext | undefined)[] = []
    findUnique.mockImplementation(async () => {
      during.push(tenantStorage.getStore())
      return stored
    })
    await tenantStorage.run(bella, () => handle(requestWith(token())))
    expect(during).toEqual([undefined])
    expect(findUnique).toHaveBeenCalledTimes(1)
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'user-golden' } }),
    )
  })

  test('an account that cannot be read lets nothing through', async () => {
    const down = new Error('database unreachable')
    findUnique.mockRejectedValue(down)
    const next = jest.fn()
    await expect(middleware.use(requestWith(token()), {} as Response, next)).rejects.toThrow(down)
    expect(next).not.toHaveBeenCalled()
  })

  test('inside a platform scope the request holds its own organization, and the scope is back once use returns', async () => {
    const platform: TenantContext = { ...bella, isPlatformAdmin: true, platformScope: true }
    await tenantStorage.run(platform, async () => {
      const { next, seen } = await handle(requestWith(token()))
      expect(next).toHaveBeenCalledTimes(1)
      expect(seen).toEqual([golden])
      expect(tenantStorage.getStore()).toBe(platform)
    })
  })

  test('outside every tenant, a request without a token leaves nothing behind', async () => {
    await tenantStorage.run(bella, () =>
      tenantStorage.exit(async () => {
        const { next, seen } = await handle(requestWith())
        expect(next).toHaveBeenCalledTimes(1)
        expect(seen).toEqual([undefined])
        expect(tenantStorage.getStore()).toBeUndefined()
      }),
    )
  })

  test('an exception thrown inside next ends the scope with it', async () => {
    await tenantStorage.exit(async () => {
      const refusal = new Error('refused by a guard')
      await expect(
        handle(requestWith(token()), () => {
          throw refusal
        }),
      ).rejects.toThrow(refusal)
      expect(tenantStorage.getStore()).toBeUndefined()
    })
  })
})
