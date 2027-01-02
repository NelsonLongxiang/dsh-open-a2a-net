// @vitest-environment node
/** Words for the turn at hand of Codex where no server of its takes them in: a hook that its user has let run gives them to its model after the next tool (`a2a-net user report`). Codex is made up; the hook is the real one. */
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { codexHook, codexHookStands, codexSteps } from '../../cli/codex-step.mjs'
import { sessionLets } from '../../cli/lets.mjs'
import { nativeRoutes } from '../../cli/session-delivery.mjs'
import { sayer } from '../../cli/say.mjs'
import { indexedReader } from '../../src/reported-chats.ts'
import { eventsPageOf, wordSteps } from '../../src/session-events-page.ts'
import { codexAt, THREAD } from '../codex.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true }) })
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.restoreAllMocks(); vi.unstubAllEnvs() })

type Row = Record<string, any>
const ID = `codex:${THREAD}`, CHROME = { mark: 'a'.repeat(64), name: 'Chrome · 10.0.0.1' }, MORGAN = { kind: 'owner', id: 'u-1', name: 'Morgan' }, HELPER = { kind: 'agent', id: 'mcp:helper', name: '小帮手' }
const OWNERS = '（属主本人从网页发来的话，插在这一轮中间：）\n\n', AGENTS = '（从网页发来的话，插在这一轮中间：）\n\n', LEAD = '（智能体「小帮手」发来的，不是属主本人说的；要属主点头的事，等属主本人。）\n\n'
const STEP = { delivered: 'queued', until: 'step' }, NOW = { delivered: 'steered' }, TURN = { delivered: 'queued', until: 'turn' }, BACK = { ok: true, recalled: true }, READ = { ok: true, recalled: false }
const all = (home: string): Row => JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8')) as Row
/** The clock goes so many times as fast. */
const faster = (times: number): void => { const real = Date.now.bind(Date), begun = real(); vi.spyOn(Date, 'now').mockImplementation(() => begun + (real() - begun) * times) }

