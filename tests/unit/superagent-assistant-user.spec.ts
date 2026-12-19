// @vitest-environment node
/** #931 R2b: the a2a_user tool — the gates, the audit that comes first, the sweep, the commands, and who is offered it. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { RoleTools, ASSISTANT_USER_TOOL, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { ASSISTANT_ANSWER_BYTES, ASSISTANT_DECISIONS_MAX, ASSISTANT_STATE_ROWS, ASSISTANT_STATE_SECTIONS, ASSISTANT_SUMMARY, ASSISTANT_TEXT_MAX, runAssistantUser, scopeActive, sweep, userCommandStatus, type AssistantUserAudit, type AssistantUserDeps } from '../../src/superagent/host/assistant-user.ts'
import { USER_COMMAND_SPECS } from '../../src/user-commands-manifest.ts'
import type { AssistantScopeRule } from '../../src/superagent/host/assistant-scope.ts'

const T = '2026-12-09T10:00:00.000Z'
const on = (allow: string[]): AssistantScopeRule => ({ enabled: true, allow, armedAt: T })

describe('where a command stands', () => {
  it('every command the manifest forbids is forbidden, whatever the scope says', () => {
    for (const spec of USER_COMMAND_SPECS.filter(item => item.category === 'admin-forbidden')) {
      for (const scope of [undefined, on([]), { enabled: false, allow: [] }, on(USER_COMMAND_SPECS.map(item => item.command))]) expect(userCommandStatus(scope, spec.command), spec.command).toBe('hard-forbidden')
    }
  })

  it('an unlisted command, or one spelled another way, is forbidden', () => {
    for (const command of ['', 'nope', 'Teams', 'TEAMS', 'teams ', ' teams', 'teams\n', 'session  read', 'session-read', 'teams*', 'saveSettings', '__proto__', 'constructor']) {
      expect(userCommandStatus(on(['teams', 'session read']), command), JSON.stringify(command)).toBe('hard-forbidden')
    }
  })

  it('help is always open; the rest follow the scope', () => {
    expect(userCommandStatus(undefined, 'help')).toBe('allowed')
    expect(userCommandStatus({ enabled: false, allow: [] }, 'help')).toBe('allowed')
    expect(userCommandStatus(undefined, 'teams')).toBe('scope-disabled')
    expect(userCommandStatus({ enabled: false, allow: ['teams'], armedAt: T }, 'teams')).toBe('scope-disabled')
    expect(userCommandStatus({ enabled: true, allow: ['teams'] }, 'teams')).toBe('scope-disabled')
    expect(userCommandStatus({ enabled: true, allow: ['teams'], armedAt: 'bad' }, 'teams')).toBe('scope-disabled')
    expect(userCommandStatus(on(['teams']), 'teams')).toBe('allowed')
    expect(userCommandStatus(on(['teams']), 'state')).toBe('not-in-scope')
  })

  it('a scope is active only when it is on and stamped by the host', () => {
    expect(scopeActive(on([]))).toBe(true)
    for (const scope of [undefined, { enabled: false, allow: [], armedAt: T }, { enabled: true, allow: [] }, { enabled: true, allow: [], armedAt: 'x' }]) expect(scopeActive(scope as AssistantScopeRule | undefined)).toBe(false)
  })
})

/** `null` is no scope at all (an omitted argument would take the default). */
function fixture(scope: AssistantScopeRule | null = on(['context']), over: Partial<AssistantUserDeps> = {}) {
  const order: string[] = []
  const audits: AssistantUserAudit[] = []
  const contexts: unknown[] = []
  const states: unknown[] = [], statuses: string[] = []
  const writes: Array<[string, string, unknown]> = []
  const cards: Record<string, unknown>[] = []
  const deps: AssistantUserDeps = {
    observerTeam: id => id === 'obs' ? 'team-a' : undefined,
    scope: () => scope ?? undefined,
    audit: row => { order.push('audit'); audits.push(row); return true },
    context: (actor, args) => { order.push('run'); contexts.push([actor, args]); return { ok: true, session: 'm1', view: 'summary' } },
    teamView: () => { order.push('run'); return { id: 'team-a' } },
    sessionRead: () => { order.push('run'); return { ok: true } },
    sessionPrompt: () => { order.push('run'); return { ok: true } },
    stateView: query => { order.push('run'); states.push(query); return { tickets: [] } },
    decisionView: () => { order.push('run'); return cards },
    membersView: () => { order.push('run'); return { teamId: 'team-a', members: [] } },
    requestStatus: trigger => { order.push('run'); statuses.push(trigger); return { ok: true, triggerId: trigger, status: 'pending', tickets: [] } },
    decide: (actor, a) => { order.push('run'); writes.push(['decide', actor, a]); return { ok: true, state: 'applied' } },
    answerWithOption: (actor, a) => { order.push('run'); writes.push(['answerWithOption', actor, a]); return { ok: true, state: 'applied' } },
    note: (actor, ticketId, text) => { order.push('run'); writes.push(['note', actor, { ticketId, text }]); return { ok: true } },
    request: (actor, text) => { order.push('run'); writes.push(['request', actor, { text }]); return { ok: true, trigger_id: 'wb-x' } },
    ...over,
  }
  return { deps, order, audits, contexts, states, statuses, writes, cards, call: (raw: unknown, actor = 'obs') => runAssistantUser(deps, actor, raw) }
}

