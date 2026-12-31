/** The owner empties a session in place: what hangs on it is there afterwards, or it is said what is not. */
import { AsyncResource } from 'node:async_hooks'
import { expect, it, vi } from 'vitest'
import { keptKey } from '../../src/user-session-queue.ts'
import { SessionResets, type ResetAgent, type ResetGoals, type ResetPlugin, type SessionReset, type SessionResetDeps } from '../../src/user-session-reset.ts'

const ID = 'session-aaaaaaaa11112222', OTHER = 'session-bbbbbbbb33334444'
type Goal = { objective: string; phase: string; maxGoalRounds: number; blockedReason?: unknown }
type Message = { id: string; content: Array<{ type: string; text: string }> }
const words = (id: string): Message => ({ id, content: [{ type: 'text', text: `say ${id}` }] })
const MODEL = { provider: 'p', model: 'large', reasoningEffort: 'high' }, OWN = { provider: 'p', model: 'the default' }
const PLANS = { active: true, pending: false }, NO_PLAN = { active: false, pending: false }

/** A host with one session, whose log can be emptied. `did` says what was done to it, in order. */
function bench(more: { stopped?: boolean; goal?: Goal; armed?: boolean; permission?: string; plan?: { active: boolean; pending: boolean }; now?: string[]; next?: string[]; kept?: string[]; loaded?: boolean; last?: Array<[string, SessionReset]>; deps?: Partial<SessionResetDeps>; plugin?: Partial<ResetPlugin> } = {}) {
  const did: string[] = [], warned: string[] = [], last = new Map(more.last), kept = [...more.kept ?? []]
  let loaded = more.loaded !== false
  const log = { model: MODEL as typeof OWN | typeof MODEL, permission: more.permission ?? 'read-only', plan: more.plan ?? NO_PLAN, goal: more.goal as Goal | undefined, armed: more.armed === true, stopped: more.stopped === true, nextStep: (more.now ?? []).map(words), nextTurn: (more.next ?? []).map(words) }
  const does = { select: (choice: typeof MODEL) => { did.push(`model ${choice.model}`); log.model = choice }, followup: (m: Message) => { did.push(`followup ${m.id}`); log.nextTurn.push(m) } }
  // As the host does: another object each time it is loaded, and the same as long as it is.
  const made = () => ({
    status: 'idle', inbox: { get nextStep() { return log.nextStep }, get nextTurn() { return log.nextTurn } }, model: { current: () => log.model, select: (choice: typeof MODEL) => { does.select(choice) } },
    inject: (m: Message) => { did.push(`inject ${m.id}`); log.nextStep.push(m) }, followup: (m: Message) => { does.followup(m) },
  })
  let agent = made()
  const load = async (): Promise<ResetAgent> => { if (!loaded) agent = made(); loaded = true; return agent as unknown as ResetAgent }
  const from = (phase: string): Goal => { if (log.goal?.phase !== 'active') throw new Error('not active'); return { ...log.goal, phase } }
  const goals = {
    get: () => log.goal && { id: 'g', revision: 1, ...log.goal, activation: log.armed ? 'armed' : 'disarmed' },
    create: (_: unknown, { objective, maxGoalRounds }: Goal) => { if (log.goal !== undefined) throw new Error('there is one already'); did.push('goal'); log.goal = { objective, maxGoalRounds, phase: 'active' }; log.armed = true; return { id: 'g', revision: 1 } },
    pause: () => { log.goal = from('paused'); log.armed = false }, block: (_: unknown, __: unknown, blockedReason: unknown) => { log.goal = { ...from('blocked'), blockedReason }; log.armed = false }, disarm: () => { log.armed = false }, resume: () => { did.push('goes on'); log.armed = true },
  }
  const plugin: ResetPlugin = {
    sessionResetDryRun: async () => ({ canReset: true, totalTurns: 7, messages: 34, k: 12 }), sessionResetRecoveryStatus: () => ({ operations: [], issues: [] }), sessionResetResume: async () => { did.push('put back') },
    sessionResetExecute: async ({ sessionId, confirmShortId }) => { did.push(`emptied ${sessionId} ${confirmShortId}`); Object.assign(log, { model: OWN, permission: 'the default', plan: NO_PLAN, goal: undefined, armed: false, stopped: false, nextStep: [], nextTurn: [] }); loaded = false; return { forkId: 'session-backup' } }, ...more.plugin,
  }
  const deps: SessionResetDeps = {
    plugin: () => plugin, agent: () => loaded ? agent as unknown as ResetAgent : undefined, moving: () => false, mayNotLoad: () => undefined, activity: async () => [{ kind: 'schedule', items: [{ label: 'every morning' }] }], schedules: () => undefined,
    projections: async () => ({ goal: log.goal === undefined ? null : { goal: log.goal }, modelSelection: { next: log.model }, permissions: { currentValue: log.permission }, plan: log.plan, inbox: { 'next-turn': [...log.nextTurn], 'next-step': [...log.nextStep] }, stopped: log.stopped || resets.restsSince(ID) !== undefined }),
    goals: () => goals as unknown as ResetGoals, hasModel: async () => {}, may: name => ['read-only', 'the default'].includes(name), permit: (_, name) => { did.push(`may ${name}`); log.permission = name }, plan: async () => { did.push('plans'); log.plan = PLANS }, alone: async (_, work) => { did.push('alone'); try { await work() } finally { did.push(resets.shut(ID) ? 'left alone' : 'no longer alone') } },
    load: async () => { did.push('loaded'); return await load() }, letGo: async () => { did.push('let go of'); loaded = false; return true }, emptied: id => { did.push(`begins anew ${id}`) },
    waiting: () => log.nextStep.length + log.nextTurn.length + kept.length, takeBack: async (_, { text }) => { did.push(`taken back ${text}`); const others = ({ content }: Message): boolean => content[0]!.text !== text; log.nextStep = log.nextStep.filter(others); log.nextTurn = log.nextTurn.filter(others); deps.kept.drop(ID, word => word === text) },
    kept: { of: () => [...kept], drop: (_, is) => { const at = kept.findIndex(is); if (at >= 0) kept.splice(at, 1); return at >= 0 } }, say: (_, word) => { did.push(`say ${String(word)}`) }, last, warn: message => { warned.push(message) }, ...more.deps,
  }
  const resets = new SessionResets(deps), { projections } = deps, read = vi.spyOn(deps, 'projections')
  return { resets, read, projections, plugin, goals, does, did, warned, log, get agent() { return agent as unknown as ResetAgent }, last, kept, load, unload: () => { loaded = false; log.armed = false; log.nextTurn = [] }, run: async (queue?: 'keep' | 'drop') => { const begun = resets.begin(ID, queue, () => true); await resets.over(ID); return 'status' in begun ? begun : last.get(ID)! } }
}

