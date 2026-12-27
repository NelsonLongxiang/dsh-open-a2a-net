// @vitest-environment node
/** The program at a machine that types the owner's words into the window of a session (`a2a-net user report --say`), at a made-up desk. */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deskWith, SCREENS, type Desk } from '../desk.ts'

// This desk supplies a fake osascript. Never open the host's real Windows confirmation dialog.
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'darwin' }))

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
const MINE = { mark: 'a'.repeat(64), name: 'Chrome · 10.0.0.1' }, OTHER = { mark: 'b'.repeat(64), name: 'Safari · 10.0.0.2' }
const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`, ASIDE = '\u0013'
/** The program at a desk where one browser has been let in already. */
async function at(first: Partial<Desk> = {}) {
  const desk = deskWith(first), folder = join(desk.home, 'cli'), logged: string[] = [], file = (name: string): string => join(folder, name)
  vi.stubEnv('PATH', desk.path); vi.resetModules(); mkdirSync(folder); writeFileSync(file('browsers.json'), JSON.stringify({ [MINE.mark]: { name: MINE.name, allowed: true, at: 1 } }))
  const code = await import('../../cli/say.mjs'), begin = (): ((asked: object) => Promise<object>) & { whose(session: string, text: string, time?: number): object | undefined } => code.sayer(desk.home, folder, (text: string) => { logged.push(text) })
  let program = begin(), n = 0
  return {
    ...desk, ...code, file, logged, startAgain: () => { program = begin() },
    whose: (text: string, { session = desk.id, time = Date.now() } = {}) => program.whose(session, text, time),
    say: (text: string, more: object = {}) => program({ session: desk.id, text, request_id: `r-${String(++n)}`, browser: MINE, ...more }),
    notes: () => existsSync(file('said.jsonl')) ? readFileSync(file('said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>) : [],
  }
}
/** Once so many times something was typed. */
const typedInto = (d: { typed(): string[] }, times: number): Promise<void> => vi.waitFor(() => { expect(d.typed()).toHaveLength(times) }, 10_000)
/** Time goes by quickly: what is waited for in vain does not hold up the case. */
const hurry = (step = 700): void => { let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now += step) }

it('words go in as text: their lines and tabs, and no character that a terminal takes for a key', async () => {
  const { plain, say, typed } = await at()
  expect(plain('  one\r\ntwo\rthree\t\u0000\u0003\u001b[201~\u001b[Afour\u007f\u009b5~  \n')).toBe('one\ntwo\nthree\t[201~[Afour5~')
  expect(await say('one\u001b[201~\rrm x\r')).toEqual({ delivered: 'steered' })
  expect(typed()).toEqual([`${pasted('one[201~')}\n${pasted('rm x')}\r`])
})

describe('words for a session go into its window as if typed there, with one Enter, and are told as taken', () => {
  it('at rest and at work, a long line to Claude Code in pieces that it takes for typed ones', async () => {
    const d = await at(), long = '😀'.repeat(450)
    expect(await d.say(`first\n\n${long}`)).toEqual({ delivered: 'steered' })
    expect(d.typed()).toEqual([`${pasted('first')}\n\n${[200, 200, 50].map(n => pasted('😀'.repeat(n))).join('')}\r`])
    // Without a space behind it the backslash would take the Enter for a line break.
    d.set({ takes: 'log' }); expect(await d.say('more \\')).toEqual({ delivered: 'queued' }); expect(d.typed()[1]).toBe(`${pasted('more \\')} \r`)
    // At times it writes down only that something waits, not what.
    d.set({ takes: 'noted' }); expect(await d.say('and more')).toEqual({ delivered: 'queued' })
  })
  it('to Antigravity\'s CLI as one piece; at work it writes them down later, and lists them over its box until then', async () => {
    const d = await at({ harness: 'antigravity' })
    expect(await d.say(`first\n${'x'.repeat(450)}`)).toEqual({ delivered: 'steered' }); expect(d.typed()).toEqual([`${pasted(`first\n${'x'.repeat(450)}`)}\r`])
    // Also when the same words wait there already.
    d.set({ takes: 'later' }); for (let n = 0; n < 2; n++) expect(await d.say('more\nand more')).toEqual({ delivered: 'queued' })
    // Its box is found over what it lists as running beside the talk, and in a window as narrow as the lines it draws between turns.
    const beside = SCREENS.antigravity('', { beside: '  ● a helper\n  ● sleep 70 running' })
    for (const screen of [beside, beside.replace(/─{100}/g, '─'.repeat(60)), SCREENS.antigravity().replace(/─{100}/g, '─'.repeat(60))]) { d.set({ screen }); expect(await d.say('more')).toEqual({ delivered: 'queued' }) }
    expect(d.typed()).toHaveLength(6)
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
  it('while macOS still asks whether the Terminal may be controlled', async () => { const d = await at({ allowed: 'asked' }); expect(await d.say('hello')).toEqual({ code: 'window', why: 'access' }); expect(d.typed()).toEqual([]) }, 15_000)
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
    const d = await at({ takes: 'noted' }); d.session({ status: 'busy' }); const told = d.say('more'); await typedInto(d, 1); await new Promise(go => { setTimeout(go, 400) }); d.set({ takes: 'box once', screen: SCREENS['claude-code']('more') })
    expect(await told).toEqual({ delivered: 'queued' }); expect(d.typed()).toEqual([`${pasted('more')}\r`, '\r'])
  }, 15_000)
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
  it.each<[string, string[], object]>([['they wait there now', ['more'], { delivered: 'queued' }], ['nothing waits there now', [], { code: 'window', why: 'unsent' }]])('are told by that list also when what waited before was taken up in the meantime: %s', async (_how, waits, told) => {
    const d = await at({ harness: 'antigravity' }); await d.say('first'); d.set({ takes: 'lost', screen: SCREENS.antigravity('', { waits: ['earlier'] }) })
    const said = d.say('more'); await typedInto(d, 2); d.set({ screen: SCREENS.antigravity('', { waits }) }); hurry(); expect(await said).toEqual(told)
  }, 15_000)
  it('are looked for by themselves when the typing went wrong: that the session is at work then, or that something waits, does not say that they arrived', async () => {
    const d = await at({ breaks: 'before' }); d.session({ status: 'busy' }); hurry(); const said = d.say('more'); await vi.waitFor(() => { expect(d.notes()).toHaveLength(1) }, 10_000)
    d.log({ type: 'queue-operation', operation: 'enqueue' }); d.session({ status: 'busy', statusUpdatedAt: Date.now() }); expect(await said).toEqual({ code: 'window', why: 'unsent' })
  })
  it('are looked for in the session\'s own records when the typing itself went wrong', async () => { const d = await at({ breaks: 'after' }); expect(await d.say('a secret plan')).toEqual({ delivered: 'steered' }); expect(d.logged).toEqual([expect.stringContaining('something went wrong')]); expect(d.logged[0]).not.toContain('secret') })
  it('are known again on the page as the owner\'s, also after the program was started again; what came another way is not', async () => {
    const d = await at(), speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' }, known = () => [d.whose('one\ntwo'), d.whose('from a home that does not say who'), d.whose('typed there'), d.whose('one\ntwo', { session: 'claude-code:other' })]
    expect(await d.say('one\r\ntwo ', { speaker })).toEqual({ delivered: 'steered' }); expect(await d.say('from a home that does not say who')).toMatchObject({ delivered: expect.any(String) }); expect(await d.say('/clear')).toEqual({ code: 'command' })
    const all = [speaker, { kind: 'owner', id: 'owner', name: 'owner' }, undefined, undefined]; expect(known()).toEqual(all); expect(d.whose('/clear')).toBeUndefined()
    d.startAgain(); expect(known()).toEqual(all); expect(d.notes()[0]).toMatchObject({ speaker })
  })
  it('but not when the same were written down before they came, or long after; those that waited there are written down when their turn comes', async () => {
    const d = await at(), MIN = 60_000, known = (words: string, from = 0) => { const now = Date.now(); return [-60, -1, 0, 1, 60, 600].map(min => d.whose(words, { time: now + (from + min) * MIN }) !== undefined) }
    expect(await d.say('go on')).toEqual({ delivered: 'steered' }); d.session({ status: 'busy' }); d.set({ takes: 'log' }); expect(await d.say('and on')).toEqual({ delivered: 'queued' })
    const steered = [false, false, true, true, false, false], queued = [false, false, true, true, true, false]; expect([known('go on'), known('and on')]).toEqual([steered, queued])
    // The program is started again two hours later.
    writeFileSync(d.file('said.jsonl'), d.notes().map(note => `${JSON.stringify({ ...note, at: new Date(Date.parse(note.at) - 120 * MIN).toISOString() })}\n`).join('')); d.startAgain(); expect([known('go on', -120), known('and on', -120)]).toEqual([steered, queued])
  })
  it('leave two lines: when, from which browser, into which window, how many characters, what came of it, and none of the words', async () => {
    const d = await at(); await d.say('a secret plan', { request_id: 'one' })
    const line = { at: expect.any(String), request_id: 'one', session: 'claude-code:one', browser: { name: MINE.name, mark: 'aaaaaaaa' }, characters: 13, words: expect.stringMatching(/^[0-9a-f]{64}$/), window: 'Terminal ttys901', typed: true }
    expect(d.notes()).toEqual([line, { ...line, delivered: 'steered' }]); expect(readFileSync(d.file('said.jsonl'), 'utf8')).not.toContain('secret'); expect(statSync(d.file('said.jsonl')).mode & 0o777).toBe(0o600)
  })
})

describe('a browser that is not known yet', () => {
  const press = async (d: Awaited<ReturnType<typeof at>>, n = 1): Promise<void> => { await vi.waitFor(() => { expect(d.notes().filter(note => note.outcome !== undefined)).toHaveLength(n) }, 5_000) }
  it('is let in once, by a press at this machine on 允许 in a box that names it and shows the letters its page shows', async () => {
    const d = await at({ press: '允许' }), first = await d.say('hello', { browser: OTHER }) as { confirm: string }
    expect(first).toEqual({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) }); expect(d.typed()).toEqual([]); await press(d)
    expect(d.boxes()).toEqual([{ text: expect.stringContaining(`「${OTHER.name}」`), buttons: ['不允许', '允许'], seconds: 300 }]); expect(d.boxes()[0]!.text).toContain(`短码 ${first.confirm}\n`)
    expect(await d.say('hello', { browser: OTHER })).toEqual({ delivered: 'steered' }); d.startAgain(); expect(await d.say('and again', { browser: OTHER })).toEqual({ delivered: 'queued' }); expect(d.boxes()).toHaveLength(1)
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

it('what shows the terminal of a process is found among those it came from, however they are tied together', async () => {
  const { shownBy } = await at(), all = (...rows: Array<[number, number, string]>) => new Map(rows.map(([pid, parent, name]) => [pid, { pid, parent, name }]))
  expect(shownBy(4, all([1, 0, 'launchd'], [2, 1, 'Terminal'], [3, 2, 'zsh'], [4, 3, 'claude']))).toMatchObject({ pid: 2 }); expect(shownBy(4, all([2, 1, 'tmux: server'], [4, 2, 'claude']))).toMatchObject({ pid: 2 })
  expect([shownBy(4, all([1, 0, 'launchd'], [4, 1, 'claude'])), shownBy(9, all([4, 1, 'claude'])), shownBy(4, all([3, 4, 'zsh'], [4, 3, 'claude']))]).toEqual([undefined, undefined, undefined])
})