describe('a call', () => {
  it('is for the observer of a team only', () => {
    const f = fixture()
    expect(f.call({ command: 'help' }, 'member-1')).toMatchObject({ ok: false, code: 'not-observer' })
    expect(f.audits).toEqual([])
  })

  it('refuses a command that is missing, or arguments that are not an object', () => {
    const f = fixture()
    for (const raw of [undefined, null, 7, 'help', {}, { command: '' }, { command: '   ' }, { command: 7 }]) expect(f.call(raw), JSON.stringify(raw)).toMatchObject({ ok: false, code: 'command' })
    for (const args of [null, 7, 'x', [1]]) expect(f.call({ command: 'context', args }), JSON.stringify(args)).toMatchObject({ ok: false, code: 'args' })
    expect(f.order).toEqual([])
  })

  it('says why a command is refused, and runs and audits nothing', () => {
    const f = fixture(on(['context']))
    expect(f.call({ command: 'issue' })).toMatchObject({ ok: false, code: 'hard-forbidden', command: 'issue' })
    expect(f.call({ command: 'whatever' })).toMatchObject({ ok: false, code: 'hard-forbidden' })
    expect(f.call({ command: 'teams' })).toMatchObject({ ok: false, code: 'not-in-scope' })
    const off = fixture(null)
    expect(off.call({ command: 'context' })).toMatchObject({ ok: false, code: 'scope-disabled' })
    expect(f.order).toEqual([])
    expect(off.order).toEqual([])
  })

  it('api is built in and validates its arguments after writing the audit row', () => {
    const f = fixture(on(['api']))
    expect(f.call({ command: 'api' })).toMatchObject({ ok: false, code: 'args', command: 'api' })
    expect(f.order).toEqual(['audit'])
  })

  it('writes its audit row before the command runs, and names what was asked but not the arguments', () => {
    const f = fixture()
    expect(f.call({ command: 'context', args: { session_id: 'session-m1', view: 'turns', turns: 3 } })).toMatchObject({ ok: true })
    expect(f.order).toEqual(['audit', 'run'])
    expect(f.audits).toEqual([{ caller: 'a2a_user:team-a:obs', action: 'a2a_user.context', target: 'session-m1', argsDigest: expect.stringMatching(/^[0-9a-f]{32}$/) }])
    expect(JSON.stringify(f.audits)).not.toContain('turns')
    expect(f.contexts).toEqual([['obs', { session_id: 'session-m1', view: 'turns', turns: 3 }]])
  })

  it('digests the same call the same, whatever the key order, and a different call differently', () => {
    const f = fixture()
    f.call({ command: 'context', args: { session_id: 'a', turns: 2 } })
    f.call({ command: 'context', args: { turns: 2, session_id: 'a' } })
    f.call({ command: 'context', args: { session_id: 'a', turns: 3 } })
    expect(f.audits[0]!.argsDigest).toBe(f.audits[1]!.argsDigest)
    expect(f.audits[2]!.argsDigest).not.toBe(f.audits[0]!.argsDigest)
  })

  it('names no target unless one is plainly an id', () => {
    const f = fixture()
    f.call({ command: 'context', args: { session_id: 'x'.repeat(300) } })
    f.call({ command: 'context', args: { session_id: 'has space and \n newline' } })
    f.call({ command: 'context', args: {} })
    f.call({ command: 'context', args: { session_id: 7 } })
    expect(f.audits.map(row => row.target)).toEqual(['', '', '', ''])
  })

  it('does not run when the audit cannot be written, or throws', () => {
    for (const audit of [() => false, () => { throw new Error('disk full') }, () => undefined as never, () => 1 as never]) {
      const f = fixture(on(['context']), { audit })
      expect(f.call({ command: 'context', args: { session_id: 'm1' } })).toMatchObject({ ok: false, code: 'audit-unavailable' })
      expect(f.order).toEqual([])
    }
  })

  it('answers a command that fails with a plain refusal, after its audit', () => {
    const f = fixture(on(['context']), { context: () => { throw new Error('/Users/secret/path') } })
    const out = f.call({ command: 'context', args: { session_id: 'm1' } })
    expect(out).toMatchObject({ ok: false, code: 'failed' })
    expect(JSON.stringify(out)).not.toContain('secret')
    expect(f.audits).toHaveLength(1)
  })

  it('hands a command only the arguments it takes', () => {
    const f = fixture()
    f.call({ command: 'context', args: { session_id: 'm1', view: 'errors', turns: 2, owner: 'x', token: 'dshod_abc', extra: { deep: 1 } } })
    expect(f.contexts).toEqual([['obs', { session_id: 'm1', view: 'errors', turns: 2 }]])
  })
})

describe('help', () => {
  it('lists every command with where it stands and whether it can be called yet', () => {
    const f = fixture(on(['context', 'teams']))
    const out = f.call({ command: 'help' }) as { ok: boolean; scope: { enabled: boolean; allow: string[] }; commands: Array<{ command: string; status: string; available: boolean; cliCommand: string }> }
    expect(out.ok).toBe(true)
    expect(out.scope).toEqual({ enabled: true, allow: ['context', 'teams'] })
    expect(out.commands.map(row => row.command)).toEqual(USER_COMMAND_SPECS.map(spec => spec.command))
    const by = new Map(out.commands.map(row => [row.command, row]))
    expect(by.get('context')).toMatchObject({ status: 'allowed', available: true, cliCommand: 'not-in-cli' })
    expect(by.get('teams')).toMatchObject({ status: 'allowed', available: true })
    expect(by.get('decide')).toMatchObject({ status: 'not-in-scope', available: true })
    expect(by.get('session prompt')).toMatchObject({ status: 'not-in-scope', available: true })
    expect(by.get('session read')).toMatchObject({ status: 'not-in-scope', available: true })
    expect(by.get('api')).toMatchObject({ status: 'not-in-scope', available: true })
    expect(by.get('state')).toMatchObject({ status: 'not-in-scope' })
    expect(by.get('issue')).toMatchObject({ status: 'hard-forbidden', available: false })
    expect(by.get('help')).toMatchObject({ status: 'allowed', available: true })
  })

  it('works with the scope off, saying everything is off, and is audited', () => {
    const f = fixture(null)
    const out = f.call({ command: 'help' }) as { scope: object; commands: Array<{ command: string; status: string }> }
    expect(out.scope).toEqual({ enabled: false, allow: [] })
    expect(new Set(out.commands.filter(row => row.command !== 'help' && !USER_COMMAND_SPECS.find(spec => spec.command === row.command && spec.category === 'admin-forbidden')).map(row => row.status))).toEqual(new Set(['scope-disabled']))
    expect(f.audits.map(row => row.action)).toEqual(['a2a_user.help'])
  })
})

