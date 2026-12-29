import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateKey } from 'node:crypto'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { bootNode, runContext, reservePort, type MeshNode } from './harness.ts'

const post = (n: MeshNode, path: string, body: unknown) =>
  fetch(n.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
const state = (n: MeshNode) => fetch(n.baseUrl + '/__dsh_a2a/state').then(r => r.json())

describe('cross-host POST /__dsh_a2a/tasks/cancel end-to-end', () => {
  it('propagates removed, steered, sender.face cancel, already-terminal, unknown, unreachable, and 403 non-sender rejection over real HTTP', async () => {
    const pa = await reservePort()
    const pb = await reservePort()
    const au = `http://127.0.0.1:${String(pa)}`
    const bu = `http://127.0.0.1:${String(pb)}`
    const a = await bootNode({ name: 'cancelFaceA', session: 'cancelFaceA', team: 'alpha', port: pa, peers: [bu], silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    const b = await bootNode({ name: 'cancelFaceB', session: 'cancelFaceB', team: 'beta', port: pb, peers: [au], silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    const parked: Array<{ id?: string; content?: Array<{ text?: string }> }> = []
    const stops: Array<{ content?: Array<{ text?: string }> }> = []
    b.agents.agent!.followup = m => parked.push(m as { id?: string; content?: Array<{ text?: string }> })
    b.agents.agent!.steer = m => stops.push(m as { content?: Array<{ text?: string }> })
    b.ctx.provide('sessionController', {
      updateQueue: async (request: { itemId: string }) => {
        const index = parked.findIndex(m => m.id === request.itemId)
        if (index < 0) throw Object.assign(Error('claimed'), { code: 'session/queue-item-not-found' })
        parked.splice(index, 1)
        return { accepted: true }
      },
    } as never)

    let bDisposed = false
    try {
      for (const n of [a, b]) await post(n, '/__dsh_a2a/join', { id: String(n.agents.agent!.id) })

      // 1) Removed before read via real POST /__dsh_a2a/tasks/cancel
      const r1 = await a.ctx.tools.get('a2a_route')!.execute({ team: 'beta/01234567', message: 'remote pending task 1', async: true }, runContext(a.agents.agent)) as { ok: boolean; task_id: string }
      expect(r1.ok, JSON.stringify(r1)).toBe(true)
      expect(parked).toHaveLength(1)

      // Non-sender on the wire gets 403 and does NOT disturb B's parked task
      const targetUrl = `${bu}/a2a/direct`
      const key = createPrivateKey(readFileSync(join(a.home, 'a2a/node-key.pem'), 'utf8'))
      const wrongBody = JSON.stringify({ team: 'beta/01234567', caller_session: 'alpha/ffffffff', task_id: 'cancel-wrong-1', cancel_task_id: r1.task_id, message: `[A2A cancel] (task ${r1.task_id})`, wait: false })
      const wrongRes = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signOriginClaim({ url: targetUrl, method: 'POST', body: wrongBody }, { caller: 'alpha', callerUrl: au, privateKey: key, unbound: false, now: Date.now() }) },
        body: wrongBody,
      })
      expect(wrongRes.status).toBe(403)
      expect(parked).toHaveLength(1)

      const c1 = await post(a, '/__dsh_a2a/tasks/cancel', { task_id: r1.task_id, reason: 'not needed' })
      expect(c1).toMatchObject({ outcome: 'cleared', removed: true, steered: false })
      expect(c1.unreachable).toBeUndefined()
      expect(parked).toHaveLength(0)
      expect(stops).toHaveLength(0)
      expect((await state(b)).tasks).toEqual([])

      // 2) Already terminal when cancelled a second time
      const c1Again = await post(a, '/__dsh_a2a/tasks/cancel', { task_id: r1.task_id })
      expect(c1Again).toMatchObject({ outcome: 'already-terminal', removed: false, steered: false })
      expect(c1Again.unreachable).toBeUndefined()

      // 3) Unknown task id
      const cUnknown = await post(a, '/__dsh_a2a/tasks/cancel', { task_id: 'task-does-not-exist' })
      expect(cUnknown).toMatchObject({ outcome: 'unknown', removed: false, steered: false })
      expect(cUnknown.unreachable).toBeUndefined()

      // 4) Already running (claimed on B) -> steered: true via real POST /__dsh_a2a/tasks/cancel
      const r2 = await a.ctx.tools.get('a2a_route')!.execute({ team: 'beta/01234567', message: 'remote running task 2', async: true }, runContext(a.agents.agent)) as { ok: boolean; task_id: string }
      expect(r2.ok, JSON.stringify(r2)).toBe(true)
      expect(parked).toHaveLength(1)
      const claimedMsg = parked.shift()
      b.ctx.emit('agent/inbox/claimed', { agent: b.agents.agent!, message: claimedMsg, turn: 1 })

      const c2 = await post(a, '/__dsh_a2a/tasks/cancel', { task_id: r2.task_id })
      expect(c2).toMatchObject({ outcome: 'cleared', removed: false, steered: true })
      expect(c2.unreachable).toBeUndefined()
      expect(stops).toHaveLength(1)
      expect(stops[0]?.content?.[0]?.text).toContain(r2.task_id)

      // 5) Fast-dispatch / host-face route (sender.face differs from sender.id) cancels cleanly via sender.face (NOT 403!)
      const rFace = await post(a, '/__dsh_a2a/dispatch', { team: 'beta/01234567', message: 'fast-dispatch via face' }) as { ok: boolean; task_id: string }
      expect(rFace.ok, JSON.stringify(rFace)).toBe(true)
      expect(parked).toHaveLength(1)
      const cFace = await post(a, '/__dsh_a2a/tasks/cancel', { task_id: rFace.task_id })
      expect(cFace).toMatchObject({ outcome: 'cleared', removed: true, steered: false })
      expect(cFace.unreachable).toBeUndefined()
      expect(parked).toHaveLength(0)

      // 6) Peer unreachable after Host B stops -> cleared locally with unreachable: true
      const r3 = await a.ctx.tools.get('a2a_route')!.execute({ team: 'beta/01234567', message: 'remote task before peer down', async: true }, runContext(a.agents.agent)) as { ok: boolean; task_id: string }
      expect(r3.ok, JSON.stringify(r3)).toBe(true)
      await b.dispose()
      bDisposed = true

      const c3 = await post(a, '/__dsh_a2a/tasks/cancel', { task_id: r3.task_id })
      expect(c3).toMatchObject({ outcome: 'cleared', removed: false, steered: false, unreachable: true })
    } finally {
      if (!bDisposed) await b.dispose()
      await a.dispose()
    }
  })
})
