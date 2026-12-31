// @vitest-environment node
/** Words for the end of a turn go into the window of their session (`a2a-net user report`) under the same rule as those that go in at once. At a made-up desk. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AT_WORK, BEGAN, deskWith, SCREENS, type Desk } from '../desk.ts'

afterEach(() => { vi.unstubAllEnvs() })
const CHROME = { mark: 'a'.repeat(64), name: 'Chrome · 10.0.0.1' }, MORGAN = { kind: 'owner', id: 'u-1', name: 'Morgan' }
const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`, box = SCREENS['claude-code'], WAITS = { delivered: 'queued', until: 'turn' }
const WAYS = [['the Mac\'s Terminal', 'Terminal'], ['tmux', 'tmux'], ['a console of Windows', 'console']] as const
/** The sign before the box as a tab of the Windows Terminal shows it, and as a classic window does. */
const SIGNS = [['a tab of a terminal', (screen: string) => screen], ['a classic window', (screen: string) => screen.replaceAll('❯', '>')]] as const

/** The program at a desk with a session of Claude Code at rest, where one browser has been let in. */
async function at(by: Desk['by'], first: Partial<Desk> = {}, more: object = {}) {
  const desk = deskWith({ by, ...first }), folder = join(desk.home, 'cli'), notes = join(folder, 'said.jsonl')
  vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
  writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [CHROME.mark]: { name: CHROME.name, allowed: true, ...(by === 'console' ? { destinations: ['window'] } : {}), at: 1 } }))
  const { sayer } = await import('../../cli/say.mjs')
  const program = sayer(desk.home, folder, () => undefined, { stillMs: 100, ...(by === 'console' ? { says: false, consoles: () => ({ pid: process.pid, start: BEGAN }) } : {}), ...more })
  const noted = (): string => existsSync(notes) ? readFileSync(notes, 'utf8') : ''
  let n = 0
  return {
    ...desk, noted,
    /** Its user says this on the page, for the end of the turn or at once. */
    say: (text: string, mode = 'queue'): Promise<object> => program({ session: desk.id, text, mode, request_id: `r-${String(++n)}`, browser: CHROME, speaker: MORGAN, by: 'd-1' }),
    /** The next report, which tells how the session stands: with it goes in what waits. */
    reports: async (state: string, how: object = {}): Promise<void> => { await Promise.all(program.flushHeld([{ id: desk.id, state, ...how }])) },
    recall: (said: string): Promise<object> => program.recallHeld(desk.id, said, 'd-1'),
    held: (): string[] => program.heldQueued(desk.id).map(({ text }: { text: string }) => text),
    /** Why the words waited, one entry each time that changed. */
    whys: (): string[] => noted().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, string>).filter(row => row.do === 'held-why').map(row => row.why!),
    /** What is typed for these words, with the key before them that puts something aside, or without. */
    keys: (text: string, aside = ''): string => `${aside}${pasted(text)}${by === 'console' ? `\n${pasted('（本人从网页发来）')}` : ''}\r`,
  }
}
const ASIDE = '\u0013'

