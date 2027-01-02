// @vitest-environment node
/** The program at a machine that types the owner's words into the window of a session (`a2a-net user report --say`), at a made-up desk. */
import { createHash } from 'node:crypto'
import { chmodSync, appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { eventsPageOf, queuedOn, waitsOf, wordSteps } from '../../src/session-events-page.ts'
import { AT_WORK, BEGAN, CONSOLE, deskWith, SCREENS, SENDING, type Desk } from '../desk.ts'

// This desk supplies a fake osascript / fake powershell. Never open the host's real confirmation dialog.
let mockPlatform: NodeJS.Platform = 'darwin'
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => mockPlatform }))

afterEach(() => { mockPlatform = 'darwin'; vi.unstubAllEnvs(); vi.restoreAllMocks() })
const MINE = { mark: 'a'.repeat(64), name: 'Chrome · 10.0.0.1' }, OTHER = { mark: 'b'.repeat(64), name: 'Safari · 10.0.0.2' }
const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`, ASIDE = '\u0013'
/** The program at a desk where one browser has been let in already. */
async function at(first: Partial<Desk> = {}, more: object = {}) {
  const desk = deskWith(first), folder = join(desk.home, 'cli'), logged: string[] = [], file = (name: string): string => join(folder, name)
  vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder); writeFileSync(file('browsers.json'), JSON.stringify({ [MINE.mark]: { name: MINE.name, allowed: true, ...(first.by === 'console' ? { destinations: ['window'] } : {}), at: 1 } }))
  const code = await import('../../cli/say.mjs'), begin = (): ((asked: object) => Promise<object>) & { whose(session: string, place: number): { request_id: string } | undefined; numbered(session: string, waits: object[]): Array<{ request_id?: string }>; settle(rows: object[]): void; handed(session: string, word: object): () => void; boxGone(): boolean; flushHeld(rows: object[]): Promise<void>[]; heldQueued(session: string): Array<{ text: string }>; recallHeld(session: string, said: string): Promise<object> } => code.sayer(desk.home, folder, (text: string) => { logged.push(text) }, more)
  const bySomebody = () => wordSteps(desk.id.split(':')[0]!, desk.record, 0).steps.filter(step => step.person === true)
  let program = begin(), n = 0
  return {
    ...desk, ...code, file, logged, startAgain: () => { program = begin() },
    /** What a person said there, as its log has it, each with what the page shows beside it; and the numbers alone. */
    said: (session = desk.id) => bySomebody().map(({ text, place }) => [text, program.whose(session, place)]),
    numbers: () => bySomebody().map(({ place }) => program.whose(desk.id, place)?.request_id),
    waits: (session = desk.id) => program.numbered(session, waitsOf['claude-code']!(desk.record)).map(one => one.request_id),
    waiting: () => queuedOn(program.numbered(desk.id, waitsOf['claude-code']!(desk.record)) as never, { limit: 10, chars: 100 }).map(one => one.text),
    places: () => bySomebody().map(({ place }) => place), whose: (place: number) => program.whose(desk.id, place),
    /** The report with this session's row, or without one. */
    settle: (row?: object) => { program.settle(row === undefined ? [] : [{ id: 'claude-code:other', state: 'idle', mtimeMs: 0 }, { id: desk.id, ...row }]) },
    say: (text: string, more: object = {}) => program({ session: desk.id, text, request_id: `r-${String(++n)}`, browser: MINE, ...more }), stop: () => program.stop(desk.id),
    /** What waits here for its window, whether a box there has gone since this was last asked, and the report with which it goes in. */
    held: () => program.heldQueued(desk.id).map(({ text }) => text), boxGone: () => program.boxGone(), recall: (said: string) => program.recallHeld(desk.id, said), reports: async (state: string, more: object = {}) => { await Promise.all(program.flushHeld([{ id: desk.id, state, ...more }])) },
    notes: () => existsSync(file('said.jsonl')) ? readFileSync(file('said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>) : [],
  }
}
/** Once so many times something was typed. */
const typedInto = (d: { typed(): string[] }, times: number): Promise<void> => vi.waitFor(() => { expect(d.typed()).toHaveLength(times) }, 10_000)
/** The rows of Claude Code's log for words that somebody typed there: while it works, when it takes them up as the next turn, and at rest. */
const now = (): string => new Date().toISOString(), enqueued = (content: string): object => ({ type: 'queue-operation', operation: 'enqueue', content, timestamp: now() })
const taken = (content: string): object => ({ type: 'user', message: { content }, promptSource: 'queued', timestamp: now() }), byHand = (content: string): object => ({ type: 'user', message: { content }, promptSource: 'typed', timestamp: now() })
/** Time goes by quickly: what is waited for in vain does not hold up the case. */
const hurry = (step = 700): void => { let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now += step) }

it('words go in as text: their lines and tabs, and no character that a terminal takes for a key', async () => {
  const { plain, say, typed } = await at()
  expect(plain('  one\r\ntwo\rthree\t\u0000\u0003\u001b[201~\u001b[Afour\u007f\u009b5~  \n')).toBe('one\ntwo\nthree\t[201~[Afour5~')
  // What turns the direction of writing Claude Code takes out itself, and then waits for a second Enter; what joins the parts of one sign stays.
  expect(plain('a\u200eb\u200f \u061cc\u202a\u202b\u202c\u202d\u202e \u2066\u2067\u2068\u2069d \u{1f469}\u200d\u{1f33e} \u2764\ufe0f')).toBe('ab c d \u{1f469}\u200d\u{1f33e} \u2764\ufe0f')
  expect(await say('one\u001b[201~\rrm x\r')).toEqual({ delivered: 'steered' })
  expect(typed()).toEqual([`${pasted('one[201~')}\n${pasted('rm x')}\r`])
})

describe('words for a session go into its window as if typed there, with one Enter, and are told as taken', () => {
  it('at rest and at work, a long line to Claude Code in pieces that it takes for typed ones', async () => {
    const d = await at(), long = '😀'.repeat(450)
    expect(await d.say(`first\n\n${long}`)).toEqual({ delivered: 'steered' })
    expect(d.typed()).toEqual([`${pasted('first')}\n\n${[200, 200, 50].map(n => pasted('😀'.repeat(n))).join('')}\r`])
    // Without a space behind it the backslash would take the Enter for a line break.
    d.set({ takes: 'log' }); expect(await d.say('more \\')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.typed()[1]).toBe(`${pasted('more \\')} \r`)
    // Of signs that do not show it leaves some out when it writes the words down, and makes a letter and its mark one.
    const signs = 'done \u2714\ufe0f, cafe\u0301\u200b now'; expect(await d.say(signs)).toEqual({ delivered: 'queued', until: 'step' }); d.set({ takes: 'box once' }); expect(await d.say(signs)).toEqual({ delivered: 'queued', until: 'step' }); expect(d.typed().slice(2)).toEqual([`${pasted(signs)}\r`, `${pasted(signs)}\r`, '\r']); d.set({ screen: SCREENS['claude-code']() })
    // At times it writes down only that something waits, not what.
    d.set({ takes: 'noted' }); expect(await d.say('and more')).toEqual({ delivered: 'queued', until: 'step' })
  })
  it('to Antigravity\'s CLI as one piece; at work it writes them down later, and lists them over its box until then', async () => {
    const d = await at({ harness: 'antigravity' })
    expect(await d.say(`first\n${'x'.repeat(450)}`)).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted(`first\n${'x'.repeat(450)}`)}\r`])
    // Also when the same words wait there already.
    d.set({ takes: 'later' }); for (let n = 0; n < 2; n++) expect(await d.say('more\nand more')).toEqual({ delivered: 'queued', until: 'turn' })
    // Its box is found over what it lists as running beside the talk, and in a window as narrow as the lines it draws between turns.
    const beside = SCREENS.antigravity('', { beside: '  ● a helper\n  ● sleep 70 running' })
    for (const screen of [beside, beside.replace(/─{100}/g, '─'.repeat(60)), SCREENS.antigravity().replace(/─{100}/g, '─'.repeat(60))]) { d.set({ screen }); expect(await d.say('more')).toEqual({ delivered: 'queued', until: 'turn' }) }
    expect(d.typed()).toHaveLength(6)
  })
  it('into one window after the other, also when two sessions are spoken to at once', async () => {
    const d = await at({ takes: 'lost' }), at2 = join(d.home, '.claude', 'sessions'); hurry()
    writeFileSync(join(at2, '2.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(at2, '1.json'), 'utf8')) as object, sessionId: 'two', name: 'two' })); writeFileSync(join(dirname(d.record), 'two.jsonl'), '')
    const first = d.say('hello'), second = d.say('hi', { session: 'claude-code:two' })
    expect(await first).toEqual({ code: 'window', why: 'unsent' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`]); await second; expect(d.typed()).toHaveLength(2)
  })
  it('in a window of the Terminal in which somebody has scrolled up, or whose program has the screen to itself', async () => {
    for (const first of [{ seen: 'further up' }, { alone: true }]) { const d = await at(first); expect(await d.say('hello')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`]) }
  })
  it('in a pane of tmux, whatever its program is called', async () => {
    for (const harness of ['claude-code', 'antigravity'] as const) {
      const d = await at({ by: 'tmux', harness }); expect(await d.say('hello')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`]); expect(d.notes()[0]!.window).toBe('tmux ttys901')
    }
  })
})

describe('what stands half typed in the window', () => {
  it('is put aside by Claude Code, which brings it back by itself', async () => {
    for (const half of ['half a sen\n  tence', '\n  its first line is empty']) { const d = await at({ screen: SCREENS['claude-code'](half) }); expect(await d.say('hello')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${ASIDE}${pasted('hello')}\r`]) }
  })
  it.each<[string, Partial<Desk>, string?]>([
    ['in Antigravity\'s CLI', { harness: 'antigravity', screen: SCREENS.antigravity('half') }],
    ['also while something runs beside the talk', { harness: 'antigravity', screen: SCREENS.antigravity('half', { beside: '  ● a helper' }) }],
    ['where something has been put aside already', { screen: SCREENS['claude-code']('half', { above: '◐ medium · /effort · draft stashed' }) }],
    ['where it is a command', { screen: SCREENS['claude-code']('/compact and') }],
    ['where the key means something else', { screen: SCREENS['claude-code']('half') }, '{ "bindings": [{ "bindings": { "ctrl+s": "chat:stop" } }] }'],
  ])('stays as it is %s: nothing is typed', async (_where, first, keys) => {
    const d = await at(first); if (keys !== undefined) writeFileSync(join(d.home, '.claude', 'keybindings.json'), keys)
    expect(await d.say('hello')).toEqual({ code: 'window', why: 'draft' }); expect(d.typed()).toEqual([])
  })
  it('is not there when only helpers of the session are listed under the box', async () => {
    const d = await at({ screen: SCREENS['claude-code']('', { foot: '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ↓ to manage\n\n  ⏺ main\n  ◯ helper  a task' }) }); expect(await d.say('hello')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`])
  })
  it('is not there when the box only gives a hint', async () => {
    for (const hint of ['Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', 'Plan mode: research & pl...']) { const d = await at({ harness: 'antigravity', screen: SCREENS.antigravity(hint) }); expect(await d.say('hello')).toEqual({ delivered: 'steered' }) }
    for (const hint of ['Try "fix typecheck errors"', 'Press up to edit queued messages']) { const d = await at({ screen: SCREENS['claude-code'](hint) }); expect(await d.say('hello')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`]) }
  })
})

