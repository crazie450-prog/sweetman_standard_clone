import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../src/generated/prisma/client'
import { PrismaService } from '../src/prisma/prisma.service'
import { tenantStorage } from '../src/tenancy/tenant-context'
import { configWith } from './config'

const ROUNDS = 200

async function timed(label: string, run: () => Promise<unknown>) {
  await run()
  const started = process.hrtime.bigint()
  for (let i = 0; i < ROUNDS; i++) await run()
  const ms = Number(process.hrtime.bigint() - started) / 1e6 / ROUNDS
  console.log(`${label.padEnd(58)} ${ms.toFixed(2)} ms per operation`)
}

async function main() {
  const config = configWith()
  const prisma = new PrismaService(config)
  await prisma.onModuleInit()
  const app = new PrismaClient({
    adapter: new PrismaPg({ connectionString: config.getOrThrow('DATABASE_URL', { infer: true }) }),
  })
  const organization = await prisma.system.organization.findFirstOrThrow({
    where: { slug: 'golden-fork' },
  })
  const organizationId = organization.id
  const read = { where: { organizationId }, select: { id: true } }

  await timed('owner connection, no organization set', () => prisma.system.recipe.findFirst(read))
  await timed('A through the application client and both extensions', () =>
    tenantStorage.run(
      { organizationId, locationId: null, userId: 'probe', role: 'owner', isPlatformAdmin: false },
      async () => await prisma.client.recipe.findFirst(read),
    ),
  )
  await timed('A on the bare client: batch [set_config, query]', () =>
    app.$transaction([
      app.$executeRaw`SELECT set_config('app.current_org', ${organizationId}, true)`,
      app.recipe.findFirst(read),
    ]),
  )
  await timed('B on the bare client: interactive transaction per operation', () =>
    app.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_org', ${organizationId}, true)`
      return tx.recipe.findFirst(read)
    }),
  )

  await app.$disconnect()
  await prisma.onModuleDestroy()
}

void main()
