import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client'
import { tenantExtension } from '../tenancy/tenant.extension'
import { organizationPerTransaction } from '../tenancy/row-level'
import { inSystemScope } from '../tenancy/tenant-context'
import type { AppConfig } from '../config/env.validation'

// node-pg keeps 10 connections by default; one /purchasing page alone reads with about six at once.
const connect = (connectionString: string, max: number) =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString, max }) })

function systemClient(connectionString: string, max = 10) {
  return connect(connectionString, max).$extends(tenantExtension)
}

export type TenantScopedClient = ReturnType<typeof systemClient>

function applicationClient(connectionString: string, max: number): TenantScopedClient {
  return connect(connectionString, max)
    .$extends(tenantExtension)
    .$extends(organizationPerTransaction) as unknown as TenantScopedClient
}

function routed(application: TenantScopedClient, system: TenantScopedClient) {
  return new Proxy(application, {
    get(_target, property) {
      const client = inSystemScope() ? system : application
      const value = Reflect.get(client, property, client) as unknown
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(client)
        : value
    },
  })
}

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  readonly client: TenantScopedClient
  readonly system: TenantScopedClient
  private readonly application: TenantScopedClient

  constructor(@Inject(ConfigService) config: AppConfig) {
    this.application = applicationClient(
      config.getOrThrow('DATABASE_URL', { infer: true }),
      config.getOrThrow('DATABASE_POOL_MAX', { infer: true }),
    )
    this.system = systemClient(config.getOrThrow('DATABASE_SYSTEM_URL', { infer: true }))
    this.client = routed(this.application, this.system)
  }

  async onModuleInit() {
    await Promise.all([this.application.$connect(), this.system.$connect()])
  }

  async onModuleDestroy() {
    await Promise.all([this.application.$disconnect(), this.system.$disconnect()])
  }
}