/** A session of Codex that is in a turn, and the program beside it. Its user has let the hook run, unless it stands otherwise (`how`). */
async function at(how: string | false = 'trusted', legacy = false) {
  const home = mkdtempSync(join(tmpdir(), 'codex-step-')), codex = codexAt(home, { name: 'codex', legacy }), folder = join(home, 'cli'), file = (name: string): string => join(folder, name), reader = indexedReader('codex', () => false), lets = sessionLets(folder)
  mkdirSync(folder); writeFileSync(file('browsers.json'), JSON.stringify({ [CHROME.mark]: { name: CHROME.name, at: 1, allowed: true, destinations: ['codex'] } })); codex.alone(); vi.stubEnv('A2A_CODEX_BIN', codex.program)
  if (how !== false) { codexHook(home, true); codex.lets(all(home).hooks.PostToolUse[0].hooks[0].command as string, how) }
  codex.starts(); codex.user('plan the trip')
  const dir = join(home, '.a2a', 'codex-hook'), logged: string[] = [], typing = (): boolean => !existsSync(file('no-typing')), notes = (): Row[] => readFileSync(file('said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Row)
  let routes = new Map<string, any>(), program: any, steps: any, n = 0, m = 0
  const begin = (): void => {
    program = sayer(home, folder, (line: string) => { logged.push(line) }, { says: false, lets, typing, native: (id: string) => routes.get(id), logOf: (id: string) => reader.log(home, id.slice('codex:'.length)) } as never)
    steps = codexSteps(home, { ...program.laid, typing, logOf: (id: string) => reader.log(home, id), log: (line: string) => { logged.push(line) } } as never)
  }
  /** What the program does with each report. */
  const reports = async (): Promise<Row> => {
    const rows = await reader.sessions(home, []); routes = await nativeRoutes('codex', rows, { home, reader, skip: [], typing, current: () => true, steps } as never)
    program.settle(rows); await Promise.allSettled(program.flushHeld(rows)); if (routes.size > 0) steps.goOn(); return routes.get(ID)?.ways as Row
  }
  begin(); const ways = await reports()
  return {
    home, codex, dir, file, lets, logged, ways, notes, reports, look: (): void => { steps.look() }, waiting: (id = THREAD): string[] => steps.waiting(id) as string[],
    startAgain: async (): Promise<void> => { begin(); steps.start(); steps.end(); await reports() },
    owner: (text: string, more: object = {}): Promise<Row> => program({ session: ID, text, mode: 'steer', request_id: `o-${String(++n)}`, browser: CHROME, speaker: MORGAN, by: 'd-1', ...more }),
    says: (text: string, more: object = {}): Promise<Row> => program({ session: ID, text, mode: 'steer', request_id: `a-${String(++m)}`, speaker: HELPER, by: 'd-1', ...more }),
    opens: (): void => { lets.open(ID, HELPER, 'd-1', CHROME) }, closes: (): Promise<Row> => { lets.close(ID, HELPER.id); return program.unsay(ID, HELPER.id) },
    /** What lies there, in the order in which it goes in. */
    lies: (where: string): string[] => existsSync(join(dir, where)) ? readdirSync(join(dir, where)).filter(name => name.endsWith('.txt')).sort().map(name => readFileSync(join(dir, where, name), 'utf8')) : [],
    /** What the page tells of as waiting; and what it has of people's words, with whose they are. */
    listed: async (): Promise<string[]> => program.queuedIds(ID, await routes.get(ID).listQueue()).map((one: Row) => one.said),
    page: (): unknown[] => eventsPageOf.codex!(codex.path, { limit: 50, chars: 10_000, whose: (place: number) => program.whose(ID, place) } as never).events.filter((one: Row) => one.type === 'user/message').map((one: Row) => [one.data.content[0].text, one.data.source.request_id, one.data.source.speaker?.name]),
    /** Takes one back, as the report program does. */
    recall: async (said: string, agent?: string): Promise<Row> => { const out = await routes.get(ID).recall(program.lookupQueued(ID, said, 'd-1', agent).queueId); if (out.recalled === true) program.markRecalled(said, ID, 'd-1', agent); return out },
  }
}
const nothing = { wait: [], taken: [], moving: [] }, lie = (d: Awaited<ReturnType<typeof at>>): object => ({ wait: d.lies('wait'), taken: d.lies('taken'), moving: d.lies('moving') })

describe('words for the turn at hand of Codex', () => {
  it('reach its model after the next tool, once, as the owner\'s; until then they are told of as waiting', async () => {
    faster(8); const d = await at(); expect(d.ways).toEqual({ steer: true, queue: true, stop: 'no-server', recall: true })
    expect(await d.owner('take the ferry')).toEqual(STEP); expect(await d.listed()).toEqual(['o-1']); expect(d.codex.waits()).toEqual([]); expect(d.waiting()).toHaveLength(1); expect(d.waiting(THREAD.replace('1071', '2222'))).toEqual([]); for (const name of readdirSync(join(d.dir, 'wait'))) expect(statSync(join(d.dir, 'wait', name)).mode & 0o777).toBe(0o600); expect(d.page()).toEqual([['plan the trip', undefined, undefined]])
    expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`]); expect(await d.listed()).toEqual([]); expect(lie(d)).toEqual(nothing); expect(d.page()).toEqual([['plan the trip', undefined, undefined], ['take the ferry', 'o-1', 'Morgan']])
    expect(await d.codex.tool()).toEqual([]); d.codex.ends(); await d.reports(); expect(d.codex.waits()).toEqual([]); expect(d.logged).toEqual([])
    // The notes have none of the words, and the number they lay there under before they did.
    expect(d.notes().some(note => JSON.stringify(note).includes('ferry'))).toBe(false); expect(d.notes().map(note => [note.do, note.typed, note.delivered])).toEqual([[undefined, true, undefined], ['in-line', undefined, undefined], [undefined, true, 'queued'], [undefined, true, 'queued']])
  }, 20_000)

  it('are told as said where that tool comes at once', async () => {
    const d = await at(), told = d.owner('take the ferry'); await vi.waitFor(() => { expect(d.lies('wait')).toHaveLength(1) }, { timeout: 5_000 }); await d.codex.tool(); expect(await told).toEqual(NOW); d.look(); expect(lie(d)).toEqual(nothing); expect(await d.listed()).toEqual([])
  }, 20_000)

  it('go in letter by letter, whatever stands in them', async () => {
    faster(8); const d = await at(); for (const text of ['先坐船，再走“老路” 🚢\n\t第二行 \\n "quoted" \'single\' $HOME `x` %PATH% \u00e9', `${'很长'.repeat(3_999)}完`]) { await d.owner(text); expect(await d.codex.tool()).toEqual([OWNERS + text]); d.look(); expect(d.page().at(-1)).toEqual([text, expect.stringMatching(/^o-/), 'Morgan']) }
  }, 20_000)

  it('go in one behind each tool, the owner\'s first, and never twice where several tools end at once', async () => {
    faster(8); const d = await at(); d.opens(); await d.says('mind the tide'); await d.owner('take the ferry'); await d.owner('and the late one'); expect(await d.listed()).toEqual(['o-1', 'o-2', 'a-1'])
    expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`]); expect((await Promise.all([d.codex.tool(), d.codex.tool(), d.codex.tool()])).flat().sort()).toEqual([`${AGENTS}${LEAD}mind the tide`, `${OWNERS}and the late one`].sort()); d.look(); expect(lie(d)).toEqual(nothing)
  }, 20_000)

  it('of an agent are that agent\'s on the page and for the model, and come back when the owner closes the session to it', async () => {
    faster(8); const d = await at(); d.opens(); expect(await d.says('mind the tide')).toEqual(STEP); expect(await d.codex.tool()).toEqual([`${AGENTS}${LEAD}mind the tide`]); d.look(); expect(d.page().at(-1)).toEqual([`${LEAD}mind the tide`, 'a-1', HELPER.name])
    await d.says('and the wind'); await d.owner('take the ferry'); expect(await d.closes()).toEqual({ back: ['a-2'], going: [] }); expect(await d.listed()).toEqual(['o-1']); expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`]); expect(await d.codex.tool()).toEqual([])
  }, 20_000)

  it('that are the same twice stand there twice, each under its own number', async () => {
    faster(8); const d = await at(); await d.owner('go on'); await d.owner('go on'); await d.codex.tool(); d.look(); expect(await d.listed()).toEqual(['o-2']); await d.codex.tool(); d.look(); expect(lie(d)).toEqual(nothing); expect(d.page().slice(1)).toEqual([['go on', 'o-1', 'Morgan'], ['go on', 'o-2', 'Morgan']])
    // What stood there before they were said is not theirs.
    await d.owner('plan the trip'); expect(d.lies('wait')).toEqual([`${OWNERS}plan the trip`]); await d.codex.tool(); d.look(); expect(d.page().filter(one => (one as unknown[])[0] === 'plan the trip')).toEqual([['plan the trip', undefined, undefined], ['plan the trip', 'o-3', 'Morgan']])
  }, 20_000)

  it('are not for a helper of the session, whose tools ask the hook too', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); expect(await d.codex.tool({ helper: true })).toEqual([]); expect(d.lies('wait')).toHaveLength(1); expect(await d.codex.tool()).toHaveLength(1)
  }, 20_000)

  it.each([['is not in its settings', false], ['was not let yet', 'untrusted'], ['was changed since', 'modified'], ['is switched off', 'off']] as const)('wait for the end of the turn where the hook %s, as the row says', async (_how, how) => {
    faster(8); const d = await at(how); expect(d.ways).toEqual({ steer: 'no-server', queue: true, stop: 'no-server', recall: true }); expect(await d.owner('take the ferry')).toEqual(TURN); expect(d.codex.waits()).toEqual(['take the ferry']); expect(lie(d)).toEqual(nothing)
    // Once its user lets it, with no new start of anything.
    codexHook(d.home, true); d.codex.lets(all(d.home).hooks.PostToolUse[0].hooks[0].command as string); await vi.waitFor(async () => { expect((await d.reports()).steer).toBe(true) }, { timeout: 5_000 }); expect(await d.owner('and the late one')).toEqual(STEP); expect(await d.codex.tool()).toEqual([`${OWNERS}and the late one`])
  }, 20_000)

  it('go over its server where there is one, and behind a tool only when that one does not take them', async () => {
    faster(8); const d = await at(); d.codex.shares(); await d.owner('take the ferry'); expect(lie(d)).toEqual(nothing); expect(d.page().at(-1)).toEqual(['take the ferry', 'o-1', 'Morgan']); d.codex.shares('refuses'); expect(await d.owner('and the late one')).toEqual(STEP); expect(await d.codex.tool()).toEqual([`${OWNERS}and the late one`])
  }, 20_000)

  it('are a person\'s wherever the record is read; what Codex itself and other hooks put there is not', async () => {
    const { codex } = await at(false), put = (text: string, role = 'developer'): void => { appendFileSync(codex.path, codex.row('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] })) }, people = ['plan the trip', 'take the ferry', `${LEAD}mind the tide`]
    put('<permissions instructions>'); put(`${OWNERS}of its own`, 'user'); put(`see ${OWNERS}there`); put(`${OWNERS}take the ferry`); put(`${AGENTS}${LEAD}mind the tide`); const its = (more: object): unknown[] => eventsPageOf.codex!(codex.path, { limit: 50, chars: 10_000, ...more } as never).events.filter((one: Row) => one.type === 'user/message').map((one: Row) => one.data.content[0].text)
    expect(its({})).toEqual(people); expect(its({ said: true })).toEqual(people); expect(wordSteps('codex', codex.path, 0).steps.filter(step => step.person === true).map(step => step.text)).toEqual(people)
  })

  it('are laid where somebody has cleared the folder away meanwhile, too', async () => {
    faster(8); const d = await at(); rmSync(d.dir, { recursive: true }); expect(await d.owner('take the ferry')).toEqual(STEP); d.look(); expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`])
  }, 20_000)

  it('said for the end of the turn wait there, and so does what is said at rest', async () => {
    faster(8); const d = await at(); expect(await d.owner('take the ferry', { mode: 'queue' })).toEqual(TURN); expect(lie(d)).toEqual(nothing); d.codex.ends(); await d.reports(); expect(await d.owner('and the late one')).toEqual({ delivered: 'queued' }); expect(d.codex.waits()).toEqual(['take the ferry', 'and the late one']); expect(lie(d)).toEqual(nothing)
  }, 20_000)
})

