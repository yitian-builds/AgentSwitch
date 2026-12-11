import { describe, expect, it } from 'vitest'
import { normalizeAgyModel, splitSpec } from './modelSpec'

describe('normalizeAgyModel', () => {
  it.each(['gemini-4-neon-medium', 'gemini-4-neon:medium'])('uses the same spec for %s', (model) => {
    expect(normalizeAgyModel(model)).toBe('gemini-4-neon:medium')
  })

  it.each(['gemini-3.8-flash', 'gemini-3.8-flash-tiered', 'gemini-4-neon:high'])('preserves %s', (model) => {
    expect(normalizeAgyModel(model)).toBe(model)
  })

  it.each([null, undefined, '', ' Unknown '])('cleans missing model %s', (model) => {
    expect(normalizeAgyModel(model)).toBeNull()
  })

  it('selects identical ACP model and effort options for legacy and current specs', () => {
    const legacy = splitSpec(normalizeAgyModel(' gemini-4-neon-medium '))
    expect(legacy).toEqual({ model: 'gemini-4-neon', effort: 'medium' })
    expect(legacy).toEqual(splitSpec(normalizeAgyModel('gemini-4-neon:medium')))
  })
})
