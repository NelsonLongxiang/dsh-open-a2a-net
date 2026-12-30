// @vitest-environment node
/**
 * Local DSH session opening (`src/dsh-open.ts` + `GET`/`POST /__dsh_a2a/user/session/open`):
 * - `GET /__dsh_a2a/user/session/open` requires browser owner or `session.owner-voice` delegate and returns
 *   `{ ok: true, here?: { workspaces: [{ id, title, path, preset? }], presets: [{ id, name }] }, machines }`,
 *   picking each workspace's most recently active preset (ignoring archived sessions) or host default, and omitting `here`
 *   when the host lacks `sessionController.create`. `GET /__dsh_a2a/user/sessions` stays synchronous with no `openers`.
 * - `POST /__dsh_a2a/user/session/open` opens via `sessionController.create`, checks wake memory guard (409 `not-live` `why: 'memory'`),
 *   auto-joins A2A (`joined: false` when that failed), requires `ownerOnlySpeaker` (no `browser` required, `speaker.via` -> 403 `owner-voice-required`) and a `request_id`,
 *   opens once under one `request_id`, also after a restart, writes down which session came of it, and keeps raw host errors in the log only.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dshOpenInfo } from '../../src/dsh-open.ts'
import { registerUserSessionFaces, userSessionRefusalNext } from '../../src/faces/user-sessions.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const OWNER = { kind: 'owner' as const, id: 'u-1', name: 'Owner' }
const DEPUTY = { ...OWNER, via: { id: 'dep-1', name: 'Deputy' } }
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

async function startDshHost(opens = true) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-open-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const wsA = join(dir, 'ws-a'), wsB = join(dir, 'ws-b')
  mkdirSync(wsA, { recursive: true }); mkdirSync(wsB, { recursive: true })
  const store = join(dir, 'delegates.json'), auditPath = join(dir, 'audit.jsonl')
  const tokVoice = issue(store, 'voice', 'voc1', ['session.list', 'session.read', 'session.owner-voice', 'session.prompt'])
  const tokList = issue(store, 'list', 'lst1', ['session.list'])
  const tokPrompt = issue(store, 'prompt', 'prm1', ['session.list', 'session.read', 'session.prompt'])
  const tokLegacy = issue(store, 'legacy', 'leg1')
  const tokBoth = issue(store, 'both', 'bth1', ['session.owner-voice', 'session.owner-deputy'])
  configureOwnerDelegates(new OwnerDelegates(store, auditPath, () => new Date(1_760_000_000_000)))

  const live = new Map<string, { status: string; preset?: string | undefined; inbox: { nextTurn: unknown[]; nextStep: unknown[] }; steer: (m: unknown) => void; followup: (m: unknown) => void; heard: unknown[] }>()
  const joined = new Set<string>(), stored: string[] = []
  const warnings: string[] = []
  let createCalls = 0, presetCalls = 0, createFail: string | undefined, attachFail: string | undefined, joinFail: string | undefined, presetsFail: string | undefined, memBlocked = false
  const createReqs: Array<{ sessionId: string; workspaceId: string; agentPreset?: string }> = []
  const inWorkspace: Record<string, string[]> = { 'ws-a': ['session-old-1', 'session-old-2', 'session-arch-3', 'session-old-4'], 'ws-b': [] }

  const services: Record<string, unknown> = {
    connection: { browserPeer: { id: 'owner' }, admit: (req: IncomingMessage) => req.headers.cookie === 'owner=1' ? { peer: { id: 'owner' } } : { rejection: 401 as const } },
  }
  services.agents = { get: (id: string) => live.get(id) }
  if (opens) {
    services.sessionController = {
      // As DSH does it: a session under the number it is given, which its workspace then has.
      create: async (req: { sessionId: string; workspaceId: string; agentPreset?: string }) => {
        createCalls += 1
        createReqs.push(req)
        if (createFail !== undefined) throw new Error(createFail)
        const id = req.sessionId
        const heard: unknown[] = []
        live.set(id, { status: 'idle', preset: req.agentPreset, inbox: { nextTurn: [], nextStep: [] }, steer: m => heard.push(m), followup: m => heard.push(m), heard })
        if (attachFail !== undefined) throw new Error(attachFail)
        inWorkspace[req.workspaceId]!.push(id)
        return { sessionId: id, agentPreset: req.agentPreset }
      },
    }
    services.workspaceRegistry = {
      list: () => [
        { id: 'ws-a', title: 'Alpha', path: wsA, sessionIds: inWorkspace['ws-a']! },
        { id: 'ws-b', title: 'Beta', path: wsB, sessionIds: inWorkspace['ws-b']! },
      ],
      archivedSessionIds: ['session-arch-3'],
    }
    services.agentPresets = {
      list: async () => { presetCalls += 1; if (presetsFail !== undefined) throw new Error(presetsFail); return [{ id: 'preset-dev', name: 'Engineering' }, { id: 'preset-default' }, { id: 'preset-broken', name: 'Half gone', broken: 'a missing plugin' }] },
      defaultId: 'preset-default',
    }
  }

  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const effects: Array<() => unknown> = []
  const start = () => registerUserSessionFaces(
    { register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(r.path, r.handler); return () => {} } } as never,
    {
      ctx: {
        effect: (fn: () => unknown) => { const d = fn(); if (typeof d === 'function') effects.push(d as () => unknown) },
        on: () => () => {},
        get: (name: string) => services[name],
      } as never,
      machine: () => ({ id: 'aabbccddeeff', name: 'dsh-box' }),
      dshOpen: {
        presetOf: id => live.has(id) ? live.get(id)!.preset : id === 'session-old-1' ? 'preset-default' : id === 'session-old-2' ? 'preset-dev' : id === 'session-arch-3' ? 'preset-default' : id === 'session-old-4' ? 'preset-broken' : undefined,
        checkMemory: () => memBlocked ? { why: 'memory', error: 'wake refused: host RSS (3000.0 MiB) reached wakeMemoryBudgetMiB (2048 MiB)' } : undefined,
        join: id => {
          if (joinFail !== undefined) return { ok: false, error: joinFail }
          if (!live.has(id)) return { ok: false, error: `no live session ${id}` }
          joined.add(id)
          return { ok: true }
        },
      },
      warn: msg => warnings.push(msg),
      controlRoute: fn => fn,
      readJsonBody: (req, res, use) => {
        const chunks: Buffer[] = []
        req.on('data', c => chunks.push(Buffer.from(c)))
        req.on('end', () => {
          try { use(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
          catch { res.writeHead(400).end('{}') }
        })
      },
      liveSessions: { has: id => live.has(id), get: id => live.get(id), keys: () => live.keys() },
      joinedSessions: { has: id => joined.has(id), list: () => [...joined] },
      archived: () => false,
      sessionLogRoots: () => [],
      scanSessionLogList: () => [
        { id: 'session-old-1', mtimeMs: 1_000 },
        { id: 'session-old-2', mtimeMs: 2_000 },
        { id: 'session-arch-3', mtimeMs: 9_000 },
        { id: 'session-old-4', mtimeMs: 3_000 },
        ...stored.map(id => ({ id, mtimeMs: 500 })),
      ],
      nameOf: () => 'DSH Seat', teamOf: () => null, roleOf: () => null,
      taint: () => {},
    },
  )
  start()

  const server: Server = createServer((req, res) => {
    const h = routes.get((req.url ?? '/').split('?')[0]!)
    if (!h) { res.writeHead(404).end('{}'); return }
    h(req, res)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  cleanups.push(async () => { for (const d of effects) d(); server.closeAllConnections?.(); await new Promise<void>(r => server.close(() => r())) })

  const call = async (method: string, path: string, token: string | null, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token !== null ? { [OWNER_DELEGATE_HEADER]: token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> }
  }

  return {
    dir, base, wsA, wsB, live, joined, warnings, createReqs,
    tokens: { tokVoice, tokList, tokPrompt, tokLegacy, tokBoth },
    get createCalls() { return createCalls },
    /** The plugin loaded anew: what it kept in memory is gone. */
    restart: () => { for (const d of effects.splice(0)) d(); start() },
    /** Of a session that is no longer loaded there is its log. */
    unload: (id: string) => { live.delete(id); stored.push(id) },
    get presetCalls() { return presetCalls },
    setCreateFail: (m: string | undefined) => { createFail = m },
    setAttachFail: (m: string | undefined) => { attachFail = m },
    setJoinFail: (m: string | undefined) => { joinFail = m },
    setPresetsFail: (m: string | undefined) => { presetsFail = m },
    setMemBlocked: (v: boolean) => { memBlocked = v },
    audit: () => readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>).filter(r => r.action === 'open'),
    call,
  }
}

