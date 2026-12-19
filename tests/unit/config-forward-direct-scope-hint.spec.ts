import { describe, expect, it } from 'vitest'
import { Config } from '../../src/config.ts'

describe('forwardDirectScopeHint configuration (#57)', () => {
  it('defaults to false when the key is omitted', () => {
    expect(Config({} as never).forwardDirectScopeHint).toBe(false)
  })

  it('honors an explicit opt-in', () => {
    expect(Config({ forwardDirectScopeHint: true } as never).forwardDirectScopeHint).toBe(true)
  })
})
