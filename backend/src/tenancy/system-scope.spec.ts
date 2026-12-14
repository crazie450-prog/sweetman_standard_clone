import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(__dirname, '..')

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sources(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : []
  })
}

describe('System scope', () => {
  test('only these files bypass row-level security, so a new bypass is a decision made in review', () => {
    const callers = sources(SRC)
      .filter((file) => /\basSystem\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file).split('\\').join('/'))
      .sort()
    expect(callers).toEqual([
      'auth/auth.service.ts',
      'billing/billing.service.ts',
      'invitations/invitations.service.ts',
      'modules/documents/documents.queue.ts',
      'modules/purchasing/forecast.service.ts',
      'tenancy/tenant.middleware.ts',
    ])
  })
})
