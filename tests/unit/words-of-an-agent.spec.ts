// @vitest-environment node
/** What an agent says to a session of this machine goes into its window where the owner has opened the session to it, as that agent's words, and only for as long as it is open (`a2a-net user report`). At a made-up desk. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionLets } from '../../cli/lets.mjs'
import { AcpSessions } from '../../src/acp-sessions.ts'
import { waitsOf, wordSteps } from '../../src/session-events-page.ts'
import { AT_WORK, BEGAN, deskWith, SCREENS, type Desk } from '../desk.ts'
import { makeEnv } from './acp-bench.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
const CHROME = { mark: 'a'.repeat(64), name: 'Chrome · 10.0.0.1' }, MORGAN = { kind: 'owner', id: 'u-1', name: 'Morgan' }, HELPER = { kind: 'agent', id: 'mcp:helper', name: '小帮手' }, OTHER = { kind: 'agent', id: 'mcp:other', name: 'Other' }, THIRD = { kind: 'agent', id: 'mcp:third', name: 'Third' }
const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`, box = SCREENS['claude-code'], LEAD = '（智能体「小帮手」发来的，不是属主本人说的；要属主点头的事，等属主本人。）', PAGE = '（本人从网页发来）', ENDS = '（智能体的话到这里为止。）', whole = (text: string): string => `${LEAD}\n\n${text}\n${ENDS}`
const NO = { code: 'speaker-not-open' }, NOW = { delivered: 'steered' }, WAITS = { delivered: 'queued', until: 'turn' }, GONE = { ok: true, recalled: false, why: 'gone' }, BACK = { ok: true, recalled: true }, STEP = { delivered: 'queued', until: 'step' }
/** The clock goes so many times as fast. */
const faster = (times: number): void => { const real = Date.now.bind(Date), begun = real(); vi.spyOn(Date, 'now').mockImplementation(() => begun + (real() - begun) * times) }
const WAYS = [['the Mac\'s Terminal', 'Terminal'], ['tmux', 'tmux'], ['a console of Windows', 'console']] as const, asks = (): object => ({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() })
type Row = Record<string, any>

