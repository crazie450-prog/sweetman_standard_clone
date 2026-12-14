import { INestApplication } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { JwtService } from '@nestjs/jwt'
import { Test } from '@nestjs/testing'
import { Agent } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { AppModule } from '../src/app.module'
import { configureApp } from '../src/app-setup'
import { PrismaService } from '../src/prisma/prisma.service'
import type { AppConfig } from '../src/config/env.validation'

jest.setTimeout(60000)

const PASSWORD = 'Nexus_dev1'
const ORG = 'E2E Keep-alive Kitchen'
const EMAIL = 'e2e-keep-alive@test.nexus'

describe('A reused connection carries no other organization (e2e)', () => {
  let app: INestApplication
  let prisma: PrismaService
  let base = ''
  let connections = 0
  let agent: Agent
  let golden = ''
  let goldenLocations: string[] = []

  const login = (email: string, password = PASSWORD) =>
    request(base).post('/api/auth/login').agent(agent).send({ email, password })

  const visitGoldenFork = async () => {
    const signedIn = await login('owner@goldenfork.com').expect(200)
    const cookies = signedIn.headers['set-cookie'] as unknown as string[]
    const current = await request(base)
      .get('/api/organizations/current')
      .agent(agent)
      .set('Cookie', cookies.map((c) => c.split(';')[0]).join('; '))
      .expect(200)
    expect(current.body.name).toBe('The Golden Fork Group')
  }

  const clear = async () => {
    await prisma.system.user.deleteMany({ where: { email: EMAIL } })
    await prisma.system.location.deleteMany({
      where: { organizationId: golden, name: 'Main', id: { notIn: goldenLocations } },
    })
    await prisma.system.organization.deleteMany({ where: { name: ORG } })
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.listen(0, '127.0.0.1')
    const server = app.getHttpServer()
    server.on('connection', () => connections++)
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    prisma = app.get(PrismaService)

    golden = (await prisma.system.organization.findFirstOrThrow({ where: { slug: 'golden-fork' } }))
      .id
    goldenLocations = (
      await prisma.system.location.findMany({ where: { organizationId: golden } })
    ).map((l) => l.id)
    await clear()
  })

  beforeEach(() => {
    agent = new Agent({ keepAlive: true, maxSockets: 1 })
    connections = 0
  })

  afterEach(() => agent.destroy())

  afterAll(async () => {
    await clear()
    await app.close()
  })

  test('Bella Cucina signs in on a connection that has just served Golden Fork, six times out of six', async () => {
    const answers: [number, string][] = []
    for (let i = 0; i < 6; i++) {
      await visitGoldenFork()
      const res = await login('owner@bellacucina.com')
      answers.push([res.status, res.body.organizationName])
    }
    expect(answers).toEqual(Array.from({ length: 6 }, () => [200, 'Bella Cucina LLC']))
    expect(connections).toBe(1)
  })

  test('the same connection still refuses Bella Cucina a wrong password', async () => {
    await visitGoldenFork()
    const refused = await login('owner@bellacucina.com', 'Not_her_password1')
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('INVALID_CREDENTIALS')
    await login('owner@bellacucina.com').expect(200)
    expect(connections).toBe(1)
  })

  test('an expired, malformed or empty access cookie on that connection is refused as before', async () => {
    const secret = app
      .get<AppConfig>(ConfigService)
      .getOrThrow('JWT_ACCESS_SECRET', { infer: true })
    const expired = new JwtService().sign(
      { sub: 'expired', org: golden, role: 'owner', exp: Math.floor(Date.now() / 1000) - 60 },
      { secret },
    )
    const answers: [number, string][] = []
    for (const cookie of [expired, 'not-a-token', '']) {
      await visitGoldenFork()
      const res = await request(base)
        .get('/api/organizations/current')
        .agent(agent)
        .set('Cookie', `access_token=${cookie}`)
      answers.push([res.status, res.body.error?.code])
    }
    expect(answers).toEqual(Array.from({ length: 3 }, () => [401, 'NOT_AUTHENTICATED']))
    expect(connections).toBe(1)
  })

  test('a sign-up right after a Golden Fork request opens its own organization and leaves Golden Fork as it was', async () => {
    const counts = () =>
      Promise.all([
        prisma.system.user.count({ where: { organizationId: golden } }),
        prisma.system.location.count({ where: { organizationId: golden } }),
      ])
    const before = await counts()

    await visitGoldenFork()
    const res = await request(base)
      .post('/api/auth/register')
      .agent(agent)
      .send({ organizationName: ORG, fullName: 'E2E Keep-alive', email: EMAIL, password: PASSWORD })

    expect(res.status).toBe(201)
    expect(res.body.organizationName).toBe(ORG)
    const user = await prisma.system.user.findUniqueOrThrow({
      where: { email: EMAIL },
      select: { organization: { select: { name: true } } },
    })
    expect(user.organization.name).toBe(ORG)
    expect(await counts()).toEqual(before)
    expect(connections).toBe(1)
  })
})
