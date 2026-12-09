// @vitest-environment node
/** #931 R2b: the a2a_user tool — the gates, the audit that comes first, the sweep, the commands, and who is offered it. */
import { existsSync, readFileSync } from 'node:fs'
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
import { runAssistantUser, scopeActive, sweep, userCommandStatus, type AssistantUserAudit, type AssistantUserDeps } from '../../src/superagent/host/assistant-user.ts'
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
  const deps: AssistantUserDeps = {
    observerTeam: id => id === 'obs' ? 'team-a' : undefined,
    scope: () => scope ?? undefined,
    audit: row => { order.push('audit'); audits.push(row); return true },
    context: (actor, args) => { order.push('run'); contexts.push([actor, args]); return { ok: true, session: 'm1', view: 'summary' } },
    ...over,
  }
  return { deps, order, audits, contexts, call: (raw: unknown, actor = 'obs') => runAssistantUser(deps, actor, raw) }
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

  it('a command the scope allows but a2a_user does not have yet is not available', () => {
    const f = fixture(on(['teams', 'decide', 'api']))
    for (const command of ['teams', 'decide', 'api']) expect(f.call({ command }), command).toMatchObject({ ok: false, code: 'not-available' })
    expect(f.order).toEqual([])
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
    expect(by.get('teams')).toMatchObject({ status: 'allowed', available: false })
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
function host(opts: { audit?: (row: AssistantUserAudit) => boolean; sessionTurns?: (id: string) => undefined } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'assistant-user-'))
  const audits: AssistantUserAudit[] = []
  const presetOf = (id: string) => id === r ? 'superagent-router' : id === o ? 'superagent-observer' : 'superagent-member'
  const h = new SuperagentHost({ home, canvasTeam: () => ({ local: [r, m, o], remote: [] }), logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true,
    interval: () => () => undefined, sessionName: (id: string) => id, now: () => T, presetOf, decisionTeamId: 'team-id',
    assistantUserAudit: opts.audit ?? ((row: AssistantUserAudit) => { audits.push(row); return true }) } as never)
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
