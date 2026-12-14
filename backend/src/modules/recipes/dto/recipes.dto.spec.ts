import { plainToInstance } from 'class-transformer'
import { ingredientLineCost } from '../../../costing/costing.core'
import {
  AddComponentDto,
  CreateRecipeDto,
  RecipeIngredientInput,
  UpdateRecipeDto,
} from './recipes.dto'

describe('a recipe line written in the shorthand c', () => {
  it('is kept as a cup, so 1 c of flour costs as one cup', () => {
    const line = plainToInstance(RecipeIngredientInput, {
      ingredientId: 'flour',
      quantity: 1,
      unit: 'c',
    })
    expect(line.unit).toBe('cup')
    expect(
      ingredientLineCost({
        quantity: line.quantity,
        unit: line.unit,
        pricedIn: 'l',
        costPerUnit: 10,
      }),
    ).toBeCloseTo(2.365882365, 9)
  })

  it('reads the same in a new recipe, an edited one, a component and a yield', () => {
    const made = plainToInstance(CreateRecipeDto, {
      name: 'Pancakes',
      yieldUnit: 'C',
      ingredients: [{ ingredientId: 'flour', quantity: 2, unit: 'C' }],
    })
    expect(made.yieldUnit).toBe('cup')
    expect(made.ingredients?.[0].unit).toBe('cup')
    const edited = plainToInstance(UpdateRecipeDto, {
      ingredients: [{ ingredientId: 'flour', quantity: 1, unit: 'c' }],
    })
    expect(edited.ingredients?.[0].unit).toBe('cup')
    expect(
      plainToInstance(AddComponentDto, { componentId: 'batter', quantity: 1, unit: 'c' }).unit,
    ).toBe('cup')
  })

  it('leaves every other unit as written', () => {
    for (const unit of ['tbsp', 'cups', 'kg', 'portion']) {
      expect(
        plainToInstance(RecipeIngredientInput, { ingredientId: 'flour', quantity: 1, unit }).unit,
      ).toBe(unit)
    }
  })
})
