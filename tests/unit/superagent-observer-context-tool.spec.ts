// @vitest-environment node
/** #931 R1c: the observer reads a teammate's recent turns or failures through a2a_ticket_read { kind: 'context' } (R1b core wired to the host). */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { OWNER_INPUT_REDACTED } from '../../src/superagent/host/observer-context.ts'
import type { TranscriptTurn } from '../../src/session-transcript.ts'

const r = 'session-router', m = 'session-member', o = 'session-observer', x = 'session-elsewhere', y = 'session-remote'
const turn = (n: number, kind: string, text: string, reply: string, calls: TranscriptTurn['toolCalls'] = []): TranscriptTurn => ({
  turn: n, lines: [{ role: 'user', text, origin: { kind }, time: n * 10 }, { role: 'assistant', text: reply, origin: { kind: 'model' }, time: n * 10 + 1 }], toolCalls: calls,
})
const LOG: TranscriptTurn[] = [
  turn(1, 'owner-typed', 'private owner words', 'ok'),
  turn(2, 'a2a-direct', 'do ticket 12', 'on it', [{ id: 'c1', name: 'bash', ok: false, error: { code: 'exit-1', message: 'tests failed' } } as never]),
]
/** `withRemote`: a canvas slot whose ref is `y` (a remote member that shares its id with a local session of this host). */
function fixture(sessionTurns?: (id: string) => readonly TranscriptTurn[] | undefined, withRemote = false, restricted?: (id: string) => boolean) {
  const home = mkdtempSync(join(tmpdir(), 'observer-context-tool-'))
  const asked: string[] = []
  const h = new SuperagentHost({ home, canvasTeam: () => ({ local: withRemote ? [r, m, o, y] : [r, m, o], remote: withRemote ? [{ ref: y, key: 'remote-key', url: 'https://member-host.example' }] : [] }), logger: { info() {}, warn() {} },
    deliverToSession: () => true, interval: () => () => {},
    presetOf: (id: string) => id === r ? 'superagent-router' : id === o ? 'superagent-observer' : 'superagent-member',
    ...(sessionTurns !== undefined ? { sessionTurns: (id: string) => { asked.push(id); return sessionTurns(id) } } : {}),
    observerContextAgentKinds: new Set(['a2a-direct']),
    ...(restricted !== undefined ? { restricted } : {}),
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: r }, () => true)).toMatchObject({ ok: true })
  const auditPath = join(home, 'superagent', 'observer-context-audit.jsonl')
  const audits = () => existsSync(auditPath) ? readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>) : []
  return { h, home, asked, auditPath, audits }
}
async function withTools<T>(h: SuperagentHost, use: (run: (who: string, args: object) => Promise<{ isError?: boolean; value: unknown }>) => Promise<T>): Promise<T> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => h) } })
  const run = (who: string, args: object) => ctx.tools.execute({ callId: 'c' as never, name: 'a2a_ticket_read', arguments: args, agent: { id: who } as never, signal: new AbortController().signal }) as Promise<{ isError?: boolean; value: unknown }>
  return await use(run)
}