describe('nothing is typed, and the same request may come again,', () => {
  const asks = `${'─'.repeat(60)}\n> earlier\n\n  an answer\n${'─'.repeat(100)}\nRed or blue?\n> 1. red\n  2. blue\n↑/↓ Navigate · enter Select · esc Skip\n`
  const FOOT = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ↓ to manage', list = '  ⏵⏵ bypass permissions · enter to return · space to reply · ctrl+x to remove · ? for shortcuts'
  it.each<[string, Partial<Desk>, object, string]>([
    ['where another program is in front of the window', { front: 7 }, {}, 'closed'],
    ['where the process is in another window by now', { moved: 'ttys902' }, {}, 'closed'],
    ['where the window shows a shell', { screen: 'user@mac ~ % ' }, {}, 'view'],
    ['where commands for a shell are typed', { screen: SCREENS['claude-code']().replace('❯\u00a0', '!\u00a0') }, {}, 'view'],
    ['where a list lies over the box', { screen: `${SCREENS['claude-code']()}${'  more\n'.repeat(12)}` }, {}, 'view'],
    ['where a page with a frame of its own is open under it', { screen: `${SCREENS['claude-code']().trimEnd()}\n  a page\n${'─'.repeat(100)}\n  its keys\n` }, {}, 'view'],
    ['where Claude Code lists its sessions', { screen: SCREENS['claude-code']('describe a task for a new session', { foot: list }) }, {}, 'view'],
    ['where something is typed there', { screen: SCREENS['claude-code']('abc', { foot: '  ⏵⏵ bypass permissions · enter to create · esc twice to clear · ctrl+f to find' }) }, {}, 'view'],
    ['where the window went over to another session from there', {}, { parkedJobId: 'job' }, 'window'],
    ['where it shows what a helper of the session does', { screen: SCREENS['claude-code']('Message @helper…', { foot: `${FOOT}\n\n  ◯ main\n  ⏺ helper  a task` }) }, {}, 'view'],
    ['where a list of choices has a frame like it', { screen: SCREENS['claude-code']('1. one', { foot: '  Enter to confirm · Esc to cancel' }) }, {}, 'view'],
    ['where one of them is pointed at', { screen: SCREENS['claude-code']('', { foot: '  ↑/↓ to select\n\n❯ ⏺ main\n  ◯ helper  a task' }) }, {}, 'view'],
    ['where Antigravity\'s CLI asks something', { harness: 'antigravity', screen: asks }, {}, 'view'],
    ['where it does in a narrow window', { harness: 'antigravity', screen: asks.replace(/─{100}/, '─'.repeat(60)) }, {}, 'view'],
    ['where one of its pages is open under its box', { harness: 'antigravity', screen: SCREENS.antigravity('', { foot: 'Tasks\n  No background tasks.\nKeyboard: ↑/↓ Navigate  k Kill Task\n       Gemini Neon · high' }) }, {}, 'view'],
    ['where a line of what runs beside the talk is pointed at', { harness: 'antigravity', screen: SCREENS.antigravity('', { beside: '> ● a helper\n  ● sleep 70 running' }) }, {}, 'view'],
    ['where it is the second line', { harness: 'antigravity', screen: SCREENS.antigravity('', { beside: '  ● a helper\n> ● sleep 70 running' }) }, {}, 'view'],
    ['where Claude Code asks something', {}, { status: 'waiting' }, 'dialog'],
    ['where the session has ended', {}, { pid: 99_999_999 }, 'exited'],
    ['where the window has another session now', {}, { sessionId: 'two' }, 'closed'],
    ['where the session runs in no window of this machine', { by: 'sshd' }, {}, 'window'],
    ['where macOS does not let the Terminal be controlled', { allowed: false }, {}, 'access'],
  ])('%s', async (_where, first, session, why) => {
    const d = await at(first); if (Object.keys(session).length > 0) d.session(session)
    expect(await d.say('hello', { request_id: 'one' })).toEqual({ code: 'window', why }); expect(d.typed()).toEqual([]); expect(d.notes().at(-1)).toMatchObject({ request_id: 'one', typed: false, why })
    d.session(); d.set({ by: 'Terminal', front: process.pid, moved: '', screen: SCREENS[first.harness ?? 'claude-code'](), allowed: true })
    expect(await d.say('hello', { request_id: 'one' })).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`])
  })
  it('while the Terminal gives no answer: one question to it stays open, nobody waits for it a second time, and once it is answered they go in', async () => {
    const d = await at({ allowed: 'asked' }), say = () => d.say('hello', { request_id: 'one' }), no = { code: 'window', why: 'access' }
    expect(await say()).toEqual(no); const from = performance.now(); expect(await Promise.all([say(), d.say('more')])).toEqual([no, no]); expect(performance.now() - from).toBeLessThan(4_000)
    expect(d.questions()).toHaveLength(1); expect(d.typed()).toEqual([]); expect(d.logged).toEqual([expect.stringContaining('the Terminal gives no answer')])
    d.set({ allowed: true }); await vi.waitFor(async () => { expect(await say()).toEqual({ delivered: 'steered' }) }, 10_000); expect(d.typed()).toEqual([`${pasted('hello')}\r`]); expect(d.logged.slice(1)).toEqual(['the Terminal answers again'])
  }, 30_000)
  it('and when the answer is that this program may not, the log says so after all', async () => {
    const d = await at({ allowed: 'asked' }), no = { code: 'window', why: 'access' }; expect(await d.say('hello')).toEqual(no); d.set({ allowed: false })
    await vi.waitFor(() => { expect(d.logged).toEqual([expect.stringContaining('the Terminal gives no answer'), expect.stringContaining('macOS has not let this program control the Terminal')]) }, 5_000)
    expect(await d.say('hello again')).toEqual(no); expect(d.logged).toHaveLength(2); expect(d.typed()).toEqual([])
  }, 20_000)
  it.each<[string, object, object]>([
    ['went to work', { status: 'busy' }, { delivered: 'queued', until: 'step' }], ['ended', { pid: 99_999_999 }, { code: 'window', why: 'exited' }],
  ])('as the session stands when the Terminal has answered, not as it stood before: it %s meanwhile', async (_what, session, wanted) => {
    const d = await at({ allowed: 'asked', takes: 'log' }), told = d.say('hello'); await vi.waitFor(() => { expect(d.questions()).toHaveLength(1) }, 5_000)
    d.session(session); d.set({ allowed: true }); expect(await told).toEqual(wanted); expect(d.typed()).toHaveLength('code' in wanted ? 0 : 1)
  })
  it('when they begin as a command does, or nothing of them is left', async () => {
    const d = await at(); for (const words of ['/clear', ' !rm x', '\u001b/exit']) expect(await d.say(words)).toEqual({ code: 'command' })
    expect(await d.say(' \u0007 ')).toEqual({ code: 'text' }); expect(await d.say('see /tmp and !x')).toEqual({ delivered: 'steered' }); expect(d.typed()).toHaveLength(1)
  })
})

describe('under one number words are typed once', () => {
  it('and whoever asks again hears what came of it, also after the program was started again', async () => {
    const d = await at(), ask = () => d.say('hello', { request_id: 'one' })
    expect([await ask(), await ask()]).toEqual([{ delivered: 'steered' }, { delivered: 'steered', replayed: true }]); d.startAgain(); expect(await ask()).toEqual({ delivered: 'steered', replayed: true })
    expect([await d.say('other', { request_id: 'one' }), await d.say('hello', { request_id: 'one', session: 'claude-code:two' })]).toEqual([{ code: 'request-id-conflict' }, { code: 'request-id-conflict' }]); expect(d.typed()).toHaveLength(1)
  })
  it('also when its records could not be read afterwards: then, too, it does not know', async () => {
    const d = await at({ takes: 'lost' }), log = join(d.home, '.claude', 'projects', '-work', 'one.jsonl'), told = expect(d.say('hello', { request_id: 'one' })).rejects.toThrow('EISDIR'); await typedInto(d, 1); rmSync(log); mkdirSync(log)
    await told; expect(await d.say('hello', { request_id: 'one' })).toEqual({ replayed: true }); expect(d.typed()).toHaveLength(1)
  })
  it('but may come again, also after the program was started again, when they were not', async () => {
    const d = await at({ screen: SCREENS['claude-code']('/compact and') }), ask = () => d.say('hello', { request_id: 'one' })
    expect(await ask()).toEqual({ code: 'window', why: 'draft' }); d.startAgain(); d.set({ screen: SCREENS['claude-code']() }); expect(await ask()).toEqual({ delivered: 'steered' })
  })
  it('also when the program was cut off while it typed: then it does not know what came of it', async () => {
    const d = await at(); await d.say('hello', { request_id: 'one' })
    writeFileSync(d.file('said.jsonl'), `${readFileSync(d.file('said.jsonl'), 'utf8').split('\n')[0]!}\n`); d.startAgain()
    expect(await d.say('hello', { request_id: 'one' })).toEqual({ replayed: true }); expect(d.typed()).toHaveLength(1)
  })
})

describe('words that were typed', () => {
  it('get a second Enter when they still stand in the box', async () => { const d = await at({ takes: 'box once' }); hurry(); expect(await d.say('hello')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('hello')}\r`, '\r']) })
  it.each<[string, Desk['takes'], number]>([['still stand there after it', 'box', 2], ['are nowhere to be seen', 'lost', 1]])('are told as not taken when they %s', async (_how, takes, times) => {
    const d = await at({ takes }); hurry(); expect(await d.say('hello', { request_id: 'one' })).toEqual({ code: 'window', why: 'unsent' }); expect(d.typed()).toHaveLength(times)
    expect(await d.say('hello', { request_id: 'one' })).toEqual({ code: 'window', why: 'unsent', replayed: true }); expect(d.typed()).toHaveLength(times)
  })
  it('are not taken for those that wait while they still stand in the box, whatever else is written down as waiting', async () => { const d = await at({ takes: 'box noted' }); d.session({ status: 'busy' }); hurry(); expect(await d.say('hello')).toEqual({ code: 'window', why: 'unsent' }) })
  it('are looked for in the box only when the window has had the time to show them there', async () => {
    const d = await at({ takes: 'noted' }); d.session({ status: 'busy' }); const told = d.say('more'); await typedInto(d, 1); await new Promise(go => { setTimeout(go, 400) }); d.set({ takes: 'box once', stands: 'more', screen: SCREENS['claude-code']('more') })
    expect(await told).toEqual({ delivered: 'queued', until: 'step' }); expect(d.typed()).toEqual([`${pasted('more')}\r`, '\r'])
  }, 15_000)
  it('are told as not taken by one at work when only its state was written anew: that comes with other things too', async () => {
    const d = await at({ takes: 'lost' }); d.session({ status: 'busy' }); hurry(); const told = d.say('more'); await typedInto(d, 1); d.session({ status: 'busy', statusUpdatedAt: Date.now() }); expect(await told).toEqual({ code: 'window', why: 'unsent' })
  })
  it('are waited for where a session is slow to begin', async () => {
    const d = await at({ takes: 'lost' }), told = d.say('hello'); await typedInto(d, 1); setTimeout(() => { d.session({ status: 'busy', statusUpdatedAt: Date.now() }) }, 3_500)
    expect(await told).toEqual({ delivered: 'steered' }); expect(d.typed()).toHaveLength(1)
  }, 15_000)
  it('are told as waiting in Antigravity\'s CLI only when its list has them: an empty box says nothing, and neither does what waited before', async () => {
    const d = await at({ harness: 'antigravity' }); await d.say('first'); hurry(1_500)
    for (const lost of [{ takes: 'lost' }, { breaks: 'before' }, { breaks: 'before', by: 'tmux' }] as const) for (const waits of [[], ['more']]) {
      d.set({ by: 'Terminal', takes: 'later', breaks: false, ...lost, screen: SCREENS.antigravity('', { waits }) }); expect(await d.say('more')).toEqual({ code: 'window', why: 'unsent' })
    }
  }, 60_000)
  it.each<[string, string[], object]>([['they wait there now', ['more'], { delivered: 'queued', until: 'turn' }], ['nothing waits there now', [], { code: 'window', why: 'unsent' }]])('are told by that list also when what waited before was taken up in the meantime: %s', async (_how, waits, told) => {
    const d = await at({ harness: 'antigravity' }); await d.say('first'); d.set({ takes: 'lost', screen: SCREENS.antigravity('', { waits: ['earlier'] }) })
    const said = d.say('more'); await typedInto(d, 2); d.set({ screen: SCREENS.antigravity('', { waits }) }); hurry(); expect(await said).toEqual(told)
  }, 15_000)
  it('are looked for by themselves when the typing went wrong: that the session is at work then, or that something waits, does not say that they arrived', async () => {
    const d = await at({ breaks: 'before' }); d.session({ status: 'busy' }); hurry(); const said = d.say('more'); await vi.waitFor(() => { expect(d.notes()).toHaveLength(1) }, 10_000)
    d.log({ type: 'queue-operation', operation: 'enqueue' }); d.session({ status: 'busy', statusUpdatedAt: Date.now() }); expect(await said).toEqual({ code: 'window', why: 'unsent' })
  })
  it('are looked for in the session\'s own records when the typing itself went wrong', async () => { const d = await at({ breaks: 'after' }); expect(await d.say('a secret plan')).toEqual({ delivered: 'steered' }); expect(d.logged).toEqual([expect.stringContaining('something went wrong')]); expect(d.logged[0]).not.toContain('secret') })
  it('are known again on the page as the owner\'s, also after the program was started again; what came another way is not', async () => {
    const d = await at(), speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' }; d.log(byHand('one\ntwo')); expect(await d.say('one\r\ntwo ', { speaker })).toEqual({ delivered: 'steered' }); d.log(byHand('two'))
    d.session(); expect(await d.say('from a home that does not say who')).toEqual({ delivered: 'steered' }); expect(await d.say('/clear')).toEqual({ code: 'command' }); d.log(byHand('/clear'))
    const all = [['one\ntwo', undefined], ['one\ntwo', { speaker, request_id: 'r-1' }], ['two', undefined], ['from a home that does not say who', { speaker: { kind: 'owner', id: 'owner', name: 'owner' }, request_id: 'r-2' }], ['/clear', undefined]]
    expect(d.said()).toStrictEqual(all); d.startAgain(); expect(d.said()).toStrictEqual(all); expect(d.said('claude-code:other').every(([, who]) => who === undefined)).toBe(true); expect(d.notes()[0]).toMatchObject({ speaker })
  })
  it('each by its own number when the same is said again once it was taken up, while it waits and after that, also after the program was started again', async () => {
    const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); d.log(enqueued('go on')); d.log(taken('go on'))
    for (let n = 1; n < 4; n++) { expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); if (n !== 2) expect(d.waits()).toEqual([`r-${String(n)}`]); d.log(taken('go on')) }
    // Nobody had the page open while the last came: it is asked for first.
    expect(d.waits('claude-code:other')).toEqual([]); expect(d.whose(d.places().at(-1)!)?.request_id).toBe('r-3'); const all = [undefined, 'r-1', 'r-2', 'r-3']; expect(d.numbers()).toEqual(all); expect(d.waits()).toEqual([]); d.startAgain(); expect(d.numbers()).toEqual(all)
  }, 20_000)
  it('and none while the same words are on their way more than once, from the page or by hand: nobody can tell which is which', async () => {
    const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual(['r-1']); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual([undefined, undefined])
    for (let n = 0; n < 2; n++) d.log(taken('go on')); d.log(enqueued('and on')); expect(await d.say('and on')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual([undefined, undefined]); for (let n = 0; n < 2; n++) d.log(taken('and on')); expect(d.numbers()).toEqual([undefined, undefined, undefined, undefined])
    expect(await d.say('and then')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual(['r-4']); d.log(enqueued('and then')); expect(d.waits()).toEqual([undefined, undefined])
  }, 15_000)
  it('and none when they went back into its box, or were taken out of its line and never written down, and somebody says them again', async () => {
    for (const operation of ['popAll', 'remove']) for (const again of [[enqueued('go on'), taken('go on')], [byHand('go on')]]) {
      const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual(['r-1'])
      d.log({ type: 'queue-operation', operation, content: 'go on', timestamp: now() }); for (const row of again) d.log(row); expect(d.numbers()).toEqual([undefined]); expect(d.notes()).toHaveLength(2)
    }
  }, 20_000)
  it('and none where its log writes down only that something waits, as it does at times', async () => {
    const d = await at({ takes: 'noted' }); d.session({ status: 'busy' }); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual([]); d.log(taken('go on')); expect(d.numbers()).toEqual([undefined])
  }, 15_000)
  it('also behind other words that wait there', async () => { const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); d.log(enqueued('the lids')); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); expect(d.waits()).toEqual([undefined, 'r-1']); for (const one of ['the lids', 'go on']) d.log(taken(one)); expect(d.numbers()).toEqual([undefined, 'r-1']) })
  it('also where they came in the moment it began to work, and at rest whatever its log says still waits: that is what nobody took up when its program ended', async () => {
    const d = await at({ takes: 'log' }); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); d.session({ status: 'busy' }); expect(d.waits()).toEqual(['r-1']); d.log(taken('go on')); expect(d.numbers()).toEqual(['r-1'])
    for (const [ago, number] of [[0, undefined], [60_000, 'r-3']] as const) { rmSync(d.record); d.log({ ...enqueued('then on'), timestamp: new Date(Date.now() - ago).toISOString() }); d.startAgain(); d.session(); d.set({ takes: 'works' }); expect(await d.say('then on')).toEqual({ delivered: 'steered' }); expect(d.numbers()).toEqual([number]) }
  }, 20_000)
  it('in a session that this program holds by what it hands over, one after the other, whatever failed or waits', async () => {
    const d = await at(), say = async (_session: string, _text: string, { request_id }: { request_id: string }): Promise<string> => { if (request_id === 'r-1') throw new Error('gone'); return 'waits' }; let held = [{ id: d.id }]
    const program = d.sayer(d.home, d.file(''), () => {}, { letIn: () => undefined, acp: () => ({ list: () => held, logOf: () => d.record, waiting: () => [], say }) }), numbers = (): unknown[] => d.places().map(place => program.whose(d.id, place)?.request_id)
    expect(await Promise.all(['r-1', 'r-2', 'r-3', 'r-4'].map(async request_id => program({ session: d.id, text: 'go on', request_id, browser: MINE })))).toEqual([{ code: 'failed' }, { delivered: 'queued', until: 'turn' }, { delivered: 'queued', until: 'turn' }, { delivered: 'queued', until: 'turn' }])
    for (const request_id of ['r-2', 'r-3']) { const over = program.handed(d.id, { text: 'go on', request_id }); d.log({ type: 'queue-operation', operation: 'enqueue' }); d.log({ ...byHand('go on'), promptSource: 'sdk' }); over(); expect(d.notes().at(-1)).toEqual(expect.objectContaining({ request_id, place: expect.any(Number) })) }; expect(numbers()).toEqual(['r-2', 'r-3'])
    // Its session answers without it, and somebody says the same in a window.
    program.handed(d.id, { text: 'go on', request_id: 'r-4' })(); d.log(byHand('go on')); expect(numbers()).toEqual(['r-2', 'r-3', undefined])
    // Once that has answered, what comes into the line without its words is somebody's, and may be any: those of a moment ago, and those that are typed there next, when a window has the session.
    held = []; d.session({ status: 'busy' }); d.set({ takes: 'log' }); d.log({ type: 'queue-operation', operation: 'enqueue' }); expect(await program({ session: d.id, text: 'and on', request_id: 'r-5', browser: MINE })).toEqual({ delivered: 'queued', until: 'step' }); d.log(taken('and on')); expect(numbers()).toEqual(Array(4).fill(undefined))
  })
  it('also when tabs in them became spaces', async () => { const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); await d.say('one\ttwo'); expect(d.waits()).toEqual(['r-1']); d.log(taken('one two')); d.log(taken('one    two')); expect(d.numbers()).toEqual([undefined, 'r-1']) })
  it('and not by longer words that begin or end with them', async () => { const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); await d.say('go on'); d.log(taken('go one\ngo on, please')); d.log(taken('go on')); expect(d.numbers()).toEqual([undefined, 'r-1']) })
  it('and behind none that were not typed', async () => { const d = await at({ moved: 'ttys902' }); expect(await d.say('go on')).toEqual({ code: 'window', why: 'closed' }); d.set({ moved: '' }); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); expect(d.numbers()).toEqual(['r-2']) })
  it('and none of several that were taken up as one, nor any that came later', async () => {
    const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); expect(await d.say('go on\nand on')).toEqual({ delivered: 'queued', until: 'step' }); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' })
    d.log({ ...taken('and the lids\ngo on\nand on'), mergedSendUuids: ['a'] }); for (const words of ['go on', 'go on\nand on']) d.log(byHand(words)); expect(d.numbers().filter(Boolean)).toEqual([])
  }, 15_000)
  it('nor behind others in Antigravity\'s CLI, which takes up all that waits as one', async () => {
    const d = await at({ harness: 'antigravity' }), row = (content: string): void => { d.log({ type: 'USER_INPUT', step_index: 1, content }) }; expect(await d.say('first')).toEqual({ delivered: 'steered' })
    d.set({ takes: 'later' }); expect(await d.say('more')).toEqual({ delivered: 'queued', until: 'turn' }); row('more'); expect(d.numbers()).toEqual(['r-1', 'r-2'])
    d.set({ screen: SCREENS.antigravity('', { waits: ['earlier'] }) }); expect(await d.say('and on')).toEqual({ delivered: 'queued', until: 'turn' }); row('and on'); expect(d.numbers()).toEqual(['r-1', 'r-2', undefined])
  }, 15_000)
  it('and none, nor the same words after them, when nobody saw them arrive: they may come late', async () => {
    const d = await at({ takes: 'lost' }); hurry(); expect(await d.say('go on')).toEqual({ code: 'window', why: 'unsent' }); d.set({ takes: 'works' }); expect(await d.say('go on')).toEqual({ delivered: 'steered' })
    d.set({ takes: 'log' }); expect(await d.say('go on')).toEqual({ delivered: 'queued', until: 'step' }); expect([d.numbers(), d.waits()]).toEqual([[undefined], [undefined]]); for (let n = 0; n < 2; n++) d.log(taken('go on')); expect(d.numbers()).toEqual([undefined, undefined, undefined])
    d.settle({ state: 'idle', mtimeMs: 0 }); d.session(); d.set({ takes: 'works' }); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); expect(d.numbers()).toEqual([undefined, undefined, undefined, 'r-4'])
    d.set({ takes: 'lost' }); expect(await d.say('and on')).toEqual({ code: 'window', why: 'unsent' }); d.log(byHand('and on')); expect(d.numbers().at(-1)).toBeUndefined()
  }, 15_000)
  it('nor when their records could not be read then; what is said after that has its own again', async () => {
    const d = await at({ takes: 'lost' }), told = expect(d.say('go on')).rejects.toThrow('EISDIR'); await typedInto(d, 1); rmSync(d.record); mkdirSync(d.record); await told
    rmSync(d.record, { recursive: true }); writeFileSync(d.record, ''); d.log(byHand('go on')); expect(d.numbers()).toEqual([undefined]); d.set({ takes: 'works' }); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); expect(d.numbers()).toEqual([undefined, 'r-2'])
  }, 15_000)
  it('are looked for with each report until the session has been at rest for a while: nothing waits there then', async () => {
    const d = await at({ takes: 'log' }), rows: Array<[object | undefined, boolean]> = [[{ state: 'working', mtimeMs: 0 }, true], [{ state: 'stopped', why: 'dialog', mtimeMs: 0 }, true], [{ state: 'idle', mtimeMs: Date.now() - 15_000 }, true], [{ state: 'idle', queued: 1, mtimeMs: 0 }, true], [undefined, true], [{ state: 'idle', mtimeMs: 0 }, false]]
    d.session({ status: 'busy' }); for (const [n, [row]] of rows.entries()) { expect(await d.say(`go on ${String(n)}`)).toEqual({ delivered: 'queued', until: 'step' }); d.settle(row); d.log(taken(`go on ${String(n)}`)); d.settle({ state: 'working' }) }
    expect(d.notes().filter(note => note.place !== undefined).map(note => note.request_id)).toEqual(rows.flatMap(([, found], n) => found ? [`r-${String(n + 1)}`] : [])); expect(d.numbers()).toEqual(rows.map(([, found], n) => found ? `r-${String(n + 1)}` : undefined))
  }, 30_000)
  it('also while they are still being typed, when their records cannot be read for a while, and when no note can be taken of it', async () => {
    const d = await at({ takes: 'lost' }), said = d.say('go on'); await typedInto(d, 1); d.settle({ state: 'idle', mtimeMs: 0 }); d.log(byHand('go on')); expect(await said).toEqual({ delivered: 'steered' }); expect(d.numbers()).toEqual(['r-1'])
    d.log(byHand('and on')); d.session({ status: 'busy' }); d.set({ takes: 'log' }); for (const words of ['and on', 'and more']) expect(await d.say(words)).toEqual({ delivered: 'queued', until: 'step' }); d.log(byHand('and then')); chmodSync(d.record, 0); d.settle({ state: 'working' }); chmodSync(d.record, 0o600)
    rmSync(d.file('said.jsonl')); mkdirSync(d.file('said.jsonl')); for (const words of ['and on', 'and more']) d.log(taken(words)); expect(d.numbers()).toEqual(['r-1', undefined, undefined, 'r-2', 'r-3'])
  }, 15_000)
  it('not when they came up only after the program was started again', async () => { const d = await at({ takes: 'log' }); d.session({ status: 'busy' }); await d.say('go on'); d.startAgain(); d.log(taken('go on')); expect([d.numbers(), d.waits()]).toEqual([[undefined], []]) })
  it('say after them where their pictures lie, which are kept for this user alone, and are known on the page with that', async () => {
    const data = Buffer.from('89504e470d0a1a0a01', 'hex'), sha256 = createHash('sha256').update(data).digest('hex'), d = await at({}, { fetchImage: async () => ({ ok: true, data }) })
    expect(await d.say('look', { images: [{ image: sha256.slice(0, 32), type: 'image/png', bytes: data.length, sha256 }] })).toEqual({ delivered: 'steered' })
    const [name] = readdirSync(d.file('pictures')), path = d.file(`pictures/${name!}`), typed = `look\n\n（随这句话来的图，请先打开看：${path}）`; expect(d.typed()).toEqual([`${d.inPieces(typed)}\r`]); expect(readFileSync(path)).toEqual(data); expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(d.numbers()).toEqual(['r-1']); expect(d.notes()[0]).toMatchObject({ characters: 4, images: [{ bytes: data.length, sha256 }] }); expect(JSON.stringify(d.notes())).not.toContain('pictures')
  })
  it('leave two lines: when, from which browser, into which window, how many characters, what came of it, and none of the words', async () => {
    const d = await at(); await d.say('a secret plan', { request_id: 'one' })
    const line = { at: expect.any(String), request_id: 'one', session: 'claude-code:one', browser: { name: MINE.name, mark: 'aaaaaaaa' }, characters: 13, words: expect.stringMatching(/^[0-9a-f]{64}$/), window: 'Terminal ttys901', typed: true, out: { at: expect.any(Number), logFrom: 0, words: expect.stringMatching(/^[0-9a-f]{64}$/) } }
    expect(d.notes()).toEqual([line, { ...line, delivered: 'steered', place: 0 }]); expect(readFileSync(d.file('said.jsonl'), 'utf8')).not.toContain('secret'); expect(statSync(d.file('said.jsonl')).mode & 0o777).toBe(0o600)
  })
})

