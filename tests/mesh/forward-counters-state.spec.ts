// @vitest-environment node
/** #57 方案 A 计数探针：状态面的 forward 块报 forwardDirect 生效值与转发计数，只有数字和布尔。 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { bootNode, postJson, reservePort, tmpHome } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#57 forward probe on /__dsh_a2a/state', () => {
  for (const forwardDirect of [undefined, false] as const) {
    it(`P1: forwardDirect ${forwardDirect === undefined ? 'left to its default' : 'set false'} — enabled matches, counts start at zero, nothing else is listed`, async () => {
      const n = await bootNode({ name: 'A', session: 'hostA', team: 'alpha', agentId: 'session-aaaaaaaa11112222', port: await reservePort(), peers: [], home: tmpHome(), sessionNodes: true, ...(forwardDirect === undefined ? {} : { forwardDirect }) } as never)
      try {
        // Same boot path as the other state-face mesh tests: a session joins, the web server settles, the admin faces register.
        expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: 'session-aaaaaaaa11112222' })).status).toBe(200)
        let s: Record<string, any> = {}
        await vi.waitFor(async () => {
          const res = await globalThis.fetch(`${n.baseUrl}/__dsh_a2a/state`)
          expect(res.status).toBe(200)
          s = await res.json() as Record<string, any>
        }, { timeout: 10_000 })
        expect(s.forward).toEqual({ enabled: forwardDirect !== false, dispatched: 0, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 })
      } finally { await n.dispose() }
    })
  }
})