it('says beforehand what there is and whether it can be reset, and changes nothing', async () => {
  const b = bench({ goal: { objective: 'count', phase: 'paused', maxGoalRounds: 3 }, now: ['n1'], next: ['w1', 'w2'] })
  expect(await b.resets.look(ID)).toEqual({ can: true, turns: 7, messages: 34, keeps: 12, queued: 3, schedules: ['every morning'], goal: { objective: 'count', phase: 'paused' }, model: MODEL, permission: 'read-only' })
  expect(await bench({ plan: PLANS, plugin: { sessionResetDryRun: async () => ({ canReset: true, totalTurns: null }) } }).resets.look(ID)).toMatchObject({ can: true, turns: null, plan: true })
  expect(b.did).toEqual([]); expect(b.last.size).toBe(0)
})

it('says when the plugin has deleted the backup again', async () => {
  const b = bench(), empty = b.plugin.sessionResetExecute
  expect(await b.run()).toHaveProperty('backupDeleted', undefined)
  b.plugin.sessionResetExecute = async asked => ({ ...await empty(asked), backupDeleted: true })
  expect(await b.run()).toMatchObject({ step: 'done', backup: 'session-backup', backupDeleted: true })
})

/** The host's list of schedules: one of each session, and one that begins a session of its own. The method is its class's, as the host has it. */
class Schedules {
  async edit(): Promise<void> { throw new Error('nothing is due') }
  async catalog(..._: readonly unknown[]): Promise<Array<{ id: string; target: { kind: string; sessionId?: string } }>> { return [{ id: 'one', target: { kind: 'session', sessionId: ID } }, { id: 'other', target: { kind: 'session', sessionId: OTHER } }, { id: 'new', target: { kind: 'new' } }] }
}

it('has the plugin told of none of the schedules of the session it empties, and hides them from nobody else', async () => {
  const list = new Schedules(), ids = async (): Promise<string[]> => (await list.catalog()).map(({ id }) => id), all = ['one', 'other', 'new'], elsewhere = AsyncResource.bind(ids)
  const b = bench({ deps: { schedules: () => list } }), empty = b.plugin.sessionResetExecute, seen: Record<string, string[][]> = { [ID]: [], [OTHER]: [] }, go: Record<string, () => void> = {}, left: Record<string, () => Promise<string[]>> = {}
  b.plugin.sessionResetExecute = async asked => {
    const { sessionId } = asked, looks = async (): Promise<void> => { seen[sessionId]!.push(await ids()); expect(await elsewhere()).toEqual(all) }
    left[sessionId] = AsyncResource.bind(ids); await looks(); await new Promise<void>(open => { go[sessionId] = open }); await looks()
    return await empty(asked)
  }
  for (const id of [ID, OTHER]) b.resets.begin(id, undefined, () => true)
  await vi.waitFor(() => { expect(Object.keys(go)).toHaveLength(2) }); expect(await ids()).toEqual(all)
  // One is over: the other's are still passed over for it, and what the plugin began for the first and left behind sees all again.
  go[ID]!(); await b.resets.over(ID); expect(b.last.get(ID)).toMatchObject({ step: 'done' }); expect(await left[ID]!()).toEqual(all); expect(await left[OTHER]!()).toEqual(['one', 'new'])
  go[OTHER]!(); await b.resets.over(OTHER)
  expect(seen).toEqual({ [ID]: [['other', 'new'], ['other', 'new']], [OTHER]: [['one', 'new'], ['one', 'new']] }); expect(Object.hasOwn(list, 'catalog')).toBe(false)
})

it('gives the host\'s list of schedules back as it was, also after a reset that did not go through; one that somebody has laid over it stays', async () => {
  const list = new Schedules(), own = async (): ReturnType<Schedules['catalog']> => [], b = bench({ deps: { schedules: () => list } }), empty = b.plugin.sessionResetExecute
  list.catalog = own; expect(await b.run()).toMatchObject({ step: 'done' }); expect(list.catalog).toBe(own)
  delete (list as Partial<Schedules>).catalog
  b.plugin.sessionResetExecute = async () => { throw new Error('no room for the backup') }
  expect(await b.run()).toMatchObject({ step: 'failed' }); expect(Object.hasOwn(list, 'catalog')).toBe(false)
  let over = list.catalog
  b.plugin.sessionResetExecute = async asked => { const under = list.catalog; over = async () => await under.call(list); list.catalog = over; return await empty(asked) }
  expect(await b.run()).toMatchObject({ step: 'done' }); expect(list.catalog).toBe(over); expect(await list.catalog()).toHaveLength(3)
})

