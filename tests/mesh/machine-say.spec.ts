// @vitest-environment node
/**
 * The owner speaks to a session in a window of another machine: the words wait at the host until the report program there fetches them and
 * types them (`a2a-net user report --say`), and what became of them comes back. The machine is played here; at the end the program itself runs.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { codexHook } from '../../cli/codex-step.mjs'
import { MACHINE_LOST_MS } from '../../src/machine-reports.ts'
import { asks } from '../asking.ts'
import { codexAt, place, reply, THREAD, TWO } from '../codex.ts'
import { AT_WORK, CONSOLE, deskWith, SCREENS } from '../desk.ts'
import { ROWS } from '../picker.ts'
import { HAS, host } from './owner-sessions.ts'

const ID = '0123456789ab', HOME = 'ba9876543210', AT = `machine=${ID}&home=${HOME}`, A = 'claude-code:a'
const OWNER = { kind: 'owner', id: 'u-1', name: 'Morgan' }, BROWSER = { id: 'k'.repeat(43), name: 'Chrome · 10.0.0.1' }, MARK = createHash('sha256').update(BROWSER.id).digest('hex'), TEXT = 'go on\nwith the secret list'
/** A host, and a machine that tells it of its sessions. */
async function between(...rows: object[]) {
  const h = await host(), voice = h.token('session.owner-voice'), reports = h.token('session.report')
  const row = (id: string, more: object = { say: true }): object => ({ id: `claude-code:${id}`, name: id, harness: 'claude-code', state: 'idle', ...more })
  const report = (...all: object[]) => h.call('POST', 'user/sessions', { machine: { id: ID, name: 'a small box' }, home: HOME, sessions: all }, reports)
  expect(await report(...rows.length > 0 ? rows : [row('a')])).toMatchObject({ ok: true })
  const list = async (): Promise<Array<Record<string, any>>> => (await h.call('GET', 'user/sessions')).sessions, of = async (id: string): Promise<Record<string, any>> => (await list()).find(one => one.id === id)!
  return {
    ...h, voice, reports, row, report, of,
    /** The machine comes for words; it stands there when this is over. */
    waits: async (kind = '&for=say') => { const next = h.call('GET', `user/sessions/asked?${AT}${kind}`, undefined, reports); next.catch(() => undefined); await vi.waitFor(async () => { expect((await of(A)).can).toContain(kind === '' ? 'read' : 'say') }); return { next } },
    brings: (ask: { id: string }, more: object = {}) => h.call('POST', 'user/sessions/asked', { ask: ask.id, ...more }, reports),
    say: (more: object = {}, delegate = voice) => h.call('POST', 'user/session/prompt', { id: A, mode: 'steer', text: TEXT, speaker: OWNER, request_id: 'r-1', browser: BROWSER, ...more }, delegate),
    lines: () => h.audit().filter(line => line.action === 'prompt-window' && line.outcome !== 'refused'), refused: () => h.audit().filter(line => line.action === 'prompt-window' && line.outcome === 'refused').map(line => line.code as string),
  }
}

describe('the owner\'s words for a session in a window of another machine', () => {
  it('reach the machine that waits for them, and what became of them comes back; the audit has everything but the words', async () => {
    const b = await between(), { next } = await b.waits(), answer = b.say(), { ask } = await next
    expect(ask).toEqual({ id: expect.any(String), session: A, text: TEXT, mode: 'steer', request_id: 'r-1', browser: { mark: MARK, name: BROWSER.name }, speaker: OWNER, by: expect.any(String) })
    expect(await b.brings(ask, { said: { delivered: 'steered' } })).toMatchObject({ ok: true, taken: true }); expect(await answer).toEqual({ status: 200, ok: true, id: A, delivered: 'steered', request_id: 'r-1' })
    const line = { action: 'prompt-window', target: A, chars: 26, bytes: 26, sha256: createHash('sha256').update(TEXT).digest('hex'), speaker: OWNER, browser: { name: BROWSER.name, mark: MARK.slice(0, 8) }, request_id: 'r-1' }
    expect(b.lines()).toMatchObject([{ ...line, phase: 'accepted', outcome: 'handed-over' }, { ...line, phase: 'delivered', outcome: 'steered' }]); expect(JSON.stringify(b.audit())).not.toMatch(/secret|kkkk/)
    const again = await b.waits(), second = b.say(); await b.brings((await again.next).ask, { said: { delivered: 'queued', replayed: true, more: 'x' } })
    expect(await second).toEqual({ status: 200, ok: true, id: A, delivered: 'queued', request_id: 'r-1', replayed: true }); expect(b.lines().at(-1)).toMatchObject({ outcome: 'queued', replayed: true })
  })

  it('are answered in words of this host\'s own when the machine typed nothing, or does not say what it did', async () => {
    const b = await between(), why = (reason: string) => ({ status: 409, code: 'window', why: reason })
    for (const [said, answer] of [
      ...['exited', 'dialog', 'draft', 'view', 'closed', 'access', 'unsent', 'window'].map(reason => [{ code: 'window', why: reason, error: 'theirs' }, why(reason)] as const),
      [{ code: 'browser-asks', confirm: 'ABCD' }, { status: 409, code: 'browser-asks', confirm: 'ABCD' }], [{ code: 'browser-asks', confirm: '<b>' }, { status: 409, code: 'browser-asks' }], [{ code: 'browser-refused' }, { status: 403, code: 'browser-refused' }], [{ code: 'queue-full' }, { status: 409, code: 'queue-full', next: expect.stringContaining('/user/session/recall') }],
      [{ code: 'command' }, { status: 422, code: 'command' }], [{ code: 'text' }, { status: 400, code: 'text' }], [{ code: 'request-id-conflict' }, { status: 409, code: 'request-id-conflict' }],
      ...[undefined, 'steered', { delivered: 'yes' }, { replayed: true }, { code: 'window', why: 'toString' }, { code: 'constructor' }].map(odd => [odd, { status: 504, code: 'machine-silent', next: expect.stringContaining('the same request_id') }] as const),
    ] as ReadonlyArray<readonly [unknown, Record<string, unknown>]>) {
      const { next } = await b.waits(), told = b.say(); await b.brings((await next).ask, { said }); const got = await told
      expect(got, JSON.stringify(said)).toMatchObject({ ok: false, ...answer }); expect(JSON.stringify(got), JSON.stringify(said)).not.toMatch(/theirs|<b>/); expect(b.lines().at(-1)).toMatchObject({ phase: 'delivery-failed', code: answer.code, ...(answer.why === undefined ? {} : { why: answer.why }) })
    }
  })

  it('come from the owner alone, whole, with a number and from a browser that has one: the machine hears of nothing else', async () => {
    const b = await between(), { next } = await b.waits(), both = b.token('session.prompt', 'session.owner-voice'), agent = { kind: 'agent', id: 'a-1', name: 'helper' }
    for (const [more, delegate, status, code] of [
      [{}, b.token(), 403, 'owner-voice-required'], [{}, b.token('session.prompt'), 403, 'owner-voice-required'], [{}, b.token('session.read'), 403, 'owner-delegate-scope'],
      [{ speaker: agent }, both, 403, 'speaker-not-open'], [{ speaker: { kind: 'agent' } }, both, 403, 'owner-voice-required'], [{ speaker: undefined }, both, 403, 'owner-voice-required'], [{ speaker: { ...OWNER, kind: 'colleague' } }, both, 403, 'speaker-not-open'], [{ speaker: 'owner' }, both, 400, 'speaker'],
      [{ text: ' ' }, both, 400, 'text'], [{ text: 'x'.repeat(8_001) }, both, 400, 'text-too-long'], [{ mode: 'shout' }, both, 400, 'mode'], [{ request_id: undefined }, both, 400, 'request-id'],
      ...[undefined, 'x', { name: 'x' }, { ...BROWSER, id: 'k'.repeat(31) }, { ...BROWSER, id: `${'k'.repeat(40)}/..` }, { ...BROWSER, name: ' ' }, { ...BROWSER, name: 'a\nb' }, { ...BROWSER, name: 'x'.repeat(81) }].map(browser => [{ browser }, both, 400, 'browser'] as const),
      [{ id: 'claude-code:b' }, both, 404, 'unknown-session'],
    ] as ReadonlyArray<readonly [object, string, number, string]>) { expect(await b.say(more, delegate), JSON.stringify(more)).toMatchObject({ status, ok: false, code }); if (code !== 'owner-delegate-scope') expect(b.refused().at(-1)).toBe(code) }
    expect(b.lines()).toEqual([]); expect(JSON.stringify(b.audit())).not.toMatch(/secret|kkkk/)
    const last = b.say({ request_id: 'r-9' }), { ask } = await next; expect(ask.request_id).toBe('r-9'); await b.brings(ask, { said: { delivered: 'steered' } }); expect(await last).toMatchObject({ ok: true })
  })

  it('are refused at once where the list says that nothing can be said, with the reason it gives; nothing is loaded for them', async () => {
    const mutes = ['off', 'window', 'access', 'exited'], b = await between({ id: A, name: 'a', harness: 'claude-code', state: 'idle', say: true }, ...mutes.map(mute => ({ id: `claude-code:${mute}`, name: mute, harness: 'claude-code', state: 'idle', mute })), { id: 'claude-code:older', name: 'older', harness: 'claude-code', state: 'idle' }, { id: 'claude-code:odd', name: 'odd', harness: 'claude-code', state: 'idle', mute: 7 })
    const { next } = await b.waits(); for (const mute of mutes) { expect(await b.of(`claude-code:${mute}`)).toMatchObject({ mute, can: [] }); expect(await b.say({ id: `claude-code:${mute}` })).toMatchObject({ status: 409, code: 'window', why: mute }) }
    for (const id of ['claude-code:older', 'claude-code:odd']) { const row = await b.of(id); expect(row).not.toHaveProperty('mute'); expect(row.can).toEqual([]); expect(await b.say({ id })).toMatchObject({ status: 504, code: 'machine-silent' }) }
    void next; expect(b.lines()).toEqual([]); expect(b.controller.resolveAgent).not.toHaveBeenCalled(); expect(b.has.heard()).toEqual([])
  })

  it('are not kept for a machine that is not there: nothing can be said to it until it comes for words again', async () => {
    const b = await between(); expect((await b.of(A)).can).toEqual([]); expect(await b.say()).toMatchObject({ status: 504, code: 'machine-silent' })
    // It comes for pages alone: the typing is switched off there.
    const { next } = await b.waits(''); expect((await b.of(A)).can).toEqual(['read']); expect(await b.say()).toMatchObject({ status: 504, code: 'machine-silent' }); expect(b.lines()).toEqual([]); void next
    vi.useFakeTimers({ toFake: ['Date'] }); onTestFinished(() => { vi.useRealTimers() }); vi.setSystemTime(Date.now() + MACHINE_LOST_MS + 1); const lost = await b.of(A); expect(lost).toMatchObject({ state: 'lost', can: ['read'] }); expect(lost).not.toHaveProperty('say')
  })

  it('are handed to nobody when the audit cannot be written', async () => {
    const b = await between(), { next } = await b.waits(), path = join(b.home, 'a2a', 'owner-delegates-audit.jsonl'); renameSync(path, `${path}.kept`); mkdirSync(path)
    expect(await b.say()).toMatchObject({ status: 503, code: 'audit' }); rmSync(path, { recursive: true }); renameSync(`${path}.kept`, path); expect(b.lines()).toEqual([])
    const told = b.say({ request_id: 'r-2' }), { ask } = await next; expect(ask.request_id).toBe('r-2'); await b.brings(ask, { said: { delivered: 'steered' } }); expect(await told).toMatchObject({ ok: true })
  })

  it('wait fifteen seconds for the machine, and are not handed out after that', async () => {
    const b = await between(); await b.brings({ id: 'none' }); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); onTestFinished(() => { vi.useRealTimers() })
    const { next } = await b.waits(), told = b.say(), { ask } = await next; let over = false; void told.then(() => { over = true })
    await vi.advanceTimersByTimeAsync(14_900); await b.of(A); expect(over).toBe(false); await vi.advanceTimersByTimeAsync(100)
    expect(await told).toMatchObject({ status: 504, code: 'machine-silent', error: expect.stringContaining('a small box') }); expect(await b.brings(ask, { said: { delivered: 'steered' } })).toMatchObject({ taken: false }); expect(b.lines().at(-1)).toMatchObject({ phase: 'delivery-failed', code: 'machine-silent' })
  })
})