describe('while a session works', () => {
  const STOP = '\u001b[27u\r', SENDS = '\u001bm\r', not = (why: string): object => ({ ok: false, code: 'window', why }), claude = (more: object = {}, box = ''): string => SCREENS['claude-code'](box, more)
  /** Its records and its window say so. */
  const working = async (first: Partial<Desk> = {}, more: object = {}) => {
    const harness = first.harness ?? 'claude-code', d = await at({ screen: SCREENS[harness]('', { foot: AT_WORK[harness] }), ...first }, more)
    if (harness === 'claude-code') d.session({ status: 'busy' }); else d.log({ type: 'USER_INPUT', step_index: 1, content: 'sort the boxes' })
    const { HARNESSES } = await import('../../cli/report.mjs')
    return { ...d, state: (): string => HARNESSES[harness].sessions(d.home).find((row: { id: string }) => row.id === d.id).state }
  }

  it.each(['claude-code', 'antigravity'] as const)('one press of Escape in its window ends the turn of %s, and that is told once its records say so', async harness => {
    for (const by of ['Terminal', 'tmux'] as const) {
      const d = await working({ harness, by }); expect(await d.stop()).toEqual({ ok: true, stopped: true, command: 'ended' }); expect(d.typed()).toEqual([STOP])
      expect(d.notes()).toEqual([{ at: expect.any(String), do: 'stop', session: d.id, window: `${by} ttys901` }])
      // At rest the same keys would send what stands half typed.
      d.set({ screen: SCREENS[harness]('half') }); expect(await d.stop()).toEqual({ ok: true, stopped: false }); expect(d.typed()).toHaveLength(1); expect(await d.say('go on')).toEqual(harness === 'antigravity' ? { code: 'window', why: 'draft' } : { delivered: 'steered' })
    }
  })
  it('what stands half typed is put aside first, and where that cannot be nothing is pressed', async () => {
    const d = await working({ screen: claude({ foot: AT_WORK['claude-code'] }, 'half') }); expect(await d.stop()).toMatchObject({ stopped: true }); expect(d.typed()).toEqual([`${ASIDE}${STOP}`])
    const agy = await working({ harness: 'antigravity', screen: SCREENS.antigravity('half', { foot: AT_WORK.antigravity }) }); expect(await agy.stop()).toEqual(not('draft')); expect(agy.typed()).toEqual([])
  })
  it.each<[string, Partial<Desk>, object, object]>([
    ['its window shows it at rest', { screen: claude({ above: '\n✻ Brewed for 3s · done 11:03 · 1 shell still running' }) }, {}, { ok: true, stopped: false }],
    ['only helpers of it still run', { screen: claude({ above: '\n✻ Waiting for 1 background agent to finish' }) }, {}, { ok: true, stopped: false, why: 'helpers' }],
    ['its window shows nothing of a turn', { screen: claude() }, {}, not('view')],
    ['something else lies over its box', { screen: `${claude({ foot: AT_WORK['claude-code'] })}${'  more\n'.repeat(12)}` }, {}, not('view')],
    ['it asks something', {}, { status: 'waiting' }, not('dialog')],
    ['it has ended', {}, { pid: 99_999_999 }, not('exited')],
    ['it runs in no window of this machine', { by: 'sshd' }, {}, not('window')],
    ['macOS does not let the Terminal be controlled', { allowed: false }, {}, not('access')],
  ])('nothing is pressed where %s', async (_where, first, session, told) => {
    const d = await working(first); if (Object.keys(session).length > 0) d.session(session); expect(await d.stop()).toEqual(told); expect(d.typed()).toEqual([]); expect(d.notes()).toEqual([])
  })
  it('nor where typing is not switched on', async () => { const d = await working({}, { says: false }); expect(await d.stop()).toEqual(not('off')); expect(d.typed()).toEqual([]) })
  it('of a turn that was ended in the middle of its words, or before there were any, no command is told', async () => {
    for (const first of [{ stops: 'words' }, { stops: 'turn' }, { stops: 'turn', harness: 'antigravity' }] as const) { const d = await working(first); expect(await d.stop(), JSON.stringify(first)).toEqual({ ok: true, stopped: true }); expect(d.state()).toBe('idle') }
  })
  it('what its log says of the end is waited for a moment when its state says so first', async () => {
    const d = await working({ stops: 'lost' }), over = d.stop(); await vi.waitFor(() => { expect(d.typed()).toEqual([STOP]) }, { timeout: 10_000, interval: 50 })
    d.session({ statusUpdatedAt: Date.now() }); await new Promise(go => { setTimeout(go, 400) }); d.log({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }); expect(await over).toEqual({ ok: true, stopped: true, command: 'ended' })
  }, 20_000)
  it('asked for twice at once it is pressed once: the second finds the session at rest', async () => {
    const d = await working(); expect(await Promise.all([d.stop(), d.stop()])).toEqual([{ ok: true, stopped: true, command: 'ended' }, { ok: true, stopped: false }]); expect(d.typed()).toEqual([STOP])
  })
  it('words that waited and are not taken up are not told as begun, nor what somebody says there since', async () => {
    const d = await working(), ended = { ok: true, stopped: true, command: 'ended' }; d.log(enqueued('and on')); hurry(); expect(await d.stop()).toEqual(ended)
    for (const harness of ['claude-code', 'antigravity'] as const) { const other = await working({ harness, next: 'something new' }); expect(await other.stop()).toEqual(ended); expect(other.state()).toBe('working') }
  })
  it.each([['claude-code', 'command', 'waited'], ['antigravity', 'command', 'waited'], ['antigravity', 'turn', 'waited'], ['antigravity', 'command', 'was on its way']] as const)('what stood in line in %s is taken up by itself once the turn is ended (%s; it %s), and that is told too', async (harness, stops, how) => {
    const waits = SCREENS.antigravity('', { waits: ['and on'], foot: AT_WORK.antigravity }), screen = how === 'waited' ? waits : waits.replace(' (alt+m to send immediately)', `\n${SENDING}`)
    const d = await working({ harness, stops, next: 'and on', ...(harness === 'antigravity' ? { screen } : {}) }); if (harness === 'claude-code') d.log(enqueued('and on'))
    expect(await d.stop()).toEqual({ ok: true, stopped: true, ...(stops === 'command' ? { command: 'ended' } : {}), resumed: true }); expect(d.typed()).toEqual([STOP]); expect(d.state()).toBe('working')
  })
  it('a turn that goes on all the same is told as not seen to end, and nothing is pressed a second time', async () => {
    for (const harness of ['claude-code', 'antigravity'] as const) { const d = await working({ harness, stops: 'lost' }); hurry(); expect(await d.stop()).toEqual({ ok: false, code: 'stop-unconfirmed' }); expect(d.typed()).toEqual([STOP]) }
  }, 20_000)
  it('a key that may have been pressed although the pressing went wrong is looked for all the same', async () => {
    const d = await working({ breaks: 'after' }); expect(await d.stop()).toEqual({ ok: true, stopped: true, command: 'ended' }); expect(d.logged).toEqual([expect.stringContaining('the key to stop claude-code:one went wrong')])
  })
  it('a turn that Antigravity\'s CLI wrote nothing down of is over on the list as well, until something new stands in its log', async () => {
    const d = await working({ harness: 'antigravity', stops: 'turn' }); expect(d.state()).toBe('working'); await d.stop(); expect(d.state()).toBe('idle'); d.log({ type: 'USER_INPUT', step_index: 2, content: 'go on' }); expect(d.state()).toBe('working')
  })
  it('words go into the turn at hand in Antigravity\'s CLI by the key that its window names for them, when that is wanted', async () => {
    const d = await working({ harness: 'antigravity', takes: 'later' }), into = { mode: 'steer' }, waits = { delivered: 'queued', until: 'turn' }
    // It reads them when the step at hand is done.
    expect(await d.say('more', into)).toEqual({ delivered: 'queued', until: 'step' }); expect(d.typed()).toEqual([`${pasted('more')}\r`, SENDS])
    // They are to wait, or the page is one that does not say.
    for (const mode of ['queue', undefined]) expect(await d.say('and more', { mode })).toEqual(waits); expect(d.typed().slice(2)).toEqual(Array(2).fill(`${pasted('and more')}\r`))
    // The window names no key; the key does nothing; and what was taken up at once needs none.
    const fresh = SCREENS.antigravity('', { foot: AT_WORK.antigravity }); d.set({ screen: fresh, next: '', unnamed: true }); expect(await d.say('then', into)).toEqual(waits); expect(d.typed()).toHaveLength(5)
    d.set({ screen: fresh, next: '', unnamed: false, stops: 'lost' }); hurry(); expect(await d.say('then on', into)).toEqual(waits); expect(d.typed().slice(5)).toEqual([`${pasted('then on')}\r`, SENDS])
    d.set({ screen: fresh, takes: 'works' }); expect(await d.say('at last', into)).toEqual({ delivered: 'steered' }); expect(d.typed()).toHaveLength(8)
    d.set({ screen: fresh, next: '', takes: 'later', stops: 'command', done: true }); expect(await d.say('just then', into)).toEqual({ delivered: 'steered' }); expect(d.typed()).toHaveLength(10)
  }, 20_000)
  it('and count as read there as soon as its log has them, a moment after that key', async () => {
    const d = await working({ harness: 'antigravity', takes: 'later', stops: 'lost' }), said = d.say('soon', { mode: 'steer' }); await vi.waitFor(() => { expect(d.typed()).toEqual([`${pasted('soon')}\r`, SENDS]) }, { timeout: 10_000, interval: 50 })
    await new Promise(go => { setTimeout(go, 500) }); d.log({ type: 'USER_INPUT', step_index: 9, content: 'soon' }); expect(await said).toEqual({ delivered: 'steered' })
  }, 20_000)
  it('Claude Code reads them before its next step, whichever is wanted', async () => {
    const d = await working({ takes: 'log' }); for (const mode of ['steer', 'queue']) expect(await d.say(mode, { mode })).toEqual({ delivered: 'queued', until: 'step' }); expect(d.typed()).toEqual(['steer', 'queue'].map(text => `${pasted(text)}\r`))
  })
  it('its window says so in the line under the box, and where that is cut short in the last line above it that turns', async () => {
    const { turnOf } = await at(), foot = '  ⏵⏵ bypass permissions on · gh auth login for PR status ·', tip = '\n  ⎿  Tip: Ask Claude to turn a plan or design doc into an\n     artifact, a web page you can open in your browser\n', seen = (more: object): unknown => turnOf('claude-code', claude(more))
    expect(seen({ foot: AT_WORK['claude-code'] })).toBe('works')
    for (const above of ['✽ Undulating…', '· Undulating… (0s · ↓ 23 tokens · thinking)', `✻ Undulating… (2s · ↓ 201 tokens · thought for 1s)${tip}`]) expect(seen({ foot, above: `\n${above}\n` }), above).toBe('works')
    // Whatever turned before the last of them is over.
    expect(seen({ foot, above: `\n✻ Undulating… (2s)\n\n⏺ an answer\n\n✻ Brewed for 0s · done 11:03 · 1 shell still running\n` })).toBe('rest'); expect(seen({ foot, above: `\n✻ Waiting for 2 background agents to finish\n${tip}` })).toBe('helpers'); expect(seen({ foot })).toBeUndefined()
    const agy = (foot: string): unknown => turnOf('antigravity', SCREENS.antigravity('', { foot })); expect([AT_WORK.antigravity, '  Press up to edit queued messages', '? for shortcuts                    auto · Gemini Neon · high', 'esc to dismiss', '                 Gemini Neon · high'].map(agy))
      .toEqual(['works', 'works', 'rest', undefined, undefined])
  })
})

