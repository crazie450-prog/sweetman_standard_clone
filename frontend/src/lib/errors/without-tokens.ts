/**
 * The reset link (/reset-password?token=…) and the invitation link (/signup?invite=…) carry a secret
 * that signs whoever holds it in, or into the organization. An error report must never carry it: BugSnag
 * records the page address and every navigation and request as breadcrumbs.
 */
const SECRET_PARAMS = /([?&](?:token|invite)=)[^&#\s"']*/gi
const INVITATION_PATH = /(\/invitations\/)(?!\*\*\*)[^/?#\s"']+/g

export function withoutTokens(text: string): string {
  return text.replace(SECRET_PARAMS, '$1***').replace(INVITATION_PATH, '$1***')
}

function scrubbed(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return withoutTokens(value)
  if (depth > 3 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => scrubbed(item, depth + 1))
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, scrubbed(item, depth + 1)])
  )
}

interface ReportedEvent {
  context?: string
  request: { url?: string }
  breadcrumbs: { message: string; metadata: Record<string, unknown> }[]
}

/** BugSnag's onError: the same event with every secret link masked. */
export function scrubEvent(event: ReportedEvent): void {
  if (event.request.url) event.request.url = withoutTokens(event.request.url)
  if (event.context) event.context = withoutTokens(event.context)
  for (const crumb of event.breadcrumbs) {
    crumb.message = withoutTokens(crumb.message)
    crumb.metadata = scrubbed(crumb.metadata) as Record<string, unknown>
  }
}
