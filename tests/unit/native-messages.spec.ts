// @vitest-environment node
/** No live client, browser approval or real home is used in these tests. */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { MachineReports, readMachineReport } from '../../src/machine-reports.ts'
import { sayInWindow, SayFlights } from '../../src/machine-say.ts'
import { SessionImages } from '../../src/session-images.ts'
import { listUserSessions } from '../../src/user-sessions.ts'
import { eventsPageOf, wordSteps } from '../../src/session-events-page.ts'
import { HARNESSES, messageSources, reportSources } from '../../cli/report.mjs'
import { browserGate, sayer } from '../../cli/say.mjs'

const windowsSessionMock = vi.hoisted(() => vi.fn())
vi.mock('../../cli/windows-session.mjs', async original => {
  const mod = await original<typeof import('../../cli/windows-session.mjs')>()
  return { ...mod, windowsSession: (...args: unknown[]) => windowsSessionMock(...args) }
})

const uuid = '019b67d2-1071-70a6-b254-0123456789ab'
const machine = { id: '001122334455', name: 'local' }
const home = 'abcdefabcdef'
const speaker = { kind: 'owner' as const, id: 'person-1', name: 'Owner' }
const browser = { mark: '9'.repeat(64), name: 'Browser' }
const ask = { speaker, session: `codex:${uuid}`, request_id: 'request-1', text: '看下一行\n并核对一次。', browser }
const dir = () => mkdtempSync(join(tmpdir(), 'report-text-'))
const sources = ['claude-code', 'codex', 'pi-web'] as const

it('keeps native delivery opt-in, including when reporting all four sources', () => {
  const all = reportSources('claude-code,antigravity,codex,pi-web')
  expect(messageSources(undefined, all)).toEqual([])
  expect(messageSources('codex,pi-web', reportSources(), 'win32')).toBeUndefined()
  expect(messageSources('codex,unknown', all, 'win32')).toBeUndefined()
  expect(messageSources('antigravity', all, 'win32')).toBeUndefined()
  expect(messageSources(sources.join(','), all, 'win32')).toEqual([...sources])
  expect(messageSources('codex', all, 'darwin')).toEqual(['codex'])
  expect(messageSources('pi-web', all, 'darwin')).toEqual(['pi-web'])
  expect(messageSources('codex,pi-web', all, 'darwin')).toEqual(['codex', 'pi-web'])
  expect(messageSources('codex', reportSources(), 'darwin')).toBeUndefined()
  expect(messageSources('pi-web', reportSources(), 'darwin')).toBeUndefined()
  for (const other of ['claude-code', 'codex,claude-code', 'pi-web,claude-code']) {
    expect(messageSources(other, all, 'darwin')).toBeUndefined()
  }
  expect(messageSources('codex', all, 'linux')).toBeUndefined()
  expect(messageSources('pi-web', all, 'linux')).toBeUndefined()
  expect(HARNESSES['claude-code'].untilQueued).toBe('step')
  expect(HARNESSES.antigravity.untilQueued).toBe('turn')
  expect(HARNESSES['pi-web'].untilQueued).toBe('turn')
  expect(HARNESSES.codex.untilQueued).toBeUndefined()
})

it('accepts unambiguous native owner text only for a specific client, never opening or controlling indexed chats', () => {
  const sessions = sources.map(harness => ({ id: `${harness}:${uuid}`, harness, name: 'test', state: 'idle', say: true, delivery: 'native' as const }))
  const parse = (rows: object[]) => {
    const out = readMachineReport({ machine, home, sessions: rows, opens: ['codex', 'pi-web'], folders: ['/work'] })
    if (typeof out === 'string') throw Error(out)
    return out.report
  }
  const report = parse(sessions)
  expect(report.sessions).toEqual(sessions)
  expect(report.opens).toBeUndefined()
  for (const change of [{ delivery: undefined }, { delivery: 'shell' }, { mute: 'off' }, { say: false }, { why: 'dialog' }, { why: 'exited' }]) {
    expect(parse(sessions.slice(1).map(row => ({ ...row, ...change }))).sessions.every(row => !row.say)).toBe(true)
  }
  const reports = new MachineReports('')
  reports.take(report, 'a')
  reports.take({ ...report, home: 'aaaaaabbbbbb' }, 'b')
  expect(reports.sessions().filter(x => x.ambiguous)).toHaveLength(6)
})