describe('a session of this host opened from a web page', () => {
  it('serves what can be opened on GET /user/session/open (owner-voice or browser owner only, omits here without create) and keeps GET /user/sessions synchronous without openers', async () => {
    const h = await startDshHost()

    // GET /user/sessions stays synchronous: no openers and never asks for the presets
    const sess = await h.call('GET', '/__dsh_a2a/user/sessions', h.tokens.tokVoice)
    expect(sess.status).toBe(200)
    expect(sess.json.openers).toBeUndefined()
    expect(h.presetCalls).toBe(0)

    // GET /user/session/open refuses callers without session.owner-voice
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokList)).toMatchObject({ status: 403, json: { code: 'owner-delegate-scope' } })
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokPrompt)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokLegacy)).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(h.presetCalls).toBe(0)

    // session.owner-voice delegate and browser owner both read here + machines. A preset that cannot run is not offered,
    // and a workspace names the one its latest session ran: not that of an archived session, nor one that cannot run.
    const expected = {
      ok: true,
      here: {
        workspaces: [
          { id: 'ws-a', title: 'Alpha', path: h.wsA, preset: 'preset-dev' },
          { id: 'ws-b', title: 'Beta', path: h.wsB, preset: 'preset-default' },
        ],
        presets: [
          { id: 'preset-dev', name: 'Engineering' },
          { id: 'preset-default', name: 'preset-default' },
        ],
      },
      machines: [],
    }
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokVoice)).toEqual({ status: 200, json: expected })
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', null, undefined, { cookie: 'owner=1' })).toEqual({ status: 200, json: expected })

    // A host service that fails: the machines are told all the same, its words stay in the log, and nothing is opened
    h.setPresetsFail('EACCES /srv/private/presets')
    expect(await h.call('GET', '/__dsh_a2a/user/session/open', h.tokens.tokVoice)).toEqual({ status: 200, json: { ok: true, machines: [] } })
    expect(h.warnings.splice(0)).toEqual([expect.stringContaining('/srv/private/presets')])
    const broken = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER, request_id: 'presets-1' })
    expect(broken).toMatchObject({ status: 500, json: { ok: false, code: 'deliver-failed' } })
    expect(JSON.stringify(broken)).not.toContain('/srv/private')
    expect(h.warnings).toEqual([expect.stringContaining('/srv/private/presets')])
    expect(h.createCalls).toBe(0)

    // Host without sessionController.create omits `here` completely
    const noApi = await startDshHost(false)
    const res = await noApi.call('GET', '/__dsh_a2a/user/session/open', noApi.tokens.tokVoice)
    expect(res).toEqual({ status: 200, json: { ok: true, machines: [] } })
    expect('here' in res.json).toBe(false)
  })

  it('opens by workspace id without browser, auto-joins, enforces ownerOnlySpeaker/memory/refusals, hides raw host errors, writes down what came of it, and replays request_id', async () => {
    const h = await startDshHost()

    // Auth & speaker refusals (same ownerOnlySpeaker gate, no browser required)
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokPrompt, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokBoth, { harness: 'dsh', workspace: 'ws-a', speaker: DEPUTY })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })

    // Without a number, a workspace named by its path, and an unknown one -> 400 before anything is taken up
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER })).toMatchObject({ status: 400, json: { code: 'request-id' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: h.wsA, speaker: OWNER, request_id: 'by-path' })).toMatchObject({ status: 400, json: { code: 'workspace' } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'missing', speaker: OWNER, request_id: 'bad-1' })).toMatchObject({ status: 400, json: { code: 'workspace', next: userSessionRefusalNext('workspace') } })
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', preset: 'preset-broken', speaker: OWNER, request_id: 'bad-2' })).toMatchObject({ status: 400, json: { code: 'preset', next: userSessionRefusalNext('preset') } })

    expect(h.audit().filter(r => r.phase === 'accepted')).toEqual([])

    // Memory guard refusal -> 409 not-live why: 'memory'
    h.setMemBlocked(true)
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER, request_id: 'mem-1' })).toMatchObject({
      status: 409,
      json: { code: 'not-live', why: 'memory', next: userSessionRefusalNext('not-live', 'memory') },
    })
    expect(h.createCalls).toBe(0)
    h.setMemBlocked(false)

    // Host create error -> 502 open-failed; raw host path/error stays in warn log only
    h.setCreateFail('EACCES /secret/internal/dsh/dir')
    const failRes = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER, request_id: 'fail-1' })
    expect(failRes).toMatchObject({ status: 502, json: { code: 'open-failed', next: userSessionRefusalNext('open-failed') } })
    expect(JSON.stringify(failRes)).not.toContain('/secret/internal')
    expect(h.warnings.some(w => w.includes('/secret/internal/dsh/dir'))).toBe(true)
    h.setCreateFail(undefined)

    // It was opened, but could not join: told as opened, so the same number opens no second one; the raw join error stays in warn log only
    h.setJoinFail('disk full /var/private/joined.json')
    const alone = { harness: 'dsh', workspace: 'ws-b', preset: 'preset-dev', speaker: OWNER, request_id: 'alone-1' }
    const opened = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, alone)
    expect(opened).toEqual({ status: 200, json: { ok: true, id: expect.stringMatching(/^session-/), workspace: 'ws-b', preset: 'preset-dev', joined: false, request_id: 'alone-1' } })
    expect(h.warnings.some(w => w.includes('/var/private/joined.json') && w.includes(String(opened.json.id)))).toBe(true)
    h.setJoinFail(undefined)
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, alone)).toEqual({ status: 200, json: { ...opened.json, replayed: true } })
    // The preset asked for goes to the host, not the one the workspace names
    expect(h.createReqs.slice(-1)).toStrictEqual([{ sessionId: opened.json.id, workspaceId: 'ws-b', agentPreset: 'preset-dev' }])

    // Success (without browser), defaults preset to workspace recent preset, auto-joins, prompt works, request_id replays
    const callsBefore = h.createCalls
    const ok1 = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER, request_id: 'open-req-1' })
    expect(ok1).toEqual({ status: 200, json: { ok: true, id: expect.stringMatching(/^session-/), workspace: 'ws-a', preset: 'preset-dev', request_id: 'open-req-1' } })
    const sid = ok1.json.id as string
    expect(h.joined.has(sid)).toBe(true)
    expect(h.audit().filter(r => r.preset !== undefined).map(r => [r.phase, r.code, r.target, r.preset]).slice(-2)).toEqual([['accepted', undefined, undefined, 'preset-dev'], ['delivered', undefined, sid, 'preset-dev']])
    expect(h.createCalls).toBe(callsBefore + 1)

    // Same request_id replays without calling create again; different payload with same request_id -> 409
    const replay = await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER, request_id: 'open-req-1' })
    expect(replay).toMatchObject({ status: 200, json: { ok: true, id: sid, workspace: 'ws-a', preset: 'preset-dev', replayed: true } })
    expect(h.createCalls).toBe(callsBefore + 1)
    expect(await h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-b', speaker: OWNER, request_id: 'open-req-1' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })

    // Started again it has nothing in memory: the number still finds its session, also when there is no room for another
    h.restart(); h.setMemBlocked(true)
    const anew = (body: object) => h.call('POST', '/__dsh_a2a/user/session/open', h.tokens.tokVoice, { harness: 'dsh', speaker: OWNER, ...body })
    expect(await anew({ workspace: 'ws-b', request_id: 'open-req-1' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(await anew({ workspace: 'ws-a', request_id: 'open-req-1' })).toEqual({ status: 200, json: { ok: true, id: sid, workspace: 'ws-a', preset: 'preset-dev', request_id: 'open-req-1' } })
    // And the one that could not join is taken into the network now
    expect(await anew(alone)).toEqual({ status: 200, json: { ok: true, id: opened.json.id, workspace: 'ws-b', preset: 'preset-dev', request_id: 'alone-1' } })
    expect(h.joined.has(String(opened.json.id))).toBe(true)
    expect(h.createCalls).toBe(callsBefore + 1)
    h.setMemBlocked(false)

    // Made, but not put into its workspace: the same number finds it and makes no other, be it loaded and without a log so far, or only a log. The preset is told when it is known
    const half = { workspace: 'ws-a', preset: 'preset-default', request_id: 'half-1' }
    h.setAttachFail('no room in /srv/private/workspaces.json')
    expect(await anew(half)).toMatchObject({ status: 502, json: { code: 'open-failed' } })
    h.setAttachFail(undefined)
    const made = h.createReqs.at(-1)!.sessionId, found = { ok: true, id: made, workspace: 'ws-a', request_id: 'half-1' }
    expect(await anew(half)).toEqual({ status: 200, json: { ...found, preset: 'preset-default' } })
    h.unload(made); h.restart()
    expect(await anew(half)).toEqual({ status: 200, json: found })
    expect(h.createCalls).toBe(callsBefore + 2)

    // Newly opened session appears in GET /user/sessions and accepts a prompt
    const listed = await h.call('GET', '/__dsh_a2a/user/sessions', h.tokens.tokVoice)
    expect((listed.json.sessions as Array<{ id: string; joined: boolean }>).some(s => s.id === sid && s.joined)).toBe(true)
    const sent = await h.call('POST', '/__dsh_a2a/user/session/prompt', h.tokens.tokVoice, { id: sid, mode: 'trigger', text: 'hello new seat', speaker: OWNER })
    expect(sent).toMatchObject({ status: 200, json: { ok: true, id: sid } })
    expect(h.live.get(sid)?.heard).toHaveLength(1)

    // Host without sessionController.create -> 501 no-open-api
    const noApi = await startDshHost(false)
    expect(await noApi.call('POST', '/__dsh_a2a/user/session/open', noApi.tokens.tokVoice, { harness: 'dsh', workspace: 'ws-a', speaker: OWNER, request_id: 'none-1' })).toMatchObject({
      status: 501,
      json: { code: 'no-open-api', next: userSessionRefusalNext('no-open-api') },
    })
  })

  it('names the folder of each workspace also where DSH keeps it in an environment, and leaves out one whose folder is not known', async () => {
    const folders: Record<string, { readonly kind: string; readonly path?: string }[]> = {
      'env-a': [{ kind: 'dir', path: '/w/a' }, { kind: 'dir', path: '/w/a-too' }], 'env-other': [{ kind: 'other' }, { kind: 'dir', path: '/w/other' }], 'env-none': [{ kind: 'other' }],
    }
    const workspace = (id: string, more: object) => ({ id, title: id, sessionIds: [], ...more })
    const services: Record<string, unknown> = {
      sessionController: { create: async () => ({}) },
      workspaceRegistry: {
        list: () => [workspace('a', { defaultEnvironmentId: 'env-a' }), workspace('gone', { defaultEnvironmentId: 'env-gone' }), workspace('none', { defaultEnvironmentId: 'env-none' }),
          workspace('other', { defaultEnvironmentId: 'env-other' }), workspace('before', { path: '/w/before' })],
        archivedSessionIds: [],
        environments: { get: (id: string) => folders[id] === undefined ? undefined : { resources: folders[id] } },
      },
    }
    const info = await dshOpenInfo({ service: (name: string) => services[name], mtimes: () => new Map(), presetOf: () => undefined } as never)
    expect(info?.workspaces).toStrictEqual([{ id: 'a', title: 'a', path: '/w/a' }, { id: 'other', title: 'other', path: '/w/other' }, { id: 'before', title: 'before', path: '/w/before' }])
  })
})
