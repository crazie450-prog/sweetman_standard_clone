import {
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common'
import { ErrorReporterService } from '../../observability/error-reporter.service'
import { PrismaService } from '../../prisma/prisma.service'
import {
  dateOfDay,
  dayKey,
  dayOfDate,
  endOfDay,
  hourOf,
  isZone,
  UTC,
} from '../../common/utils/calendar'
import { lockKey, serialized } from '../../common/utils/serialize'
import { num } from '../../common/utils/decimal'
import { conversionRules } from '../../costing/costing.service'
import { demandOf, type Demand } from '../../costing/consumption'
import { zoneHere } from '../../tenancy/organization-zone'
import {
  asSystem,
  atLocationOf,
  requireLocation,
  requireTenant,
} from '../../tenancy/tenant-context'

/** Four weeks of history, whole, so every weekday weighs the same. */
export const DAYS_DEFAULT = 28

/** The local hour the daily calculation waits for, after the evening's sales are in. */
const CALCULATE_FROM_HOUR = 4
const CHECK_EVERY_MS = 15 * 60 * 1000

export interface Forecast {
  demand: Demand[]
  days: number
  calculatedAt: Date
}

@Injectable()
export class ForecastService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Forecast')
  private timer?: NodeJS.Timeout
  private running = false

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly reporter?: ErrorReporterService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.calculateDue().catch((error: Error) => {
        this.log.error(`the daily forecast did not run: ${error.message}`)
        this.reporter?.notify(error, { path: 'forecast:daily' })
      })
    }, CHECK_EVERY_MS)
    this.timer.unref()
  }

  onModuleDestroy() {
    clearInterval(this.timer)
  }

  /** Consumption at the active location over the last days, read from the records as they are. */
  async demand(days: number): Promise<Demand[]> {
    requireLocation()
    const now = new Date()
    const zone = await zoneHere(this.prisma)
    // A day a person states is kept at its midday, so what was sold and thrown out this morning lies
    // ahead of the clock until then.
    const to = endOfDay(dayKey(now, zone), zone)
    const from = new Date(now.getTime() - days * 86400000)
    const [recipes, menuItems, sales, movements, ingredients, conversions] = await Promise.all([
      this.prisma.client.recipe.findMany({
        select: {
          id: true,
          portions: true,
          yieldAmount: true,
          yieldUnit: true,
          ingredients: { select: { ingredientId: true, quantity: true, unit: true } },
          components: { select: { componentId: true, quantity: true, unit: true } },
        },
      }),
      this.prisma.client.menuItem.findMany({
        select: { id: true, name: true, recipes: { select: { recipeId: true, portions: true } } },
      }),
      this.prisma.client.sale.findMany({
        where: { date: { gte: from, lte: to } },
        select: { items: { select: { menuItemId: true, quantity: true } } },
      }),
      this.prisma.client.inventoryTransaction.findMany({
        where: { type: { in: ['USE', 'WASTE', 'RECEIVE'] }, createdAt: { gte: from, lte: to } },
        select: { ingredientId: true, quantity: true, unit: true, type: true },
      }),
      this.prisma.client.ingredient.findMany({
        where: { isActive: true },
        select: { id: true, unit: true },
      }),
      conversionRules(this.prisma.client),
    ])

    return demandOf({
      days,
      recipes: recipes.map((r) => ({
        id: r.id,
        portions: r.portions,
        yieldAmount: r.yieldAmount === null ? null : num(r.yieldAmount),
        yieldUnit: r.yieldUnit,
        ingredients: r.ingredients.map((i) => ({
          ingredientId: i.ingredientId,
          quantity: num(i.quantity),
          unit: i.unit,
        })),
        components: r.components.map((c) => ({
          componentId: c.componentId,
          quantity: num(c.quantity),
          unit: c.unit,
        })),
      })),
      menuItems: menuItems.map((m) => ({
        id: m.id,
        name: m.name,
        recipes: m.recipes.map((mr) => ({ recipeId: mr.recipeId, portions: num(mr.portions) })),
      })),
      sales: sales.flatMap((s) =>
        s.items.map((i) => ({ menuItemId: i.menuItemId, quantity: i.quantity })),
      ),
      movements: movements.map((t) => ({
        ingredientId: t.ingredientId,
        quantity: num(t.quantity),
        unit: t.unit,
        waste: t.type === 'WASTE',
        receipt: t.type === 'RECEIVE',
      })),
      ingredients,
      conversions,
    })
  }

  /** Calculates the forecast of the active location and keeps it as today's. */
  async recalculate(): Promise<Forecast> {
    const { organizationId } = requireTenant()
    const locationId = requireLocation()
    const zone = await zoneHere(this.prisma)
    const demand = await this.demand(DAYS_DEFAULT)
    const calculatedAt = new Date()
    const data = {
      day: dateOfDay(dayKey(calculatedAt, zone)),
      days: DAYS_DEFAULT,
      rows: demand as unknown as object,
      calculatedAt,
    }
    await serialized(this.prisma.client, lockKey('forecast', locationId), (tx) =>
      tx.demandForecast.upsert({
        where: { locationId },
        create: { organizationId, locationId, ...data },
        update: data,
      }),
    )
    return { demand, days: DAYS_DEFAULT, calculatedAt }
  }

  /**
   * Today's forecast of the active location. It is calculated here when the daily run has not
   * reached it yet, or when an ingredient has since been moved to another unit.
   */
  async current(ingredients: { id: string; unit: string }[]): Promise<Forecast> {
    const locationId = requireLocation()
    const zone = await zoneHere(this.prisma)
    const stored = await this.prisma.client.demandForecast.findFirst({ where: { locationId } })
    if (stored && dayOfDate(stored.day) === dayKey(new Date(), zone)) {
      const demand = stored.rows as unknown as Demand[]
      const unitOf = new Map(ingredients.map((i) => [i.id, i.unit]))
      const moved = demand.some((d) => (unitOf.get(d.ingredientId) ?? d.unit) !== d.unit)
      if (!moved) return { demand, days: stored.days, calculatedAt: stored.calculatedAt }
    }
    return this.recalculate()
  }

  /** Every open location whose own day has started and has no forecast of its own yet. */
  async calculateDue(now = new Date()): Promise<number> {
    if (this.running) return 0
    this.running = true
    try {
      const organizations = await asSystem(() =>
        this.prisma.client.organization.findMany({
          where: { isActive: true },
          select: {
            id: true,
            timezone: true,
            locations: {
              where: { isActive: true },
              select: { id: true, forecast: { select: { day: true, calculatedAt: true } } },
            },
          },
        }),
      )
      let calculated = 0
      for (const { id, timezone, locations } of organizations) {
        const zone = isZone(timezone) ? timezone : UTC
        if (hourOf(now, zone) < CALCULATE_FROM_HOUR) continue
        const today = dayKey(now, zone)
        for (const location of locations) {
          // A forecast someone opened before the day's hour is redone: the evening's sales were not in yet.
          const done =
            location.forecast &&
            dayOfDate(location.forecast.day) >= today &&
            !(
              dayKey(location.forecast.calculatedAt, zone) === today &&
              hourOf(location.forecast.calculatedAt, zone) < CALCULATE_FROM_HOUR
            )
          if (done) continue
          try {
            await atLocationOf(id, location.id, () => this.recalculate())
            calculated += 1
          } catch (error) {
            this.log.error(
              `the forecast of location ${location.id} was not calculated: ${(error as Error).message}`,
            )
            this.reporter?.notify(error, { path: 'forecast:daily', organizationId: id })
          }
        }
      }
      if (calculated > 0) this.log.log(`forecast calculated for ${calculated} location(s)`)
      return calculated
    } finally {
      this.running = false
    }
  }
}