it('does not authorize commands, empty text, images, or an unconfirmed browser', async () => {
  const folder = dir(), send = vi.fn(), letIn = vi.fn(() => ({ code: 'browser-asks' }))
  const say = sayer(folder, folder, vi.fn(), { native: () => send, says: false, letIn })
  for (const text of [' /clear', '\x1b!echo']) expect(await say({ ...ask, text })).toHaveProperty('code', 'command')
  for (const text of ['', '\x00']) expect(await say({ ...ask, text })).toHaveProperty('code', 'text')
  expect(await say({ ...ask, images: [{ image: 'a'.repeat(32), type: 'image/png', bytes: 8, sha256: 'b'.repeat(64) }] })).toEqual({ code: 'no-images' })
  expect(letIn).not.toHaveBeenCalled()
  expect(await say(ask)).toEqual({ code: 'browser-asks' })
  expect(send).not.toHaveBeenCalled()
  const decision = join(folder, 'browsers.json')
  const gate = browserGate(folder, vi.fn(), false, [...sources])
  writeFileSync(decision, JSON.stringify({ [browser.mark]: { allowed: false, at: Date.now() } }))
  expect(gate(browser)).toEqual({ code: 'browser-refused' })
  expect(gate({ ...browser, name: 'spoof\nABCD' })).toEqual({ code: 'browser' })
  writeFileSync(decision, JSON.stringify({ [browser.mark]: { allowed: true, destinations: [...sources] } }))
  expect(gate(browser)).toBeUndefined()
})

it('handles an older host that omits speaker the same way as a window, without reading host audit files', async () => {
  const folder = dir(), log = join(folder, 'codex.jsonl'), ts = new Date().toISOString()
  writeFileSync(log, '')
  const send = vi.fn(async (text: string, helpers: { begun(size: number): void }) => {
    helpers.begun(statSync(log).size)
    appendFileSync(log, `${JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } })}\n`)
    return { delivered: 'queued' as const }
  })
  const say = sayer(folder, folder, vi.fn(), { native: () => send, logOf: () => log, says: false, letIn: () => undefined })
  expect(await say({ ...ask, speaker: undefined })).toEqual({ delivered: 'queued' })
  const [only] = wordSteps('codex', log, 0).steps
  expect(say.whose(ask.session, only!.place)).toEqual({ speaker: { kind: 'owner', id: 'owner', name: 'owner' }, request_id: ask.request_id })
})

it('deduplicates concurrent and restarted sends, preserves until, and keeps text and browser secrets out of audit', async () => {
  const folder = dir(), log = join(folder, 'pi.jsonl'), ts = new Date().toISOString()
  const piSession = `pi-web:${uuid}`
  writeFileSync(log, `${JSON.stringify({ type: 'session', id: uuid, timestamp: ts })}\n`)
  const send = vi.fn(async (text: string, helpers: { begun(size: number): void }) => {
    helpers.begun(statSync(log).size)
    appendFileSync(log, `${JSON.stringify({ type: 'message', id: '1', parentId: null, timestamp: ts, message: { role: 'user', content: text } })}\n`)
    return { delivered: 'queued' as const, until: 'turn' as const }
  })
  const start = () => sayer(folder, folder, vi.fn(), { native: () => send, logOf: () => log, says: false, letIn: () => undefined })
  const say = start(), piAsk = { ...ask, session: piSession }
  expect(await Promise.all([say(piAsk), say(piAsk)])).toEqual([
    { delivered: 'queued', until: 'turn' },
    { delivered: 'queued', until: 'turn', replayed: true },
  ])
  expect(await start()(piAsk)).toEqual({ delivered: 'queued', until: 'turn', replayed: true })
  expect(await say({ ...piAsk, session: `codex:${uuid}` })).toEqual({ code: 'request-id-conflict' })
  expect(await say({ ...piAsk, text: 'other message' })).toEqual({ code: 'request-id-conflict' })
  expect(send).toHaveBeenCalledTimes(1)
  const [entry] = wordSteps('pi-web', log, 0).steps
  expect(start().whose(piSession, entry!.place)).toEqual({ speaker, request_id: piAsk.request_id })
  const notes = readFileSync(join(folder, 'said.jsonl'), 'utf8')
  expect(notes.trim().split('\n')).toHaveLength(2)
  expect(notes).not.toContain('看下一行')
  expect(notes).not.toContain(browser.mark)
})

