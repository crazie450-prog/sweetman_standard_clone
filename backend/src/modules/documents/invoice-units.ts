const INVOICE_UNITS: Record<string, string> = {
  cs: 'case',
  case: 'case',
  ct: 'count',
  count: 'count',
  bx: 'box',
  box: 'box',
  pk: 'pack',
  pack: 'pack',
}

export function invoiceUnit(raw: string): string | null {
  return INVOICE_UNITS[raw.trim().toLowerCase()] ?? null
}
