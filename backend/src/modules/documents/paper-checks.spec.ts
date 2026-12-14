import { paperChecks } from './documents.service'

describe('lines the reading asks a person to check', () => {
  it('shows each marked line of a recipe, its components and an invoice amber, with the reason, without blocking', () => {
    const issues = paperChecks({
      kind: 'recipe',
      name: 'Tart',
      items: [
        { rawName: 'flour', quantity: 2, unit: 'cup' },
        {
          rawName: 'vanilla',
          quantity: 2,
          unit: 'drop',
          check: 'the printed line offers a choice',
        },
      ],
      subRecipes: [
        {
          name: 'Dough',
          items: [{ rawName: 'butter', quantity: 0, unit: '', check: 'read from a photo' }],
        },
      ],
    })
    expect(issues).toEqual([
      {
        severity: 'warning',
        code: 'LINE_TO_CHECK',
        field: 'rawName',
        message: 'Check this line against the paper: the printed line offers a choice',
        line: 1,
        part: null,
      },
      {
        severity: 'warning',
        code: 'LINE_TO_CHECK',
        field: 'rawName',
        message: 'Check this line against the paper: read from a photo',
        line: 0,
        part: 0,
      },
    ])
    expect(
      paperChecks({
        kind: 'invoice',
        items: [{ rawName: 'Ice', quantity: 1, unit: '', check: 'sums differ' }],
      }),
    ).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'LINE_TO_CHECK', line: 0 }) as unknown,
    ])
    expect(paperChecks({ kind: 'menu', name: 'M', items: [] })).toEqual([])
  })
})
