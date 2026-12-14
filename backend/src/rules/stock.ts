import { BadRequestException } from '@nestjs/common'
import type { TenantScopedClient } from '../prisma/prisma.service'
import { num } from '../common/utils/decimal'

export type StockWriter = Pick<TenantScopedClient, 'ingredient' | 'ingredientLocationStock'>

export interface StockDraw {
  organizationId: string
  ingredientId: string
  locationId: string
  quantity: number
  name: string
  unit: string
}

export async function takeFromStock(tx: StockWriter, draw: StockDraw): Promise<void> {
  const taken = Math.abs(draw.quantity)
  const { count } = await tx.ingredientLocationStock.updateMany({
    where: {
      ingredientId: draw.ingredientId,
      locationId: draw.locationId,
      onHand: { gte: taken },
      ingredient: { organizationId: draw.organizationId },
    },
    data: { onHand: { decrement: taken } },
  })
  if (count === 0) {
    const held = await tx.ingredientLocationStock.findUnique({
      where: {
        ingredientId_locationId: { ingredientId: draw.ingredientId, locationId: draw.locationId },
      },
      select: { onHand: true },
    })
    throw new BadRequestException({
      code: 'STOCK_TOO_LOW',
      message: `Only ${num(held?.onHand ?? 0)} ${draw.unit} of ${draw.name} is in stock at this location`,
    })
  }
  await tx.ingredient.update({
    where: { id: draw.ingredientId },
    data: { onHand: { decrement: taken } },
  })
}

export function quantityTooFine(quantity: number): boolean {
  const kept = Math.round(quantity * 1000) / 1000
  return quantity !== 0 && Math.abs(kept - quantity) / Math.abs(quantity) > 0.005
}

export function assertQuantityKept(
  quantity: number,
  stated: { quantity: number; unit: string },
  ingredient: { name: string; unit: string },
) {
  if (quantityTooFine(quantity)) {
    throw new BadRequestException({
      code: 'QUANTITY_TOO_FINE',
      message: `${stated.quantity} ${stated.unit} of ${ingredient.name} is ${quantity} ${ingredient.unit}, finer than the thousandth of a ${ingredient.unit} stock is kept to; count ${ingredient.name} in a smaller unit`,
    })
  }
}