describe('while its window asks for leave to do something', () => {
  const MORGAN = { kind: 'owner', id: 'u-1', name: 'Morgan' }, NOW = { speaker: MORGAN, mode: 'steer' }, WAITS = { delivered: 'queued', until: 'step' }, asks = (): object => ({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() }), dialog = { code: 'window', why: 'dialog' }
  it('no key is pressed, and what its user says for the turn at hand waits; it goes in once the box is gone, in its order and before what waits for the end of the turn', async () => {
    const d = await at({ takes: 'log' }); d.session(asks())
    expect(await d.say('and then the lids', { ...NOW, mode: 'queue' })).toEqual({ delivered: 'queued', until: 'turn' })
    for (const text of ['take the blue one', 'no, the red one']) expect(await d.say(text, NOW)).toEqual(WAITS)
    expect(await d.say('no, the red one', { ...NOW, request_id: 'r-3' })).toEqual({ ...WAITS, replayed: true }); expect(d.held()).toEqual(['take the blue one', 'no, the red one', 'and then the lids'])
    // Its row may say that it works, or that it has stopped there.
    await d.reports('working'); await d.reports('stopped', { why: 'dialog' }); expect(d.boxGone()).toBe(false); expect(await d.stop()).toMatchObject(dialog); expect(d.typed()).toEqual([])
    d.session({ status: 'busy' }); expect([d.boxGone(), d.boxGone()]).toEqual([true, false])
    // Said before those are in, it goes behind them.
    expect(await d.say('and wrap it', NOW)).toEqual(WAITS); expect(d.typed()).toEqual([])
    for (const text of ['take the blue one', 'no, the red one', 'and wrap it']) { await d.reports('working'); expect(d.typed().at(-1)).toBe(`${pasted(text)}\r`) }
    await d.reports('working'); expect(d.held()).toEqual(['and then the lids']); expect(d.notes().findLast(note => note.do !== 'held-why')).toMatchObject({ do: 'held-sent', delivered: 'queued' }); expect(d.waits()).toEqual(['r-2', 'r-3', 'r-5'])
    d.session(); await d.reports('idle'); expect(d.typed()).toHaveLength(4); expect(d.held()).toEqual([])
    // Nothing waits any more: nobody is told of the next box.
    d.session(asks()); d.boxGone(); d.session(); expect(d.boxGone()).toBe(false)
  }, 20_000)
  it('what waits can be taken back, stands there after the program was started again, and waits for the next box as well', async () => {
    const d = await at({ takes: 'log' }); d.session(asks()); await d.say('take the blue one', NOW); await d.say('take the red one', NOW); expect(await d.recall('r-1')).toEqual({ ok: true, recalled: true }); d.startAgain(); expect(d.held()).toEqual(['take the red one'])
    expect(d.boxGone()).toBe(false); d.session({ status: 'busy' }); expect(d.boxGone()).toBe(true); d.session(asks()); await d.reports('working'); expect(d.typed()).toEqual([]); expect(d.boxGone()).toBe(false)
    d.session({ status: 'busy' }); expect(d.boxGone()).toBe(true); await d.reports('working'); expect(d.typed()).toEqual([`${pasted('take the red one')}\r`])
  }, 20_000)
  it('what is half typed there is put aside for them, as for words that go in at once; where that cannot be done they wait, and whoever says more is told so', async () => {
    const d = await at({ takes: 'log', screen: SCREENS['claude-code']('half a sen', { foot: AT_WORK['claude-code'] }) }, { stillMs: 60_000 }), draft = { code: 'window', why: 'draft' }; d.session(asks()); for (const text of ['take the blue one', 'no, the red one']) await d.say(text, NOW)
    d.session({ status: 'busy' }); await d.reports('working'); expect(d.typed()).toEqual([`${ASIDE}${pasted('take the blue one')}\r`])
    d.set({ screen: SCREENS['claude-code']('/compact and') }); for (let n = 0; n < 2; n++) await d.reports('working')
    expect(await d.say('and wrap it', NOW)).toEqual(draft); expect(d.held()).toEqual(['no, the red one']); expect(d.typed()).toHaveLength(1)
    // As soon as nothing stands there they go in, in their order. No try before that has left a note.
    d.set({ screen: SCREENS['claude-code']() }); expect(await d.say('and wrap it', NOW)).toEqual(WAITS); expect(d.typed()).toHaveLength(1); for (let n = 0; n < 2; n++) await d.reports('working')
    expect(d.typed().slice(1)).toEqual([`${pasted('no, the red one')}\r`, `${pasted('and wrap it')}\r`]); expect(d.held()).toEqual([]); expect(d.notes().filter(note => note.do === 'held-send')).toHaveLength(3)
  }, 20_000)
  it('that one comes up right behind some words does not say that they were taken, and no second Enter goes into it', async () => {
    const then = async (d: Awaited<ReturnType<typeof at>>, telling: Promise<unknown>, what: () => void): Promise<unknown> => { await typedInto(d, 1); what(); hurry(); try { return await telling } finally { vi.restoreAllMocks() } }
    const said = await at({ takes: 'lost' }); expect(await then(said, said.say('go on', NOW), () => { said.session(asks()) })).toEqual({ code: 'window', why: 'unsent' }); expect(said.typed()).toHaveLength(1)
    // They stood in the input box still, and the other box lies over it by the time they would get their Enter: before anything else says so.
    for (const by of ['Terminal', 'tmux', 'console'] as const) {
      const d = await at({ by, takes: 'box' }, by === 'console' ? { says: false, consoles: () => ({ pid: process.pid, start: BEGAN }) } : {})
      expect(await then(d, d.say('go on', NOW), () => { d.set({ screen: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n' }) }), by).toEqual({ code: 'window', why: 'unsent' }); expect(d.typed(), by).toHaveLength(1)
    }
    // The same with those that waited, for the end of the turn or for the box before it; and what was at work has another turn soon, whatever became of them.
    for (const [first, mode, goes, state, later] of [[{ status: 'busy' }, 'queue', {}, 'idle', asks], [asks(), 'steer', { status: 'busy' }, 'working', asks], [asks(), 'steer', { status: 'busy' }, 'working', () => ({ status: 'busy', statusUpdatedAt: Date.now() })]] as const) {
      const d = await at({ takes: 'lost' }); d.session(first); await d.say('go on', { ...NOW, mode }); d.session(goes); await then(d, d.reports(state), () => { d.session(later()) }); expect(d.typed()).toHaveLength(1); expect(d.notes().at(-1)).toMatchObject({ do: 'held-lost', lost: 'unsure' })
    }
    const d = await at({ takes: 'box once' }); d.session(asks()); await d.say('go on', NOW); d.session(); hurry(); await d.reports('idle'); expect(d.typed()).toEqual([`${pasted('go on')}\r`, '\r']); expect(d.held()).toEqual([]); expect(d.notes().at(-1)).toMatchObject({ do: 'held-sent', delivered: 'steered' })
  }, 60_000)
  it('they bring their pictures along, wait for the quota as well, and are given up after a day', async () => {
    const data = Buffer.from('89504e470d0a1a0a01', 'hex'), sha256 = createHash('sha256').update(data).digest('hex'); let clock = Date.now(); const d = await at({}, { fetchImage: async () => ({ ok: true, data }), now: () => clock })
    d.session(asks()); await d.say('like this one', { ...NOW, images: [{ image: 'i'.repeat(32), type: 'image/png', bytes: data.length, sha256 }] }); d.session(); await d.reports('stopped', { why: 'limit', until: clock + 3_600_000 }); expect(d.typed()).toEqual([])
    await d.reports('stopped', { why: 'limit', until: clock - 1 }); expect(d.typed()).toHaveLength(1); expect(d.typed()[0]!.replace(/\u001b\[20[01]~/g, '')).toMatch(/^like this one\n\n.*\/pictures\/.*\.png）\r$/); expect(d.held()).toEqual([])
    d.session(asks()); await d.say('go on', NOW); await d.reports('working'); clock += 24 * 3_600_000 + 1; d.session(); await d.reports('idle'); expect(d.typed()).toHaveLength(1); expect(d.notes().at(-1)).toMatchObject({ do: 'held-lost', lost: 'dialog' })
  }, 20_000)
  it('what others say in its user\'s name is not kept, nor the first words of a goal, nor anything where it asks its user something', async () => {
    const d = await at(); d.session(asks()); expect(await d.say('go on', { ...NOW, speaker: { ...MORGAN, via: { id: 'helper', name: 'helper' } } })).toEqual(dialog); expect(await d.say('the goal is this', { speaker: MORGAN })).toEqual(dialog)
    d.session({ ...asks(), waitingFor: 'input needed' }); expect(await d.say('the red one', NOW)).toEqual(dialog); expect(d.held()).toEqual([]); expect(d.typed()).toEqual([])
  })
})

describe('a console window of Windows', () => {
  const STOP = '\u001b[27u\r', not = (why: string): object => ({ code: 'window', why }), own = { pid: process.pid, start: BEGAN }
  /** What this program types into there is said session by session: typing in general is not switched on. */
  const console = async (first: Partial<Desk> = {}, its: () => object | undefined = () => own, more: object = {}) => {
    const d = await at({ by: 'console', ...first }, { says: false, consoles: its, ...more }); return { ...d, say: (text: string, how: object = {}) => d.say(text, { speaker: MORGAN, ...how }) }
  }
  const MORGAN = { kind: 'owner', id: 'u-1', name: 'Morgan' }, FROM = `\n${pasted('（本人从网页发来）')}\r`
  /** The sign before the box as a tab of the Windows Terminal shows it, and as a classic window does. */
  const SIGNS = [['a tab of a terminal', (screen: string) => screen], ['a classic window', (screen: string) => screen.replaceAll('❯', '>')]] as const

  it.each(SIGNS)('is typed into like those of a Mac, also while it works or with something half typed: %s', async (_which, shown) => {
    const d = await console({ screen: shown(SCREENS['claude-code']()) })
    expect(await d.say('first\n\nsecond')).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted('first')}\n\n${pasted('second')}${FROM}`])
    d.session(); d.set({ screen: shown(SCREENS['claude-code']('half')) }); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); expect(d.typed()[1]).toBe(`${ASIDE}${pasted('go on')}${FROM}`)
    d.set({ screen: shown(SCREENS['claude-code']('', { foot: AT_WORK['claude-code'] })), takes: 'log' }); expect(await d.say('and on')).toEqual({ delivered: 'queued', until: 'step' })
    // Beside what they are told as stands that the line is behind them, so that the page can leave it out.
    expect(d.waiting()).toEqual(['and on']); expect(d.said().map(([text, of]) => [text, of?.lined])).toEqual([['first\n\nsecond\n（本人从网页发来）', true], ['go on\n（本人从网页发来）', true]])
    // What stands in the box still goes with one more Enter.
    d.session(); d.set({ screen: shown(SCREENS['claude-code']()), takes: 'box once' }); hurry(); expect(await d.say('at last')).toEqual({ delivered: 'steered' }); expect(d.typed().slice(3)).toEqual([`${pasted('at last')}${FROM}`, '\r'])
    expect(d.notes()[0]).toMatchObject({ speaker: MORGAN, session: `claude-code:${CONSOLE}`, window: `console ${String(process.pid)}`, typed: true })
  }, 20_000)
  it('is left alone while it asks for leave to do something: what is said then goes in afterwards', async () => {
    const d = await console({ takes: 'log' }); d.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() }); expect(await d.say('go on', { mode: 'steer' })).toEqual({ delivered: 'queued', until: 'step' }); expect(d.helpers()).toEqual([])
    d.session({ status: 'busy' }); expect(d.boxGone()).toBe(true); await d.reports('working'); expect(d.typed()).toEqual([`${pasted('go on')}${FROM}`])
  }, 20_000)
  it('has its turn ended by one key, and only while it has one', async () => {
    for (const [, shown] of SIGNS) {
      const d = await console({ screen: shown(SCREENS['claude-code']('half', { foot: AT_WORK['claude-code'] })) }); d.session({ status: 'busy' })
      expect(await d.stop()).toEqual({ ok: true, stopped: true, command: 'ended' }); expect(d.typed()).toEqual([`${ASIDE}${STOP}`]); expect(await d.stop()).toEqual({ ok: true, stopped: false }); expect(d.typed()).toHaveLength(1)
    }
  }, 20_000)
  it('one program looks after it for as long as a saying takes, and is gone then, also when nothing was typed', async () => {
    const d = await console({ takes: 'box once' }), gone = (count: number): Promise<void> => vi.waitFor(() => { expect(d.helpers()).toHaveLength(count); expect(d.helpers().filter(pid => { try { process.kill(pid, 0); return true } catch { return false } })).toEqual([]) }, 5_000)
    hurry(); await d.say('go on'); await gone(1); d.set({ screen: `${SCREENS['claude-code']()}${'  more\n'.repeat(12)}` }); expect(await d.say('go on')).toEqual(not('view')); await gone(2); d.set({ allowed: false }); await d.say('go on'); await gone(3)
  }, 20_000)
  it.each<[string, Partial<Desk>, string]>([
    ['its window belongs to an administrator', { allowed: false }, 'access'], ['its process has no console', { none: true }, 'window'], ['another process has that number by now', { pid: 1 }, 'closed'],
    ['somebody has to press something there first', { screen: SCREENS['claude-code']().replace('\n\n\n', '\n  Enter to confirm · Esc to cancel\n') }, 'view'], ['the program that looks after it ends before it has typed', { breaks: 'before' }, 'unsent'],
    ['its classic window shows what a helper of the session does', { screen: SCREENS['claude-code']('Message @helper…', { foot: '  ⏵⏵ bypass permissions on (shift+tab to cycle)\n\n  ( ) main\n  (*) helper  a task' }).replaceAll('❯', '>') }, 'view'],
    ['one of those in its classic window is pointed at', { screen: SCREENS['claude-code']('', { foot: '  ↑/↓ to select\n\n❯ (*) main\n  ( ) helper  a task' }).replaceAll('❯', '>') }, 'view'],
  ])('has nothing typed into it where %s', async (_where, first, why) => { const d = await console(first); hurry(); expect(await d.say('go on')).toEqual(not(why)); expect(d.typed()).toEqual([]) })
  it('nor where another process runs the session than the one that was found, or none was', async () => {
    const other = await console({}, () => ({ ...own, pid: 1 })); expect(await other.say('go on')).toEqual(not('closed')); expect(other.helpers()).toEqual([])
    // Or another one by the time its console is open (even if the session file already points to the new process or start time).
    const late = await console({}, () => late.helpers().length === 0 ? own : { ...own, pid: 1 }); expect(await late.say('go on')).toEqual(not('closed')); expect(late.helpers()).toHaveLength(1); expect(late.typed()).toEqual([])
    const moved = await console({}, () => moved.helpers().length === 0 ? own : { ...own, start: '133500000000000001' }); expect(await moved.say('go on')).toEqual(not('closed')); expect(moved.helpers()).toHaveLength(1); expect(moved.typed()).toEqual([])
    const none = await console({}, () => undefined); expect(await none.say('go on')).toEqual(not('off')); expect(await none.stop()).toEqual({ ok: false, ...not('off') }); expect(none.helpers()).toEqual([])
  })
  it('nor when that changes while it is being looked at, up to the moment before the keys; its console is let go of whatever happens', async () => {
    const gone = (d: { helpers(): number[] }): Promise<void> => vi.waitFor(() => { expect(d.helpers()).toHaveLength(1); expect(() => process.kill(d.helpers()[0]!, 0)).toThrow() }, 5_000)
    /** How it is found once its console has been opened: each time it is asked for, the next of these. */
    const later = async (...then: Array<(d: Awaited<ReturnType<typeof console>>) => object | undefined>) => { const d: Awaited<ReturnType<typeof console>> = await console({}, () => d.helpers().length === 0 ? own : (then.length > 1 ? then.shift()! : then[0]!)(d)); return d }
    const off = await later(() => undefined); expect(await off.say('go on')).toEqual(not('off')); await gone(off)
    const last = await later(() => own, () => undefined); expect(await last.say('go on')).toEqual(not('off')); await gone(last)
    // Its conversation was begun anew there: the same process, and another session.
    const anew = await later(d => { d.session({ sessionId: 'another' }); return own }); expect(await anew.say('go on')).toEqual(not('closed')); await gone(anew)
    const unread = await later(d => { d.set({ none: true }); return own }); expect(await unread.say('go on')).toEqual(not('window')); await gone(unread)
    const fails = await later(() => { throw new Error('something went wrong') }); await expect(fails.say('go on')).rejects.toThrow('something went wrong'); await gone(fails)
    for (const d of [off, last, anew, unread, fails]) expect(d.typed()).toEqual([])
    // What waited in line for another one finds it switched off as well.
    const two = await console({}, () => two.typed().length > 0 ? undefined : own); const both = await Promise.all([two.say('one'), two.say('two')]); expect(both).toEqual([{ delivered: 'steered' }, not('off')]); expect(two.typed()).toHaveLength(1)
  }, 20_000)
  it('a key that fails is no end of it: whether the words were taken is looked for, and what came of them is noted', async () => {
    const d = await console({ takes: 'box' }), saying = d.say('go on'); await vi.waitFor(() => { expect(d.typed()).toHaveLength(1) }, 5_000)
    // Keep the typed words in the box so the follow-up Enter actually runs and throws when the helper exits.
    d.set({ breaks: 'before', screen: SCREENS['claude-code']('go on\n（本人从网页发来）') }); hurry(); expect(await saying).toEqual(not('unsent')); expect(d.typed()).toHaveLength(1); expect(d.notes().at(-1)).toMatchObject({ typed: true, code: 'window', why: 'unsent' })
    // Where it cannot be read at all no turn is ended either, and nothing is noted as typed.
    const shut = await console({ allowed: false }); shut.session({ status: 'busy' }); expect(await shut.stop()).toEqual({ ok: false, ...not('access') }); expect(await shut.say('go on')).toEqual(not('access')); expect(shut.notes().some(note => note.typed === true)).toBe(false)
  }, 20_000)
  it('strips the trailing line even while the saying is still waiting for confirmation, and leaves Mac window text untouched', async () => {
    // 1. In-flight Windows console message: page read before say() resolves already has speaker, request_id, and strips the trailing line.
    const d = await console({ takes: 'box' }), saying = d.say('still typing')
    await vi.waitFor(() => { expect(d.typed()).toHaveLength(1) }, 5_000)
    d.log(byHand('still typing\n（本人从网页发来）'))
    const inFlight = eventsPageOf['claude-code']!(d.record, { limit: 10, chars: 200, whose: place => d.whose(place) as never })
    expect(inFlight.events.at(-1)?.data).toMatchObject({
      source: { kind: 'user', speaker: MORGAN, request_id: 'r-1' },
      content: [{ type: 'text', text: 'still typing' }],
    })
    expect(await saying).toEqual({ delivered: 'steered' })

    // 3. Mac window (not a Windows console): owner's own trailing line stays intact word for word.
    const mac = await at(), ownLine = '说明：\n（本人从网页发来）'
    expect(await mac.say(ownLine)).toEqual({ delivered: 'steered' })
    const macPage = eventsPageOf['claude-code']!(mac.record, { limit: 10, chars: 200, whose: place => mac.whose(place) as never })
    expect(macPage.events.at(-1)?.data).toMatchObject({
      source: { kind: 'user', request_id: 'r-1' },
      content: [{ type: 'text', text: ownLine }],
    })
  }, 20_000)
  it('what may have been typed although the program that types gave no answer is looked for all the same', async () => {
    const d = await console({ breaks: 'after' }); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); expect(d.typed()).toHaveLength(1); expect(d.logged.join()).not.toContain('go on')
  })
  it('a picture goes along as the place where it lies, and commands are not typed', async () => {
    const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), image = { image: 'one', type: 'image/png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
    const d = await console({}, undefined, { fetchImage: async () => ({ data }) }); expect(await d.say('look', { images: [image] })).toEqual({ delivered: 'steered' })
    const [typed] = d.typed(), [kept] = readdirSync(d.file('pictures')); expect(typed!.replace(/\u001b\[20[01]~/g, '')).toBe(`look\n（本人从网页发来）\n\n（随这句话来的图，请先打开看：${d.file('pictures')}/${kept!}）\r`); expect(typed).not.toContain(kept)
    expect(await d.say('/clear')).toEqual({ code: 'command' }); expect(d.typed()).toHaveLength(1)
  })
  it('only what its user said themself goes there: nothing of an agent, of a deputy, or of nobody named', async () => {
    const d = await console(), via = { id: 'd-1', name: 'helper' }
    for (const speaker of [{ kind: 'agent', id: 'a-1', name: 'helper' }, { kind: 'agent' }, { ...MORGAN, via }, { kind: 'colleague', id: 'c-1', name: 'Robin' }, 'owner', undefined]) expect(await d.say('go on', { speaker }), JSON.stringify(speaker)).toEqual(speaker?.kind === 'agent' ? { code: 'speaker-not-open' } : not('off'))
    expect(d.typed()).toEqual([]); expect(d.helpers()).toEqual([]); expect(await d.say('go on')).toEqual({ delivered: 'steered' })
  })
  it('a browser is let in for that by itself, and has to be so still when its words go in', async () => {
    const d = await console({ press: '允许' }), allow = (destinations?: string[]): void => { writeFileSync(d.file('browsers.json'), JSON.stringify({ [MINE.mark]: { name: MINE.name, allowed: true, destinations, at: 1 } })) }
    // On Windows, a browser previously approved for --open alone ({ allowed: true, opens: true }, no destinations)
    // approving --send-to codex MUST NOT synthesize 'window' into destinations (console typing must still prompt!).
    writeFileSync(d.file('browsers.json'), JSON.stringify({ [MINE.mark]: { name: MINE.name, allowed: true, opens: true, at: 1 } }))
    mockPlatform = 'win32'
    try {
      const winCodex = d.browserGate(join(d.home, 'cli'), vi.fn(), false, ['codex'], false)
      expect(winCodex(MINE)).toMatchObject({ code: 'browser-asks' })
      await vi.waitFor(() => { expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[MINE.mark]).toMatchObject({ allowed: true, opens: true, destinations: ['codex'] }) }, 5_000)
      expect(winCodex.knows(MINE, true)).toBe(false)
    } finally { mockPlatform = 'darwin' }
    for (const earlier of [undefined, ['claude-code', 'codex', 'pi-web']]) { allow(earlier); expect(await d.say('go on')).toEqual({ code: 'browser-asks', confirm: expect.any(String) }); await vi.waitFor(() => { expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[MINE.mark].destinations).toEqual(['window']) }, 5_000) }
    expect(d.typed()).toEqual([]); expect(await d.say('go on')).toEqual({ delivered: 'steered' }); d.session()
    // Let in for less it gets no picture brought here either; nor do its words go in when that has changed while one is on its way.
    const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), image = { image: 'one', type: 'image/png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
    let fetched = 0; const less = (d: { file(name: string): string }): void => { writeFileSync(d.file('browsers.json'), JSON.stringify({ [MINE.mark]: { name: MINE.name, allowed: true, destinations: ['claude-code'], at: 1 } })) }
    const none = await console({}, undefined, { fetchImage: async () => { fetched += 1; return { data } } }); less(none); expect(await none.say('look', { images: [image] })).toMatchObject({ code: 'browser-asks' }); expect(fetched).toBe(0)
    const slow = await console({}, undefined, { fetchImage: async () => { less(slow); return { data } } }); expect(await slow.say('look', { images: [image] })).toMatchObject({ code: 'browser-asks' }); expect(slow.typed()).toEqual([]); expect(readdirSync(slow.file('pictures'))).toEqual([])
  }, 20_000)
})

describe('a browser that is not known yet', () => {
  it('asks for Codex explicitly on a Mac, even for a browser already allowed in windows', async () => {
    const d = await at({ press: '允许' })
    const gate = d.browserGate(join(d.home, 'cli'), vi.fn(), false, ['codex'])
    // 1. Existing 0.8.44 window-approved browser (MINE) prompts explicitly for Codex, and keeps its window grant after approval.
    const first = gate(MINE)
    expect(first).toMatchObject({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) })
    await press(d)
    expect(d.boxes()[0]!.text).toContain('仅限 Codex')
    expect(d.boxes()[0]!.text).toContain(`短码 ${first!.confirm}`)
    expect(d.boxes()[0]!.text).not.toContain('开新会话')
    expect(gate(MINE)).toBeUndefined()
    expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[MINE.mark].destinations).toEqual(['codex', 'window'])
    expect(await d.say('still allowed for prior window grant')).toEqual({ delivered: 'steered' })

    // 2. A fresh browser (OTHER) approved ONLY for Codex gets ['codex'] only and must NOT silently unlock window typing.
    const second = gate(OTHER)
    expect(second).toMatchObject({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) })
    await press(d, 2)
    expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[OTHER.mark].destinations).toEqual(['codex'])
    d.set({ press: '不允许' })
    expect(await d.say('still private', { browser: OTHER })).toMatchObject({ code: 'browser-asks' })
    await press(d, 3)
    expect(d.typed()).not.toContain('still private')
  })

  it('requires fresh explicit consent when combining Mac --say/--open with --send-to codex, and never claims Codex-only', async () => {
    const d = await at({ press: '允许' })
    const cliDir = join(d.home, 'cli')
    // 1. Existing --say-only approval ({ allowed: true }, no destinations) must NOT silently authorize --say + --send-to codex.
    const mixedSay = d.browserGate(cliDir, vi.fn(), false, ['codex'], true)
    const first = mixedSay(MINE)
    expect(first).toMatchObject({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) })
    await press(d)
    expect(d.boxes()[0]!.text).toContain('Codex')
    expect(d.boxes()[0]!.text).toContain('窗口')
    expect(d.boxes()[0]!.text).not.toContain('仅限 Codex')
    expect(d.boxes()[0]!.text).not.toContain('开新会话')
    expect(mixedSay(MINE)).toBeUndefined()
    expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[MINE.mark].destinations).toEqual(['codex', 'window'])
    // Both --say-only and --send-to codex-only remain covered, while adding --open must ask again.
    expect(d.browserGate(cliDir, vi.fn(), false, [], true)(MINE)).toBeUndefined()
    expect(d.browserGate(cliDir, vi.fn(), false, ['codex'], false)(MINE)).toBeUndefined()
    const mixedOpen = d.browserGate(cliDir, vi.fn(), true, ['codex'], true)
    expect(mixedOpen(MINE)).toMatchObject({ code: 'browser-asks' })
    await press(d, 2)
    expect(d.boxes()[1]!.text).toContain('Codex')
    expect(d.boxes()[1]!.text).toContain('开新会话')
    expect(d.boxes()[1]!.text).not.toContain('仅限 Codex')
    expect(mixedOpen(MINE)).toBeUndefined()

    // 2. Adversarial: a Codex-only browser grant must NOT silently unlock --say window typing or --open,
    //    AND clicking 不允许 on escalation must NOT destroy its existing Codex grant in browsers.json!
    const codexOnly = d.browserGate(cliDir, vi.fn(), false, ['codex'], false)
    expect(codexOnly(OTHER)).toMatchObject({ code: 'browser-asks' })
    await press(d, 3)
    expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[OTHER.mark].destinations).toEqual(['codex'])
    d.set({ press: '不允许' })
    expect(mixedSay(OTHER, { dest: 'window' })).toMatchObject({ code: 'browser-asks' })
    await press(d, 4)
    expect(mixedSay(OTHER, { dest: 'window' })).toEqual({ code: 'browser-refused' })
    // Existing Codex grant is preserved intact despite refusing window escalation!
    expect(mixedSay(OTHER, { dest: 'codex' })).toBeUndefined()
    expect(codexOnly(OTHER, { dest: 'codex' })).toBeUndefined()
    const afterRefuse = JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[OTHER.mark]
    expect(afterRefuse.allowed).toBe(true)
    expect(afterRefuse.destinations).toEqual(['codex'])

    // 2b. Standard 1: Legacy --say grant ({ allowed: true }) STILL works for window typing in mixed mode
    //     while prompting for Codex; approving mixed mode preserves prior `opens: true` in browsers.json!
    d.set({ press: '允许' })
    const legacyWithOpen = { name: 'Legacy Mac', mark: 'e'.repeat(64) }
    const saved = JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))
    saved[legacyWithOpen.mark] = { name: legacyWithOpen.name, allowed: true, opens: true, at: Date.now() }
    writeFileSync(d.file('browsers.json'), JSON.stringify(saved))
    expect(mixedSay(legacyWithOpen, { dest: 'window' })).toBeUndefined()
    expect(mixedSay.knows(legacyWithOpen, { dest: 'window' })).toBe(true)
    expect(mixedSay(legacyWithOpen, { dest: 'codex' })).toMatchObject({ code: 'browser-asks' })
    await press(d, 5)
    expect(mixedSay(legacyWithOpen, { dest: 'codex' })).toBeUndefined()
    const mergedEntry = JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[legacyWithOpen.mark]
    expect(mergedEntry.opens).toBe(true)
    expect(mergedEntry.destinations).toEqual(expect.arrayContaining(['window', 'codex']))

    // 2c. Standard 1: --open --send-to codex (without --say) approved -> switching back to --open alone
    //     keeps open allowed without re-prompting, while NOT silently allowing window typing.
    const openCodexBrowser = { name: 'Open Codex Mac', mark: 'f'.repeat(64) }
    const openWithCodex = d.browserGate(cliDir, vi.fn(), true, ['codex'], false)
    expect(openWithCodex(openCodexBrowser, { dest: 'codex' })).toMatchObject({ code: 'browser-asks' })
    await press(d, 6)
    expect(d.boxes().at(-1)!.text).toContain('开新会话')
    expect(d.boxes().at(-1)!.text).toContain('Codex')
    expect(d.boxes().at(-1)!.text).not.toContain('仅限 Codex')
    const openOnly = d.browserGate(cliDir, vi.fn(), true, [], false)
    expect(openOnly(openCodexBrowser, { open: true })).toBeUndefined()
    expect(d.browserGate(cliDir, vi.fn(), false, [], true)(openCodexBrowser, { dest: 'window' })).toMatchObject({ code: 'browser-asks' })
    await press(d, 7)

    // 2d. Standard 2: --send-to codex --files dialog must mention 看文件 and NOT say 仅限 Codex.
    const filesBrowser = { name: 'Files Mac', mark: '1'.repeat(64) }
    const codexFiles = d.browserGate(cliDir, vi.fn(), false, ['codex'], false, true)
    expect(codexFiles(filesBrowser, { dest: 'codex' })).toMatchObject({ code: 'browser-asks' })
    await press(d, 8)
    expect(d.boxes().at(-1)!.text).toContain('Codex')
    expect(d.boxes().at(-1)!.text).toContain('文件')
    expect(d.boxes().at(-1)!.text).not.toContain('仅限 Codex')

    // 3. Adversarial: unapproved browser, non-owner, external deputy (`via`), and `no-typing` are all rejected before reaching Codex;
    //    internal standing-goal deputy (`via.id === 'a2a-net-goal'`) still passes.
    const send = vi.fn().mockResolvedValue({ delivered: 'steered' })
    let typingOn = true
    const mixedSayer = d.sayer(d.home, cliDir, vi.fn(), {
      letIn: mixedSay,
      says: true,
      typing: () => typingOn,
      native: () => send,
    })
    const stranger = { name: 'Other Mac', mark: 'd'.repeat(64) }
    expect(await mixedSayer({
      session: 'codex:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'mix-adv-1',
      browser: stranger,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner' },
    })).toMatchObject({ code: 'browser-asks' })
    expect(await mixedSayer({
      session: 'codex:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'mix-adv-2',
      browser: MINE,
      speaker: { kind: 'agent', id: 'a-1', name: 'OtherAgent' },
    })).toMatchObject({ code: 'speaker-not-open' })
    expect(await mixedSayer({
      session: 'codex:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'mix-adv-deputy',
      browser: MINE,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner', via: { id: 'deputy-bot', name: 'DeputyBot' } },
    })).toMatchObject({ code: 'owner-voice-required' })
    typingOn = false
    expect(await mixedSayer({
      session: 'codex:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'mix-adv-notyping',
      browser: MINE,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner' },
    })).toMatchObject({ code: 'window', why: 'off' })
    expect(send).not.toHaveBeenCalled()
    typingOn = true
    expect(await mixedSayer({
      session: 'codex:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'continue',
      request_id: 'mix-goal-ok',
      browser: MINE,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner', via: { id: 'a2a-net-goal', name: 'A2A-NET' } },
    })).toMatchObject({ delivered: 'steered' })
    expect(send).toHaveBeenCalledTimes(1)

    // 4. Standard 5 regression guard: Windows --send-to claude-code inbox uses { dest: 'claude-code' }
    //    and STILL works when `no-typing` is placed (console typing off -> inbox fallback intact!),
    //    and Pi Web native route is NOT blocked by `no-typing`.
    const ccOnlyBrowser = { name: 'Win CC Inbox', mark: '2'.repeat(64) }
    const winLegacyBrowser = { name: 'Win Legacy', mark: '3'.repeat(64) }
    const curBrowsers = JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))
    curBrowsers[ccOnlyBrowser.mark] = { name: ccOnlyBrowser.name, allowed: true, destinations: ['claude-code'], at: Date.now() }
    curBrowsers[winLegacyBrowser.mark] = { name: winLegacyBrowser.name, allowed: true, at: Date.now() }
    writeFileSync(d.file('browsers.json'), JSON.stringify(curBrowsers))
    const winInboxGate = d.browserGate(cliDir, vi.fn(), false, ['claude-code', 'pi-web'], false)
    const inboxSend = vi.fn().mockResolvedValue({ delivered: 'steered' })
    const winInboxSayer = d.sayer(d.home, cliDir, vi.fn(), {
      letIn: winInboxGate,
      says: false,
      typing: () => false, // no-typing active!
      native: () => inboxSend,
    })
    // Browser with ['claude-code'] grant delivers to claude-code inbox even with no-typing active!
    expect(await winInboxSayer({
      session: 'claude-code:win-inbox-1',
      text: 'inbox fallback works',
      request_id: 'win-cc-1',
      browser: ccOnlyBrowser,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner' },
    })).toMatchObject({ delivered: 'steered' })
    // Legacy { allowed: true } without 'claude-code' destination must prompt on --send-to claude-code!
    expect(await winInboxSayer({
      session: 'claude-code:win-inbox-1',
      text: 'legacy must prompt',
      request_id: 'win-cc-2',
      browser: winLegacyBrowser,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner' },
    })).toMatchObject({ code: 'browser-asks' })
    // Pi Web native route with ['pi-web'] grant also works when no-typing is active!
    const piBrowser = { name: 'Win Pi', mark: '4'.repeat(64) }
    curBrowsers[piBrowser.mark] = { name: piBrowser.name, allowed: true, destinations: ['pi-web'], at: Date.now() }
    writeFileSync(d.file('browsers.json'), JSON.stringify(curBrowsers))
    expect(await winInboxSayer({
      session: 'pi-web:019b67d2-1071-70a6-b254-0123456789cc',
      text: 'pi unaffected by no-typing',
      request_id: 'win-pi-1',
      browser: piBrowser,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner' },
    })).toMatchObject({ delivered: 'steered' })
  })

  it('asks for Pi Web explicitly on a Mac, refuses prior Codex/window-only grants, and blocks stranger and deputy', async () => {
    const d = await at({ press: '允许' })
    const cliDir = join(d.home, 'cli')
    // 1. Existing 0.8.44 window-only approval ({ allowed: true }) must NOT unlock Pi Web, and keeps 'window' after approving Pi Web.
    const piGate = d.browserGate(cliDir, vi.fn(), false, ['pi-web'])
    const first = piGate(MINE)
    expect(first).toMatchObject({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) })
    await press(d)
    expect(d.boxes()[0]!.text).toContain('Pi Web')
    expect(d.boxes()[0]!.text).not.toContain('仅限 Codex')
    expect(d.boxes()[0]!.text).not.toContain('开新会话')
    expect(piGate(MINE)).toBeUndefined()
    expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[MINE.mark].destinations).toEqual(['pi-web', 'window'])

    // 2. Adversarial: fresh Pi-Web-only approval must NOT silently unlock windows, and Codex-only must NOT unlock Pi Web.
    const piOnly = { name: 'Pi Only Mac', mark: 'e'.repeat(64) }
    expect(piGate(piOnly)).toMatchObject({ code: 'browser-asks' })
    await press(d, 2)
    expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))[piOnly.mark].destinations).toEqual(['pi-web'])
    d.set({ press: '不允许' })
    expect(await d.say('still private', { browser: piOnly })).toMatchObject({ code: 'browser-asks' })
    await press(d, 3)
    expect(d.typed()).toEqual([])
    writeFileSync(d.file('browsers.json'), JSON.stringify({
      [MINE.mark]: { name: MINE.name, allowed: true, destinations: ['pi-web'], at: Date.now() },
      [OTHER.mark]: { name: OTHER.name, allowed: true, destinations: ['codex'], at: Date.now() },
    }))
    expect(piGate(OTHER)).toMatchObject({ code: 'browser-asks' })
    await press(d, 4)
    expect(piGate(OTHER)).toEqual({ code: 'browser-refused' })

    // 2b. Dual-target dialog (--send-to codex,pi-web) names both Codex and Pi Web and never claims Codex-only.
    d.set({ press: '允许' })
    const dualBrowser = { name: 'Dual Mac', mark: 'f'.repeat(64) }
    const dualGate = d.browserGate(cliDir, vi.fn(), false, ['codex', 'pi-web'])
    expect(dualGate(dualBrowser)).toMatchObject({ code: 'browser-asks' })
    await press(d, 5)
    expect(d.boxes().at(-1)!.text).toContain('Codex')
    expect(d.boxes().at(-1)!.text).toContain('Pi Web')
    expect(d.boxes().at(-1)!.text).toContain('仅限 Codex 与 Pi Web')
    expect(d.boxes().at(-1)!.text).not.toContain('开新会话')

    // 3. Adversarial: unapproved browser, agent, colleague, and true deputy (owner+via, including mode:'queue')
    //    are ALL rejected before calling Pi Web send or held-queue.
    const send = vi.fn()
    const piSayer = d.sayer(d.home, cliDir, vi.fn(), { letIn: piGate, says: false, native: () => send })
    const stranger = { name: 'Other Mac', mark: 'e'.repeat(64) }
    expect(await piSayer({
      session: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'pi-adv-1',
      browser: stranger,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner' },
    })).toMatchObject({ code: 'browser-asks' })
    expect(await piSayer({
      session: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'pi-adv-2',
      browser: MINE,
      speaker: { kind: 'agent', id: 'a-1', name: 'OtherAgent' },
    })).toMatchObject({ code: 'speaker-not-open' })
    expect(await piSayer({
      session: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'pi-adv-3',
      browser: MINE,
      speaker: { kind: 'colleague', id: 'c-1', name: 'Colleague' },
    })).toMatchObject({ code: 'owner-voice-required' })
    expect(await piSayer({
      session: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello',
      request_id: 'pi-adv-4',
      browser: MINE,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner', via: { id: 'deputy-1', name: 'DeputyBot' } },
    })).toMatchObject({ code: 'owner-voice-required' })
    expect(await piSayer({
      session: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab',
      text: 'hello queued',
      mode: 'queue',
      request_id: 'pi-adv-5',
      browser: MINE,
      speaker: { kind: 'owner', id: 'owner-1', name: 'Owner', via: { id: 'deputy-1', name: 'DeputyBot' } },
    })).toMatchObject({ code: 'owner-voice-required' })
    expect(send).not.toHaveBeenCalled()
  })

  const press = async (d: Awaited<ReturnType<typeof at>>, n = 1): Promise<void> => { await vi.waitFor(() => { expect(d.notes().filter(note => note.outcome !== undefined)).toHaveLength(n) }, 5_000) }
  it('is let in once, by a press at this machine on 允许 in a box that names it and shows the letters its page shows', async () => {
    const d = await at({ press: '允许' }), first = await d.say('hello', { browser: OTHER }) as { confirm: string }
    expect(first).toEqual({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) }); expect(d.typed()).toEqual([]); await press(d)
    expect(d.boxes()).toEqual([{ text: expect.stringContaining(`「${OTHER.name}」`), buttons: ['不允许', '允许'], seconds: 300 }]); expect(d.boxes()[0]!.text).toContain(`短码 ${first.confirm}\n`)
    expect(await d.say('hello', { browser: OTHER })).toEqual({ delivered: 'steered' }); d.startAgain(); expect(await d.say('and again', { browser: OTHER })).toEqual({ delivered: 'queued', until: 'step' }); expect(d.boxes()).toHaveLength(1)
    expect(statSync(d.file('browsers.json')).mode & 0o777).toBe(0o600); expect(JSON.parse(readFileSync(d.file('browsers.json'), 'utf8'))).toMatchObject({ [MINE.mark]: { allowed: true }, [OTHER.mark]: { name: OTHER.name, allowed: true } })
  })
  it('gets the same letters as long as the box stands there, and no second box beside it, for whichever browser', async () => {
    const d = await at({ press: '允许' }), both = await Promise.all([d.say('hello', { browser: OTHER }), d.say('hello', { browser: OTHER }), d.say('hi', { browser: { ...OTHER, mark: 'c'.repeat(64) } })])
    expect(both[1]).toEqual(both[0]); expect(both[2]).not.toEqual(both[0]); await press(d); expect(d.boxes()).toHaveLength(1)
    // Only the one the box was for has been let in.
    d.set({ press: '' }); expect(await d.say('hi', { browser: { ...OTHER, mark: 'c'.repeat(64) } })).toMatchObject({ code: 'browser-asks' })
  })
  it('is refused for ten minutes after a press on 不允许, and is asked about again after that, as one is where nobody pressed anything', async () => {
    const d = await at({ press: '不允许' }); await d.say('hello', { browser: OTHER }); await press(d); expect(await d.say('hello', { browser: OTHER })).toEqual({ code: 'browser-refused' }); expect(d.typed()).toEqual([])
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000 + 1); d.set({ press: '' }); expect(await d.say('hello', { browser: OTHER })).toMatchObject({ code: 'browser-asks' })
    await vi.waitFor(() => { expect(d.boxes()).toHaveLength(2) }, 5_000); await vi.waitFor(async () => { expect(await d.say('hello', { browser: OTHER })).toMatchObject({ code: 'browser-asks' }); expect(d.boxes()).toHaveLength(3) }, 5_000)
    expect(d.notes().filter(note => note.outcome !== undefined)).toHaveLength(1)
  })
})

it.each<[string, Partial<Desk>, object, boolean, object]>([
  ['that they can', {}, {}, true, { say: true }],
  ['that this is not switched on', {}, {}, false, { mute: 'off' }],
  ['that it runs in no window of this machine', { by: 'sshd' }, {}, true, { mute: 'window' }],
  ['that its window went over to another session', {}, { parkedJobId: 'job' }, true, { mute: 'window' }],
  ['that it has ended', {}, { pid: 99_999_999 }, false, { mute: 'exited' }],
])('a session is told of with whether words can go into its window: %s', async (_what, first, session, says, wanted) => {
  const d = await at(first), { reporter } = await import('../../cli/reporter.mjs'), rows: object[] = []; if (Object.keys(session).length > 0) d.session(session)
  const call = async (_method: string, _path: string, body: Buffer): Promise<object> => { rows.push(...(JSON.parse(gunzipSync(body).toString()) as { sessions: object[] }).sessions); return { ok: true } }
  await reporter({ call, fails: () => undefined, homeName: 'home', machine: { id: 'm', name: 'a small box' }, home: 'h', files: d.home, folder: d.home, says }).once()
  expect(rows).toHaveLength(1); expect(Object.fromEntries(Object.entries(rows[0]!).filter(([key]) => ['say', 'mute', 'pid'].includes(key)))).toEqual(wanted)
})

it('a session in a window of the Terminal is told of as one that takes no words now for as long as the Terminal does not let this program', async () => {
  const d = await at({ allowed: false }), { reporter } = await import('../../cli/reporter.mjs'), log = vi.spyOn(console, 'log').mockImplementation(() => undefined); let row: Record<string, unknown> = {}
  const call = async (_method: string, _path: string, body: Buffer): Promise<object> => { row = (JSON.parse(gunzipSync(body).toString()) as { sessions: Array<Record<string, unknown>> }).sessions[0]!; return { ok: true } }
  const program = reporter({ call, fails: () => undefined, homeName: 'home', machine: { id: 'm', name: 'a small box' }, home: 'h', files: d.home, folder: d.home, says: true })
  const told = async (): Promise<object> => { await program.once(); return { ...row.say === undefined ? {} : { say: row.say }, ...row.mute === undefined ? {} : { mute: row.mute } } }, becomes = (wanted: object) => vi.waitFor(async () => { expect(await told()).toEqual(wanted) }, 5_000)
  // Nobody waits for the answer: the next report has it.
  expect(await told()).toEqual({ say: true }); await becomes({ mute: 'access' }); expect(log.mock.calls.flat().join('\n')).toContain('macOS has not let this program control the Terminal')
  d.set({ allowed: true }); expect(await told()).toEqual({ mute: 'access' }); expect(d.questions()).toHaveLength(1)
  // After a while it is asked again, whatever it answered.
  let now = Date.now() + 61_000; vi.spyOn(Date, 'now').mockImplementation(() => now); await becomes({ say: true }); expect(d.questions()).toHaveLength(2)
  d.set({ allowed: false }); expect(await told()).toEqual({ say: true }); now += 61_000; await becomes({ mute: 'access' }); expect(d.questions()).toHaveLength(3)
  // What is typed into tmux does not go through the Terminal.
  d.set({ by: 'tmux' }); expect(await told()).toEqual({ say: true })
}, 20_000)

it('what shows the terminal of a process is found among those it came from, however they are tied together', async () => {
  const { shownBy } = await at(), all = (...rows: Array<[number, number, string]>) => new Map(rows.map(([pid, parent, name]) => [pid, { pid, parent, name }]))
  expect(shownBy(4, all([1, 0, 'launchd'], [2, 1, 'Terminal'], [3, 2, 'zsh'], [4, 3, 'claude']))).toMatchObject({ pid: 2 }); expect(shownBy(4, all([2, 1, 'tmux: server'], [4, 2, 'claude']))).toMatchObject({ pid: 2 })
  expect([shownBy(4, all([1, 0, 'launchd'], [4, 1, 'claude'])), shownBy(9, all([4, 1, 'claude'])), shownBy(4, all([3, 4, 'zsh'], [4, 3, 'claude']))]).toEqual([undefined, undefined, undefined])
})

it('starts exactly one for=say long-poll loop when combining Mac --say with --send-to codex', async () => {
  const d = await at(), { reporter } = await import('../../cli/reporter.mjs')
  const logs: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.join(' ')) })
  const asked: string[] = []
  const call = async (method: string, path: string, _body?: unknown, _ms?: number, _h?: unknown, signal?: AbortSignal): Promise<object> => {
    if (method === 'POST' && path === '/__dsh_a2a/user/sessions') return { ok: true }
    if (method === 'GET' && path.startsWith('/__dsh_a2a/user/sessions/asked')) {
      asked.push(path)
      return await new Promise<object>(resolve => { signal?.addEventListener('abort', () => resolve({}), { once: true }) })
    }
    return { ok: true }
  }
  const before = new Set(process.listeners('SIGTERM'))
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const program = reporter({
    call,
    fails: () => undefined,
    homeName: 'home',
    machine: { id: 'm', name: 'a small box' },
    home: 'h',
    files: d.home,
    folder: d.home,
    says: true,
    sources: ['claude-code', 'codex'],
    sendTo: ['codex'],
    detectOs: async () => ({ os: 'darwin', arch: 'arm64' }) as never,
    makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, dispose: () => {} }) as never,
  })
  void program.on(60)
  try {
    await vi.waitFor(() => { expect(asked.filter(p => p.includes('&for=say')), logs.join('\n')).toHaveLength(1) }, 5_000)
    await new Promise(r => setTimeout(r, 150))
    expect(asked.filter(p => p.includes('&for=say'))).toHaveLength(1)
    expect(asked.filter(p => p.includes('&for=does'))).toHaveLength(1)
    expect(asked.filter(p => !p.includes('&for='))).toHaveLength(3)
  } finally {
    const added = process.listeners('SIGTERM').filter(fn => !before.has(fn))
    for (const fn of added) {
      ;(fn as () => void)()
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.removeListener(sig, fn)
    }
    await new Promise(r => setTimeout(r, 20))
    exitSpy.mockRestore()
  }
}, 20_000)
