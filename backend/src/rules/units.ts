import { BadRequestException } from '@nestjs/common'
import { lockKey, type Serial } from '../common/utils/serialize'
import { dimensionOf, isBuiltInUnit, normalizeUnit } from '../costing/units'

export const ownUnitLabel = (name: string) => name.trim().replace(/\s+/g, ' ')

export const nameableUnit = (phrase: string) => phrase.length <= 16 && /\p{L}/u.test(phrase)

export function assertCatalogued(unit: string) {
  if (dimensionOf(unit) === null) {
    throw new BadRequestException({
      code: 'UNIT_NOT_IN_CATALOGUE',
      message: `${unit} is not a unit the catalogue offers; choose a unit from the list`,
    })
  }
}

export function ownUnitCode(label: string): string {
  const code = normalizeUnit(ownUnitLabel(label))
  if (!/\p{L}/u.test(code)) {
    throw new BadRequestException({
      code: 'UNIT_NAME_INVALID',
      message: 'A unit is named in words, such as to taste or handful',
    })
  }
  return code
}

export const ownUnitLock = (organizationId: string, code: string) =>
  lockKey('measurement-unit', organizationId, code)

export async function ownUnits(
  db: Pick<Serial, 'measurementUnit'>,
  organizationId: string,
): Promise<Set<string>> {
  const rows = await db.measurementUnit.findMany({
    where: { organizationId },
    select: { code: true },
  })
  return new Set(rows.map((row) => row.code))
}

export async function holdOwnUnits(
  tx: Serial,
  organizationId: string,
  units: string[],
): Promise<Set<string>> {
  const codes = [...new Set(units.map(normalizeUnit))].filter((unit) => !isBuiltInUnit(unit))
  if (codes.length === 0) return new Set()
  const held = await tx.$queryRaw<{ code: string }[]>`
    SELECT "code" FROM "MeasurementUnit"
    WHERE "organizationId" = ${organizationId} AND "code" = ANY(${codes})
    FOR SHARE`
  return new Set(held.map((row) => row.code))
}