describe('the read commands', () => {
  const all = ['teams', 'state', 'decisions', 'sessions', 'request status']

  it('are open to the observer when the scope lists them, and audited before they run', () => {
    const f = fixture(on(all))
    for (const command of all) {
      f.order.length = 0
      const out = f.call({ command, args: command === 'request status' ? { trigger_id: 'wb-12345678-1234-1234-1234-123456789012' } : {} })
      expect(out, command).toMatchObject({ ok: true, command })
      expect(f.order, command).toEqual(['audit', 'run'])
    }
    expect(f.audits.map(row => row.action)).toEqual(all.map(command => `a2a_user.${command}`))
  })

  it('are refused when the scope does not list them', () => {
    const f = fixture(on(['context']))
    for (const command of all) expect(f.call({ command }), command).toMatchObject({ ok: false, code: 'not-in-scope' })
    expect(f.order).toEqual([])
  })

  it('teams answers with this team\'s one entry', () => {
    const f = fixture(on(['teams']))
    expect(f.call({ command: 'teams' })).toEqual({ ok: true, command: 'teams', teams: [{ id: 'team-a' }] })
  })

  it('state takes the health and the open tickets unless told otherwise, and only sections that describe the work', () => {
    const f = fixture(on(['state']))
    f.call({ command: 'state' })
    f.call({ command: 'state', args: { only: ['threads', 'tickets', 'tickets'], summaryMax: 200 } })
    expect(f.states).toEqual([{ only: ['health', 'tickets'], summaryMax: ASSISTANT_SUMMARY.default }, { only: ['threads', 'tickets'], summaryMax: 200 }])
    expect(f.call({ command: 'state' })).toMatchObject({ ok: true, openOnly: true })
  })

  it('state refuses a section that describes the host rather than the work, and a bad size', () => {
    const f = fixture(on(['state']))
    f.order.length = 0
    for (const section of ['settings', 'credentialAudit', 'mcp', 'ygl', 'a2a', 'canvases', 'settingsHistory', 'memberTools', 'storeMeter', 'originClaim', 'refusals', 'error', 'nope', '']) {
      expect(f.call({ command: 'state', args: { only: [section] } }), section).toMatchObject({ ok: false, code: 'args' })
      expect(f.call({ command: 'state', args: { only: ['tickets', section] } }), section).toMatchObject({ ok: false, code: 'args' })
    }
    for (const only of ['tickets', [], {}, 7, [7], [['tickets']]]) expect(f.call({ command: 'state', args: { only } }), JSON.stringify(only)).toMatchObject({ ok: false, code: 'args' })
    for (const summaryMax of [0, 19, 2001, 20_000, ASSISTANT_SUMMARY.max + 1, 1.5, '200', null, Number.NaN]) expect(f.call({ command: 'state', args: { summaryMax } }), String(summaryMax)).toMatchObject({ ok: false, code: 'args' })
    expect(f.states).toEqual([])
    expect([...ASSISTANT_STATE_SECTIONS]).toEqual(['health', 'threads', 'tickets'])
  })

  it('state never asks for ended work', () => {
    const f = fixture(on(['state']))
    expect(f.call({ command: 'state', args: { open: false, openOnly: false } })).toMatchObject({ ok: true, openOnly: true })
    expect(f.states).toEqual([{ only: ['health', 'tickets'], summaryMax: ASSISTANT_SUMMARY.default }])
  })

  it('decisions returns the waiting cards up to a limit and says how many there were', () => {
    const f = fixture(on(['decisions']))
    for (let i = 0; i < ASSISTANT_DECISIONS_MAX + 7; i++) f.cards.push({ id: `c${i}` })
    const out = f.call({ command: 'decisions' }) as { count: number; decisions: unknown[] }
    expect(out.count).toBe(ASSISTANT_DECISIONS_MAX + 7)
    expect(out.decisions).toHaveLength(ASSISTANT_DECISIONS_MAX)
    expect(out.decisions[0]).toEqual({ id: 'c0' })
  })

  it('decisions cuts a long card to a size, and the whole answer stays within the limit whatever the team holds', () => {
    const f = fixture(on(['decisions']))
    const long = 'x'.repeat(5000)
    for (let i = 0; i < 400; i++) f.cards.push({ id: `c${i}`, at: `2026-12-09T10:${String(i % 60).padStart(2, '0')}:00.000Z`, question: long, reason: long, options: Array.from({ length: 30 }, () => long), recommended: long })
    const out = f.call({ command: 'decisions' }) as { count: number; truncated: boolean; decisions: Array<{ question: string; reason: string; options: string[] }> }
    expect(out.count).toBe(400)
    expect(out.truncated).toBe(true)
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(ASSISTANT_ANSWER_BYTES)
    expect(out.decisions.length).toBeGreaterThan(0)
    for (const card of out.decisions) {
      expect(card.question.length).toBeLessThanOrEqual(ASSISTANT_TEXT_MAX)
      expect(card.reason.length).toBeLessThanOrEqual(ASSISTANT_TEXT_MAX)
      expect(card.options.length).toBeLessThanOrEqual(12)
      expect(card.options.every(option => option.length <= ASSISTANT_TEXT_MAX)).toBe(true)
    }
    const small = fixture(on(['decisions'])); small.cards.push({ id: 'only', question: 'short' })
    expect(small.call({ command: 'decisions' })).toMatchObject({ count: 1, truncated: false, decisions: [{ id: 'only', question: 'short' }] })
  })

  it('state is bounded: rows newest first up to a count, text cut, the whole within a size, and it does not grow with the team', () => {
    const big = (n: number) => {
      const long = 'y'.repeat(4000)
      const tickets = Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: long, updatedAt: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 60_000).toISOString(), attention: { question: long },
        latestAssignment: { report: { summary: long } } }))
      const threads = Array.from({ length: n }, (_, i) => ({ key: `k${i}`, ref: { source: 'workbench', id: `w${i}` }, createdAt: '2026-12-09T00:00:00.000Z', lastAt: null, subscriptions: [`t${i}`], evaluating: null, pending: [`p${i}`],
        triggers: [{ id: `p${i}`, actor: { id: 'someone-private' }, at: '2026-12-09T01:00:00.000Z', text: long }], decisions: [{ id: `d${i}`, mandate: long, reason: long }], replies: [{ message: { body: long } }] }))
      return fixture(on(['state']), { stateView: () => ({ health: [{ code: 'x', detail: long }], tickets, threads }) })
    }
    const sizes: number[] = []
    for (const n of [60, 400, 4000]) {
      const out = big(n).call({ command: 'state', args: { only: ['health', 'threads', 'tickets'], summaryMax: 2000 } }) as Record<string, any>
      const size = JSON.stringify(out).length
      sizes.push(size)
      expect(size, `n=${n}`).toBeLessThanOrEqual(ASSISTANT_ANSWER_BYTES)
      expect(out.counts).toEqual({ health: 1, tickets: n, threads: n })
      expect(out.truncated).toEqual(expect.arrayContaining(['tickets', 'threads']))
      expect(out.tickets.length).toBeLessThanOrEqual(ASSISTANT_STATE_ROWS)
      expect(out.tickets[0].id, 'newest first').toBe(`t${n - 1}`)
      expect(out.tickets.every((row: any) => row.title.length <= 2000 && row.attention.question.length <= 2000)).toBe(true)
      expect(JSON.stringify(out.threads)).not.toContain('someone-private')
      expect(JSON.stringify(out.threads)).not.toContain('mandate')
      expect(out.threads[0]).toMatchObject({ pendingCount: 1, triggerCount: 1, decisionCount: 1, replyCount: 1 })
    }
    expect(sizes[2]!).toBeLessThanOrEqual(sizes[1]! * 1.01)
    const text = (big(60).call({ command: 'state', args: { only: ['threads'] } }) as Record<string, any>).threads[0].latestRequest.text as string
    expect(text.length).toBeLessThanOrEqual(ASSISTANT_SUMMARY.default)
  })

  it('state says when nothing was cut', () => {
    const f = fixture(on(['state']), { stateView: () => ({ tickets: [{ id: 'a', updatedAt: '2026-12-09T01:00:00.000Z' }, { id: 'b', updatedAt: '2026-12-09T02:00:00.000Z' }] }) })
    expect(f.call({ command: 'state', args: { only: ['tickets'] } })).toMatchObject({ ok: true, counts: { tickets: 2 }, truncated: [], tickets: [{ id: 'b' }, { id: 'a' }] })
  })

  it('sessions returns the team\'s seats as the host gave them', () => {
    const f = fixture(on(['sessions']))
    expect(f.call({ command: 'sessions' })).toEqual({ ok: true, command: 'sessions', teamId: 'team-a', members: [] })
  })

  it('request status needs the id a request returned, names it in the audit, and passes it through', () => {
    const f = fixture(on(['request status']))
    const id = 'wb-12345678-1234-1234-1234-123456789012'
    for (const args of [{}, { trigger_id: 7 }, { trigger_id: null }, { trigger_id: ['x'] }, { trigger: id }]) expect(f.call({ command: 'request status', args }), JSON.stringify(args)).toMatchObject({ ok: false, code: 'args' })
    expect(f.order).toEqual(['audit', 'audit', 'audit', 'audit', 'audit'])
    expect(f.statuses).toEqual([])
    expect(f.call({ command: 'request status', args: { trigger_id: id } })).toMatchObject({ ok: true, command: 'request status', triggerId: id, status: 'pending' })
    expect(f.statuses).toEqual([id])
    expect(f.audits.at(-1)).toMatchObject({ action: 'a2a_user.request status', target: id })
  })

  it('what they return is swept like everything else', () => {
    const f = fixture(on(['sessions', 'decisions']), { membersView: () => ({ members: [{ name: 'a', token: 'x', note: 'Bearer abcdefghijkl' }] }), decisionView: () => [{ id: 'c1', reason: 'see dshod_AbC123' }] })
    expect(f.call({ command: 'sessions' })).toEqual({ ok: true, command: 'sessions', members: [{ name: 'a', note: '<redacted>' }] })
    expect(f.call({ command: 'decisions' })).toMatchObject({ decisions: [{ id: 'c1', reason: 'see <redacted>' }] })
  })
})

