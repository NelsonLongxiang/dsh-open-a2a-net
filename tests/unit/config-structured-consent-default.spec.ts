import { describe, expect, it } from 'vitest'
import { Config } from '../../src/config.ts'

describe('#967 S1 superagentStructuredConsent default', () => {
  it('is true when the key is left out', () => {
    expect(Config({} as never).superagentStructuredConsent).toBe(true)
  })
  it('an explicit false stays false (the old timestamp gate)', () => {
    expect(Config({ superagentStructuredConsent: false } as never).superagentStructuredConsent).toBe(false)
  })
})