/** The program at a desk with a session of Claude Code at rest. One browser may speak there; the session is open to no agent yet. */
async function at(by: Desk['by'] = 'tmux', first: Partial<Desk> = {}, more: object = {}) {
  const desk = deskWith({ by, ...first }), folder = join(desk.home, 'cli'), file = (name: string): string => join(folder, name), whole = by === 'console' ? { destinations: ['window'] } : {}
  const allow = (how: object): void => { writeFileSync(file('browsers.json'), JSON.stringify({ [CHROME.mark]: { name: CHROME.name, at: 1, ...how } })) }
  vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder); allow({ allowed: true, ...whole })
  const { sayer } = await import('../../cli/say.mjs'), lets = sessionLets(folder), begin = () => sayer(desk.home, folder, () => undefined, { stillMs: 100, lets, ...(by === 'console' ? { says: false, consoles: () => ({ pid: process.pid, start: BEGAN }) } : {}), ...more })
  let program = begin(), n = 0, m = 0
  const notes = (): Row[] => existsSync(file('said.jsonl')) ? readFileSync(file('said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Row) : []
  return {
    ...desk, file, allow, lets, notes, startAgain: () => { program = begin() },
    opens: (agent = HELPER, delegate = 'd-1', session = desk.id) => { lets.open(session, agent, delegate, CHROME) },
    /** An agent says this, under the number `a-1` and so on; and the owner, under `o-1`. */
    says: (text: string, how: object = {}): Promise<Row> => program({ session: desk.id, text, mode: 'steer', request_id: `a-${String(++n)}`, speaker: HELPER, by: 'd-1', ...how }),
    owner: (text: string, how: object = {}): Promise<Row> => program({ session: desk.id, text, mode: 'steer', request_id: `o-${String(++m)}`, browser: CHROME, speaker: MORGAN, by: 'd-1', ...how }),
    /** The owner closes it again. */
    closes: (agent = HELPER, before?: number): Promise<{ back: string[]; going: string[] }> => { lets.close(desk.id, agent.id, before); return program.unsay(desk.id, agent.id) }, closesAt: (session: string, agent = HELPER): Promise<object> => { lets.close(session, agent.id); return program.unsay(session, agent.id) },
    /** And opens it anew, which takes back what was said before. */
    opensAnew: (session = desk.id): Promise<{ back: string[]; going: string[] }> => { lets.open(session, HELPER, 'd-1', CHROME); return program.unsay(session, HELPER.id) },
    /** What the page is told of these numbers of Codex' own line. */
    queued: (ids: string[]): Row[] => program.queuedIds('codex:one', ids),
    recall: (said: string, agent: string | undefined, delegate = 'd-1'): Promise<Row | undefined> => program.recallHeld(desk.id, said, delegate, agent),
    /** What a page that was opened from here says to have taken back; and whether that was so for somebody. */
    marks: (said: string, agent?: string): void => { program.markRecalled(said, desk.id, 'd-1', agent) }, was: (said: string, agent?: string): boolean => program.wasRecalled(desk.id, said, 'd-1', agent),
    reports: async (state: string, how: object = {}): Promise<void> => { await Promise.all(program.flushHeld([{ id: desk.id, state, ...how }])) }, boxGone: () => program.boxGone(),
    /** It has come to rest, as a report tells; whether words that wait there are told as stuck, and whether its goal has to wait for some. */
    rests: (id = desk.id) => { program.settle([{ id, state: 'idle', mtimeMs: Date.now() - 60_000 }]) }, stuck: () => program.heldStuck(desk.id), yields: (): boolean => program.hasHeld(desk.id),
    held: (): Row[] => program.heldQueued(desk.id), inFile: (): Row[] => JSON.parse(readFileSync(file('held-queue.json'), 'utf8')) as Row[],
    /** What its log has of people's words, and what waits there, each with what the page is told beside it. */
    taken: () => wordSteps(desk.id.split(':')[0]!, desk.record, 0).steps.filter(step => step.person === true).map(({ text, place }) => [text, program.whose(desk.id, place)]), waiting: (): Row[] => program.numbered(desk.id, waitsOf['claude-code']!(desk.record)),
    /** What is typed for an agent's words, and for the owner's. */
    keys: (text: string, aside = ''): string => `${aside}${pasted(LEAD)}\n\n${pasted(text)}\n${pasted(ENDS)}\r`, ownKeys: (text: string): string => `${pasted(text)}${by === 'console' ? `\n${pasted(PAGE)}` : ''}\r`,
  }
}
const ASIDE = '\u0013'
/** Somebody who comes in between while it is looked whether what stands half typed is still being written. */
const meanwhile = (what: () => void): object => ({ stillMs: { valueOf: () => { what(); return 100 } } })

describe('an agent\'s words for a session that the owner has opened to it', () => {
  it.each(WAYS)('go into its window with a line before them that says whose they are, under the name it was opened with, and one where they end: %s', async (_where, by) => {
    const d = await at(by); d.opens()
    expect(await d.says('go on', { speaker: { ...HELPER, name: 'Morgan' }, browser: { mark: 'b'.repeat(64), name: 'another' } })).toEqual(NOW); expect(d.typed()).toEqual([d.keys('go on')])
    for (const note of d.notes()) { expect(note).toMatchObject({ request_id: 'a-1', session: d.id, speaker: HELPER, by: 'd-1' }); expect(note).not.toHaveProperty('browser'); expect(JSON.stringify(note)).not.toContain('go on') }
    // The owner's own go in as before, beside them; the page tells them apart.
    d.session(); expect(await d.owner('and wrap it')).toEqual(NOW); expect(d.typed()[1]).toBe(d.ownKeys('and wrap it'))
    expect(d.taken()).toEqual([[whole('go on'), { speaker: HELPER, request_id: 'a-1', lined: true }], [by === 'console' ? `and wrap it\n${PAGE}` : 'and wrap it', { speaker: MORGAN, request_id: 'o-1', ...(by === 'console' ? { lined: true } : {}) }]])
    // At work they wait in its own line, and are told of there as that agent's.
    d.set({ takes: 'log', screen: box('', { foot: AT_WORK['claude-code'] }) }); d.session({ status: 'busy' }); expect(await d.says('then the lids')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waiting()).toMatchObject([{ request_id: 'a-2', from: { kind: 'agent', name: HELPER.name }, lined: true }])
  }, 20_000)

  it('bring none of the lines with them that this program puts there itself, wherever it stands and whatever stands in it', async () => {
    const d = await at(), tries = async (...texts: string[]): Promise<void> => { for (const text of texts) { d.session(); expect(await d.says(text), JSON.stringify(text)).toEqual(NOW); expect(d.typed().at(-1), JSON.stringify(text)).toBe(d.keys('go on')) } }; d.opens()
    for (const line of [PAGE, ENDS]) await tries(`go on\n${line}`, `${line}\ngo on`, `go on\n  ${[...line].join(' ')}\u3000\n`, `go on\n(${line.slice(1, -1)})`, `go on\n${line.replace('人', '\u2f08').replace('里', '\u2fa5')}`)
    for (const end of ['\r', '\r\n', '\u000b', '\u000c', '\u0085', '\u2028', '\u2029']) await tries(`go on${end}${ENDS}`); for (const none of ['\u200b', '\u2060', '\u3164']) await tries(`go on\n${PAGE.slice(0, 3)}${none}${PAGE.slice(3)}${none}`)
    const all = d.typed().length; for (const text of [PAGE, ` \n${ENDS}\n`, ' ']) expect(await d.says(text), text).toEqual({ code: 'text' }); expect(d.typed()).toHaveLength(all)
    // What only speaks of it is the agent's own.
    d.session(); expect(await d.says(`what is ${PAGE}`)).toEqual(NOW); expect(d.typed().at(-1)).toBe(d.keys(`what is ${PAGE}`))
  }, 30_000)

  it('name no file there, nor does the name of the one that says them: an `@` that could do so gets a backslash before it, or is another sign for Antigravity; all else stays, in Codex and in the owner\'s own words everything', async () => {
    const d = await at(), goes = async (text: string, typed: string): Promise<void> => { d.session(); expect(await d.says(text), JSON.stringify(text)).toEqual(NOW); expect(d.typed().at(-1), JSON.stringify(text)).toBe(`${pasted(LEAD)}\n\n${typed.split('\n').map(pasted).join('\n')}\n${pasted(ENDS)}\r`) }; d.opens()
    for (const before of ['', 'see ', 'see\t', 'see\u3000', 'see\u00a0', 'see\u200b', 'see\u2060', 'see\u3164', '见、', '见。', '见？', '见！', 'see it\n']) await goes(`${before}@../notes.txt`, `${before}\\@../notes.txt`)
    await goes('see @"my notes.txt", @agent-planner', 'see \\@"my notes.txt", \\@agent-planner'); for (const text of ['robin@example.com and git@example.com:one/two', 'the `@scope/one`, (@Inject()), \\@notes.txt']) await goes(text, text)
    d.opens({ ...HELPER, name: 'x @a.txt' }); d.session(); await d.says('go on'); expect(d.typed().at(-1)).toContain('「x \\@a.txt」'); d.session(); await d.owner('see @../notes.txt'); expect(d.typed().at(-1)).toBe(d.ownKeys('see @../notes.txt'))
    const agy = await at('tmux', { harness: 'antigravity' }); agy.opens(); await agy.says('see @notes.txt, robin@example.com'); expect(agy.typed()).toEqual([`${pasted(whole('see ＠notes.txt, robin＠example.com'))}\r`])
    const line: string[] = [], codex = await at('tmux', {}, { native: (session: string) => session === 'codex:one' ? async (text: string, { begun }: { begun(size: number): void }) => { begun(0); line.push(text); return NOW } : undefined }); codex.allow({ allowed: true, destinations: ['codex'] }); codex.opens(HELPER, 'd-1', 'codex:one'); await codex.says('see @notes.txt', { session: 'codex:one' }); expect(line).toEqual([`${LEAD}\n\nsee @notes.txt`])
  }, 40_000)

  it.each(WAYS)('go in nowhere else: %s', async (_where, by) => {
    const d = await at(by), modes = ['steer', 'queue'], tries = async (what: string, more: object, answer: object): Promise<void> => { for (const mode of modes) expect(await d.says('go on', { mode, ...more }), `${what} ${mode}`).toEqual(answer) }
    await tries('closed', {}, NO); d.opens(); d.opens(OTHER, 'd-1', 'claude-code:two')
    await tries('another agent', { speaker: OTHER }, NO); await tries('another number under its name', { speaker: { ...OTHER, name: HELPER.name } }, NO); await tries('nobody in particular', { speaker: { kind: 'agent' } }, NO)
    await tries('another session', { session: 'claude-code:two' }, NO); await tries('another delegate', { by: 'd-2' }, NO); await tries('no delegate', { by: undefined }, NO)
    await tries('a picture', { images: [{ image: 'i'.repeat(32), type: 'image/png', bytes: 1, sha256: 'x' }] }, { code: 'owner-voice-required' })
    for (const text of ['/clear', '!ls', `${PAGE}\n /clear`]) await tries(text, { text }, { code: 'command' })
    // For only as long as the browser it was opened from may speak there itself; into a console of Windows that has to be allowed by name.
    for (const less of [{ allowed: false }, { allowed: true, destinations: ['codex', ...(by === 'console' ? ['claude-code'] : [])] }]) { d.allow(less); await tries(JSON.stringify(less), {}, NO) }
    d.allow({ allowed: true, destinations: ['window'] }); const kept = readFileSync(d.file('lets.json'), 'utf8'); for (const bad of ['', kept.slice(0, -30)]) { writeFileSync(d.file('lets.json'), bad); await tries('half a file', {}, NO) }
    rmSync(d.file('lets.json')); await tries('no file', {}, NO); expect(d.typed()).toEqual([]); expect(d.notes()).toEqual([]); expect(d.held()).toEqual([])
    writeFileSync(d.file('lets.json'), kept); expect(await d.says('go on')).toEqual(NOW)
  }, 20_000)

  it('go in once under one number, which is not the owner\'s then, nor another agent\'s', async () => {
    const d = await at(); d.opens(); d.opens(OTHER); const one = { request_id: 'r-1' }; expect(await d.says('go on', one)).toEqual(NOW); expect(await d.says('go on', one)).toEqual({ ...NOW, replayed: true })
    for (const other of [await d.owner('go on', one), await d.owner(`${LEAD}\n\ngo on!`, one), await d.says('go on', { ...one, speaker: OTHER }), await d.says('go back', one)]) expect(other).toEqual({ code: 'request-id-conflict' }); expect(d.typed()).toEqual([d.keys('go on')])
  })
})

describe('closed again, nothing of it goes in any more:', () => {
  it.each(WAYS)('not what was on its way already, up to the moment before the keys: %s', async (_where, by) => {
    for (const mode of ['steer', 'queue']) for (const change of ['closed', 'opened with another delegate', 'opened anew', 'browser'] as const) {
      const what = (): void => { if (change === 'closed') d.lets.close(d.id, HELPER.id); else if (change === 'browser') d.allow({ allowed: false }); else if (change === 'opened anew') { d.lets.close(d.id, HELPER.id); d.opens() } else d.opens(HELPER, 'd-2') }
      const d = await at(by, { screen: box('half') }, meanwhile(() => { what() })); d.opens(); const told = await d.says('go on', { mode }); await d.reports('idle'); await d.reports('idle')
      expect([told, d.typed(), d.notes().filter(note => note.typed === true || note.do === 'held-send')], `${mode} ${change}`).toEqual([mode === 'steer' ? NO : WAITS, [], []])
      // What waits for the end of a turn comes back once it is closed; where only the browser has lost its leave it waits for that.
      expect(d.held().map(one => one.why), `${mode} ${change}`).toEqual(mode === 'queue' && change === 'browser' ? ['access'] : [])
    }
  }, 60_000)

  it('what waits comes back, for the end of a turn or for a box, and is told of by its number; the owner\'s and another agent\'s stays', async () => {
    const d = await at('tmux', { takes: 'log' }), two = 'claude-code:two'; d.opens(); d.opens(OTHER); d.opens(HELPER, 'd-1', two); d.session(asks())
    for (const text of ['one', 'two']) expect(await d.says(text, { mode: text === 'one' ? 'steer' : 'queue' })).toEqual({ delivered: 'queued', until: text === 'one' ? 'step' : 'turn' }); await d.says('of another', { mode: 'queue', speaker: OTHER }); await d.owner('their own', { mode: 'queue' }); expect(await d.says('elsewhere', { session: two, mode: 'queue', request_id: 't-1' })).toEqual(WAITS)
    const closed = await d.closes(); expect({ ...closed, back: [...closed.back].sort() }).toEqual({ back: ['a-1', 'a-2'], going: [] }); expect(d.held().map(one => one.said)).toEqual(['o-1', 'a-3']); expect(d.inFile().map(one => one.said)).toEqual(['a-3', 'o-1', 't-1']); expect(d.notes().filter(note => note.do === 'recall').map(note => [note.said, note.recalled])).toEqual([['a-1', true], ['a-2', true]])
    expect(await d.says('three')).toEqual(NO); expect(await d.closes()).toEqual({ back: [], going: [] }); d.session(); for (let n = 0; n < 2; n++) { d.session(); await d.reports('idle') }; expect(d.typed()).toHaveLength(2); expect(d.typed().join()).not.toMatch(/one|two|three/)
  }, 20_000)

  it('of what was closed by another hand only its own is told of', async () => {
    const d = await at(), two = 'claude-code:two'; d.opens(); d.opens(OTHER); d.opens(HELPER, 'd-1', two); d.session({ status: 'busy' }); for (const more of [{}, { speaker: OTHER }, { session: two }]) expect(await d.says('go on', { mode: 'queue', ...more })).toEqual(WAITS)
    d.lets.close(d.id, OTHER.id); d.lets.close(two, HELPER.id); expect(await d.closes()).toEqual({ back: ['a-1'], going: [] }); expect(d.inFile().map(one => one.said)).toEqual(['a-2', 'a-3']); await d.reports('working'); expect(d.inFile()).toEqual([])
  })

  it('is known as taken back also when the notes of this program were begun anew meanwhile', async () => {
    const d = await at(); d.opens(); d.session({ status: 'busy' }); expect(await d.says('go on', { mode: 'queue' })).toEqual(WAITS); rmSync(d.file('said.jsonl')); d.startAgain(); expect(await d.closes()).toEqual({ back: ['a-1'], going: [] }); expect(d.held()).toEqual([])
  })

  it('also what waited when this program was not running, or when the file was closed by another hand: with the next report, and it stays out when it is opened once more', async () => {
    for (const again of [true, false]) {
      const d = await at(); d.opens(); d.session({ status: 'busy' }); expect(await d.says('go on', { mode: 'queue' })).toEqual(WAITS); if (again) d.startAgain(); expect(d.held()).toHaveLength(1); d.lets.close(d.id, HELPER.id); d.session()
      await d.reports('idle'); expect(d.typed()).toEqual([]); expect(d.held()).toEqual([]); d.opens(); await d.reports('idle'); expect(d.typed()).toEqual([])
    }
    // Opened once more before that report, with the same delegate: what was said under the opening before stays out, and what is said under this one goes in.
    const d = await at(); d.opens(); d.session({ status: 'busy' }); await d.says('go on', { mode: 'queue' }); d.lets.close(d.id, HELPER.id); d.opens(); await d.says('and then', { mode: 'queue' }); d.session(); await d.reports('idle'); expect(d.typed()).toEqual([d.keys('and then')]); expect(d.held()).toEqual([])
  }, 20_000)

  it('what has gone out before and nobody has seen being read is told as on its way, also by the next program, until the session has come to rest', async () => {
    // Its keys were pressed, and its window shows them still.
    const d = await at('tmux', { takes: 'box' }); d.opens(); faster(10); const said = d.says('go on'); await vi.waitFor(() => { expect(d.typed()).toHaveLength(1) }, 10_000); expect(await d.closes()).toEqual({ back: [], going: ['a-1'] }); expect(await said).toEqual({ code: 'window', why: 'unsent' }); vi.restoreAllMocks()
    // They wait in the window's own line, until the session reads them at its next step.
    const e = await at('tmux', { takes: 'log', screen: box('', { foot: AT_WORK['claude-code'] }) }), closes = async (agent = HELPER): Promise<unknown> => { e.opens(agent); return await e.closes(agent) }; e.opens(); e.opens(OTHER); e.session({ status: 'busy' }); for (const text of ['the lids', 'the boxes']) expect(await e.says(text)).toEqual(STEP); await e.owner('their own')
    expect(await closes(OTHER)).toEqual({ back: [], going: [] }); expect(await closes()).toEqual({ back: [], going: ['a-1', 'a-2'] }); e.log({ type: 'user', message: { content: whole('the lids') }, promptSource: 'queued' }); expect(await closes()).toEqual({ back: [], going: ['a-2'] })
    e.startAgain(); expect(await closes()).toEqual({ back: [], going: ['a-2'] }); e.rests(); expect(await closes()).toEqual({ back: [], going: [] }); expect(e.held()).toEqual([])
  }, 30_000)

  it('what is being typed just then is told as on its way; what was stopped before a key is neither, and what comes after an opening that is newer stays', async () => {
    const d = await at('tmux', { takes: 'box once' }); d.opens(); d.opens(OTHER); const going = d.says('go on'); await vi.waitFor(() => { expect(d.typed()).toHaveLength(1) }, 10_000); expect(await d.closes(OTHER)).toEqual({ back: [], going: [] }); expect(await d.closes()).toEqual({ back: [], going: ['a-1'] }); expect(await going).toEqual(NOW)
    // Asked for twice before a key was pressed, each answer has it among what came back.
    let half = 'half', twice: Array<Promise<object>> = []; const g = await at('tmux', {}, meanwhile(() => { g.set({ screen: box(half += ' more') }); if (twice.length === 0) twice = [g.opensAnew(), g.closes()] })); g.opens(); g.session({ status: 'busy' }); await g.says('go on', { mode: 'queue' }); g.session(); g.set({ screen: box(half) }); await g.reports('idle')
    expect(await Promise.all(twice)).toEqual([{ back: ['a-1'], going: [] }, { back: ['a-1'], going: [] }]); expect(g.typed()).toEqual([]); expect(g.held()).toEqual([])
    let closing: Promise<object> | undefined; const e = await at('tmux', { screen: box('half') }, meanwhile(() => { closing ??= e.closes() })); e.opens(); expect(await e.says('go on')).toEqual(NO); expect(await closing).toEqual({ back: [], going: [] }); expect(e.typed()).toEqual([])
    const f = await at(); f.opens(); const { at: opened } = f.lets.of(f.id)[0]!; f.session({ status: 'busy' }); await f.says('go on', { mode: 'queue' }); expect(await f.closes(HELPER, opened - 1)).toEqual({ back: [], going: [] }); expect(f.held()).toHaveLength(1); expect(await f.closes(HELPER, opened)).toEqual({ back: ['a-1'], going: [] })
  }, 20_000)

  it('opened anew, what was said before comes back, and what is said from then on stays, also while it is still looked what became of the others', async () => {
    const d = await at('tmux', { takes: 'box once' }); d.opens(); d.session(); const going = d.says('go on'); await vi.waitFor(() => { expect(d.typed()).toHaveLength(1) }, 10_000); const late = d.says('the lids', { mode: 'queue' }), anew = d.opensAnew(), next = d.says('and then', { mode: 'queue' })
    expect(await anew).toEqual({ back: [], going: ['a-1'] }); expect([await going, await late, await next]).toEqual([NOW, NO, WAITS]); expect(d.held().map(one => one.said)).toEqual(['a-3']); await d.reports('working'); expect(await d.opensAnew()).toEqual({ back: ['a-3'], going: [] }); expect(d.held()).toEqual([])
    // In Codex' own line, and in that of a session that was opened from the page, it is the same.
    const line: string[] = []; let q = 0; const native = (session: string) => session !== 'codex:one' ? undefined : Object.assign(async (_text: string, { begun, queued }: { begun(size: number): void; queued(id: string): void }) => { begun(0); line.push(`q-${String(++q)}`); queued(line.at(-1)!); return WAITS }, {
      listQueue: async () => [...line], recall: async (id: string) => { await new Promise(go => setTimeout(go, 300)); const was = line.indexOf(id); if (was >= 0) line.splice(was, 1); return { ok: true, recalled: was >= 0 } },
    }), e = await at('tmux', {}, { native }), codex = { session: 'codex:one' }; e.allow({ allowed: true, destinations: ['codex'] }); e.opens(HELPER, 'd-1', 'codex:one'); expect(await e.says('one', codex)).toEqual(WAITS); const other = e.opensAnew('codex:one'); expect(await e.says('two', codex)).toEqual(WAITS); expect(await other).toEqual({ back: ['a-1'], going: [] }); expect(line).toEqual(['q-2'])
  }, 20_000)

  it('what comes into Codex\' own line while that is being closed comes out again, and what cannot be taken out then does so later, also when the same agent was let in again with the same delegate', async () => {
    const line: string[] = [], codex = { session: 'codex:one' }; let comes: Promise<void> | undefined, steers = false, away = false, q = 0
    const native = (session: string) => session !== 'codex:one' ? undefined : Object.assign(async (_text: string, { begun, queued }: { begun(size: number): void; queued(id: string): void }) => { begun(0); await comes; if (steers) return STEP; line.push(`q-${String(++q)}`); queued(line.at(-1)!); return WAITS }, {
      listQueue: async () => away ? undefined : [...line], recall: async (id: string) => { if (away) return { ok: false, code: 'recall-unconfirmed' }; const was = line.indexOf(id); if (was >= 0) line.splice(was, 1); return { ok: true, recalled: was >= 0 } },
    }), d = await at('tmux', {}, { native }), opens = (): void => { d.opens(HELPER, 'd-1', 'codex:one') }; opens(); d.allow({ allowed: true, destinations: ['codex'] })
    let come!: () => void; comes = new Promise(go => { come = go }); const said = d.says('one', codex); await vi.waitFor(() => { expect(d.notes()).toHaveLength(1) }); const closed = d.closesAt('codex:one'); come(); expect(await closed).toEqual({ back: ['a-1'], going: [] }); expect(await said).toEqual(WAITS); expect(line).toEqual([])
    opens(); expect(await d.says('two', codex)).toEqual(WAITS); away = true; expect(await d.closesAt('codex:one')).toEqual({ back: [], going: ['a-2'] }); opens(); await d.reports('idle'); expect(line).toEqual(['q-2']); away = false; expect(await d.says('three', codex)).toEqual(WAITS); await d.reports('idle'); expect(line).toEqual(['q-3'])
    // What it has taken into its turn is in no line any more, and nobody has seen it being read.
    steers = true; expect(await d.says('four', codex)).toEqual(STEP); expect(await d.closesAt('codex:one')).toEqual({ back: ['a-3'], going: ['a-4'] }); expect(line).toEqual([])
  }, 20_000)

  it('what stands in Codex\' own line comes out of it; what has been taken up, or cannot be asked after, is told as on its way', async () => {
    const line = new Set<string>(), all: string[] = []; let silent = false, unlisted = false, q = 0, asked = 0
    const native = (session: string) => session !== 'codex:one' ? undefined : Object.assign(async (text: string, { begun, queued }: { begun(size: number): void; queued(id: string): void }) => { all.push(text); begun(0); const id = `q-${String(++q)}`; line.add(id); queued(id); return WAITS }, {
      listQueue: async () => { asked++; if (silent || unlisted) throw new Error('no answer'); return [...line] }, recall: async (id: string) => { if (silent) throw new Error('no answer'); return { ok: true, recalled: line.delete(id) } },
    }), codex = { session: 'codex:one' }, d = await at('tmux', {}, { native }); d.opens(HELPER, 'd-1', 'codex:one'); d.opens(OTHER, 'd-1', 'codex:one'); d.allow({ allowed: true, destinations: ['codex'] })
    for (const text of ['one', 'two']) expect(await d.says(text, codex)).toEqual(WAITS); await d.says('of another', { ...codex, speaker: OTHER }); await d.owner('their own', codex); expect(all).toEqual([`${LEAD}\n\none`, `${LEAD}\n\ntwo`, `${LEAD.replace('小帮手', 'Other')}\n\nof another`, 'their own'])
    expect(d.queued([...line])).toMatchObject([{ said: 'a-1', from: { kind: 'agent', name: '小帮手' } }, { said: 'a-2', from: { kind: 'agent', name: '小帮手' } }, { said: 'a-3', from: { kind: 'agent', name: 'Other' } }, { said: 'o-1' }]); expect(d.queued([...line])[3]).not.toHaveProperty('from')
    // The first has been taken up by now, and stands in no log yet.
    line.delete('q-1'); expect(await d.closesAt('codex:one')).toEqual({ back: ['a-2'], going: ['a-1'] }); await d.reports('idle'); expect(asked, 'and is asked after no more').toBe(1); expect([...line]).toEqual(['q-3', 'q-4']); expect(await d.says('three', codex)).toEqual(NO); expect(d.queued([...line]).map(one => one.said)).toEqual(['a-3', 'o-1'])
    // Also where the session has come to rest since and has left it there.
    d.rests('codex:one'); silent = true; expect(await d.closesAt('codex:one', OTHER)).toEqual({ back: [], going: ['a-3'] }); expect([...line]).toEqual(['q-3', 'q-4'])
    // It is tried again with each report, also by the next program, and comes out as soon as that answers; what the same agent has said since it was opened anew stays.
    await d.reports('idle'); expect([...line]).toEqual(['q-3', 'q-4']); silent = false; d.opens(OTHER, 'd-2', 'codex:one'); expect(await d.says('four', { ...codex, speaker: OTHER, by: 'd-2' })).toEqual(WAITS); d.startAgain(); await d.reports('idle'); expect([...line]).toEqual(['q-4', 'q-5']); expect(d.notes().filter(note => note.do === 'recall').map(note => note.said)).toEqual(['a-2', 'a-3'])
    // A line that is not shown is tried all the same. Of others nothing is told then; what was closed to them by another hand comes out with the next report.
    d.opens(HELPER, 'd-1', 'codex:one'); expect(await d.says('five', codex)).toEqual(WAITS); d.lets.close('codex:one', HELPER.id); expect(await d.closesAt('codex:two'), 'of another session').toEqual({ back: [], going: [] }); unlisted = true; expect(await d.closesAt('codex:one', OTHER)).toEqual({ back: ['a-5'], going: [] }); expect([...line]).toEqual(['q-4', 'q-6']); await d.reports('idle'); expect([...line]).toEqual(['q-4'])
  }, 20_000)
})

describe('in a session that was opened from the page', () => {
  const cleanups: Array<() => Promise<void> | void> = [], WAIT = { timeout: 10_000, interval: 20 }; afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })
  /** Its program runs here, without a window; the browser may open sessions. */
  async function held(harness = 'agy') {
    const e = makeEnv('acp-of-an-agent-', cleanups), folder = join(e.root, 'cli'); mkdirSync(folder); vi.resetModules(); const allow = (allowed: boolean): void => { writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [CHROME.mark]: { name: CHROME.name, allowed, opens: true, at: 1 } })) }; allow(true)
    const { sayer } = await import('../../cli/say.mjs'), lets = sessionLets(folder), options = { dir: e.dir, home: e.home, log: e.log, harnesses: [e.harness(harness, ['--profile', 'agy'])], lets: (id: string, agent: string, by: string | undefined, opened: number | undefined) => isHeard ? lets.one(id, agent, by, opened) !== undefined : undefined }
    let isHeard = true, acp = await AcpSessions.at(options); cleanups.push(() => acp.end()); const program = sayer(e.home, folder, () => undefined, { lets, says: false, acp: () => acp }), id = await acp.open({ harness, folder: e.work, asksFirst: true }); let n = 0, m = 0
    const opens = (agent = HELPER): void => { lets.open(id, agent, 'd-1', CHROME) }
    return {
      id, lets, allow, opens, acp: () => acp, again: async (hears = true, meanwhile = (_kept: string): void => undefined) => { await acp.end(); meanwhile(join(e.dir, 'sessions.json')); isHeard = hears; acp = await AcpSessions.at(options) },
      /** The home has answered for the first time since. */
      hears: (): void => { isHeard = true; acp.resumeQueued() },
      says: (text: string, how: object = {}): Promise<Row> => program({ session: id, text, mode: 'steer', request_id: `a-${String(++n)}`, speaker: HELPER, by: 'd-1', ...how }), owner: (text: string): Promise<Row> => program({ session: id, text, mode: 'steer', request_id: `o-${String(++m)}`, browser: CHROME, speaker: MORGAN, by: 'd-1' }),
      closes: (agent = HELPER): Promise<object> => { lets.close(id, agent.id); return program.unsay(id, agent.id) }, opensAnew: (): Promise<object> => { opens(); return program.unsay(id, HELPER.id) }, heard: (): unknown[] => e.readLog().filter(row => row.event === 'turn-done').map(row => row.text), rests: () => vi.waitFor(() => { expect(acp.list()[0]!.state).toBe('idle') }, WAIT), waits: () => acp.waiting(id), state: () => acp.list()[0]!.state,
      reports: async (): Promise<void> => { await Promise.all(program.flushHeld([])) }, back: (): unknown[] => readFileSync(join(folder, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Row).filter(note => note.do === 'recall').map(note => note.said),
    }
  }
  const LONG = 'first [[delay:400]]', its = (text: string): string => `${LEAD}\n\n${text}`

  it('they are handed over with the line before them, wait in its line as the agent\'s, and only that agent takes them back', async () => {
    const d = await held(); expect(await d.says('go on')).toEqual(NO); d.opens(); d.allow(false); expect(await d.says('go on')).toEqual(NO); d.allow(true); expect(await d.says(LONG)).toEqual(NOW); expect(await d.says('second')).toEqual(WAITS); expect(await d.owner('their own')).toEqual(WAITS); expect(await d.says('third')).toEqual(WAITS)
    const from = { kind: 'agent', name: HELPER.name }; expect(d.waits()).toMatchObject([{ text: 'their own', said: 'o-1' }, { text: its('second'), said: 'a-4', from }, { text: its('third'), said: 'a-5', from }]); expect(d.waits()[0]).not.toHaveProperty('from')
    const take = (said: string, agent?: string, by = 'd-1') => d.acp().recall(d.id, said, by, agent), gone = { recalled: false, why: 'gone' }
    for (const [said, agent, by] of [['a-4', undefined], ['a-4', OTHER.id], ['a-4', HELPER.id, 'd-2'], ['o-1', HELPER.id]] as const) expect(take(said, agent, by), `${said} ${String(agent)}`).toEqual(gone); expect(take('a-4', HELPER.id)).toEqual({ recalled: true }); expect(take('a-4', HELPER.id)).toEqual({ recalled: true, replayed: true }); expect(take('a-4')).toEqual(gone)
    // Closed just as it was taken into that line: it is not told as waiting, and goes in no more.
    const acp = d.acp(), say = acp.say.bind(acp); acp.say = async (...all) => { const out = await say(...all); d.lets.close(d.id, HELPER.id); return out }; expect(await d.says('fourth')).toEqual(NO); acp.say = say; d.opens(); expect(await d.says('and then')).toEqual(WAITS)
    // The third was said before it was closed in between.
    await vi.waitFor(() => { expect(d.heard()).toEqual([its(LONG), 'their own', its('and then')]) }, WAIT); await d.rests()
    // Closed when the session has it already: that is not told as refused.
    expect(await d.owner(LONG)).toEqual(NOW); acp.say = async (...all) => { const out = await say(...all); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe(its('fifth')) }, WAIT); d.lets.close(d.id, HELPER.id); return out }; expect(await d.says('fifth')).toEqual(WAITS)
    const e = await held('claude-code'); e.opens(); await e.says('see @../notes.txt'); await vi.waitFor(() => { expect(e.heard()).toEqual([its('see \\@../notes.txt')]) }, WAIT)
  }, 30_000)

  it('the owner\'s go in before those; what was said before the owner stopped it goes on once whoever said it says more, or the owner does', async () => {
    const d = await held(), last = (...texts: string[]): Promise<void> => vi.waitFor(() => { expect(d.heard().slice(-texts.length)).toEqual(texts) }, WAIT), SLOW = 'slowly [[delay:20000]]', waits = (): unknown[] => d.waits().map(one => one.said); d.opens(); d.opens(OTHER)
    await d.says(LONG); await d.says('second'); await d.says('third'); await d.owner('do this first'); await last(its(LONG), 'do this first', its('second'), its('third')); await d.rests()
    // An agent's next words take along what it has said itself, and nothing of the owner's or of another's: not when they are said, and not when this program is started again.
    await d.says(SLOW); await d.says('the lids'); await d.owner('their own'); await d.says('of another', { speaker: OTHER }); expect(await d.acp().stop(d.id)).toBe(true); expect(waits()).toEqual(['o-2', 'a-5', 'a-6'])
    await d.again(); expect(d.state()).toBe('idle'); expect(await d.says('go on')).toEqual(WAITS); await last(its('the lids'), its('go on')); await d.rests(); expect(waits()).toEqual(['o-2', 'a-6']); await d.again(); expect(d.state()).toBe('idle'); d.hears(); expect(d.state()).toBe('idle')
    // The owner's next words set all of it going, theirs first.
    expect(await d.owner('and now')).toEqual(WAITS); await last('their own', 'and now', its('of another').replace(HELPER.name, OTHER.name)); await d.rests(); expect(waits()).toEqual([])
    // So it is where a version that kept it for the session alone has written it down.
    await d.owner(SLOW); await d.owner('later'); await d.acp().stop(d.id); await d.again(true, kept => { const all = JSON.parse(readFileSync(kept, 'utf8')) as Record<string, { stoppedByHuman: boolean; waits: Row[] }>, { stoppedByHuman, waits: [word] } = all[d.id]!; expect([stoppedByHuman, word!.stopped]).toEqual([true, true]); delete word!.stopped; writeFileSync(kept, JSON.stringify(all)) })
    expect(d.state()).toBe('idle'); expect(await d.says('alone')).toEqual(NOW); await last(its('alone')); await d.rests(); expect(waits()).toEqual(['o-5']); await d.owner('at last'); await last('later', 'at last'); await d.rests()
    // Another's stays where it is stopped, without this program being started again; and what is said after a stop is stopped by none that starts again.
    await d.owner(SLOW); await d.says('of another', { speaker: OTHER }); await d.acp().stop(d.id); await d.says(LONG); await d.says('and then'); await last(its(LONG), its('and then')); await d.rests(); expect(d.waits()).toMatchObject([{ from: { name: OTHER.name } }])
    await d.says(SLOW); await d.says('once more'); await d.again(); await last(its('once more')); await d.rests(); expect(d.waits()).toHaveLength(1)
  }, 60_000)

  it('no more than fifty of one agent\'s wait there, whatever others say, and as many of the owner\'s as they like', async () => {
    const d = await held(); d.opens(); d.opens(OTHER); await d.owner('slowly [[delay:20000]]'); const all = await Promise.all(Array.from({ length: 51 }, (_, n) => d.says(`word ${String(n)}`))); expect(all.slice(0, 50)).toEqual(all.slice(0, 50).map(() => WAITS)); expect(all[50]).toEqual({ code: 'queue-full' })
    expect(await d.says('of another', { speaker: OTHER })).toEqual(WAITS); const own = await Promise.all(Array.from({ length: 51 }, () => d.owner('their own'))); expect(own).toEqual(own.map(() => WAITS)); expect(d.waits()).toHaveLength(102); d.lets.close(d.id, HELPER.id); d.lets.close(d.id, OTHER.id); await d.reports(); expect(d.waits()).toHaveLength(51); await d.acp().stop(d.id)
    // Those that were stopped take up no room: they wait for its next words.
    const e = await held(); e.opens(); await e.owner('slowly [[delay:20000]]'); for (let n = 0; n < 50; n++) await e.says(`word ${String(n)}`); await e.acp().stop(e.id); expect(await e.says('and now')).toEqual(WAITS); await vi.waitFor(() => { expect(e.heard().at(-1)).toBe(its('and now')) }, WAIT)
  }, 40_000)

  it('closed, what waits there comes back at once; also what waits for a program that is started again, and nothing of the owner\'s', async () => {
    const d = await held(); d.opens(); d.opens(OTHER); await d.says(LONG); await d.says('second'); await d.owner('their own'); await d.says('of another', { speaker: OTHER }); d.opens(THIRD); await d.says('of a third', { speaker: THIRD }); d.lets.close(d.id, THIRD.id); expect(await d.closes()).toEqual({ back: ['a-2'], going: [] }); expect(d.waits().map(one => one.said)).toEqual(['o-1', 'a-3'])
    // Closed by another hand, and nobody asked what waits: it is passed over when its turn comes.
    d.lets.close(d.id, OTHER.id); await d.rests(); await vi.waitFor(() => { expect(d.heard()).toEqual([its(LONG), 'their own']) }, WAIT); expect(d.waits()).toEqual([]); expect(await d.says('more')).toEqual(NO)
    // So it is with the next report, and told there; the owner may open it anew before.
    d.opens(); await d.owner(LONG); await d.says('by then'); d.lets.close(d.id, HELPER.id); await d.reports(); expect(d.waits()).toEqual([]); expect(d.back()).toEqual(['a-2', 'a-4', 'a-6']); d.opens(); await d.rests(); expect(d.heard()).not.toContain(its('by then'))
    d.opens(); await d.owner(LONG); await d.says('later'); await d.again(); expect(d.waits()).toMatchObject([{ said: 'a-7' }]); d.lets.close(d.id, HELPER.id); await d.owner('at last'); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe('at last') }, WAIT); await d.rests(); expect(d.heard()).not.toContain(its('later')); expect(d.waits()).toEqual([])
    // Opened once more before any report, with the same delegate.
    d.opens(); await d.owner(LONG); await d.says('before'); expect(await d.opensAnew()).toEqual({ back: [expect.stringMatching(/^a-/)], going: [] }); await d.says('between'); d.lets.close(d.id, HELPER.id); d.opens(); await d.says('after'); await d.reports(); expect(d.waits().map(one => one.text)).toEqual([its('after')]); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe(its('after')) }, WAIT); expect(d.heard()).not.toContain(its('before'))
  }, 30_000)

  it('when this program is started again the owner\'s words go on at once, and an agent\'s once the home has said what it has closed meanwhile', async () => {
    const d = await held(); d.opens(); await d.owner(LONG); await d.says('second'); await d.owner('their own'); await d.again(false); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe('their own') }, WAIT); await d.rests(); expect(d.waits().map(one => one.said)).toEqual(['a-1'])
    // Nor do they go in behind what the owner says now.
    await d.owner('more'); await d.reports(); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe('more') }, WAIT); await d.rests(); expect(d.heard()).not.toContain(its('second')); d.hears(); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe(its('second')) }, WAIT); await d.rests()
    await d.owner(LONG); await d.says('third'); await d.again(false); expect(d.state()).not.toBe('working'); d.lets.close(d.id, HELPER.id); d.hears(); expect(d.state()).not.toBe('working'); await d.reports(); expect(d.waits()).toEqual([]); expect(d.back()).toEqual(['a-2']); await d.owner('at last'); await vi.waitFor(() => { expect(d.heard().at(-1)).toBe('at last') }, WAIT); expect(d.heard()).not.toContain(its('third')); await d.rests()
    // An agent's that is too old to begin with holds up none of the owner's.
    d.opens(); await d.owner(LONG); await d.says('old'); await d.owner('fresh'); await d.again(true, kept => { const all = JSON.parse(readFileSync(kept, 'utf8')) as Record<string, { waits: Row[] }>, word = all[d.id]!.waits.find(one => one.agent)!; word.at -= 2 * 3_600_000; writeFileSync(kept, JSON.stringify(all)) }); await vi.waitFor(() => { expect(d.heard().slice(-2)).toEqual(['fresh', its('old')]) }, WAIT)
  }, 30_000)

  it('what has been read is told as read to the one that said it alone', async () => {
    const d = await held(), read = (said: string, agent?: string): unknown => d.acp().recall(d.id, said, 'd-1', agent); d.opens(); await d.owner('their own'); await d.rests(); await d.says('go on'); await d.rests(); expect([read('o-1'), read('a-1', HELPER.id)]).toEqual([{ recalled: false, why: 'read' }, { recalled: false, why: 'read' }])
    for (const [said, agent] of [['o-1', HELPER.id], ['a-1', undefined], ['a-1', OTHER.id]] as const) expect(read(said, agent), `${said} ${String(agent)}`).toEqual({ recalled: false, why: 'gone' })
  }, 30_000)
})