describe('the write commands', () => {
  const id = { card_id: 'card-1', generation: 'g-1', option: 'o1', reason: 'because' }

  it('decide hands the card, its generation, the option and the reason to the decision gate, after its audit, and names the card', () => {
    const f = fixture(on(['decide']))
    expect(f.call({ command: 'decide', args: id })).toEqual({ ok: true, command: 'decide', state: 'applied' })
    expect(f.order).toEqual(['audit', 'run'])
    expect(f.writes).toEqual([['decide', 'obs', id]])
    expect(f.audits[0]).toMatchObject({ action: 'a2a_user.decide', target: 'card-1' })
    expect(JSON.stringify(f.audits)).not.toContain('because')
  })

  it('decide needs all four, as text', () => {
    const f = fixture(on(['decide']))
    for (const gone of ['card_id', 'generation', 'option', 'reason']) {
      expect(f.call({ command: 'decide', args: { ...id, [gone]: undefined } }), gone).toMatchObject({ ok: false, code: 'args' })
      expect(f.call({ command: 'decide', args: { ...id, [gone]: '  ' } }), gone).toMatchObject({ ok: false, code: 'args' })
      expect(f.call({ command: 'decide', args: { ...id, [gone]: 7 } }), gone).toMatchObject({ ok: false, code: 'args' })
    }
    expect(f.writes).toEqual([])
  })

  it('answer with text only is a note on the ticket', () => {
    const f = fixture(on(['answer']))
    expect(f.call({ command: 'answer', args: { ticket_id: 't-1', text: 'a note' } })).toEqual({ ok: true, command: 'answer' })
    expect(f.audits[0]).toMatchObject({ action: 'a2a_user.answer', target: 't-1' })
    expect(f.call({ command: 'answer', args: { ticket_id: ' t-2 ', text: 'again' } })).toEqual({ ok: true, command: 'answer' })
    expect(f.writes).toEqual([['note', 'obs', { ticketId: 't-1', text: 'a note' }], ['note', 'obs', { ticketId: 't-2', text: 'again' }]])
    for (const args of [{}, { ticket_id: 't-1' }, { ticket_id: 't-1', text: ' ' }, { ticket_id: 7, text: 'x' }, { ticket_id: '', text: 'x' }]) expect(f.call({ command: 'answer', args }), JSON.stringify(args)).toMatchObject({ ok: false, code: 'args' })
    expect(f.writes).toHaveLength(2)
  })

  it('answer with an option needs decide in the scope as well: answer alone leaves a note and nothing more', () => {
    const only = fixture(on(['answer']))
    const full = { ticket_id: 't-1', card_id: 'card-1', generation: 'g-1', option: 'o1', text: 'because' }
    expect(only.call({ command: 'answer', args: full })).toMatchObject({ ok: false, code: 'not-in-scope', command: 'answer' })
    expect(only.writes).toEqual([])
    // The note path is still open to it, and the decision path opens with decide.
    expect(only.call({ command: 'answer', args: { ticket_id: 't-1', text: 'a note' } })).toMatchObject({ ok: true })
    expect(only.writes.map(row => row[0])).toEqual(['note'])
    const both = fixture(on(['answer', 'decide']))
    expect(both.call({ command: 'answer', args: full })).toMatchObject({ ok: true, state: 'applied' })
    expect(both.writes.map(row => row[0])).toEqual(['answerWithOption'])
    const decideOnly = fixture(on(['decide']))
    expect(decideOnly.call({ command: 'answer', args: full })).toMatchObject({ ok: false, code: 'not-in-scope' })
  })

  it('answer with an option is a decision: it needs the card, its generation, the option and the text as the reason, and never becomes a note', () => {
    const f = fixture(on(['answer', 'decide']))
    const full = { ticket_id: 't-1', card_id: 'card-1', generation: 'g-1', option: 'o1', text: 'because' }
    expect(f.call({ command: 'answer', args: full })).toEqual({ ok: true, command: 'answer', state: 'applied' })
    expect(f.writes).toEqual([['answerWithOption', 'obs', { ticket_id: 't-1', card_id: 'card-1', generation: 'g-1', option: 'o1', reason: 'because' }]])
    for (const gone of ['card_id', 'generation', 'option', 'text']) {
      expect(f.call({ command: 'answer', args: { ...full, [gone]: undefined } }), gone).toMatchObject({ ok: false, code: 'args' })
    }
    expect(f.call({ command: 'answer', args: { ticket_id: 't-1', option: 'o1', text: 'x' } })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ command: 'answer', args: { ticket_id: 't-1', generation: 'g', text: 'x' } })).toMatchObject({ ok: false, code: 'args' })
    expect(f.writes.map(row => row[0])).toEqual(['answerWithOption'])
  })

  it('request files the text in the assistant\'s name', () => {
    const f = fixture(on(['request']))
    expect(f.call({ command: 'request', args: { text: 'fix the thing' } })).toEqual({ ok: true, command: 'request', trigger_id: 'wb-x' })
    expect(f.writes).toEqual([['request', 'obs', { text: 'fix the thing' }]])
    for (const args of [{}, { text: '' }, { text: '  ' }, { text: 7 }]) expect(f.call({ command: 'request', args }), JSON.stringify(args)).toMatchObject({ ok: false, code: 'args' })
    expect(f.writes).toHaveLength(1)
  })

  it('none of them runs unless the scope lists it, or without its audit', () => {
    const f = fixture(on(['context']))
    for (const command of ['decide', 'answer', 'request']) expect(f.call({ command, args: { ...id, text: 'x', ticket_id: 't' } }), command).toMatchObject({ ok: false, code: 'not-in-scope' })
    const refused = fixture(on(['decide', 'answer', 'request']), { audit: () => false })
    for (const command of ['decide', 'answer', 'request']) expect(refused.call({ command, args: { ...id, text: 'x', ticket_id: 't' } }), command).toMatchObject({ ok: false, code: 'audit-unavailable' })
    expect(f.writes).toEqual([]); expect(refused.writes).toEqual([])
  })

  it('what they return is swept like everything else', () => {
    const f = fixture(on(['decide']), { decide: () => ({ ok: true, token: 'x', text: 'Bearer abcdefghijkl' }) })
    expect(f.call({ command: 'decide', args: id })).toEqual({ ok: true, command: 'decide', text: '<redacted>' })
  })
})

