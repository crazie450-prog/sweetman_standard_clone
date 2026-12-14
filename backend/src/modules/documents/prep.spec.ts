import { splitPrep } from './prep'

describe('a recipe line names the product apart from how it is prepared', () => {
  it.each([
    ['minced Lemongrass', 'Lemongrass', 'minced'],
    ['brunoise Shallots', 'Shallots', 'brunoise'],
    ['Finely Chopped Parsley', 'Parsley', 'finely chopped'],
    ['Shallots, thinly sliced', 'Shallots', 'thinly sliced'],
    ['Fresh Ginger minced', 'Fresh Ginger', 'minced'],
    ['Parsley finely chopped', 'Parsley', 'finely chopped'],
    ['medium diced Red Peppers', 'Red Peppers', 'medium diced'],
    ['small diced Fennel', 'Fennel', 'small diced'],
    ['Eggs, whole', 'Eggs', 'whole'],
    ['Garlic, cloves/fresh', 'Garlic', 'cloves fresh'],
    ['Italian Parsley, Chiffonade', 'Italian Parsley', 'chiffonade'],
    ['Garlic, cloves, minced', 'Garlic', 'cloves minced'],
    ['Vanilla Beans, split', 'Vanilla Beans', 'split'],
    ['Carrots, julienned', 'Carrots', 'julienned'],
    ['grated Parmesan', 'Parmesan', 'grated'],
    ['Lemons, zested', 'Lemons', 'zested'],
    ['Leeks, trimmed', 'Leeks', 'trimmed'],
    ['Shallots, peeled, sliced', 'Shallots, peeled', 'sliced'],
    ['freshly ground pepper', 'pepper', 'freshly ground'],
  ])('%s reads as %s, %s', (raw, name, prep) => {
    expect(splitPrep(raw)).toEqual({ name, prep })
  })

  it.each([
    'Ground Black Pepper',
    'Roasted Red Peppers',
    'Lemongrass',
    'Chopped',
    'Smoked Paprika',
    'Whole Milk',
    'Fresh Mozzarella',
    'Olive Oil, Extra Virgin',
    'Cumin, Ground',
    'Large Eggs',
  ])('%s is a product name and stays whole', (raw) => {
    expect(splitPrep(raw)).toEqual({ name: raw, prep: null })
  })

  it.each([
    'crushed tomatoes',
    'crushed red pepper',
    'Garlic (crushed)',
    'peeled tomatoes',
    'peeled and diced Carrots',
    'shredded Mozzarella',
    'rice, cooked',
    'chicken, roasted',
    'Pignoli Nuts, toasted',
    'Almonds, blanched',
    'Lemons, juiced',
    'Limes, halved/juiced',
    'Duck Legs, confit',
    'Cream, chilled',
  ])('%s keeps the word that changes the product in its name', (raw) => {
    expect(splitPrep(raw)).toEqual({ name: raw, prep: null })
  })
})