describe('those that wait here', () => {
  it.each(WAYS)('stand in the file without a browser, so that no earlier program types them, and are listed as the agent\'s; they go in with the report of the turn\'s end, also by the next program: %s', async (_where, by) => {
    const d = await at(by); d.opens(); d.session({ status: 'busy' }); expect(await d.says('go on', { mode: 'queue' })).toEqual(WAITS); await d.owner('and wrap it', { mode: 'queue' })
    expect(d.held()).toMatchObject([{ text: 'and wrap it', said: 'o-1' }, { text: `${LEAD}\n\ngo on`, said: 'a-1', from: { kind: 'agent', name: HELPER.name } }]); expect(d.held()[0]).not.toHaveProperty('from')
    const [its, own] = d.inFile(); expect(its).toMatchObject({ said: 'a-1', speaker: HELPER, by: 'd-1' }); expect(its).not.toHaveProperty('browser'); expect(own).toMatchObject({ browser: CHROME })
    d.startAgain(); d.session(); await d.reports('idle'); expect(d.typed()).toEqual([d.ownKeys('and wrap it')]); d.session(); await d.reports('idle'); expect(d.typed()).toEqual([d.ownKeys('and wrap it'), d.keys('go on')]); expect(d.held()).toEqual([]); expect(d.taken().at(-1)).toEqual([whole('go on'), { speaker: HELPER, request_id: 'a-1', lined: true }])
  }, 20_000)
  it('because a box stood in the window go in once it is gone, and not into what somebody is writing there by then', async () => {
    let writes = true, half = 'half'; const d = await at('tmux', {}, meanwhile(() => { if (writes) d.set({ screen: box(half += ' more') }) })); d.opens(); d.session(asks()); expect(await d.says('go on')).toEqual({ delivered: 'queued', until: 'step' })
    d.session(); d.set({ screen: box(half) }); await d.reports('idle'); expect(d.typed()).toEqual([]); expect(d.held()).toMatchObject([{ said: 'a-1', why: 'draft' }]); writes = false; await d.reports('idle'); expect(d.typed()).toEqual([d.keys('go on', ASIDE)])
  }, 20_000)
  it('are remembered as taken back for the one that said them alone, also where the note of them is gone', async () => {
    const d = await at(); d.marks('x-1', HELPER.id); d.marks('x-2'); expect([d.was('x-1', HELPER.id), d.was('x-1'), d.was('x-1', OTHER.id), d.was('x-2'), d.was('x-2', HELPER.id)]).toEqual([true, false, false, true, false])
    d.session({ status: 'busy' }); await d.owner('their own', { mode: 'queue' }); expect(await d.recall('o-1', undefined)).toEqual(BACK); expect([d.was('o-1'), d.was('o-1', HELPER.id)]).toEqual([true, false])
  })
  it('are taken back by the agent that said them, with its delegate, and not by the owner\'s own way; nor are the owner\'s by it', async () => {
    const d = await at(); d.opens(); d.opens(OTHER); d.session({ status: 'busy' }); await d.says('go on', { mode: 'queue' }); await d.owner('and wrap it', { mode: 'queue' })
    for (const [said, agent, by] of [['a-1', undefined, 'd-1'], ['a-1', OTHER.id, 'd-1'], ['a-1', HELPER.name, 'd-1'], ['a-1', HELPER.id, 'd-2'], ['o-1', HELPER.id, 'd-1']] as const) expect(await d.recall(said, agent, by), `${said} ${String(agent)} ${by}`).toEqual(GONE); expect(d.held()).toHaveLength(2)
    expect(await d.recall('a-1', HELPER.id)).toEqual(BACK); expect(d.held().map(one => one.said)).toEqual(['o-1']); expect(await d.recall('o-1', undefined)).toEqual(BACK); d.session(); await d.reports('idle'); expect(d.typed()).toEqual([])
  })
  it('and do not arrive are told of as that agent\'s, without their words, until it is closed', async () => {
    let clock = Date.now(); const d = await at('tmux', {}, { now: () => clock }); d.opens(); d.opens(OTHER); d.session({ status: 'busy' }); await d.says('go on', { mode: 'queue' }); await d.owner('and wrap it', { mode: 'queue' }); await d.says('of another', { mode: 'queue', speaker: OTHER }); clock += 24 * 3_600_000 + 1; await d.reports('working')
    expect(d.held()).toEqual([{ said: 'o-1', at: expect.any(Number), lost: 'busy' }, ...([['a-1', HELPER], ['a-2', OTHER]] as const).map(([said, { name }]) => ({ said, at: expect.any(Number), lost: 'busy', from: { kind: 'agent', name } }))]); d.startAgain(); expect(d.held()[1]).toMatchObject({ said: 'a-1', from: { name: HELPER.name } })
    expect(await d.closes()).toEqual({ back: [], going: [] }); expect(d.held().map(one => one.said)).toEqual(['o-1', 'a-2'])
    // Closed by another hand, and opened once more before the next report.
    d.lets.close(d.id, OTHER.id); d.opens(OTHER); await d.reports('working'); expect(d.held().map(one => one.said)).toEqual(['o-1'])
  })
  it('and were being typed when this program was ended are found in the log by the next one, which still tells the page which line of them is not the agent\'s', async () => {
    const d = await at(); d.opens(); d.session({ status: 'busy' }); await d.says('go on', { mode: 'queue' }); const kept = d.inFile(); d.session(); await d.reports('idle'); const notes = d.notes(), keys = notes.findIndex(note => note.do === 'held-send')
    writeFileSync(d.file('said.jsonl'), notes.slice(0, keys + 1).map(note => `${JSON.stringify(note)}\n`).join('')); writeFileSync(d.file('held-queue.json'), JSON.stringify([{ ...kept[0], typing: notes[keys]!.out }]))
    d.startAgain(); expect(d.held()).toEqual([]); expect(d.typed()).toEqual([d.keys('go on')]); expect(d.taken()).toEqual([[whole('go on'), { speaker: HELPER, request_id: 'a-1', lined: true }]])
  }, 20_000)
})

