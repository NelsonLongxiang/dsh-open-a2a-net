/**
 * #282 S4-T0 mesh verification (T0-1..T0-4):
 * Proves the receipt outbox validator reads the unified live `ownerTeamScopeRouting` flag
 * on BOTH sites (outbound scope check for non-initiator receipts AND peer-link check for
 * non-frozen peer return lanes), including hot-apply via `/__dsh_a2a/owner-settings` without restart.
 */
import { describe, expect, it, vi } from 'vitest'
import { bootNode, reservePort, runContext, type MeshNode } from './harness.ts'

vi.setConfig({ testTimeout: 25_000 })

const post = (n: MeshNode, path: string, body: unknown) =>
  fetch(n.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(body) }).then(r => r.json()) as Promise<any>
const state = (n: MeshNode) =>
  fetch(n.baseUrl + '/__dsh_a2a/state', { headers: { Connection: 'close' } }).then(r => r.json()) as Promise<any>

const ID_A = 'session-aaaa111122223333'
const ID_B = 'session-bbbb111122223333'
const TEAM_A = 'alpha/aaaa1111'
const TEAM_B = 'beta/bbbb1111'

async function setupPair(opts: {
  readonly bConfig: Record<string, unknown>
  readonly linkPeerOnB: boolean
  readonly bIsInitiator: boolean
}) {
  const pa = await reservePort(), pb = await reservePort()
  const au = `http://127.0.0.1:${String(pa)}`, bu = `http://127.0.0.1:${String(pb)}`
  const a = await bootNode({
    name: 't0A', session: 't0A', team: 'alpha', agentId: ID_A, port: pa,
    // When linkPeerOnB is false, A lists B under another spelling: A knows B by its key, and B, which does not find its own
    // address there, has A as a 'stranger', exercising the `!ownerTeamScopeRouting` peer-link gate directly.
    peers: [opts.linkPeerOnB ? bu : bu.replace('127.0.0.1', 'localhost')], sessionNodes: true, teamScope: false, originClaimWindow: true,
    settlementAuth: 'observe', asyncNudgeDelayMs: 86_400_000,
  } as never)
  const b = await bootNode({
    name: 't0B', session: 't0B', team: 'beta', agentId: ID_B, port: pb,
    peers: [au], sessionNodes: true, originClaimWindow: true,
    settlementAuth: 'observe', asyncNudgeDelayMs: 86_400_000,
    ...opts.bConfig,
  } as never)
  await post(a, '/__dsh_a2a/join', { id: ID_A })
  await post(b, '/__dsh_a2a/join', { id: ID_B })
  const agentB = b.agents.agent!
  agentB.followup = m => b.steered.push(m)
  if (opts.linkPeerOnB) {
    // Link peer A on B (satisfies peerAdmissionLinkState(lane.url).link === 'linked'),
    // while NOT putting TEAM_A and TEAM_B in any shared canvas (outboundScope fails if teamScopeRouting is on).
    await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'peer-link-only', id: 'other/cccccccc', peer: au })
  }
  if (opts.bIsInitiator) {
    ;(b.agents as any).requireInitiator = () => agentB
  } else {
    ;(b.agents as any).requireInitiator = () => undefined
  }
  const callerTeam = opts.linkPeerOnB ? TEAM_A : 'alpha'
  const injectLegacyTask = async (taskId: string) => {
    // Send unsigned inbound direct task from callerTeam → TEAM_B through originClaimWindow: true.
    // proof !== 'origin-claim' ⇒ frozenReturn === false, so receipt outbox exercises BOTH scope checks.
    // When linkPeerOnB is false, A is unlinked so it serves a minimal card (zone `alpha`, no `sessionTeams`),
    // allowing directoryPeerCandidates to resolve `alpha` → `au` while peerAdmissionLinkState(au).link === 'stranger'.
    const res = await fetch(`${bu}/a2a/direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ team: TEAM_B, caller_session: callerTeam, task_id: taskId, message: 'work for ' + taskId, wait: false }),
    }).then(r => r.json()) as any
    expect(res.routed, JSON.stringify(res)).toBe(true)
    await b.ctx.tools.get('a2a_teams')!.execute({}, runContext(agentB))
  }
  const sendReceipt = (taskId: string) =>
    b.ctx.tools.get('a2a_route')!.execute({ team: callerTeam, message: `[A2A receipt] task ${taskId} done`, async: true }, runContext(agentB)) as Promise<any>
  return {
    a, b, agentB, injectLegacyTask, sendReceipt,
    dispose: async () => { await a.dispose(); await b.dispose() },
  }
}

describe('#282 S4-T0: receipt outbox reads unified ownerTeamScopeRouting (both sites + hot-apply)', () => {
  it('T0-1a (outboundScope site): teamScope: false without legacy keys allows non-initiator receipt even with no shared team', async () => {
    const f = await setupPair({ bConfig: { teamScope: false }, linkPeerOnB: true, bIsInitiator: false })
    try {
      await f.injectLegacyTask('t0-1a')
      const out = await f.sendReceipt('t0-1a')
      expect(out.ok, JSON.stringify(out)).toBe(true)
      expect((await state(f.b)).tasks.some((r: any) => r.taskId === 't0-1a')).toBe(false)
    } finally { await f.dispose() }
  })

  it('T0-1b (peer-link site): teamScope: false without legacy keys allows initiator receipt over an unlinked peer return lane', async () => {
    const f = await setupPair({ bConfig: { teamScope: false }, linkPeerOnB: false, bIsInitiator: true })
    try {
      await f.injectLegacyTask('t0-1b')
      const out = await f.sendReceipt('t0-1b')
      expect(out.ok, JSON.stringify(out)).toBe(true)
      expect((await state(f.b)).tasks.some((r: any) => r.taskId === 't0-1b')).toBe(false)
    } finally { await f.dispose() }
  })

  it('T0-2: teamScope: true refuses unlinked peer receipt with RECEIPT_AUTHORITY_CHANGED', async () => {
    const f = await setupPair({ bConfig: { teamScope: true }, linkPeerOnB: false, bIsInitiator: true })
    try {
      // Admit inbound by temporarily disabling via owner panel or linking? Use a task admitted while teamScope: false, then tighten to true!
      await post(f.b, '/__dsh_a2a/owner-settings', { teamScope: false })
      await f.injectLegacyTask('t0-2')
      await post(f.b, '/__dsh_a2a/owner-settings', { teamScope: true })
      const out = await f.sendReceipt('t0-2')
      expect(out.ok, JSON.stringify(out)).toBe(false)
      expect(String(out.error)).toContain('RECEIPT_AUTHORITY_CHANGED')
    } finally { await f.dispose() }
  })

  it('T0-3: teamScope: false remains open for backward compatibility (one switch, no per-half keys since #282 T1)', async () => {
    const f = await setupPair({ bConfig: { teamScope: false }, linkPeerOnB: false, bIsInitiator: false })
    try {
      await f.injectLegacyTask('t0-3')
      const out = await f.sendReceipt('t0-3')
      expect(out.ok, JSON.stringify(out)).toBe(true)
    } finally { await f.dispose() }
  })

  it('T0-4: hot-applying teamScope: true → false via owner-settings updates BOTH receipt validation sites without restart', async () => {
    const f = await setupPair({ bConfig: { teamScope: true }, linkPeerOnB: false, bIsInitiator: false })
    try {
      const flipped = await post(f.b, '/__dsh_a2a/owner-settings', { teamScope: false })
      expect(flipped.ok, JSON.stringify(flipped)).toBe(true)
      await f.injectLegacyTask('t0-4')
      const out = await f.sendReceipt('t0-4')
      expect(out.ok, JSON.stringify(out)).toBe(true)
      expect((await state(f.b)).tasks.some((r: any) => r.taskId === 't0-4')).toBe(false)
    } finally { await f.dispose() }
  })
})
