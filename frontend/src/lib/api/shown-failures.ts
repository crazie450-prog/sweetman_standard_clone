const shown = new Map<unknown, number>()
const listeners = new Set<() => void>()

function changed() {
  listeners.forEach((listener) => listener())
}

export function showingFailure(error: unknown): () => void {
  shown.set(error, (shown.get(error) ?? 0) + 1)
  changed()
  return () => {
    const left = (shown.get(error) ?? 1) - 1
    if (left > 0) shown.set(error, left)
    else shown.delete(error)
    changed()
  }
}

export function failureIsShown(error: unknown): boolean {
  return shown.has(error)
}

export function watchShownFailures(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