describe('an agent\'s words for a session in a window of another machine', () => {
  const HELPER = { kind: 'agent', id: 'mcp:helper', name: '小帮手' }, SAID = { speaker: HELPER, browser: undefined }, idOf = (token: string): string => token.slice('dshod_queue-'.length)
  /** The machine has two sessions, and tells to whom they are open: to nobody until `opens` is told. */
  async function asked() {
    const b = await between(), seat = b.token('session.prompt'), other = b.token('session.prompt')
    const opens = (...lets: object[]) => b.call('POST', 'user/sessions', { machine: { id: ID, name: 'a small box' }, home: HOME, sessions: [b.row('a', { say: true, goals: true }), b.row('b')], lets }, b.reports)
    const open = (more: object = {}): object => ({ session: A, id: HELPER.id, name: HELPER.name, at: 1_000, by: idOf(seat), ...more })
    await opens(); const { next } = await b.waits()
    return { ...b, seat, other, opens, open, next }
  }

  it('go there once its owner has opened it to that agent, by the delegate this was done with: as the agent\'s, without a browser and without leave for commands', async () => {
    const b = await asked(); expect(await b.say(SAID, b.seat)).toMatchObject({ status: 403, code: 'speaker-not-open' }); await b.opens(b.open()); expect((await b.of(A)).opened).toEqual([{ id: HELPER.id, name: HELPER.name, at: 1_000, by: idOf(b.seat) }])
    // A browser it names all the same is no business of the machine's.
    const told = b.say({ ...SAID, browser: BROWSER }, b.seat), { ask } = await b.next; expect(ask).toEqual({ id: expect.any(String), session: A, text: TEXT, mode: 'steer', request_id: 'r-1', speaker: HELPER, by: idOf(b.seat) })
    await b.brings(ask, { said: { delivered: 'steered' } }); expect(await told).toEqual({ status: 200, ok: true, id: A, delivered: 'steered', request_id: 'r-1' })
    const line = { action: 'prompt-window', target: A, chars: 26, speaker: HELPER, request_id: 'r-1', id: idOf(b.seat) }; expect(b.lines()).toMatchObject([{ ...line, phase: 'accepted' }, { ...line, phase: 'delivered', outcome: 'steered' }])
    for (const row of b.lines()) expect(row).not.toHaveProperty('browser'); expect(JSON.stringify(b.audit())).not.toMatch(/secret|kkkk/)
    const again = await b.waits(), second = b.say({ ...SAID, mode: 'queue', request_id: 'r-2' }, b.seat), waits = (await again.next).ask; expect(waits).toMatchObject({ mode: 'queue', speaker: HELPER }); await b.brings(waits, { said: { delivered: 'queued', until: 'turn' } }); expect(await second).toMatchObject({ ok: true, delivered: 'queued', until: 'turn' })
  })

  it('and no others: not another agent\'s, nor for another session, nor by another delegate, nor as the owner\'s, nor pictures or commands; the machine hears of none of them', async () => {
    const b = await asked(); await b.opens(b.open(), b.open({ session: 'claude-code:b', id: 'mcp:other', name: 'Other' }), b.open({ session: 'claude-code:else' }))
    const closed = [403, 'speaker-not-open'] as const, whole = b.token(), image = { images: ['i'.repeat(32)] }
    for (const mode of ['steer', 'queue']) for (const [more, delegate, [status, code]] of [
      [{ speaker: { ...HELPER, id: 'mcp:other' } }, b.seat, closed], [{ speaker: { ...HELPER, id: HELPER.name } }, b.seat, closed], [{ id: 'claude-code:b' }, b.seat, closed],
      [{}, b.other, closed], [{}, whole, closed], [{}, b.voice, closed],
      [{ speaker: OWNER, browser: BROWSER }, b.seat, [403, 'owner-voice-required']], [{ speaker: { kind: 'agent' } }, b.seat, [403, 'owner-voice-required']], [{ speaker: { kind: 'agent', name: HELPER.name } }, b.seat, [400, 'speaker']], [{ speaker: { ...OWNER, via: { id: HELPER.id, name: HELPER.name } }, browser: BROWSER }, b.seat, [403, 'owner-deputy-required']],
      [image, b.seat, [403, 'owner-voice-required']], [{ text: '/clear' }, b.seat, [422, 'command']], [{ text: ' \n!ls' }, b.seat, [422, 'command']], [{ text: ' ' }, b.seat, [400, 'text']], [{ request_id: undefined }, b.seat, [400, 'request-id']], [{ id: 'claude-code:else' }, b.seat, [404, 'unknown-session']],
    ] as ReadonlyArray<readonly [object, string, readonly [number, string]]>) { const got = await b.say({ ...SAID, mode, ...more }, delegate); expect(got, `${mode} ${JSON.stringify(more)} ${idOf(delegate)}`).toMatchObject({ status, ok: false, code }); expect(got.next).toEqual(expect.any(String)) }
    expect(b.lines()).toEqual([]); expect(b.refused()).toContain('speaker-not-open'); expect(JSON.stringify(b.audit())).not.toMatch(/secret|kkkk/)
    const last = b.say({ ...SAID, request_id: 'r-9' }, b.seat), { ask } = await b.next; expect(ask.request_id).toBe('r-9'); await b.brings(ask, { said: { delivered: 'steered' } }); expect(await last).toMatchObject({ ok: true })
  })

  it('nor once it is closed again, or the delegate it was opened with is taken away or has run out: its row says so as well, and the machine is told to close it', async () => {
    const b = await asked(), book = join(b.home, 'a2a', 'owner-delegates.json'), kept = readFileSync(book, 'utf8'), change = (how: (one: Record<string, unknown>) => void): void => { const all = JSON.parse(kept); how(all.delegates.find((one: { id: string }) => one.id === idOf(b.seat))); writeFileSync(book, JSON.stringify(all)) }
    const over = { session: A, agent: HELPER.id, at: 1_000 }
    expect(await b.opens(b.open())).not.toHaveProperty('close')
    for (const how of [(one: Record<string, unknown>) => { one.revokedAt = new Date().toISOString() }, (one: Record<string, unknown>) => { one.expiresAt = new Date(Date.now() - 1_000).toISOString() }]) {
      change(how); expect(await b.of(A)).not.toHaveProperty('opened'); expect((await b.say(SAID, b.seat)).status).toBe(403); expect(await b.opens(b.open())).toMatchObject({ ok: true, close: [over] })
      // Nor for the one who has it now.
      expect(await b.say(SAID, b.other)).toMatchObject({ status: 403, code: 'speaker-not-open' }); writeFileSync(book, kept); expect((await b.of(A)).opened).toHaveLength(1); expect(await b.opens(b.open())).not.toHaveProperty('close')
    }
    await b.opens(); expect(await b.of(A)).not.toHaveProperty('opened'); expect(await b.say(SAID, b.seat)).toMatchObject({ status: 403, code: 'speaker-not-open' }); expect(b.lines()).toEqual([])
    // A program that tells nothing of such leave has none.
    await b.report(b.row('a')); expect(await b.say(SAID, b.seat)).toMatchObject({ status: 403, code: 'speaker-not-open' })
  })

  it('and where the machine itself has closed it in the meantime that is told in words of this host\'s own', async () => {
    const b = await asked(); await b.opens(b.open())
    const told = b.say(SAID, b.seat); await b.brings((await b.next).ask, { said: { code: 'speaker-not-open', error: 'theirs' } }); const got = await told; expect(got).toMatchObject({ status: 403, ok: false, code: 'speaker-not-open', next: expect.any(String) }); expect(JSON.stringify(got)).not.toContain('theirs')
    expect(b.lines().at(-1)).toMatchObject({ phase: 'delivery-failed', code: 'speaker-not-open' })
  })
})

it('a session of this host is spoken to as before, whatever is said of a browser', async () => {
  const b = await between(); expect(await b.say({ id: HAS })).toMatchObject({ ok: true, id: HAS, delivered: 'steered' }); expect(b.has.heard()).toEqual([TEXT]); expect(b.lines()).toEqual([])
})

