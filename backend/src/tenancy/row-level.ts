import { AsyncLocalStorage } from 'node:async_hooks'
import { Prisma } from '../generated/prisma/client'
import { rowOrganization } from './tenant-context'

const insideTransaction = new AsyncLocalStorage<true>()

type Batch = Prisma.PrismaPromise<unknown>[]
type Interactive = (tx: unknown) => Promise<unknown>

export const organizationPerTransaction = Prisma.defineExtension((client) => {
  const setOrganization = (organizationId: string) =>
    client.$executeRaw`SELECT set_config('app.current_org', ${organizationId}, true)`
  const transaction = client.$transaction.bind(client) as (
    arg: Batch | Interactive,
    options?: unknown,
  ) => Promise<unknown>

  return client.$extends({
    name: 'organization-per-transaction',
    query: {
      async $allOperations({ args, query }) {
        const organizationId = rowOrganization()
        if (!organizationId || insideTransaction.getStore()) return query(args)
        const [, result] = (await transaction([
          setOrganization(organizationId),
          query(args) as Prisma.PrismaPromise<unknown>,
        ])) as [unknown, unknown]
        return result
      },
    },
    client: {
      $transaction(arg: Batch | Interactive, options?: unknown) {
        const organizationId = rowOrganization()
        if (!organizationId) return transaction(arg, options)
        if (Array.isArray(arg)) {
          return insideTransaction.run(true, async () => {
            const results = (await transaction(
              [setOrganization(organizationId), ...arg],
              options,
            )) as unknown[]
            return results.slice(1)
          })
        }
        return transaction(async (tx) => {
          await (tx as typeof client)
            .$executeRaw`SELECT set_config('app.current_org', ${organizationId}, true)`
          return arg(tx)
        }, options)
      },
    },
  })
})
