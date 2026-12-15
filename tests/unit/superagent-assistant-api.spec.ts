// @vitest-environment node
/**
 * #931 5e: `a2a_user` command `api` — team-scoped narrow GET allowlist, opt-in closed POST write registry (`apiWriteAllow`
 * ∩ `ASSISTANT_API_WRITE_ROUTES` \ `NEVER_ROUTES`), path traversal & forbidden-area regressions, audit-first, credential
 * sweep, and end-to-end SuperagentHost + `a2a_user` tool integration.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  ASSISTANT_API_GET_ROUTES,
  ASSISTANT_API_NEVER_GET_ROUTES,
  assistantApiAuditTarget,
  parseAssistantApiArgs,
  type AssistantApiWriteRequest,
} from '../../src/superagent/host/assistant-api.ts'
import {
  ASSISTANT_API_NEVER_WRITE_ROUTES,
  ASSISTANT_API_WRITE_ROUTES,
  type AssistantScopeRule,
} from '../../src/superagent/host/assistant-scope.ts'
import {
  ASSISTANT_AUDIT_NAME,
  ASSISTANT_AUDIT_PATH,
  projectAssistantCall,
  runAssistantUser,
  type AssistantUserAudit,
  type AssistantUserDeps,
} from '../../src/superagent/host/assistant-user.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { OwnerDelegates, readOwnerDelegateAudit } from '../../src/superagent/host/owner-delegate.ts'

const T = '2026-12-15T00:00:00.000Z'
const on = (allow: string[], extra: Partial<AssistantScopeRule> = {}): AssistantScopeRule => ({
  enabled: true,
  allow,
  armedAt: T,
  ...extra,
})

function fixture(scope: AssistantScopeRule | null = on(['api']), over: Partial<AssistantUserDeps> = {}) {
  const order: string[] = []
  const audits: AssistantUserAudit[] = []
  const stateCalls: unknown[] = []
  const sessionReads: unknown[] = []
  const callAudits: Array<number | undefined> = []
  const writeCalls: AssistantApiWriteRequest[] = []
  const deps: AssistantUserDeps = {
    observerTeam: id => id === 'obs' ? 'team-a' : undefined,
    scope: () => scope ?? undefined,
    audit: row => { order.push('audit'); audits.push(row); return true },
    context: () => ({ ok: true }),
    teamView: () => { order.push('run'); return { id: 'team-a', canvas: 'alpha', openTickets: 1, secretToken: 'dshod_LEAK' } },
    stateView: query => { order.push('run'); stateCalls.push(query); return { health: { ok: true }, tickets: [{ id: 't-1', title: 'open', token: 'Bearer abcdef123456' }], threads: [] } },
    decisionView: () => { order.push('run'); return [{ id: 'card-1', level: 'P2', question: 'ship?', options: ['yes', 'no'], apiKey: 'SECRET' }] },
    membersView: () => { order.push('run'); return { teamId: 'team-a', canvas: 'alpha', members: [{ sessionId: 'session-m1', role: 'member' }] } },
    requestStatus: trigger => ({ ok: true, triggerId: trigger }),
    decide: () => ({ ok: true }),
    answerWithOption: () => ({ ok: true }),
    note: () => ({ ok: true }),
    request: () => ({ ok: true }),
    sessionRead: (actor, args) => { order.push('run'); sessionReads.push([actor, args]); return { ok: true, session: args.session_id, turns: [{ text: 'hi dshod_xyz_123' }] } },
    sessionPrompt: () => ({ ok: true }),
    teamIds: () => ['team-a', 'alpha'],
    assistantCalls: limit => { order.push('run'); callAudits.push(limit); return { ok: true, team: 'team-a', calls: [{ at: T, session: 'obs', command: 'state', target: '', argsDigest: '0'.repeat(32) }] } },
    ...over,
  }
  return {
    deps,
    order,
    audits,
    stateCalls,
    sessionReads,
    callAudits,
    writeCalls,
    call: (args: Record<string, unknown>, actor = 'obs') => runAssistantUser(deps, actor, { command: 'api', args }),
  }
}

describe('a2a_user api — scope gates, audit and sweep', () => {
  it('is closed by default (scope off) and when api is not in assistantScope.allow', () => {
    const off = fixture(null)
    expect(off.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams' })).toMatchObject({ ok: false, code: 'scope-disabled', command: 'api' })
    expect(off.order).toEqual([])

    const withoutApi = fixture(on(['teams', 'state']))
    expect(withoutApi.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams' })).toMatchObject({ ok: false, code: 'not-in-scope', command: 'api' })
    expect(withoutApi.order).toEqual([])
  })

  it('refuses non-observer callers before auditing', () => {
    const f = fixture()
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams' }, 'member-1')).toMatchObject({ ok: false, code: 'not-observer' })
    expect(f.order).toEqual([])
  })

  it('fails closed when audit cannot be written and never executes the route', () => {
    const f = fixture(on(['api']), { audit: () => false })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams' })).toMatchObject({ ok: false, code: 'audit-unavailable', command: 'api' })
    expect(f.order).toEqual([])
  })

  it('audits with a safe METHOD:pathname target (compatible with projectAssistantCall) and sweeps credentials from responses', () => {
    const f = fixture()
    const out = f.call({ method: 'get', path: '/__dsh_a2a/superagent/teams?teamId=team-a' })
    expect(out).toMatchObject({ ok: true, command: 'api', method: 'GET', path: '/__dsh_a2a/superagent/teams', teams: [{ id: 'team-a', canvas: 'alpha' }] })
    expect(JSON.stringify(out)).not.toContain('dshod_LEAK')
    expect(JSON.stringify(out)).not.toContain('secretToken')
    expect(f.order).toEqual(['audit', 'run'])
    expect(f.audits).toHaveLength(1)
    expect(f.audits[0]).toMatchObject({ caller: 'a2a_user:team-a:obs', action: 'a2a_user.api', target: 'GET:/__dsh_a2a/superagent/teams' })
    expect(JSON.stringify(f.audits[0])).not.toContain('teamId=team-a')
    expect(projectAssistantCall({ at: T, ...f.audits[0]! }, 'team-a')).toEqual({
      at: T,
      session: 'obs',
      command: 'api',
      target: 'GET:/__dsh_a2a/superagent/teams',
      argsDigest: f.audits[0]!.argsDigest,
    })
  })

  it('records an empty audit target for malformed or traversal paths so untrusted text never enters the audit target', () => {
    expect(assistantApiAuditTarget({ method: 'GET', path: '/__dsh_a2a/superagent/../owner-delegates' })).toBe('')
    expect(assistantApiAuditTarget({ method: 'GET', path: '/__dsh_a2a/superagent/%2e%2e/admin' })).toBe('')
    expect(assistantApiAuditTarget({ method: 'GET', path: '/__dsh_a2a/<b>x</b>' })).toBe('')
    expect(assistantApiAuditTarget({ method: 'DELETE', path: '/__dsh_a2a/superagent/teams' })).toBe('')
    expect(assistantApiAuditTarget({ method: 'GET', path: '/__dsh_a2a/superagent/teams?token=dshod_secret' })).toBe('GET:/__dsh_a2a/superagent/teams')
  })
})

describe('a2a_user api — narrow GET allowlist and team binding', () => {
  it('serves every allowlisted team-scoped GET route cleanly and scrubs secrets', () => {
    const f = fixture(on(['api', 'session read']))
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams' })).toMatchObject({ ok: true, method: 'GET', path: '/__dsh_a2a/superagent/teams', teams: [{ id: 'team-a' }] })

    const st = f.call({ method: 'GET', path: '/__dsh_a2a/superagent', query: { teamId: 'alpha', only: 'health,tickets', summaryMax: 300 } })
    expect(st).toMatchObject({ ok: true, method: 'GET', path: '/__dsh_a2a/superagent', openOnly: true, tickets: [{ id: 't-1', title: 'open' }] })
    expect(JSON.stringify(st)).not.toContain('Bearer abcdef123456')
    expect(f.stateCalls).toEqual([{ only: ['health', 'tickets'], summaryMax: 300 }])

    const dec = f.call({ method: 'GET', path: '/__dsh_a2a/superagent/decisions?teamId=team-a' })
    expect(dec).toMatchObject({ ok: true, method: 'GET', path: '/__dsh_a2a/superagent/decisions', count: 1, decisions: [{ id: 'card-1' }] })
    expect(JSON.stringify(dec)).not.toContain('SECRET')

    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/members?teamId=team-a' })).toMatchObject({ ok: true, teamId: 'team-a', members: [{ sessionId: 'session-m1' }] })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/user/sessions?team=alpha' })).toMatchObject({ ok: true, teamId: 'team-a', members: [{ sessionId: 'session-m1' }] })

    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/assistant-calls?limit=25' })).toMatchObject({ ok: true, team: 'team-a', calls: [{ command: 'state' }] })
    expect(f.callAudits).toEqual([25])

    const sr = f.call({ method: 'GET', path: '/__dsh_a2a/user/session', query: { id: 'session-m1', turns: 4 } })
    expect(sr).toMatchObject({ ok: true, method: 'GET', path: '/__dsh_a2a/user/session', session: 'session-m1', turns: [{ text: 'hi <redacted>' }] })
    expect(f.sessionReads).toEqual([['obs', { session_id: 'session-m1', turns: 4 }]])
  })

  it('requires session read in assistantScope.allow before GET /__dsh_a2a/user/session runs', () => {
    const f = fixture(on(['api']))
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/user/session?id=session-m1' })).toMatchObject({ ok: false, code: 'not-in-scope', command: 'api' })
    expect(f.sessionReads).toEqual([])
  })

  it('refuses cross-team teamId / team parameters on every allowlisted GET route', () => {
    const f = fixture(on(['api', 'session read']))
    for (const path of ASSISTANT_API_GET_ROUTES) {
      expect(f.call({ method: 'GET', path, query: { teamId: 'team-b' } }), `${path} teamId`).toMatchObject({ ok: false, code: 'not-team', command: 'api' })
      expect(f.call({ method: 'GET', path, query: { team: 'other-canvas' } }), `${path} team`).toMatchObject({ ok: false, code: 'not-team', command: 'api' })
    }
    expect(f.order.every(step => step === 'audit')).toBe(true)
  })

  it('enforces per-route query allowlists and rejects HPP, unknown args, and invalid query values', () => {
    const f = fixture(on(['api', 'session read']))
    // Unknown top-level key
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams', data: {} })).toMatchObject({ ok: false, code: 'args' })
    // Body on GET
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams', body: {} })).toMatchObject({ ok: false, code: 'args' })
    // Both inline ?query and query object
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?only=health', query: { only: 'tickets' } })).toMatchObject({ ok: false, code: 'args' })
    // HTTP parameter pollution (duplicate keys)
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?teamId=team-a&teamId=team-b' })).toMatchObject({ ok: false, code: 'args' })
    // Empty query or malformed percent-encoding
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?only=%E0%A4%A' })).toMatchObject({ ok: false, code: 'args' })
    // Unknown query params trying to bypass compact/openOnly/team isolation
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?openOnly=0' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?summary=0' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/teams?session=session-m1' })).toMatchObject({ ok: false, code: 'args' })
    // Forbidden state sections
    for (const sec of ['settings', 'sources', 'repos', 'prompts', 'inbox', 'executor', 'health,,tickets']) {
      expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent', query: { only: sec } }), sec).toMatchObject({ ok: false, code: 'args' })
    }
    // Invalid limit / summaryMax / conflicting session id
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/assistant-calls?limit=0' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent/assistant-calls?limit=201' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/superagent?summaryMax=10' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/user/session', query: { id: 'session-m1', session_id: 'session-m2' } })).toMatchObject({ ok: false, code: 'args' })
    expect(f.call({ method: 'GET', path: '/__dsh_a2a/user/session' })).toMatchObject({ ok: false, code: 'args' })
    expect(f.order.every(step => step === 'audit')).toBe(true)
  })
})

describe('a2a_user api — path traversal, methods, and forbidden routes regressions', () => {
  it('refuses path traversal, percent-encoding, double slashes, trailing slashes, backslashes, fragments, control chars, and non-/__dsh_a2a/ paths', () => {
    const f = fixture()
    const attacks = [
      '/__dsh_a2a/superagent/../owner-delegates',
      '/__dsh_a2a/superagent/teams/..',
      '/__dsh_a2a/superagent/./teams',
      '/__dsh_a2a/superagent/%2e%2e/owner-delegates',
      '/__dsh_a2a/superagent/%2e/teams',
      '/__dsh_a2a/superagent/%2E%2E/admin',
      '/__dsh_a2a/superagent/%252e%252e/admin',
      '/__dsh_a2a/superagent%2fteams',
      '/__dsh_a2a/superagent%5cteams',
      '/__dsh_a2a/superagent//teams',
      '/__dsh_a2a/superagent/teams/',
      '/__dsh_a2a/superagent\\teams',
      '/__dsh_a2a/superagent/teams#frag',
      '/__dsh_a2a/superagent/teams\n',
      '/__dsh_a2a/superagent/teams\0',
      '/__dsh_a2a/superagent/teams ',
      'http://127.0.0.1:12080/__dsh_a2a/superagent/teams',
      '//127.0.0.1/__dsh_a2a/superagent/teams',
      '/other/route',
      'superagent/teams',
      '/__dsh_a2a/',
      `/__dsh_a2a/${'a'.repeat(201)}`,
    ]
    for (const path of attacks) {
      expect(f.call({ method: 'GET', path }), path).toMatchObject({ ok: false, code: 'api-not-allowed', command: 'api' })
      expect(parseAssistantApiArgs({ method: 'GET', path }), path).toMatchObject({ ok: false, code: 'api-not-allowed' })
    }
    expect(f.order.every(step => step === 'audit')).toBe(true)
  })

  it('refuses every forbidden route prefix (and case variants) on GET', () => {
    const f = fixture(on(['api', 'session read']))
    const forbidden = [
      ...ASSISTANT_API_NEVER_GET_ROUTES,
      '/__dsh_a2a/owner-delegates/pair',
      '/__dsh_a2a/owner-delegates-audit',
      '/__dsh_a2a/OWNER-DELEGATES',
      '/__dsh_a2a/admin-x',
      '/__dsh_a2a/canvas-layout',
      '/__dsh_a2a/node-ops/restart',
      '/__dsh_a2a/superagent/deliverables/item',
      '/__dsh_a2a/superagent/builder/plan',
      '/__dsh_a2a/superagent/BUILDERS',
      '/__dsh_a2a/SUPERAGENT/teams',
      '/__dsh_a2a/user/session/prompt',
      '/__dsh_a2a/user/session/releases',
      '/__dsh_a2a/tasks/cancel',
      '/__dsh_a2a/tasks/abandon',
      '/__dsh_a2a/unlisted-future-route',
    ]
    for (const path of forbidden) {
      expect(f.call({ method: 'GET', path }), path).toMatchObject({ ok: false, code: 'api-not-allowed', command: 'api' })
    }
    expect(f.order.every(step => step === 'audit')).toBe(true)
  })

  it('refuses HTTP methods other than GET and POST', () => {
    const f = fixture()
    for (const method of ['PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']) {
      expect(f.call({ method, path: '/__dsh_a2a/superagent/teams' }), method).toMatchObject({ ok: false, code: 'api-not-allowed', command: 'api' })
    }
    expect(f.call({ method: 'POST', path: '/__dsh_a2a/user/a', body: 'not-an-object' })).toMatchObject({ ok: false, code: 'args', command: 'api' })
    expect(f.call({ method: 'POST', path: '/__dsh_a2a/user/a', body: [1, 2] })).toMatchObject({ ok: false, code: 'args', command: 'api' })
  })
})

describe('a2a_user api — closed POST write gate (apiWriteAllow ∩ registered \\ NEVER_ROUTES)', () => {
  it('refuses every POST in production because ASSISTANT_API_WRITE_ROUTES is empty', () => {
    expect(ASSISTANT_API_WRITE_ROUTES).toEqual([])
    const f = fixture(on(['api'], { apiWriteAllow: ['/__dsh_a2a/user/custom'] }))
    expect(f.call({ method: 'POST', path: '/__dsh_a2a/user/custom', body: { x: 1 } })).toMatchObject({ ok: false, code: 'api-not-allowed', command: 'api' })
    expect(f.call({ method: 'POST', path: '/__dsh_a2a/user/session/prompt', body: { text: 'hi' } })).toMatchObject({ ok: false, code: 'api-not-allowed', command: 'api' })
  })

  it('allows a POST only when it is in apiWriteAllow, code-registered, has a handler, is not a NEVER_ROUTE, and stays within caller team', () => {
    const route = '/__dsh_a2a/user/team-note'
    const calls: AssistantApiWriteRequest[] = []
    const handler = (req: AssistantApiWriteRequest) => { calls.push(req); return { ok: true, wrote: req.body.text, token: 'dshod_should_be_swept' } }

    // 1. Registered + handler present, but NOT in scope.apiWriteAllow -> refused
    const notInScope = fixture(on(['api']), { apiWriteRoutes: [route], apiWriteHandlers: { [route]: handler } })
    expect(notInScope.call({ method: 'POST', path: route, body: { text: 'a' } })).toMatchObject({ ok: false, code: 'api-not-allowed' })
    expect(calls).toHaveLength(0)

    // 2. In scope.apiWriteAllow, but NOT in registered write list -> refused
    const notRegistered = fixture(on(['api'], { apiWriteAllow: [route] }), { apiWriteRoutes: [], apiWriteHandlers: { [route]: handler } })
    expect(notRegistered.call({ method: 'POST', path: route, body: { text: 'a' } })).toMatchObject({ ok: false, code: 'api-not-allowed' })
    expect(calls).toHaveLength(0)

    // 3. In both lists, cross-team teamId in body or query -> refused with not-team
    const allowed = fixture(on(['api'], { apiWriteAllow: [route] }), { apiWriteRoutes: [route], apiWriteHandlers: { [route]: handler } })
    expect(allowed.call({ method: 'POST', path: route, body: { teamId: 'team-b', text: 'a' } })).toMatchObject({ ok: false, code: 'not-team' })
    expect(allowed.call({ method: 'POST', path: `${route}?team=other`, body: { text: 'a' } })).toMatchObject({ ok: false, code: 'not-team' })
    expect(calls).toHaveLength(0)

    // 4. All gates satisfied -> runs, binds team, audits with POST:<path>, and sweeps response
    const out = allowed.call({ method: 'POST', path: route, body: { teamId: 'team-a', text: 'hello' } })
    expect(out).toMatchObject({ ok: true, command: 'api', method: 'POST', path: route, wrote: 'hello' })
    expect(JSON.stringify(out)).not.toContain('dshod_should_be_swept')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ actor: 'obs', team: 'team-a', path: route, body: { teamId: 'team-a', text: 'hello' } })
    expect(allowed.audits.at(-1)).toMatchObject({ action: 'a2a_user.api', target: `POST:${route}` })
  })

  it('NEVER allows a write path matching NEVER_ROUTES even if forged into both apiWriteAllow and write registries', () => {
    for (const prefix of ASSISTANT_API_NEVER_WRITE_ROUTES) {
      let called = false
      const targets = [prefix, `${prefix}/sub`, `${prefix}-x`, prefix.toUpperCase()]
      for (const path of targets) {
        const f = fixture(on(['api'], { apiWriteAllow: [path] }), {
          apiWriteRoutes: [path],
          apiWriteHandlers: { [path]: () => { called = true; return { ok: true } } },
        })
        expect(f.call({ method: 'POST', path, body: {} }), path).toMatchObject({ ok: false, code: 'api-not-allowed', command: 'api' })
      }
      expect(called, prefix).toBe(false)
    }
  })
})

describe('a2a_user api — SuperagentHost & tool end-to-end integration', () => {
  const r = 'session-router', m = 'session-member', o = 'session-observer', a = 'session-assistant'
  const at = '2026-12-15T00:00:00.000Z'

  function bootHost(opts: { external?: ReadonlySet<string>; restricted?: ReadonlySet<string> } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'assistant-api-'))
    const auditFile = join(home, 'owner-delegates-audit.jsonl')
    const delegates = new OwnerDelegates(join(home, 'owner-delegates.json'), auditFile)
    mkdirSync(join(home, 'superagent'), { recursive: true })
    writeFileSync(join(home, 'superagent', 'state.json'), JSON.stringify({
      v: 1,
      triggers: [],
      dispositions: [],
      threads: [],
      tickets: [{
        id: 't-open',
        title: 'open ticket',
        mandate: { scope: 'SECRET-MANDATE' },
        channels: [],
        origin: { triggerId: 'wb-11111111-1111-1111-1111-111111111111', triggerIds: [] },
        assignments: [{ id: 'asgn-1', member: m, at, report: { state: 'working', summary: 'working on it', at } }],
        inputs: [{ kind: 'text', body: 'SECRET-INPUT' }],
        undelivered: [],
        createdAt: at,
        updatedAt: at,
      }],
      decisions: [],
      outbox: [],
    }))
    const presetOf = (id: string) => id === r ? 'superagent-router' : id === o ? 'superagent-observer' : id === a ? 'personal-assistant' : 'superagent-member'
    const h = new SuperagentHost({
      home,
      canvasTeam: () => ({ local: [r, m, o, a], remote: [] }),
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      interval: () => () => undefined,
      sessionName: (id: string) => id,
      now: () => T,
      presetOf,
      decisionTeamId: 'team-id',
      externalMarkOf: (id: string) => opts.external?.has(id) === true,
      restricted: (id: string) => opts.restricted?.has(id) === true,
      sessionTurns: (id: string) => id === m ? [{
        turn: 1,
        lines: [
          { role: 'user', origin: { kind: 'user' }, text: 'OWNER-PRIVATE', time: Date.parse(at) },
          { role: 'assistant', origin: { kind: 'assistant' }, text: 'member reply', time: Date.parse(at) + 1 },
        ],
        toolCalls: [],
      }] : undefined,
      assistantUserAudit: (row: AssistantUserAudit) => delegates.audit(
        { id: null, name: ASSISTANT_AUDIT_NAME },
        { method: 'TOOL', url: ASSISTANT_AUDIT_PATH },
        { caller: row.caller, action: row.action, target: row.target, argsDigest: row.argsDigest },
      ),
      assistantAuditRead: (match, limit) => readOwnerDelegateAudit(auditFile, { match, limit }),
    } as never)
    const save = (settings: object) => h.saveSettings({ canvas: 'team', router: r, ...settings }, () => true, presetOf)
    h.executor.setMember('t-open', m)
    return { h, save }
  }

  async function withTool<T>(h: SuperagentHost, use: (run: (who: string, args: object) => Promise<{ isError?: boolean; value: unknown }>) => Promise<T>): Promise<T> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => h) } })
    const run = (who: string, args: object) => ctx.tools.execute({
      callId: 'c' as never,
      name: 'a2a_user',
      arguments: args,
      agent: { id: who } as never,
      signal: new AbortController().signal,
    }) as Promise<{ isError?: boolean; value: unknown }>
    return await use(run)
  }

  it('stays closed by default, serves allowlisted team GETs when enabled, excludes personal-assistant, enforces session read sub-gate, projects audit rows, and propagates carries_external', async () => {
    const { h, save } = bootHost({ external: new Set([m]) })
    try {
      expect(save({})).toMatchObject({ ok: true })
      await withTool(h, async run => {
        // Default off: tool not granted
        expect((await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent/teams' } })).value).toMatchObject({ ok: false, code: 'not-granted' })

        // Enable api only (without session read)
        expect(save({ assistantScope: { enabled: true, allow: ['api'] } })).toMatchObject({ ok: true })

        // Teams + members exclude personal-assistant
        const teams = (await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent/teams?teamId=team-id' } })).value
        expect(teams).toMatchObject({ ok: true, command: 'api', method: 'GET', path: '/__dsh_a2a/superagent/teams', teams: [{ id: 'team-id', canvas: 'team' }] })
        const members = (await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/user/sessions?team=team' } })).value as { ok: boolean; members: Array<{ sessionId: string }> }
        expect(members.ok).toBe(true)
        expect(members.members.map(row => row.sessionId)).not.toContain(a)

        // State stays compact/openOnly, strips mandate/inputs, and propagates carries_external from external-tainted member ticket
        const state = (await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent?only=tickets' } })).value as Record<string, unknown>
        expect(state).toMatchObject({ ok: true, command: 'api', openOnly: true, carries_external: true })
        expect(JSON.stringify(state)).not.toContain('SECRET-MANDATE')
        expect(JSON.stringify(state)).not.toContain('SECRET-INPUT')

        // Cross-team, traversal, forbidden prefixes, and POST all refused
        expect((await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent/teams?teamId=other-team' } })).value).toMatchObject({ ok: false, code: 'not-team' })
        expect((await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent/../owner-delegates' } })).value).toMatchObject({ ok: false, code: 'api-not-allowed' })
        expect((await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent/assistant-scope' } })).value).toMatchObject({ ok: false, code: 'api-not-allowed' })
        expect((await run(o, { command: 'api', args: { method: 'POST', path: '/__dsh_a2a/superagent', body: { action: 'settings' } } })).value).toMatchObject({ ok: false, code: 'api-not-allowed' })

        // Session read via api requires session read in scope
        expect((await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/user/session', query: { id: m } } })).value).toMatchObject({ ok: false, code: 'not-in-scope' })

        // With session read enabled, teammate session works (+ carries_external + owner-text masked), personal-assistant is refused
        expect(save({ assistantScope: { enabled: true, allow: ['api', 'session read'] } })).toMatchObject({ ok: true })
        const sr = (await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/user/session', query: { id: m, turns: 2 } } })).value
        expect(sr).toMatchObject({ ok: true, session: m, carries_external: true })
        expect(JSON.stringify(sr)).not.toContain('OWNER-PRIVATE')
        expect((await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/user/session', query: { id: a } } })).value).toMatchObject({ ok: false, code: 'not-team' })

        // Assistant calls route returns this team's projected audit rows including our api calls
        const auditOut = (await run(o, { command: 'api', args: { method: 'GET', path: '/__dsh_a2a/superagent/assistant-calls?limit=10' } })).value as { ok: boolean; calls: Array<{ command: string; target: string }> }
        expect(auditOut.ok).toBe(true)
        expect(auditOut.calls.some(row => row.command === 'api' && row.target === 'GET:/__dsh_a2a/superagent/teams')).toBe(true)
      })
    } finally { await h.stop() }
  })
})