it('has the host look at its schedules again for a reminder that came due meanwhile, once it is over, and for nothing else', async () => {
  const at = (ms: number): string => new Date(Date.now() + ms).toISOString(), BEFORE = at(-9_000)
  const row = (id: string, more: object = {}) => ({ id, title: `title of ${id}`, status: 'active', scheduledAt: at(-1_000), updatedAt: BEFORE as string | undefined, target: { kind: 'session', sessionId: ID }, ...more })
  const rows = [row('later', { scheduledAt: at(3_600_000) }), row('paused', { status: 'paused' }), row('ended', { status: 'ended' }), row('other', { target: { kind: 'session', sessionId: OTHER } }), row('new', { target: { kind: 'new' } })]
  const edit = vi.fn(async (_: object, __: string): Promise<void> => { expect(b.resets.over(ID)).toBeUndefined() }), b = bench({ deps: { schedules: () => ({ catalog: async () => rows, edit }) } }), empty = b.plugin.sessionResetExecute
  const asked = async (step: string): Promise<unknown[][]> => { edit.mockClear(); expect(await b.run()).toMatchObject({ step }); await new Promise(done => { setTimeout(done, 20) }); return edit.mock.calls }
  expect(await asked('done')).toEqual([]); rows.push(row('due'), row('due as well')); const again = (id: string, expectedUpdatedAt: string | null) => [[{ id, action: 'update', expectedUpdatedAt, patch: { title: `title of ${id}` } }, ID]]
  expect(await asked('done')).toEqual(again('due', BEFORE)); expect(b.warned).toEqual([])
  // Also after one that did not go through, for one that nobody has changed yet; and that the host cannot do it ends nothing.
  rows.splice(5, 1, row('never changed', { updatedAt: undefined })); b.plugin.sessionResetExecute = async () => { throw new Error('no room for the backup') }
  expect(await asked('failed')).toEqual(again('never changed', null)); b.warned.splice(0); b.plugin.sessionResetExecute = empty
  edit.mockImplementationOnce(async () => { throw new Error('the host is stopping') }); expect(await asked('done')).toHaveLength(1); expect(b.warned).toEqual([expect.stringContaining('the host is stopping')])
})

it('has one that somebody stopped rest afterwards too, and says so', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(1_000)
    const b = bench({ stopped: true }), empty = b.plugin.sessionResetExecute.bind(b.plugin)
    expect(await b.resets.look(ID)).toMatchObject({ can: true, stopped: true }); expect(b.resets.restsSince(ID)).toBeUndefined()
    // Its new log has a turn of its own, for the account: that was not somebody saying something.
    b.plugin.sessionResetExecute = async asked => { const done = await empty(asked); vi.setSystemTime(2_000); return done }
    expect(await b.run()).toMatchObject({ step: 'done', restsSince: 2_000 }); expect(b.resets.restsSince(ID)).toBe(2_000)
    // It is so after the next one, and after one that did not go through.
    vi.setSystemTime(3_000); b.plugin.sessionResetExecute = async () => { throw new Error('no room for the backup') }
    expect(await b.run()).toMatchObject({ step: 'failed', restsSince: 3_000 }); expect(await b.resets.look(ID)).toMatchObject({ stopped: true, last: { restsSince: 3_000 } })
  } finally { vi.useRealTimers() }
  // One that something was said to since is as any other.
  const goesOn = bench({ last: [[ID, { operation: 'o', at: 1, step: 'done', restsSince: 5 }]] }); goesOn.read.mockResolvedValue({ stopped: false })
  expect(await goesOn.resets.look(ID)).not.toHaveProperty('stopped'); expect(await goesOn.run()).toMatchObject({ step: 'done', restsSince: undefined })
})

it('says why there cannot be one now, and reads no log to say so', async () => {
  const code = async (more: Parameters<typeof bench>[0], read = false): Promise<unknown> => { const b = bench(more), { can, code: named, error, why, ...rest } = await b.resets.look(ID); expect(can).toBe(false); expect(rest).toEqual({}); expect(b.read.mock.calls.length > 0).toBe(read); return [named, error, ...why === undefined ? [] : [why]] }
  expect(await code({ deps: { plugin: () => 'there is none' } })).toEqual(['no-reset-plugin', 'there is none'])
  expect(await code({ deps: { moving: () => true } })).toEqual(['busy', expect.stringContaining('at work')])
  expect(await code({ deps: { agent: () => ({ status: 'running' }) as never } })).toEqual(['busy', expect.stringContaining('at work')])
  expect(await code({ deps: { activity: async () => [{ kind: 'job', items: [{ label: 'build' }] }] } })).toEqual(['busy', expect.stringContaining('at work')])
  expect(await code({ plugin: { sessionResetRecoveryStatus: async () => ({ operations: [{ operationId: 'o1' }] }) } })).toEqual(['unfinished', expect.any(String)])
  expect(await code({ plugin: { sessionResetRecoveryStatus: async () => ({ issues: ['unreadable'] }) } })).toEqual(['unfinished', expect.any(String)])
  expect(await code({ loaded: false, deps: { mayNotLoad: () => ({ why: 'memory', error: 'the heap is full' }) } })).toEqual(['not-live', 'the heap is full', 'memory']); expect(await bench({ deps: { mayNotLoad: () => ({ why: 'memory', error: 'the heap is full' }) } }).resets.look(ID)).toMatchObject({ can: true })
  // The plugin refuses, or cannot say; or the log cannot be read.
  expect(await code({ plugin: { sessionResetDryRun: async () => ({ canReset: false, blockedReason: 'nothing was said yet' }) } }, true)).toEqual(['not-resettable', 'nothing was said yet'])
  expect(await code({ plugin: { sessionResetDryRun: async () => { throw new Error('its last words do not fit') } } }, true)).toEqual(['not-resettable', 'its last words do not fit'])
  expect(await code({ deps: { projections: async () => { throw new Error('the log is damaged') } } }, true)).toEqual(['not-resettable', 'the log is damaged'])
})

it('begins none on a session that may not be loaded, nor before an earlier one is over', async () => {
  const large = bench({ loaded: false, next: ['w1'], deps: { mayNotLoad: () => ({ why: 'memory', error: 'the heap is full' }) } }); expect(await large.run('drop')).toEqual({ status: 409, code: 'not-live', why: 'memory', error: 'the heap is full' }); expect(large.last.size).toBe(0)
  // That one may have the session's log elsewhere: it is not ours to put it back.
  const left = bench({ next: ['w1'], plugin: { sessionResetRecoveryStatus: () => ({ operations: [{ operationId: 'o0' }] }) } }); expect(await left.run('drop')).toMatchObject({ step: 'failed', error: expect.stringContaining('not over') })
  expect(large.did).toEqual([]); expect(left.did).toEqual(['alone', 'no longer alone']); for (const b of [large, left]) expect(b.read).not.toHaveBeenCalled()
})

it('says of a large log that the backup has only its beginning', async () => {
  expect(await bench({ plugin: { sessionResetExecute: async () => ({ forkId: 'session-backup', backupTrimmedToSeq: 0 }) } }).run()).toMatchObject({ step: 'done', backup: 'session-backup', backupCut: true })
})

