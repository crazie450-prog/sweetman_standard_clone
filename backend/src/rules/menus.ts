import { BadRequestException, ConflictException } from '@nestjs/common'
import type { Serial } from '../common/utils/serialize'

export async function salesNamesBound(
  db: Pick<Serial, 'menuItemAlias'>,
  organizationId: string,
  names: string[],
  locationId: string | null,
  self?: string,
) {
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))]
  if (wanted.length === 0) return new Map<string, { rawName: string; dish: string }>()
  const bound = await db.menuItemAlias.findMany({
    where: {
      organizationId,
      rawName: { in: wanted, mode: 'insensitive' },
      locationId,
      menuItemId: self === undefined ? { not: null } : { notIn: [self] },
    },
    orderBy: { rawName: 'asc' },
    select: { rawName: true, menuItem: { select: { name: true } } },
  })
  return new Map(
    bound.flatMap((a) =>
      a.menuItem
        ? [[a.rawName.trim().toLowerCase(), { rawName: a.rawName, dish: a.menuItem.name }] as const]
        : [],
    ),
  )
}

export function salesNameTaken(bound: { rawName: string; dish: string }) {
  return `${bound.rawName} is recorded in Sales Mapping as ${bound.dish}, and a sales file naming it would read as this dish instead; remove it there first, or choose another name`
}

export function refuseSalesNameTaken(bound: { rawName: string; dish: string }): never {
  throw new ConflictException({ code: 'NAME_IS_SALES_NAME', message: salesNameTaken(bound) })
}

export interface ServedDish {
  name: string
  locationId: string | null
}

export interface ServingMenu {
  name: string
  locationIds: string[]
}

export function servedBy(dish: ServedDish, menu: ServingMenu): boolean {
  return (
    dish.locationId === null ||
    menu.locationIds.length === 0 ||
    menu.locationIds.includes(dish.locationId)
  )
}

export function assertServedBy(dish: ServedDish, menu: ServingMenu): void {
  if (servedBy(dish, menu)) return
  throw new BadRequestException({
    code: 'DISH_NOT_ON_MENU_THERE',
    message: `${dish.name} is sold at a location that does not serve ${menu.name}; add it to a menu of its own location, or make the dish available at every location`,
  })
}
