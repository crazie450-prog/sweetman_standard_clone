import type { ModelReading } from '@/lib/api/types/documents'

const count = (n: number) => n.toLocaleString('en-US')

/** One line on how a document was read: the model, the instructions' version and the tokens. */
export function describeReading(reading: ModelReading): string {
  const parts = [`Read by ${reading.model}`]
  if (reading.promptVersion) parts.push(`instructions ${reading.promptVersion}`)
  if (reading.inputTokens != null || reading.outputTokens != null)
    parts.push(
      `${count(reading.inputTokens ?? 0)} tokens in, ${count(reading.outputTokens ?? 0)} out`
    )
  if (reading.reusedFrom) parts.push('reused from an earlier upload')
  return parts.join(' · ')
}
