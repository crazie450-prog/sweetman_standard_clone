import { daysBetween, weekStartKey } from '../common/utils/calendar'

export interface Schedule {
  weekdays: number[]
  everyWeeks: number
  weekOf: string
}

export const EVERY_WEEKS_MAX = 4

const DAY_MS = 24 * 60 * 60 * 1000

export function addDays(key: string, days: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

function weekday(key: string): number {
  return new Date(`${key}T00:00:00Z`).getUTCDay() || 7
}

function weekCounts(key: string, schedule: Schedule): boolean {
  const monday = (day: string) => weekStartKey(new Date(`${day}T00:00:00Z`))
  return (daysBetween(monday(schedule.weekOf), monday(key)) / 7) % schedule.everyWeeks === 0
}

/**
 * The first delivery after today. A delivery expected today is not it: what it brings is
 * received through its invoice, and what is ordered now has to last until the one after.
 */
export function nextDelivery(schedule: Schedule, today: string): string | null {
  for (let ahead = 1; ahead <= (schedule.everyWeeks + 1) * 7; ahead++) {
    const day = addDays(today, ahead)
    if (schedule.weekdays.includes(weekday(day)) && weekCounts(day, schedule)) return day
  }
  return null
}
