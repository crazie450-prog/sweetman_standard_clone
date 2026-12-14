/* What a model reading recorded: the model, the instructions' version and the
   tokens it used. A correction saved by a person adds an extraction without a
   model, so the newest extraction that names one is the model's reading. */
export type ModelReading = {
  model: string
  promptVersion: string | null
  inputTokens: number | null
  outputTokens: number | null
  reusedFrom: string | null
}

type Recorded = {
  model: string | null
  promptVersion: string | null
  inputTokens: number | null
  outputTokens: number | null
  reusedFrom: string | null
}

/** The newest model reading among extractions ordered newest first. */
export function modelReading(extractions: Recorded[]): ModelReading | null {
  const read = extractions.find((e) => e.model)
  if (!read?.model) return null
  return {
    model: read.model,
    promptVersion: read.promptVersion,
    inputTokens: read.inputTokens,
    outputTokens: read.outputTokens,
    reusedFrom: read.reusedFrom,
  }
}