it('puts all of it back, before anybody else gets a word in: first how it works, then what it has to do', async () => {
  const b = bench({ goal: { objective: 'count', phase: 'active', maxGoalRounds: 3 }, plan: PLANS, now: ['n1'], next: ['w1', 'w2'] }), reset = await b.run('keep')
  expect(reset).toEqual({ operation: expect.stringMatching(/^[0-9a-f-]{36}$/), at: expect.any(Number), endedAt: expect.any(Number), step: 'done', backup: 'session-backup', missing: [] })
  expect(b.did).toEqual(['alone', `emptied ${ID} aaaaaaaa`, `begins anew ${ID}`, 'loaded', 'model large', 'may read-only', 'plans', 'goal', 'inject n1', 'followup w1', 'followup w2', 'no longer alone'])
  expect(b.log).toMatchObject({ model: MODEL, permission: 'read-only', plan: PLANS, goal: { objective: 'count', phase: 'active', maxGoalRounds: 3 }, armed: false })
})

it('puts what was said to it while it slept behind what its log held; what comes meanwhile is nothing to put back', async () => {
  const b = bench({ loaded: false, next: ['w1'], kept: ['k1', 'k2'] }), empty = b.plugin.sessionResetExecute.bind(b.plugin)
  b.plugin.sessionResetExecute = async asked => { b.kept.push('k1'); return await empty(asked) }
  expect(await b.run('keep')).toMatchObject({ step: 'done', missing: [] })
  expect(b.did.slice(-4)).toEqual(['followup w1', 'say k1', 'say k2', 'no longer alone']); expect(b.kept).toEqual(['k1'])
})

it('says at every moment what is not back yet', async () => {
  const seen: unknown[] = [], b: ReturnType<typeof bench> = bench({ plan: PLANS, next: ['w1'], deps: { plan: async () => { seen.push(b.last.get(ID)!.missing) } } })
  expect(await b.run('keep')).toMatchObject({ step: 'done', missing: [] }); expect(seen).toEqual([[{ what: 'plan', was: 'on' }, { what: 'words', was: 'say w1', key: 'w1' }]])
})

it.each([
  ['one that went on by itself does so', { objective: 'count', phase: 'active', maxGoalRounds: 3 }, true, { phase: 'active' }, true],
  ['one that was paused is paused', { objective: 'count', phase: 'paused', maxGoalRounds: 3 }, false, { phase: 'paused' }, false],
  ['one that was blocked is, for the same reason', { objective: 'count', phase: 'blocked', maxGoalRounds: 3, blockedReason: { code: 'no-boxes' } }, false, { phase: 'blocked', blockedReason: { code: 'no-boxes' } }, false],
  ['one that was reached is not set again', { objective: 'count', phase: 'complete', maxGoalRounds: 3 }, false, undefined, false],
] as const)('of the goals, %s', async (_, goal, armed, after, goesOn) => {
  const b = bench({ goal, armed }); expect((await b.resets.look(ID)).goal).toEqual(after && { objective: 'count', phase: goal.phase }); expect(await b.run()).toMatchObject({ step: 'done', missing: [] })
  if (after === undefined) expect(b.log.goal).toBeUndefined(); else expect(b.log.goal).toMatchObject({ objective: 'count', ...after })
  expect(b.log.armed).toBe(goesOn)
})

it('names what it could not put back, with what it was, and puts the rest back', async () => {
  const gone = bench({ goal: { objective: 'count', phase: 'active', maxGoalRounds: 3 }, next: ['w1'], deps: { hasModel: async () => { throw new Error('no such model') } } })
  expect(await gone.run('keep')).toMatchObject({ step: 'done', missing: [{ what: 'model', was: 'p large high', why: 'no such model' }] }); expect(gone.did).toContain('followup w1'); expect(gone.did).not.toContain('model large')
  const other = bench({ deps: { goals: () => undefined }, goal: { objective: 'count', phase: 'paused', maxGoalRounds: 3 }, next: ['w1'] })
  other.does.select = () => { other.log.model = { ...MODEL, provider: 'q' } }; other.does.followup = () => { throw new Error('the session is closed') }
  expect(await other.run('keep')).toMatchObject({ step: 'done', missing: [{ what: 'model', was: 'p large high', why: 'the host kept another one' }, { what: 'goal', was: 'count (paused)', why: 'the host has no goals now' }, { what: 'words', was: 'say w1', key: 'w1', why: 'the session is closed' }] })
  // Another model of the same provider is another one too.
  const named = bench(); named.does.select = () => { named.log.model = { ...MODEL, model: 'small' } }
  expect(await named.run()).toMatchObject({ step: 'done', missing: [{ what: 'model', was: 'p large high', why: 'the host kept another one' }] })
  const stuck = bench({ goal: { objective: 'count', phase: 'paused', maxGoalRounds: 3 } }); stuck.goals.pause = () => {}
  expect(await stuck.run()).toMatchObject({ step: 'done', missing: [{ what: 'goal', was: 'count (paused)', why: 'the host has it in another phase' }] })
})

it('sets it to work under the rules it had, or not at all', async () => {
  const long = 'k'.repeat(4_001), hangs = { goal: { objective: 'count', phase: 'active', maxGoalRounds: 3 }, plan: PLANS, now: ['n1'], next: ['w1'], kept: ['k1', long] }, why = expect.stringContaining('other rules')
  const held = [{ what: 'goal', was: 'count (active)', why }, ...[['say n1', 'n1'], ['say w1', 'w1'], ['k1', keptKey('k1')]].map(([was, key]) => ({ what: 'words', was, key, why })), { what: 'words', was: `${'k'.repeat(4_000)}…`, cut: true, key: keptKey(long), why }]
  const may = bench({ ...hangs, deps: { permit: () => { throw new Error('the host does not give it now') } } })
  expect((await may.run('keep') as SessionReset).missing).toEqual([{ what: 'permission', was: 'read-only', why: 'the host does not give it now' }, ...held]); expect(may.did.slice(-4)).toEqual(['loaded', 'model large', 'plans', 'no longer alone'])
  // Nor is it said to it later by itself.
  expect(may.last.get(ID)).toMatchObject({ step: 'done' }); expect(may.kept).toEqual([])
  const plans = bench({ ...hangs, deps: { plan: async () => { throw new Error('it has no plan mode') } } })
  expect(await plans.run('keep')).toMatchObject({ step: 'done', missing: [{ what: 'plan', was: 'on', why: 'it has no plan mode' }, ...held] }); expect(plans.did.slice(-4)).toEqual(['loaded', 'model large', 'may read-only', 'no longer alone'])
})

