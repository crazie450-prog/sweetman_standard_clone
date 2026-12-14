const TENANCY_COLUMNS = new Set(['organizationId', 'locationId', 'id'])

export type PrismaFailureMeta = {
  target?: unknown
  driverAdapterError?: {
    cause?: { code?: unknown; constraint?: { fields?: unknown; index?: unknown } }
  }
  modelName?: unknown
}

// Prisma 7.10 names the violated index (`Organization_slug_key`) instead of its
// columns. Prisma names a unique index `<Model>_<column>_<column>_key`, and the
// columns are camelCase, so the columns are the name's middle parts.
function columnsOfIndex(index: unknown, model: unknown): string[] | undefined {
  if (typeof index !== 'string') return undefined
  const parts = index.split('_')
  if (parts.length < 3 || parts[parts.length - 1] !== 'key') return undefined
  if (typeof model === 'string' && parts[0] !== model) return undefined
  return parts.slice(1, -1)
}

export function conflictingColumns(meta: PrismaFailureMeta | undefined): string[] {
  const fromQueryEngine = meta?.target
  const constraint = meta?.driverAdapterError?.cause?.constraint
  const fromDriverAdapter = constraint?.fields ?? columnsOfIndex(constraint?.index, meta?.modelName)
  const raw = fromQueryEngine ?? fromDriverAdapter
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  return list
    .filter((f): f is string => typeof f === 'string')
    .map((f) => f.replace(/"/g, ''))
    .filter((f) => !TENANCY_COLUMNS.has(f))
}

export function duplicateColumns(exception: unknown): string[] | null {
  const e = exception as { code?: string; meta?: PrismaFailureMeta }
  return e?.code === 'P2002' ? conflictingColumns(e.meta) : null
}
