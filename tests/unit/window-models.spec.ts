// @vitest-environment node
/** The model and the thinking level of a Claude Code session in a window, as its owner chooses them on the page: in the window's own list, for that session only, and told as the session says it. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AT_WORK, BEGAN, CONSOLE, deskWith, SCREENS, type Desk } from '../desk.ts'
import { ROWS } from '../picker.ts'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'darwin' }))
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

const OWNER = { kind: 'owner' as const, id: 'u-1', name: 'Morgan' }, CLAUDE = SCREENS['claude-code'], ESCAPE = '\x1b[27u'
/** A session at rest whose window has the list with its first row in use, and what chooses there. */
async function at(by: 'tmux' | 'Terminal' | 'console', first: Partial<Desk> = {}, more: object = {}) {
  const desk = deskWith({ by, picks: { rows: ROWS, has: 0 }, ...first }), folder = join(desk.home, 'cli'), logged: string[] = []
  vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
  const { sayer } = await import('../../cli/say.mjs'), { windowModels } = await import('../../cli/model.mjs')
  const consoles = (id: string): object | undefined => id === `claude-code:${CONSOLE}` ? { pid: process.pid, start: BEGAN } : undefined
  const say = sayer(desk.home, folder, (line: string) => { logged.push(line) }, { ...(by === 'console' ? { says: false, consoles } : {}), ...more }), models = windowModels(folder, { say, logOf: () => desk.record })
  return {
    ...desk, folder, logged, say, models, of: () => models.of(desk.id), choose: (model: string, effort?: string, speaker: object = OWNER) => models.choose(desk.id, { model, effort }, speaker, 'n-1'),
    works: () => { desk.session({ status: 'busy', statusUpdatedAt: Date.now() }); desk.set({ screen: CLAUDE(first.screen === undefined ? '' : 'half a line', { foot: AT_WORK['claude-code'] }) }) },
    notes: () => existsSync(join(folder, 'said.jsonl')) ? readFileSync(join(folder, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>) : [],
  }
}
/** What an answer of the session says of its model. */
const answers = (model: string, effort: string): object => ({ type: 'assistant', effort, message: { model, content: [{ type: 'text', text: 'done' }] } }), said = (text: string): object => ({ type: 'user', message: { content: text }, origin: { kind: 'human' } })
const [DEFAULT, FABLE] = [{ provider: 'claude-code', model: 'default', name: 'Opus 5.6' }, { provider: 'claude-code', model: 'fable', name: 'Fable 5.2' }]
/** A clock that runs so much faster from now on: what waits for seconds waits for less. */
const faster = (times: number): void => { const real = Date.now.bind(Date), begun = real(); vi.spyOn(Date, 'now').mockImplementation(() => begun + (real() - begun) * times) }
/** The list is closed again, with nothing typed into it that nobody wanted. */
const over = (desk: { now(): Desk }): void => { const { picks } = desk.now(); expect(picks!.wrong).toBeUndefined(); expect(picks!.at).toBeUndefined() }

describe.each(['tmux', 'Terminal', 'console'] as const)('in a window of %s', by => {
  it('is chosen beside half a line, for this session only, and told as its log has it', async () => {
    const its = await at(by, { screen: CLAUDE('half a line') })
    expect(await its.choose('fable', 'high')).toEqual({ ok: true, was: { ...DEFAULT, effort: 'medium' }, current: { ...FABLE, effort: 'high' } })
    expect(its.typed()[0]).toBe('\u0013\x1b[200~/model\x1b[201~\r')
    expect([its.now().screen, its.now().picks!.has, its.now().picks!.level]).toEqual([CLAUDE('half a line'), 2, 'high'])
    expect(its.notes()).toEqual([{ at: expect.any(String), do: 'model', session: its.id, window: expect.any(String), request_id: 'n-1' }])
    over(its)
  })
  it('counts from the next answer where it is at work, though its log does not say it yet', async () => {
    const its = await at(by, { picks: { rows: ROWS, has: 0, asks: 'Switch model?' } })
    its.log(said('go')); its.log(answers('claude-opus-5-6', 'medium')); its.works()
    expect(await its.choose('fable')).toMatchObject({ ok: true, current: FABLE, from: { model: 'next', effort: 'turn' } })
    // The turn at hand goes on with what it had.
    its.log(answers('claude-opus-5-6', 'medium'))
    expect(its.of().current).toMatchObject(FABLE)
    expect(its.models.now(its.id, { state: 'working', model: 'claude-opus-5-6', effort: 'medium' })).toMatchObject({ state: 'working', model: 'claude-fable-5-2' })
    // What it says after the next words counts again, whatever it is.
    its.log(said('and now')); expect(its.of().current).toMatchObject(FABLE); its.log(answers('claude-sonnet-5-6', 'max'))
    expect(its.models.now(its.id, { model: 'claude-sonnet-5-6', effort: 'max' })).toEqual({ model: 'claude-sonnet-5-6', effort: 'max' })
    expect(its.of().current).toEqual({ provider: 'claude-code', model: 'sonnet', name: 'Sonnet 5.6', effort: 'max' })
    over(its)
  })
  it('is told on with its level, also when the list is opened once more and the same left in use', async () => {
    const its = await at(by); its.log(said('go')); its.log(answers('claude-opus-5-6', 'medium')); its.works()
    expect(await its.choose('sonnet', 'low')).toMatchObject({ ok: true, from: { model: 'next', effort: 'turn' } })
    its.session(); its.set({ picks: its.now().picks, screen: CLAUDE('') })
    for (const model of ['none-such', 'sonnet']) { await its.choose(model, 'low'); expect(its.of().current).toEqual({ provider: 'claude-code', model: 'sonnet', name: 'Sonnet 5.6', effort: 'low' }) }
    over(its)
  })
  it('stays as it was where the list has no such model, and the ones it has are told', async () => {
    const its = await at(by), told = await its.choose('claude-opus-4-1')
    expect(told).toMatchObject({ ok: false, code: 'model-unavailable' })
    expect(told.models.map(({ id }: { id: string }) => id)).toEqual(['default', 'opus', 'fable', 'sonnet', 'haiku', 'team/planner-one'])
    expect(its.typed().at(-1)).toBe(by === 'Terminal' ? 's\r' : ESCAPE)
    expect(its.now().picks!.has).toBe(0); over(its)
  })
})

it.each(['tmux', 'Terminal', 'console'] as const)('types what leaves the list once where the window of %s draws it three seconds late: the turn goes on, and what stands half typed there is not sent', async by => {
  const its = await at(by, { screen: CLAUDE('half a line'), picks: { rows: ROWS, has: 0, lags: [0, 600] } }); its.works(); faster(5)
  expect(await its.choose('default', 'medium')).toMatchObject({ ok: true, current: { ...DEFAULT, effort: 'medium' } })
  expect(its.typed().slice(1)).toEqual([by === 'Terminal' ? 's\r' : ESCAPE]); expect(readFileSync(its.record, 'utf8')).toBe(''); over(its)
})
it('types nothing more where its list does not come, or is long in coming', async () => {
  const none = await at('tmux', { takes: 'box once' }); faster(8)
  expect(await none.choose('sonnet')).toEqual({ ok: false, code: 'window', why: 'view' }); expect(none.typed()).toEqual(['\x1b[200~/model\x1b[201~\r'])
  vi.restoreAllMocks(); const its = await at('tmux', { picks: { rows: ROWS, has: 0, lags: [800] } }); faster(8)
  expect(await its.choose('default', 'medium')).toMatchObject({ ok: true }); expect(its.typed()).toEqual(['\x1b[200~/model\x1b[201~\r', ESCAPE]); over(its)
})
it('goes on where a look at the window goes wrong', async () => {
  const its = await at('tmux', { picks: { rows: ROWS, has: 0, lags: [200, 200, 200], blind: true } })
  expect(await its.choose('sonnet')).toMatchObject({ ok: true, current: { model: 'sonnet' } }); over(its)
})
it('has an end, whatever the window does: whoever asks for it waits no longer than half a minute', async () => {
  const its = await at('tmux'); faster(20); let took = 0
  await its.say.pick(its.id, 'n-1', async ({ until }: { until: (is: () => Promise<boolean>, ms: number) => Promise<boolean> }) => { const from = Date.now(); for (let n = 0; n < 3; n++) expect(await until(async () => false, 60_000)).toBe(false); took = Date.now() - from })
  expect(took).toBeGreaterThan(17_000); expect(took).toBeLessThan(25_000)
})

describe('without a key typed', () => {
  it.each([
    ['said by somebody for its owner', 'owner-voice-required', {}, { ...OWNER, via: { id: 'd-1', name: 'Robin' } }],
    ['said by another', 'owner-voice-required', {}, { kind: 'agent', id: 'a-1', name: 'helper' }],
    ['half a command stands there, which nothing brings back', 'draft', { screen: CLAUDE('/comp') }, OWNER],
    ['the window shows something else', 'view', { screen: '$ ls\n' }, OWNER],
  ])('it is refused: %s', async (_what, code, first, speaker) => {
    const its = await at('tmux', first)
    expect(await its.choose('fable', undefined, speaker)).toEqual({ ok: false, ...(code === 'owner-voice-required' ? { code } : { code: 'window', why: code }) })
    expect(its.typed()).toEqual([])
  })
  it('it is refused while the session asks something in its window, stands in a menu, has ended, or nothing may be typed', async () => {
    const its = await at('tmux'), refused = async (why: string): Promise<void> => { expect(await its.choose('fable')).toEqual({ ok: false, code: 'window', why }); expect(its.typed()).toEqual([]) }
    its.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() }); await refused('dialog')
    its.session({ status: 'waiting', waitingFor: 'input needed', statusUpdatedAt: 1 }); await refused('dialog')
    its.session({ status: 'waiting', waitingFor: 'dialog open', statusUpdatedAt: Date.now() }); await refused('dialog')
    its.session(); writeFileSync(join(its.folder, 'no-typing'), ''); await refused('off')
  })
})