it('is none for a session whose permission the host has no name for: it could not have it back', async () => {
  const b = bench({ permission: 'custom', next: ['w1'], kept: ['k1'] })
  expect(await b.resets.look(ID)).toEqual({ can: false, code: 'not-resettable', error: expect.stringContaining('(custom)') })
  expect(await b.run('drop')).toEqual({ operation: expect.any(String), at: expect.any(Number), endedAt: expect.any(Number), step: 'failed', error: expect.stringContaining('(custom)') })
  expect(b.did).toEqual(['alone', 'no longer alone']); expect([b.log.nextTurn.length, b.kept]).toEqual([1, ['k1']])
})

it.each([['that is on', PLANS, true], ['about to be switched on', { active: false, pending: true }, true], ['about to be switched off', { active: true, pending: true }, false], ['that is off', NO_PLAN, false]])('of a plan mode %s, does as the owner had chosen', async (_, plan, on) => {
  const b = bench({ plan }); expect((await b.resets.look(ID)).plan).toBe(on || undefined)
  expect(await b.run()).toMatchObject({ step: 'done', missing: [] }); expect(b.log.plan.active).toBe(on)
})

it('says nothing of rules the host does not know', async () => {
  const b = bench({ deps: { projections: async () => ({ goal: null, modelSelection: { next: MODEL }, inbox: {} }) } })
  expect(await b.resets.look(ID)).toEqual({ can: true, turns: 7, messages: 34, keeps: 12, queued: 0, schedules: ['every morning'], model: MODEL })
  expect(await b.run()).toMatchObject({ step: 'done', missing: [] }); expect(b.did.slice(-3)).toEqual(['loaded', 'model large', 'no longer alone'])
})

it('asks what becomes of the words that wait, and takes them back when they are not wanted', async () => {
  const b = bench({ now: ['n1'], next: ['w1'] })
  expect(await b.run()).toEqual({ status: 409, code: 'queued', error: expect.stringContaining('2 words wait') }); expect(b.did).toEqual([])
  expect(await b.run('drop')).toMatchObject({ step: 'done', missing: [] }); expect(b.did).toEqual(['alone', 'taken back say w1', 'taken back say n1', `emptied ${ID} aaaaaaaa`, `begins anew ${ID}`, 'loaded', 'model large', 'may read-only', 'no longer alone'])
  // What was kept for it goes first, and those of a ticket stay.
  const card = '[superagent assignment] ticket t-1 «Export»', slept = bench({ loaded: false, next: ['w1'], kept: ['k1', card] }); slept.log.nextTurn.push({ id: 'w2', content: [{ type: 'text', text: card }] })
  expect(await slept.run('drop')).toMatchObject({ step: 'done', missing: [] }); expect(slept.did.filter(what => /^(taken|followup|say)/.test(what))).toEqual(['taken back k1', 'taken back say w1', 'followup w2', `say ${card}`]); expect(slept.kept).toEqual([])
})

it('leaves the session as it was when it does not go through, with the words that waited', async () => {
  const fails = { sessionResetExecute: async () => { throw new Error('the disk is full') } }, goal = { objective: 'count', phase: 'active', maxGoalRounds: 3 }
  // Refused before anything was touched: what waits still does.
  const untouched = bench({ goal, next: ['w1'], plugin: fails })
  expect(await untouched.run('keep')).toMatchObject({ step: 'failed', error: 'the disk is full', missing: [] }); expect(untouched.did).toEqual(['alone', 'no longer alone']); expect(untouched.log).toMatchObject({ goal, model: MODEL }); expect(untouched.warned).toEqual([expect.stringContaining('the disk is full')])
  // With nothing to put back it is not loaded for it.
  const idle = bench({ loaded: false, kept: ['k1'], plugin: fails }); expect(await idle.run('keep')).toMatchObject({ step: 'failed', missing: [] }); expect(idle.did).toEqual(['alone', 'no longer alone']); expect(idle.kept).toEqual(['k1'])
  // One that sleeps has what waits in its log when it is loaded: that is not said to it once more.
  const waits = bench({ loaded: false, next: ['w1'], plugin: fails }); expect(await waits.run('keep')).toMatchObject({ step: 'failed', missing: [] }); expect(waits.did).toEqual(['alone', 'loaded', 'no longer alone']); expect(waits.log.nextTurn).toHaveLength(1)
  // The plugin may have had one that sleeps loaded for it: what waited in its log is gone then too.
  const slept: ReturnType<typeof bench> = bench({ loaded: false, next: ['w1'], plugin: { sessionResetExecute: async () => { slept.unload(); throw new Error('the disk is full') } } }); expect(await slept.run('keep')).toMatchObject({ step: 'failed', missing: [] }); expect(slept.did).toEqual(['alone', 'loaded', 'followup w1', 'no longer alone'])
  // The log was put back, by the plugin or at our word; what waited in the runtime is gone with it, and so is that its goal went on.
  const gone = (more: Parameters<typeof bench>[0] = {}): ReturnType<typeof bench> => { const operations: Array<{ operationId: string }> = [], b: ReturnType<typeof bench> = bench({ goal, armed: true, next: ['w1'], ...more, plugin: { sessionResetExecute: async () => { b.unload(); operations.push({ operationId: 'o1' }); throw new Error('put it back yourself') }, sessionResetRecoveryStatus: () => ({ operations }) } }); return b }
  const b = gone(), rests = gone({ armed: false }), without = gone()
  expect(await b.run('keep')).toMatchObject({ step: 'failed', error: expect.stringContaining('operation o1'), missing: [] }); expect(b.did).toEqual(['alone', 'put back', 'loaded', 'goes on', 'followup w1', 'no longer alone'])
  expect(await rests.run('keep')).toMatchObject({ step: 'failed', missing: [] }); expect(rests.did).not.toContain('goes on')
  without.plugin.sessionResetResume = async () => { without.log.goal = undefined }
  expect(await without.run('keep')).toMatchObject({ step: 'failed', missing: [{ what: 'goal', was: 'count (active)', why: 'the host does not have it now' }] })
  const cold = gone({ deps: { load: async () => { throw new Error('no room for it') } } })
  expect(await cold.run('keep')).toMatchObject({ step: 'failed', error: expect.stringMatching(/operation o1.*no room for it/), missing: [{ what: 'goal', was: 'count (active)' }, { what: 'words', was: 'say w1', key: 'w1' }] })
})

