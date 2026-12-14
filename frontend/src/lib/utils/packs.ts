type Packed = { unit: string; packName: string | null; packSize: number | null }

const plural = (word: string) => (/(s|x|ch|sh)$/.test(word) ? `${word}es` : `${word}s`)

export function inPacks(quantity: number, packSize: number): number {
  return Math.round((quantity / packSize) * 100) / 100
}

export function fromPacks(packs: number, packSize: number): number {
  return Math.round(packs * packSize * 1000) / 1000
}

export function packCount(quantity: number, { packName, packSize }: Packed): string | null {
  if (!packSize) return null
  const packs = inPacks(quantity, packSize)
  const word = packName ?? 'pack'
  return `${packs} ${packs === 1 ? word : plural(word)}`
}

/** "2 cases" where the vendor's pack is known, "9 kg" otherwise. */
export function orderedAs(quantity: number, item: Packed): string {
  return packCount(quantity, item) ?? `${quantity} ${item.unit}`
}