describe('what comes back', () => {
  it('is swept of fields named like a credential and of values shaped like one', () => {
    const dirty = { ok: true, token: 'x', Secret: 'x', nested: { 'x-dsh-owner-delegate': 'y', cookie: 'z', apiKey: 'k', api_key: 'k', password: 'p', Authorization: 'a', fine: 'keep', deeper: [{ credential: 'c', text: 'see dshod_AbC-123_x and Bearer abcdefgh12345678 here' }] } }
    const clean = sweep(dirty) as { nested: { fine: string; deeper: Array<{ text: string }> } }
    expect(JSON.stringify(clean)).not.toMatch(/dshod_|Bearer abcdefgh|"token"|"cookie"|apiKey|api_key|password|Authorization|credential"|Secret/)
    expect(clean.nested.fine).toBe('keep')
    expect(clean.nested.deeper[0]!.text).toBe('see <redacted> and <redacted> here')
  })

  it('stops at a depth, so a cycle or a deep value cannot run it away', () => {
    let deep: Record<string, unknown> = { v: 1 }
    for (let n = 0; n < 40; n++) deep = { inner: deep }
    expect(JSON.stringify(sweep(deep))).toContain('[too deep]')
  })

  it('is applied to what a command returns', () => {
    const f = fixture(on(['context']), { context: () => ({ ok: true, token: 'x', text: 'dshod_AbC123' }) })
    const out = f.call({ command: 'context', args: { session_id: 'm1' } })
    expect(out).toEqual({ ok: true, text: '<redacted>' })
  })
})

const r = 'session-router', m = 'session-member', o = 'session-observer'
function host(opts: { audit?: (row: AssistantUserAudit) => boolean; sessionTurns?: (id: string) => undefined; state?: object; local?: string[]; extra?: object } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'assistant-user-'))
  if (opts.state !== undefined) { mkdirSync(join(home, 'superagent'), { recursive: true }); writeFileSync(join(home, 'superagent', 'state.json'), JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets: [], decisions: [], outbox: [], ...opts.state })) }
  const audits: AssistantUserAudit[] = []
  const presetOf = (id: string) => id === r ? 'superagent-router' : id === o ? 'superagent-observer' : id === 'session-assistant' ? 'personal-assistant' : 'superagent-member'
  const h = new SuperagentHost({ home, canvasTeam: () => ({ local: opts.local ?? [r, m, o], remote: [] }), logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true,
    interval: () => () => undefined, sessionName: (id: string) => id, now: () => T, presetOf, decisionTeamId: 'team-id',
    assistantUserAudit: opts.audit ?? ((row: AssistantUserAudit) => { audits.push(row); return true }), ...opts.extra } as never)
  const save = (settings: object) => h.saveSettings({ canvas: 'team', router: r, ...settings }, () => true, presetOf)
  return { h, home, audits, save }
}