describe('what no tool has taken along', () => {
  it('is told of before what waits for the end of the turn', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry', { mode: 'queue' }); await d.owner('and the late one'); expect(await d.listed()).toEqual(['o-2', 'o-1'])
  }, 20_000)

  it('is taken up at once when the turn is over, where a server has the session open', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); d.codex.shares(); d.codex.ends(); await vi.waitFor(() => { d.look(); expect(d.page().at(-1)).toEqual(['take the ferry', 'o-1', 'Morgan']) }, { timeout: 8_000 }); expect(d.codex.waits()).toEqual([]); expect(lie(d)).toEqual(nothing)
  }, 20_000)

  it('is taken up at once also where that server has the session not open yet, and the turn was stopped', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); d.codex.shares('closed'); d.codex.stops(); await vi.waitFor(() => { d.look(); expect(d.page().at(-1)).toEqual(['take the ferry', 'o-1', 'Morgan']) }, { timeout: 8_000 }); expect(d.codex.waits()).toEqual([]); expect(lie(d)).toEqual(nothing)
  }, 20_000)

  it('is given once also where the same words went in beside it and nothing in its folder can be changed', async () => {
    faster(8); const d = await at(), taken = join(d.dir, 'taken'); await d.owner('go on'); await d.owner('go on'); await Promise.all([d.codex.tool(), d.codex.tool({ meanwhile: () => { chmodSync(taken, 0o500) } })]); d.look(); d.look(); chmodSync(taken, 0o700)
    d.codex.ends(); await new Promise(go => setTimeout(go, 1_500)); d.look(); expect(lie(d)).toEqual(nothing); expect(d.codex.waits()).toEqual([]); expect(d.page().slice(1)).toEqual([['go on', 'o-1', 'Morgan'], ['go on', 'o-2', 'Morgan']])
  }, 20_000)

  it('goes into Codex\' own line when the turn is over, without its first line, under the same number of ours', async () => {
    faster(8); const d = await at(); d.opens(); await d.says('mind the tide'); await d.owner('take the ferry'); d.codex.ends(); await vi.waitFor(() => { d.look(); expect(d.codex.waits()).toHaveLength(2) }, { timeout: 5_000, interval: 5 }); await vi.waitFor(() => { d.look(); expect(lie(d)).toEqual(nothing) }, { interval: 5 }); expect(d.logged).toEqual([])
    expect(d.codex.waits().sort()).toEqual(['take the ferry', `${LEAD}mind the tide`].sort()); expect((await d.listed()).sort()).toEqual(['a-1', 'o-1']); expect(await d.codex.tool()).toEqual([])
    expect(await d.recall('o-1')).toEqual(BACK); expect(await d.closes()).toEqual({ back: ['a-1'], going: [] }); expect(d.codex.waits()).toEqual([])
  }, 20_000)

  it('also when nobody runs the turn any more, though its record has no end of it', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); const old = (ms: number): void => { const then = new Date(Date.now() - ms); utimesSync(d.codex.path, then, then) }; old(3_500_000); d.look(); expect(d.lies('wait')).toHaveLength(1); old(3_700_000); d.look(); await vi.waitFor(() => { expect(d.codex.waits()).toEqual(['take the ferry']) }, { timeout: 5_000 })
  }, 20_000)

  it('also when the turn was stopped while the hook had them already', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); expect(await d.codex.tool({ meanwhile: () => { d.codex.stops() } })).toEqual([]); d.look(); expect(d.lies('taken')).toHaveLength(1)
    await vi.waitFor(() => { d.look(); expect(d.codex.waits()).toEqual(['take the ferry']) }, { timeout: 5_000 }); await vi.waitFor(() => { expect(lie(d)).toEqual(nothing) }); expect(await d.listed()).toEqual(['o-1'])
  }, 20_000)

  it('is given once where another hook of that tool takes minutes, and is not told of as taken back meanwhile', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); let back: Row | undefined
    const first = await d.codex.tool({ meanwhile: async () => { d.look(); const now = Date.now(); vi.mocked(Date.now).mockImplementation(() => now + 600_000); d.look(); vi.mocked(Date.now).mockRestore(); faster(8); back = await d.recall('o-1') } })
    expect(back).toEqual({ ok: false, code: 'recall-unconfirmed' }); d.look(); expect([...first, ...await d.codex.tool()]).toEqual([`${OWNERS}take the ferry`]); expect(lie(d)).toEqual(nothing); expect(d.page().slice(1)).toEqual([['take the ferry', 'o-1', 'Morgan']])
  }, 20_000)

  it('is given once also where its file could not be taken away when it was read, or when it was in the line', async () => {
    faster(8); const d = await at(), shut = (where: string, mode: number): void => { chmodSync(join(d.dir, where), mode) }; await d.owner('take the ferry'); await d.codex.tool({ meanwhile: () => { shut('taken', 0o500) } }); d.look(); expect(d.lies('taken')).toHaveLength(1); expect(d.page().at(-1)).toEqual(['take the ferry', 'o-1', 'Morgan']); expect(await d.listed()).toEqual([])
    await new Promise(go => setTimeout(go, 500)); shut('taken', 0o700); d.look(); expect(lie(d)).toEqual(nothing); expect(await d.codex.tool()).toEqual([])
    await d.owner('and the late one'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.lies('moving')).toHaveLength(1) }, { timeout: 5_000, interval: 2 }); shut('moving', 0o500); await vi.waitFor(() => { expect(d.codex.waits()).toHaveLength(1) }, { timeout: 5_000 }); expect(d.lies('moving')).toHaveLength(1); await new Promise(go => setTimeout(go, 4_500)); d.look(); await new Promise(go => setTimeout(go, 300)); shut('moving', 0o700); d.look(); expect(lie(d)).toEqual(nothing); expect(readdirSync(join(d.dir, 'moving'))).toEqual([]); expect(d.codex.waits()).toEqual(['and the late one']); expect(await d.listed()).toEqual(['o-2'])
  }, 30_000)

  it('stays with the hook that took it while the turn goes on, and goes into Codex\' own line when nothing came of it', async () => {
    const d = await at(); void d.owner('take the ferry'); await vi.waitFor(() => { expect(d.lies('wait')).toHaveLength(1) }, { timeout: 5_000 }); const [name] = readdirSync(join(d.dir, 'wait')); copyFileSync(join(d.dir, 'wait', name!), join(d.dir, 'taken', name!)); rmSync(join(d.dir, 'wait', name!))
    d.look(); faster(1); const now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now + 3_000_000); d.look(); d.look(); expect(d.lies('taken')).toHaveLength(1); d.codex.ends(); d.look(); expect(d.lies('taken')).toHaveLength(1)
    vi.spyOn(Date, 'now').mockImplementation(() => now + 3_002_500); await d.reports(); d.look(); expect(d.lies('taken')).toEqual([]); await vi.waitFor(() => { expect(d.codex.waits()).toEqual(['take the ferry']) }, { timeout: 5_000 })
  }, 20_000)

  it.each([['another turn has begun', (d: Awaited<ReturnType<typeof at>>) => { d.codex.ends(); d.codex.starts('t-2') }, 'wait'], ['its record stood still for an hour', (d: Awaited<ReturnType<typeof at>>) => { const then = new Date(Date.now() - 3_700_000); utimesSync(d.codex.path, then, then) }, 'line']] as const)('comes back from a hook that is gone with it once %s', async (_when, over, to) => {
    faster(8); const d = await at(); await d.owner('take the ferry'); const [name] = readdirSync(join(d.dir, 'wait')); renameSync(join(d.dir, 'wait', name!), join(d.dir, 'taken', name!)); d.look(); expect(d.lies('taken')).toHaveLength(1); over(d); d.look(); await new Promise(go => setTimeout(go, 400)); d.look(); expect(d.lies('taken')).toEqual([])
    if (to === 'wait') expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`]); else await vi.waitFor(() => { expect(d.codex.waits()).toEqual(['take the ferry']) }, { timeout: 5_000 })
  }, 20_000)

  it('is given once also where Codex took it out of its line and a hook of its user\'s prompt still runs, though no receipt came', async () => {
    faster(40); const d = await at(); await d.owner('take the ferry'); d.codex.adds('lost'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.codex.waits()).toHaveLength(1) }, { timeout: 5_000 }); await new Promise(go => setTimeout(go, 400)); d.codex.adds('')
    const [key] = d.codex.drops(); d.codex.starts(); for (const till = performance.now() + 2_500; performance.now() < till; await new Promise(go => setTimeout(go, 50))) { d.look(); expect(d.lies('moving')).toHaveLength(1) }
    expect(await d.recall('o-1')).toEqual({ ok: false, code: 'recall-unconfirmed' }); d.codex.user('take the ferry', key); await vi.waitFor(() => { d.look(); expect(lie(d)).toEqual(nothing) }, { timeout: 5_000 }); expect(await d.codex.tool()).toEqual([]); expect(d.page().slice(1)).toEqual([['take the ferry', 'o-1', 'Morgan']])
  }, 30_000)

  it('is never taken for the same words that wait in its line already: both are there, and each can be taken back', async () => {
    faster(40); const d = await at(); await d.owner('go on', { mode: 'queue' }); await d.owner('go on'); expect(d.codex.waits()).toHaveLength(1)
    d.codex.adds('never'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.codex.asked()).toHaveLength(1) }, { timeout: 5_000 }); await new Promise(go => setTimeout(go, 400)); d.codex.adds('')
    await vi.waitFor(() => { d.look(); expect(d.codex.waits()).toEqual(['go on', 'go on']); expect(lie(d)).toEqual(nothing) }, { timeout: 8_000 }); expect((await d.listed()).sort()).toEqual(['o-1', 'o-2'])
    expect(await d.recall('o-2')).toEqual(BACK); expect(await d.listed()).toEqual(['o-1']); expect(d.codex.waits()).toEqual(['go on'])
  }, 30_000)

  it('waits for a step again where it never came into that line and its session goes from one turn to the next', async () => {
    faster(8); const d = await at(), nap = (ms: number): Promise<void> => new Promise(go => setTimeout(go, ms)); await d.owner('take the ferry'); const now = Date.now(); let on = 0; vi.spyOn(Date, 'now').mockImplementation(() => now + on)
    const next = async (turn: string): Promise<void> => { d.codex.starts(turn); on += 31_000; d.look(); await nap(1_500) }
    d.codex.adds('never'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.codex.asked()).toHaveLength(1) }, { timeout: 5_000 }); await nap(600); d.codex.adds('')
    // At the first look it may still be on its way there, and begin the turn after this one.
    await next('t-2'); expect(d.lies('moving')).toHaveLength(1); await next('t-3'); expect(d.lies('moving')).toHaveLength(1); await next('t-3'); expect(d.lies('moving')).toHaveLength(1)
    await next('t-4'); expect(d.lies('wait')).toHaveLength(1)
    // The next time it is lost there all that begins anew.
    d.codex.adds('never'); d.codex.ends(); on += 31_000; await d.reports(); d.look(); await vi.waitFor(() => { expect(d.codex.asked()).toHaveLength(2) }, { timeout: 5_000 }); await nap(600); d.codex.adds('')
    await next('t-5'); expect(d.lies('moving')).toHaveLength(1); await next('t-6'); expect(d.lies('moving')).toHaveLength(1); await next('t-7'); expect(d.lies('wait')).toHaveLength(1); await d.reports(); expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`]); expect(d.codex.waits()).toEqual([])
  }, 60_000)

  it('is taken on also where the clock goes back while this program runs', async () => {
    const d = await at(), now = Date.now(), c = vi.spyOn(Date, 'now').mockImplementation(() => now + 1_800_000); await d.reports(); c.mockRestore(); utimesSync(join(d.dir, 'on'), new Date(now - 61_000), new Date(now - 61_000)); faster(8); await d.owner('take the ferry'); await d.reports(); vi.mocked(Date.now).mockRestore(); expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`])
  }, 20_000)

  it('goes there the owner\'s first, and what is the same twice keeps two numbers there though no receipt came', async () => {
    faster(40); const d = await at(), ids = (): string[] => readdirSync(join(d.home, '.codex', 'line')); d.opens(); await d.says('mind the tide'); await d.owner('go on'); await d.owner('go on')
    d.codex.adds('lost'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.codex.waits()).toHaveLength(3) }, { timeout: 5_000 }); expect(d.codex.asked()).toEqual(['go on', 'go on', `${LEAD}mind the tide`])
    d.codex.adds(''); await vi.waitFor(() => { d.look(); expect(lie(d)).toEqual(nothing) }, { timeout: 8_000 }); expect(d.codex.waits()).toHaveLength(3); expect((await d.listed()).sort()).toEqual(['a-1', 'o-1', 'o-2']); const was = ids(); expect(await d.recall('o-1')).toEqual(BACK); expect(await d.recall('o-2')).toEqual(BACK); expect(was.length - ids().length).toBe(2); expect(d.codex.waits()).toEqual([`${LEAD}mind the tide`])
  }, 30_000)

  describe('where the same words are somebody else\'s as well', () => {
    const nap = (ms: number): Promise<void> => new Promise(go => setTimeout(go, ms)), clock = (): { on: number } => { const now = Date.now(), c = { on: 0 }; vi.spyOn(Date, 'now').mockImplementation(() => now + c.on); return c }
    type D = Awaited<ReturnType<typeof at>>
    /** The turn ends, and what goes into the line then never arrives there. */
    const loses = async (d: D): Promise<void> => {
      d.codex.adds('never'); d.codex.ends(); d.look()
      await vi.waitFor(() => { expect(d.codex.asked()).toHaveLength(1) }, { timeout: 5_000 }); await nap(700); d.codex.adds('')
    }
    const later = async (d: D, c: { on: number }): Promise<void> => { c.on += 31_000; d.look(); await nap(2_500); d.look() }
    /** How often they are anywhere: read, in the line, or with us. */
    const count = (d: D, text: string): number => d.page().filter(one => (one as unknown[])[0] === text).length + d.codex.waits().filter(one => one === text).length + Object.values(lie(d)).flat().length

    it('does not take the row of those that waited in the line before them for theirs', async () => {
      const d = await at(); await d.owner('go on', { mode: 'queue' }); await d.owner('go on'); const c = clock(); await loses(d); d.codex.drops(); d.codex.starts('t-2'); d.codex.user('go on'); await later(d, c); expect(d.lies('moving')).toHaveLength(1); expect(count(d, 'go on')).toBe(2)
      // Nor is the next one: none of them has their number.
      d.codex.user('go on'); await later(d, c); expect(d.lies('moving')).toHaveLength(1); expect(count(d, 'go on')).toBe(3)
    }, 40_000)

    it('nor those of its user in that line', async () => {
      const d = await at(); await d.owner('go on'); const c = clock(); writeFileSync(join(d.home, '.codex', 'line', '00000000-0000-4000-8000-00000000000a'), 'go on'); await loses(d); await later(d, c); expect(count(d, 'go on')).toBe(2)
      // It goes there again, and only it is taken back.
      c.on += 31_000; await vi.waitFor(() => { d.look(); expect(d.codex.waits()).toHaveLength(2); expect(lie(d)).toEqual(nothing) }, { timeout: 8_000 }); expect(await d.recall('o-1')).toEqual(BACK); expect(readdirSync(join(d.home, '.codex', 'line'))).toEqual(['00000000-0000-4000-8000-00000000000a'])
    }, 40_000)

    it.each([['in the one form of its record', false], ['in the older form', true]] as const)('keeps them where Codex takes the same words out of its line just as they leave, and knows its own by their number (%s)', async (_form, legacy) => {
      const d = await at('trusted', legacy); await d.owner('go on', { mode: 'queue' }); await d.owner('go on'); const c = clock(); d.codex.adds('lost'); d.codex.ends(); d.look(); d.codex.takes(); await vi.waitFor(() => { expect(d.codex.waits()).toEqual(['go on']) }, { timeout: 5_000 }); await nap(700); d.codex.adds('')
      expect(d.lies('moving')).toHaveLength(1); expect(count(d, 'go on')).toBe(3)
      // Somebody takes the first ones back, and Codex takes up ours: that is their row, and they go nowhere else.
      d.codex.starts('t-2'); d.codex.takes(); await later(d, c); expect(lie(d)).toEqual(nothing); expect(count(d, 'go on')).toBe(2); d.codex.ends(); await later(d, c); expect(d.codex.waits()).toEqual([]); expect(d.codex.asked()).toEqual(['go on'])
    }, 40_000)

    it('looks twice after a new start before it puts them there again: they may have left only now', async () => {
      const d = await at(); await d.owner('go on'); const c = clock(); await loses(d); await d.startAgain(); await nap(700); expect(d.lies('moving')).toHaveLength(1); expect(d.codex.asked()).toHaveLength(1)
      // What the one before sent arrives: it is that one, and it stays one.
      d.codex.arrives('go on', readdirSync(join(d.dir, 'moving'))[0]!.split('.')[4]!); await later(d, c); expect(d.codex.waits()).toEqual(['go on']); expect(lie(d)).toEqual(nothing); expect(d.codex.asked()).toHaveLength(1)
    }, 40_000)

    it('has them back at once where Codex does not take them, and tries again only after a while', async () => {
      const d = await at(); await d.owner('go on'); const c = clock(); d.codex.adds('no'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.codex.asked()).toHaveLength(1); expect(d.lies('wait')).toHaveLength(1) }, { timeout: 5_000 }); d.codex.user('go on'); d.look(); await nap(700); expect(d.codex.asked()).toHaveLength(1); expect(count(d, 'go on')).toBe(2)
      await later(d, c); expect(d.codex.asked()).toHaveLength(2); d.codex.adds(''); await later(d, c); expect(d.codex.waits()).toEqual(['go on']); expect(lie(d)).toEqual(nothing)
    }, 40_000)

    it('nor what its user said so before they left', async () => {
      const d = await at(); await d.owner('go on'); d.codex.user('go on'); const c = clock(); await loses(d); d.codex.starts('t-2'); await later(d, c); expect(count(d, 'go on')).toBe(2)
    }, 40_000)

    it('nor the same words that the owner puts into that line after them', async () => {
      const d = await at(); await d.owner('go on'); const c = clock(); await loses(d); d.codex.starts('t-2'); await d.reports(); expect(await d.owner('go on', { mode: 'queue' })).toMatchObject(TURN); await later(d, c); expect(count(d, 'go on')).toBe(2)
    }, 40_000)

    it('nor what was said at the prompt while a hook had them', async () => {
      const d = await at(); await d.owner('go on', { mode: 'queue' }); await d.owner('go on'); const c = clock()
      expect(await d.codex.tool({ meanwhile: () => { d.look(); d.codex.stops(); d.codex.drops(); d.codex.starts('t-2'); d.codex.user('go on'); c.on += 1_000; d.look() } })).toEqual([]); c.on += 5_000; d.look(); expect(count(d, 'go on')).toBe(2)
    }, 40_000)

    it('nor, after a new start, the row of those a hook gave before; two that hooks took at once have a row each', async () => {
      const d = await at(); await d.owner('go on'); await d.owner('go on'); expect(await d.codex.tool()).toHaveLength(1); d.look(); expect(d.lies('wait')).toHaveLength(1); await d.startAgain(); const c = clock()
      expect(await d.codex.tool({ meanwhile: () => { d.look(); d.codex.stops() } })).toEqual([]); c.on += 5_000; d.look(); c.on += 5_000; d.look(); await nap(600); expect(count(d, 'go on')).toBe(2)
    }, 40_000)

    it('keeps them apart also when the program starts anew between the rows of two that were taken at once', async () => {
      const d = await at(); await d.owner('go on'); await d.owner('go on'); const c = clock(), names = readdirSync(join(d.dir, 'wait')); expect(names).toHaveLength(2)
      const size = statSync(d.codex.path).size; for (const name of names) renameSync(join(d.dir, 'wait', name), join(d.dir, 'taken', name.split('.').map((part, n) => n === 3 ? String(size) : part).join('.')))
      appendFileSync(d.codex.path, d.codex.row('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: `${OWNERS}go on` }] })); d.look(); expect(d.lies('taken')).toHaveLength(1); await d.startAgain(); expect(d.lies('taken')).toHaveLength(1)
      d.codex.stops(); d.look(); c.on += 5_000; d.look(); await vi.waitFor(() => { expect(d.codex.waits()).toEqual(['go on']) }, { timeout: 5_000 })
    }, 40_000)
  })

  it.each([['the machine sleeps for two hours', (_d: Awaited<ReturnType<typeof at>>, c: { on: number }) => { c.on += 7_200_000 }], ['its record grows by more than is read of it', (d: Awaited<ReturnType<typeof at>>) => { for (let n = 0; n < 24; n++) appendFileSync(d.codex.path, d.codex.row('response_item', { type: 'function_call_output', call_id: `c${String(n)}`, output: 'x'.repeat(200_000) })) }]] as const)('is given once where another hook of that tool still runs and %s', async (_what, happens) => {
    const d = await at(); await d.owner('take the ferry'); const now = Date.now(), c = { on: 0 }; vi.spyOn(Date, 'now').mockImplementation(() => now + c.on)
    expect(await d.codex.tool({ meanwhile: () => { d.look(); happens(d, c); d.look(); c.on += 3_000; d.look(); c.on += 3_000; d.look(); expect(d.lies('taken')).toHaveLength(1) } })).toEqual([`${OWNERS}take the ferry`]); d.look(); expect(lie(d)).toEqual(nothing); await d.reports(); expect(await d.codex.tool()).toEqual([])
  }, 40_000)

  it('stays on its way while nobody can read that line, and is told of as waiting', async () => {
    faster(40); const d = await at(); await d.owner('take the ferry'); d.codex.adds('lost'); d.codex.ends(); d.look(); await vi.waitFor(() => { expect(d.codex.waits()).toHaveLength(1) }, { timeout: 5_000 }); rmSync(join(d.home, '.codex', 'alone'))
    for (const till = performance.now() + 3_000; performance.now() < till; await new Promise(go => setTimeout(go, 50))) { d.look(); expect(d.lies('moving')).toHaveLength(1) }
    d.codex.alone(); await vi.waitFor(() => { d.look(); expect(lie(d)).toEqual(nothing) }, { timeout: 8_000 }); expect(d.codex.waits()).toEqual(['take the ferry']); expect(await d.listed()).toEqual(['o-1']); expect(await d.recall('o-1')).toEqual(BACK)
  }, 30_000)

  it('is put into that line once, also when nobody knows whether it arrived there', async () => {
    faster(40); const d = await at(); await d.owner('take the ferry'); d.codex.ends()
    // It is in the line, and its receipt is lost; then it is not, and its receipt is lost as well.
    for (const arrives of [true, false]) {
      d.codex.adds(arrives ? 'lost' : 'never'); d.look(); await vi.waitFor(() => { expect(d.lies('moving')).toHaveLength(1) }); await new Promise(go => setTimeout(go, 400)); expect(d.codex.waits()).toHaveLength(arrives ? 1 : 0); expect(await d.listed()).toEqual(arrives ? ['o-1'] : ['o-2'])
      d.codex.adds(''); await vi.waitFor(() => { d.look(); expect(lie(d)).toEqual(nothing); expect(d.codex.waits()).toEqual(['take the ferry']) }, { timeout: 8_000 }); expect(await d.listed()).toEqual([arrives ? 'o-1' : 'o-2']); d.codex.drops()
      if (arrives) { d.codex.starts(); await d.reports(); await d.owner('take the ferry'); d.codex.ends() }
    }
  }, 30_000)
})

describe('taking such words back', () => {
  it('leaves none for the hook; what a tool has taken along is not taken back, and what it has just taken only if nothing comes of it', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); expect(await d.recall('o-1')).toEqual(BACK); expect(await d.codex.tool()).toEqual([]); expect(await d.listed()).toEqual([])
    await d.owner('and the late one'); await d.codex.tool(); expect(await d.recall('o-2')).toEqual(READ)
    // Its line need not be asked for that.
    await d.owner('by the north pier'); let back: Promise<Row> | undefined; await d.codex.tool({ meanwhile: () => { rmSync(join(d.home, '.codex', 'alone')); back = d.recall('o-3') } }); expect(await back).toEqual(READ); d.codex.alone(); expect(d.page().at(-1)).toEqual(['by the north pier', 'o-3', 'Morgan'])
    await d.owner('by the south pier'); await d.codex.tool({ meanwhile: () => { d.codex.stops(); back = d.recall('o-4') } }); expect(await back).toEqual(BACK); expect(lie(d)).toEqual(nothing); expect(d.codex.waits()).toEqual([])
  }, 30_000)

  it('does not say so where their file could not be taken away', async () => {
    faster(8); const d = await at(), shut = (mode: number): void => { chmodSync(join(d.dir, 'wait'), mode) }; await d.owner('take the ferry'); shut(0o500); expect(await d.recall('o-1')).toEqual({ ok: false, code: 'recall-unconfirmed' }); shut(0o700); expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`]); expect(await d.recall('o-1')).toEqual(READ)
  }, 20_000)

  it('says that nobody knows while a hook has them and does not end', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); let back: Row | undefined; await d.codex.tool({ meanwhile: async () => { back = await d.recall('o-1') } }); expect(back).toEqual({ ok: false, code: 'recall-unconfirmed' }); d.look(); expect(d.page().at(-1)).toEqual(['take the ferry', 'o-1', 'Morgan'])
  }, 20_000)
})

