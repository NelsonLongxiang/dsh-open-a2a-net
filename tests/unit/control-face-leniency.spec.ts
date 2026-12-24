/** The boot warning of a host without a control key that runs session nodes. */
import { describe, expect, it } from 'vitest'
import { controlFaceLeniencyWarning } from '../../src/index.ts'

describe('gh#9 control-face leniency warning', () => {
  it('warns only for keyless hosts with session nodes', () => {
    expect(controlFaceLeniencyWarning('', true)).toContain('speed bump')
    expect(controlFaceLeniencyWarning('sekrit', true)).toBeUndefined()
    expect(controlFaceLeniencyWarning('', false)).toBeUndefined()
  })
})