describe('on a host', () => {
  it('is offered to the observer only while the owner\'s scope is on', async () => {
    const { h, save } = host()
    try {
      expect(save({})).toMatchObject({ ok: true })
      for (const id of [r, m, o]) expect(h.assistantUserOffered(id), id).toBe(false)
      expect(save({ assistantScope: { enabled: true, allow: ['context'] } })).toMatchObject({ ok: true })
      expect(h.assistantUserOffered(o)).toBe(true)
      for (const id of [r, m, 'session-elsewhere']) expect(h.assistantUserOffered(id), id).toBe(false)
      expect(save({ assistantScope: { enabled: false, allow: ['context'] } })).toMatchObject({ ok: true })
      expect(h.assistantUserOffered(o)).toBe(false)
    } finally { await h.stop() }
  })

  it('runs help and context for the observer, with the audit row naming the team and the session', async () => {
    const { h, save, audits } = host()
    try {
      expect(save({ assistantScope: { enabled: true, allow: ['context'] } })).toMatchObject({ ok: true })
      expect(h.assistantUser(o, { command: 'help' })).toMatchObject({ ok: true, command: 'help', scope: { enabled: true, allow: ['context'] } })
      expect(h.assistantUser(o, { command: 'context', args: { session_id: m } })).toMatchObject({ ok: true, session: m, view: 'summary' })
      expect(h.assistantUser(o, { command: 'context', args: { session_id: 'session-elsewhere' } })).toMatchObject({ ok: false, code: 'not-team' })
      expect(audits.map(row => row.caller)).toEqual([`a2a_user:team-id:${o}`, `a2a_user:team-id:${o}`, `a2a_user:team-id:${o}`])
      expect(audits.map(row => [row.action, row.target])).toEqual([['a2a_user.help', ''], ['a2a_user.context', m], ['a2a_user.context', 'session-elsewhere']])
      expect(h.assistantUser(m, { command: 'help' })).toMatchObject({ ok: false, code: 'not-observer' })
      expect(h.assistantUser(r, { command: 'help' })).toMatchObject({ ok: false, code: 'not-observer' })
    } finally { await h.stop() }
  })

  it('refuses everything when the host has no audit to write to', async () => {
    const { h, save } = host({ audit: () => false })
    try {
      expect(save({ assistantScope: { enabled: true, allow: ['context'] } })).toMatchObject({ ok: true })
      expect(h.assistantUser(o, { command: 'help' })).toMatchObject({ ok: false, code: 'audit-unavailable' })
      expect(h.assistantUser(o, { command: 'context', args: { session_id: m } })).toMatchObject({ ok: false, code: 'audit-unavailable' })
    } finally { await h.stop() }
  })

  it('a host with no audit dependency at all refuses too', async () => {
    const home = mkdtempSync(join(tmpdir(), 'assistant-user-'))
    const presetOf = (id: string) => id === r ? 'superagent-router' : id === o ? 'superagent-observer' : 'superagent-member'
    const h = new SuperagentHost({ home, canvasTeam: () => ({ local: [r, m, o], remote: [] }), logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true, interval: () => () => undefined,
      sessionName: (id: string) => id, now: () => T, presetOf } as never)
    try {
      expect(h.saveSettings({ canvas: 'team', router: r, assistantScope: { enabled: true, allow: ['context'] } }, () => true, presetOf)).toMatchObject({ ok: true })
      expect(h.assistantUser(o, { command: 'help' })).toMatchObject({ ok: false, code: 'audit-unavailable' })
    } finally { await h.stop() }
  })
})

