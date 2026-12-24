// @vitest-environment node
/** Work nobody waits for: what goes wrong in it is told to the log, at every place of a team where such work begins. */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import { unattended } from '../../src/unattended.ts'
import { mkdtempSync } from '../temp-dirs.ts'

describe('unattended', () => {
  it('begins at once, and tells the log which work failed, why and where', async () => {
    const lines: string[] = [], log = { warn: (text: string, ...args: unknown[]) => { lines.push(format(text, ...args)) } }
    const begun: string[] = []
    unattended(log, 'counting', () => { begun.push('counting'); throw new Error('no paper') })
    unattended(log, 'writing', async () => { begun.push('writing'); await Promise.resolve(); throw new Error('no ink') })
    unattended(log, 'asking', async () => { throw { toString: null } })
    unattended(log, 'resting', async () => 'fine')
    expect(begun).toEqual(['counting', 'writing'])
    await vi.waitFor(() => { expect(lines).toHaveLength(3) })
    expect(lines.sort()).toEqual([
      'asking failed: { toString: null }',
      expect.stringMatching(/^counting failed: Error: no paper\n +at .*unattended\.spec\.ts/),
      expect.stringMatching(/^writing failed: Error: no ink\n +at .*unattended\.spec\.ts/),
    ])
  })
})

const ROUTER = 'session-r', MEMBER = 'session-m', KEY = 'team-key'

/** A team of a router and a member, itself serving another host's team; `ring` is every timer of it going off once. */
function team() {
  const lines: string[] = [], timers: Array<() => void> = []
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: [ROUTER, MEMBER], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-unattended-')), logger: { info: () => {}, warn: (text: string, ...args: unknown[]) => { lines.push(format(text, ...args)) } },
    deliverToSession: () => true, sessionLoaded: () => true, bootSettled: () => true, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
    interval: (fn: () => void) => { timers.push(fn); return () => {} },
    localSessionOf: () => MEMBER, workspaceOf: () => mkdtempSync(join(tmpdir(), 'sa-unattended-ws-')), runPrepare: async () => ({ ok: true, output: '' }),
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: ROUTER, prepare: { command: 'p', timeoutMinutes: 1 } }, () => true)).toMatchObject({ ok: true })
  h.start()
  return { h, lines, ring: () => { for (const timer of timers) timer() } }
}
type Team = ReturnType<typeof team>

const work = (t: Team): void => {
  const asked = t.h.request('count the boxes') as { triggerId: string }
  t.h.pass()
  expect(routeItem(t.h, { trigger_id: asked.triggerId, kind: 'accept', title: 'count', scope: 'boxes', reason: 'asked for' })).toMatchObject({ ok: true })
}
const serves = (t: Team): void => {
  Object.assign((t.h as any).settingsValue, { serves: { url: 'https://team-host.example', key: KEY, team: 'far/canvas/team', members: [MEMBER] } })
}

describe('a team goes on when something it does by itself fails, and its log says what', () => {
  it.each<[string, (t: Team) => [object, string], (t: Team) => unknown]>([
    ['the pass', t => [t.h, 'runPass'], t => { t.h.pass() }],
    ['handing the router a card', t => [t.h, 'flushCandidates'], t => t.h.request('count the boxes')],
    ['sending what waited', t => [t.h, 'flushCandidates'], t => { t.h.resumeHeld() }],
    ['preparing ticket \\S+', t => [t.h.executor, 'prepareThenAssign'], work],
    ['the delivery for ticket tk-1', t => [t.h.executor, 'hasPendingReconcile'], t => { t.h.executor.deliver({ id: 'tk-1' } as never, { id: 'as-1' } as never) }],
    ['the team report', t => [(t.h as any).roster, 'tick'], t => { t.ring() }],
    ['reading what a member may write to', t => [t.h, 'refreshPeerGrants'], async t => { serves(t); expect(await t.h.peerMemberDelivery('peer-channel-refresh', 'far/0a1b2c3d', KEY, 'far/canvas/team', {})).toEqual({ ok: true }) }],
  ])('%s', async (what, place, begin) => {
    const t = team()
    try {
      await new Promise(done => { setImmediate(done) })
      const [object, method] = place(t)
      const broken = vi.spyOn(object as never, method as never).mockImplementation((() => { throw new Error('disk full') }) as never)
      await begin(t)
      await vi.waitFor(() => { expect(t.lines).toContainEqual(expect.stringMatching(new RegExp(`^superagent: ${what} failed: Error: disk full\\n +at `))) })
      broken.mockRestore()
      const { length } = t.lines
      t.h.pass()
      await new Promise(done => { setImmediate(done) })
      expect(t.lines.slice(length)).toEqual([])
    } finally { await t.h.stop() }
  })
})