describe('the hook', () => {
  it.each([['a space, 中文, %A% and \'q\''], ['a dol$HOME'], ['a quo"te'], ['a back`id`']])('runs in a home folder with %s in its name', name => {
    const home = join(mkdtempSync(join(tmpdir(), 'codex-hook-')), name), dir = join(home, '.a2a', 'codex-hook'), node = Object.getOwnPropertyDescriptor(process, 'execPath')!; mkdirSync(home)
    // Node lies in a folder of such a name as well.
    symlinkSync(process.execPath, join(home, 'node')); Object.defineProperty(process, 'execPath', { ...node, value: join(home, 'node') }); try { codexHook(home, true) } finally { Object.defineProperty(process, 'execPath', node) }
    const log = join(home, `${THREAD}.jsonl`); writeFileSync(log, '{}\n')
    writeFileSync(join(dir, 'on'), ''); writeFileSync(join(dir, 'wait', `${THREAD}.0.1767600000000.0.00000000-0000-4000-8000-000000000001.txt`), 'take the ferry')
    expect(JSON.parse(execFileSync('/bin/sh', ['-c', all(home).hooks.PostToolUse[0].hooks[0].command as string], { input: JSON.stringify({ transcript_path: log }), encoding: 'utf8' }))).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'take the ferry' } })
    expect(readdirSync(join(dir, 'taken'))).toEqual([`${THREAD}.0.1767600000000.3.00000000-0000-4000-8000-000000000001.txt`])
  })

  it('takes nothing where the clock went back after this program was gone, and a new start clears away words half written', async () => {
    const d = await at(), on = join(d.dir, 'on'), then = new Date(Date.now() + 3_600_000); void d.owner('take the ferry'); await vi.waitFor(() => { expect(d.lies('wait')).toHaveLength(1) }, { timeout: 5_000 }); utimesSync(on, then, then); expect(await d.codex.tool()).toEqual([])
    const half = (name: string, age: number): string => { const path = join(d.dir, 'wait', `${name}.txt.new`), at = new Date(Date.now() - age); writeFileSync(path, 'half'); utimesSync(path, at, at); return path }, old = half('old', 61_000), young = half('young', 0); await d.startAgain(); expect([existsSync(old), existsSync(young)]).toEqual([false, true]); expect(d.lies('wait')).toHaveLength(1)
  }, 20_000)

  it('takes nothing while this program is not there, may send nothing, or its home has not heard of this machine for a quarter of an hour', async () => {
    const d = await at(), on = join(d.dir, 'on'), lay = async (): Promise<void> => { const now = Date.now; faster(8); await d.owner('take the ferry'); vi.mocked(Date.now).mockRestore?.(); Date.now = now }; await lay(); expect(existsSync(on)).toBe(true)
    utimesSync(on, new Date(Date.now() - 61_000), new Date(Date.now() - 61_000)); expect(await d.codex.tool()).toEqual([])
    // Somebody has put the file there that stops all sending: it lasts until the next report after that is gone.
    writeFileSync(d.file('no-typing'), ''); d.look(); expect(existsSync(on)).toBe(false); expect(await d.codex.tool()).toEqual([]); rmSync(d.file('no-typing')); d.look(); expect(existsSync(on)).toBe(false); await d.reports(); expect(existsSync(on)).toBe(true)
    const now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now + 901_000); d.look(); expect(existsSync(on)).toBe(false); d.codex.ends(); d.look(); expect(d.lies('wait')).toHaveLength(1); vi.restoreAllMocks(); d.codex.starts(); await d.reports(); expect(await d.codex.tool()).toEqual([`${OWNERS}take the ferry`])
  }, 30_000)

  it('gets nothing of an agent\'s that was closed while nothing could be taken back', async () => {
    faster(8); const d = await at(); d.opens(); await d.says('mind the tide'); writeFileSync(d.file('no-typing'), ''); d.look(); await d.reports(); expect(await d.closes()).toEqual({ back: [], going: ['a-1'] }); rmSync(d.file('no-typing')); d.look(); expect(await d.codex.tool()).toEqual([]); await d.reports(); expect(lie(d)).toEqual(nothing); expect(await d.codex.tool()).toEqual([])
  }, 20_000)

  it('ends at once where nothing waits, without its program, and takes nothing that is still being written', async () => {
    const d = await at(), name = `${THREAD}.0.1767600000000.0.00000000-0000-4000-8000-000000000001.txt`; rmSync(join(d.dir, 'hook.mjs')); expect(await d.codex.tool()).toEqual([]); await d.startAgain(); codexHook(d.home, false); codexHook(d.home, true); writeFileSync(join(d.dir, 'wait', `${name}.new`), `${OWNERS}half`); writeFileSync(join(d.dir, 'wait', name.replace(THREAD, '019b67d2-2222-70a6-b254-0123456789ab')), `${OWNERS}of another`)
    expect(await d.codex.tool()).toEqual([]); expect(readdirSync(join(d.dir, 'wait'))).toHaveLength(2)
  }, 20_000)

  it('leaves alone what this program knows nothing of, and so does this program', async () => {
    faster(8); const d = await at(), name = `${THREAD}.0.1767600000000.0.00000000-0000-4000-8000-000000000001.txt`; writeFileSync(join(d.dir, 'moving', name), `${OWNERS}of another`); writeFileSync(join(d.dir, 'taken', name), `${OWNERS}of another`); d.codex.ends(); await d.reports(); await new Promise(go => setTimeout(go, 300)); d.look(); expect(lie(d)).toEqual({ wait: [], taken: [`${OWNERS}of another`], moving: [`${OWNERS}of another`] }); expect(d.codex.waits()).toEqual([])
  }, 20_000)
})