it('does not resend or attribute unknown deliveries even after restarting', async () => {
  const folder = dir(), log = join(folder, 'codex.jsonl'), ts = new Date().toISOString()
  writeFileSync(log, '')
  const send = vi.fn((_text: string, helpers: { begun(size: number): void }) => {
    helpers.begun(statSync(log).size)
    // Even if the words later appear in the log, an uncertain send must never be attributed.
    appendFileSync(log, `${JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: ask.text } })}\n`)
    throw Error('sensitive client error')
  })
  const start = () => sayer(folder, folder, vi.fn(), { native: () => send, logOf: () => log, says: false, letIn: () => undefined })
  expect(await start()(ask)).toEqual({ code: 'window', why: 'unsent' })
  expect(await start()(ask)).toEqual({ code: 'window', why: 'unsent', replayed: true })
  expect(send).toHaveBeenCalledTimes(1)
  const [entry] = wordSteps('codex', log, 0).steps
  expect(start().whose(ask.session, entry!.place)).toBeUndefined()
  expect(readFileSync(join(folder, 'said.jsonl'), 'utf8')).not.toContain('sensitive')
})

it('attributes Codex, Pi Web, and Windows Claude peer rows by log position without stealing identical messages', async () => {
  const folder = dir(), ts = new Date().toISOString(), text = ask.text
  const wrapped = `Another Claude session sent a message:\n${text}\n\nThis came from another Claude session — context`

  // 1. Windows Claude Code peer wrapper: two identical peer rows — only the positionally matched one is unwrapped & attributed.
  const ccLog = join(folder, 'claude.jsonl')
  writeFileSync(ccLog, `${JSON.stringify({ type: 'user', timestamp: ts, origin: { kind: 'peer' }, message: { role: 'user', content: wrapped } })}\n`)
  const ccSession = `claude-code:${uuid}`
  const ccSend = vi.fn(async (_text: string, helpers: { begun(size: number): void }) => {
    helpers.begun(statSync(ccLog).size)
    appendFileSync(ccLog, `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: text, timestamp: ts })}\n`)
    appendFileSync(ccLog, `${JSON.stringify({ type: 'user', timestamp: ts, origin: { kind: 'peer' }, message: { role: 'user', content: wrapped } })}\n`)
    return { delivered: 'queued' as const, until: 'step' as const }
  })
  const ccSay = sayer(folder, folder, vi.fn(), { native: () => ccSend, logOf: () => ccLog, says: false, letIn: () => undefined })
  expect(await ccSay({ ...ask, session: ccSession, request_id: 'cc-1' })).toEqual({ delivered: 'queued', until: 'step' })
  const ccPage = eventsPageOf['claude-code']!(ccLog, { limit: 10, chars: 4000, whose: place => ccSay.whose(ccSession, place) })
  expect(ccPage.events).toHaveLength(2)
  expect(ccPage.events[0]!.data).toMatchObject({ content: [{ text: wrapped }], source: { kind: 'peer' } })
  expect(ccPage.events[1]!.data).toMatchObject({ content: [{ text }], source: { kind: 'user', speaker, request_id: 'cc-1' } })

  // 2. Codex: pre-existing identical user message is unattributed; positionally matched send gets speaker & request_id.
  const cxLog = join(folder, 'codex.jsonl')
  writeFileSync(cxLog, `${JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } })}\n`)
  const cxSession = `codex:${uuid}`
  const cxSend = vi.fn(async (_text: string, helpers: { begun(size: number): void }) => {
    helpers.begun(statSync(cxLog).size)
    appendFileSync(cxLog, `${JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } })}\n`)
    return { delivered: 'queued' as const }
  })
  const cxSay = sayer(folder, dir(), vi.fn(), { native: () => cxSend, logOf: () => cxLog, says: false, letIn: () => undefined })
  expect(await cxSay({ ...ask, session: cxSession, request_id: 'cx-1' })).toEqual({ delivered: 'queued' })
  const cxPage = eventsPageOf.codex!(cxLog, { limit: 10, chars: 4000, whose: place => cxSay.whose(cxSession, place) })
  expect(cxPage.events).toHaveLength(2)
  expect(cxPage.events[0]!.data.source).toEqual({ kind: 'user' })
  expect(cxPage.events[1]!.data.source).toEqual({ kind: 'user', speaker, request_id: 'cx-1' })

  // 3. Pi Web: follows only the active branch, ignoring identical user messages on abandoned branches.
  const piLog = join(folder, 'pi.jsonl')
  writeFileSync(piLog, [
    { type: 'session', id: uuid, timestamp: ts },
    { type: 'message', id: '1', parentId: null, timestamp: ts, message: { role: 'user', content: 'root' } },
    { type: 'message', id: '2', parentId: '1', timestamp: ts, message: { role: 'user', content: text } }, // abandoned branch
  ].map(r => JSON.stringify(r)).join('\n') + '\n')
  const piSession = `pi-web:${uuid}`
  const piSend = vi.fn(async (_text: string, helpers: { begun(size: number): void }) => {
    helpers.begun(statSync(piLog).size)
    appendFileSync(piLog, `${JSON.stringify({ type: 'message', id: '3', parentId: '1', timestamp: ts, message: { role: 'user', content: text } })}\n`)
    return { delivered: 'queued' as const, until: 'turn' as const }
  })
  const piSay = sayer(folder, dir(), vi.fn(), { native: () => piSend, logOf: () => piLog, says: false, letIn: () => undefined })
  expect(await piSay({ ...ask, session: piSession, request_id: 'pi-1' })).toEqual({ delivered: 'queued', until: 'turn' })
  const piPage = eventsPageOf['pi-web']!(piLog, { limit: 10, chars: 4000, whose: place => piSay.whose(piSession, place) })
  expect(piPage.events.map(e => e.data.content[0].text)).toEqual(['root', text])
  expect(piPage.events[0]!.data.source).toEqual({ kind: 'user' })
  expect(piPage.events[1]!.data.source).toEqual({ kind: 'user', speaker, request_id: 'pi-1' })
})

