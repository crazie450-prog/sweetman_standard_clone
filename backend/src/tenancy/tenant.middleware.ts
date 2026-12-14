import { Inject, Injectable, NestMiddleware } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { JwtService } from '@nestjs/jwt'
import type { NextFunction, Request, Response } from 'express'
import { asSystem, outsideTenant, tenantStorage, TenantContext } from './tenant-context'
import { PrismaService } from '../prisma/prisma.service'
import type { Role } from '../generated/prisma/client'
import type { AppConfig } from '../config/env.validation'

export interface AccessTokenPayload {
  sub: string // userId
  org: string // organizationId
  role: Role
  pa?: boolean // isPlatformAdmin
}

@Injectable()
export class TenantMiddleware implements NestMiddleware {
  constructor(
    private readonly jwt: JwtService,
    @Inject(ConfigService) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  async use(req: Request, _res: Response, next: NextFunction) {
    const ctx = await this.contextOf(req)
    if (ctx) {
      ;(req as Request & { tenant?: TenantContext }).tenant = ctx
      return tenantStorage.run(ctx, () => next())
    }
    return tenantStorage.exit(() => next())
  }

  private async contextOf(req: Request): Promise<TenantContext | null> {
    const payload = this.verified(req)
    if (!payload) return null
    const user = await asSystem(() =>
      outsideTenant(() =>
        this.prisma.client.user.findUnique({
          where: { id: payload.sub },
          select: {
            organizationId: true,
            isActive: true,
            role: true,
            isPlatformAdmin: true,
            organization: { select: { isActive: true } },
          },
        }),
      ),
    )
    if (!user?.isActive || !user.organization.isActive) return null
    const locationHeader = req.headers['x-location-id']
    return {
      organizationId: user.organizationId,
      locationId: typeof locationHeader === 'string' && locationHeader ? locationHeader : null,
      userId: payload.sub,
      role: user.role,
      isPlatformAdmin: user.isPlatformAdmin,
    }
  }

  private verified(req: Request): AccessTokenPayload | null {
    const token = (req.cookies as Record<string, string> | undefined)?.access_token
    if (!token) return null
    try {
      return this.jwt.verify<AccessTokenPayload>(token, {
        secret: this.config.getOrThrow('JWT_ACCESS_SECRET', { infer: true }),
      })
    } catch {
      return null
    }
  }
}
