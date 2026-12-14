import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { PrismaService } from '../../prisma/prisma.service'
import { notFoundOr } from '../../common/utils/missing'
import { lockKey, serialized, type Serial } from '../../common/utils/serialize'
import { acrossLocations, requireTenant } from '../../tenancy/tenant-context'
import { assertReferencesOwned } from '../../tenancy/references'
import { num, type Numeric } from '../../common/utils/decimal'
import { CostingService } from '../../costing/costing.service'
import {
  bridgedConversion,
  dimensionOf,
  isBuiltInUnit,
  normalizeUnit,
  unitCatalogue,
  type IngredientConversion,
} from '../../costing/units'
import { isPortionUnit } from '../../rules/recipes'
import { unitRulesLock } from '../../rules/names'
import { holdOwnUnits, ownUnitCode, ownUnitLabel, ownUnitLock, ownUnits } from '../../rules/units'
import {
  CreateMeasurementUnitDto,
  CreateUnitConversionDto,
  UpdateUnitConversionDto,
} from './dto/units.dto'

/* ===== Service ===== */

const RULE_INCLUDE = {
  ingredient: { select: { name: true } },
  recipe: { select: { name: true } },
} as const

function ruleContract(r: {
  id: string
  ingredientId: string | null
  ingredient: { name: string } | null
  recipeId: string | null
  recipe: { name: string } | null
  fromUnit: string
  toUnit: string
  factor: Numeric
}) {
  return {
    id: r.id,
    ingredientId: r.ingredientId,
    ingredient: r.ingredient?.name ?? '',
    recipeId: r.recipeId,
    recipe: r.recipe?.name ?? '',
    fromUnit: r.fromUnit,
    toUnit: r.toUnit,
    factor: num(r.factor),
  }
}

type Scope = { ingredientId: string | null; recipeId: string | null }