const HANGS = { goal: { objective: 'count', phase: 'active', maxGoalRounds: 3 }, next: ['w1'], kept: ['k1'] }, OWN_PARTS = [{ what: 'model', was: 'p large high' }, { what: 'permission', was: 'read-only' }, { what: 'goal', was: 'count (active)' }], WAITED = { what: 'words', was: 'say w1', key: 'w1' }, KEPT = { what: 'words', was: 'k1', key: keptKey('k1') }

it('tells a session nothing as long as an earlier reset stands halfway, and has it back when that one is over', async () => {
  const operations: Array<{ operationId: string }> = [], b: ReturnType<typeof bench> = bench({ ...HANGS, plugin: { sessionResetExecute: async () => { b.unload(); operations.push({ operationId: 'o1' }); throw new Error('halfway') }, sessionResetRecoveryStatus: () => ({ operations }), sessionResetResume: async () => { throw new Error('cannot go back') } } })
  // What was kept for it still is, so it is not missing.
  expect(await b.run('keep')).toMatchObject({ step: 'failed', error: 'cannot go back', missing: [...OWN_PARTS, WAITED], shut: true }); expect(b.did).toEqual(['alone', 'left alone']); expect(b.kept).toEqual(['k1'])
  expect(b.resets.shut(ID)).toBe(true); await expect(b.resets.whole(ID)).rejects.toThrow(/nothing is said .* not over/); expect(await b.resets.look(ID)).toMatchObject({ can: false, code: 'unfinished', last: { shut: true } })
  // Nor when the next one is refused for that, or the plugin is gone.
  expect(await b.run('keep')).toMatchObject({ step: 'failed', error: expect.stringContaining('not over'), missing: [...OWN_PARTS, WAITED], shut: true }); expect(b.resets.shut(ID)).toBe(true)
  const without = bench({ last: [[ID, b.last.get(ID)!]], deps: { plugin: () => 'there is none' } }); await expect(without.resets.whole(ID)).rejects.toThrow('there is none'); expect(without.resets.shut(ID)).toBe(true)
  // Its owner has ended it: whoever wants the session finds that out, and a look says so.
  operations.splice(0); const seen = bench({ last: [[ID, b.last.get(ID)!]] }); expect(b.resets.shut(ID)).toBe(true); await b.resets.whole(ID); expect(b.resets.shut(ID)).toBe(false); expect(b.did).not.toContain('let go of')
  expect((await seen.resets.look(ID)).last!.shut).toBeUndefined(); expect(seen.resets.shut(ID)).toBe(false)
})

it('knows of one that the host stopped in the middle of, and of none it stopped before or after', async () => {
  const shut = async (step: SessionReset['step'], more: object): Promise<boolean> => { const b = bench({ last: [[ID, { operation: 'o1', at: 1, step, ...more }]] }); expect(b.last.get(ID)!.step).toBe('failed'); return b.resets.shut(ID) }
  const seen: unknown[] = [], b: ReturnType<typeof bench> = bench({ next: ['w1'], deps: { plan: async () => {} }, plugin: { sessionResetExecute: async () => { seen.push(b.last.get(ID)); return { forkId: 'session-backup' } } } }); await b.run('keep'); expect(seen).toEqual([expect.objectContaining({ step: 'log', shut: true })])
  expect(await shut('log', { shut: true })).toBe(true); expect(await shut('words', {})).toBe(false); expect(await shut('back', {})).toBe(false)
})

it('tells one nothing that the host did not let go of, until it has', async () => {
  let stays = true
  const warns = { sessionResetExecute: async () => { b.kept.push('late'); return { forkId: 'session-backup', releaseWarning: 'still loaded' } } }, b: ReturnType<typeof bench> = bench({ ...HANGS, plugin: warns, deps: { letGo: async () => !stays } })
  expect(await b.run('keep')).toMatchObject({ step: 'failed', backup: 'session-backup', error: expect.stringContaining('still loaded'), missing: [...OWN_PARTS, WAITED, KEPT] }); expect(b.did).toEqual(['alone', `begins anew ${ID}`, 'left alone'])
  // What came meanwhile waits for that.
  expect(b.kept).toEqual(['late']); expect(b.resets.shut(ID)).toBe(true); expect(b.resets.shut(OTHER)).toBe(true); await expect(b.resets.whole(ID)).rejects.toThrow('still loaded'); expect((await b.resets.look(ID)).last).toMatchObject({ shut: true })
  // It is about what is in memory: this plugin may have been started anew, and the host may do it by itself.
  expect(bench({ deps: { agent: () => b.agent } }).resets.shut(ID)).toBe(true); vi.resetModules(); const anew = await import('../../src/user-session-reset.ts'); expect(anew.SessionResets).not.toBe(SessionResets)
  expect(new anew.SessionResets({ agent: () => b.agent, last: new Map() } as unknown as SessionResetDeps).shut(ID)).toBe(true); expect(bench({ loaded: false, last: [[ID, b.last.get(ID)!]] }).resets.shut(ID)).toBe(false)
  stays = false; await b.resets.whole(ID)
  const goes = bench({ ...HANGS, plugin: { sessionResetExecute: async () => ({ forkId: 'session-backup', releaseWarning: 'still loaded' }) } }); await goes.run('keep'); expect(goes.resets.shut(ID)).toBe(false)
})

