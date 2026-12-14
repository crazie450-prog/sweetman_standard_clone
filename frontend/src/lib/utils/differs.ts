export function differs(now: unknown, before: unknown): boolean {
  return JSON.stringify(now) !== JSON.stringify(before)
}
