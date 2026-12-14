// @vitest-environment node
/**
 * #990 Slice 1: real host smoke test verifying GET /__dsh_a2a/state exposes read-only
 * `memberSessionReset` with default-off config and fail-closed capability probe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootNode, reservePort } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#990 Slice 1: GET /__dsh_a2a/state memberSessionReset read surface', () => {
  it('exposes default-off read-only memberSessionReset with fail-closed capability on a real host', async () => {
    const node = await bootNode({
      name: 'ResetState',
      session: 'gh990-state-node',
      team: 'alpha',
      port: await reservePort(),
      sessionNodes: true,
    })
    try {
      const res = await fetch(`${node.baseUrl}/__dsh_a2a/state`)
      expect(res.status).toBe(200)
      const body = await res.json() as { memberSessionReset?: Record<string, unknown> }
      expect(body.memberSessionReset).toMatchObject({
        mode: 'read-only',
        enabled: false,
        thresholds: { logMiB: 0, maxAgeHours: 0 },
        capability: {
          available: false,
          service: 'sessionReset',
          version: null,
          minVersion: '0.13.8',
          reason: 'service-absent',
        },
        summary: {
          totalMembers: 0,
          overThreshold: 0,
          idleAndEmpty: 0,
          eligible: 0,
        },
        candidates: [],
      })
      expect('execution' in (body.memberSessionReset ?? {})).toBe(false)
    } finally {
      await node.dispose()
    }
  })

  it('exposes mode=execute and execution status on /__dsh_a2a/state when explicitly opted in while staying HTTP 200 without reset plugin', async () => {
    const node = await bootNode({
      name: 'ResetExecState',
      session: 'gh990-exec-node',
      team: 'alpha',
      port: await reservePort(),
      sessionNodes: true,
      superagentMemberSessionResetEnabled: true,
      superagentMemberSessionResetExecute: true,
      superagentMemberSessionResetLogMiB: 20,
    } as never)
    try {
      const res = await fetch(`${node.baseUrl}/__dsh_a2a/state`)
      expect(res.status).toBe(200)
      const body = await res.json() as { memberSessionReset?: Record<string, unknown> }
      expect(body.memberSessionReset).toMatchObject({
        mode: 'execute',
        enabled: true,
        thresholds: { logMiB: 20, maxAgeHours: 0 },
        capability: {
          available: false,
          service: 'sessionReset',
          reason: 'service-absent',
        },
        execution: {
          degraded: false,
          inFlightSessionId: null,
          attemptsTotal: 0,
          succeededTotal: 0,
          failedTotal: 0,
          lastAttempt: null,
          degradedSessions: [],
          lastResetAtBySession: {},
        },
      })
    } finally {
      await node.dispose()
    }
  })
})