it('is not called done when nothing says so, and what the page shows then is what the log has', async () => {
  const its = await at('tmux', { picks: { rows: ROWS, has: 0, silent: true } })
  its.log(said('go')); its.log(answers('claude-opus-5-6', 'medium'))
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now += 200)
  expect(await its.choose('fable', 'max')).toEqual({ ok: false, code: 'model-unconfirmed' })
  expect(its.of().current).toMatchObject({ name: 'Opus 5.6', effort: 'medium' })
})
it.each([
  ['another model', 'Set model to `Fable 5.3` for this session only with `max` effort', false],
  ['another level', 'Set model to `Fable 5.2` for this session only with `low` effort', false],
  ['another model at work, cut short', 'Set model to Fable 5.3 for this sess…', true],
  ['another level at work, cut short', 'Set model to Fable 5.2 for this session only with low eff…', true],
  ['no more than how each of them begins', 'Set model to…', true],
])('is not called done where the session says %s', async (_what, line, works) => {
  const its = await at('tmux', { picks: { rows: ROWS, has: 0, silent: true } }), real = Date.now.bind(Date); let ahead = 0
  its.log(said('go')); if (works) its.works()
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead)
  const choice = its.choose('fable', 'max'); await vi.waitFor(() => { expect(its.now().picks).toMatchObject({ has: 2 }); over(its) }, { timeout: 10_000, interval: 20 })
  if (works) its.set({ picks: its.now().picks, screen: CLAUDE('', { above: line, foot: AT_WORK['claude-code'] }) })
  else its.log({ type: 'user', message: { content: `<local-command-stdout>${line}</local-command-stdout>` } })
  await new Promise(go => { setTimeout(go, 300) }); ahead = 10_000
  expect(await choice).toEqual({ ok: false, code: 'model-unconfirmed' })
})
it.each([58, 34])('is known at work also where a narrow window has room for no more than %s letters of what it says', async wide => {
  const its = await at('tmux', { picks: { rows: ROWS, has: 0, wide } }); its.log(said('go')); its.works()
  expect(await its.choose('haiku', 'max')).toMatchObject({ ok: true, current: { name: 'Haiku 5.5', effort: 'max' }, from: { model: 'next', effort: 'turn' } })
  expect(its.now().screen).toContain('…'); over(its)
})
it.each([
  ['none, where it has none', { efforts: [] }, 0, undefined], ['the highest it has', { efforts: ['low', 'medium', 'high'] }, 0, 'high'],
  ['none, where it says nothing of it', { efforts: ['low', 'medium', 'high'] }, 'high', undefined], ['the one it had before', {}, 'max', 'max'],
] as const)('has the level in the Terminal that the session names there, as its list was not seen with that model: %s', async (_what, more, level, effort) => {
  const its = await at('Terminal', { picks: { rows: [...ROWS, { name: 'team/old', note: 'Custom model', is: 'team/old', ...more }], has: 0, ...(level ? { level } : {}) } })
  expect(await its.choose('team/old', 'max')).toEqual({ ok: true, was: { ...DEFAULT, effort: level || 'medium' }, current: { provider: 'claude-code', model: 'team/old', name: 'team/old', ...(effort ? { effort } : {}) } }); over(its)
})
it('tells of a choice made at work what its user does in the window afterwards: another level, another model, and one that nothing in its log says', async () => {
  const its = await at('tmux'), hand = (words: string): void => { its.log({ type: 'user', message: { role: 'user', content: `<local-command-stdout>${words}</local-command-stdout>` } }) }, look = (): unknown => { const { name, effort } = its.of().current; return [name, effort] }
  // The page asks again and again, also while nothing new is said.
  const now = (): unknown => { const told = look(); expect(look()).toEqual(told); return told }
  its.log(said('go')); its.log(answers('claude-opus-5-6', 'medium')); its.works(); await its.choose('sonnet'); expect(now()).toEqual(['Sonnet 5.6', 'medium'])
  // A level that nobody has named goes with its model, one that was named stays.
  hand('Set model to `Haiku 5.5` for this session only'); expect(now()).toEqual(['Haiku 5.5', undefined]); hand('Set effort level to low (this session only): Quick'); hand('Set model to `Sonnet 5.6` for this session only'); expect(now()).toEqual(['Sonnet 5.6', 'low'])
  its.works(); await its.choose('fable', 'high'); hand('Set model to `Sonnet 5.6` for this session only'); expect(now()).toEqual(['Sonnet 5.6', 'high'])
  its.works(); await its.choose('fable', 'high'); its.log(answers('claude-sonnet-5-6', 'high')); expect(now()).toEqual(['Fable 5.2', 'high']); its.log(answers('claude-fable-5-2', 'high')); expect(now()).toEqual(['Fable 5.2', 'high']); its.log(answers('claude-opus-5-6', 'max')); expect(now()).toEqual(['Opus 5.6', 'max'])
})
it.each(['before 3.7', 'since 3.7'] as const)('reaches a window of a tmux %s, whatever that does with control characters', async tmux => {
  const its = await at('tmux', { tmux }), complaints = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  expect(await its.choose('haiku', 'low')).toMatchObject({ ok: true, current: { name: 'Haiku 5.5', effort: 'low' } })
  expect(its.typed().join('')).not.toContain('^')
  expect([its.logged, complaints.mock.calls]).toEqual([[], []]); over(its)
})
it('leaves the list again also when nothing is to be typed any more, and chooses nothing then', async () => {
  let desk: { now(): Desk } | undefined
  const its = desk = await at('tmux', {}, { typing: () => desk?.now().picks!.at === undefined })
  expect(await its.choose('fable', 'max')).toEqual({ ok: false, code: 'window', why: 'off' })
  expect(its.typed()).toEqual(['\x1b[200~/model\x1b[201~\r', ESCAPE])
  expect(its.now().picks!.has).toBe(0); over(its)
})

