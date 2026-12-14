export const NOT_ENOUGH_DATA = 'Not enough data recorded'

export const ingredientCount = (n: number) => `${n} ingredient${n === 1 ? '' : 's'}`

export function varianceColour(variance: number, complete: boolean): string {
  if (!complete) return ''
  return variance > 0
    ? 'text-danger-700 dark:text-danger-100'
    : 'text-success-700 dark:text-success-100'
}
