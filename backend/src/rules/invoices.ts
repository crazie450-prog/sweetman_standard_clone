import { ConflictException } from '@nestjs/common'
import type { Serial } from '../common/utils/serialize'
import { lockKey } from '../common/utils/serialize'
import { sameName } from './names'

export interface Paper {
  number?: string | null
  vendorId: string | null
  vendorName: string | null
}

export const paperNumber = (stated: string) => stated.trim().replace(/^#\s*/, '')

export const invoiceNumberLock = (organizationId: string, number: string) =>
  lockKey('invoice-number', organizationId, paperNumber(number))

export async function assertPaperNew(
  db: Pick<Serial, 'invoice'>,
  organizationId: string,
  paper: Paper,
  exceptId?: string,
) {
  if (!paper.number) return
  const from = [
    ...(paper.vendorId ? [{ vendorId: paper.vendorId }] : []),
    ...(paper.vendorName ? [{ vendorName: sameName(paper.vendorName) }] : []),
  ]
  const unnamed = from.length === 0
  const bare = paperNumber(paper.number)
  const seen = await db.invoice.findFirst({
    where: {
      organizationId,
      number: { in: [bare, `#${bare}`, `# ${bare}`], mode: 'insensitive' },
      ...(unnamed
        ? { vendorId: null, OR: [{ vendorName: null }, { vendorName: '' }] }
        : { OR: from }),
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true },
  })
  if (seen) {
    throw new ConflictException({
      code: 'INVOICE_ALREADY_RECORDED',
      message: unnamed
        ? `Invoice ${paper.number} with no vendor is already recorded; if this is another vendor's paper, enter the vendor`
        : `Invoice ${paper.number} from ${paper.vendorName ?? 'this vendor'} is already recorded`,
    })
  }
}