it('marks toClaude pre-write helper exit as untouched so the same request_id can retry, while unknown exit stays locked', async () => {
  const { nativeRoutes } = await import('../../cli/session-delivery.mjs')
  const homeDir = dir(), stateDir = dir(), ccDir = join(homeDir, '.claude', 'sessions')
  mkdirSync(ccDir, { recursive: true })
  const log = join(homeDir, 'claude.jsonl'), ts = new Date().toISOString()
  writeFileSync(log, '')
  const pid = process.pid, pipe = 'a'.repeat(32)
  writeFileSync(join(ccDir, `${pid}.json`), JSON.stringify({
    pid, sessionId: uuid, kind: 'interactive', peerProtocol: 1,
    procStart: '133500000000000000', messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${pipe}`,
  }))
  writeFileSync(join(ccDir, `${pid}.${'b'.repeat(64)}.key`), 'key')
  const row = { id: `claude-code:${uuid}`, harness: 'claude-code', pid, state: 'idle' }
  const reader = { sessions: () => [row], log: () => log }
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    const routes = await nativeRoutes('claude-code', [row], { home: homeDir, reader, skip: [], current: () => true })
    const route = routes.get(row.id)
    expect(route).toBeTypeOf('function')
    const say = sayer(homeDir, stateDir, vi.fn(), { native: id => routes.get(id), logOf: () => log, says: false, letIn: () => undefined })
    const ccAsk = { ...ask, session: row.id, request_id: 'retry-1' }

    // Helper exited before writing (sent !== 'wrote' and sent !== undefined) -> untouched: true -> same request_id can retry.
    windowsSessionMock.mockResolvedValueOnce('closed')
    expect(await say(ccAsk)).toEqual({ code: 'window', why: 'closed' })

    // Retry with the SAME request_id succeeds when helper writes and peer row lands.
    windowsSessionMock.mockImplementationOnce(async () => {
      const wrapped = `Another Claude session sent a message:\n${ccAsk.text}\n\nThis came from another Claude session`
      appendFileSync(log, `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: ccAsk.text, timestamp: ts })}\n`)
      appendFileSync(log, `${JSON.stringify({ type: 'user', timestamp: ts, origin: { kind: 'peer' }, message: { role: 'user', content: wrapped } })}\n`)
      return 'wrote'
    })
    expect(await say(ccAsk)).toEqual({ delivered: 'queued', until: 'step' })
    expect(windowsSessionMock).toHaveBeenCalledTimes(2)

    // Unknown helper outcome (sent === undefined) is NOT untouched -> same request_id replays unsent and does not retry.
    windowsSessionMock.mockResolvedValueOnce(undefined)
    const unknownAsk = { ...ask, session: row.id, request_id: 'retry-2' }
    expect(await say(unknownAsk)).toEqual({ code: 'window', why: 'unsent' })
    expect(await say(unknownAsk)).toEqual({ code: 'window', why: 'unsent', replayed: true })
    expect(windowsSessionMock).toHaveBeenCalledTimes(3)
  } finally {
    Object.defineProperty(process, 'platform', savedPlatform)
    windowsSessionMock.mockReset()
  }
})

it('host accepts only step|turn on queued, strips invalid until, preserves until on replay, and supports 3-way compatibility & 409 ambiguous-session', async () => {
  const reports = new MachineReports('')
  const flights = new SayFlights()
  const images = new SessionImages()
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const stored = images.put(png)
  if (!stored.ok) throw Error(stored.error)
  const baseInput = {
    mode: 'steer', text: 'ping', requestId: 'r-1', browser: { id: 'a'.repeat(32), name: 'Safari' }, speaker,
    delegate: { id: null, name: 'browser-owner' }, scope: undefined, callerTaint: '',
  }
  const runSay = async (id: string, answer: Record<string, unknown>, requestId = 'r-1', picIds?: string[]) =>
    await sayInWindow({
      row: target => reports.sessions().find(s => s.id === target),
      hears: () => true,
      ask: async () => ({ said: answer }),
      commit: () => true,
      images,
      flights,
    }, { ...baseInput, id, requestId, ...(picIds ? { images: picIds } : {}) })

  const listDeps = () => ({
    ids: () => [],
    live: () => false,
    joined: () => false,
    archived: () => false,
    agent: () => undefined,
    name: () => '',
    team: () => null,
    role: () => null,
    mtimeMs: () => undefined,
    reported: () => reports.sessions(),
    reads: () => true,
    says: () => true,
  })

  // Host enforces owner-only and rejects deputy via for remote sessions
  expect(await sayInWindow({
    row: target => reports.sessions().find(s => s.id === target), hears: () => true, ask: async () => ({ said: { delivered: 'queued' } }), commit: () => true, images, flights,
  }, { ...baseInput, id: `codex:${uuid}`, requestId: 'r-agent', speaker: { kind: 'agent' } })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })
  expect(await sayInWindow({
    row: target => reports.sessions().find(s => s.id === target), hears: () => true, ask: async () => ({ said: { delivered: 'queued' } }), commit: () => true, images, flights,
  }, { ...baseInput, id: `codex:${uuid}`, requestId: 'r-via', delegate: { id: 'del-1', name: 'Deputy' }, scope: ['session.owner-deputy'], speaker: { ...speaker, via: { id: 'd-1', name: 'Deputy' } } })).toMatchObject({ status: 403, response: { code: 'owner-deputy-not-open' } })

  // Case A: earlier native-delivery reporter -> current host (delivery: 'native', no images, no until)
  reports.take({ machine, home, images: true, sessions: [{ id: `codex:${uuid}`, harness: 'codex', name: 'C', state: 'idle', say: true, delivery: 'native' }] }, 'd-1')
  const listedRaw = listUserSessions(listDeps())
  expect(listedRaw.sessions[0]).toMatchObject({ id: `codex:${uuid}`, can: ['read', 'say'] })
  expect(listedRaw.sessions[0]!.can).not.toContain('image')
  expect(await runSay(`codex:${uuid}`, { delivered: 'queued' }, 'r-raw')).toEqual({
    status: 200,
    response: { ok: true, id: `codex:${uuid}`, delivered: 'queued', request_id: 'r-raw' },
  })
  // Native delivery refuses images even when reporter advertises images: true
  expect(await runSay(`codex:${uuid}`, { delivered: 'queued' }, 'r-img', [stored.image])).toMatchObject({
    status: 409,
    response: { ok: false, code: 'no-images' },
  })

  // Case B: until filtering ('step' | 'turn' on queued only; invalid or on steered stripped; preserved on replay)
  expect(await runSay(`codex:${uuid}`, { delivered: 'queued', until: 'step' }, 'r-step')).toEqual({
    status: 200,
    response: { ok: true, id: `codex:${uuid}`, delivered: 'queued', until: 'step', request_id: 'r-step' },
  })
  expect(await runSay(`codex:${uuid}`, { delivered: 'queued', until: 'turn' }, 'r-turn')).toEqual({
    status: 200,
    response: { ok: true, id: `codex:${uuid}`, delivered: 'queued', until: 'turn', request_id: 'r-turn' },
  })
  // Its window holds them back until somebody lets them in there.
  expect((await runSay(`codex:${uuid}`, { delivered: 'queued', until: 'click' }, 'r-click')).response).toEqual({ ok: true, id: `codex:${uuid}`, delivered: 'queued', until: 'click', request_id: 'r-click' })
  expect(await runSay(`codex:${uuid}`, { delivered: 'queued', until: 'whenever' }, 'r-bad')).toEqual({
    status: 200,
    response: { ok: true, id: `codex:${uuid}`, delivered: 'queued', request_id: 'r-bad' },
  })
  expect(await runSay(`codex:${uuid}`, { delivered: 'steered', until: 'step' }, 'r-steered')).toEqual({
    status: 200,
    response: { ok: true, id: `codex:${uuid}`, delivered: 'steered', request_id: 'r-steered' },
  })
  expect(await runSay(`codex:${uuid}`, { delivered: 'queued', until: 'turn', replayed: true }, 'r-turn')).toEqual({
    status: 200,
    response: { ok: true, id: `codex:${uuid}`, delivered: 'queued', until: 'turn', request_id: 'r-turn', replayed: true },
  })

  // Image-flight replay on host (SayFlights) preserves until without calling ask() a second time
  reports.take({ machine, home, images: true, sessions: [{ id: `claude-code:${uuid}`, harness: 'claude-code', name: 'CC', state: 'idle', say: true }] }, 'd-1')
  let askCalls = 0
  const askWin = async () => { askCalls++; return { said: { delivered: 'queued', until: 'step' } } }
  const firstImg = await sayInWindow({ row: target => reports.sessions().find(s => s.id === target), hears: () => true, ask: askWin, commit: () => true, images, flights }, { ...baseInput, id: `claude-code:${uuid}`, requestId: 'r-flight', images: [stored.image] })
  const replayImg = await sayInWindow({ row: target => reports.sessions().find(s => s.id === target), hears: () => true, ask: askWin, commit: () => true, images, flights }, { ...baseInput, id: `claude-code:${uuid}`, requestId: 'r-flight', images: [stored.image] })
  expect(askCalls).toBe(1)
  expect(firstImg).toEqual({ status: 200, response: { ok: true, id: `claude-code:${uuid}`, delivered: 'queued', until: 'step', request_id: 'r-flight' } })
  expect(replayImg).toEqual({ status: 200, response: { ok: true, id: `claude-code:${uuid}`, delivered: 'queued', until: 'step', request_id: 'r-flight', replayed: true } })

  // Case C: 0.8.35 reporter -> new host (no delivery field, no images, no until)
  reports.take({ machine, home, sessions: [{ id: `claude-code:${uuid}`, harness: 'claude-code', name: 'CC', state: 'idle', say: true }] }, 'd-1')
  expect(await runSay(`claude-code:${uuid}`, { delivered: 'queued' }, 'r-old')).toEqual({
    status: 200,
    response: { ok: true, id: `claude-code:${uuid}`, delivered: 'queued', request_id: 'r-old' },
  })

  // Case D: 409 ambiguous-session when two active reporters report the same indexed or native session id
  reports.take({ machine, home, sessions: [{ id: `claude-code:${uuid}`, harness: 'claude-code', name: 'CC', state: 'idle', say: true, delivery: 'native' }] }, 'd-1')
  reports.take({ machine, home: 'bbbbbbcccccc', sessions: [{ id: `claude-code:${uuid}`, harness: 'claude-code', name: 'CC2', state: 'idle', say: true, delivery: 'native' }] }, 'd-2')
  const listedAmbig = listUserSessions(listDeps())
  expect(listedAmbig.sessions).toHaveLength(2)
  expect(listedAmbig.sessions.every(s => s.ambiguous === true && s.can.length === 0)).toBe(true)
  expect(await runSay(`claude-code:${uuid}`, { delivered: 'queued' }, 'r-ambig')).toMatchObject({
    status: 409,
    response: { ok: false, code: 'ambiguous-session' },
  })
})
