import type { IncomingMessage } from 'node:http'
import type { TenantContext } from '../tenancy/tenant-context'
import { appEnv, setting, type Source } from '../config/integrations'

export const LOG_REDACT = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["stripe-signature"]',
  'res.headers["set-cookie"]',
]

/**
 * A request path with the invitation token hidden. The token in /api/invitations/<token> lets whoever holds it
 * join the organization, so it never reaches the logs or the error reports.
 */
export function maskedPath(url: string | undefined): string | undefined {
  return url?.replace(/(\/invitations\/)[^/?#]+/g, '$1***')
}

/**
 * pino-http's request serializer with the path masked. `params` is left out: pino-http runs as middleware
 * mounted on every path, where Express 5 hands it the whole path split into `params.path` — the token
 * included. The masked `url` already says everything `params` would.
 */
export function maskedRequest(req: { url?: string } & Record<string, unknown>) {
  const rest: Record<string, unknown> = { ...req }
  delete rest.params
  return { ...rest, url: maskedPath(req.url) }
}

const REQUEST_ID = /^[\w.:-]{1,128}$/

/**
 * The id a request is logged under: the caller's X-Request-Id when it looks like an id, a fresh one otherwise,
 * so a client cannot write arbitrary text into the log line.
 */
export function requestId(header: string | string[] | undefined): string {
  return typeof header === 'string' && REQUEST_ID.test(header) ? header : crypto.randomUUID()
}

export function logBase(env: Source) {
  const version = setting(env, 'APP_VERSION') || undefined
  return { service: 'nexus-api', environment: appEnv(env), ...(version ? { version } : {}) }
}

export function logProps(req: IncomingMessage) {
  const tenant = (req as IncomingMessage & { tenant?: TenantContext }).tenant
  if (!tenant) return {}
  return {
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    ...(tenant.locationId ? { locationId: tenant.locationId } : {}),
  }
}