it('what a machine sends may come packed: whole, or it is refused as any other that cannot be read', async () => {
  const b = await between(), send = async (body: Buffer): Promise<Record<string, any>> => { const res = await fetch(`${b.node.baseUrl}/__dsh_a2a/user/sessions`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': b.reports, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body }); return { status: res.status, ...await res.json() as object } }
  const told = (name: string): string => JSON.stringify({ machine: { id: ID, name: 'a small box' }, home: HOME, sessions: [b.row('a', { name })] }), whole = gzipSync(told('packed'))
  expect(await send(whole)).toMatchObject({ status: 200, count: 1 }); expect((await b.of(A)).name).toBe('packed')
  // Cut off, not packed at all, and so much that it would fill the memory once it is unpacked.
  for (const bad of [whole.subarray(0, whole.length - 9), Buffer.from(told('plain')), gzipSync(told('huge').padEnd(64 * 1024 * 1024))]) expect(await send(bad)).toMatchObject({ status: 400, code: 'malformed-body' })
  expect((await b.of(A)).name).toBe('packed')
})

describe('the program itself', () => {
  /** It runs at a made-up desk and reports to a real host. */
  async function runs(...more: string[]) { return await runsAt(deskWith(), ...more) }
  async function runsAt(desk: ReturnType<typeof deskWith> & { readonly env?: Readonly<Record<string, string>> }, ...more: string[]) {
    const b = await between(), cli = join(desk.home, 'cli'), agy = join(desk.home, '.gemini', 'antigravity-cli'), logs = join(agy, 'brain', 'two', '.system_generated', 'logs'); mkdirSync(cli, { recursive: true })
    // Antigravity's CLI is open at that desk too.
    mkdirSync(logs, { recursive: true }); writeFileSync(join(logs, 'transcript_full.jsonl'), ''); writeFileSync(join(agy, 'presence', 'two.lock'), ''); writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [b.node.baseUrl]: { token: b.reports, id: 'd-1', name: 'fixture' } } }))
    const allow = (allowed: boolean): void => { writeFileSync(join(cli, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER.name, allowed, destinations: ['codex', 'claude-code', 'window'], at: Date.now() } })) }; let printed = ''; allow(true)
    /** Starts it in its folder, where one before it may have been. */
    const starts = () => {
      const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', ...(more.includes('--interval') ? [] : ['--interval', '10']), '--home', b.node.baseUrl, ...more], { env: { PATH: desk.path, HOME: desk.home, A2A_CLI_HOME: cli, ...desk.env } }), ended = once(program, 'close')
      for (const stream of [program.stdout, program.stderr]) stream.on('data', chunk => { printed += String(chunk) })
      const ends = async (): Promise<void> => { program.kill(); await ended }; onTestFinished(ends); return { program, ends }
    }, { program, ends } = starts()
    const row = async (what: string): Promise<Record<string, any>> => { let found!: Record<string, any>; await vi.waitFor(async () => { found = await b.of('claude-code:one'); expect(found?.can, printed).toContain(what) }, { timeout: 15_000, interval: 100 }); return found }
    return { b, desk, cli, allow, row, program, starts, ends, printed: () => printed }
  }

  it('tells of words that have waited for some minutes though their session is at rest: since when and what keeps them out, on its row and on its page, until they are in', async () => {
    const desk = deskWith({ screen: SCREENS['claude-code']('/compact and') }), one = 'claude-code:one', since = Date.now() - 200_000, cli = join(desk.home, 'cli'); mkdirSync(cli)
    // As the program left them when it was last ended.
    writeFileSync(join(cli, 'held-queue.json'), JSON.stringify([{ said: 'r-1', session: one, at: since - 1_000, words: 'w', text: 'and the lids', browser: { name: BROWSER.name, mark: MARK }, speaker: OWNER, atConsole: false, lastWhy: 'draft', stuckAt: since }]))
    const { b, printed } = await runsAt(desk, '--say'), soon = (is: (row: Record<string, any>) => void): Promise<void> => vi.waitFor(async () => { is(await b.of(one)) }, { timeout: 25_000, interval: 100 })
    await soon(row => { expect(row, printed()).toMatchObject({ state: 'idle', stuck: { since, why: 'draft' } }); expect(row.can).toContain('read') }); expect((await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).queued).toEqual([{ text: 'and the lids', at: since - 1_000, request_id: 'r-1', said: 'r-1', why: 'draft' }]); expect(desk.typed()).toEqual([])
    // It works again: from the first report that says so they are not stuck.
    desk.session({ status: 'busy' }); let first!: Record<string, any>; await soon(row => { first = row; expect(row.state).toBe('working') }); expect(first).not.toHaveProperty('stuck')
    desk.session(); desk.set({ screen: SCREENS['claude-code']('') }); await vi.waitFor(() => { expect(desk.typed(), printed()).toEqual([expect.stringContaining('and the lids')]) }, { timeout: 25_000, interval: 100 }); await soon(row => { desk.session(); expect(row).toMatchObject({ state: 'idle' }) }); expect(await b.of(one)).not.toHaveProperty('stuck')
  }, 60_000)

  it('types what the owner says into the window, once, and tells what became of it; whether it does is on the list', async () => {
    const { b, desk, cli, row, printed } = await runs('--say'); expect(await row('say')).toMatchObject({ can: ['read', 'say', 'image', 'rename', 'goal', 'steer', 'queue', 'stop', 'recall', 'model', 'lets'] })
    const say = (more: object = {}): Promise<Record<string, any>> => b.say({ id: 'claude-code:one', ...more })
    expect([await say(), await say()]).toMatchObject([{ status: 200, delivered: 'steered' }, { status: 200, delivered: 'steered', replayed: true }]); expect(desk.typed()).toEqual(['\u001b[200~go on\u001b[201~\n\u001b[200~with the secret list\u001b[201~\r'])
    // On the page they are the owner's, though the log has them like what is typed there.
    expect((await b.call('GET', 'user/session?id=claude-code:one&format=events&limit=10')).events.map((event: { data: { source?: object } }) => event.data.source).filter(Boolean).at(-1)).toEqual({ kind: 'user', speaker: OWNER, request_id: 'r-1' })
    expect(await say({ request_id: 'r-2', text: '/clear' })).toMatchObject({ status: 422, code: 'command' }); expect(await say({ request_id: 'r-3', browser: { ...BROWSER, id: 'z'.repeat(40) } })).toMatchObject({ status: 409, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) })
    // What waits there while it works has its number too, and what somebody typed by hand has none.
    desk.session({ status: 'busy' }); desk.set({ takes: 'log' }); desk.log({ type: 'queue-operation', operation: 'enqueue', content: 'by hand', timestamp: new Date().toISOString() }); expect(await say({ request_id: 'r-4', text: 'and on' })).toMatchObject({ delivered: 'queued' })
    const page = (id = 'claude-code:one'): Promise<Record<string, any>> => b.call('GET', `user/session?id=${id}&format=events&limit=10`)
    for (const status of ['busy', 'waiting']) { desk.session({ status }); expect((await page()).queued).toEqual([{ text: 'by hand', at: expect.any(Number) }, { text: 'and on', at: expect.any(Number), request_id: 'r-4' }]) }
    // At rest nothing waits unless held by the reporter. Both Claude Code and Antigravity now expose reporter-held queued lists.
    desk.session(); expect(await page()).toMatchObject({ now: { state: 'idle' }, queued: [] }); const other = await page('antigravity:two'); expect(other).toMatchObject({ now: { state: 'idle' }, queued: [] })
    // When it is taken up its row is looked for with the next report, also while nobody has the page open.
    const takes = (content: string): number => { const at = statSync(desk.record).size; desk.log({ type: 'user', message: { content }, promptSource: 'queued', timestamp: new Date().toISOString() }); return at }, notes = (): Array<{ request_id: string; place?: number }> => readFileSync(join(cli, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { request_id: string })
    takes('by hand'); const place = takes('and on'); await vi.waitFor(() => { expect(notes().filter(note => note.request_id === 'r-4').at(-1)).toMatchObject({ place }) }, { timeout: 15_000, interval: 200 })
    expect(desk.typed()).toHaveLength(2); expect(printed()).toMatch(/ and types what the owner says\n/); expect(printed() + readFileSync(join(cli, 'said.jsonl'), 'utf8')).not.toMatch(/secret|kkkk|zzzz/)
  }, 40_000)

  it('chooses the model of a session in the list of its own window, once and as its owner clicked it, and says from then on which it has, also when it was changed there by hand', async () => {
    const { b, desk, cli, row, printed } = await runsAt(deskWith({ picks: { rows: ROWS, has: 1, asks: 'Switch model?' } }), '--say'), id = 'claude-code:one', mine = b.token('session.model', 'session.owner-voice'), path = 'user/session/model'
    const logs = (more: object): void => { desk.log({ timestamp: new Date().toISOString(), ...more }) }, answers = (model: string, effort: string): void => { logs({ type: 'assistant', effort, message: { role: 'assistant', model, content: [{ type: 'text', text: 'done' }] } }) }
    const look = (): Promise<Record<string, any>> => b.call('GET', `${path}?id=${id}`, undefined, mine), choose = (more: object = {}): Promise<Record<string, any>> => b.call('POST', path, { id, provider: 'claude-code', model: 'fable', effort: 'high', speaker: OWNER, request_id: 'm-1', browser: BROWSER, ...more }, mine)
    const now = async (): Promise<unknown[]> => { const { model, effort } = (await b.call('GET', `user/session?id=${id}&format=events&limit=10`)).now; return [model, effort] }
    await row('model'); answers('claude-opus-5-6', 'medium'); const opus = { provider: 'claude-code', model: 'opus', name: 'Opus 5.6', effort: 'medium' }, fable = { provider: 'claude-code', model: 'fable', name: 'Fable 5.2', effort: 'high' }
    // Until its list was opened once, there are the names that it always has, and the model at hand as its log calls it.
    const first = await look(); expect(first, printed()).toMatchObject({ status: 200, ok: true, id, current: { ...opus, model: 'claude-opus-5-6' }, touches: [] }); expect(first.models.map((one: { id: string }) => one.id)).toEqual(['opus', 'fable', 'sonnet', 'haiku', 'claude-opus-5-6']); expect(desk.typed()).toEqual([])

    // From a browser that nobody let in it is asked for there first; and a list of another model than this session has is no list for it.
    expect(await choose({ browser: { ...BROWSER, id: 'z'.repeat(40) } })).toMatchObject({ status: 409, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) }); expect(desk.typed()).toEqual([])
    const done = { status: 200, ok: true, id, was: opus, current: fable, request_id: 'm-1' }; expect(await choose(), printed()).toEqual(done); expect(await choose()).toEqual({ ...done, replayed: true })
    expect(desk.now().picks).toMatchObject({ has: 2, level: 'high' }); expect(desk.now().picks).not.toHaveProperty('wrong'); expect(desk.typed().filter(keys => keys.includes('/model'))).toHaveLength(1); expect(await now()).toEqual(['claude-fable-5-2', 'high'])
    // Now the list is known, with what its user has set up there.
    const after = await look(); expect(after.current).toEqual(fable); expect(after.models.map((one: { id: string }) => one.id)).toEqual(['default', 'opus', 'fable', 'sonnet', 'haiku', 'team/planner-one']); expect(after.models[2]).toMatchObject({ provider: 'claude-code', name: 'Fable', note: ROWS[2]!.note, defaultEffort: 'medium', efforts: expect.arrayContaining([{ id: 'xhigh', name: 'xHigh' }]) })
    expect(await choose({ request_id: 'm-2', model: 'none-such' })).toMatchObject({ status: 409, code: 'model-unavailable', models: after.models }); expect(await now()).toEqual(['claude-fable-5-2', 'high'])

    // Somebody changes the level in the window by hand; then the next answer says what it was made with.
    logs({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Set effort level to max (this session only): Most</local-command-stdout>' } }); expect(await now()).toEqual(['claude-fable-5-2', 'max']); expect((await look()).current).toEqual({ ...fable, effort: 'max' })
    // At work it goes into the window too; the answers under way may still say the one before.
    desk.session({ status: 'busy' }); desk.set({ picks: desk.now().picks, screen: SCREENS['claude-code']('', { above: 'x', foot: AT_WORK }) }); expect(await choose({ request_id: 'm-3', model: 'sonnet', effort: 'low' }), printed()).toEqual({ status: 200, ok: true, id, was: { ...fable, effort: 'high' }, current: { provider: 'claude-code', model: 'sonnet', name: 'Sonnet 5.6', effort: 'low' }, from: { model: 'next', effort: 'turn' }, request_id: 'm-3' })
    answers('claude-fable-5-2', 'max'); expect(await now()).toEqual(['claude-sonnet-5-6', 'low']); logs({ type: 'user', message: { role: 'user', content: 'go on' } }); answers('claude-haiku-5-5', 'medium'); expect(await now()).toEqual(['claude-haiku-5-5', 'medium'])

    // What asks its user for leave is answered by nobody else: with such a box in the window its list is not opened.
    const typed = desk.typed().length; desk.session({ status: 'waiting', waitingFor: 'permission prompt' }); await vi.waitFor(async () => { expect((await b.of(id)).cannot).toMatchObject({ model: 'dialog' }) }, { timeout: 25_000, interval: 100 }); expect(await choose({ request_id: 'm-4' })).toMatchObject({ status: 409, code: 'window', why: 'dialog' }); expect(desk.typed()).toHaveLength(typed)
    // A choice is noted, a look at the list is not.
    const all = readFileSync(join(cli, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>), notes = all.filter(note => note.request_id === 'm-1'); expect(new Set(all.map(note => note.do))).toEqual(new Set(['model']))
    expect(notes).toEqual([{ at: expect.anything(), do: 'model', session: id, window: 'Terminal ttys901', request_id: 'm-1' }, { at: expect.anything(), do: 'model', session: id, ok: true, request_id: 'm-1', browser: { name: BROWSER.name, mark: MARK.slice(0, 8) }, model: 'fable', effort: 'high' }])
  }, 60_000)

  it('tells what Claude Code asks in its window, and hands the owner\'s answer over there; the window keeps the question all the same', async () => {
    // It does not wait for its next report with it.
    const { b, desk, cli, row, program, printed } = await runs('--say', '--interval', '60'); await row('say'); const one = 'claude-code:one', due = { what: 'the shelf has come', since: 1_760_000_000_000 }
    mkdirSync(join(desk.home, '.a2a', 'waiting')); writeFileSync(join(desk.home, '.a2a', 'waiting', 'claude-code-one.json'), JSON.stringify([due])); const asked = asks(desk); onTestFinished(asked.end)
    let matter!: Record<string, any>; await vi.waitFor(async () => { matter = (await b.of(one)).waiting?.[0]; expect(matter?.questions, printed()).toHaveLength(2) }, { timeout: 15_000, interval: 100 })
    // While the dialog stands open: row carries mute: 'dialog', omits say/image/steer/queue/stop from can, and still lets session/answer respond.
    expect(await b.of(one)).toMatchObject({ state: 'stopped', why: 'dialog', mute: 'dialog', can: ['read', 'lets'], cannot: { steer: 'dialog', stop: 'dialog', model: 'dialog' }, waiting: [{ what: 'Which first? / Which colours?', key: matter.key }, due] })
    const answer = (more: object = {}): Promise<Record<string, any>> => b.call('POST', 'user/session/answer', { id: one, key: matter.key, answers: [{ id: '0', selected: ['the shelf'] }, { id: '1', selected: ['red', 'blue'] }], speaker: OWNER, request_id: 'q-1', browser: BROWSER, ...more }, b.voice)
    expect(await answer({ request_id: 'q-0', browser: { ...BROWSER, id: 'z'.repeat(40) } })).toMatchObject({ status: 409, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) })
    expect(await answer()).toEqual({ status: 200, ok: true, id: one, key: matter.key, taken: true, speaker: OWNER, request_id: 'q-1' }); expect(JSON.parse((await asked.over).out).hookSpecificOutput.decision.updatedInput.answers).toEqual({ 'Which first?': 'the shelf', 'Which colours?': 'red, blue' })
    expect(await answer()).toMatchObject({ status: 200, taken: true, replayed: true }); await vi.waitFor(async () => { expect((await b.of(one)).waiting).toEqual([due]) }, { timeout: 15_000, interval: 100 })
    // Once the dialog closes, the next report clears mute and restores say/image/steer/queue/stop/recall.
    const restored = await b.of(one); expect(restored.mute).toBeUndefined(); expect(restored.can).toEqual(['read', 'say', 'image', 'rename', 'goal', 'steer', 'queue', 'stop', 'recall', 'model', 'lets'])
    expect(await answer({ request_id: 'q-2' })).toMatchObject({ status: 409, code: 'gone' })
    expect(desk.typed()).toEqual([]); expect(readFileSync(join(cli, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as object).at(-1)).toEqual({ at: expect.any(String), request_id: 'q-1', browser: { name: BROWSER.name, mark: MARK.slice(0, 8) }, do: 'answer', session: one, ok: true })
    expect(JSON.stringify(b.audit()) + printed() + readFileSync(join(cli, 'said.jsonl'), 'utf8')).not.toMatch(/shelf|colours|zzzz/)
    // Ended while a question is open, it leaves that to the window.
    const last = asks(desk); onTestFinished(last.end); await vi.waitFor(async () => { expect((await b.of(one)).waiting).toHaveLength(2) }, { timeout: 15_000, interval: 100 }); program.kill(); await vi.waitFor(() => { expect(program.exitCode).toBe(0) }, { timeout: 5_000 }); expect(readdirSync(join(desk.home, '.a2a', 'asking')).filter(name => name.startsWith('on.'))).toEqual([])
  }, 60_000)

  it('lets an agent speak in a window once its owner has opened the session to it from a browser let in there, as that agent and by the same delegate alone, until it is closed: what waits then comes back', async () => {
    const { b, desk, cli, row, printed } = await runs('--say', '--interval', '60'), one = 'claude-code:one', agent = { id: 'mcp:helper', name: '小帮手' }, HELPER = { kind: 'agent', ...agent }, hands = b.token('session.owner-voice', 'session.model'), by = hands.slice('dshod_queue-'.length)
    const LEAD = '（智能体「小帮手」发来的，不是属主本人说的；要属主点头的事，等属主本人。）', ENDS = '（智能体的话到这里为止。）', typed = (line: string): string => `\u001b[200~${line}\u001b[201~`, went = `${typed(LEAD)}\n\n${typed('go on')}\n${typed(ENDS)}\r`, soon = (is: () => Promise<void>): Promise<void> => vi.waitFor(is, { timeout: 15_000, interval: 100 }); let n = 0
    const lets = (on: boolean, more: object = {}): Promise<Record<string, any>> => b.call('POST', 'user/session/lets', { id: one, agent, on, request_id: `l-${String(++n)}`, ...(on ? { speaker: OWNER, browser: BROWSER } : {}), ...more }, hands)
    const says = (request_id: string, text: string, more: object = {}, delegate = hands): Promise<Record<string, any>> => b.say({ id: one, request_id, text, speaker: HELPER, browser: undefined, ...more }, delegate), page = (): Promise<Record<string, any>> => b.call('GET', `user/session?id=${one}&format=events&limit=10`)
    expect(await row('lets')).not.toHaveProperty('opened'); const no = { status: 403, ok: false, code: 'speaker-not-open' }; expect(await says('a-1', 'go on')).toMatchObject(no)
    // It cannot open it to itself; nor does a browser that nobody let in there.
    expect(await lets(true, { speaker: HELPER })).toMatchObject({ status: 403, code: 'owner-voice-required' }); expect(await lets(true, { browser: { ...BROWSER, id: 'z'.repeat(40) } })).toMatchObject({ status: 409, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) }); expect(await says('a-1', 'go on')).toMatchObject(no)
    const opened = [{ ...agent, at: expect.any(Number), by }]; expect(await lets(true), printed()).toEqual({ status: 200, ok: true, id: one, opened, recalled: [], going: [], request_id: 'l-3' }); expect((await b.of(one)).opened).toEqual(opened)
    expect(await says('a-1', 'go on'), printed()).toEqual({ status: 200, ok: true, id: one, delivered: 'steered', request_id: 'a-1' }); expect(desk.typed()).toEqual([went]); expect((await page()).events.map(({ data }: { data: Record<string, any> }) => data).filter((data: Record<string, any>) => data.source).at(-1)).toMatchObject({ content: [{ type: 'text', text: `${LEAD}\n\ngo on` }], source: { kind: 'user', speaker: HELPER, request_id: 'a-1' } })
    for (const [id, more, delegate] of [['a-2', {}, b.voice], ['a-3', { speaker: { ...HELPER, id: 'mcp:other' } }, hands], ['a-4', { id: 'antigravity:two' }, hands]] as const) expect(await says(id, 'go on', more, delegate), id).toMatchObject(no); expect(await says('a-5', '/clear')).toMatchObject({ status: 422, code: 'command' }); expect(desk.typed()).toHaveLength(1)
    // Closed while it works: what it said for the end of the turn comes back, what the owner said goes in.
    desk.session({ status: 'busy' }); for (const told of [await says('a-6', 'and the lids', { mode: 'queue' }), await b.say({ id: one, request_id: 'r-1', text: 'and wrap it', mode: 'queue' }, hands)]) expect(told).toMatchObject({ status: 200, delivered: 'queued', until: 'turn' })
    await soon(async () => { expect((await page()).queued, printed()).toMatchObject([{ text: 'and wrap it', said: 'r-1' }, { text: `${LEAD}\n\nand the lids`, from: { kind: 'agent', name: agent.name } }]) }); expect(JSON.stringify((await page()).queued)).not.toContain('a-6')
    // Opened once more without being closed: that takes back what was said before, and says so.
    const [before] = (await b.of(one)).opened, anew = await lets(true); expect(anew).toEqual({ status: 200, ok: true, id: one, opened, recalled: ['a-6'], going: [], request_id: 'l-4' }); expect(anew.opened[0].at).toBeGreaterThan(before.at); expect(await says('a-8', 'and the lids', { mode: 'queue' })).toMatchObject({ status: 200, delivered: 'queued' })
    expect(await lets(false)).toEqual({ status: 200, ok: true, id: one, opened: [], recalled: ['a-8'], going: [], request_id: 'l-5' }); expect(await b.of(one)).not.toHaveProperty('opened'); expect(await says('a-7', 'go on')).toMatchObject(no); expect(JSON.parse(readFileSync(join(cli, 'lets.json'), 'utf8'))).toEqual([])
    desk.session(); await soon(async () => { expect(desk.typed(), printed()).toEqual([went, `${typed('and wrap it')}\r`]) })
    const notes = readFileSync(join(cli, 'said.jsonl'), 'utf8'); expect(notes.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(note => note.do === 'lets')).toMatchObject([{ ok: true, session: one, agent: agent.id, on: true, by, browser: { name: BROWSER.name } }, { ok: true, agent: agent.id, on: true }, { ok: true, agent: agent.id, on: false }]); expect(notes + printed() + JSON.stringify(b.audit())).not.toMatch(/go on|the lids|wrap it|kkkk|zzzz/)
    // The home's word alone is not enough: where this machine has it closed, or cannot tell, the agent takes nothing back either.
    expect(await lets(true)).toMatchObject({ status: 200, opened }); rmSync(join(cli, 'lets.json')); expect(await b.call('POST', 'user/session/recall', { id: one, said: 'a-6', speaker: HELPER, request_id: 'b-1' }, hands), printed()).toMatchObject(no); expect(JSON.parse(readFileSync(join(cli, 'said.jsonl'), 'utf8').trim().split('\n').at(-1)!)).toMatchObject({ do: 'recall', ok: false, code: 'speaker-not-open' })
  }, 60_000)

  it('opened once more while a word of that agent\'s is going in, a session is known so at once: what is closed while its machine is away is that opening', async () => {
    const { b, desk, cli, row, starts, ends, printed } = await runs('--say', '--interval', '60'), one = 'claude-code:one', agent = { id: 'mcp:helper', name: '小帮手' }, hands = b.token('session.owner-voice'); let n = 0
    const lets = (on: boolean): Promise<Record<string, any>> => b.call('POST', 'user/session/lets', { id: one, agent, on, request_id: `l-${String(++n)}`, ...(on ? { speaker: OWNER, browser: BROWSER } : {}) }, hands), says = (request_id: string): Promise<Record<string, any>> => b.say({ id: one, request_id, text: 'go on', speaker: { kind: 'agent', ...agent }, browser: undefined }, hands), file = (): Array<{ at: number }> => JSON.parse(readFileSync(join(cli, 'lets.json'), 'utf8')) as Array<{ at: number }>
    await row('lets'); expect(await lets(true), printed()).toMatchObject({ status: 200, ok: true }); const first = file()[0]!.at; desk.set({ takes: 'lost' }); const word = says('a-1'); await vi.waitFor(() => { expect(desk.typed(), printed()).toHaveLength(1) }, { timeout: 10_000, interval: 50 })
    // What becomes of that word is not known for some seconds yet.
    let over = false; const again = lets(true).then(answer => { over = true; return answer }); await vi.waitFor(async () => { expect((await b.of(one)).opened[0].at, printed()).toBeGreaterThan(first) }, { timeout: 4_000, interval: 50 }); expect(over).toBe(false)
    await ends(); expect(await lets(false)).toMatchObject({ status: 504, code: 'machine-silent' }); await Promise.all([again, word]); expect(file()).toHaveLength(1); starts(); await vi.waitFor(() => { expect(file(), printed()).toEqual([]) }, { timeout: 20_000, interval: 100 })
    desk.set({ takes: 'works' }); desk.session(); const typed = desk.typed(); expect(await says('a-2')).toMatchObject({ status: 403, code: 'speaker-not-open' }); expect(desk.typed()).toEqual(typed)
  }, 90_000)

  it('closed to an agent right after it was opened once more, a session stays closed, also where a word of that agent\'s was just going in', async () => {
    const { b, desk, cli, row, printed } = await runs('--say', '--interval', '60'), one = 'claude-code:one', agent = { id: 'mcp:helper', name: '小帮手' }, hands = b.token('session.owner-voice'); let n = 0
    const lets = (on: boolean): Promise<Record<string, any>> => b.call('POST', 'user/session/lets', { id: one, agent, on, request_id: `l-${String(++n)}`, ...(on ? { speaker: OWNER, browser: BROWSER } : {}) }, hands), says = (request_id: string): Promise<Record<string, any>> => b.say({ id: one, request_id, text: 'go on', speaker: { kind: 'agent', ...agent }, browser: undefined }, hands)
    await row('lets'); expect(await lets(true), printed()).toMatchObject({ status: 200, ok: true }); desk.set({ takes: 'box' }); const word = says('a-1'); await vi.waitFor(() => { expect(desk.typed(), printed()).toHaveLength(1) }, { timeout: 10_000, interval: 50 })
    const again = lets(true); await vi.waitFor(() => { expect(JSON.parse(readFileSync(join(cli, 'lets.json'), 'utf8')), printed()).toMatchObject([{ at: expect.any(Number) }]) }); await new Promise(go => setTimeout(go, 500)); let over = false; const closed = lets(false).then(answer => { over = true; return answer }); await vi.waitFor(async () => { expect(await b.of(one), printed()).not.toHaveProperty('opened') }, { timeout: 4_000, interval: 50 }); expect(over).toBe(false)
    expect([await again, await closed]).toMatchObject([{ status: 200, ok: true, recalled: [], going: ['a-1'] }, { status: 200, ok: true, opened: [], recalled: [], going: ['a-1'] }]); await word; const all = desk.typed(); expect(JSON.parse(readFileSync(join(cli, 'lets.json'), 'utf8'))).toEqual([]); desk.set({ takes: 'works' }); expect(await says('a-2')).toMatchObject({ status: 403, code: 'speaker-not-open' }); expect(desk.typed()).toEqual(all)
  }, 60_000)

  it.each(['claude-code', 'codex'])('closes a session of %s by itself once the delegate it was opened with is its owner\'s no more: what waits there comes back with the next report, out of the line of Codex too', async harness => {
    const desk = deskWith(), codex = harness === 'codex' ? codexAt(desk.home) : undefined, one = codex === undefined ? desk.id : `codex:${THREAD}`, agent = { id: 'mcp:helper', name: '小帮手' }
    if (codex !== undefined) { writeFileSync(join(desk.bin, 'powershell.exe'), '#!/bin/sh\necho 4C4C4544\n', { mode: 0o755 }); codex.shares(); codex.starts(); codex.user('plan the trip'); codex.runs('call_1') }
    const { b, cli, printed } = codex === undefined ? await runsAt(desk, '--say') : await runsAt({ ...desk, env: { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`, A2A_CODEX_BIN: codex.program } }, '--sources', 'codex', '--send-to', 'codex')
    const hands = b.token('session.owner-voice'), book = join(b.home, 'a2a', 'owner-delegates.json'), kept = (name: string): unknown[] => JSON.parse(readFileSync(join(cli, name), 'utf8')) as unknown[], waits = (): unknown[] => codex?.waits() ?? kept('held-queue.json')
    await vi.waitFor(async () => { expect((await b.of(one))?.can, printed()).toContain('lets') }, { timeout: 15_000, interval: 100 }); expect(await b.call('POST', 'user/session/lets', { id: one, agent, on: true, request_id: 'l-1', speaker: OWNER, browser: BROWSER }, hands), printed()).toMatchObject({ status: 200, ok: true }); if (codex === undefined) desk.session({ status: 'busy' })
    expect(await b.say({ id: one, request_id: 'a-1', mode: 'queue', speaker: { kind: 'agent', ...agent }, browser: undefined }, hands)).toMatchObject({ status: 200, delivered: 'queued' }); expect([kept('lets.json'), waits()].map(all => all.length), printed()).toEqual([1, 1])
    const rows = JSON.parse(readFileSync(book, 'utf8')); rows.delegates.find((each: { id: string }) => each.id === hands.slice('dshod_queue-'.length)).revokedAt = new Date().toISOString(); writeFileSync(book, JSON.stringify(rows)); expect(await b.of(one)).not.toHaveProperty('opened')
    await vi.waitFor(() => { expect([kept('lets.json'), waits()], printed()).toEqual([[], []]) }, { timeout: 25_000, interval: 200 }); desk.session(); expect(desk.typed()).toEqual([])
  }, 60_000)

  it('goes on telling a session as at work while its window asks for leave to do something; what the owner says then waits, and is typed as soon as nothing stands there', async () => {
    // It does not wait for its next report with it.
    const { b, desk, cli, row, printed } = await runs('--say', '--interval', '60'), one = 'claude-code:one', since = Date.now() - 11 * 60_000, OPEN = ['read', 'say', 'image', 'goal', 'steer', 'queue', 'recall', 'lets'], rights = b.token('session.stop'); expect((await row('stop')).can).toContain('rename')
    const say = (request_id: string, text: string): Promise<Record<string, any>> => b.say({ id: one, request_id, text }), queued = async (): Promise<unknown> => (await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).queued
    // A helper of it asks, and it works on beside that.
    desk.log({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'm-1', content: [{ type: 'tool_use', id: 'c-1', name: 'Bash', input: {} }] } }); desk.log({ type: 'call-started', toolUseId: 'c-1' }); desk.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: since })
    expect(await say('r-1', 'take the red one')).toEqual({ status: 200, ok: true, id: one, delivered: 'queued', until: 'step', request_id: 'r-1' }); await vi.waitFor(async () => { expect(await b.of(one), printed()).toMatchObject({ state: 'working', since, dialogSince: since, can: OPEN, cannot: { stop: 'dialog', model: 'dialog' } }) }, { timeout: 15_000, interval: 100 }); expect(await b.of(one)).not.toHaveProperty('mute')
    // Now it asks itself, and has for long.
    desk.log({ type: 'assistant', timestamp: new Date(since).toISOString(), message: { id: 'm-2', content: [{ type: 'tool_use', id: 'c-2', name: 'Bash', input: {} }] } }); expect(await say('r-2', 'and wrap it')).toMatchObject({ status: 200, delivered: 'queued', until: 'step' }); await vi.waitFor(async () => { expect(await b.of(one), printed()).toMatchObject({ state: 'stopped', why: 'dialog', dialogSince: since, can: OPEN, cannot: { stop: 'dialog', model: 'dialog' } }) }, { timeout: 15_000, interval: 100 })
    await vi.waitFor(async () => { expect(await queued()).toEqual(['take the red one', 'and wrap it'].map((text, n) => ({ text, at: expect.any(Number), request_id: `r-${String(n + 1)}`, said: `r-${String(n + 1)}`, why: 'dialog' }))) }, { timeout: 15_000, interval: 100 })
    for (const [what, more, by] of [['stop', { request_id: 's-1' }, rights], ['rename', { name: 'the lamp', speaker: OWNER, request_id: 'n-1', browser: BROWSER }, b.voice]] as const) expect(await b.call('POST', `user/session/${what}`, { id: one, ...more }, by), what).toMatchObject({ status: 409, code: 'window', why: 'dialog' })
    expect(desk.typed()).toEqual([]); desk.session({ status: 'busy' }); await vi.waitFor(() => { expect(desk.typed(), printed()).toEqual(['take the red one', 'and wrap it'].map(text => `\u001b[200~${text}\u001b[201~\r`)) }, { timeout: 15_000, interval: 100 })
    await vi.waitFor(async () => { const now = await b.of(one); expect(now.can, printed()).toEqual(['read', 'say', 'image', 'rename', 'goal', 'steer', 'queue', 'stop', 'recall', 'model', 'lets']); expect(now).not.toHaveProperty('dialogSince') }, { timeout: 15_000, interval: 100 }); expect(printed() + readFileSync(join(cli, 'said.jsonl'), 'utf8')).not.toMatch(/red one|wrap it/)
  }, 60_000)

  it('tells what Antigravity asks in its window, and presses the owner\'s answer there; the session can be spoken to at once after it', async () => {
    const { b, desk, cli, printed } = await runsAt(deskWith({ harness: 'antigravity' }), '--say', '--interval', '60'), one = 'antigravity:one', soon = (is: () => Promise<void>): Promise<void> => vi.waitFor(is, { timeout: 15_000, interval: 100 })
    await soon(async () => { expect((await b.of(one))?.can, printed()).toContain('say') }); const { can } = await b.of(one)
    // It does not wait for its next report with it. Beside the question a command runs, which is done first.
    const questions = [{ question: 'Where does the lamp go?', options: ['by the door', 'on the shelf'] }, { question: 'Which days?', options: ['Monday', 'Tuesday', 'Friday'], is_multi_select: true }], key = desk.asks(questions, { beside: ['run_command'] }); desk.log({ type: 'GENERIC', status: 'DONE', content: 'done' })
    await soon(async () => { expect((await b.of(one)).waiting, printed()).toEqual([{ what: 'Where does the lamp go? / Which days?', since: expect.any(Number), key, questions: questions.map(({ question, options, is_multi_select: multiSelect = false }, n) => ({ id: String(n), question, options: options.map(label => ({ label })), multiSelect })) }]) })
    expect(await b.of(one)).toMatchObject({ state: 'stopped', why: 'dialog', mute: 'dialog', can: ['read', 'lets'] }); expect(await b.say({ id: one, request_id: 'r-1' })).toMatchObject({ status: 409, code: 'window', why: 'dialog' })
    const answer = (more: object = {}): Promise<Record<string, any>> => b.call('POST', 'user/session/answer', { id: one, key, answers: [{ id: '0', selected: ['on the shelf'] }, { id: '1', selected: ['Friday', 'Monday'], custom: 'and Sunday' }], speaker: OWNER, request_id: 'q-1', browser: BROWSER, ...more }, b.voice)
    // Only from a browser that was let in here, and only the owner's own.
    expect(await answer({ request_id: 'q-0', browser: { ...BROWSER, id: 'z'.repeat(40) } })).toMatchObject({ status: 409, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) }); expect(await answer({ request_id: 'q-0', speaker: { kind: 'agent', id: 'u-2', name: 'Robin' } })).toMatchObject({ status: 403 }); expect(desk.typed()).toEqual([])
    expect(await answer()).toEqual({ status: 200, ok: true, id: one, key, taken: true, speaker: OWNER, request_id: 'q-1' }); expect(await answer()).toMatchObject({ status: 200, taken: true, replayed: true })
    expect(desk.typed()).toEqual(['\u001b[B\r', ' \u001b[B\u001b[B \u001b[B\r', '\u001b[200~and Sunday\u001b[201~\r']); expect(readFileSync(desk.record, 'utf8')).toContain('A1: on the shelf\\nA2: Monday, Friday, and Sunday')
    await soon(async () => { const row = await b.of(one); expect(row).not.toHaveProperty('waiting'); expect(row.can).toEqual(can) }); expect(await answer({ request_id: 'q-2' })).toMatchObject({ status: 409, code: 'gone' })
    // One that is answered at the window leaves the list as soon; and with typing stopped it is told to look at only.
    const next = desk.asks(questions); await soon(async () => { expect((await b.of(one)).waiting?.[0].key).toBe(next) }); desk.hand('\r\r'); await soon(async () => { expect(await b.of(one)).not.toHaveProperty('waiting') })
    writeFileSync(join(cli, 'no-typing'), ''); desk.asks(questions); await soon(async () => { expect((await b.of(one)).waiting).toEqual([{ what: 'Where does the lamp go? / Which days?', since: expect.any(Number) }]) })
    const notes = readFileSync(join(cli, 'said.jsonl'), 'utf8'); expect(notes.trim().split('\n').map(line => JSON.parse(line) as object).slice(-2)).toEqual([{ at: expect.any(String), do: 'answer', session: one, window: 'Terminal ttys901' }, { at: expect.any(String), request_id: 'q-1', browser: { name: BROWSER.name, mark: MARK.slice(0, 8) }, do: 'answer', session: one, ok: true }])
    expect(JSON.stringify(b.audit()) + printed() + notes).not.toMatch(/lamp|shelf|Friday|Sunday|zzzz/)
  }, 60_000)

  it('tells what Codex asks while it works on, and hands the owner\'s answer into its line, one question or several', async () => {
    const one = `codex:${THREAD}`, desk = deskWith(), codex = codexAt(desk.home); codex.starts(); codex.user('plan the trip'); codex.asks('call_1')
    const soon = async (look: () => unknown): Promise<void> => { await vi.waitFor(look, { timeout: 15_000, interval: 100 }) }
    // Without a way in it says what is asked, and nothing that could be answered.
    const away = await runsAt(desk, '--sources', 'codex', '--interval', '60'); await soon(async () => { expect(await away.b.of(one), away.printed()).toMatchObject({ state: 'working', can: ['read'] }) })
    expect((await away.b.of(one)).waiting).toEqual([{ what: 'Which harbour first? / Which day suits?', since: expect.any(Number) }]); away.program.kill(); rmSync(away.cli, { recursive: true })
    // Exercise the Windows client here. The number of the machine's board comes from PowerShell.
    writeFileSync(join(desk.bin, 'powershell.exe'), '#!/bin/sh\necho 4C4C4544\n', { mode: 0o755 })
    const windows = { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}` }
    const lost = await runsAt({ ...desk, env: windows }, '--sources', 'codex', '--send-to', 'codex', '--interval', '60'); await soon(() => { expect(lost.printed()).toContain('; delivery unavailable: codex (set A2A_CODEX_BIN') })
    expect((await lost.b.of(one)).waiting[0]).not.toHaveProperty('key'); lost.program.kill(); codex.user('never mind'); rmSync(lost.cli, { recursive: true })
    const { b, cli, printed } = await runsAt({ ...desk, env: { ...windows, A2A_CODEX_BIN: codex.program } }, '--sources', 'codex', '--send-to', 'codex', '--interval', '60'); await soon(async () => { expect((await b.of(one))?.can, printed()).toEqual(['read', 'say', 'rename', 'goal', 'queue', 'recall', 'lets']) }); expect(await b.of(one)).not.toHaveProperty('waiting'); expect((await b.of(one)).cannot).toEqual({ steer: 'no-server', stop: 'no-server', model: 'no-entry' })
    // It does not wait for its next report with a question.
    codex.asks('call_2'); await soon(async () => { expect((await b.of(one)).waiting).toHaveLength(1) })
    expect(await b.of(one)).toMatchObject({ state: 'working', waiting: [{ what: 'Which harbour first? / Which day suits?', key: 'call_2', questions: TWO.map(({ title, options }, n) => ({ id: String(n), question: title, options: options.map(label => ({ label })) })) }] })
    const answer = (request_id: string, ...answers: object[]): Promise<Record<string, any>> => b.call('POST', 'user/session/answer', { id: one, key: 'call_2', answers, speaker: OWNER, request_id, browser: BROWSER }, b.voice), north = { id: '0', selected: ['The north one'] }
    // At work the answer stands in its line until the turn is over, and the other question stays.
    expect(await answer('q-1', north)).toEqual({ status: 200, ok: true, id: one, key: 'call_2', taken: false, delivered: 'queued', until: 'turn', speaker: OWNER, request_id: 'q-1' }); expect(await answer('q-1', north)).toMatchObject({ status: 200, taken: false, until: 'turn', replayed: true })
    expect(codex.waits()).toEqual([reply([place('call_2', 0), 'Which harbour first?', 'The north one'])]); await soon(async () => { expect((await b.of(one)).waiting).toMatchObject([{ what: 'Which day suits?', questions: [{ id: '1' }] }]) })
    // At rest it is taken up, and its record has it.
    codex.takes(); codex.ends(); const last = answer('q-2', { id: '1', selected: [], custom: 'the day after' }); await soon(() => { expect(codex.waits()).toHaveLength(1) }); codex.takes()
    expect(await last).toEqual({ status: 200, ok: true, id: one, key: 'call_2', taken: true, speaker: OWNER, request_id: 'q-2' }); await soon(async () => { expect(await b.of(one)).not.toHaveProperty('waiting') }); expect(await answer('q-3', north)).toMatchObject({ status: 409, code: 'gone' })
    expect((await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).events.at(-1).data.content).toEqual([{ type: 'text', text: '> Which day suits?\n\nthe day after' }])
    expect(await b.say({ id: one, text: 'and on' })).toMatchObject({ status: 200, delivered: 'queued', until: 'turn' }); expect(codex.waits()).toEqual(['and on'])
    expect(JSON.stringify(b.audit()) + printed() + readFileSync(join(cli, 'said.jsonl'), 'utf8')).not.toMatch(/harbour|north|day after/i)
  }, 60_000)

  it('types into the console window that a session has on Windows: the words are its user\'s own there, and its turn can be ended', async () => {
    const desk = deskWith({ by: 'console' }), one = `claude-code:${CONSOLE}`, soon = async (look: () => unknown): Promise<void> => { await vi.waitFor(look, { timeout: 15_000, interval: 100 }) }
    const env = { SystemRoot: desk.windows, NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}` }
    const { b, cli, printed } = await runsAt({ ...desk, env }, '--sources', 'claude-code', '--send-to', 'claude-code', '--interval', '10'), stops = b.token('session.stop'), page = async (): Promise<Array<{ data: { source?: object } }>> => (await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).events
    // It is told like one in a window of a Mac: nothing says that the words come in as another session's.
    await soon(async () => { expect((await b.of(one))?.can, printed()).toEqual(['read', 'say', 'image', 'rename', 'steer', 'queue', 'stop', 'recall', 'model', 'lets']) }); expect(await b.of(one)).not.toHaveProperty('delivery'); expect(printed()).toContain(', native delivery: 1 (1 typed into their windows)\n')
    expect(await b.say({ id: one })).toEqual({ status: 200, ok: true, id: one, delivered: 'steered', request_id: 'r-1' }); expect(desk.typed()).toEqual(['\u001b[200~go on\u001b[201~\n\u001b[200~with the secret list\u001b[201~\n\u001b[200~（本人从网页发来）\u001b[201~\r'])
    // The page says beside them who spoke, so that line is left out there; what somebody typed there by hand stays as it is.
    const byHand = 'what does this line mean?\n（本人从网页发来）'; desk.log({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: byHand } }); await soon(async () => { expect((await page()).at(-1)!.data).toMatchObject({ content: [{ type: 'text', text: byHand }] }) })
    expect((await page()).find(({ data }) => (data.source as { request_id?: string })?.request_id === 'r-1')!.data).toMatchObject({ source: { kind: 'user', speaker: OWNER }, content: [{ type: 'text', text: 'go on\nwith the secret list' }] })
    desk.set({ screen: SCREENS['claude-code']('', { foot: AT_WORK['claude-code'] }) }); expect(await b.call('POST', 'user/session/stop', { id: one, request_id: 's-1' }, stops)).toEqual({ status: 200, ok: true, id: one, stopped: true, command: 'ended', request_id: 's-1' }); expect(desk.typed()).toHaveLength(2)
    // Somebody has to press something there first: its row says so, and nothing is typed.
    desk.session({ status: 'waiting' }); expect(await b.say({ id: one, request_id: 'r-2' })).toMatchObject({ status: 409, code: 'window', why: 'dialog' }); expect(desk.typed()).toHaveLength(2)
    // Where it asks for leave to do something the words wait until nothing stands there.
    desk.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() }); expect(await b.say({ id: one, request_id: 'r-5', text: 'and on' })).toMatchObject({ status: 200, delivered: 'queued', until: 'step' }); await soon(async () => { expect(await b.of(one), printed()).toMatchObject({ state: 'working', can: ['read', 'say', 'image', 'steer', 'queue', 'recall', 'lets'], cannot: { stop: 'dialog', model: 'dialog' } }) }); expect(desk.typed()).toHaveLength(2)
    // Also once the session itself counts as stopped there, at a call of its own.
    desk.log({ type: 'assistant', timestamp: new Date(Date.now() - 5 * 60_000).toISOString(), message: { id: 'm-1', content: [{ type: 'tool_use', id: 'c-1', name: 'Bash', input: {} }] } }); desk.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() - 5 * 60_000 }); await soon(async () => { expect(await b.of(one), printed()).toMatchObject({ state: 'stopped', why: 'dialog', can: ['read', 'say', 'image', 'steer', 'queue', 'recall', 'lets'], cannot: { stop: 'dialog', model: 'dialog' } }) }); expect(await b.of(one)).not.toHaveProperty('mute')
    desk.session(); await soon(() => { expect(desk.typed().slice(2), printed()).toEqual(['\u001b[200~and on\u001b[201~\n\u001b[200~（本人从网页发来）\u001b[201~\r']) })
    // One file ends it at once, and with it gone it goes on.
    desk.session(); writeFileSync(join(cli, 'no-typing'), ''); expect(await b.say({ id: one, request_id: 'r-3' })).toMatchObject({ status: 409, code: 'window', why: 'off' }); expect(desk.typed()).toHaveLength(3)
    await soon(async () => { expect(await b.of(one), printed()).toMatchObject({ can: ['read'], mute: 'window' }) }); rmSync(join(cli, 'no-typing')); await soon(async () => { expect((await b.of(one))?.can, printed()).toContain('say') }); expect(await b.say({ id: one, request_id: 'r-4' })).toMatchObject({ status: 200, delivered: 'steered' })
    expect(printed() + readFileSync(join(cli, 'said.jsonl'), 'utf8')).not.toMatch(/secret|kkkk/)
  }, 60_000)

  it('says of a session on Windows whose window cannot be typed into which other way there is, or that there is none', async () => {
    const desk = deskWith({ by: 'console', none: true }), one = `claude-code:${CONSOLE}`, sessions = join(desk.home, '.claude', 'sessions'), old = join(desk.home, 'cli', 'pictures', `${'a'.repeat(24)}-1.png`), inbox = { peerProtocol: 1, messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${'c'.repeat(32)}` }
    writeFileSync(join(sessions, `${String(process.pid)}.${'d'.repeat(64)}.key`), 'k'); desk.session(inbox); mkdirSync(join(old, '..'), { recursive: true }); writeFileSync(old, 'x'); utimesSync(old, 1, 1)
    const env = { SystemRoot: desk.windows, NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}` }, { b, printed } = await runsAt({ ...desk, env }, '--sources', 'claude-code', '--say', '--send-to', 'claude-code', '--interval', '10')
    const tells = async (what: object): Promise<void> => { await vi.waitFor(async () => { expect(await b.of(one), printed()).toMatchObject(what) }, { timeout: 15_000, interval: 100 }) }
    // Its inbox: what comes in there is another session's, and nothing ends its turn from here.
    await tells({ can: ['read', 'say', 'steer', 'lets'], cannot: { stop: 'no-entry', model: 'no-entry' }, delivery: 'native' }); expect(printed()).toMatch(/every 10 s, native delivery: 1\n/); expect(existsSync(old)).toBe(false)
    desk.session({ ...inbox, status: 'waiting' }); await tells({ can: ['read', 'lets'], state: 'stopped', why: 'dialog', mute: 'dialog' }); desk.session(); await tells({ can: ['read'], state: 'idle', mute: 'window' }); expect(await b.say({ id: one })).toMatchObject({ status: 409, code: 'window', why: 'window' })
  }, 60_000)

  it('answers Windows Claude Code AskUserQuestion via official hook.mjs with --send-to claude-code (without --say) and enforces strict owner and browser gates', async () => {
    const desk = deskWith({ by: 'console' }), one = `claude-code:${CONSOLE}`
    const env = { SystemRoot: desk.windows, NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}` }
    const { b, cli, printed } = await runsAt({ ...desk, env }, '--sources', 'claude-code', '--send-to', 'claude-code', '--interval', '60')
    // Start with ONLY Codex approved (must NOT unlock claude-code answers!)
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({
      [MARK]: { name: BROWSER.name, allowed: true, destinations: ['codex'], at: Date.now() },
    }))
    await vi.waitFor(() => { expect(existsSync(join(desk.home, '.a2a', 'asking', 'hook.mjs')), printed()).toBe(true) }, { timeout: 15_000, interval: 100 })
    const asked = asks(desk, { hook: 'mjs', userProfileOnly: true, tickMs: 25, sessionId: CONSOLE })
    onTestFinished(asked.end)
    let key = ''
    await vi.waitFor(async () => {
      const row = await b.of(one)
      expect(row?.waiting?.[0]?.questions, printed()).toHaveLength(2)
      key = row.waiting[0].key
    }, { timeout: 15_000, interval: 100 })
    const picked = [{ id: '0', selected: ['the shelf'] }, { id: '1', selected: ['red'], custom: 'secret-choice-225' }]
    const answerCall = (more: object = {}, tok = b.voice) => b.call('POST', 'user/session/answer', {
      id: one, key, answers: picked, speaker: OWNER, browser: BROWSER, request_id: 'win-ask-1', ...more,
    }, tok)

    // Adversarial 1: Codex-only, Pi-Web-only, Codex+Pi-Web, --open-only (no destinations), legacy (no destinations), and stranger browsers are rejected
    for (const wrongEntry of [
      { label: 'codex', rec: { name: BROWSER.name, allowed: true, destinations: ['codex'], at: Date.now() } },
      { label: 'pi-web', rec: { name: BROWSER.name, allowed: true, destinations: ['pi-web'], at: Date.now() } },
      { label: 'codex-pi-web', rec: { name: BROWSER.name, allowed: true, destinations: ['codex', 'pi-web'], at: Date.now() } },
      { label: 'open-only', rec: { name: BROWSER.name, allowed: true, opens: true, at: Date.now() } },
      { label: 'legacy-no-dest', rec: { name: BROWSER.name, allowed: true, at: Date.now() } },
    ]) {
      writeFileSync(join(cli, 'browsers.json'), JSON.stringify({ [MARK]: wrongEntry.rec }))
      expect(await answerCall({ request_id: `win-ask-wrong-${wrongEntry.label}` }), wrongEntry.label).toMatchObject({ status: 409, code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) })
    }
    expect(await answerCall({ request_id: 'win-ask-stranger', browser: { id: 'stranger-browser-123456789012345678', name: 'Other' } })).toMatchObject({ status: 409, code: 'browser-asks' })

    // Approve claude-code explicitly on this Windows machine (simulating owner clicking 允许)
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({
      [MARK]: { name: BROWSER.name, allowed: true, destinations: ['claude-code'], at: Date.now() },
    }))

    // Adversarial 2: non-owner agent, colleague, deputy (with & without owner-deputy scope), and non-voice token are rejected 403
    const deputyTok = b.token('session.owner-voice', 'session.owner-deputy' as never)
    expect(await answerCall({ request_id: 'win-ask-agent', speaker: { kind: 'agent', id: 'a-1', name: 'Bot' } })).toMatchObject({ status: 403, code: 'owner-voice-required' })
    expect(await answerCall({ request_id: 'win-ask-colleague', speaker: { kind: 'colleague', id: 'c-1', name: 'Peer' } })).toMatchObject({ status: 403, code: 'owner-voice-required' })
    expect(await answerCall({ request_id: 'win-ask-dep1', speaker: { ...OWNER, via: { id: 'bot-1', name: 'Bot' } } })).toMatchObject({ status: 403, code: 'owner-voice-required' })
    expect(await answerCall({ request_id: 'win-ask-dep2', speaker: { ...OWNER, via: { id: 'bot-1', name: 'Bot' } } }, deputyTok)).toMatchObject({ status: 403, code: 'owner-voice-required' })
    expect(await answerCall({ request_id: 'win-ask-novoice' }, b.token('session.prompt'))).toMatchObject({ status: 403, code: 'owner-voice-required' })

    // A login that may speak as the owner is not enough: the question goes on standing for whoever comes with it from a browser that was not let in on this machine,
    // also under the name of the one that was, with what this machine keeps of that one, or without a browser at all.
    const asking = join(desk.home, '.a2a', 'asking'), answers = (): string[] => readdirSync(asking).filter(name => /\.(?:answer|given)$/.test(name)); let ended = false; void asked.over.then(() => { ended = true })
    for (const [label, browser, status, code] of [['under its name', { ...BROWSER, id: 'z'.repeat(43) }, 409, 'browser-asks'], ['with its mark', { ...BROWSER, id: MARK }, 409, 'browser-asks'], ['with none', undefined, 400, 'browser'], ['with a mark of its own', { mark: MARK, name: BROWSER.name }, 400, 'browser']] as const) {
      expect(await answerCall({ request_id: `win-ask-${label.replaceAll(' ', '-')}`, browser }), label).toMatchObject({ status, code }); expect(answers(), label).toEqual([])
    }
    // One that was turned away here is not even asked about for a while.
    const refused = { id: 'x'.repeat(43), name: 'Chrome · away' }, before = JSON.parse(readFileSync(join(cli, 'browsers.json'), 'utf8')) as object; writeFileSync(join(cli, 'browsers.json'), JSON.stringify({ ...before, [createHash('sha256').update(refused.id).digest('hex')]: { name: refused.name, allowed: false, at: Date.now() } }))
    expect(await answerCall({ request_id: 'win-ask-refused', browser: refused })).toMatchObject({ status: 403, code: 'browser-refused' }); expect(answers()).toEqual([]); expect(ended).toBe(false); expect((await b.of(one))?.waiting?.[0]?.key).toBe(key)

    // Positive: owner's own click delivers official PermissionRequest updatedInput.answers through hook.mjs
    expect(await answerCall({ request_id: 'win-ask-ok' })).toMatchObject({ status: 200, ok: true, id: one, key, taken: true, request_id: 'win-ask-ok' })
    expect(JSON.parse((await asked.over).out)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: {
            questions: expect.any(Array),
            answers: { 'Which first?': 'the shelf', 'Which colours?': 'red, secret-choice-225' },
          },
        },
      },
    })
    // Privacy: answer text never written to said.jsonl or stdout
    expect(readFileSync(join(cli, 'said.jsonl'), 'utf8') + printed()).not.toContain('secret-choice-225')
    await vi.waitFor(async () => { expect((await b.of(one))?.waiting).toBeUndefined() }, { timeout: 10_000, interval: 100 })

    // Positive 2: Windows inbox session (say: true, delivery: 'native', no console) ALSO surfaces AskUserQuestion & answers via hook.mjs!
    const sessions = join(desk.home, '.claude', 'sessions')
    writeFileSync(join(sessions, `${String(process.pid)}.${'d'.repeat(64)}.key`), 'k')
    desk.session({ entrypoint: 'claude-desktop', peerProtocol: 1, messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${'c'.repeat(32)}` })
    const askedInbox = asks(desk, { hook: 'mjs', userProfileOnly: true, tickMs: 25, sessionId: CONSOLE })
    onTestFinished(askedInbox.end)
    let keyInbox = ''
    await vi.waitFor(async () => {
      const row = await b.of(one)
      expect(row?.waiting?.[0]?.questions, printed()).toHaveLength(2)
      keyInbox = row.waiting[0].key
    }, { timeout: 15_000, interval: 100 })
    // Even on desktop/inbox sessions (where waiting skips delivery routes), an --open-only browser (no destinations) must be refused!
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({
      [MARK]: { name: BROWSER.name, allowed: true, opens: true, at: Date.now() },
    }))
    expect(await answerCall({ key: keyInbox, request_id: 'win-ask-inbox-open-only' })).toMatchObject({ status: 409, code: 'browser-asks' })
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({
      [MARK]: { name: BROWSER.name, allowed: true, destinations: ['claude-code'], at: Date.now() },
    }))
    expect(await answerCall({ key: keyInbox, request_id: 'win-ask-inbox-ok' })).toMatchObject({ status: 200, ok: true, taken: true })
    expect(JSON.parse((await askedInbox.over).out).hookSpecificOutput.decision.updatedInput.answers).toEqual({
      'Which first?': 'the shelf', 'Which colours?': 'red, secret-choice-225',
    })

    // Standard 5 isolation: Windows --sources claude-code,codex --send-to codex (without --say or --send-to claude-code)
    // must NOT deploy hook.mjs and must NOT expose/answer Claude Code AskUserQuestion!
    const isoDesk = deskWith({ by: 'console' })
    const isoCodex = codexAt(isoDesk.home)
    isoCodex.shares(); isoCodex.starts(); isoCodex.user('iso'); isoCodex.runs('call_iso')
    writeFileSync(join(isoDesk.bin, 'powershell.exe'), '#!/bin/sh\necho 4C4C4544\n', { mode: 0o755 })
    const isoEnv = {
      SystemRoot: isoDesk.windows,
      A2A_CODEX_BIN: isoCodex.program,
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`,
    }
    const iso = await runsAt({ ...isoDesk, env: isoEnv }, '--sources', 'claude-code,codex', '--send-to', 'codex', '--interval', '60')
    await vi.waitFor(async () => { expect((await iso.b.of(`claude-code:${CONSOLE}`))?.can, iso.printed()).toEqual(['read']) }, { timeout: 15_000, interval: 100 })
    expect(existsSync(join(isoDesk.home, '.a2a', 'asking', 'hook.mjs'))).toBe(false)
    expect(existsSync(join(isoDesk.home, '.a2a', 'asking'))).toBe(false)
  }, 60_000)

  it('ends the turn of a session with one key in its window, and tells whether it is over; at rest it touches nothing', async () => {
    const screen = SCREENS['claude-code']('', { foot: AT_WORK['claude-code'] }), desk = deskWith({ screen }), one = 'claude-code:one'; desk.session({ status: 'busy' }); const { b, cli, row } = await runsAt(desk, '--say', '--interval', '60')
    const stops = b.token('session.stop'), stop = (request_id: string, delegate = stops): Promise<Record<string, any>> => b.call('POST', 'user/session/stop', { id: one, request_id }, delegate); expect(await row('stop')).toMatchObject({ state: 'working' }); expect(await stop('s-0', b.voice)).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    // Something else has the keys there.
    desk.set({ screen: `${screen}${'  more\n'.repeat(12)}` }); expect(await stop('s-1')).toMatchObject({ status: 409, code: 'window', why: 'view' }); expect(desk.typed()).toEqual([]); desk.set({ screen })
    expect(await stop('s-2')).toEqual({ status: 200, ok: true, id: one, stopped: true, command: 'ended', request_id: 's-2' }); expect(await stop('s-2')).toMatchObject({ status: 200, stopped: true, replayed: true }); expect(desk.typed()).toEqual(['\u001b[27u\r'])
    // It is told at once, not with the next report; and on its page it is no word of the owner's.
    await vi.waitFor(async () => { expect(await b.of(one)).toMatchObject({ state: 'idle' }) }, { timeout: 5_000, interval: 100 }); expect((await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).events.at(-1).data.source).toEqual({ kind: 'host' })
    expect(await stop('s-3')).toEqual({ status: 200, ok: true, id: one, stopped: false, request_id: 's-3' }); expect(desk.typed()).toHaveLength(1); const over = { do: 'stop', session: one }
    expect(readFileSync(join(cli, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as object)).toEqual([{ ...over, ok: false, code: 'window', why: 'view', request_id: 's-1' }, { ...over, window: expect.any(String) }, { ...over, ok: true, stopped: true, request_id: 's-2' }, { ...over, ok: true, stopped: false, request_id: 's-3' }].map(note => ({ at: expect.any(String), ...note })))
    expect(b.audit().filter(line => line.action === 'stop' && line.request_id === 's-2')).toMatchObject([{ phase: 'accepted', target: one }])
  }, 40_000)

  it('tells what the goal of a session is on its newest page, in the owner\'s own words: also while they wait in its line, until they are taken back, and out of its log once the program was started anew; the list and what is kept have none of them', async () => {
    const GOAL = 'sort the secret list\n\nuntil nothing is left', OTHER = `只剩 secret 的一半\n\n${'and then the one after it, '.repeat(200)}`.trim(), windows = `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`
    for (const harness of ['claude-code', 'antigravity', 'codex'] as const) {
      const desk = deskWith(harness === 'codex' ? {} : { harness }), codex = harness === 'codex' ? codexAt(desk.home) : undefined, one = codex === undefined ? desk.id : `codex:${THREAD}`, record = codex?.path ?? desk.record
      if (codex !== undefined) { writeFileSync(join(desk.bin, 'powershell.exe'), '#!/bin/sh\necho 4C4C4544\n', { mode: 0o755 }); codex.shares(); codex.starts(); codex.user('plan the trip'); codex.runs('call_1') }
      const begins = async () => {
        const at = codex === undefined ? await runsAt(desk, '--say', '--interval', '60') : await runsAt({ ...desk, env: { NODE_OPTIONS: windows, A2A_CODEX_BIN: codex.program } }, '--sources', 'codex', '--send-to', 'codex', '--interval', '60'), { b, printed } = at, soon = (is: () => Promise<void>): Promise<void> => vi.waitFor(is, { timeout: 15_000, interval: 100 })
        const read = b.token('session.read'), page = async (query = ''): Promise<Record<string, any>> => await b.call('GET', `user/session?id=${one}&format=events&limit=10${query}`, undefined, read)
        await soon(async () => { expect((await b.of(one))?.can, printed()).toContain('goal') })
        const ask = async (request_id: string, text: string): Promise<void> => { expect(await b.say({ id: one, request_id, text }), harness).toMatchObject({ status: 200, delivered: 'command', result: { kind: 'success' } }) }
        const has = async (goal: object | undefined): Promise<void> => { await soon(async () => { const { now } = await page(); expect(now?.state, harness + printed()).toEqual(expect.any(String)); expect(now.goal, harness).toEqual(goal) }) }
        return { ...at, page, soon, ask, has, ends: async (): Promise<void> => { at.program.kill(); if (at.program.exitCode === null && at.program.signalCode === null) await once(at.program, 'close') } }
      }
      const first = await begins(), { b, cli } = first; await first.has(undefined)
      const recall = async (said: string, request_id: string): Promise<unknown> => await b.call('POST', 'user/session/recall', { id: one, said, speaker: OWNER, request_id, browser: BROWSER }, b.voice)
      if (codex !== undefined) { await first.ask('g-0', '/goal the ferries'); await first.has({ id: 'g-0', objective: 'the ferries' }); expect(await recall('g-0', 'c-0')).toMatchObject({ status: 200, recalled: true }); expect(codex.waits()).toEqual([]); await first.has(undefined); await first.soon(async () => { expect(await b.of(one)).not.toHaveProperty('goal') }) }
      // The same number once more, late: its words were done with, and there is no goal by them.
      if (codex !== undefined) { expect(await b.say({ id: one, request_id: 'g-0', text: '/goal the ferries' })).toMatchObject({ status: 200, delivered: 'command', result: { kind: 'success', text: 'there is no goal' } }); expect(codex.waits()).toEqual([]); await first.has(undefined); expect(await b.of(one)).not.toHaveProperty('goal') }
      if (codex !== undefined) {
        const TIDES = { id: 'g-9', objective: 'the tides' }, stands = async (): Promise<void> => { await first.soon(async () => { expect((await b.of(one)).goal).toMatchObject({ state: 'active' }) }) }
        // Its server is not there: nothing was done, and the goal is what it was.
        await first.ask('g-9', '/goal the tides'); await first.has(TIDES); await stands(); codex.shares(false); expect(await recall('g-9', 'c-8')).toMatchObject({ status: 409, code: 'no-recall', why: 'no-server' }); codex.shares(); expect(readFileSync(join(cli, 'said.jsonl'), 'utf8')).toContain('"c-8"'); await first.has(TIDES)
        // It was gone before it said whether it took them out: nobody can tell what the goal is.
        codex.shares('loses'); expect(await recall('g-9', 'c-9')).toMatchObject({ status: 503, code: 'recall-unconfirmed' }); codex.shares(); await first.has(undefined); await stands(); await first.ask('g-10', '/goal clear')
        // Nor when they are in its line no more, and it has not read them: somebody took them out there.
        for (const [said, since, why] of [['g-11', undefined, 'gone'], ['g-12', 'something else, by hand', 'read']] as const) {
          await first.ask(said, '/goal the tides'); await first.has({ ...TIDES, id: said }); await stands(); codex.drops(); if (since !== undefined) codex.user(since)
          expect(await recall(said, `c-${said}`)).toMatchObject({ status: 200, recalled: false, why }); await first.has(undefined); await stands(); await first.ask(`${said}-over`, '/goal clear')
        }
      }
      await first.ask('g-1', `/goal ${GOAL}`); await first.has({ id: 'g-1', objective: GOAL }); expect(await first.page('&before=999999')).not.toHaveProperty('now')
      codex?.ends(); codex?.takes(); await first.ask('g-2', `/goal edit ${OTHER}`); await first.has({ id: 'g-2', objective: OTHER }); codex?.takes()
      await first.soon(async () => { expect((await b.of(one)).goal, harness).toMatchObject({ rounds: 2, maxRounds: 21 }) })
      // Codex has read them by then: they are not taken back, and the goal is what it is.
      if (codex !== undefined) { expect(await recall('g-2', 'c-2')).toMatchObject({ status: 200, recalled: false, why: 'read' }); await first.has({ id: 'g-2', objective: OTHER }) }
      for (const told of [JSON.stringify(await b.call('GET', 'user/sessions')), readFileSync(join(cli, 'goals.json'), 'utf8'), readFileSync(join(cli, 'said.jsonl'), 'utf8'), first.printed(), JSON.stringify(b.audit())]) expect(told, harness).not.toMatch(/secret/)
      // The folder a conversation of Antigravity works in is asked of another program, which may fail: its goal stands in its log.
      const lsof = join(desk.bin, 'lsof'), fails = join(desk.home, 'lsof-fails'), titles = join(desk.home, '.gemini', 'antigravity-cli', 'annotations'); if (harness === 'antigravity') { mkdirSync(titles, { recursive: true }); writeFileSync(join(titles, 'one.pbtxt'), 'title: "Harbours"\n'); renameSync(lsof, `${lsof}-real`); writeFileSync(lsof, `#!/bin/sh\ncase "$*" in *cwd*) if [ -e '${fails}' ]; then kill -9 $$; fi;; esac\nexec '${lsof}-real' "$@"\n`, { mode: 0o755 }) }
      await first.ends(); const again = await begins(); writeFileSync(fails, ''); await again.has({ id: 'g-2', objective: OTHER }); rmSync(fails)
      // The log was cut back to where the first goal is the last thing said: that is not the one that stands.
      const kept = (): { place?: number } => (JSON.parse(readFileSync(join(cli, 'goals.json'), 'utf8')) as Record<string, { place?: number }>)[one]!
      await again.soon(async () => { expect(kept().place, harness).toEqual(expect.any(Number)) }); expect(readFileSync(record).subarray(0, kept().place).toString('utf8')).toContain('until nothing is left')
      truncateSync(record, kept().place); await again.has(undefined); await again.ends()
      // Whatever is kept there, the page is given.
      const goals = JSON.parse(readFileSync(join(cli, 'goals.json'), 'utf8')) as Record<string, object>; writeFileSync(join(cli, 'goals.json'), JSON.stringify({ [one]: { ...goals[one], place: {} } }))
      const last = await begins(); await last.has(undefined); expect(last.printed(), harness).toContain(`the goal of ${one} is not on its page: `); await last.ask('g-3', '/goal clear'); await last.has(undefined); await last.ends()
    }
  }, 120_000)

  it('puts words into the turn of Codex and ends it where its windows share a server; what waited is begun then', async () => {
    const one = `codex:${THREAD}`, desk = deskWith(), codex = codexAt(desk.home), stops = (b: { token: (...scopes: never[]) => string }): string => b.token('session.stop' as never); codex.shares(); codex.starts(); codex.user('plan the trip'); codex.runs('call_1')
    writeFileSync(join(desk.bin, 'powershell.exe'), '#!/bin/sh\necho 4C4C4544\n', { mode: 0o755 }); const env = { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`, A2A_CODEX_BIN: codex.program }
    const { b, printed } = await runsAt({ ...desk, env }, '--sources', 'codex', '--send-to', 'codex', '--interval', '60'); await vi.waitFor(async () => { expect((await b.of(one))?.can, printed()).toEqual(['read', 'say', 'rename', 'goal', 'steer', 'queue', 'stop', 'recall', 'lets']) }, { timeout: 15_000, interval: 100 }); expect((await b.of(one)).cannot).toEqual({ model: 'no-entry' })
    expect(await b.say({ id: one, text: 'by the north' })).toEqual({ status: 200, ok: true, id: one, delivered: 'steered', request_id: 'r-1' }); expect(codex.waits()).toEqual([])
    expect(await b.say({ id: one, text: 'and then home', mode: 'queue', request_id: 'r-2' })).toMatchObject({ status: 200, delivered: 'queued', until: 'turn' }); expect(codex.waits()).toEqual(['and then home'])
    expect(await b.call('POST', 'user/session/stop', { id: one, request_id: 's-1' }, stops(b as never))).toEqual({ status: 200, ok: true, id: one, stopped: true, command: 'goes-on', resumed: true, request_id: 's-1' }); await vi.waitFor(() => { expect(codex.waits()).toEqual([]) }, { timeout: 5_000, interval: 50 })
    expect((await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).events.filter((event: { type: string }) => event.type === 'user/message').map((event: { data: { content: Array<{ text: string }> } }) => event.data.content[0]!.text)).toEqual(['plan the trip', 'by the north', 'and then home'])
  }, 60_000)

  it('puts words into the turn of Codex without such a server by a hook that its user has let run, and takes them back before; what no tool took along waits in its line', async () => {
    const one = `codex:${THREAD}`, desk = deskWith(), codex = codexAt(desk.home), dir = join(desk.home, '.a2a', 'codex-hook'), was = Object.getOwnPropertyDescriptor(process, 'platform')!; codex.alone(); codex.starts(); codex.user('plan the trip')
    writeFileSync(join(desk.bin, 'powershell.exe'), '#!/bin/sh\necho 4C4C4544\n', { mode: 0o755 }); writeFileSync(join(desk.bin, 'cmd.exe'), `#!/bin/sh\nexec "${process.execPath}" "\${3%/*}/hook.mjs" "\${3%/*}"\n`, { mode: 0o755 }); vi.stubEnv('PATH', `${desk.bin}:${process.env.PATH!}`); onTestFinished(() => { vi.unstubAllEnvs() })
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true }); try { codexHook(desk.home, true) } finally { Object.defineProperty(process, 'platform', was) } codex.lets(`cmd.exe /d /c "${join(dir, 'hook.cmd')}"`); rmSync(join(dir, 'hook.mjs'))
    const env = { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`, A2A_CODEX_BIN: codex.program }, { b, program, printed } = await runsAt({ ...desk, env }, '--sources', 'codex', '--send-to', 'codex', '--interval', '60')
    await vi.waitFor(async () => { expect((await b.of(one))?.can, printed()).toEqual(['read', 'say', 'rename', 'goal', 'steer', 'queue', 'recall', 'lets']) }, { timeout: 15_000, interval: 100 }); expect((await b.of(one)).cannot).toEqual({ stop: 'no-server', model: 'no-entry' })
    const page = async (): Promise<Record<string, any>> => { const { events, queued } = await b.call('GET', `user/session?id=${one}&format=events&limit=10`); return { said: events.filter((event: { type: string }) => event.type === 'user/message').map(({ data }: { data: Record<string, any> }) => [data.content[0].text, data.source.request_id]), queued } }
    const step = { status: 200, delivered: 'queued', until: 'step' }, back = (said: string): Promise<object> => b.call('POST', 'user/session/recall', { id: one, said, speaker: OWNER, request_id: `b-${said}`, browser: BROWSER }, b.voice)
    expect(await b.say({ id: one, text: 'by the north' })).toMatchObject(step); expect(await page()).toEqual({ said: [['plan the trip', undefined]], queued: [{ at: expect.any(Number), said: 'r-1' }] })
    expect(await codex.tool()).toEqual(['（属主本人从网页发来的话，插在这一轮中间：）\n\nby the north']); expect(await page()).toEqual({ said: [['plan the trip', undefined], ['by the north', 'r-1']], queued: [] }); expect(codex.waits()).toEqual([])
    expect(await b.say({ id: one, text: 'not by the south', request_id: 'r-2' })).toMatchObject(step); expect(await back('r-2')).toMatchObject({ status: 200, recalled: true }); expect(await codex.tool()).toEqual([])
    expect(await b.say({ id: one, text: 'and then home', request_id: 'r-3' })).toMatchObject(step); codex.ends(); await vi.waitFor(() => { expect(codex.waits(), printed()).toEqual(['and then home']) }, { timeout: 10_000, interval: 100 }); await vi.waitFor(async () => { expect((await page()).queued).toMatchObject([{ said: 'r-3' }]) }, { timeout: 5_000, interval: 100 }); expect(await back('r-3')).toMatchObject({ status: 200, recalled: true }); expect(codex.waits()).toEqual([])
    expect(existsSync(join(dir, 'on'))).toBe(true); program.kill('SIGTERM'); await once(program, 'close'); expect(existsSync(join(dir, 'on'))).toBe(false)
  }, 60_000)

  it.skipIf(process.platform !== 'darwin')('steers and stops Codex on macOS over its shared server, and reports no-server when disconnected', async () => {
    const one = `codex:${THREAD}`, desk = deskWith(), codex = codexAt(desk.home, { name: 'codex' })
    codex.shares(); codex.starts(); codex.user('plan on mac'); codex.runs('call_1')
    const { b, printed } = await runsAt({ ...desk, env: { A2A_CODEX_BIN: codex.program } }, '--sources', 'codex', '--send-to', 'codex', '--interval', '60')
    const stopTok = b.token('session.stop' as never)
    await vi.waitFor(async () => { expect((await b.of(one))?.can, printed()).toEqual(['read', 'say', 'rename', 'goal', 'steer', 'queue', 'stop', 'recall', 'lets']) }, { timeout: 15_000, interval: 100 })
    expect((await b.of(one)).cannot).toEqual({ model: 'no-entry' })
    expect(await b.say({ id: one, text: 'steer on mac', request_id: 'mac-1' })).toEqual({ status: 200, ok: true, id: one, delivered: 'steered', request_id: 'mac-1' })
    expect(await b.say({ id: one, text: 'steer on mac', request_id: 'mac-1' })).toMatchObject({ status: 200, ok: true, id: one, delivered: 'steered', replayed: true })
    expect(await b.say({ id: one, text: 'queue on mac', mode: 'queue', request_id: 'mac-2' })).toMatchObject({ status: 200, delivered: 'queued', until: 'turn' })
    expect(await b.call('POST', 'user/session/stop', { id: one, request_id: 'mac-s-1' }, stopTok)).toEqual({ status: 200, ok: true, id: one, stopped: true, command: 'goes-on', resumed: true, request_id: 'mac-s-1' })
    expect(await b.call('POST', 'user/session/stop', { id: one, request_id: 'mac-s-1' }, stopTok)).toMatchObject({ status: 200, ok: true, id: one, stopped: true, replayed: true })
    await vi.waitFor(() => { expect(codex.waits()).toEqual([]) }, { timeout: 5_000, interval: 50 })
    expect((await b.call('GET', `user/session?id=${one}&format=events&limit=10`)).events.filter((event: { type: string }) => event.type === 'user/message').map((event: { data: { content: Array<{ text: string }> } }) => event.data.content[0]!.text)).toEqual(['plan on mac', 'steer on mac', 'queue on mac'])
  }, 60_000)

  it.skipIf(process.platform !== 'darwin')('delivers say, steer, queue, recall, stop, and resume to Pi Web on macOS with strict browser and identity gates', async () => {
    const { createServer } = await import('node:http')
    const { appendFileSync } = await import('node:fs')
    const piId = '019b67d2-1071-70a6-b254-0123456789ee', one = `pi-web:${piId}`, desk = deskWith()
    const piAgent = join(desk.home, '.pi', 'agent'), piSessDir = join(piAgent, 'sessions', 'proj'), piRunDir = join(piAgent, 'pi-web-run')
    mkdirSync(piSessDir, { recursive: true }); mkdirSync(piRunDir, { recursive: true })
    const logPath = join(piSessDir, `2026-12-30_${piId}.jsonl`)
    const nowIso = new Date().toISOString()
    writeFileSync(logPath, `${JSON.stringify({ type: 'session', id: piId, cwd: desk.home, timestamp: nowIso })}\n${JSON.stringify({ type: 'message', id: 'm0', parentId: null, timestamp: nowIso, message: { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'earlier' }], stopReason: 'stop' } })}\n`)
    writeFileSync(join(piAgent, 'pi-web-session-index.json'), JSON.stringify({ entries: { [logPath]: { info: { id: piId, path: logPath, name: 'Mac Pi Test' } } } }))
    let running = false, streaming = false, lastMsgId = 'm0'
    const posted: Array<Record<string, unknown>> = []
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const reply = (body: object, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (req.method === 'GET' && url.pathname === '/api/agent/running') return reply({ runningSessionIds: running ? [piId] : [], awaitingInputSessionIds: [] })
      if (req.method === 'GET' && url.pathname === `/api/sessions/${piId}/state`) return reply({ running, state: running ? { sessionId: piId, sessionFile: logPath, isStreaming: streaming } : undefined })
      if (req.method === 'POST' && url.pathname === `/api/agent/${piId}`) {
        let raw = ''
        req.on('data', c => { raw += c })
        req.on('end', () => {
          const body = JSON.parse(raw) as Record<string, unknown>
          posted.push(body)
          if (body.type === 'abort') {
            running = false; streaming = false
            const nextId = `m${String(posted.length)}`
            appendFileSync(logPath, `${JSON.stringify({ type: 'message', id: nextId, parentId: lastMsgId, timestamp: new Date().toISOString(), message: { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'stopped' }], stopReason: 'aborted' } })}\n`)
            lastMsgId = nextId
            return reply({ success: true, data: { steering: [], followUp: [] } })
          }
          const wasStreaming = streaming
          running = true; streaming = true
          const nextId = `m${String(posted.length)}`
          appendFileSync(logPath, `${JSON.stringify({ type: 'message', id: nextId, parentId: lastMsgId, timestamp: new Date().toISOString(), message: { role: 'user', timestamp: Date.now(), content: String(body.message ?? '') } })}\n`)
          lastMsgId = nextId
          return reply({ success: true, data: { queued: wasStreaming } })
        })
        return
      }
      reply({ error: 'not found' }, 404)
    })
    await new Promise<void>(resolve => { srv.listen(0, '127.0.0.1', resolve) })
    const port = (srv.address() as { port: number }).port
    onTestFinished(() => new Promise<void>(resolve => { srv.close(() => { resolve() }) }))
    writeFileSync(join(piRunDir, `${String(process.pid)}.json`), JSON.stringify({ pid: process.pid, nextPid: process.pid, port }))

    const { b, cli, printed } = await runsAt(desk, '--sources', 'pi-web', '--send-to', 'pi-web', '--interval', '60')
    // Adversarial 1: Codex-only grant must NOT unlock Pi Web.
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER.name, allowed: true, destinations: ['codex'], at: Date.now() } }))
    await vi.waitFor(async () => { expect((await b.of(one))?.can, printed()).toEqual(['read', 'say', 'image', 'rename', 'steer', 'queue', 'stop', 'recall', 'lets']) }, { timeout: 15_000, interval: 100 })
    expect(await b.say({ id: one, text: 'blocked', request_id: 'pi-m-b1' })).toMatchObject({ status: 409, code: 'browser-asks' })
    // Grant explicit pi-web consent.
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER.name, allowed: true, destinations: ['pi-web'], at: Date.now() } }))
    // Adversarial 2: stranger browser, colleague, deputy (with and without owner-deputy scope), and agent rejected.
    const deputyTok = b.token('session.owner-voice', 'session.owner-deputy' as never)
    expect(await b.say({ id: one, text: 'stranger', request_id: 'pi-m-s1', browser: { id: 'stranger-browser-123456789012345678', name: 'Other' } })).toMatchObject({ status: 409, code: 'browser-asks' })
    expect(await b.say({ id: one, text: 'colleague', request_id: 'pi-m-c1', speaker: { kind: 'colleague', id: 'c-1', name: 'Peer' } })).toMatchObject({ status: 403, code: 'speaker-not-open' })
    expect(await b.say({ id: one, text: 'deputy', request_id: 'pi-m-d1', speaker: { ...OWNER, via: { id: 'bot-1', name: 'Bot' } } })).toMatchObject({ status: 403, code: 'owner-deputy-required' })
    expect(await b.say({ id: one, text: 'deputy-scoped', request_id: 'pi-m-d1b', speaker: { ...OWNER, via: { id: 'bot-1', name: 'Bot' } } }, deputyTok)).toMatchObject({ status: 403, code: 'owner-deputy-not-open' })
    expect(await b.say({ id: one, text: 'agent', request_id: 'pi-m-d2', speaker: { kind: 'agent', id: 'a-1', name: 'Agent' } })).toMatchObject({ status: 403, code: 'speaker-not-open' })
    // 1. Resume stopped/idle Pi Web session (running: false -> say)
    expect(await b.say({ id: one, text: 'resume mac pi', request_id: 'pi-m-1' })).toMatchObject({ status: 200, ok: true, delivered: 'steered' })
    // 2. Steer while working
    expect(await b.say({ id: one, text: 'steer mac pi', mode: 'steer', request_id: 'pi-m-2' })).toMatchObject({ status: 200, ok: true, delivered: 'queued', until: 'step' })
    // 3. Queue two messages while working (stored in 0600 held-queue.json) + 4. Recall first queued message
    expect(await b.say({ id: one, text: 'queue mac pi', mode: 'queue', request_id: 'pi-m-3' })).toMatchObject({ status: 200, ok: true, delivered: 'queued', until: 'turn' })
    expect(await b.say({ id: one, text: 'queue flush after turn', mode: 'queue', request_id: 'pi-m-3b' })).toMatchObject({ status: 200, ok: true, delivered: 'queued', until: 'turn' })
    const heldFile = join(cli, 'held-queue.json')
    expect(statSync(heldFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(heldFile, 'utf8')).toContain('queue mac pi')
    const recallRes = await b.call('POST', 'user/session/recall', { id: one, said: 'pi-m-3', speaker: OWNER, browser: BROWSER, request_id: 'pi-m-r1' }, b.voice)
    expect(recallRes).toMatchObject({ status: 200, ok: true, recalled: true })
    expect(readFileSync(heldFile, 'utf8')).not.toContain('queue mac pi')
    // 5. Stop active turn -> Pi Web goes idle -> reporter automatically flushes remaining held message (pi-m-3b)
    const stopTok = b.token('session.stop' as never)
    expect(await b.call('POST', 'user/session/stop', { id: one, request_id: 'pi-m-stop' }, stopTok)).toMatchObject({ status: 200, ok: true, stopped: true })
    await vi.waitFor(() => {
      expect(posted.some(p => p.type === 'prompt' && p.message === 'queue flush after turn' && p.streamingBehavior === 'followUp')).toBe(true)
    }, { timeout: 15_000, interval: 100 })
    // 6. Flushed turn finishes -> resume again from stopped/idle
    running = false; streaming = false
    expect(await b.say({ id: one, text: 'after stop mac pi', request_id: 'pi-m-4' })).toMatchObject({ status: 200, ok: true, delivered: 'steered' })
    expect(posted).toEqual([
      { type: 'prompt', message: 'resume mac pi', streamingBehavior: 'steer' },
      { type: 'prompt', message: 'steer mac pi', streamingBehavior: 'steer' },
      { type: 'abort' },
      { type: 'prompt', message: 'queue flush after turn', streamingBehavior: 'followUp' },
      { type: 'prompt', message: 'after stop mac pi', streamingBehavior: 'steer' },
    ])
  }, 60_000)

  it.skipIf(process.platform !== 'darwin')('combines Mac --say, --files, --open and --send-to codex in one reporter with strict browser and identity gates', async () => {
    const one = `codex:${THREAD}`, desk = deskWith(), workDir = join(desk.home, 'work-mixed')
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(workDir, 'note.txt'), 'mixed-ok')
    const codex = codexAt(desk.home, { name: 'codex', cwd: workDir })
    codex.shares(); codex.starts(); codex.user('plan mixed'); codex.runs('call_m1')
    codex.asks('ask_m1', [{ title: 'Ship now?', options: ['Yes', 'Later'] }])
    const { b, cli, row, printed } = await runsAt(
      { ...desk, env: { A2A_CODEX_BIN: codex.program } },
      '--sources', 'claude-code,antigravity,codex', '--say', '--files', '--open', workDir, '--send-to', 'codex', '--interval', '60',
    )
    // Start with a browser that ONLY had legacy --say approval (no codex, no opens):
    // window typing STILL works immediately (existing grant preserved), while Codex MUST prompt!
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER.name, allowed: true, at: Date.now() } }))
    await row('say')
    await vi.waitFor(async () => {
      const codexRow = await b.of(one)
      expect(codexRow?.can, printed()).toEqual(['read', 'files', 'say', 'rename', 'goal', 'steer', 'queue', 'stop', 'recall', 'lets'])
      expect(codexRow?.waiting?.[0]?.key).toBe('ask_m1')
    }, { timeout: 15_000, interval: 100 })
    // Adversarial 1a: legacy --say-only browser cannot speak to Codex without fresh consent,
    // while its already-approved window typing still works.
    expect(await b.say({ id: one, text: 'blocked-codex', request_id: 'mix-b1' })).toMatchObject({ status: 409, code: 'browser-asks' })
    expect(await b.say({ id: 'claude-code:one', text: 'legacy-win-still-ok', request_id: 'mix-b2' })).toMatchObject({ status: 200, ok: true, delivered: 'steered' })
    // Adversarial 1b: Codex-only browser cannot type into a Claude Code window in mixed mode!
    const codexOnlyBrowser = { id: 'codex-only-browser-12345678901234567', name: 'CodexOnly' }
    const codexOnlyMark = createHash('sha256').update(codexOnlyBrowser.id).digest('hex')
    writeFileSync(join(cli, 'browsers.json'), JSON.stringify({
      [MARK]: { name: BROWSER.name, allowed: true, opens: true, destinations: ['codex', 'window'], at: Date.now() },
      [codexOnlyMark]: { name: codexOnlyBrowser.name, allowed: true, destinations: ['codex'], at: Date.now() },
    }))
    expect(await b.say({ id: 'claude-code:one', text: 'codex-only-blocked-win', request_id: 'mix-co-win', browser: codexOnlyBrowser })).toMatchObject({ status: 409, code: 'browser-asks' })
    // Adversarial 2: unapproved stranger browser, deputy identity, and non-owner identity are rejected.
    expect(await b.say({ id: one, text: 'stranger', request_id: 'mix-s1', browser: { id: 'stranger-browser-123456789012345678', name: 'Other' } })).toMatchObject({ status: 409, code: 'browser-asks' })
    expect(await b.say({ id: one, text: 'deputy', request_id: 'mix-d1', speaker: { ...OWNER, via: { id: 'deputy-1', name: 'Bot' } } })).toMatchObject({ status: 403, code: 'owner-deputy-required' })
    expect(await b.say({ id: one, text: 'other-person', request_id: 'mix-d2', speaker: { kind: 'agent', id: 'a-1', name: 'OtherAgent' } })).toMatchObject({ status: 403, code: 'speaker-not-open' })
    // Positive: Codex answer + Codex steer + Claude Code window say + --files + --open all work in ONE process.
    expect(await b.call('POST', 'user/session/answer', { id: one, key: 'ask_m1', answers: [{ id: '0', selected: ['Yes'] }], speaker: OWNER, browser: BROWSER, request_id: 'mix-a1' }, b.voice)).toMatchObject({ status: 200, ok: true })
    expect(await b.say({ id: one, text: 'steer mixed', request_id: 'mix-1' })).toMatchObject({ status: 200, ok: true, id: one, delivered: 'steered' })
    expect(await b.say({ id: 'claude-code:one', text: 'window mixed', request_id: 'mix-2' })).toMatchObject({ status: 200, ok: true, delivered: expect.stringMatching(/^(steered|queued)$/) })
    const fileTok = b.token('session.files' as never)
    const fileRes = await fetch(`${b.node.baseUrl}/__dsh_a2a/user/session/file?id=${encodeURIComponent(one)}&path=note.txt`, { headers: { 'X-DSH-Owner-Delegate': fileTok } })
    expect(fileRes.status).toBe(200)
    expect(await fileRes.text()).toBe('mixed-ok')
    const openInfo = await b.call('GET', 'user/session/open', undefined, b.voice)
    expect(openInfo.machines?.[0]?.folders).toContain(realpathSync(workDir))

    // Standard 5: placing `no-typing` stops BOTH window typing AND Codex native send/stop/rename.
    writeFileSync(join(cli, 'no-typing'), '')
    expect(await b.say({ id: 'claude-code:one', text: 'blocked-win-nt', request_id: 'mix-nt-win' })).toMatchObject({ status: 409, code: 'window', why: 'off' })
    expect(await b.say({ id: one, text: 'blocked-codex-nt', request_id: 'mix-nt-codex' })).toMatchObject({ status: 409, code: 'window', why: 'off' })
    const stopTok = b.token('session.stop' as never)
    expect(await b.call('POST', 'user/session/stop', { id: one, request_id: 'mix-nt-stop' }, stopTok)).toMatchObject({ status: 409, code: 'window', why: 'off' })
    expect(await b.call('POST', 'user/session/rename', { id: one, name: 'NoRename', speaker: OWNER, browser: BROWSER, request_id: 'mix-nt-ren' }, b.voice)).toMatchObject({ status: 409, code: 'window', why: 'off' })
  }, 60_000)

  it.skipIf(process.platform !== 'darwin')('isolates faults bidirectionally between Mac --say and --send-to codex, and cleans up on SIGTERM with --send-to alone', async () => {
    // 1. Codex broken (missing binary) does NOT break Mac Claude Code window typing, queue/recall, stop, or --files.
    const desk1 = deskWith()
    const isoDir = join(desk1.home, 'iso-work')
    mkdirSync(isoDir, { recursive: true })
    writeFileSync(join(isoDir, 'iso-note.txt'), 'iso-file-ok')
    desk1.session({ cwd: isoDir })
    desk1.set({ cwd: isoDir })
    const { b: b1, row: row1 } = await runsAt(
      { ...desk1, env: { A2A_CODEX_BIN: '/nonexistent/codex' } },
      '--sources', 'claude-code,codex', '--say', '--files', '--send-to', 'codex', '--interval', '60',
    )
    await row1('say')
    expect(await b1.say({ id: 'claude-code:one', text: 'win-despite-bad-codex', request_id: 'iso-win-1' })).toMatchObject({ status: 200, ok: true, delivered: 'steered' })
    expect(await b1.say({ id: 'claude-code:one', text: 'win-queue-despite-bad-codex', mode: 'queue', request_id: 'iso-win-q1' })).toMatchObject({ status: 200, ok: true, delivered: 'queued', until: 'turn' })
    expect(await b1.call('POST', 'user/session/recall', { id: 'claude-code:one', said: 'iso-win-q1', speaker: OWNER, browser: BROWSER, request_id: 'iso-win-r1' }, b1.voice)).toMatchObject({ status: 200, ok: true, recalled: true })
    const stopTok1 = b1.token('session.stop' as never)
    desk1.session({ status: 'busy' })
    desk1.set({ screen: SCREENS['claude-code']('', { foot: AT_WORK['claude-code'] }) })
    expect(await b1.call('POST', 'user/session/stop', { id: 'claude-code:one', request_id: 'iso-win-s1' }, stopTok1)).toMatchObject({ status: 200, ok: true, stopped: true })
    const fileTok1 = b1.token('session.files' as never)
    const fileRes1 = await fetch(`${b1.node.baseUrl}/__dsh_a2a/user/session/file?id=${encodeURIComponent('claude-code:one')}&path=iso-note.txt`, { headers: { 'X-DSH-Owner-Delegate': fileTok1 } })
    expect(fileRes1.status).toBe(200)
    expect(await fileRes1.text()).toBe('iso-file-ok')
    // Window AskUserQuestion answer also keeps working normally while Codex binary is broken.
    const isoAsk = asks(desk1)
    onTestFinished(isoAsk.end)
    let isoKey = ''
    await vi.waitFor(async () => {
      const r = await b1.of('claude-code:one')
      expect(r?.waiting?.[0]?.questions).toHaveLength(2)
      isoKey = r.waiting[0].key
    }, { timeout: 15_000, interval: 100 })
    expect(await b1.call('POST', 'user/session/answer', {
      id: 'claude-code:one', key: isoKey, answers: [{ id: '0', selected: ['the shelf'] }, { id: '1', selected: ['red', 'blue'] }],
      speaker: OWNER, browser: BROWSER, request_id: 'iso-win-a1',
    }, b1.voice)).toMatchObject({ status: 200, ok: true, taken: true })
    await isoAsk.over

    // 2. Terminal denied (window mute: access) does NOT break Codex native delivery, and SIGTERM exits 0 with --send-to alone.
    const one = `codex:${THREAD}`, desk2 = deskWith({ allowed: false }), codex2 = codexAt(desk2.home, { name: 'codex' })
    codex2.shares(); codex2.starts(); codex2.user('iso'); codex2.runs('call_iso')
    const { b: b2, printed: p2 } = await runsAt(
      { ...desk2, env: { A2A_CODEX_BIN: codex2.program } },
      '--sources', 'claude-code,codex', '--say', '--send-to', 'codex', '--interval', '60',
    )
    await vi.waitFor(async () => { expect((await b2.of(one))?.can, p2()).toContain('say') }, { timeout: 15_000, interval: 100 })
    expect(await b2.say({ id: one, text: 'codex-despite-no-terminal', request_id: 'iso-codex-1' })).toMatchObject({ status: 200, ok: true, delivered: 'steered' })

    // 3. --send-to codex alone (without --say/--open) handles SIGTERM and exits 0 cleanly.
    const desk3 = deskWith(), codex3 = codexAt(desk3.home, { name: 'codex' })
    codex3.shares(); codex3.starts(); codex3.user('sig')
    const { b: b3, program: prog3 } = await runsAt(
      { ...desk3, env: { A2A_CODEX_BIN: codex3.program } },
      '--sources', 'codex', '--send-to', 'codex', '--interval', '60',
    )
    await vi.waitFor(async () => { expect((await b3.of(one))?.can).toContain('say') }, { timeout: 15_000, interval: 100 })
    prog3.kill('SIGTERM')
    await vi.waitFor(() => { expect(prog3.exitCode).toBe(0) }, { timeout: 5_000, interval: 100 })
  }, 60_000)

  it('goes on without the questions where it cannot keep a folder for them', async () => {
    const desk = deskWith(); mkdirSync(join(desk.home, '.a2a'), { recursive: true }); writeFileSync(join(desk.home, '.a2a', 'asking'), ''); const { b, row, printed } = await runsAt(desk, '--say'); await row('say')
    expect(printed()).toContain('can only be answered in its windows: '); expect(await b.say({ id: 'claude-code:one' })).toMatchObject({ status: 200, delivered: 'steered' })
  }, 30_000)

  it('takes the question to the Terminal that stands open with it when it is ended', async () => {
    const desk = deskWith({ allowed: 'asked' }), { program } = await runsAt(desk, '--say'), open = (): string[] => spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout.split('\n').filter(line => line.includes(join(desk.bin, 'osascript')))
    await vi.waitFor(() => { expect(open()).toHaveLength(1) }, { timeout: 15_000, interval: 100 }); program.kill()
    await vi.waitFor(() => { expect(open()).toEqual([]); expect(program.exitCode).toBe(0) }, { timeout: 5_000, interval: 100 })
  }, 30_000)

  it.each(['claude-code', 'antigravity'] as const)('goes on telling of a session of %s when its window is closed: it can be read, and what waits for it be taken back; once it is open again it hears as before', async harness => {
    const desk = deskWith({ harness }), one = `${harness}:one`, agy = (...parts: string[]): string => join(desk.home, '.gemini', 'antigravity-cli', ...parts), file = harness === 'claude-code' ? join(desk.home, '.claude', 'sessions', '1.json') : agy('presence', 'one.lock'), at = new Date().toISOString(), work = join(desk.home, 'work'); mkdirSync(work); writeFileSync(join(work, 'lids.md'), 'three')
    if (harness === 'claude-code') { desk.session({ status: 'busy' }); desk.log({ type: 'custom-title', customTitle: 'one' }); desk.log({ type: 'user', entrypoint: 'cli', cwd: work, timestamp: at, message: { content: 'how many boxes?' } }) } else {
      desk.log({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: at, content: 'how many boxes?' }); mkdirSync(agy('conversations'), { recursive: true }); writeFileSync(agy('conversations', 'one.db'), '')
      const db = new DatabaseSync(agy('conversation_summaries.db')); db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, workspace_uris TEXT)"); db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('one', 'one', at, JSON.stringify([pathToFileURL(work).href])); db.close()
    }
    const { b, cli, printed } = await runsAt(desk, '--say', '--files'), soon = (is: (row: Record<string, any>) => void): Promise<void> => vi.waitFor(async () => { is(await b.of(one)) }, { timeout: 25_000, interval: 100 }), open = readFileSync(file)
    await soon(row => { expect(row?.can, printed()).toContain('queue') }); expect(await b.say({ id: one, mode: 'queue', request_id: 'r-1', text: 'and the lids' })).toMatchObject({ status: 200, delivered: 'queued', until: 'turn' })
    const from = Date.now(); rmSync(file); await soon(row => { expect(row, printed()).toMatchObject({ state: 'stopped', why: 'exited', mute: 'exited', can: ['read', 'files', 'recall'], cannot: { steer: 'exited', stop: 'exited', model: harness === 'claude-code' ? 'exited' : 'no-entry' } }) })
    const { closedAt, ...row } = await b.of(one); expect(closedAt).toBeGreaterThanOrEqual(from); expect(closedAt).toBeLessThanOrEqual(Date.now()); expect(row).toMatchObject({ harness, mtimeMs: Date.parse(at) }); expect(JSON.parse(readFileSync(join(cli, 'closed-windows.json'), 'utf8'))).toEqual({ [one]: closedAt })
    const page = await b.call('GET', `user/session?id=${one}&format=events&limit=10`); expect(page).toMatchObject({ status: 200, queued: [{ text: 'and the lids', request_id: 'r-1' }] }); expect(page.events.map((event: { data: { content: Array<{ text: string }> } }) => event.data.content[0]!.text)).toEqual(['how many boxes?'])
    expect(await b.call('GET', `user/session/files?id=${one}&path=`, undefined, b.token('session.files'))).toMatchObject({ status: 200, kind: 'folder', entries: [{ name: 'lids.md', kind: 'file', bytes: 5 }] })
    expect(await b.say({ id: one, request_id: 'r-2' })).toMatchObject({ status: 409, code: 'window', why: 'exited' })
    expect(await b.call('POST', 'user/session/recall', { id: one, said: 'r-1', speaker: OWNER, request_id: 'c-1', browser: BROWSER }, b.voice)).toMatchObject({ status: 200, recalled: true }); await soon(row => { expect(row.can, printed()).toEqual(['read', 'files']) }); expect(await b.of(one)).toMatchObject({ mute: 'exited', closedAt })
    // Opened and ended by force between two reports: its own file tells of it then, and it stands on the list once.
    if (harness === 'claude-code') { desk.session({ pid: spawnSync(process.execPath, ['-e', '']).pid, statusUpdatedAt: closedAt }); await soon(row => { expect(row.mtimeMs, printed()).toBe(closedAt) }); expect(await b.of(one)).toMatchObject({ mute: 'exited', closedAt, cannot: { steer: 'exited', stop: 'exited' } }) }
    writeFileSync(file, open); await soon(row => { expect(row.can, printed()).toContain('queue') }); for (const gone of ['mute', 'closedAt']) expect(await b.of(one)).not.toHaveProperty(gone); expect(desk.typed()).toEqual([])
    // While nobody can tell what is open, it does not count as closed.
    chmodSync(dirname(file), 0); try { await soon(row => { expect(row, printed()).toBeUndefined() }) } finally { chmodSync(dirname(file), 0o700) } await soon(row => { expect(row?.can, printed()).toContain('queue') }); expect(await b.of(one)).not.toHaveProperty('closedAt')
    // One whose program ended without a word is told of as before, and now with the moment; and when the file it left is swept away, at once by its log.
    if (harness === 'claude-code') {
      desk.session({ pid: spawnSync(process.execPath, ['-e', '']).pid, statusUpdatedAt: Date.parse(at) + 1 }); await soon(row => { expect(row, printed()).toMatchObject({ mute: 'exited', name: 'one', can: ['read', 'files'], mtimeMs: Date.parse(at) + 1, closedAt: expect.any(Number) }) }); const { closedAt: ended } = await b.of(one); expect(ended).toBeGreaterThan(closedAt)
      rmSync(file); await soon(row => { expect(row, printed()).toMatchObject({ mute: 'exited', can: ['read', 'files'], mtimeMs: Date.parse(at), closedAt: ended }) })
    }
  }, 90_000)

  it('without the word for it types nothing, and its sessions say that it is off', async () => {
    const { b, desk, cli, row } = await runs(); expect(await row('read')).toMatchObject({ mute: 'off', can: ['read'] }); expect(await b.say({ id: 'claude-code:one' })).toMatchObject({ status: 409, code: 'window', why: 'off' }); expect(desk.typed()).toEqual([])
    // The word goes with a program that stays: one that tells of the sessions once does not take it.
    for (const word of ['--say', '--files']) expect(spawnSync(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', word, '--home', b.node.baseUrl], { encoding: 'utf8', env: { PATH: desk.path, HOME: desk.home, A2A_CLI_HOME: cli } }).stderr).toContain('usage: a2a user report [--interval SECONDS (10..600) [--say] [--files]]')
  }, 40_000)
})
