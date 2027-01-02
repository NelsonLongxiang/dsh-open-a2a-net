// @vitest-environment node
/**
 * Host tests for held remote ACP sessions (open/answer/stop + unified prompt via sayInWindow):
 * - Speaking to held sessions goes through sayInWindow (for=say) with owner-voice + browser + request_id
 * - open & answer go through the same browser gate (browserIn + request_id), stop is exempt
 * - Machine refusals map to host-owned NOT_SAID wording (raw machine text never leaks; unknown code -> 502 failed; gone -> 409 gone)
 * - Unified 504 machine-silent releasing host idempotency so retries ask the machine again
 * - List-only redaction (folder/asks/openers[].folders), lost drops asks+queued, and 8 full-asks payload cap.
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerUserSessionFaces, userSessionRefusalNext } from '../../src/faces/user-sessions.ts'
import { heldAsks, heldLets, heldOpen } from '../../src/held-session-control.ts'
import { heldRow } from '../../src/harness-sessions.ts'
import { MACHINE_LOST_MS, MachineReports, readMachineReport, REPORT_BODY_MAX_BYTES } from '../../src/machine-reports.ts'
import { ownerOnlySpeaker, PromptIdempotency } from '../../src/user-sessions.ts'
import { parseAssistantScope } from '../../src/superagent/host/assistant-scope.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { ON_BEHALF_OF_HEADER, type OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const OWNER_SPEAKER = { kind: 'owner' as const, id: 'user:owner-1', name: 'Owner' }
const DEPUTY_SPEAKER = { ...OWNER_SPEAKER, via: { id: 'dep-1', name: 'Deputy' } }
const BROWSER = { id: 'k'.repeat(43), name: 'Chrome · Desk' }
const BROWSER_MARK = createHash('sha256').update(BROWSER.id).digest('hex')
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

function issue(store: string, name: string, id: string, scope?: readonly OwnerAction[]): string {
  return issueOwnerDelegate(store, name, 30, {
    read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p, t) => writeFileSync(p, t),
    random: () => ({ token: `dshod_${id.padEnd(32, 'x')}`, id }),
    now: () => new Date(1_760_000_000_000),
  }, scope).token
}

async function startHost(ended?: (delegate: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'held-ctl-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = join(dir, 'delegates.json'), auditPath = join(dir, 'audit.jsonl')
  const tokLegacy = issue(store, 'legacy', 'leg1')
  const tokPrompt = issue(store, 'prompt', 'prm1', ['session.list', 'session.read', 'session.prompt', 'session.stop'])
  const tokVoice = issue(store, 'voice', 'voc1', ['session.list', 'session.read', 'session.owner-voice'])
  const tokDeputy = issue(store, 'deputy', 'dep1', ['session.owner-deputy'])
  const tokBoth = issue(store, 'both', 'bth1', ['session.owner-voice', 'session.owner-deputy'])
  const tokList = issue(store, 'list', 'lst1', ['session.list'])
  const tokRep = issue(store, 'rep', 'rep1', ['session.report'])
  const tokModel = issue(store, 'model', 'mod1', ['session.model', 'session.owner-voice']), tokModelOnly = issue(store, 'model-only', 'mod2', ['session.model'])
  configureOwnerDelegates(new OwnerDelegates(store, auditPath, () => new Date(1_760_000_000_000)))

  const reports = new MachineReports('', () => 1_760_000_000_000, ended)
  const dshId = 'session-0000000000000002'
  const dshAnswered: Array<{ id: string; key: string; answers: unknown }> = []
  const dshWaiting = [{
    what: 'Choose one?', since: 1_760_000_000_000, key: 'dsh-q-1',
    questions: [{ id: 'q1', question: 'Choose one?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
  }]
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const effects: Array<() => unknown> = []
  registerUserSessionFaces(
    { register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(r.path, r.handler); return () => {} } } as never,
    {
      ctx: {
        effect: (fn: () => unknown) => { const d = fn(); if (typeof d === 'function') effects.push(d as () => unknown) },
        on: () => () => {},
        get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 as const }) }),
      } as never,
      machineReports: reports,
      controlRoute: fn => fn,
      readJsonBody: (req, res, use) => {
        const chunks: Buffer[] = []
        req.on('data', c => chunks.push(Buffer.from(c)))
        req.on('end', () => {
          try { use(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
          catch { res.writeHead(400).end('{}') }
        })
      },
      liveSessions: {
        has: id => id === dshId,
        get: id => id === dshId ? { status: 'running', followup() {}, steer() {} } : undefined,
        keys: () => [dshId][Symbol.iterator](),
      },
      joinedSessions: { has: id => id === dshId, list: () => [dshId] },
      asked: id => id === dshId ? dshWaiting : [],
      answerAsk: (id, key, answers) => {
        if (id !== dshId || key !== 'dsh-q-1') return false
        dshAnswered.push({ id, key, answers })
        return true
      },
      archived: () => false,
      sessionLogRoots: () => [],
      scanSessionLogList: () => [],
      nameOf: () => 'x', teamOf: () => null, roleOf: () => null,
      taint: () => {},
    },
  )

  const server: Server = createServer((req, res) => {
    const h = routes.get((req.url ?? '/').split('?')[0]!)
    if (!h) { res.writeHead(404).end('{}'); return }
    h(req, res)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const call = async (method: string, path: string, token: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { [OWNER_DELEGATE_HEADER]: token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> }
  }

  const machine = { id: '112233445566', name: 'laptop' }, home = 'aabbccddeeff'
  const parsed = readMachineReport({
    machine, home,
    opens: ['antigravity', 'claude-code'],
    folders: ['/tmp/work'],
    sessions: [
      {
        id: 'antigravity:held-1', harness: 'antigravity', name: 'Held Busy', state: 'working', say: true, folder: '/tmp/work', asksFirst: true,
        said: { text: 'secret last words', at: 1_760_000_000_000 },
        waiting: [{ what: 'secret owner matter', since: 1_760_000_000_000, key: 'k1' }],
        asks: [{ key: 'k1', at: 1_760_000_000_000, kind: 'execute', title: 'Run', command: 'echo ok', options: [{ key: 'once', kind: 'allow_once', name: 'Allow once' }] }],
      },
      { id: 'claude-code:scan-1', harness: 'claude-code', name: 'Scanned', state: 'idle' },
    ],
  })
  reports.take((parsed as { report: Parameters<MachineReports['take']>[0] }).report, 'rep1')

  type Asked = { id: string; does?: Record<string, unknown>; request?: string; request_id?: string; text?: string; browser?: { mark: string; name: string }; session?: string }
  let doesResponder: (ask: Asked) => Promise<Record<string, unknown> | null> = async () => ({ did: { ok: true } })
  let sayResponder: (ask: Asked) => Promise<Record<string, unknown> | null> = async () => ({ said: { delivered: 'queued' } })
  const stop = new AbortController()
  const pollLane = (lane: '' | '&for=say' | '&for=does', fn: () => typeof doesResponder) => (async () => {
    while (!stop.signal.aborted) {
      const res = await fetch(`${base}/__dsh_a2a/user/sessions/asked?machine=${machine.id}&home=${home}${lane}`, {
        headers: { [OWNER_DELEGATE_HEADER]: tokRep },
        signal: stop.signal,
      }).catch(() => undefined)
      if (!res || stop.signal.aborted) break
      const text = await res.text().catch(() => '')
      if (!text || stop.signal.aborted) break
      const data = JSON.parse(text) as { ask?: Asked }
      if (!data.ask) continue
      const reply = await fn()(data.ask)
      if (reply !== null && !stop.signal.aborted) await call('POST', '/__dsh_a2a/user/sessions/asked', tokRep, { ask: data.ask.id, ...reply }).catch(() => undefined)
    }
  })()
  const pollers = [pollLane('', () => async () => ({})), pollLane('&for=say', () => sayResponder), pollLane('&for=does', () => doesResponder)]
  cleanups.push(async () => {
    stop.abort()
    for (const d of effects.splice(0)) d()
    server.closeAllConnections?.()
    await Promise.allSettled(pollers)
    await new Promise<void>(r => server.close(() => r()))
  })
  await new Promise(r => setTimeout(r, 40))

  return {
    call, machine, home, auditPath, dshId, dshAnswered,
    tokens: { tokLegacy, tokPrompt, tokVoice, tokDeputy, tokBoth, tokList, tokRep, tokModel, tokModelOnly },
    setResponder: (fn: typeof doesResponder) => { doesResponder = fn },
    setSayResponder: (fn: typeof sayResponder) => { sayResponder = fn },
  }
}

describe('held remote session control, unified sayInWindow path, host-owned errors, and idempotency', () => {
  it('routes held prompt through sayInWindow (for=say), enforces browser + request_id + via on open/prompt/answer, and exempts stop', async () => {
    const h = await startHost()
    const seenDoes: Array<{ does?: Record<string, unknown>; browser?: { mark: string; name: string } }> = []
    const seenSays: Array<{ session?: string; text?: string; browser?: { mark: string; name: string } }> = []
    h.setResponder(async ask => {
      seenDoes.push(ask)
      if (ask.does?.do === 'open') return { did: { ok: true, id: 'antigravity:new-1' } }
      if (ask.does?.do === 'answer') return { did: { ok: true, taken: true } }
      return { did: { ok: true, stopped: true } }
    })
    h.setSayResponder(async ask => {
      seenSays.push(ask)
      return { said: { delivered: 'queued' } }
    })

    const baseOpen = { machine: h.machine.id, home: h.home, harness: 'antigravity', folder: '/tmp/work', speaker: OWNER_SPEAKER, request_id: 'o-1', browser: BROWSER }
    const basePrompt = { id: 'antigravity:held-1', mode: 'steer', text: '/status', speaker: OWNER_SPEAKER, request_id: 'p-1', browser: BROWSER }
    const baseAns = { id: 'antigravity:held-1', key: 'k1', option: 'once', speaker: OWNER_SPEAKER, request_id: 'a-1', browser: BROWSER }

    // Missing/bad browser -> 400 browser; missing request_id -> 400 request-id; agent speaker on held prompt -> 403 owner-voice-required
    for (const [path, body] of [
      ['/__dsh_a2a/user/session/open', baseOpen],
      ['/__dsh_a2a/user/session/prompt', basePrompt],
      ['/__dsh_a2a/user/session/answer', baseAns],
    ] as const) {
      expect(await h.call('POST', path, h.tokens.tokVoice, { ...body, browser: undefined }), `${path} no browser`).toMatchObject({ status: 400, json: { code: 'browser' } })
      expect(await h.call('POST', path, h.tokens.tokVoice, { ...body, browser: { id: 'short', name: 'x' } }), `${path} bad browser`).toMatchObject({ status: 400, json: { code: 'browser' } })
      expect(await h.call('POST', path, h.tokens.tokVoice, { ...body, request_id: undefined }), `${path} no reqId`).toMatchObject({ status: 400, json: { code: 'request-id' } })
    }
    expect(await h.call('POST', '/__dsh_a2a/user/session/prompt', h.tokens.tokPrompt, { ...basePrompt, speaker: undefined })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })

    // speaker.via -> 403 owner-voice-required on open & answer; 403 owner-deputy-not-open on remote window prompt
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokBoth, { ...baseOpen, speaker: DEPUTY_SPEAKER })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokBoth, { ...baseAns, speaker: DEPUTY_SPEAKER })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/prompt', h.tokens.tokDeputy, { ...basePrompt, speaker: DEPUTY_SPEAKER })).toMatchObject({ status: 403, json: { code: 'owner-deputy-not-open' } })
    expect(seenDoes).toHaveLength(0)
    expect(seenSays).toHaveLength(0)

    // Valid open (does), prompt (sayInWindow -> for=say), answer (does) pass only { mark, name }
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, baseOpen)).toMatchObject({ status: 200, json: { ok: true, id: 'antigravity:new-1' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/prompt', h.tokens.tokVoice, basePrompt)).toMatchObject({ status: 200, json: { ok: true, delivered: 'queued' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, baseAns)).toMatchObject({ status: 200, json: { ok: true, taken: true } })
    expect(seenSays).toEqual([expect.objectContaining({ session: 'antigravity:held-1', text: '/status', browser: { mark: BROWSER_MARK, name: BROWSER.name } })])
    expect(seenDoes.map(a => a.browser)).toEqual([
      { mark: BROWSER_MARK, name: BROWSER.name },
      { mark: BROWSER_MARK, name: BROWSER.name },
    ])
    // Stop is exempt from browser & request_id
    expect(await h.call('POST', '/__dsh_a2a/user/session/stop', h.tokens.tokPrompt, { id: 'antigravity:held-1' })).toMatchObject({ status: 200, json: { ok: true, stopped: true } })
    expect(seenDoes.at(-1)?.browser).toBeUndefined()
    expect(readFileSync(h.auditPath, 'utf8')).not.toContain(BROWSER.id)

    // Machine refusals use host-owned NOT_SAID wording (raw machine error never leaks), unknown code -> 502 failed, gone -> 409 gone
    h.setResponder(async () => ({ did: { ok: false, code: 'browser-asks', confirm: 'ABCD', error: 'MACHINE_SECRET_1' } }))
    const askRes = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...baseOpen, request_id: 'o-ask' })
    expect(askRes).toMatchObject({ status: 409, json: { ok: false, code: 'browser-asks', confirm: 'ABCD' } })
    expect(JSON.stringify(askRes)).not.toContain('MACHINE_SECRET_1')

    h.setResponder(async () => ({ did: { ok: false, code: 'browser-asks', confirm: '<b>' } }))
    const badConfirm = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...baseOpen, request_id: 'o-ask2' })
    expect(badConfirm).toMatchObject({ status: 409, json: { ok: false, code: 'browser-asks' } })
    expect(badConfirm.json.confirm).toBeUndefined()

    h.setResponder(async () => ({ did: { ok: false, code: 'browser-refused' } }))
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...baseAns, request_id: 'a-ref' })).toMatchObject({ status: 403, json: { ok: false, code: 'browser-refused' } })

    h.setResponder(async () => ({ did: { ok: false, code: 'gone', error: 'LEAK_GONE' } }))
    const goneRes = await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...baseAns, request_id: 'a-gone' })
    expect(goneRes).toMatchObject({ status: 409, json: { ok: false, code: 'gone' } })
    expect(JSON.stringify(goneRes)).not.toContain('LEAK_GONE')

    h.setResponder(async () => ({ did: { ok: false, code: 'weird-new-code', error: 'LEAK_PATH_/Users/x' } }))
    const unknownRes = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...baseOpen, request_id: 'o-unk' })
    expect(unknownRes).toMatchObject({ status: 502, json: { ok: false, code: 'failed' } })
    expect(JSON.stringify(unknownRes)).not.toContain('LEAK_PATH')

    // sayInWindow also maps ACP refusal codes (e.g. folder) via shared NOT_SAID without leaking raw error
    h.setSayResponder(async () => ({ said: { code: 'folder', error: 'LEAK_SAY_PATH' } }))
    const sayFolder = await h.call('POST', '/__dsh_a2a/user/session/prompt', h.tokens.tokVoice, { ...basePrompt, request_id: 'p-fold' })
    expect(sayFolder).toMatchObject({ status: 409, json: { ok: false, code: 'folder' } })
    expect(JSON.stringify(sayFolder)).not.toContain('LEAK_SAY_PATH')
  })

  it('hands the owner\'s answers to what a session in a window asks to its machine, once they fit what is asked', async () => {
    const h = await startHost(), seen: Array<Record<string, unknown>> = [], path = '/__dsh_a2a/user/session/answer', at = 1_760_000_000_000
    const questions = [{ id: '0', question: 'Which first?', options: [{ label: 'the boxes' }, { label: 'the shelf' }] }, { id: '1', question: 'Which colours?', options: [{ label: 'red' }, { label: 'blue' }], multiSelect: true }]
    const asks = { id: 'claude-code:asks-1', harness: 'claude-code', name: 'Asks', state: 'stopped', why: 'dialog', mute: 'window', waiting: [{ what: 'Which first? / Which colours?', since: at, key: 'q-1', questions }, { what: 'the shelf has come', since: at, key: 'k-2' }] }
    const told = (...sessions: object[]) => h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: h.machine, home: h.home, sessions }); expect(await told(asks)).toMatchObject({ status: 200, json: { ok: true } })
    const row = async (token: string) => ((await h.call('GET', '/__dsh_a2a/user/sessions', token)).json.sessions as Array<Record<string, unknown>>).find(one => one.id === asks.id)!
    expect(await row(h.tokens.tokVoice)).toMatchObject({ mute: 'window', waiting: asks.waiting }); expect((await row(h.tokens.tokList)).waiting).toBeUndefined()
    h.setResponder(async ask => { seen.push(ask as never); return { did: { ok: true, taken: true } } })
    const answers = [{ id: '1', selected: ['red', 'blue'] }, { id: '0', selected: [], custom: 'SECRET_WORDS' }]
    const answer = (more: object = {}, token = h.tokens.tokVoice) => h.call('POST', path, token, { id: asks.id, key: 'q-1', answers, speaker: OWNER_SPEAKER, request_id: 'w-1', browser: BROWSER, ...more })
    for (const [more, status, code] of [
      [{ browser: undefined }, 400, 'browser'], [{ request_id: undefined }, 400, 'request-id'], [{ speaker: undefined }, 403, 'owner-voice-required'], [{ key: 'q-0' }, 409, 'gone'], [{ key: 'k-2' }, 409, 'gone'], [{ id: 'claude-code:nobody' }, 404, 'unknown-session'],
      [{ answers: [answers[0]] }, 400, 'answers'], [{ answers: [answers[0], { id: '0', selected: ['the boxes', 'the shelf'] }] }, 400, 'answers'], [{ answers: [answers[0], { id: '0', selected: ['the lamp'] }] }, 400, 'answers'], [{ option: 'once' }, 400, 'answers'],
    ] as const) expect(await answer(more), JSON.stringify(more)).toMatchObject({ status, json: { ok: false, code } })
    for (const token of [h.tokens.tokLegacy, h.tokens.tokPrompt]) expect(await answer({}, token)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await answer({ speaker: DEPUTY_SPEAKER }, h.tokens.tokBoth)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } }); expect(seen).toEqual([])
    expect(await answer()).toEqual({ status: 200, json: { ok: true, id: asks.id, key: 'q-1', taken: true, speaker: OWNER_SPEAKER, request_id: 'w-1' } })
    expect(seen).toEqual([expect.objectContaining({ request: 'w-1', browser: { mark: BROWSER_MARK, name: BROWSER.name }, does: { do: 'answer', session: asks.id, key: 'q-1', answers: [answers[1], answers[0]] } })])
    expect(await answer()).toMatchObject({ status: 200, json: { ok: true, replayed: true } }); expect(await answer({ answers: [answers[0], { id: '0', selected: [] }] })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } }); expect(seen).toHaveLength(1)
    h.setResponder(async () => ({ did: { ok: false, code: 'gone' } })); expect(await answer({ request_id: 'w-2' })).toMatchObject({ status: 409, json: { ok: false, code: 'gone' } })
    const audit = readFileSync(h.auditPath, 'utf8'); expect(audit).not.toMatch(/SECRET_WORDS|the boxes|Which first/)
    expect(audit.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.action === 'answer' && line.phase !== undefined)).toMatchObject([
      { phase: 'accepted', target: asks.id, key: 'q-1', count: 2, speaker: OWNER_SPEAKER, browser: { name: BROWSER.name, mark: BROWSER_MARK.slice(0, 8) }, request_id: 'w-1' }, { phase: 'accepted', request_id: 'w-2' }, { phase: 'delivery-failed', code: 'gone', request_id: 'w-2' },
    ])
    // Codex works on while it asks: each question is answered by itself, and the answer may have to wait in its line.
    const codex = { ...asks, id: 'codex:asks-3', harness: 'codex', state: 'working', why: undefined, mute: undefined }; await told(asks, codex); h.setResponder(async ask => { seen.push(ask as never); return { did: { ok: true, taken: false, until: 'turn' } } })
    const some = (request_id: string, ...answers: object[]) => answer({ id: codex.id, request_id, answers }); for (const wrong of [[], [answers[1], answers[1]], [{ id: '7', selected: [] }], [...answers, answers[0]]]) expect(await some('c-0', ...wrong)).toMatchObject({ status: 400, json: { code: 'answers' } })
    expect(await some('c-1', answers[0]!)).toEqual({ status: 200, json: { ok: true, id: codex.id, key: 'q-1', taken: false, delivered: 'queued', until: 'turn', speaker: OWNER_SPEAKER, request_id: 'c-1' } }); expect(seen.splice(1)).toMatchObject([{ does: { answers: [answers[0]] } }])
    h.setResponder(async () => ({ did: { ok: true, taken: false } })); expect((await some('c-2', ...answers)).json).toStrictEqual({ ok: true, id: codex.id, key: 'q-1', taken: false, delivered: 'queued', speaker: OWNER_SPEAKER, request_id: 'c-2' })
    // Another machine tells of the same session: the answer goes to the one with the question, whose report program has gone. When both say that it stands there, it goes to neither.
    const two = { ...asks, id: 'claude-code:asks-2' }, idle = { ...two, state: 'idle', why: undefined, waiting: undefined }; await told(asks, idle)
    expect(await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: { id: 'ddeeff001122', name: 'Attic' }, home: '998877665544', sessions: [two] })).toMatchObject({ status: 200 })
    expect(await answer({ id: two.id, request_id: 'w-4' })).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } })
    // It is not connected: nothing of it was accepted.
    expect(readFileSync(h.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.request_id === 'w-4').map(line => [line.outcome, line.code])).toEqual([['refused', 'machine-silent']])
    await told(asks, two); expect(await answer({ id: two.id, request_id: 'w-5' })).toMatchObject({ status: 409, json: { code: 'ambiguous-session' } }); expect(seen).toHaveLength(1)
    // When it is over the machine tells so, and nothing is handed to it any more.
    await told({ ...asks, state: 'working', why: undefined, waiting: undefined }); expect(await answer({ request_id: 'w-3' })).toMatchObject({ status: 409, json: { code: 'gone' } })
  })

  it('ends the turn of a session in a window of another machine, and says what became of it in words of its own', async () => {
    const h = await startHost(), seen: Array<Record<string, unknown>> = [], row = { harness: 'claude-code', name: 'x', state: 'working', say: true }, all = { steer: true, queue: true, stop: true }, alone = 'codex:0a1b2c3d-1111-4222-8333-444455556666'
    expect(await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: h.machine, home: h.home, sessions: [
      { ...row, id: 'claude-code:one', ways: all }, { ...row, id: 'claude-code:older' }, { ...row, id: 'claude-code:away', ways: { steer: true, stop: 'no-entry' } }, { ...row, id: alone, harness: 'codex', delivery: 'native', ways: { steer: 'no-server', queue: true, stop: 'no-server' } }, { ...row, id: 'claude-code:odd', ways: { steer: true, stop: 'some-day' } },
      { id: 'claude-code:shut', harness: 'claude-code', name: 'x', state: 'working', mute: 'window', ways: all },
    ] })).toMatchObject({ status: 200 })
    const stop = (id: string, request_id?: string, tok = h.tokens.tokPrompt) => h.call('POST', '/__dsh_a2a/user/session/stop', tok, { id, request_id }), answers = (did: object): void => { h.setResponder(async ask => { seen.push(ask); return { did } }) }
    for (const [n, [did, told]] of ([
      [{ ok: true, stopped: true, command: 'ended', more: 1 }, { stopped: true, command: 'ended' }], [{ ok: true, stopped: true, command: 'goes-on', resumed: true }, { stopped: true, command: 'goes-on', resumed: true }], [{ ok: true, stopped: false, why: 'helpers' }, { stopped: false, why: 'helpers' }],
    ] as const).entries()) { answers(did); expect(await stop('claude-code:one', `s-${n}`)).toEqual({ status: 200, json: { ok: true, id: 'claude-code:one', ...told, request_id: `s-${n}` } }) }
    expect(seen.map(ask => [ask.does, ask.request, ask.browser])).toEqual([0, 1, 2].map(n => [{ do: 'stop', session: 'claude-code:one' }, `s-${String(n)}`, undefined])); expect(await stop('claude-code:one', 's-0')).toMatchObject({ status: 200, json: { stopped: true, replayed: true } }); expect(seen).toHaveLength(3)
    // What stood in the way there comes back with its reason, and may be tried again under the same number.
    for (const [did, status, told] of [
      [{ ok: false, code: 'window', why: 'draft', error: 'theirs' }, 409, { code: 'window', why: 'draft' }], [{ ok: false, code: 'no-stop', why: 'no-server' }, 409, { code: 'no-stop', why: 'no-server' }],
      [{ ok: false, code: 'unknown-session' }, 404, { code: 'unknown-session' }], [{ ok: false, code: 'no-stop', why: 'toString' }, 502, { code: 'failed' }],
    ] as const) { answers(did); const got = await stop('claude-code:one', 's-again'); expect(got, JSON.stringify(did)).toMatchObject({ status, json: { ok: false, next: expect.any(String), ...told } }); expect(JSON.stringify(got)).not.toContain('theirs') }
    // A stop that was asked for, without its end being seen, is told again under its number, and not asked for a second time: the turn after might be the one that ends.
    seen.length = 0; answers({ ok: false, code: 'stop-unconfirmed' }); const unseen = await stop('claude-code:one', 's-unseen'); expect(unseen).toMatchObject({ status: 503, json: { ok: false, code: 'stop-unconfirmed', next: expect.stringContaining('new request_id') } })
    answers({ ok: true, stopped: true }); expect(await stop('claude-code:one', 's-unseen')).toEqual({ status: 503, json: { ...unseen.json, replayed: true } }); expect(seen).toHaveLength(1); expect(await stop('claude-code:one', 's-new')).toMatchObject({ status: 200, json: { stopped: true } })
    // Where the list says that it cannot be, its machine is not asked.
    seen.length = 0; for (const [id, told] of [['claude-code:older', { code: 'no-stop', why: 'older' }], ['claude-code:away', { code: 'no-stop', why: 'no-entry' }], [alone, { code: 'no-stop', why: 'no-server' }], ['claude-code:odd', { code: 'no-stop', why: 'no-entry' }], ['claude-code:shut', { code: 'window', why: 'window' }]] as const) expect(await stop(id), id).toMatchObject({ status: 409, json: told })
    expect(await stop('claude-code:gone')).toMatchObject({ status: 404, json: { code: 'unknown-session' } }); expect(await stop('claude-code:one', 's-9', h.tokens.tokVoice)).toMatchObject({ status: 403, json: { code: 'owner-delegate-scope' } }); expect(seen).toEqual([])
    expect(readFileSync(h.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.action === 'stop' && line.request_id === 's-again').slice(0, 2)).toMatchObject([{ phase: 'accepted', target: 'claude-code:one' }, { phase: 'delivery-failed', code: 'window', why: 'draft' }])
    // Its machine is not connected: nothing was accepted. Several machines tell of it: nobody knows which one is meant.
    const attic = (id: string) => h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: { id: 'ddeeff001122', name: 'Attic' }, home: '998877665544', sessions: [{ ...row, id, ways: all }] })
    await attic('claude-code:far'); expect(await stop('claude-code:far', 's-far')).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } })
    expect(readFileSync(h.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.request_id === 's-far').map(line => [line.outcome, line.code])).toEqual([['refused', 'machine-silent']])
    await attic('claude-code:one'); expect(await stop('claude-code:one', 's-two')).toMatchObject({ status: 409, json: { code: 'ambiguous-session' } }); expect(seen).toEqual([])
  })

  it('enforces list-only redaction, DSH/ACP boundaries, owner-voice gates, and in-flight coalescing', async () => {
    const h = await startHost()

    // session.list-only delegate strips folder and asks; GET /user/sessions has no openers; GET /user/session/open requires session.owner-voice and returns machines (no here when dshOpen absent)
    const full = await h.call('GET', '/__dsh_a2a/user/sessions', h.tokens.tokVoice)
    const heldFull = (full.json.sessions as Array<Record<string, unknown>>).find(s => s.id === 'antigravity:held-1')!
    expect(heldFull).toMatchObject({ can: ['read', 'say', 'queue', 'stop'], cannot: { steer: 'no-entry' }, folder: '/tmp/work' })
    expect(heldFull.canSteer).toBeUndefined()
    expect(heldFull.cannotSay).toBeUndefined()
    expect((heldFull.waiting as Array<Record<string, unknown>>)[0]?.key).toBe('k1')
    expect(full.json.openers).toBeUndefined()

    const listOnly = await h.call('GET', '/__dsh_a2a/user/sessions', h.tokens.tokList)
    const heldRedacted = (listOnly.json.sessions as Array<Record<string, unknown>>).find(s => s.id === 'antigravity:held-1')!
    expect(heldRedacted.said).toBeUndefined()
    expect(heldRedacted.waiting).toBeUndefined()
    expect(heldRedacted.folder).toBeUndefined()
    expect(heldRedacted.asks).toBeUndefined()
    expect(listOnly.json.openers).toBeUndefined()

    const canOpen = await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokVoice)
    expect(canOpen).toMatchObject({ status: 200, json: { ok: true, machines: [{ machine: h.machine, home: h.home, opens: ['antigravity', 'claude-code'], folders: ['/tmp/work'] }] } })
    expect(canOpen.json.here).toBeUndefined()
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokList)).toMatchObject({ status: 403, json: { code: 'owner-delegate-scope' } })
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokPrompt)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokLegacy)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })

    // Non-held scanned session: prompt stays on sayInWindow (504 machine-silent), answer(option) returns 409 not-held; a stop says that nothing can be typed there
    expect(await h.call('POST', '/__dsh_a2a/user/session/prompt', h.tokens.tokVoice, { id: 'claude-code:scan-1', mode: 'queue', text: 'hi', speaker: OWNER_SPEAKER, request_id: 'w-scan', browser: BROWSER })).toMatchObject({ status: 504, json: { code: 'machine-silent' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/stop', h.tokens.tokPrompt, { id: 'claude-code:scan-1' })).toMatchObject({ status: 409, json: { code: 'window', why: 'off' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { id: 'claude-code:scan-1', key: 'k1', option: 'once', speaker: OWNER_SPEAKER, request_id: 'a-scan', browser: BROWSER })).toMatchObject({ status: 409, json: { code: 'not-held' } })

    // Reusing stop request_id across held and DSH sessions conflicts 409
    h.setResponder(async () => ({ did: { ok: true, stopped: true } }))
    expect(await h.call('POST', '/__dsh_a2a/user/session/stop', h.tokens.tokPrompt, { id: 'antigravity:held-1', request_id: 's-1' })).toMatchObject({ status: 200, json: { ok: true, stopped: true } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/stop', h.tokens.tokPrompt, { id: h.dshId, request_id: 's-1' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })

    // Shared ownerOnlySpeaker checks + DSH option -> 400 option + harness: 'dsh' -> 409 harness
    expect(ownerOnlySpeaker({ kind: 'bad', id: 'x', name: 'x' }, { delegate: { id: null, name: 'browser-owner' }, callerTaint: '' })).toMatchObject({ status: 400, code: 'speaker' })
    expect(ownerOnlySpeaker({ kind: 'agent', id: 'a1', name: 'bot' }, { delegate: { id: null, name: 'browser-owner' }, callerTaint: '' })).toMatchObject({ status: 403, code: 'owner-voice-required' })
    expect(ownerOnlySpeaker(OWNER_SPEAKER, { delegate: { id: null, name: 'browser-owner' }, callerTaint: '' })).toEqual({ ok: true, speaker: OWNER_SPEAKER })
    const ansReq = { id: 'antigravity:held-1', key: 'k1', option: 'once', speaker: OWNER_SPEAKER, request_id: 'ans-g', browser: BROWSER }
    for (const tok of [h.tokens.tokLegacy, h.tokens.tokPrompt]) {
      expect(await h.call('POST', '/__dsh_a2a/user/session/answer', tok, ansReq)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    }
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...ansReq, speaker: undefined })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...ansReq, id: 'session-0000000000000001' })).toMatchObject({ status: 400, json: { code: 'option' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...ansReq, answers: [{ id: 'q1', selected: ['Alpha'] }] })).toMatchObject({ status: 400, json: { code: 'answers' } })
    const dshAns = await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { id: h.dshId, key: 'dsh-q-1', answers: [{ id: 'q1', selected: ['Alpha'] }], speaker: OWNER_SPEAKER })
    expect(dshAns).toMatchObject({ status: 200, json: { ok: true, id: h.dshId, key: 'dsh-q-1', taken: true } })
    expect(h.dshAnswered).toEqual([{ id: h.dshId, key: 'dsh-q-1', answers: [{ id: 'q1', selected: ['Alpha'] }] }])

    // Concurrent in-flight identical request_id coalesces to 1 remote call, in-flight conflict returns 409, settled replay returns 200
    let ansCount = 0
    // Concurrent HTTP requests can arrive out of order. Hold the first at the machine until the conflict has a response.
    const pickedUp = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    h.setResponder(async () => { ansCount++; pickedUp.resolve(); await finish.promise; return { did: { ok: true, taken: true } } })
    const answer = (option = ansReq.option) => h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...ansReq, option, request_id: 'ans-coal' })
    const first = answer()
    await pickedUp.promise
    const [a1, a2, aConflictInFlight] = await Promise.all([first, answer(), answer('deny').finally(() => finish.resolve())])
    expect(ansCount).toBe(1)
    expect([a1.status, a2.status]).toEqual([200, 200])
    expect(a1.json.replayed).toBeUndefined()
    expect(a2.json.replayed).toBe(true)
    expect(aConflictInFlight).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/answer', h.tokens.tokVoice, { ...ansReq, request_id: 'ans-coal' })).toMatchObject({ status: 200, json: { ok: true, taken: true, replayed: true } })
    expect(ansCount).toBe(1)

    // Open: owner-voice refusals, unsupported harness -> 409 harness, harness: 'dsh' without dshOpen -> 501 no-open-api, allowlist folder, onBehalfOf isolation, audit privacy
    const openReq = { machine: h.machine.id, home: h.home, harness: 'antigravity', folder: '/tmp/work', speaker: OWNER_SPEAKER, request_id: 'op-base', browser: BROWSER }
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokPrompt, openReq)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...openReq, harness: 'codex', request_id: 'op-codex' })).toMatchObject({ status: 409, json: { code: 'harness' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-1', speaker: OWNER_SPEAKER, request_id: 'op-dsh' })).toMatchObject({ status: 501, json: { code: 'no-open-api' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...openReq, folder: '/etc', request_id: 'op-etc' })).toMatchObject({ status: 400, json: { code: 'folder' } })
    // One machine may have the sessions of two people: it is named with the home folder it told of.
    for (const [i, home] of [undefined, '665544332211'].entries()) expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...openReq, home, request_id: `op-home-${i}` })).toMatchObject({ status: 404, json: { code: 'unknown-machine' } })
    h.setResponder(async () => ({ did: { ok: true, id: 'antigravity:new-1' } }))
    const o1 = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...openReq, request_id: 'op-1' }, { [ON_BEHALF_OF_HEADER]: JSON.stringify({ id: 'u1', name: 'A' }) })
    expect(o1).toMatchObject({ status: 200, json: { ok: true, id: 'antigravity:new-1' } })
    expect(readFileSync(h.auditPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(r => r.action === 'open').slice(-2).map(r => [r.phase, r.target, r.harness])).toEqual([['accepted', undefined, 'antigravity'], ['delivered', 'antigravity:new-1', 'antigravity']])
    const oConflict = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { ...openReq, request_id: 'op-1' }, { [ON_BEHALF_OF_HEADER]: JSON.stringify({ id: 'u2', name: 'B' }) })
    expect(oConflict).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(readFileSync(h.auditPath, 'utf8')).not.toContain(BROWSER.id)

    // Closed default assistant write allowlist refuses /open; all new refusal codes have non-fallback next steps
    expect(typeof parseAssistantScope({ enabled: true, allow: ['api'], apiWriteAllow: ['/__dsh_a2a/user/session/open'] })).toBe('string')
    const fb = userSessionRefusalNext('__unknown__')
    for (const c of ['not-held', 'option', 'unknown-machine', 'harness', 'not-signed-in', 'folder', 'failed']) {
      expect(userSessionRefusalNext(c)).not.toBe(fb)
    }
  })

  it('returns unified 504 machine-silent on offline/timeout and releases request_id so retry asks the machine again', async () => {
    const reports = new MachineReports('', () => 1_760_000_000_000)
    const parsedRep = readMachineReport({ machine: { id: '112233445566', name: 'laptop' }, home: 'aabbccddeeff', opens: ['antigravity'], folders: ['/tmp/work'], sessions: [] })
    if (typeof parsedRep === 'string') throw new Error(parsedRep)
    reports.take(parsedRep.report, 'rep1')
    const stubProof = { ok: true, delegate: { id: 'voc1', name: 'voice' }, scope: ['session.owner-voice'], commit: () => true } as never
    const baseOpen = { machine: '112233445566', home: 'aabbccddeeff', harness: 'antigravity', folder: '/tmp/work', speaker: OWNER_SPEAKER, browser: BROWSER }
    const offline = await heldOpen({
      reports, asks: { hears: () => false, does: async () => undefined } as never,
      stopIdem: new PromptIdempotency(), answerIdem: new PromptIdempotency(), openIdem: new PromptIdempotency(), renameIdem: new PromptIdempotency(),
      auditRefusal: () => {},
    }, stubProof, baseOpen, { auditRequestId: 'aud-off', clientRequestId: 'open-off-1' })
    expect(offline).toMatchObject({ status: 504, response: { ok: false, code: 'machine-silent', error: 'laptop did not answer in time', next: expect.stringContaining('same request_id') } })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const h = await startHost()
      let calls = 0
      let markPickedUp!: () => void
      const pickedUp = new Promise<void>(r => { markPickedUp = r })
      h.setResponder(async () => {
        calls++
        if (calls === 1) { markPickedUp(); return null }
        return { did: { ok: true, id: 'antigravity:retried-1' } }
      })
      const body = { machine: h.machine.id, home: h.home, harness: 'antigravity', folder: '/tmp/work', speaker: OWNER_SPEAKER, request_id: 'open-timeout-1', browser: BROWSER }
      const p1 = h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, body)
      await pickedUp
      await vi.advanceTimersByTimeAsync(31_000)
      expect(await p1).toMatchObject({ status: 504, json: { code: 'machine-silent', next: expect.stringContaining('same request_id') } })
      const p2 = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, body)
      expect(p2).toMatchObject({ status: 200, json: { ok: true, id: 'antigravity:retried-1' } })
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('handles does throw without unhandledRejection, drops asks+queued when lost, and accepts 8 full-asks sessions under 2 MiB', async () => {
    const unhandled: unknown[] = [], logged: string[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let now = 1_760_000_000_000
      const reports = new MachineReports('', () => now)
      const parsed = readMachineReport({
        machine: { id: 'aabbccddeeff', name: 'mac-err' }, home: '112233445566',
        opens: ['antigravity'], folders: ['/tmp/w'],
        sessions: [{
          id: 'antigravity:s1', name: 's1', harness: 'antigravity', state: 'idle', say: true, folder: '/tmp/w', asksFirst: true, queued: 2,
          asks: [{ key: 'k1', at: now, kind: 'execute', title: 'run', command: 'echo 1', options: [{ key: 'o1', kind: 'allow_once', name: 'Allow' }] }],
        }],
      })
      if (typeof parsed === 'string') throw new Error(parsed)
      reports.take(parsed.report, 'rep1')

      now += MACHINE_LOST_MS + 1_000
      const lostRow = reports.sessions().find(s => s.id === 'antigravity:s1')
      expect(lostRow?.state).toBe('lost')
      expect(lostRow?.asks).toBeUndefined()
      expect(lostRow?.queued).toBeUndefined()

      now -= MACHINE_LOST_MS + 1_000
      const out = await heldOpen({
        reports,
        asks: { hears: () => true, does: async () => { throw new Error('boom-does') } } as never,
        stopIdem: new PromptIdempotency(), answerIdem: new PromptIdempotency(), openIdem: new PromptIdempotency(), renameIdem: new PromptIdempotency(),
        auditRefusal: () => {},
      }, { ok: true, delegate: { id: 'voc1', name: 'voice' }, scope: ['session.owner-voice'], commit: () => true } as never, {
        machine: 'aabbccddeeff', home: '112233445566', harness: 'antigravity', folder: '/tmp/w', speaker: OWNER_SPEAKER, browser: BROWSER,
      }, { auditRequestId: 'aud-1', clientRequestId: 'req-throw-1' })
      await new Promise(r => setImmediate(r))
      expect(out).toMatchObject({ status: 500, response: { ok: false, code: 'deliver-failed' } })
      // What breaks before a machine is asked is told to the log, and the same request may be sent again.
      const openIdem = new PromptIdempotency()
      const broken = await heldOpen({
        reports, asks: { hears: () => true } as never, stopIdem: new PromptIdempotency(), answerIdem: new PromptIdempotency(), openIdem, renameIdem: new PromptIdempotency(), auditRefusal: () => {}, warn: m => { logged.push(m) },
        dshOpen: { service: () => { throw new Error('boom-host') } } as never,
      }, { ok: true, delegate: { id: 'voc1', name: 'voice' }, scope: ['session.owner-voice'], commit: () => true } as never, { harness: 'dsh', workspace: 'ws-1', speaker: OWNER_SPEAKER }, { auditRequestId: 'aud-2', clientRequestId: 'req-throw-2' })
      expect(broken).toMatchObject({ status: 500, response: { ok: false, code: 'deliver-failed' } })
      expect(JSON.stringify(broken)).not.toContain('boom-host')
      expect([logged.length, logged[0]?.includes('boom-host'), openIdem.lookup('req-throw-2')]).toEqual([1, true, undefined])
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    const h = await startHost()
    const payload = {
      machine: { id: 'ccddee112233', name: 'mac-8full' },
      home: '665544332211',
      sessions: Array.from({ length: 8 }, (_, s) => ({
        id: `antigravity:full-${s}`, name: `满载会话${s}`, harness: 'antigravity', state: 'stopped', why: 'dialog',
        ...heldRow({
          id: `antigravity:full-${s}`, harness: 'antigravity', folder: '/tmp/work', name: `满载会话${s}`, state: 'stopped', why: 'dialog',
          asksFirst: true, running: true, mtimeMs: 100, waits: [],
          asks: Array.from({ length: 10 }, (_, k) => ({
            key: `k-${s}-${k}`, at: 1000 + k, kind: 'edit', title: '确认修改'.repeat(60), command: '令'.repeat(4_500),
            changes: Array.from({ length: 10 }, (_, c) => ({ path: `/tmp/work/f${c}.ts`, before: '旧'.repeat(4_000), after: '新'.repeat(4_000) })),
            options: [{ key: 'o1', kind: 'allow_once', name: 'Allow' }],
          })),
        }),
      })),
    }
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThan(REPORT_BODY_MAX_BYTES)
    const rep = await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, payload)
    expect(rep).toMatchObject({ status: 200, json: { ok: true, count: 8 } })
  })

  it('renames reported sessions over does with older/can/ambiguous/silent/idempotency/unconfirmed/privacy enforcement', async () => {
    const h = await startHost(), seen: Array<Record<string, unknown>> = [], path = '/__dsh_a2a/user/session/rename'
    const codexId = 'codex:0a1b2c3d-1111-4222-8333-444455556666', piId = 'pi-web:1a2b3c4d-1111-4222-8333-444455556666'
    // 1. Older reporter (no `renames: true`): `can` omits `rename`, hard-calling returns 409 older
    expect(await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, {
      machine: h.machine, home: h.home,
      sessions: [{ id: 'claude-code:old-1', harness: 'claude-code', name: 'Old', state: 'idle', say: true }],
    })).toMatchObject({ status: 200 })
    const listCan = async () => Object.fromEntries(((await h.call('GET', '/__dsh_a2a/user/sessions', h.tokens.tokVoice)).json.sessions as Array<Record<string, unknown>>).map(r => [r.id, r.can]))
    expect((await listCan())['claude-code:old-1']).not.toContain('rename')
    const rn = (over: Record<string, unknown> = {}, tok = h.tokens.tokVoice) => h.call('POST', path, tok, {
      id: 'claude-code:old-1', name: 'New pier', speaker: OWNER_SPEAKER, request_id: 'rn-0', browser: BROWSER, ...over,
    })
    expect(await rn()).toMatchObject({ status: 409, json: { ok: false, code: 'older' } })

    // 2. New reporter (`renames: true`): eligible rows get `rename` in `can`; held/muted/dialog/exited/pi-offline do not
    expect(await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, {
      machine: h.machine, home: h.home, renames: true,
      sessions: [
        { id: 'claude-code:win-1', harness: 'claude-code', name: 'Win', state: 'idle', say: true, rename: true },
        { id: 'claude-code:muted-1', harness: 'claude-code', name: 'Muted', state: 'idle', mute: 'off' },
        { id: 'claude-code:dlg-1', harness: 'claude-code', name: 'Dlg', state: 'stopped', why: 'dialog', say: true },
        { id: 'claude-code:box-1', harness: 'claude-code', name: 'Box', state: 'working', say: true, ways: { steer: true, queue: true, stop: 'dialog' } },
        { id: 'antigravity:held-1', harness: 'antigravity', name: 'Held', state: 'idle', say: true, folder: '/tmp/w', asksFirst: true, rename: true },
        { id: codexId, harness: 'codex', name: 'Codex', state: 'idle', rename: true },
        { id: piId, harness: 'pi-web', name: 'Pi', state: 'idle' },
      ],
    })).toMatchObject({ status: 200 })
    const cans = await listCan()
    expect(cans['claude-code:win-1']).toContain('rename')
    expect(cans[codexId]).toContain('rename')
    for (const no of ['claude-code:muted-1', 'claude-code:dlg-1', 'claude-code:box-1', 'antigravity:held-1', piId]) expect(cans[no], no).not.toContain('rename')

    // Refusals before reaching machine: auth, deputy, browser, request_id, name, unknown, muted, dialog, held, pi-offline
    expect(await rn({ id: 'claude-code:win-1' }, h.tokens.tokPrompt)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await rn({ id: 'claude-code:win-1', speaker: DEPUTY_SPEAKER }, h.tokens.tokBoth)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await rn({ id: 'claude-code:win-1', browser: undefined })).toMatchObject({ status: 400, json: { code: 'browser' } })
    expect(await rn({ id: 'claude-code:win-1', request_id: undefined })).toMatchObject({ status: 400, json: { code: 'request-id' } })
    expect(await rn({ id: 'claude-code:win-1', name: '   \r\n\u202e' })).toMatchObject({ status: 400, json: { code: 'name' } })
    expect(await rn({ id: 'claude-code:win-1', name: 'x'.repeat(101) })).toMatchObject({ status: 400, json: { code: 'name' } })
    expect(await rn({ id: 'claude-code:missing' })).toMatchObject({ status: 404, json: { code: 'unknown-session' } })
    expect(await rn({ id: 'claude-code:muted-1' })).toMatchObject({ status: 409, json: { code: 'window', why: 'off' } })
    for (const id of ['claude-code:dlg-1', 'claude-code:box-1']) expect(await rn({ id })).toMatchObject({ status: 409, json: { code: 'window', why: 'dialog' } })
    expect(await rn({ id: 'antigravity:held-1' })).toMatchObject({ status: 409, json: { code: 'window', why: 'window' } })
    expect(await rn({ id: piId })).toMatchObject({ status: 409, json: { code: 'window', why: 'closed' } })
    expect(seen).toEqual([])

    // 3. Success (`shows: 'now'` & Codex `shows: 'reopen'`), replay, conflict on different name, and privacy (zero name text in audit)
    const SECRET_NAME = 'SecretDock_8842'
    h.setResponder(async ask => { seen.push(ask); const d = ask.does as { name: string; session: string }; return { did: { ok: true, name: d.name, shows: d.session.startsWith('codex:') ? 'reopen' : 'now' } } })
    expect(await rn({ id: 'claude-code:win-1', name: `  ${SECRET_NAME}\n  `, request_id: 'rn-win' })).toEqual({ status: 200, json: { ok: true, id: 'claude-code:win-1', name: SECRET_NAME, shows: 'now', request_id: 'rn-win' } })
    expect(await rn({ id: 'claude-code:win-1', name: SECRET_NAME, request_id: 'rn-win' })).toEqual({ status: 200, json: { ok: true, id: 'claude-code:win-1', name: SECRET_NAME, shows: 'now', request_id: 'rn-win', replayed: true } })
    expect(await rn({ id: 'claude-code:win-1', name: 'Different dock', request_id: 'rn-win' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(await rn({ id: codexId, name: 'Codex dock', request_id: 'rn-codex' })).toEqual({ status: 200, json: { ok: true, id: codexId, name: 'Codex dock', shows: 'reopen', request_id: 'rn-codex' } })
    expect(seen).toHaveLength(2)
    expect(readFileSync(h.auditPath, 'utf8')).not.toContain(SECRET_NAME)
    expect(readFileSync(h.auditPath, 'utf8')).not.toContain('Codex dock')

    // 4. `503 rename-unconfirmed` keeps the request_id so retries do not re-type
    seen.length = 0
    h.setResponder(async ask => { seen.push(ask); return { did: { ok: false, code: 'rename-unconfirmed' } } })
    const unconf = await rn({ id: 'claude-code:win-1', name: 'Wait dock', request_id: 'rn-unconf' })
    expect(unconf).toMatchObject({ status: 503, json: { ok: false, code: 'rename-unconfirmed' } })
    h.setResponder(async ask => { seen.push(ask); return { did: { ok: true, name: 'Wait dock', shows: 'now' } } })
    expect(await rn({ id: 'claude-code:win-1', name: 'Wait dock', request_id: 'rn-unconf' })).toEqual({ status: 503, json: { ...unconf.json, replayed: true } })
    expect(seen).toHaveLength(1)

    // 5. Machine silent (504) & duplicate reporter (409 ambiguous-session)
    const attic = (sessions: object[]) => h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: { id: 'ddeeff001122', name: 'Attic' }, home: '998877665544', renames: true, sessions })
    await attic([{ id: 'claude-code:far-1', harness: 'claude-code', name: 'Far', state: 'idle', say: true, rename: true }])
    expect(await rn({ id: 'claude-code:far-1', name: 'Far new', request_id: 'rn-far' })).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } })
    await attic([{ id: 'claude-code:win-1', harness: 'claude-code', name: 'Win', state: 'idle', say: true, rename: true }])
    expect(await rn({ id: 'claude-code:win-1', name: 'Dup new', request_id: 'rn-dup' })).toMatchObject({ status: 409, json: { code: 'ambiguous-session' } })
  })

  it('says what a session in a window of another machine can run on, and gives it what its owner chose there: once for one number, and for nobody else', async () => {
    const h = await startHost(), { tokModel, tokModelOnly } = h.tokens, seen: Array<Record<string, unknown>> = [], path = '/__dsh_a2a/user/session/model', win = 'claude-code:win-1', codex = 'codex:0a1b2c3d-1111-4222-8333-444455556666'
    const all = { steer: true, queue: true, stop: true, recall: true, model: true }, row = { harness: 'claude-code', name: 'x', state: 'idle', say: true, ways: all }
    expect(await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: h.machine, home: h.home, sessions: [
      { ...row, id: win }, { ...row, id: 'claude-code:old-1', ways: { ...all, model: undefined } }, { ...row, id: 'claude-code:off-1', say: undefined, mute: 'off' }, { ...row, id: 'claude-code:dialog-1', say: undefined, mute: 'dialog', state: 'stopped', why: 'dialog' },
      { ...row, id: 'claude-code:box-1', state: 'working', ways: { ...all, stop: 'dialog', model: 'dialog' } }, { ...row, id: 'claude-code:held-1', folder: '/tmp/w', asksFirst: true }, { ...row, id: codex, harness: 'codex', delivery: 'native' }] })).toMatchObject({ status: 200, json: { count: 7 } })
    const rows = Object.fromEntries(((await h.call('GET', '/__dsh_a2a/user/sessions', h.tokens.tokVoice)).json.sessions as Array<{ id: string; can: string[]; cannot?: Record<string, string> }>).map(one => [one.id, one])), why = (id: string): string | undefined => rows[id]!.cannot?.model
    expect(rows[win]!.can.at(-1)).toBe('model'); expect(why(win)).toBeUndefined()
    expect(['old-1', 'off-1', 'dialog-1', 'box-1', 'held-1'].map(id => why(`claude-code:${id}`)).concat(why(codex))).toEqual(['older', 'off', 'dialog', 'dialog', 'no-entry', 'no-entry'])

    const levels = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], models = [{ provider: 'claude-code', id: 'opus', name: 'Opus', note: 'Opus 5.6', efforts: levels, defaultEffort: 'medium' }, { provider: 'claude-code', id: 'sonnet', name: 'Sonnet', efforts: levels }]
    const was = { provider: 'claude-code', model: 'opus', name: 'Opus 5.6', effort: 'medium' }, current = { provider: 'claude-code', model: 'sonnet', name: 'Sonnet 5.6', effort: 'high' }
    const look = (id: string, token = tokModel): ReturnType<typeof h.call> => h.call('GET', `${path}?id=${id}`, token), choose = (over: Record<string, unknown> = {}, token = tokModel): ReturnType<typeof h.call> => h.call('POST', path, token, { id: win, provider: 'claude-code', model: 'sonnet', effort: 'high', speaker: OWNER_SPEAKER, request_id: 'm-0', browser: BROWSER, ...over })
    h.setResponder(async ask => { seen.push(ask); return { did: { ok: true, current: was, models: [...models, { id: 'nameless' }], theirs: 'x' } } })
    expect(await look(win)).toEqual({ status: 200, json: { ok: true, id: win, current: was, models, touches: [] } }); expect(seen.splice(0)).toMatchObject([{ does: { do: 'models', session: win } }])
    h.setResponder(async ask => { seen.push(ask); return { did: { ok: true, models: [] } } }); expect(await look(win)).toEqual({ status: 200, json: { ok: true, id: win, models: [], touches: [] } }); seen.splice(0)

    // Whoever may not bring the owner's own words neither sees the list nor chooses from it, and none of these reaches the machine.
    for (const token of [tokModelOnly, h.tokens.tokLegacy]) { expect(await look(win, token)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } }); expect(await choose({}, token)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } }) }
    for (const token of [h.tokens.tokVoice, h.tokens.tokBoth, h.tokens.tokPrompt]) for (const answer of [await look(win, token), await choose({}, token)]) expect(answer.status).toBe(403)
    for (const [over, status, code] of [[{ speaker: DEPUTY_SPEAKER }, 403, 'owner-voice-required'], [{ speaker: { kind: 'agent', id: 'a', name: 'b' } }, 403, 'owner-voice-required'], [{ speaker: undefined }, 403, 'owner-voice-required'], [{ browser: undefined }, 400, 'browser'], [{ request_id: undefined }, 400, 'request-id'], [{ request_id: 'x y' }, 400, 'request-id'],
      [{ model: undefined }, 400, 'model'], [{ model: 'a\nb' }, 400, 'model'], [{ effort: 5 }, 400, 'effort'], [{ provider: undefined }, 400, 'model'], [{ provider: 'codex' }, 400, 'model'], [{ id: 'claude-code:' }, 400, 'id']] as const) expect(await choose(over), JSON.stringify(over)).toMatchObject({ status, json: { ok: false, code } })
    for (const [id, status, more] of [['claude-code:none', 404, { code: 'unknown-session' }], ['claude-code:off-1', 409, { code: 'window', why: 'off' }], ['claude-code:dialog-1', 409, { code: 'window', why: 'dialog' }], ['claude-code:box-1', 409, { code: 'window', why: 'dialog' }], ['claude-code:held-1', 409, { code: 'no-model', why: 'no-entry' }], [codex, 409, { code: 'no-model', why: 'no-entry' }], ['claude-code:old-1', 409, { code: 'no-model', why: 'older' }]] as const)
      for (const answer of [await look(id), await choose({ id, provider: id.split(':')[0] })]) { expect(answer, id).toMatchObject({ status, json: more }); expect(answer.json.next, id).toEqual(expect.any(String)) }
    expect(seen).toEqual([])

    h.setResponder(async ask => { seen.push(ask); return { did: { ok: true, was, current, from: { model: 'next', effort: 'turn' }, theirs: 'x' } } })
    const done = { ok: true, id: win, was, current, from: { model: 'next', effort: 'turn' }, request_id: 'm-1' }
    expect(await choose({ request_id: 'm-1' })).toEqual({ status: 200, json: done }); expect(await choose({ request_id: 'm-1' })).toEqual({ status: 200, json: { ...done, replayed: true } })
    expect(await choose({ request_id: 'm-1', effort: 'low' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(seen.splice(0)).toMatchObject([{ does: { do: 'model', session: win, model: 'sonnet', effort: 'high', speaker: OWNER_SPEAKER }, request: 'm-1', browser: { mark: BROWSER_MARK, name: BROWSER.name } }])
    await choose({ request_id: 'm-2', effort: undefined }); expect(seen.splice(0).map(ask => ask.does)).toEqual([{ do: 'model', session: win, model: 'sonnet', speaker: OWNER_SPEAKER }])
    const lines = (action: string): Array<Record<string, unknown>> => readFileSync(h.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.action === action)
    expect(lines('model').filter(line => line.request_id === 'm-1').map(({ outcome, target, model, code }) => [outcome, target, model ?? code])).toEqual([['model-requested', win, { provider: 'claude-code', model: 'sonnet', effort: 'high' }], ['refused', win, 'request-id-conflict']])
    expect(lines('model-look').map(line => [line.target, line.code]).slice(0, 3)).toEqual([[win, undefined], [win, undefined], [win, 'owner-voice-required']]); expect(readFileSync(h.auditPath, 'utf8')).not.toContain(BROWSER.id)

    // What the machine says no to is asked for again under the same number; what may have been done there is not.
    for (const [did, status, json, times] of [[{ ok: false, code: 'model-unavailable', models }, 409, { code: 'model-unavailable', models }, 2], [{ ok: false, code: 'window', why: 'draft' }, 409, { code: 'window', why: 'draft' }, 2], [{ ok: false, code: 'browser-asks', confirm: 'ABCD' }, 409, { code: 'browser-asks', confirm: 'ABCD' }, 2], [{ ok: false, code: 'model-unconfirmed' }, 503, { code: 'model-unconfirmed' }, 1]] as const) {
      seen.length = 0; h.setResponder(async ask => { seen.push(ask); return { did } }); const request_id = `m-${String(json.code)}`
      const first = await choose({ request_id }); expect(first).toMatchObject({ status, json: { ok: false, ...json } }); expect(first.json.next).toEqual(expect.any(String))
      const second = await choose({ request_id }); expect(second.status).toBe(status); expect(second.json.replayed).toBe(times === 1 ? true : undefined); expect(seen).toHaveLength(times)
    }
    const attic = (sessions: object[]): ReturnType<typeof h.call> => h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: { id: 'ddeeff001122', name: 'Attic' }, home: '998877665544', sessions })
    await attic([{ ...row, id: 'claude-code:far-1' }]); for (const answer of [await look('claude-code:far-1'), await choose({ id: 'claude-code:far-1', request_id: 'm-far' })]) expect(answer).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } })
    await attic([{ ...row, id: win }]); for (const answer of [await look(win), await choose({ request_id: 'm-two' })]) expect(answer).toMatchObject({ status: 409, json: { code: 'ambiguous-session' } })
  })

  it('lets the owner, and nobody else, say that a session opened from here asks no more, or asks again: once for one number, with who and when', async () => {
    const h = await startHost(), { tokVoice } = h.tokens, seen: Array<Record<string, any>> = [], path = '/__dsh_a2a/user/session/asks', id = 'claude-code:held-1', at = 1_760_000_000_500
    const held = { harness: 'claude-code', name: 'x', state: 'idle', say: true, folder: '/tmp/w', asksFirst: true, ways: { steer: 'no-entry', queue: true, stop: true, recall: true, asks: true } }, { folder: _f, asksFirst: _a, ...window } = held
    const ask = { key: 'k1', at, kind: 'execute', title: 'Run', command: 'echo ok', options: [{ key: 'once', kind: 'allow_once', name: 'Allow once' }] }
    expect(await h.call('POST', '/__dsh_a2a/user/sessions', h.tokens.tokRep, { machine: h.machine, home: h.home, sessions: [
      { ...held, id, skipped: true }, { ...held, id: 'claude-code:asking-1', state: 'stopped', why: 'dialog', asks: [ask] }, { ...held, id: 'claude-code:old-1', ways: { ...held.ways, asks: undefined } },
      { ...held, id: 'claude-code:off-1', asksFirst: false, asksSince: { at, by: 'Owner', more: 1 } }, { ...window, id: 'claude-code:win-1' },
      { ...window, id: 'claude-code:shut-1', state: 'stopped', why: 'exited', say: undefined, mute: 'exited', skipped: true }, { ...window, id: 'claude-code:open-1', skipped: true },
    ] })).toMatchObject({ status: 200 })
    const rows = Object.fromEntries(((await h.call('GET', '/__dsh_a2a/user/sessions', tokVoice)).json.sessions as Array<Record<string, any>>).map(row => [String(row.id).slice('claude-code:'.length), row]))
    expect(Object.entries(rows).filter(([, row]) => row.can?.includes('asks')).map(([name]) => name)).toEqual(['asking-1', 'held-1', 'off-1']); expect(rows['old-1']!.cannot.asks).toBe('older'); expect(rows['win-1']!.cannot ?? {}).not.toHaveProperty('asks')
    expect(rows['off-1']).toMatchObject({ asksFirst: false, asksSince: { at, by: 'Owner' } }); expect(rows['off-1']!.asksSince).not.toHaveProperty('more'); expect(['shut-1', 'open-1', 'win-1', 'held-1'].map(name => rows[name]!.skipped)).toEqual([true, true, undefined, undefined])

    const press = (over: Record<string, unknown> = {}, token = tokVoice): ReturnType<typeof h.call> => h.call('POST', path, token, { session: id, asks_first: false, request_id: 'a-1', speaker: OWNER_SPEAKER, browser: BROWSER, ...over })
    h.setResponder(async what => { seen.push(what); return { did: { ok: true, asksFirst: what.does!.asksFirst, at, by: 'Owner', theirs: 'x' } } })
    // None of these reaches the machine: who may not bring the owner's own words, an agent in the owner's place, an agent, nobody named, no browser, no number, no clear word.
    for (const token of [h.tokens.tokLegacy, h.tokens.tokPrompt, h.tokens.tokDeputy, h.tokens.tokModelOnly, h.tokens.tokList, h.tokens.tokRep]) expect((await press({}, token)).status).toBe(403)
    for (const [over, status, code] of [[{ speaker: DEPUTY_SPEAKER }, 403, 'owner-voice-required'], [{ speaker: { kind: 'agent', id: 'a', name: 'b' } }, 403, 'owner-voice-required'], [{ speaker: undefined }, 403, 'owner-voice-required'],
      [{ browser: undefined }, 400, 'browser'], [{ request_id: undefined }, 400, 'request-id'], [{ asks_first: undefined }, 400, 'asks_first'], [{ asks_first: 'no' }, 400, 'asks_first'], [{ session: 'claude-code:' }, 400, 'session'],
      [{ session: 'claude-code:none' }, 404, 'unknown-session'], [{ session: 'claude-code:win-1' }, 409, 'not-held'], [{ session: 'claude-code:shut-1' }, 409, 'not-held'], [{ session: 'claude-code:old-1' }, 409, 'no-asks']] as const) {
      const answer = await press(over); expect(answer, code).toMatchObject({ status, json: { ok: false, code } }); if (status !== 400) expect(answer.json.next, code).toEqual(expect.any(String))
    }
    expect(seen).toEqual([]); expect((await press({ session: 'claude-code:old-1' })).json).toMatchObject({ why: 'older' })

    const done = { ok: true, session: id, asks_first: false, at, by: 'Owner', request_id: 'a-1' }
    expect(await press()).toEqual({ status: 200, json: done }); expect(await press()).toEqual({ status: 200, json: { ...done, replayed: true } }); expect(await press({ asks_first: true })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(seen.splice(0)).toMatchObject([{ does: { do: 'asks', session: id, asksFirst: false, speaker: OWNER_SPEAKER }, request: 'a-1', browser: { mark: BROWSER_MARK, name: BROWSER.name } }])
    expect((await press({ asks_first: true, request_id: 'a-2' })).json).toMatchObject({ ok: true, asks_first: true }); expect(await press({ session: 'claude-code:asking-1', request_id: 'a-3' })).toMatchObject({ status: 200 })
    const lines = readFileSync(h.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>).filter(line => line.action === 'asks' && line.outcome === 'asks-requested')
    expect(lines.map(line => [line.target, line.asksFirst, line.speaker?.name, line.browser?.name, line.request_id])).toEqual([[id, false, 'Owner', BROWSER.name, 'a-1'], [id, true, 'Owner', BROWSER.name, 'a-2'], ['claude-code:asking-1', false, 'Owner', BROWSER.name, 'a-3']])
    // A machine that says another thing holds than what was asked for has not done it.
    h.setResponder(async () => ({ did: { ok: true, asksFirst: true, at } })); expect(await press({ request_id: 'a-4' })).toMatchObject({ status: 502, json: { ok: false, code: 'failed' } })
  })

  it('asks nothing of the machine before it was written down here who wants that', async () => {
    const does = vi.fn(async () => undefined), row = { id: 'claude-code:held-1', harness: 'claude-code', name: 'x', state: 'idle', say: true, folder: '/tmp/w', asksFirst: true, ways: { steer: 'no-entry', queue: true, stop: true, recall: true, asks: true }, reporter: 'r', machine: { id: 'm', name: 'm' } }
    const d = { reports: { sessions: () => [row] }, asks: { hears: () => true, does }, asksIdem: new PromptIdempotency(), auditRefusal: vi.fn() }, commit = vi.fn(() => false), answer = await heldAsks(d as never, { delegate: undefined, scope: undefined, commit } as never, { session: 'claude-code:held-1', asks_first: false, speaker: OWNER_SPEAKER, browser: BROWSER }, { ok: true, clientRequestId: 'w-1', auditRequestId: 'w-1' } as never)
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ action: 'asks', asksFirst: false })); expect(answer).toMatchObject({ status: 503, auditRefused: true }); expect(does).not.toHaveBeenCalled()
  })

  /** A host that is told of sessions of another machine, one of them in a window there, and the owner who opens that to an agent. */
  const opening = async (ended?: (delegate: string) => boolean) => {
    const h = await startHost(ended), win = 'claude-code:win-1', HELPER = { id: 'mcp:helper', name: '小帮手' }, seen: Array<Record<string, any>> = [], row = { harness: 'claude-code', name: 'x', state: 'idle', say: true, ways: { steer: true, queue: true, stop: true, recall: true } }
    const open = (session = win, more: object = {}): object => ({ session, ...HELPER, at: 1_759_999_000_000, by: 'voc1', ...more }), post = (path: string, body: object, token: string): ReturnType<typeof h.call> => h.call('POST', `/__dsh_a2a/user/${path}`, token, body)
    return {
      ...h, win, HELPER, seen, row, open, post,
      tells: (lets?: object[], sessions: object[] = [{ ...row, id: win }], of: object = { machine: h.machine, home: h.home }) => post('sessions', { ...of, ...(lets === undefined ? {} : { lets }), sessions }, h.tokens.tokRep),
      rows: async (token = h.tokens.tokVoice): Promise<Record<string, Record<string, any>>> => Object.fromEntries(((await h.call('GET', '/__dsh_a2a/user/sessions', token)).json.sessions as Array<{ id: string }>).map(one => [one.id, one])),
      opens: (over: Record<string, unknown> = {}, token = h.tokens.tokVoice) => post('session/lets', { id: win, agent: HELPER, on: true, speaker: OWNER_SPEAKER, request_id: 'l-0', browser: BROWSER, ...over }, token),
      closes: (over: Record<string, unknown> = {}, token = h.tokens.tokVoice) => post('session/lets', { id: win, agent: { id: HELPER.id }, on: false, request_id: 'c-0', ...over }, token),
      /** What the machine is asked from now on, and what it says to that. */
      answers: (did: object) => { seen.length = 0; h.setResponder(async ask => { seen.push(ask); return { did } }) },
      lines: () => readFileSync(h.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>).filter(line => line.action === 'lets'),
    }
  }

  it('opens a session of another machine to one agent for its owner in person, once for one number; what is refused never reaches that machine', async () => {
    const h = await opening(), { win, HELPER, row, opens } = h, { tokVoice, tokPrompt, tokLegacy, tokList, tokBoth } = h.tokens; h.answers({ ok: true, opened: [], back: [], going: [] })
    await h.tells(undefined); expect((await h.rows())[win]!.cannot.lets).toBe('older'); expect(await opens()).toMatchObject({ status: 409, json: { code: 'no-lets', why: 'older', next: expect.stringContaining('install this release') } })
    const box = 'claude-code:box-1', mute = (id: string, why: string): object => ({ ...row, id: `claude-code:${id}`, say: undefined, mute: why, state: 'stopped', why: why === 'dialog' ? 'dialog' : 'exited' })
    await h.tells([], [{ ...row, id: win }, mute('box-1', 'dialog'), ...['off', 'window', 'access', 'exited'].map(why => mute(why, why))]); const rows = await h.rows()
    expect(rows[win]!.can.at(-1)).toBe('lets'); expect(rows[box]!.can).toEqual(['read', 'lets']); for (const why of ['off', 'window', 'access', 'exited']) { expect(rows[`claude-code:${why}`]!.cannot.lets).toBe(why); expect(await opens({ id: `claude-code:${why}` })).toMatchObject({ status: 409, json: { code: 'window', why } }) }
    for (const [over, status, code, token] of [
      [{ speaker: { kind: 'agent', ...HELPER } }, 403, 'owner-voice-required'], [{ speaker: DEPUTY_SPEAKER }, 403, 'owner-voice-required', tokBoth], [{ speaker: undefined }, 403, 'owner-voice-required'], [{ speaker: { ...OWNER_SPEAKER, kind: 'colleague' } }, 403, 'owner-voice-required'],
      [{}, 403, 'owner-voice-required', tokPrompt], [{}, 403, 'owner-voice-required', tokLegacy], [{}, 403, 'owner-delegate-scope', tokList], [{ browser: undefined }, 400, 'browser'], [{ request_id: undefined }, 400, 'request-id'], [{ request_id: 'x y' }, 400, 'request-id'],
      [{ on: undefined }, 400, 'on'], [{ on: 'yes' }, 400, 'on'], [{ agent: undefined }, 400, 'agent'], [{ agent: { id: HELPER.id } }, 400, 'agent'], [{ agent: { ...HELPER, name: '「」' } }, 400, 'agent'], [{ agent: { ...HELPER, id: 'x'.repeat(65) } }, 400, 'agent'], [{ id: 'session-0000000000000002' }, 400, 'id'], [{ id: 'claude-code:none' }, 404, 'unknown-session'],
    ] as ReadonlyArray<readonly [object, number, string, string?]>) expect(await opens({ ...over }, token ?? tokVoice), JSON.stringify([over, code])).toMatchObject({ status, json: { ok: false, code } })
    expect(h.seen).toEqual([]); expect(h.lines().every(line => line.outcome === 'refused')).toBe(true)

    // It goes to that machine with the browser and with the delegate it came with, which is the one the agent will have to come with.
    const its = [{ ...HELPER, at: 1_760_000_000_000, by: 'voc1' }]; h.answers({ ok: true, opened: [...its, { id: 'nameless' }], back: [], going: [], theirs: 'x' })
    const done = { ok: true, id: win, opened: its, recalled: [], going: [], request_id: 'l-1' }; expect(await opens({ request_id: 'l-1' })).toEqual({ status: 200, json: done }); expect(await opens({ request_id: 'l-1' })).toEqual({ status: 200, json: { ...done, replayed: true } })
    expect(h.seen).toMatchObject([{ does: { do: 'lets', session: win, agent: HELPER, on: true, by: 'voc1', speaker: OWNER_SPEAKER }, request: 'l-1', browser: { mark: BROWSER_MARK, name: BROWSER.name } }])
    expect(await opens({ request_id: 'l-1', agent: { ...HELPER, id: 'mcp:other' } })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } }); for (const [over, token] of [[{}, tokBoth], [{ id: box }, tokVoice]] as const) expect(await opens({ request_id: 'l-1', ...over }, token)).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } }); expect(h.seen).toHaveLength(1)
    expect(h.lines().filter(line => line.request_id === 'l-1')).toMatchObject([{ outcome: 'lets-requested', target: win, on: true, agent: HELPER, speaker: OWNER_SPEAKER, browser: { name: BROWSER.name, mark: BROWSER_MARK.slice(0, 8) } }, ...Array.from({ length: 3 }, () => ({ outcome: 'refused', code: 'request-id-conflict' }))]); expect(readFileSync(h.auditPath, 'utf8')).not.toContain(BROWSER.id)
    // A browser that nobody has let in there yet: the same again asks once more.
    h.answers({ ok: false, code: 'browser-asks', confirm: 'ABCD' }); for (let n = 1; n <= 2; n++) { expect(await opens({ request_id: 'l-2' })).toMatchObject({ status: 409, json: { code: 'browser-asks', confirm: 'ABCD' } }); expect(h.seen).toHaveLength(n) }

    // Its row says to whom it is open, for whoever may read what is said there.
    await h.tells([h.open(win, { at: 1_760_000_000_000 })]); expect((await h.rows())[win]!.opened).toEqual(its); expect((await h.rows(tokList))[win]).not.toHaveProperty('opened')
    const attic = { machine: { id: 'ddeeff001122', name: 'Attic' }, home: '998877665544' }; await h.tells([], [{ ...row, id: 'claude-code:far-1' }], attic); expect(await opens({ id: 'claude-code:far-1', request_id: 'l-3' })).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } })
    await h.tells([], [{ ...row, id: win }], attic); expect(await opens({ request_id: 'l-4' })).toMatchObject({ status: 409, json: { code: 'ambiguous-session' } })
  })

  it('opens none with a login at this host itself: the agent could not come with that', async () => {
    const h = await opening(), commit = vi.fn(() => true), auditRefusal = vi.fn(), proof = { delegate: undefined, scope: undefined, commit } as never, ids = { ok: true, clientRequestId: 'l-1', auditRequestId: 'l-1' } as never
    expect(await heldLets({ reports: undefined, asks: {}, letsIdem: new PromptIdempotency(), auditRefusal } as never, proof, { id: h.win, agent: h.HELPER, on: true, speaker: OWNER_SPEAKER, browser: BROWSER }, ids)).toMatchObject({ status: 403, response: { code: 'owner-delegate-required' } })
    expect(commit).not.toHaveBeenCalled(); expect(auditRefusal).toHaveBeenCalledWith(proof, 'lets', h.win, 'l-1', 'owner-delegate-required'); expect(userSessionRefusalNext('owner-delegate-required')).toContain('session.owner-voice')
  })

  it('closes it for that login, and not before that was written down', async () => {
    const h = await opening(), lets = vi.fn(), ids = { ok: true, clientRequestId: 'c-1', auditRequestId: 'c-1' } as never, d = { reports: { where: () => [{ reporter: 'r', machine: h.machine, older: true }], lets }, auditRefusal: vi.fn() } as never
    const closes = async (commit: (line: object) => boolean): Promise<unknown> => await heldLets(d, { delegate: undefined, scope: undefined, commit } as never, { id: h.win, agent: { id: h.HELPER.id }, on: false }, ids)
    expect(await closes(() => false)).toMatchObject({ status: 503, auditRefused: true }); expect(lets).not.toHaveBeenCalled()
    const commit = vi.fn(() => true); expect(await closes(commit)).toMatchObject({ status: 200, response: { ok: true, opened: [], recalled: [], going: [] } }); expect(commit).toHaveBeenCalledWith(expect.objectContaining({ action: 'lets', target: h.win, on: false, agent: { id: h.HELPER.id }, outcome: 'lets-requested' })); expect(lets).toHaveBeenCalledWith(h.win, h.HELPER.id, false)
  })

  it('tells what each machine has that tells of the session, also where another says nothing, or is one of those that open none', async () => {
    const h = await opening(), other = { id: 'mcp:other', name: 'Other', at: 5, by: 'voc1' }, did = (more: object = {}): object => ({ ok: true, opened: [], back: [], going: [], ...more }), has = did({ opened: [other], back: ['r-1'], going: ['r-2'] }), lists = { opened: [other], recalled: ['r-1'], going: ['r-2'] }, ids = { ok: true, clientRequestId: 'c-1', auditRequestId: 'c-1' } as never
    const closes = async (...says: Array<object | 'older' | undefined>): Promise<unknown> => {
      const does = vi.fn(async (reporter: string) => says[Number(reporter)]), reports = { where: () => says.map((said, n) => ({ reporter: String(n), machine: { id: String(n), name: `No. ${String(n)}` }, older: said === 'older' })), lets: () => undefined }
      const { status, response } = await heldLets({ reports, asks: { does }, letsIdem: new PromptIdempotency(), auditRefusal: () => undefined } as never, { delegate: undefined, scope: undefined, commit: () => true } as never, { id: h.win, agent: { id: h.HELPER.id }, on: false }, ids); return [status, response, does.mock.calls.length]
    }, good = { ok: true, id: h.win, request_id: 'c-1', ...lists }, silent = { ok: false, code: 'machine-silent', error: 'No. 0 did not answer in time', ...lists }
    expect(await closes(has, did())).toEqual([200, good, 2]); expect(await closes(did(), has)).toEqual([200, good, 2]); expect(await closes(did({ back: ['r-0'] }), has)).toEqual([200, { ...good, recalled: ['r-0', 'r-1'] }, 2])
    expect(await closes(undefined, has)).toMatchObject([504, silent, 2]); expect(await closes(has, undefined)).toMatchObject([504, { ...silent, error: 'No. 1 did not answer in time' }, 2]); expect(await closes(has, { ok: false, code: 'failed' })).toMatchObject([502, { ok: false, code: 'failed', ...lists }, 2])
    expect(await closes('older', has)).toEqual([200, good, 1]); expect(await closes('older')).toEqual([200, { ...good, opened: [], recalled: [], going: [] }, 0]); expect(await closes(undefined)).toMatchObject([504, { ...silent, opened: [], recalled: [], going: [] }, 1])
  })

  it('closes it at once for whoever speaks for the owner, each time anew, and on a machine that is away with its next report', async () => {
    const h = await opening(), { win, HELPER, row, closes } = h, { tokVoice, tokPrompt, tokLegacy, tokBoth } = h.tokens; await h.tells([h.open()]); expect((await h.rows())[win]!.opened).toHaveLength(1)
    for (const [over, status, code, token] of [[{}, 403, 'owner-voice-required', tokPrompt], [{}, 403, 'owner-voice-required', tokLegacy], [{ request_id: undefined }, 400, 'request-id'], [{ agent: {} }, 400, 'agent'], [{ id: 'x' }, 400, 'id'], [{ id: 'claude-code:none' }, 404, 'unknown-session']] as ReadonlyArray<readonly [object, number, string, string?]>) expect(await closes({ ...over }, token ?? tokVoice), code).toMatchObject({ status, json: { code } })
    expect((await h.rows())[win]!.opened).toHaveLength(1)

    // Nobody has to stand at a browser for that. It is closed here before that machine has said a word, and what waited there is told by its numbers.
    let meanwhile: unknown; h.seen.length = 0; h.setResponder(async ask => { h.seen.push(ask); meanwhile = (await h.rows())[win]!.opened; return { did: { ok: true, opened: [], back: ['r-1', 'r-2', 7], going: ['r-3'] } } })
    expect(await closes({ request_id: 'c-1' }, tokBoth)).toEqual({ status: 200, json: { ok: true, id: win, opened: [], recalled: ['r-1', 'r-2'], going: ['r-3'], request_id: 'c-1' } }); expect(meanwhile).toBeUndefined()
    expect(h.seen).toMatchObject([{ does: { do: 'lets', session: win, agent: { id: HELPER.id }, on: false }, request: 'c-1' }]); expect(h.seen[0]).not.toHaveProperty('browser'); await closes({ request_id: 'c-1' }); expect(h.seen).toHaveLength(2)
    // A report that still has it does not open it again: that machine is told to close it in the answer.
    expect((await h.tells([h.open()])).json.close).toEqual([{ session: win, agent: HELPER.id, at: 1_759_999_000_000 }]); expect((await h.rows())[win]).not.toHaveProperty('opened'); expect((await h.tells([])).json).not.toHaveProperty('close')
    // Closed before this host had heard that it is open, and opened again: then it is open.
    h.answers({ ok: true, opened: [], back: [], going: [] }); await closes({ request_id: 'c-4' }); await h.opens({ request_id: 'l-9' }); expect(h.seen).toHaveLength(2); expect((await h.tells([h.open()])).json).not.toHaveProperty('close'); expect((await h.rows())[win]!.opened).toHaveLength(1)

    // One that cannot be reached: it is said so, closed here all the same, and there before anything else is done.
    const attic = { machine: { id: 'ddeeff001122', name: 'Attic' }, home: '998877665544' }, far = 'claude-code:far-1', its = [{ ...row, id: far }]; await h.tells([h.open(far)], its, attic); expect((await h.rows())[far]!.opened).toHaveLength(1)
    expect(await closes({ id: far, request_id: 'c-2' })).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } }); expect((await h.rows())[far]).not.toHaveProperty('opened'); expect((await h.tells([h.open(far)], its, attic)).json.close).toHaveLength(1)
    // Two machines that tell of it: both are asked, and one that says nothing is told of.
    await h.tells([h.open()], undefined, attic); h.seen.length = 0; expect(await closes({ request_id: 'c-5' })).toMatchObject({ status: 504, json: { code: 'machine-silent', error: 'Attic did not answer in time' } }); expect(h.seen).toHaveLength(1)
    // One whose program opens none has nothing to close.
    await h.tells(undefined, its, attic); expect(await closes({ id: far, request_id: 'c-3' })).toEqual({ status: 200, json: { ok: true, id: far, opened: [], recalled: [], going: [], request_id: 'c-3' } })
  })

  it('takes an agent\'s words back for that agent alone, with the delegate it says them with, while the session is open to it', async () => {
    const h = await opening(), { win, HELPER } = h, { tokVoice, tokBoth, tokPrompt } = h.tokens, speaker = { kind: 'agent', ...HELPER }; h.answers({ ok: true, recalled: true })
    const recalls = (over: Record<string, unknown> = {}, token = tokVoice): ReturnType<typeof h.call> => h.post('session/recall', { id: win, said: 'r-1', speaker, request_id: 'b-1', ...over }, token); await h.tells([h.open()])
    expect(await recalls()).toEqual({ status: 200, json: { ok: true, id: win, recalled: true, request_id: 'b-1' } }); expect(h.seen).toMatchObject([{ does: { do: 'recall', session: win, said: 'r-1', speaker, by: 'voc1' } }]); expect(h.seen[0]).not.toHaveProperty('browser')
    h.answers({ ok: true, recalled: true }); for (const [over, token] of [[{}, tokBoth], [{ speaker: { ...speaker, id: 'mcp:other' } }, tokVoice]] as const) expect(await recalls(over, token), JSON.stringify(over)).toMatchObject({ status: 403, json: { code: 'speaker-not-open' } })
    expect((await recalls({}, tokPrompt)).status).toBe(403); expect(await recalls({ speaker: { kind: 'agent' } })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } }); await h.closes(); h.seen.length = 0; expect(await recalls()).toMatchObject({ status: 403, json: { code: 'speaker-not-open' } }); expect(h.seen).toEqual([])
  })

  it('has it closed with the delegate it was opened with, whoever asks', async () => {
    const over = new Set<string>(), h = await opening(id => over.has(id)); await h.tells([h.open()]); expect((await h.rows())[h.win]!.opened).toHaveLength(1)
    over.add('voc1'); expect((await h.rows())[h.win]).not.toHaveProperty('opened'); expect((await h.tells([h.open()])).json.close).toEqual([{ session: h.win, agent: h.HELPER.id, at: 1_759_999_000_000 }])
  })
})