describe('#931 R1c a2a_ticket_read kind context', () => {
  it('the observer reads its member\'s newest turns through the real tool; the owner\'s words stay redacted; one audit row, no text', async () => {
    const f = fixture(() => LOG)
    await withTools(f.h, async run => {
      const out = await run(o, { kind: 'context', session_id: m, view: 'turns', turns: 2 })
      expect(out.isError).toBeFalsy()
      expect(out.value).toMatchObject({ ok: true, session: m, view: 'turns', truncated: false })
      const text = JSON.stringify(out.value)
      expect(text).toContain(OWNER_INPUT_REDACTED)
      expect(text).not.toContain('private owner words')
      expect(text).toContain('do ticket 12')
      const errs = await run(o, { kind: 'context', session_id: r, view: 'errors' })
      expect(errs.value).toMatchObject({ ok: true, session: r, view: 'errors' })
    })
    const rows = f.audits()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ kind: 'observer.context.read', actor: o, target: m, view: 'turns', turns: 2, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/) })
    expect(typeof rows[0]!['bytes']).toBe('number')
    expect(readFileSync(f.auditPath, 'utf8')).not.toMatch(/do ticket 12|private owner words/)
    await f.h.stop()
  })
  it('a member caller is refused by the tool and by the host; nothing is read or audited', async () => {
    const f = fixture(() => LOG)
    await withTools(f.h, async run => {
      expect((await run(m, { kind: 'context', session_id: r })).value).toMatchObject({ ok: false, code: 'not-observer' })
    })
    expect(f.h.observerContext(m, { session_id: r })).toMatchObject({ ok: false, code: 'not-observer' })
    expect(f.asked).toEqual([])
    expect(f.audits()).toEqual([])
    await f.h.stop()
  })
  it('the observer itself, a session on no seat here, or no session id: not-team, nothing read or audited', async () => {
    const f = fixture(() => LOG)
    for (const s of [o, x, undefined]) expect(f.h.observerContext(o, { session_id: s }), String(s)).toMatchObject({ ok: false, code: 'not-team' })
    expect(f.asked).toEqual([])
    expect(f.audits()).toEqual([])
    await f.h.stop()
  })
  it('a session id that is a remote member of the team is not-team: the local log of the same id is never read, nothing is audited', async () => {
    const f = fixture(() => LOG, true)
    // control: y holds a local seat here too, so only the remote-member check separates it from a readable member
    expect(f.h.toolRoleOf(y)).toBe('member')
    expect(f.h.observerContext(o, { session_id: y })).toMatchObject({ ok: false, code: 'not-team' })
    expect(f.h.observerContext(o, { session_id: y, view: 'errors' })).toMatchObject({ ok: false, code: 'not-team' })
    expect(f.asked).toEqual([])
    expect(f.audits()).toEqual([])
    // the same team still serves its local member
    expect(f.h.observerContext(o, { session_id: m, view: 'turns' })).toMatchObject({ ok: true, session: m })
    expect(f.asked).toEqual([m])
    await f.h.stop()
  })
  it('a host without a log reader, or a reader that throws, answers no-log', async () => {
    const none = fixture()
    expect(none.h.observerContext(o, { session_id: m, view: 'turns' })).toMatchObject({ ok: false, code: 'no-log' })
    const broken = fixture(() => { throw new Error('/Users/secret/log unreadable') })
    const out = broken.h.observerContext(o, { session_id: m, view: 'turns' })
    expect(out).toMatchObject({ ok: false, code: 'no-log' })
    expect(JSON.stringify(out)).not.toContain('/Users/secret')
    await none.h.stop(); await broken.h.stop()
  })
  it('a restricted seat is not read out through the tool; one that is not restricted is, as before', async () => {
    const f = fixture(() => LOG, false, id => id === m)
    await withTools(f.h, async run => {
      for (const view of ['summary', 'turns', 'errors']) {
        const held = (await run(o, { kind: 'context', session_id: m, view })).value as Record<string, unknown>
        expect(held, view).toMatchObject({ ok: false, code: 'restricted', session: m, turnCount: 2 })
        expect(JSON.stringify(held), view).not.toContain('do ticket 12')
        expect(JSON.stringify(held), view).not.toContain('on it')
      }
      const open = (await run(o, { kind: 'context', session_id: r, view: 'turns' })).value as Record<string, unknown>
      expect(open).toMatchObject({ ok: true, session: r })
      expect(JSON.stringify(open)).toContain('do ticket 12')
    })
    expect(f.audits().map(row => row.target)).toEqual([m, m, m, r])
  })

  it('an audit that cannot be written refuses the read', async () => {
    const f = fixture(() => LOG)
    mkdirSync(f.auditPath, { recursive: true })
    expect(f.h.observerContext(o, { session_id: m })).toMatchObject({ ok: false, code: 'audit-unavailable' })
    await f.h.stop()
  })
})
