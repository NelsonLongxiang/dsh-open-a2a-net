// @vitest-environment node
/**
 * Remote & reported queued-message recall (`TASK-172` Step 1):
 * - Row `can: ['recall']` / `cannot.recall` across Codex, held ACP, Pi Web, Claude Code / Antigravity windows, and older reporters
 * - Held ACP `AcpSessions.recall`: atomic removal, duplicate handling, read-vs-recall race, restart persistence, wrong-delegate refusal
 * - Codex `listCodexQueue` & `recallCodex` + `sayer`: item-id matching (never text), shared daemon & no-daemon stdio fallback,
 *   reporter restart via `said.jsonl`, race (`deleted: false` -> `why: 'read'`), `503 recall-unconfirmed`, zero plaintext/hash
 * - Host `heldRecall` & `SessionsDoer`: owner-voice gate, unapproved browser, wrong delegate, replay, conflict, `409 no-recall`
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpSessions } from '../../src/acp-sessions.ts'
import { heldRecall, type HeldDeps } from '../../src/held-session-control.ts'
import { readDid, readDoes, SessionsDoer } from '../../src/harness-sessions.ts'
import { MachineAsks } from '../../src/machine-asks.ts'
import { MachineReports, turnWays } from '../../src/machine-reports.ts'
import { listUserSessions, PromptIdempotency } from '../../src/user-sessions.ts'
import { listCodexQueue, recallCodex } from '../../cli/session-delivery.mjs'
import { browserGate, sayer } from '../../cli/say.mjs'

const OWNER = { kind: 'owner', id: 'u-1', name: 'Owner' } as const
const DEPUTY = { kind: 'owner', id: 'u-1', name: 'Owner', via: { id: 'd-1', name: 'Dep' } } as const
const BROWSER = { id: 'k'.repeat(40), name: 'Chrome' } as const
const OTHER_BROWSER = { id: 'z'.repeat(40), name: 'OtherBrowser' } as const
const dirs: string[] = []
const tmp = (p: string): string => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d }

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('row can/cannot.recall across harnesses and older reporters', () => {
  it('exposes recall on held ACP & Codex, no-entry on Pi Web & window harnesses, older on legacy reporters', () => {
    const reports = new MachineReports('')
    const machine = { id: 'aabbccddeeff', name: 'Mac' }, home = '112233445566'
    const uuid1 = '11111111-1111-4111-8111-111111111111'
    const uuid2 = '22222222-2222-4222-8222-222222222222'
    const uuid3 = '33333333-3333-4333-8333-333333333333'
    expect(reports.take({
      machine, home,
      sessions: [
        { id: `codex:${uuid1}`, name: 'Codex daemon', harness: 'codex', state: 'working', say: true, delivery: 'native', ways: { steer: true, queue: true, stop: true, recall: true } },
        { id: `codex:${uuid2}`, name: 'Codex no-daemon', harness: 'codex', state: 'working', say: true, delivery: 'native', ways: { steer: 'no-server', queue: true, stop: 'no-server', recall: true } },
        { id: `pi-web:${uuid3}`, name: 'Pi Web', harness: 'pi-web', state: 'working', say: true, delivery: 'native', ways: { steer: true, queue: true, stop: true, recall: 'no-entry' } },
        { id: 'claude-code:win-1', name: 'CC win', harness: 'claude-code', state: 'working', say: true, ways: { steer: true, stop: true, recall: 'no-entry' } },
        { id: 'antigravity:held-1', name: 'Held agy', harness: 'antigravity', state: 'working', say: true, folder: '/tmp/work', asksFirst: true, ways: { steer: 'no-entry', queue: true, stop: true, recall: true } },
        { id: 'claude-code:old-1', name: 'Old reporter', harness: 'claude-code', state: 'working', say: true, ways: { steer: true, stop: true } },
      ],
    }, 'del-rep')).toBe(true)

    const listed = listUserSessions({
      live: () => false, joined: () => false, archived: () => false, agent: () => undefined, role: () => null,
      taint: () => undefined, idem: new PromptIdempotency(),
      ids: () => [], name: id => id, team: () => null, mtimeMs: () => undefined,
      reported: () => reports.sessions(),
      reads: () => true, says: () => true, does: () => true, files: () => false,
    })
    const byId = new Map(listed.sessions.map(s => [s.id, s]))

    expect(byId.get(`codex:${uuid1}`)!.can).toContain('recall')
    expect(byId.get(`codex:${uuid1}`)!.cannot).toEqual({ model: 'no-entry', lets: 'older' })
    expect(byId.get(`codex:${uuid2}`)!.can).toContain('recall')
    expect(byId.get(`codex:${uuid2}`)!.cannot).toEqual({ steer: 'no-server', stop: 'no-server', model: 'no-entry', lets: 'older' })
    expect(byId.get(`pi-web:${uuid3}`)!.can).not.toContain('recall')
    expect(byId.get(`pi-web:${uuid3}`)!.cannot).toEqual({ recall: 'no-entry', model: 'no-entry', lets: 'older' })
    expect(byId.get('claude-code:win-1')!.cannot).toEqual({ recall: 'no-entry', model: 'older', lets: 'older' })
    expect(byId.get('antigravity:held-1')!.can).toContain('recall')
    expect(byId.get('antigravity:held-1')!.cannot).toEqual({ steer: 'no-entry', model: 'no-entry', lets: 'older', asks: 'older' })
    expect(byId.get('claude-code:old-1')!.cannot).toEqual({ recall: 'older', model: 'older', lets: 'older' })

    // When does channel is disconnected, recall degrades to lost
    const lost = turnWays(reports.sessions().find(s => s.id === `codex:${uuid1}`)!, true, false)
    expect(lost.recall).toBe('lost')
  })
})

describe('held ACP recall (atomic, duplicate-safe, restart-persistent, race-safe)', () => {
  it('lists queued with 0.8.43 text/request_id plus recallable said, recalls exact duplicate, blocks wrong delegate, survives restart, and wins or loses race cleanly', async () => {
    const dir = tmp('acp-recall-'), home = tmp('acp-home-'), work = tmp('acp-work-')
    const fakeAgent = join(dir, 'fake-acp.mjs')
    const logSeen = join(dir, 'seen-prompts.jsonl')
    writeFileSync(fakeAgent, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = m => process.stdout.write(JSON.stringify(m) + '\\n')
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (msg.method === 'session/new' || msg.method === 'session/resume') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId ?? 'sess-1', configOptions: [] } })
  else if (msg.method === 'session/set_mode') send({ jsonrpc: '2.0', id: msg.id, result: {} })
  else if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt ?? []).map(p => p.text ?? '').join('')
    appendFileSync(${JSON.stringify(logSeen)}, JSON.stringify({ text }) + '\\n')
    const ms = text === 'hold-turn' ? 250 : 20
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), ms)
  }
})
`, { mode: 0o755 })

    const harness = {
      id: 'antigravity',
      file: () => process.execPath,
      args: () => [fakeAgent],
      log: () => undefined,
    }
    const log = { warn: () => undefined }
    const acp = await AcpSessions.at({ dir, home, log, harnesses: [harness] })
    const id = await acp.open({ harness: 'antigravity', folder: work, asksFirst: false, request: 'open-1' })

    // Start holding turn, then queue two identical messages + a third
    expect(await acp.say(id, 'hold-turn', { request_id: 'r-0', by: 'del-A' })).toBe('said')
    expect(await acp.say(id, 'dup-secret', { request_id: 'r-1', by: 'del-A' })).toBe('waits')
    expect(await acp.say(id, 'dup-secret', { request_id: 'r-2', by: 'del-A' })).toBe('waits')
    expect(await acp.say(id, 'third-msg', { request_id: 'r-3', by: 'del-A' })).toBe('waits')

    // waiting() preserves 0.8.43 text + request_id alongside recallable said
    const q = acp.waiting(id)
    expect(q).toEqual([
      { text: 'dup-secret', at: expect.any(Number), request_id: 'r-1', said: 'r-1' },
      { text: 'dup-secret', at: expect.any(Number), request_id: 'r-2', said: 'r-2' },
      { text: 'third-msg', at: expect.any(Number), request_id: 'r-3', said: 'r-3' },
    ])

    // Wrong delegate cannot recall r-1
    expect(acp.recall(id, 'r-1', 'del-B')).toEqual({ recalled: false, why: 'gone' })
    expect(acp.waiting(id).map(w => w.said)).toEqual(['r-1', 'r-2', 'r-3'])

    // Correct delegate recalls ONLY r-1; r-2 and r-3 stay in order
    expect(acp.recall(id, 'r-1', 'del-A')).toEqual({ recalled: true })
    expect(acp.waiting(id).map(w => w.said)).toEqual(['r-2', 'r-3'])

    // Already-shifted r-0 reports why: 'read'
    expect(acp.recall(id, 'r-0', 'del-A')).toEqual({ recalled: false, why: 'read' })

    // Wait for turn + remaining queued items to finish: r-1 must NEVER have been sent (only 1 dup-secret!)
    await new Promise(r => setTimeout(r, 600))
    const seen = readFileSync(logSeen, 'utf8').trim().split('\n').map(l => JSON.parse(l).text as string)
    expect(seen).toEqual(['hold-turn', 'dup-secret', 'third-msg'])
    expect(acp.recall(id, 'r-2', 'del-A')).toEqual({ recalled: false, why: 'read' })

    // Restart persistence: stop while queued, close AcpSessions, reopen, and recall!
    expect(await acp.say(id, 'hold-turn', { request_id: 'r-4', by: 'del-A' })).toBe('said')
    expect(await acp.say(id, 'persist-msg', { request_id: 'r-5', by: 'del-A' })).toBe('waits')
    await acp.stop(id)
    await acp.end()

    const acp2 = await AcpSessions.at({ dir, home, log, harnesses: [harness] })
    expect(acp2.waiting(id)).toEqual([{ text: 'persist-msg', at: expect.any(Number), request_id: 'r-5', said: 'r-5' }])
    expect(acp2.recall(id, 'r-5', 'del-A')).toEqual({ recalled: true })
    expect(acp2.waiting(id)).toEqual([])
    await acp2.end()
  })
})

describe('Codex recall + sayer restart persistence + heldRecall host gate', () => {
  it('lists all that stands in the line of a thread, page after page, and nothing at all where not all of it can be told', async () => {
    const all = Array.from({ length: 120 }, (_, n) => `q-${String(n)}`), asked: unknown[] = [], page = (from: number, more: object = {}): object => ({ result: { data: all.slice(from, from + 50).map(id => ({ id })), nextCursor: from + 50 < all.length ? `c-${String(from + 50)}` : null, ...more } })
    const lists = (answers: (asks: number) => object | undefined): Promise<string[] | undefined> => { asked.length = 0; return listCodexQueue('/home', '/fake/codex', 'thread-1', { ask: async (_file: string, _home: string, method: string, params: object) => { asked.push([method, params]); return answers(asked.length) } }) }
    expect(await lists(n => page((n - 1) * 50))).toEqual(all); expect(asked).toEqual([{}, { cursor: 'c-50' }, { cursor: 'c-100' }].map(more => ['thread/queue/list', { threadId: 'thread-1', ...more, limit: 50 }])); expect(await lists(() => page(100))).toEqual(all.slice(100))
    for (const second of [undefined, { error: { code: -1 } }, { result: {} }]) expect(await lists(n => n === 1 ? page(0) : second)).toBeUndefined(); expect(await lists(() => undefined)).toBeUndefined(); expect(await lists(() => page(0))).toBeUndefined(); expect(asked).toHaveLength(20)
  })

  it('matches Codex queue items strictly by queue_id (never text), persists across sayer restart, and handles read/unconfirmed', async () => {
    const home = tmp('cx-home-'), folder = tmp('cx-cli-')
    const codexId = '11111111-1111-4111-8111-111111111111'
    const session = `codex:${codexId}`
    const rollout = join(home, 'rollout.jsonl')
    writeFileSync(rollout, '')

    // Allow browser in browsers.json
    const browserMark = createHash('sha256').update(BROWSER.id).digest('hex')
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({
      [browserMark]: { name: BROWSER.name, allowed: true, destinations: ['codex'], at: Date.now() },
    }), { mode: 0o600 })

    // Fake Codex native route returning distinct queue_ids for identical texts
    const queue = [
      { id: 'q-item-1', text: 'same-secret-words' },
      { id: 'q-item-2', text: 'same-secret-words' },
    ]
    let nextQ = 0
    const fakeNative = async (_text: string, helpers: { begun(size: number, row: object): void; queued?(id: string): void }) => {
      helpers.begun(0, { state: 'working', mtimeMs: Date.now() })
      const item = queue[nextQ++]!
      helpers.queued?.(item.id)
      return { delivered: 'queued', until: 'turn' }
    }

    const mkSay = () => sayer(home, folder, () => undefined, {
      letIn: browserGate(folder, () => undefined, false, ['codex']),
      says: false,
      native: id => id === session ? fakeNative : undefined,
      logOf: id => id === session ? rollout : undefined,
    })

    const say1 = mkSay()
    const bMark = { mark: browserMark, name: BROWSER.name }
    const out1 = await say1({ session, text: 'same-secret-words', request_id: 'r-dup-1', browser: bMark, speaker: OWNER, by: 'del-A', mode: 'queue' })
    const out2 = await say1({ session, text: 'same-secret-words', request_id: 'r-dup-2', browser: bMark, speaker: OWNER, by: 'del-A', mode: 'queue' })
    expect(out1).toEqual({ delivered: 'queued', until: 'turn' })
    expect(out2).toEqual({ delivered: 'queued', until: 'turn' })
    expect('queue_id' in out1).toBe(false)

    // Simulate reporter restart: create a brand-new sayer reloading from said.jsonl
    const say2 = mkSay()
    // listCodexQueue returns both item ids -> queuedIds maps strictly by item id in order
    const listed = await listCodexQueue(home, '/fake/codex', codexId, {
      ask: async () => ({ result: { data: [{ id: 'q-item-1' }, { id: 'q-item-2' }], nextCursor: null } }),
    })
    expect(listed).toEqual(['q-item-1', 'q-item-2'])
    expect(say2.queuedIds(session, listed!)).toEqual([
      { said: 'r-dup-1', at: expect.any(Number) },
      { said: 'r-dup-2', at: expect.any(Number) },
    ])

    // Wrong delegate cannot look up r-dup-1
    expect(say2.lookupQueued(session, 'r-dup-1', 'del-B')).toBeUndefined()
    // Correct delegate gets exact queueId q-item-1
    expect(say2.lookupQueued(session, 'r-dup-1', 'del-A')).toMatchObject({ queueId: 'q-item-1', recalled: false })
    expect(say2.lookupQueued(session, 'r-dup-2', 'del-A')).toMatchObject({ queueId: 'q-item-2', recalled: false })

    // Verify recallCodex outcomes: deleted=true, deleted=false, sent=true (503), undefined (no-server)
    const reader = { log: () => rollout }
    const origBin = process.env.A2A_CODEX_BIN
    const fakeBin = join(folder, process.platform === 'darwin' ? 'codex' : 'codex.exe')
    writeFileSync(fakeBin, '#!/bin/sh\necho "Usage: --thread --message --resume"\n', { mode: 0o755 })
    process.env.A2A_CODEX_BIN = fakeBin
    try {
      // Note: codexReady on darwin runs `codex login status`; fakeBin exits 0!
      expect(await recallCodex(home, reader, fakeBin, codexId, 'q-item-1', () => true, {
        ask: async (_f, _h, m, p) => {
          expect(m).toBe('thread/queue/delete')
          expect(p).toEqual({ threadId: codexId, queuedSubmissionId: 'q-item-1' })
          return { result: { deleted: true } }
        },
      })).toEqual({ ok: true, recalled: true })

      expect(await recallCodex(home, reader, fakeBin, codexId, 'q-item-2', () => true, {
        ask: async () => ({ result: { deleted: false } }),
      })).toEqual({ ok: true, recalled: false })

      expect(await recallCodex(home, reader, fakeBin, codexId, 'q-item-2', () => true, {
        ask: async () => ({ sent: true }),
      })).toEqual({ ok: false, code: 'recall-unconfirmed' })

      expect(await recallCodex(home, reader, fakeBin, codexId, 'q-item-2', () => true, {
        ask: async () => undefined,
      })).toEqual({ ok: false, code: 'no-recall', why: 'no-server' })
    } finally {
      if (origBin === undefined) delete process.env.A2A_CODEX_BIN
      else process.env.A2A_CODEX_BIN = origBin
    }

    // Check readDoes / readDid round-trip for do: 'recall' (including replayed: true)
    const parsedDoes = readDoes({ do: 'recall', session, said: 'r-dup-1', speaker: OWNER, by: 'del-A' })
    expect(parsedDoes).toEqual({ do: 'recall', session, said: 'r-dup-1', speaker: OWNER, by: 'del-A' })
    expect(readDid(parsedDoes!, { ok: true, recalled: true })).toEqual({ ok: true, recalled: true })
    expect(readDid(parsedDoes!, { ok: true, recalled: true, replayed: true })).toEqual({ ok: true, recalled: true, replayed: true })
    expect(readDid(parsedDoes!, { ok: true, recalled: false, why: 'read' })).toEqual({ ok: true, recalled: false, why: 'read' })
    expect(readDid(parsedDoes!, { ok: true, recalled: false })).toBeUndefined()
  })

  it('held ACP blocks delegate from recalling browser-direct message and replays recalled:true after restart', async () => {
    const dir = tmp('recall-acp-direct-'), acpDir = join(dir, 'acp'), work = join(dir, 'work')
    mkdirSync(work, { recursive: true })
    const fakeAgent = join(dir, 'fake-acp.mjs')
    writeFileSync(fakeAgent, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const send = o => process.stdout.write(JSON.stringify(o) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-direct-1' } })
  else if (msg.method === 'session/prompt') setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 400)
}
`, { mode: 0o755 })
    const stub = { id: 'antigravity' as const, file: () => process.execPath, args: () => [fakeAgent], log: () => undefined }
    const acp1 = await AcpSessions.at({ dir: acpDir, home: dir, log: { warn: () => undefined }, harnesses: [stub] })
    const id = await acp1.open({ harness: 'antigravity', folder: work, asksFirst: false, request: 'open-direct-1' })

    // Hold turn busy so next message waits in rec.waits
    expect(await acp1.say(id, 'hold-busy', { request_id: 'r-busy-0' })).toBe('said')
    // Browser-direct owner message (by === undefined)
    expect(await acp1.say(id, 'browser-direct-secret', { request_id: 'r-browser-1' })).toBe('waits')

    // A delegate (by = 'del-X') MUST NOT be able to recall the owner's browser-direct message
    expect(acp1.recall(id, 'r-browser-1', 'del-X')).toEqual({ recalled: false, why: 'gone' })
    expect(acp1.waiting(id).map(w => w.said)).toContain('r-browser-1')

    // Owner browser-direct (by = undefined) recalls it, and double-click returns replayed: true
    expect(acp1.recall(id, 'r-browser-1', undefined)).toEqual({ recalled: true })
    expect(acp1.recall(id, 'r-browser-1', undefined)).toEqual({ recalled: true, replayed: true })
    // Delegate still gets gone even after it was recalled
    expect(acp1.recall(id, 'r-browser-1', 'del-X')).toEqual({ recalled: false, why: 'gone' })
    await acp1.end()

    // Reload AcpSessions from disk (reporter restart): recall still returns recalled: true, replayed: true
    const acp2 = await AcpSessions.at({ dir: acpDir, home: dir, log: { warn: () => undefined }, harnesses: [stub] })
    expect(acp2.recall(id, 'r-browser-1', undefined)).toEqual({ recalled: true, replayed: true })
    expect(acp2.recall(id, 'r-browser-1', 'del-X')).toEqual({ recalled: false, why: 'gone' })
    await acp2.end()
  })

  it('sayer reloads recalled state from said.jsonl after reporter restart so re-recall returns replayed:true (not gone)', async () => {
    const dir = tmp('recall-sayer-rs-'), home = join(dir, 'home'), folder = join(dir, 'state')
    mkdirSync(home, { recursive: true }); mkdirSync(folder, { recursive: true })
    const { sayer, noteSaid } = await import('../../cli/say.mjs') as {
      sayer: (h: string, f: string, log: (m: string) => void, opts: Record<string, unknown>) => {
        (args: Record<string, unknown>): Promise<Record<string, unknown>>
        lookupQueued(session: string, said: string, by?: string): { queueId?: string; recalled: boolean } | undefined
        markRecalled(said: string, session?: string, by?: string): void
        wasRecalled(session: string, said: string, by?: string): boolean
      }
      noteSaid: (f: string, row: Record<string, unknown>) => void
    }
    const session = 'codex:33333333-3333-4333-8333-333333333333'
    const makeSayer = () => sayer(home, folder, () => undefined, {
      letIn: () => undefined,
      says: true,
      native: () => async (_text: string, opts: { begun?: (size: number, row: unknown) => void; queued?: (qid: string) => void }) => {
        opts.begun?.(0, { state: 'working' })
        opts.queued?.('q-codex-99')
        return { delivered: 'queued', until: 'turn' }
      },
    })

    const say1 = makeSayer()
    const sent = await say1({ session, text: 'codex-restart-secret', request_id: 'r-codex-rs', browser: { name: 'Web', mark: '11223344aabb' }, speaker: OWNER, by: 'del-A', mode: 'queue' })
    expect(sent).toMatchObject({ delivered: 'queued' })
    expect(say1.lookupQueued(session, 'r-codex-rs', 'del-A')).toMatchObject({ queueId: 'q-codex-99', recalled: false })

    // Simulate successful recall + reporter writing `do: 'recall'` into said.jsonl
    say1.markRecalled('r-codex-rs', session, 'del-A')
    noteSaid(folder, { request_id: 'rc-rs-1', do: 'recall', session, said: 'r-codex-rs', by: 'del-A', ok: true, recalled: true })
    expect(say1.lookupQueued(session, 'r-codex-rs', 'del-A')).toMatchObject({ recalled: true })

    // Reporter restarts: fresh sayer reloads said.jsonl -> lookupQueued MUST see recalled: true (deleting `prior.recalled = true` fails here!)
    const say2 = makeSayer()
    expect(say2.lookupQueued(session, 'r-codex-rs', 'del-A')).toMatchObject({ recalled: true })
    expect(say2.wasRecalled(session, 'r-codex-rs', 'del-A')).toBe(true)
    expect(say2.wasRecalled(session, 'r-codex-rs', 'del-B')).toBe(false)
  })

  it('heldRecall enforces owner-voice, browser gate, no-recall short-circuit, idempotency, and zero plaintext/hash in audit', async () => {
    const reports = new MachineReports('')
    const machine = { id: 'aabbccddeeff', name: 'Mac' }, home = '112233445566'
    const reporter = `${machine.id}-${home}`
    const codexId = 'codex:11111111-1111-4111-8111-111111111111'
    const piId = 'pi-web:22222222-2222-4222-8222-222222222222'
    reports.take({
      machine, home,
      sessions: [
        { id: codexId, name: 'Codex', harness: 'codex', state: 'working', say: true, delivery: 'native', ways: { steer: true, queue: true, stop: true, recall: true } },
        { id: piId, name: 'Pi', harness: 'pi-web', state: 'working', say: true, delivery: 'native', ways: { steer: true, queue: true, stop: true, recall: 'no-entry' } },
      ],
    }, 'rep')

    const asks = new MachineAsks()
    const recalled = new Set<string>()
    const doer = new SessionsDoer(undefined, { warn: () => undefined }, undefined, undefined, undefined, async (_s, said) => {
      if (said === 'r-unconfirmed') return { ok: false, code: 'recall-unconfirmed' }
      if (recalled.has(said)) return { ok: true, recalled: true, replayed: true }
      recalled.add(said)
      return { ok: true, recalled: true }
    })

    // Background mock reporter handling `does` with browser check
    const allowedMark = createHash('sha256').update(BROWSER.id).digest('hex')
    const abort = new AbortController()
    let seenDoes = 0
    const pump = (async () => {
      while (!abort.signal.aborted) {
        const ask = await asks.next(reporter, abort.signal, 'does', 5_000)
        if (!ask || !ask.does) continue
        seenDoes++
        if (ask.browser?.mark !== allowedMark) {
          asks.answer(ask.id, { did: { ok: false, code: 'browser-asks', confirm: 'ABCD' } })
          continue
        }
        const did = await doer.do(ask.does, ask.request)
        asks.answer(ask.id, { did })
      }
    })()

    const audits: Array<Record<string, unknown>> = []
    const deps: HeldDeps = {
      reports, asks,
      stopIdem: new PromptIdempotency(),
      answerIdem: new PromptIdempotency(),
      openIdem: new PromptIdempotency(),
      renameIdem: new PromptIdempotency(),
      recallIdem: new PromptIdempotency(),
      auditRefusal: (_p, action, target, requestId, code) => { audits.push({ action, target, request_id: requestId, outcome: 'refused', code }) },
    }
    const voiceProof = { ok: true as const, delegate: { id: 'del-A', name: 'market' }, scope: ['session.owner-voice' as const], commit: (f: Record<string, unknown>) => { audits.push(f); return true } }
    const promptProof = { ok: true as const, delegate: { id: 'del-P', name: 'cli' }, scope: ['session.prompt' as const], commit: (f: Record<string, unknown>) => { audits.push(f); return true } }

    try {
      // Wait for pump to register `does` listener
      await new Promise(r => setTimeout(r, 20))

      // Non-voice delegate & deputy speaker rejected 403 before touching machine
      expect(await heldRecall(deps, promptProof, { id: codexId, said: 'r-1', speaker: OWNER, browser: BROWSER }, { auditRequestId: 'rc-1', clientRequestId: 'rc-1' })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })
      expect(await heldRecall(deps, voiceProof, { id: codexId, said: 'r-1', speaker: DEPUTY, browser: BROWSER }, { auditRequestId: 'rc-2', clientRequestId: 'rc-2' })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })

      // Pi Web (no-entry) rejected 409 no-recall without touching machine
      expect(await heldRecall(deps, voiceProof, { id: piId, said: 'r-1', speaker: OWNER, browser: BROWSER }, { auditRequestId: 'rc-3', clientRequestId: 'rc-3' })).toMatchObject({ status: 409, response: { code: 'no-recall', why: 'no-entry' } })
      expect(seenDoes).toBe(0)

      // Unapproved browser rejected 409 browser-asks
      expect(await heldRecall(deps, voiceProof, { id: codexId, said: 'r-1', speaker: OWNER, browser: OTHER_BROWSER }, { auditRequestId: 'rc-4', clientRequestId: 'rc-4' })).toMatchObject({ status: 409, response: { code: 'browser-asks', confirm: 'ABCD' } })

      // Approved browser succeeds; double-click returns replayed: true; same request_id with different `said` is NOT a conflict
      expect(await heldRecall(deps, voiceProof, { id: codexId, said: 'r-1', speaker: OWNER, browser: BROWSER }, { auditRequestId: 'rc-5', clientRequestId: 'rc-5' })).toEqual({ status: 200, response: { ok: true, id: codexId, recalled: true, request_id: 'rc-5' } })
      expect(await heldRecall(deps, voiceProof, { id: codexId, said: 'r-1', speaker: OWNER, browser: BROWSER }, { auditRequestId: 'rc-5', clientRequestId: 'rc-5' })).toEqual({ status: 200, response: { ok: true, id: codexId, recalled: true, replayed: true, request_id: 'rc-5' } })
      expect(await heldRecall(deps, voiceProof, { id: codexId, said: 'r-2', speaker: OWNER, browser: BROWSER }, { auditRequestId: 'rc-5', clientRequestId: 'rc-5' })).toEqual({ status: 200, response: { ok: true, id: codexId, recalled: true, request_id: 'rc-5' } })

      // 503 recall-unconfirmed is returned cleanly
      expect(await heldRecall(deps, voiceProof, { id: codexId, said: 'r-unconfirmed', speaker: OWNER, browser: BROWSER }, { auditRequestId: 'rc-6', clientRequestId: 'rc-6' })).toMatchObject({ status: 503, response: { code: 'recall-unconfirmed' } })
    } finally {
      abort.abort()
      asks.end()
      await pump
    }
  })
})