it('names all that hung on a session that could not be loaded again', async () => {
  const b = bench({ ...HANGS, deps: { load: async () => { throw new Error('no room for it') } } })
  expect(await b.run('keep')).toMatchObject({ step: 'failed', backup: 'session-backup', error: 'no room for it', missing: [...OWN_PARTS, WAITED, KEPT] }); expect(b.did.at(-1)).toBe('no longer alone')
})

it('goes on when the host lets go of it after all, or has by itself', async () => {
  const run = async (gone: boolean): Promise<string[]> => {
    const b = bench({ next: ['w1'] }), empty = b.plugin.sessionResetExecute.bind(b.plugin); b.plugin.sessionResetExecute = async asked => { const done = await empty(asked); if (!gone) await b.load(); return { ...done, releaseWarning: 'still loaded' } }
    expect(await b.run('keep')).toMatchObject({ step: 'done', missing: [] }); return b.did.slice(2)
  }
  const rest = ['loaded', 'model large', 'may read-only', 'followup w1', 'no longer alone']
  expect(await run(false)).toEqual([`begins anew ${ID}`, 'let go of', ...rest]); expect(await run(true)).toEqual([`begins anew ${ID}`, ...rest])
})

it('drops what waited when its owner said so, and nothing that came since', async () => {
  const late = async (b: ReturnType<typeof bench>, come: () => void): Promise<string[]> => { b.read.mockImplementationOnce(async id => { come(); return await b.projections(id) }); expect(await b.run('drop')).toMatchObject({ step: 'done', missing: [] }); return b.did.filter(what => /^(taken|followup|inject|say)/.test(what)) }
  // Kept for one that sleeps while its log was read; the same words once more are others.
  const slept = bench({ loaded: false, next: ['w1'], kept: ['k1'] }); expect(await late(slept, () => { slept.kept.push('k1', 'k2') })).toEqual(['taken back k1', 'taken back say w1', 'say k1', 'say k2'])
  const none = bench({ loaded: false }); expect(await late(none, () => { none.kept.push('k1') })).toEqual(['say k1'])
  // In the queue of one that is loaded, by the host's own page.
  const loaded = bench({ now: ['n1'], next: ['w1'] }); expect(await late(loaded, () => { loaded.log.nextStep.push(words('n2')); loaded.log.nextTurn.push(words('w2')) })).toEqual(['taken back say w1', 'taken back say n1', 'inject n2', 'followup w2'])
})

it('leaves on record what the one before could not put back, until this one has emptied the log', async () => {
  const why = 'the host does not give it now', first = { operation: 'o1', at: 1, endedAt: 2, step: 'failed', error: 'long ago', backup: 'session-first', backupCut: true, missing: [{ what: 'words', was: 'k0', key: 'k0', why }] } as const, last = (): Array<[string, SessionReset]> => [[ID, first]]
  const left = { backup: 'session-first', backupCut: true, missing: first.missing }
  // Refused before anything was done, and by the plugin.
  const custom = await bench({ last: last(), permission: 'custom' }).run() as SessionReset; expect(custom).toMatchObject({ ...left, step: 'failed', error: expect.stringContaining('custom') }); expect(custom.operation).not.toBe('o1'); expect(custom.at).toBeGreaterThan(1)
  const full = { sessionResetExecute: async () => { throw new Error('the disk is full') } }; expect(await bench({ last: last(), next: ['w1'], plugin: full }).run('keep')).toMatchObject({ ...left, step: 'failed', error: 'the disk is full' })
  // While it is under way that is not taken for over.
  const seen: unknown[] = [], b: ReturnType<typeof bench> = bench({ last: last(), next: ['w1'], deps: { activity: async () => [], projections: async () => { seen.push({ ...b.last.get(ID) }); return {} } } })
  expect(await b.run('keep')).toMatchObject({ step: 'done', backup: 'session-backup', missing: [] }); expect(b.last.get(ID)!.backupCut).toBeUndefined()
  expect(seen).toEqual([{ ...left, operation: expect.any(String), at: expect.any(Number), step: 'words', restsSince: undefined, endedAt: undefined, error: undefined }].map(row => expect.objectContaining({ operation: expect.any(String), step: row.step, missing: left.missing, endedAt: undefined, error: undefined })))
})

it('is under way once, is not read meanwhile, and passes over the schedules of that session alone, for the plugin alone', async () => {
  let go = (): void => {}, asked: unknown
  const b: ReturnType<typeof bench> = bench({ plugin: { sessionResetExecute: async () => { asked = [b.resets.asks(ID), b.resets.asks(OTHER)]; await new Promise<void>(done => { go = done }); return { forkId: 'session-backup' } } } }), projections = vi.spyOn(b.plugin, 'sessionResetDryRun')
  const begun = b.resets.begin(ID, undefined, () => true) as SessionReset
  await vi.waitFor(() => { expect(asked).toEqual([true, false]) })
  expect(b.resets.asks(ID)).toBe(false); expect(b.resets.over(OTHER)).toBeUndefined()
  expect(await b.resets.look(ID)).toEqual({ can: false, code: 'resetting', error: expect.any(String), last: expect.objectContaining({ operation: begun.operation, step: 'log', shut: true }) }); expect(projections).not.toHaveBeenCalled(); expect(b.last.get(ID)!.shut).toBe(true)
  expect(b.resets.begin(ID, undefined, () => true)).toMatchObject({ status: 409, code: 'resetting' })
  go(); await b.resets.over(ID)
  expect(b.resets.over(ID)).toBeUndefined(); expect(await b.resets.look(ID)).toMatchObject({ can: true, last: { operation: begun.operation, step: 'done' } })
})

it('does nothing that is not on record first, and knows after a restart what was not over', async () => {
  const b = bench(), told: string[] = []
  expect(b.resets.begin(ID, undefined, operation => { told.push(operation); return false })).toMatchObject({ status: 503, code: 'audit' }); expect(told).toHaveLength(1); expect(b.did).toEqual([]); expect(b.last.size).toBe(0)
  const left = { operation: 'o1', at: 1, step: 'log', missing: [{ what: 'goal', was: 'count (active)' }] } as const, over = { operation: 'o2', at: 1, endedAt: 2, step: 'done' } as const
  const { last } = bench({ last: [[ID, left], [OTHER, over]] })
  expect(last.get(ID)).toEqual({ ...left, step: 'failed', endedAt: expect.any(Number), error: expect.stringContaining('the host stopped') }); expect(last.get(OTHER)).toEqual(over)
})