describe('a new start of this program', () => {
  it('finds what it laid for a step, and what became of it', async () => {
    faster(8); const d = await at(); await d.owner('take the ferry'); await d.startAgain(); expect(await d.listed()).toEqual(['o-1']); expect(await d.codex.tool()).toHaveLength(1); await d.startAgain(); expect(lie(d)).toEqual(nothing); expect(d.page().at(-1)).toEqual(['take the ferry', 'o-1', 'Morgan'])
    await d.owner('and the late one'); d.codex.ends(); await d.startAgain(); await vi.waitFor(() => { expect(d.codex.waits()).toEqual(['and the late one']); expect(lie(d)).toEqual(nothing) }, { timeout: 5_000 }); await d.startAgain(); expect(await d.listed()).toEqual(['o-2']); expect(await d.recall('o-2')).toEqual(BACK)
  }, 30_000)

  it('knows the number of what it laid also where it was ended before it could say what came of it', async () => {
    faster(8); const d = await at(); void d.owner('take the ferry'); await vi.waitFor(() => { expect(d.lies('wait')).toHaveLength(1) }, { timeout: 5_000 }); expect(d.notes()).toHaveLength(2); await d.startAgain(); expect(await d.listed()).toEqual(['o-1']); expect(await d.recall('o-1')).toEqual(BACK)
  }, 20_000)
})

