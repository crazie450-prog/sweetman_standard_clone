import { nextDelivery } from './deliveries'

const weekly = (weekdays: number[]) => ({ weekdays, everyWeeks: 1, weekOf: '2026-12-07' })

describe('nextDelivery', () => {
  // 2026-12-04 is a Friday
  it('is the first delivery day after today', () => {
    expect(nextDelivery(weekly([2, 5]), '2026-12-04')).toBe('2026-12-08')
    expect(nextDelivery(weekly([2, 5]), '2026-12-08')).toBe('2026-12-11')
    expect(nextDelivery(weekly([7]), '2026-12-04')).toBe('2026-12-06')
  })

  it('looks past a delivery expected today, up to a whole week ahead', () => {
    expect(nextDelivery(weekly([5]), '2026-12-04')).toBe('2026-12-11')
  })

  it('crosses a month and a year', () => {
    expect(nextDelivery(weekly([1]), '2026-12-29')).toBe('2027-01-04')
  })

  it('counts every second week from the week it was given, before it and after it', () => {
    const second = { weekdays: [3], everyWeeks: 2, weekOf: '2026-12-11' }
    expect(nextDelivery(second, '2026-12-04')).toBe('2026-12-09')
    expect(nextDelivery(second, '2026-12-09')).toBe('2026-12-23')
    expect(nextDelivery(second, '2026-11-20')).toBe('2026-11-25')
  })

  it('finds a delivery that comes once in four weeks', () => {
    const rare = { weekdays: [1], everyWeeks: 4, weekOf: '2026-12-07' }
    expect(nextDelivery(rare, '2026-12-07')).toBe('2027-01-04')
  })
})
