import { modelReading } from './model-reading'

const extraction = (over: Partial<Parameters<typeof modelReading>[0][number]> = {}) => ({
  model: null,
  promptVersion: null,
  inputTokens: null,
  outputTokens: null,
  reusedFrom: null,
  ...over,
})

describe('modelReading', () => {
  it('is null when no extraction names a model', () => {
    expect(modelReading([])).toBeNull()
    expect(modelReading([extraction()])).toBeNull()
  })

  it('skips a correction saved by a person and returns the model reading under it', () => {
    const read = extraction({
      model: 'gemini-3.8-flash',
      promptVersion: 'v3',
      inputTokens: 1200,
      outputTokens: 300,
    })
    expect(modelReading([extraction(), read])).toEqual({
      model: 'gemini-3.8-flash',
      promptVersion: 'v3',
      inputTokens: 1200,
      outputTokens: 300,
      reusedFrom: null,
    })
  })
})
