// @vitest-environment node
/**
 * #282 S1: inline host control routes (`/__dsh_a2a/dispatch`, `/__dsh_a2a/tasks/cancel`)
 * and `gateAgentLessCalls=refuse` each carry a refusal code and one concrete next step.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  hostControlRouteRefusalNext,
  type HostControlRouteRefusalCode,
} from '../../src/control-refusal.ts'

const CODES: readonly HostControlRouteRefusalCode[] = [
  'dispatch-input',
  'dispatch-message-too-long',
  'dispatch-rate-limited',
  'dispatch-failed',
  'agent-less-refused',
  'cancel-failed',
]

describe('#282 S1 inline host control-route refusals', () => {
  it('each refusal code has its own concrete next step and leaks no host address, path, or secret', () => {
    const steps = CODES.map(code => hostControlRouteRefusalNext(code))
    expect(new Set(steps).size).toBe(CODES.length)
    for (const step of steps) {
      expect(step.trim().length).toBeGreaterThan(10)
      expect(step).not.toMatch(/https?:\/\/|\/Users\/|C:\\|dshod_/)
    }
    expect(hostControlRouteRefusalNext('dispatch-input')).toContain('team')
    expect(hostControlRouteRefusalNext('dispatch-input')).toContain('message')
    expect(hostControlRouteRefusalNext('dispatch-message-too-long')).toContain('4000')
    expect(hostControlRouteRefusalNext('dispatch-rate-limited')).toContain('5 seconds')
    expect(hostControlRouteRefusalNext('dispatch-failed')).toContain('/__dsh_a2a/state')
    expect(hostControlRouteRefusalNext('agent-less-refused')).toContain('gateAgentLessCalls')
    expect(hostControlRouteRefusalNext('cancel-failed')).toContain('/__dsh_a2a/tasks/cancel')
  })

  it('guards both halves of the contract: every code used in src/index.ts matches hostControlRouteRefusalNext cases', () => {
    const controlSrc = readFileSync('src/control-refusal.ts', 'utf8')
    const indexSrc = readFileSync('src/index.ts', 'utf8')
    const helperBody = controlSrc.slice(controlSrc.indexOf('export function hostControlRouteRefusalNext'))
    const definedCases = [...helperBody.matchAll(/case '([a-z-]+)':/g)].map(m => m[1]!)
    const usedCodes = [...indexSrc.matchAll(/hostControlRouteRefusalNext\('([a-z-]+)'\)/g)].map(m => m[1]!)
    expect([...definedCases].sort()).toEqual([...CODES].sort())
    expect([...new Set(usedCodes)].sort()).toEqual([...CODES].sort())
  })
})