describe('the read commands on a host', () => {
  const all = ['teams', 'state', 'decisions', 'sessions', 'request status']
  const at = '2026-12-09T09:00:00.000Z'
  const ticket = (id: string, over: object = {}) => ({ id, title: `title ${id}`, mandate: { scope: 'SECRET-MANDATE' }, channels: [{ source: 'a2a', address: { task: 'remote-address-1' } }], origin: { triggerId: 'wb-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', triggerIds: [] },
    assignments: [], inputs: [{ kind: 'text', body: 'SECRET-INPUT' }], undelivered: [], createdAt: at, updatedAt: at, ...over })
  const seeded = { tickets: [ticket('t-open'), ticket('t-ended', { ended: { at, by: 'executor', outcome: 'completed' } })],
    triggers: [{ id: 'wb-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', source: 'workbench', threads: [{ source: 'workbench', id: 'wb-thread' }], at, text: 'hello' }] }
  const open = (extra: object = {}) => ({ assistantScope: { enabled: true, allow: all }, ...extra })

  it('teams and sessions name this team and its seats, and leave a personal assistant out', async () => {
    const { h, save } = host({ local: [r, m, o, 'session-assistant'] })
    try {
      expect(save(open({ profiles: { [m]: { role: 'SECRET-ROLE-TEXT', rules: [] } } }))).toMatchObject({ ok: true })
      const teams = h.assistantUser(o, { command: 'teams' }) as { teams: Array<Record<string, unknown>> }
      expect(teams.teams).toHaveLength(1)
      expect(teams.teams[0]).toMatchObject({ router: r, paused: false, openTickets: 0, waitingCards: 0, seats: { router: 1, observers: 1, members: 1 } })
      const sessions = h.assistantUser(o, { command: 'sessions' }) as { members: Array<Record<string, unknown>> }
      expect(sessions.members.map(row => row.sessionId).sort()).toEqual([m, o, r].sort())
      expect(JSON.stringify(sessions)).not.toContain('session-assistant')
      expect(JSON.stringify(sessions)).not.toContain('SECRET-ROLE-TEXT')
      expect(h.membersView().members.find(row => row.sessionId === m)?.tip, 'the fixture really has a tip to leak').toContain('SECRET-ROLE-TEXT')
      for (const row of sessions.members) expect(Object.keys(row).every(key => ['sessionId', 'name', 'seatId', 'role', 'loaded', 'remote', 'repo'].includes(key))).toBe(true)
    } finally { await h.stop() }
  })

  it('state gives the open tickets compactly, and nothing from the host\'s own setup', async () => {
    const { h, save } = host({ state: seeded })
    try {
      expect(save(open())).toMatchObject({ ok: true })
      const out = h.assistantUser(o, { command: 'state', args: { only: ['health', 'tickets', 'threads'] } }) as Record<string, unknown>
      expect(out).toMatchObject({ ok: true, openOnly: true })
      expect((out.tickets as Array<{ id: string }>).map(row => row.id)).toEqual(['t-open'])
      const text = JSON.stringify(out)
      for (const leak of ['SECRET-MANDATE', 'SECRET-INPUT', 'remote-address-1', 't-ended']) expect(text, leak).not.toContain(leak)
      for (const section of ['settings', 'credentialAudit', 'mcp', 'a2a', 'ygl', 'canvases', 'settingsHistory']) expect(out, section).not.toHaveProperty(section)
      expect(h.assistantUser(o, { command: 'state', args: { only: ['settings'] } })).toMatchObject({ ok: false, code: 'args' })
      expect(h.assistantUser(o, { command: 'teams' })).toMatchObject({ teams: [{ openTickets: 1 }] })
    } finally { await h.stop() }
  })

  it('state on a host with hundreds of open tickets and threads stays within the limit, and the limit does not grow with them', async () => {
    const long = 'z'.repeat(3000)
    const big = (n: number) => ({ tickets: Array.from({ length: n }, (_, i) => ticket(`t${i}`, { title: long, updatedAt: `2026-12-09T09:${String(i % 60).padStart(2, '0')}:00.000Z`, assignments: [{ id: `a${i}`, state: 'running', createdAt: at, report: { state: 'working', summary: long, at } }] })),
      threads: Array.from({ length: n }, (_, i) => ({ key: `k${i}`, ref: { source: 'workbench', id: `w${i}` }, createdAt: at, lastAt: at, subscriptions: [`t${i}`], evaluating: null, pending: [`wb-${i}`] })),
      triggers: Array.from({ length: n }, (_, i) => ({ id: `wb-${i}`, source: 'workbench', threads: [{ source: 'workbench', id: `w${i}` }], at, text: long })) })
    const sizes: number[] = []
    for (const n of [120, 480]) {
      const { h, save } = host({ state: big(n) })
      try {
        expect(save(open())).toMatchObject({ ok: true })
        for (const only of [undefined, ['threads'], ['health', 'threads', 'tickets']]) {
          const out = h.assistantUser(o, { command: 'state', ...(only !== undefined ? { args: { only } } : {}) }) as Record<string, any>
          expect(out.ok, JSON.stringify(only)).toBe(true)
          const size = JSON.stringify(out).length
          expect(size, `n=${n} ${JSON.stringify(only)}`).toBeLessThanOrEqual(ASSISTANT_ANSWER_BYTES)
          expect(out.truncated.length, `n=${n} ${JSON.stringify(only)}`).toBeGreaterThan(0)
          if (only === undefined) { sizes.push(size); expect(out.counts.tickets).toBe(n) }
        }
      } finally { await h.stop() }
    }
    expect(sizes[1]!).toBeLessThanOrEqual(sizes[0]! * 1.01)
  })

  it('the health the assistant reads does not write the ledger mark the owner\'s read does', async () => {
    const { h, save } = host({ extra: { sessionLoaded: () => true, outboundStanding: () => 'archived' } })
    try {
      expect(save(open())).toMatchObject({ ok: true })
      const marked: string[] = []
      const inner = h as unknown as { outbound: { unsettledProblems: () => unknown[]; setLedgerClosed: (card: string, closed: unknown) => void } }
      inner.outbound.unsettledProblems = () => [{ task: 'task-1', card: 'card-1', ticketId: 't', last: {}, ledgerClosed: undefined }]
      inner.outbound.setLedgerClosed = (card: string) => { marked.push(card) }
      h.state({ only: ['health'] }, { readOnlyHealth: true })
      h.assistantUser(o, { command: 'state', args: { only: ['health'] } })
      expect(marked, 'the assistant\'s read writes nothing').toEqual([])
      h.state({ only: ['health'] })
      expect(marked, 'the owner\'s read still records it (so this check can see a write)').toEqual(['card-1'])
    } finally { await h.stop() }
  })

  it('decisions lists the waiting cards as plain fields', async () => {
    const { h, save } = host()
    try {
      expect(save(open())).toMatchObject({ ok: true })
      const made = h.decisions.propose({ source: 'health', by: 'health:test', question: 'Is this fine?', reason: 'because', spec: { level: 'P2', options: ['yes', 'no'], recommended: 'yes' } })
      expect(made.ok).toBe(true)
      const out = h.assistantUser(o, { command: 'decisions' }) as { count: number; decisions: Array<Record<string, unknown>> }
      expect(out.count).toBe(1)
      expect(out.decisions[0]).toMatchObject({ id: (made as { id: string }).id, source: 'health', level: 'P2', question: 'Is this fine?', options: ['yes', 'no'], recommended: 'yes' })
      expect(Object.keys(out.decisions[0]!).every(key => ['id', 'source', 'level', 'question', 'reason', 'options', 'recommended', 'at', 'title', 'ticketId', 'relatedTicketId'].includes(key))).toBe(true)
      expect(h.assistantUser(o, { command: 'teams' })).toMatchObject({ teams: [{ waitingCards: 1 }] })
    } finally { await h.stop() }
  })

  it('request status reads this team\'s trigger, and refuses an id that is not one', async () => {
    const { h, save } = host({ state: seeded })
    try {
      expect(save(open())).toMatchObject({ ok: true })
      expect(h.assistantUser(o, { command: 'request status', args: { trigger_id: 'wb-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } })).toMatchObject({ ok: true, status: 'ticketed', tickets: expect.arrayContaining([expect.objectContaining({ id: 't-open' }), expect.objectContaining({ id: 't-ended' })]) })
      expect(h.assistantUser(o, { command: 'request status', args: { trigger_id: 'wb-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' } })).toMatchObject({ ok: false, code: 'unknown' })
      expect(h.assistantUser(o, { command: 'request status', args: { trigger_id: 'not-an-id' } })).toMatchObject({ ok: false, code: 'trigger' })
    } finally { await h.stop() }
  })

  it('every one of them is closed to a member and to the router, and to everyone while the scope is off', async () => {
    const { h, save } = host({ state: seeded })
    try {
      expect(save(open())).toMatchObject({ ok: true })
      for (const who of [m, r, 'session-elsewhere']) for (const command of all) expect(h.assistantUser(who, { command }), `${who} ${command}`).toMatchObject({ ok: false, code: 'not-observer' })
      expect(save({ assistantScope: { enabled: false, allow: all } })).toMatchObject({ ok: true })
      for (const command of all) expect(h.assistantUser(o, { command }), command).toMatchObject({ ok: false, code: 'scope-disabled' })
    } finally { await h.stop() }
  })
})

async function withTools<T>(h: SuperagentHost, use: (run: (who: string, args: object) => Promise<{ isError?: boolean; value: unknown }>) => Promise<T>): Promise<T> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => h) } })
  const run = (who: string, args: object) => ctx.tools.execute({ callId: 'c' as never, name: 'a2a_user', arguments: args, agent: { id: who } as never, signal: new AbortController().signal }) as Promise<{ isError?: boolean; value: unknown }>
  return await use(run)
}