describe('what there is to choose from', () => {
  it('begins with the names that are always there and the model its log has', async () => {
    const its = await at('tmux')
    expect(its.of()).toEqual({ ok: true, models: ['Opus', 'Fable', 'Sonnet', 'Haiku'].map(name => expect.objectContaining({ provider: 'claude-code', id: name.toLowerCase(), name })) })
    its.log(said('go')); its.log(answers('claude-opus-4-7', 'xhigh'))
    const { current, models } = its.of()
    expect(current).toEqual({ provider: 'claude-code', model: 'claude-opus-4-7', name: 'Opus 4.7', effort: 'xhigh' })
    expect(models.at(-1)).toMatchObject({ id: 'claude-opus-4-7', name: 'Opus 4.7', defaultEffort: 'xhigh' })
    expect(models[0].efforts).toEqual([{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'xHigh' }, { id: 'max', name: 'Max' }])
    expect(its.typed()).toEqual([])
  })
  it('is what the window showed from then on; other sessions get that too, but for what somebody has set up for this one', async () => {
    const its = await at('tmux'); await its.choose('team/planner-one', 'high')
    const ids = (session: string): string[] => its.models.of(session).models.map(({ id }: { id: string }) => id)
    expect(ids(its.id)).toEqual(['default', 'opus', 'fable', 'sonnet', 'haiku', 'team/planner-one'])
    expect(its.of()).toMatchObject({ current: { model: 'team/planner-one', name: 'team/planner-one', effort: 'high' }, models: [{ id: 'default', name: 'Default (recommended)', note: 'Use the default model (currently Opus 5.6) · $4/$20 per Mtok', defaultEffort: 'medium' }, {}, {}, {}, {}, { efforts: { length: 5 }, defaultEffort: 'high' }] })
    const file = join(its.folder, 'models.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, 'utf8')).not.toContain('planner')
    vi.resetModules(); const { windowModels } = await import('../../cli/model.mjs'), again = windowModels(its.folder, { say: undefined, logOf: () => undefined })
    expect(again.of('claude-code:two')).toMatchObject({ ok: true, models: [{ id: 'default' }, { id: 'opus' }, { id: 'fable' }, { id: 'sonnet' }, { id: 'haiku' }] })
    writeFileSync(file, '{"half'); expect(again.of('claude-code:two').models).toHaveLength(4)
  })
})
