// @vitest-environment node
/**
 * #1291: an archived session takes no turns. Its node can stay mounted until the next state read, and a message handed to
 * it then is accepted by the host and never answered. A route to it is refused with the remedy, and goes through again
 * once the session is restored.
 */
import { describe, expect, it } from 'vitest'
import { bootNode, postJson, runContext } from './harness.ts'

const id = 'session-aaaaaaaa11112222'

describe('#1291 a route to an archived session', () => {
  it.each(['dsh/aaaaaaaa', 'dsh/canvas/ops'])('is refused while the node is still mounted, and delivered once restored: %s', async team => {
    const n = await bootNode({ name: 'archived1291', session: 'archived1291', team: 'dsh', agentId: id, sessionNodes: true })
    try {
      const registry = { archivedSessionIds: [] as string[] }
      n.ctx.provide('workspaceRegistry', registry as never)
      expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id })).status).toBe(200)
      expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id })).json()).toMatchObject({ ok: true })
      const route = async (message: string) => await n.ctx.tools.get('a2a_route')!.execute({ team, message }, runContext()) as { ok: boolean; error?: string }
      const heard = (message: string) => JSON.stringify(n.agents.agent.session.events).includes(message)

      expect((await route('before the archive')).ok).toBe(true)
      expect(heard('before the archive')).toBe(true)

      // No state read happens in between: the node is still mounted.
      registry.archivedSessionIds = [id]
      const refused = await route('into the archive')
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('it is archived')
      expect(refused.error).toContain('Restore the session from the workspace archive')
      expect(refused.error).not.toContain('no cold joined session matches')
      // The member is there, archived: that is not a canvas of the caller alone.
      expect(refused.error).not.toContain('would loop')
      expect(heard('into the archive')).toBe(false)

      registry.archivedSessionIds = []
      expect((await route('after the restore')).ok).toBe(true)
      expect(heard('after the restore')).toBe(true)
    } finally { await n.dispose() }
  }, 30_000)

  it.each([false, true])('after a state read took the node down, a restored session is reachable again (a state read first: %s)', async read => {
    const n = await bootNode({ name: 'pruned1291', session: 'pruned1291', team: 'dsh', agentId: id, sessionNodes: true })
    try {
      const registry = { archivedSessionIds: [] as string[] }
      n.ctx.provide('workspaceRegistry', registry as never)
      expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id })).status).toBe(200)
      const route = async (message: string) => await n.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/aaaaaaaa', message }, runContext()) as { ok: boolean; error?: string }
      registry.archivedSessionIds = [id]
      expect((await fetch(n.baseUrl + '/__dsh_a2a/state')).status).toBe(200)
      expect((await route('into the archive')).error).toContain('it is archived')
      registry.archivedSessionIds = []
      if (read) {
        const state = await (await fetch(n.baseUrl + '/__dsh_a2a/state')).json() as { sessions: Array<{ id: string; joined: boolean }> }
        expect(state.sessions.find(row => row.id === id)).toMatchObject({ joined: true })
      }
      const after = await route('after the restore')
      expect(after.ok, after.error).toBe(true)
    } finally { await n.dispose() }
  }, 30_000)
})