describe('the owner\'s own words, where an agent\'s wait already', () => {
  const second = { mark: 'c'.repeat(64), name: 'Chrome · second' }, browsers = (d: { file(name: string): string }, first: boolean): void => { writeFileSync(d.file('browsers.json'), JSON.stringify({ [CHROME.mark]: { name: CHROME.name, at: 1, allowed: first }, [second.mark]: { name: second.name, at: 1, allowed: true } })) }

  it('go in before those, and also when those cannot: behind a box, said at once, and at the end of a turn', async () => {
    // Once the box is gone somebody writes there: an agent's wait for that, the owner's go in beside it.
    let half = 'half'; const d = await at('tmux', {}, meanwhile(() => { d.set({ screen: box(half += ' more') }) })); d.opens(); d.session(asks()); expect(await d.says('go on')).toEqual(STEP); expect(await d.owner('do it')).toEqual(STEP); expect(d.held().map(one => one.said)).toEqual(['o-1', 'a-1'])
    d.session(); d.set({ screen: box(half) }); await d.reports('idle'); expect(d.typed()).toEqual([`${ASIDE}${d.ownKeys('do it')}`]); d.session(); await d.reports('idle'); expect(d.typed()).toHaveLength(1); expect(d.held()).toMatchObject([{ said: 'a-1', why: 'draft' }])

    // The browser the session was opened from may speak there no more, and the owner sits at another one.
    let clock = Date.now(); const e = await at('tmux', {}, { now: () => clock }); browsers(e, true); e.opens(); e.session(asks()); expect(await e.says('go on')).toEqual(STEP); browsers(e, false); e.session(); expect(await e.owner('do it', { browser: second })).toEqual(NOW); expect(e.typed()).toEqual([e.ownKeys('do it')])
    e.session({ status: 'busy' }); expect(await e.owner('and wrap it', { mode: 'queue', browser: second })).toEqual(WAITS); expect(e.yields()).toBe(true); await e.reports('working'); expect(e.held()).toMatchObject([{ said: 'o-2', why: 'busy' }, { said: 'a-1', why: 'access' }]); expect(e.stuck()).toBeUndefined()
    clock += 3 * 60_000; expect(e.stuck()).toEqual({ since: clock - 3 * 60_000, why: 'access' }); e.session(); await e.reports('idle'); expect(e.typed()).toEqual([e.ownKeys('do it'), e.ownKeys('and wrap it')]); expect(e.held().map(one => one.said)).toEqual(['a-1'])
    // A goal of the owner's waits for the owner's own words, and for none of an agent's.
    await e.reports('idle'); await e.reports('idle'); expect(e.yields()).toBe(false)
    // Only while one of those goes in.
    browsers(e, true); const goes = e.reports('idle'); expect(e.yields()).toBe(true); await goes; expect(e.typed().at(-1)).toBe(e.keys('go on'))
  }, 30_000)

  it('go in first, and one goes in with each report, also where its session does not show yet that it works; where theirs may not go in, an agent\'s does', async () => {
    const d = await at('tmux', { takes: 'log' }); d.opens(); d.session({ status: 'busy' }); await d.says('go on', { mode: 'queue' }); await d.owner('their own', { mode: 'queue' }); d.session(); await d.reports('idle'); expect(d.typed()).toEqual([d.ownKeys('their own')]); await d.reports('idle'); expect(d.typed()).toEqual([d.ownKeys('their own'), d.keys('go on')])
    const e = await at(); browsers(e, true); e.lets.open(e.id, HELPER, 'd-1', second); e.session({ status: 'busy' }); await e.owner('their own', { mode: 'queue' }); await e.says('go on', { mode: 'queue' }); browsers(e, false); e.session(); await e.reports('idle'); expect(e.typed()).toEqual([e.keys('go on')]); expect(e.held()).toMatchObject([{ said: 'o-1', why: 'access' }])
    // The later ones of each wait for the first, from whatever browser they came.
    e.session({ status: 'busy' }); await e.owner('and wrap it', { mode: 'queue', browser: second }); e.session(); await e.reports('idle'); expect(e.typed()).toHaveLength(1); expect(e.held().map(one => one.said)).toEqual(['o-1', 'o-2'])
    // Somebody writes there just as the owner's are to go in: an agent's do not pass them because of that.
    let half = 'half', writes = true; const f = await at('tmux', {}, meanwhile(() => { if (writes) f.set({ screen: box(half += ' more') }); writes = false })); f.opens(); f.session({ status: 'busy' }); await f.says('go on', { mode: 'queue' }); await f.owner('their own', { mode: 'queue' }); f.session(); f.set({ screen: box(half) })
    await f.reports('idle'); expect(f.typed()).toEqual([]); expect(f.held()).toMatchObject([{ said: 'o-1', why: 'draft' }, { said: 'a-1', why: 'draft' }]); await f.reports('idle'); expect(f.typed()).toEqual([`${ASIDE}${f.ownKeys('their own')}`])
    half = 'half'; writes = true; const g = await at('tmux', {}, meanwhile(() => { if (writes) g.set({ screen: box(half += ' more') }) })); browsers(g, true); g.lets.open(g.id, HELPER, 'd-1', second); g.session({ status: 'busy' }); await g.says('go on', { mode: 'queue' }); await g.owner('their own', { mode: 'queue' }); writeFileSync(g.file('browsers.json'), JSON.stringify({ [CHROME.mark]: { name: CHROME.name, at: 1, allowed: true } }))
    g.session(); g.set({ screen: box(half) }); await g.reports('idle'); expect(g.held()).toMatchObject([{ said: 'o-1', why: 'draft' }, { said: 'a-1', why: 'access' }]); expect(g.typed()).toEqual([])
    // Theirs may not go in there any more by then: that keeps nobody else out.
    const h = await at('tmux', { screen: box('half') }, meanwhile(() => { browsers(h, false) })); browsers(h, true); h.lets.open(h.id, HELPER, 'd-1', second); h.session({ status: 'busy' }); await h.says('go on', { mode: 'queue' }); await h.owner('their own', { mode: 'queue' })
    h.session(); await h.reports('idle'); expect(h.held().map(({ said, why }) => [said, why])).toEqual([['o-1', 'access'], ['a-1', undefined]]); expect(h.typed()).toEqual([])
    // What was taken back meanwhile waits for nothing.
    half = 'half'; const k = await at('tmux', {}, meanwhile(() => { k.set({ screen: box(half += ' more') }); void k.recall('a-1', HELPER.id) })); k.opens(); k.session({ status: 'busy' }); await k.says('go on', { mode: 'queue' }); await k.owner('their own', { mode: 'queue' }); k.session(); k.set({ screen: box(half) })
    await k.reports('idle'); expect(k.held().map(({ said, why }) => [said, why])).toEqual([['o-1', 'draft']]); expect(k.notes().filter(note => note.do === 'held-why').map(note => note.request_id)).toEqual(['o-1'])
    // A window that cannot be looked at is so for each.
    const i = await at(); i.opens(); i.session({ status: 'busy' }); await i.says('go on', { mode: 'queue' }); await i.owner('their own', { mode: 'queue' }); i.session(); i.set({ screen: null }); await i.reports('idle'); expect(i.held().map(({ said, why }) => [said, why])).toEqual([['o-1', 'access'], ['a-1', 'access']])
    // What keeps out one that may go in while the session works is no reason for one that waits until that is over: each is noted once.
    half = 'half'; const j = await at('tmux', {}, meanwhile(() => { j.set({ screen: box(half += ' more', { foot: AT_WORK['claude-code'] }) }) })); j.opens(); j.session(asks()); expect(await j.says('go on')).toEqual(STEP); j.session({ status: 'busy' }); j.set({ screen: box(half, { foot: AT_WORK['claude-code'] }) }); expect(await j.owner('their own', { mode: 'queue' })).toEqual(WAITS)
    for (let n = 0; n < 3; n++) await j.reports('working'); expect(j.held().map(({ said, why }) => [said, why])).toEqual([['o-1', 'busy'], ['a-1', 'draft']]); expect(j.notes().filter(note => note.do === 'held-why').map(note => [note.request_id, note.why]).sort()).toEqual([['a-1', 'draft'], ['o-1', 'busy']])
  }, 20_000)

  it('are not too many because of those, nor are the words of one agent because of another\'s', async () => {
    const d = await at(); d.opens(); d.opens(OTHER); d.session({ status: 'busy' }); const all = Array.from({ length: 50 }, (_, n) => d.says(`word ${String(n)}`, { mode: 'queue' })); expect(await Promise.all(all)).toEqual(all.map(() => WAITS)); expect(await d.says('one more', { mode: 'queue' })).toEqual({ code: 'queue-full' })
    expect(await d.says('of another', { mode: 'queue', speaker: OTHER })).toEqual(WAITS); expect(await d.owner('their own', { mode: 'queue' })).toEqual(WAITS); expect(d.held()[0]).toMatchObject({ said: 'o-1' }); expect(d.held()).toHaveLength(50)
  }, 20_000)

  it('that they have put into Antigravity\'s own line for the end of the turn stay there when an agent speaks into the turn at hand; where none wait the agent\'s go into it', async () => {
    const SENDS = '\u001bm\r', works = async (next: string) => { const d = await at('tmux', { harness: 'antigravity', takes: 'later' }); d.opens(); d.log({ type: 'USER_INPUT', step_index: 1, content: 'sort the boxes' }); d.set({ next, screen: SCREENS.antigravity('', { foot: AT_WORK.antigravity, ...(next === '' ? {} : { waits: [next] }) }) }); return d }
    const none = await works(''); expect(await none.says('go on')).toEqual(STEP); expect(none.typed()).toEqual([`${pasted(whole('go on'))}\r`, SENDS])
    const some = await works('then the lids'); expect(await some.says('go on')).toEqual({ delivered: 'queued', until: 'turn' }); expect(some.typed()).toEqual([`${pasted(whole('go on'))}\r`])
    // Taken up as one row, what is whose can be read: the line where the agent's end stands between them.
    expect(await some.owner('do it')).toEqual(STEP); expect(some.typed().at(-1)).toBe(SENDS); expect(some.now().next).toBe(`then the lids\n${whole('go on')}\ndo it`)
  }, 30_000)
})