describe('words for the end of a turn', () => {
  it.each(WAYS)('put aside what is half typed, which its program brings back by itself; while somebody writes there they wait: %s', async (_where, by) => {
    const d = await at(by, { screen: box('half') })
    expect(await d.say('go on')).toEqual(WAITS); for (let n = 0; n < 2; n++) await d.reports('working')
    let more = ''; const writes = setInterval(() => { d.set({ screen: box(`half${more += ' a'}`) }) }, 10)
    try { await d.reports('idle') } finally { clearInterval(writes) }
    expect(d.typed()).toEqual([]); expect(d.held()).toEqual(['go on'])
    await d.reports('idle'); expect(d.typed()).toEqual([d.keys('go on', ASIDE)]); expect(d.held()).toEqual([])
    // Each reason is noted once, and nothing of the words.
    expect(d.whys()).toEqual(['busy', 'draft']); expect(d.noted()).not.toContain('go on'); expect(d.noted()).not.toContain('half')
  }, 20_000)
  it.each(WAYS)('wait where what stands there cannot be put aside: half a command, or something beside what was put aside before: %s', async (_where, by) => {
    for (const screen of [box('/compact and'), box('half', { above: '◐ medium · /effort · draft stashed' })]) {
      const d = await at(by, { screen }); await d.say('go on'); await d.reports('idle'); expect(await d.say('and now', 'steer')).toEqual({ code: 'window', why: 'draft' })
      expect(d.typed()).toEqual([]); expect(d.held()).toEqual(['go on']); expect(d.whys()).toEqual(['draft']); expect(d.noted()).not.toContain('held-send')
      d.set({ screen: box() }); await d.reports('idle'); expect(d.typed()).toEqual([d.keys('go on')])
    }
  }, 20_000)
  it.each(SIGNS)('go in beside what Claude Code suggests in a console of Windows, where that has no colour; so do those said at once: %s', async (_which, shown) => {
    for (const hint of ['commit the lids', '/compact']) {
      // Nobody writes there: it is not looked at for a while first.
      const d = await at('console', { screen: shown(box(hint)), ahead: true }, { stillMs: 60_000 })
      await d.say('go on'); await d.reports('idle'); expect(d.typed(), hint).toEqual([d.keys('go on', ASIDE)]); expect(d.held()).toEqual([]); expect(d.whys()).toEqual([])
      d.session(); expect(await d.say('and now', 'steer'), hint).toEqual({ delivered: 'steered' }); expect(d.typed().at(-1)).toBe(d.keys('and now', ASIDE))
    }
    // At the beginning of the second line of what somebody types the cursor says nothing of the first.
    const two = await at('console', { screen: shown(box('/compact and\n  more')), ahead: true, below: 1 }); await two.say('go on'); await two.reports('idle'); expect(two.typed()).toEqual([]); expect(two.whys()).toEqual(['draft'])
    // That key would bring back what was put aside before: into the box, in front of the words.
    const d = await at('console', { screen: shown(box('commit the lids', { above: '◐ medium · /effort · draft stashed' })), ahead: true }); await d.say('go on'); await d.reports('idle'); expect(d.typed()).toEqual([]); expect(d.whys()).toEqual(['draft'])
  }, 20_000)
  it.each(WAYS)('wait for the next end where the session begins something, asks for leave to do it or is closed while its box is looked at: %s', async (_where, by) => {
    for (const [change, why] of [[{ status: 'busy' }, 'busy'], [{ status: 'waiting', waitingFor: 'permission prompt' }, 'dialog'], [AT_WORK['claude-code'], 'busy'], [undefined, 'closed']] as const) {
      let begins: (() => void) | undefined; const d = await at(by, { screen: box('half') }, { stillMs: { valueOf: () => { begins?.(); return 100 } } }), sessions = join(d.home, '.claude', 'sessions')
      await d.say('go on'); begins = () => { if (change === undefined) { rmSync(sessions, { recursive: true }); mkdirSync(sessions) } else if (typeof change === 'string') d.set({ screen: box('half', { foot: change }) }); else d.session({ ...change, statusUpdatedAt: Date.now() }) }; await d.reports('idle'); expect(d.typed()).toEqual([]); expect(d.held()).toEqual(['go on']); expect(d.whys()).toEqual([why])
      // Told so by its row it is not even looked at. What waits in the window itself goes first.
      begins = undefined; d.set({ screen: box('half') }); await d.reports('stopped', { why: 'dialog' }); expect(d.whys().at(-1)).toBe('dialog'); d.session(); await d.reports('idle', { queued: 1 }); expect(d.typed()).toEqual([]); expect(d.whys().at(-1)).toBe('busy')
      await d.reports('idle'); expect(d.typed()).toEqual([d.keys('go on', ASIDE)])
    }
  }, 20_000)
  it('stay out when they are taken back while the box is looked at', async () => {
    let back: Promise<object> | undefined; const d = await at('Terminal', { screen: box('half') }, { stillMs: { valueOf: () => { back ??= d.recall('r-1'); return 100 } } })
    await d.say('go on'); await d.reports('idle'); expect(await back).toEqual({ ok: true, recalled: true }); expect(d.typed()).toEqual([]); expect(d.held()).toEqual([])
  })
  it('go in where the session has asked its user something: they may be the answer', async () => {
    const d = await at('Terminal'); await d.say('the red one'); await d.reports('idle', { waiting: [{ what: 'which of them?', since: 1 }] }); expect(d.typed()).toEqual([d.keys('the red one')])
  })
  it('are brought to a session that is told as at work once nothing has come of it for ten minutes, unless its window shows that its turn goes on', async () => {
    const began = Date.now(); let clock = began; const d = await at('Terminal', { screen: box('', { foot: AT_WORK['claude-code'] }) }, { now: () => clock }), reports = (): Promise<void> => d.reports('working', { mtimeMs: began })
    d.session({ status: 'busy', statusUpdatedAt: began }); await d.say('go on')
    clock += 10 * 60_000; await reports(); expect(d.typed()).toEqual([])
    d.set({ screen: box() }); clock -= 1; await reports(); expect(d.typed()).toEqual([])
    clock += 1; await reports(); expect(d.typed()).toEqual([d.keys('go on')]); expect(d.held()).toEqual([]); expect(d.whys()).toEqual(['busy']); expect(d.noted()).toContain('"do":"held-sent"'); expect(d.noted()).toContain('"delivered":"steered"')
  }, 20_000)
})