@Injectable()
export class UnitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly costing: CostingService,
  ) {}

  async list() {
    const rows = await this.prisma.client.unitConversion.findMany({
      orderBy: [{ recipeId: 'asc' }, { ingredientId: 'asc' }, { fromUnit: 'asc' }],
      include: RULE_INCLUDE,
    })
    return rows.map(ruleContract)
  }

  private async readOne(id: string) {
    const row = await this.prisma.client.unitConversion.findUniqueOrThrow({
      where: { id },
      include: RULE_INCLUDE,
    })
    return ruleContract(row)
  }

  async catalogue() {
    const own = await this.prisma.client.measurementUnit.findMany({
      orderBy: { label: 'asc' },
      select: { id: true, code: true, label: true },
    })
    return unitCatalogue(own)
  }

  async createUnit(dto: CreateMeasurementUnitDto) {
    const ctx = requireTenant()
    const label = ownUnitLabel(dto.name)
    const code = ownUnitCode(label)
    if (isBuiltInUnit(code)) {
      throw new ConflictException({
        code: 'UNIT_ALREADY_KNOWN',
        message:
          dimensionOf(code) === null
            ? `${label} names a kind of measure; choose another name for the unit`
            : `${label} is already in the catalogue as ${normalizeUnit(code)}`,
      })
    }
    const created = await serialized(
      this.prisma.client,
      ownUnitLock(ctx.organizationId, code),
      async (tx) => {
        const taken = await tx.measurementUnit.findFirst({ where: { code }, select: { id: true } })
        if (taken) {
          throw new ConflictException({
            code: 'UNIT_ALREADY_RECORDED',
            message: `${label} is already one of this organization's units`,
          })
        }
        return tx.measurementUnit.create({
          data: { organizationId: ctx.organizationId, code, label },
          select: { id: true, code: true, label: true },
        })
      },
    )
    return unitCatalogue([created]).at(-1)
  }

  async removeUnit(id: string) {
    const ctx = requireTenant()
    await serialized(this.prisma.client, unitRulesLock(ctx.organizationId), async (tx) => {
      const [row] = await tx.$queryRaw<{ code: string; label: string }[]>`
        SELECT "code", "label" FROM "MeasurementUnit"
        WHERE "id" = ${id} AND "organizationId" = ${ctx.organizationId}
        FOR UPDATE`
      if (!row) throw new NotFoundException({ code: 'UNIT_NOT_FOUND', message: 'Unit not found' })
      const spelled = await acrossLocations(() =>
        Promise.all([
          tx.recipeIngredient.findMany({
            where: { recipe: { organizationId: ctx.organizationId } },
            select: { unit: true },
            distinct: ['unit'],
          }),
          tx.recipeComponent.findMany({
            where: { parent: { organizationId: ctx.organizationId } },
            select: { unit: true },
            distinct: ['unit'],
          }),
          tx.recipe.findMany({
            where: { yieldUnit: { not: null } },
            select: { yieldUnit: true },
            distinct: ['yieldUnit'],
          }),
        ]),
      )
      const written = {
        in: [
          ...new Set(
            spelled
              .flat()
              .map((r) => ('unit' in r ? r.unit : (r.yieldUnit ?? '')))
              .filter((unit) => normalizeUnit(ownUnitLabel(unit)) === row.code),
          ),
        ],
      }
      const [rules, lines, shares, yields] = await Promise.all([
        tx.unitConversion.findMany({
          where: { OR: [{ fromUnit: row.code }, { toUnit: row.code }] },
          select: { ingredient: { select: { name: true } }, recipe: { select: { name: true } } },
        }),
        acrossLocations(() =>
          tx.recipeIngredient.findMany({
            where: { unit: written, recipe: { organizationId: ctx.organizationId } },
            select: { recipe: { select: { name: true } } },
          }),
        ),
        acrossLocations(() =>
          tx.recipeComponent.findMany({
            where: { unit: written, parent: { organizationId: ctx.organizationId } },
            select: { parent: { select: { name: true } } },
          }),
        ),
        acrossLocations(() =>
          tx.recipe.findMany({ where: { yieldUnit: written }, select: { name: true } }),
        ),
      ])
      const users = [
        ...new Set([
          ...rules.map((r) => r.ingredient?.name ?? r.recipe?.name ?? 'every ingredient'),
          ...lines.map((l) => l.recipe.name),
          ...shares.map((c) => c.parent.name),
          ...yields.map((r) => r.name),
        ]),
      ].sort()
      if (users.length) {
        throw new BadRequestException({
          code: 'UNIT_IN_USE',
          message: `${row.label} is used by ${users.join(', ')}; change or remove those conversions and lines first`,
        })
      }
      await tx.measurementUnit.delete({ where: { id } })
    })
    return { ok: true }
  }

  async create(dto: CreateUnitConversionDto) {
    const ctx = requireTenant()
    const own = await ownUnits(this.prisma.client, ctx.organizationId)
    const { fromUnit, toUnit } = this.assertUsable(dto.fromUnit, dto.toUnit, own)
    await assertReferencesOwned(this.prisma.client, {
      ingredientId: dto.ingredientId,
      recipeId: dto.recipeId,
    })
    const scope = { ingredientId: dto.ingredientId ?? null, recipeId: dto.recipeId ?? null }
    const created = await serialized(
      this.prisma.client,
      this.ruleLock(ctx.organizationId, scope, fromUnit, toUnit),
      (tx) => this.record(tx, ctx.organizationId, scope, fromUnit, toUnit, dto.factor),
    )

    await this.costing.recalcOrganization(ctx.organizationId)
    return this.readOne(created.id)
  }

  ruleLock(organizationId: string, scope: Scope, from: string, to: string) {
    const units = [normalizeUnit(from), normalizeUnit(to)].sort()
    return lockKey(
      'unit-conversion',
      organizationId,
      scope.recipeId ?? '',
      scope.ingredientId ?? '',
      ...(units.some((unit) => dimensionOf(unit) === null) ? ['own'] : units),
    )
  }

  async record(
    tx: Serial,
    organizationId: string,
    scope: Scope,
    from: string,
    to: string,
    factor: number,
  ) {
    const own = await holdOwnUnits(tx, organizationId, [from, to])
    const { fromUnit, toUnit } = this.assertUsable(from, to, own)
    this.assertNamesIngredient(scope, fromUnit, toUnit)
    await this.assertUnclaimed(scope, fromUnit, toUnit, undefined, tx)
    return tx.unitConversion
      .create({ data: { organizationId, ...scope, fromUnit, toUnit, factor } })
      .catch(() => {
        throw new BadRequestException({
          code: 'CONVERSION_ALREADY_RECORDED',
          message: 'That conversion is already recorded',
        })
      })
  }

  async update(id: string, dto: UpdateUnitConversionDto) {
    const ctx = requireTenant()
    const current = await this.prisma.client.unitConversion.findUnique({ where: { id } })
    if (!current)
      throw new NotFoundException({ code: 'CONVERSION_NOT_FOUND', message: 'Conversion not found' })
    const given = [dto.fromUnit, dto.toUnit].filter((unit): unit is string => unit !== undefined)
    this.assertUsable(
      dto.fromUnit ?? current.fromUnit,
      dto.toUnit ?? current.toUnit,
      await ownUnits(this.prisma.client, ctx.organizationId),
      given,
    )
    await assertReferencesOwned(this.prisma.client, {
      ingredientId: dto.ingredientId,
      recipeId: dto.recipeId,
    })
    const scopeOf = (row: Scope) => ({
      ingredientId: dto.ingredientId === undefined ? row.ingredientId : (dto.ingredientId ?? null),
      recipeId: dto.recipeId === undefined ? row.recipeId : (dto.recipeId ?? null),
    })

    const keys = [
      this.ruleLock(
        ctx.organizationId,
        scopeOf(current),
        dto.fromUnit ?? current.fromUnit,
        dto.toUnit ?? current.toUnit,
      ),
      unitRulesLock(ctx.organizationId),
    ]
    await serialized(this.prisma.client, keys, async (tx) => {
      const now = await tx.unitConversion.findUnique({ where: { id } })
      if (!now)
        throw new NotFoundException({
          code: 'CONVERSION_NOT_FOUND',
          message: 'Conversion not found',
        })
      const { fromUnit, toUnit } = this.assertUsable(
        dto.fromUnit ?? now.fromUnit,
        dto.toUnit ?? now.toUnit,
        await holdOwnUnits(tx, ctx.organizationId, given),
        given,
      )
      const scope = scopeOf(now)
      this.assertNamesIngredient(scope, fromUnit, toUnit)
      await this.assertLinesStillReached(
        id,
        { ...scope, fromUnit, toUnit, factor: dto.factor ?? num(now.factor) },
        tx,
      )
      await this.assertUnclaimed(scope, fromUnit, toUnit, id, tx)
      await tx.unitConversion.update({
        where: { id },
        data: {
          ...scope,
          fromUnit,
          toUnit,
          ...(dto.factor === undefined ? {} : { factor: dto.factor }),
        },
      })
    })
    await this.costing.recalcOrganization(ctx.organizationId)
    return this.readOne(id)
  }

  async remove(id: string) {
    const ctx = requireTenant()
    await serialized(this.prisma.client, unitRulesLock(ctx.organizationId), async (tx) => {
      await this.assertLinesStillReached(id, null, tx)
      try {
        await tx.unitConversion.delete({ where: { id } })
      } catch (e) {
        throw notFoundOr(e, 'Conversion not found')
      }
    })
    await this.costing.recalcOrganization(ctx.organizationId)
    return { ok: true }
  }

  private async assertLinesStillReached(
    id: string,
    replacement: (IngredientConversion & Scope) | null,
    db: Serial,
  ) {
    const [rules, lines, shares] = await Promise.all([
      db.unitConversion.findMany({
        select: {
          id: true,
          ingredientId: true,
          recipeId: true,
          fromUnit: true,
          toUnit: true,
          factor: true,
        },
      }),
      acrossLocations(() =>
        db.recipeIngredient.findMany({
          where: { recipe: { organizationId: requireTenant().organizationId } },
          select: {
            unit: true,
            ingredientId: true,
            recipeId: true,
            ingredient: { select: { unit: true } },
            recipe: { select: { name: true } },
          },
        }),
      ),
      acrossLocations(() =>
        db.recipeComponent.findMany({
          where: { parent: { organizationId: requireTenant().organizationId } },
          select: {
            unit: true,
            parentId: true,
            componentId: true,
            parent: { select: { name: true } },
            component: { select: { yieldAmount: true, yieldUnit: true } },
          },
        }),
      ),
    ])
    const plain = rules.map((r) => ({
      id: r.id,
      ingredientId: r.ingredientId,
      recipeId: r.recipeId,
      fromUnit: r.fromUnit,
      toUnit: r.toUnit,
      factor: num(r.factor),
    }))
    const next = [
      ...plain.filter((r) => r.id !== id),
      ...(replacement ? [{ ...replacement, id }] : []),
    ]
    const rulesFor = (set: typeof plain, ingredientId: string, recipeId: string) =>
      set.filter(
        (r) =>
          (r.recipeId === null || r.recipeId === recipeId) &&
          (r.ingredientId === null || r.ingredientId === ingredientId),
      )
    const stranded = lines.filter(
      (l) =>
        bridgedConversion(
          1,
          l.unit,
          l.ingredient.unit,
          rulesFor(plain, l.ingredientId, l.recipeId),
        ) !== null &&
        bridgedConversion(
          1,
          l.unit,
          l.ingredient.unit,
          rulesFor(next, l.ingredientId, l.recipeId),
        ) === null,
    )
    const measuring = (set: typeof plain, parentId: string, componentId: string) =>
      set.filter(
        (r) =>
          r.ingredientId === null &&
          (r.recipeId === null || r.recipeId === parentId || r.recipeId === componentId),
      )
    const measured = shares.filter(
      (c) =>
        !isPortionUnit(c.unit) &&
        c.component.yieldUnit !== null &&
        c.component.yieldAmount !== null &&
        bridgedConversion(
          1,
          c.unit,
          c.component.yieldUnit,
          measuring(plain, c.parentId, c.componentId),
        ) !== null &&
        bridgedConversion(
          1,
          c.unit,
          c.component.yieldUnit,
          measuring(next, c.parentId, c.componentId),
        ) === null,
    )
    const names = [
      ...new Set([...stranded.map((l) => l.recipe.name), ...measured.map((c) => c.parent.name)]),
    ]
    if (names.length) {
      throw new BadRequestException({
        code: 'CONVERSION_IN_USE',
        message: `${names.join(', ')} ${names.length === 1 ? 'states' : 'state'} an ingredient or a nested recipe in a unit only this rule converts; change those lines first`,
      })
    }
  }

  private async assertUnclaimed(
    scope: Scope,
    fromUnit: string,
    toUnit: string,
    exceptId: string | undefined,
    db: Pick<Serial, 'unitConversion'>,
  ) {
    const besidesThis = exceptId === undefined ? {} : { NOT: { id: exceptId } }
    const clash = await db.unitConversion.findFirst({
      where: {
        ...scope,
        OR: [
          { fromUnit, toUnit },
          { fromUnit: toUnit, toUnit: fromUnit },
        ],
        ...besidesThis,
      },
      select: { id: true },
    })
    const own = [fromUnit, toUnit].filter((unit) => dimensionOf(unit) === null)
    const valued =
      own.length > 0 &&
      (await db.unitConversion.findFirst({
        where: {
          ...scope,
          OR: [{ fromUnit: { in: own } }, { toUnit: { in: own } }],
          ...besidesThis,
        },
        select: { fromUnit: true, toUnit: true },
      }))
    if (clash) {
      throw new BadRequestException({
        code: 'CONVERSION_ALREADY_RECORDED',
        message: 'That conversion is already recorded',
      })
    }
    if (valued) {
      const unit = own.find((u) => u === valued.fromUnit || u === valued.toUnit) ?? own[0]
      throw new BadRequestException({
        code: 'CONVERSION_ALREADY_RECORDED',
        message: `One ${unit} already has a value here (${valued.fromUnit} to ${valued.toUnit}); change that conversion instead of adding another`,
      })
    }
  }

  private assertNamesIngredient(scope: Scope, fromUnit: string, toUnit: string) {
    const measures = new Set([dimensionOf(fromUnit), dimensionOf(toUnit)])
    if (
      scope.ingredientId === null &&
      scope.recipeId === null &&
      measures.has('mass') &&
      measures.has('volume')
    ) {
      throw new BadRequestException({
        code: 'CONVERSION_NEEDS_INGREDIENT',
        message: `A conversion between ${fromUnit} and ${toUnit} differs from one ingredient to the next; choose the ingredient it is for`,
      })
    }
  }

  private assertUsable(
    from: string,
    to: string,
    own: ReadonlySet<string>,
    chosen: string[] = [from, to],
  ) {
    const fromUnit = normalizeUnit(from)
    const toUnit = normalizeUnit(to)
    const unknown = chosen.map(normalizeUnit).filter((unit) => dimensionOf(unit, own) === null)
    if (unknown.length > 0) {
      throw new BadRequestException({
        code: 'UNIT_NOT_IN_CATALOGUE',
        message: `${unknown.join(' and ')} ${unknown.length === 1 ? 'is' : 'are'} not a unit the catalogue offers; choose units from the list`,
      })
    }
    if (fromUnit === toUnit) {
      throw new BadRequestException({
        code: 'CONVERSION_UNITS_SAME',
        message: 'A conversion needs two different units',
      })
    }
    if (
      dimensionOf(fromUnit, own) !== null &&
      dimensionOf(fromUnit, own) === dimensionOf(toUnit, own)
    ) {
      throw new BadRequestException({
        code: 'CONVERSION_NOT_NEEDED',
        message: `${fromUnit} and ${toUnit} already convert into one another without a rule`,
      })
    }
    return { fromUnit, toUnit }
  }
}