it('calls nothing missing that is seen there: how far it came when the host stopped is not known', async () => {
  // Of two that say the same it is that one, however often it is looked for.
  const missing = [{ what: 'model', was: 'p large high' }, { what: 'goal', was: 'count (active)' }, { what: 'words', was: 'say w1', key: 'w1' }, { what: 'words', was: 'k1', key: keptKey('k1') }, { what: 'words', was: 'say w1', key: 'w2' }] as const
  const left = { operation: 'o1', at: 1, step: 'log', missing } as const, b = bench({ next: ['w1'], kept: ['k1'], last: [[ID, left]] })
  for (let n = 0; n < 2; n++) expect((await b.resets.look(ID)).last).toMatchObject({ operation: 'o1', step: 'failed', missing: [missing[1], missing[4]] }); expect(b.last.get(ID)!.missing).toEqual([missing[1], missing[4]])
  // Whatever stands in the way of another one: a loaded session is asked all the same. One that is not would have to be read whole.
  const job = async () => [{ kind: 'job', items: [] }], rest = [missing[1], missing[4]], look = async (more: Parameters<typeof bench>[0]): Promise<unknown> => { const c = bench({ next: ['w1'], kept: ['k1'], last: [[ID, left]], ...more }), { can, last } = await c.resets.look(ID); expect(can).toBe(false); return last!.missing }
  for (const more of [{ deps: { moving: () => true } }, { deps: { activity: job } }, { deps: { plugin: () => 'there is none' } }, { plugin: { sessionResetRecoveryStatus: () => ({ operations: [{ operationId: 'o0' }] }) } }, { plugin: { sessionResetDryRun: async () => ({ canReset: false }) } }]) expect(await look(more)).toEqual(rest)
  expect(await look({ loaded: false, deps: { mayNotLoad: () => ({ why: 'memory', error: 'the heap is full' }) } })).toEqual(missing); expect(await look({ deps: { activity: job, projections: async () => { throw new Error('the log is damaged') } } })).toEqual(missing)
})

it('names what it could not put back whoever looks at the log as it was before, and is at it until this is over', async () => {
  const held: Array<() => void> = [], b: ReturnType<typeof bench> = bench({ last: [[ID, { operation: 'o1', at: 1, endedAt: 2, step: 'done', missing: [{ what: 'model', was: 'p large high' }] }]], deps: { permit: () => { throw new Error('the host does not give it now') } }, plugin: { sessionResetExecute: async () => { await reads(2); return { forkId: 'session-backup' } } } })
  // Each reads what hangs on the session, one before the reset is asked for and one while it is under way, and has that when it is over.
  const looks: Array<Promise<unknown>> = [], reads = async (n: number): Promise<void> => {
    b.read.mockImplementationOnce(async id => { const found = await b.projections(id); await new Promise<void>(open => { held.push(open) }); return found }); looks.push(b.resets.look(ID)); await vi.waitFor(() => { expect(held).toHaveLength(n) })
  }
  await reads(1); const missing = [{ what: 'permission', was: 'read-only', why: 'the host does not give it now' }]; expect(await b.run()).toMatchObject({ step: 'done', missing })
  for (const go of held) go(); await Promise.all(looks); expect(b.last.get(ID)!.missing).toEqual(missing)
})

it('leaves the record of one under way alone when it looks, also when it began to look before that', async () => {
  const held: Array<() => void> = [], later = async <T>(answer: T): Promise<T> => { await new Promise<void>(open => { held.push(open) }); return answer }; let empty = (): void => {}
  const b: ReturnType<typeof bench> = bench({ last: [[ID, { operation: 'o1', at: 1, step: 'failed', shut: true }]], plugin: { sessionResetExecute: async () => { await new Promise<void>(open => { empty = open }); return { forkId: 'session-backup' } } } })
  // One look still asks whether an earlier one is over, which it is; another reads what hangs on the session.
  vi.spyOn(b.plugin, 'sessionResetRecoveryStatus').mockImplementationOnce(async () => await later({})); const asks = b.resets.look(ID); await vi.waitFor(() => { expect(held).toHaveLength(1) })
  b.read.mockImplementationOnce(async id => await later(await b.projections(id))); const reads = b.resets.look(ID); await vi.waitFor(() => { expect(held).toHaveLength(2) })
  b.resets.begin(ID, undefined, () => true); await vi.waitFor(() => { expect(b.last.get(ID)!.step).toBe('log') }); const record = b.last.get(ID)!
  for (const go of held) go(); await Promise.all([asks, reads]); expect(b.last.get(ID)).toBe(record); expect(record).toMatchObject({ shut: true, missing: [{ what: 'model' }, { what: 'permission' }] })
  empty(); await b.resets.over(ID); expect(b.last.get(ID)).toMatchObject({ step: 'done', missing: [] })
})

it('calls afterLook after reading an asleep session on both success and failure so cold caches can be dropped, and passes allowCache:false in run()', async () => {
  const afterLook = vi.fn()
  const okBench = bench({ loaded: false, deps: { afterLook } })
  expect((await okBench.resets.look(ID)).can).toBe(true)
  expect(okBench.read).toHaveBeenCalledWith(ID, { allowCache: true })
  expect(afterLook).toHaveBeenCalledWith(ID)

  okBench.read.mockClear()
  afterLook.mockClear()
  expect(await okBench.run()).toMatchObject({ step: 'done' })
  expect(okBench.read).toHaveBeenCalledWith(ID, { allowCache: false })
  expect(afterLook).toHaveBeenCalledWith(ID)

  afterLook.mockClear()
  const failBench = bench({ loaded: false, deps: { afterLook }, plugin: { sessionResetDryRun: async () => { throw new Error('dry-run failed') } } })
  expect((await failBench.resets.look(ID)).can).toBe(false)
  expect(afterLook).toHaveBeenCalledWith(ID)
})