describe('the tool', () => {
  it('answers the observer when the scope is on, and "not-granted" to everyone else and when it is off', async () => {
    const { h, save } = host()
    try {
      expect(save({})).toMatchObject({ ok: true })
      await withTools(h, async run => {
        expect((await run(o, { command: 'help' })).value).toMatchObject({ ok: false, code: 'not-granted' })
        expect(save({ assistantScope: { enabled: true, allow: ['context'] } })).toMatchObject({ ok: true })
        const out = await run(o, { command: 'help' })
        expect(out.isError).toBeFalsy()
        expect(out.value).toMatchObject({ ok: true, command: 'help' })
        expect((await run(o, { command: 'context', args: { session_id: m } })).value).toMatchObject({ ok: true, view: 'summary' })
        expect((await run(o, { command: 'issue' })).value).toMatchObject({ ok: false, code: 'hard-forbidden' })
        for (const who of [m, r, 'session-elsewhere']) expect((await run(who, { command: 'help' })).value, who).toMatchObject({ ok: false, code: 'not-granted' })
      })
    } finally { await h.stop() }
  })
})

describe('who the role gate offers it to', () => {
  const tool = (name: string) => defineTool({ name, description: name, parameters: {}, output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: name }] }, execute: async () => ({}) })
  async function seat(role: 'member' | 'observer' | 'router', offered: () => boolean) {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    for (const name of ['a2a_ticket_read', 'superagent_route', ASSISTANT_USER_TOOL]) ctx.tools.register(tool(name))
    const presetKey = {}
    createScope(ctx, presetKey)
    const agent = { id: 'session-x' } as { id: string; ctx?: Context }
    const scope = createScope(ctx, agent, { parent: presetKey })
    agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
    const roles = new RoleTools({ roleOf: id => id === 'session-x' ? role : undefined, assistantUserOf: () => offered(), agentOf: id => id === 'session-x' ? agent as unknown as RoleAgent : undefined, logger: { warn: () => {} } })
    return { ctx, agent: agent as unknown as RoleAgent & { ctx: Context }, key: agent as object, roles }
  }

  it('shows it to an observer while the scope is on, and takes it away when the scope goes off', async () => {
    let scopeOn = true
    const s = await seat('observer', () => scopeOn)
    s.roles.sync(s.agent)
    expect(s.ctx.tools.get(ASSISTANT_USER_TOOL, s.key)).toBeDefined()
    expect(s.roles.guard(ASSISTANT_USER_TOOL, s.agent)).toBeUndefined()
    scopeOn = false
    s.roles.sync(s.agent)
    expect(s.ctx.tools.get(ASSISTANT_USER_TOOL, s.key)).toBeUndefined()
    expect(s.roles.guard(ASSISTANT_USER_TOOL, s.agent)).toContain('not-granted')
    expect(s.ctx.tools.get('a2a_ticket_read', s.key)).toBeDefined()
  })

  it('does not let a subagent of the observer call it, though the observer itself may', async () => {
    const s = await seat('observer', () => true)
    const subagent = { id: 'sub-1', session: { header: { parentSession: 'session-x' } } } as unknown as RoleAgent
    expect(s.roles.guard(ASSISTANT_USER_TOOL, s.agent)).toBeUndefined()
    expect(s.roles.guard(ASSISTANT_USER_TOOL, subagent)).toContain('not-granted')
  })

  it('never shows it to a member or the router, whatever the scope says', async () => {
    for (const role of ['member', 'router'] as const) {
      const s = await seat(role, () => true)
      s.roles.sync(s.agent)
      expect(s.ctx.tools.get(ASSISTANT_USER_TOOL, s.key), role).toBeUndefined()
      expect(s.roles.guard(ASSISTANT_USER_TOOL, s.agent), role).toContain('not-granted')
    }
  })
})