describe('the hook in Codex\' settings', () => {
  const OTHER = { matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] }, files = (home: string): string[] => readdirSync(join(home, '.codex')).filter(name => name.startsWith('hooks.json')).sort()
  it('comes beside the others, once, and goes again; nothing else changes, and there is a copy of how they were', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000); const home = mkdtempSync(join(tmpdir(), 'codex-hook-')), was = { more: 1, hooks: { Stop: [OTHER], PostToolUse: [OTHER] } }, text = JSON.stringify(was); mkdirSync(join(home, '.codex')); writeFileSync(join(home, '.codex', 'hooks.json'), text)
    const { changed, copy } = codexHook(home, true) as { changed: boolean; copy: string }; expect(changed).toBe(true); expect(readFileSync(copy, 'utf8')).toBe(text); expect(codexHook(home, true)).toEqual({ changed: false }); const line = `/bin/sh '${join(home, '.a2a', 'codex-hook', 'hook.sh')}'`
    expect(all(home)).toEqual({ more: 1, hooks: { Stop: [OTHER], PostToolUse: [OTHER, { hooks: [{ type: 'command', command: line, commandWindows: line, timeout: 20, additionalContextLimit: 0 }] }] } })
    expect(codexHook(home, false)).toMatchObject({ changed: true }); expect(all(home)).toEqual(was); expect(codexHook(home, false)).toEqual({ changed: false }); expect(files(home)).toHaveLength(3)
    for (const at of ['.', 'wait', 'taken', 'moving']) expect(statSync(join(home, '.a2a', 'codex-hook', at)).mode & 0o777).toBe(0o700)
  })
  it('leaves a link a link and lets the same people read them; its own folders are its user\'s alone, also those that were there', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-hook-')), link = join(home, '.codex', 'hooks.json'), real = join(home, 'kept.json'), dir = join(home, '.a2a', 'codex-hook'); mkdirSync(join(home, '.codex')); mkdirSync(join(dir, 'wait'), { recursive: true }); chmodSync(dir, 0o755); chmodSync(join(dir, 'wait'), 0o755); writeFileSync(real, '{}'); chmodSync(real, 0o444); symlinkSync(real, link)
    codexHook(home, true); expect(lstatSync(link).isSymbolicLink()).toBe(true); expect(JSON.parse(readFileSync(real, 'utf8')).hooks.PostToolUse).toHaveLength(1); expect(statSync(real).mode & 0o777).toBe(0o444); expect([dir, join(dir, 'wait')].map(at => statSync(at).mode & 0o777)).toEqual([0o700, 0o700]); codexHook(home, false); expect(lstatSync(link).isSymbolicLink()).toBe(true); expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({ hooks: {} })
  })
  it('makes them where there are none, and leaves none of its own behind', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-hook-')); expect(codexHook(home, false)).toEqual({ changed: false }); expect(existsSync(join(home, '.codex'))).toBe(false); expect(codexHook(home, true)).toEqual({ changed: true, copy: undefined }); expect(all(home).hooks.PostToolUse).toHaveLength(1); codexHook(home, false); expect(all(home)).toEqual({ hooks: {} })
  })
  it.each([['no JSON', '{'], ['a list', '[]'], ['another shape', '{"hooks":{"PostToolUse":{}}}']])('stays out of a file that holds %s', (_what, text) => {
    const home = mkdtempSync(join(tmpdir(), 'codex-hook-')), file = join(home, '.codex', 'hooks.json'); mkdirSync(join(home, '.codex')); writeFileSync(file, text); expect(() => codexHook(home, true)).toThrow(text === '{' ? 'JSON' : 'is not as Codex writes it: nothing was changed'); expect(readFileSync(file, 'utf8')).toBe(text); expect(files(home)).toEqual(['hooks.json'])
  })
  it('is told of as Codex has it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-hook-')), codex = codexAt(home, { name: 'codex' }), stands = (): Promise<string | undefined> => codexHookStands(home, codex.program); codex.alone(); expect(await stands()).toBe('absent'); codexHook(home, true); expect(await stands()).toBe('untrusted')
    const line = all(home).hooks.PostToolUse[0].hooks[0].command as string; for (const how of ['trusted', 'modified', 'off']) { codex.lets(line, how); expect(await stands()).toBe(how) }; rmSync(join(home, '.codex', 'alone')); expect(await stands()).toBeUndefined()
  })
})
