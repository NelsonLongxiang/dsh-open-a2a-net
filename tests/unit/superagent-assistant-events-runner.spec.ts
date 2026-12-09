// @vitest-environment node
/** #931 R3a-2b: the beat — what it reads, what it tells the observer, what it keeps, and when it does nothing. Fake team, fake clock. */
import { describe, expect, it } from 'vitest'
import { DEFAULT_EVENT_CONFIG, parseEngineState, type AssistantEventsRule, type EngineState, type SeatSnapshot, type TeamSnapshot } from '../../src/superagent/host/assistant-events.ts'
import { AssistantEventRunner, ASSISTANT_EVENTS_BEAT_MS, renderEvents, type RunnerDeps } from '../../src/superagent/host/assistant-events-runner.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const on: AssistantEventsRule = { enabled: true, ...DEFAULT_EVENT_CONFIG }
const seat = (session: string, over: Partial<SeatSnapshot> = {}): SeatSnapshot => ({ session, role: 'member', loaded: true, idle: false, openTickets: 0, queued: 0, ...over })

function harness(over: Partial<RunnerDeps> = {}) {
  let minute = 0
  const told: Array<{ session: string; text: string }> = []
  const logs: string[] = []
  const file: { text: string | undefined; writes: number; clears: number } = { text: undefined, writes: 0, clears: 0 }
  const world: { rule: AssistantEventsRule | undefined; observers: string[]; seats: SeatSnapshot[] | undefined; takes: boolean; lastActivityMin: number; cards: TeamSnapshot['cards'] } =
    { rule: on, observers: ['obs'], seats: [seat('m1')], takes: true, lastActivityMin: 0, cards: [] }
  const deps: RunnerDeps = {
    rule: () => world.rule,
    observers: () => world.observers,
    snapshot: () => world.seats === undefined ? undefined : { nowMs: T0 + minute * MIN, seats: world.seats, lastActivityMs: T0 + world.lastActivityMin * MIN, cards: world.cards },
    deliver: (session, text) => { if (!world.takes) return false; told.push({ session, text }); return true },
    kept: { read: () => file.text === undefined ? undefined : JSON.parse(file.text) as unknown, write: (state: EngineState) => { file.text = JSON.stringify(state); file.writes++ }, clear: () => { file.text = undefined; file.clears++ } },
    now: () => new Date(T0 + minute * MIN).toISOString(),
    logger: { info: (...args) => logs.push(`info ${String(args[0])}`), warn: (...args) => logs.push(`warn ${String(args[0])}`) },
    ...over,
  }
  const runner = new AssistantEventRunner(deps)
  return { runner, world, told, logs, file, at: (m: number) => { minute = m; world.lastActivityMin = Math.max(world.lastActivityMin, m); runner.tick() }, quietAt: (m: number) => { minute = m; runner.tick() }, deps }
}
const stuck = (): SeatSnapshot => seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })

describe('the beat', () => {
  it('is a minute', () => { expect(ASSISTANT_EVENTS_BEAT_MS).toBe(60_000) })

  it('tells the observer one message of what is new, and says nothing on a beat where nothing is', () => {
    const h = harness()
    h.world.seats = [stuck(), seat('m2')]
    h.at(0); h.at(5); h.at(9)
    expect(h.told).toEqual([])
    h.at(10)
    expect(h.told).toHaveLength(1)
    expect(h.told[0]!.session).toBe('obs')
    expect(h.told[0]!.text).toMatch(/^\[助理事件\] 2026-12-09T10:10:00\.000Z · 1 event\(s\)\n- IDLE m1: a seat holding 1 open ticket\(s\) has stood idle without a ready report \(last report: working\)/)
    h.at(11); h.at(40)
    expect(h.told).toHaveLength(1)
  })

  it('tells every observer, and counts it told when one took it', () => {
    const h = harness()
    h.world.observers = ['obs-a', 'obs-b']
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(1)
    expect(h.told.map(row => row.session)).toEqual(['obs-a', 'obs-b'])
    const partial = harness({ deliver: (session) => session === 'obs-b' })
    partial.world.observers = ['obs-a', 'obs-b']
    partial.at(0)
    partial.world.seats = [seat('m1', { queued: 5 })]
    partial.at(1); partial.at(2)
    expect(partial.logs.filter(line => line.startsWith('warn'))).toEqual([])
    expect(partial.file.writes).toBe(2)
  })

  it('merges the events of one beat into one message, in the order of the table, recoveries after', () => {
    const h = harness()
    h.world.seats = [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' }), seat('m2', { idle: true }), seat('m3')]
    h.at(0)
    h.world.seats = [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' }), seat('m2', { idle: true }), seat('m3', { queued: 4 })]
    h.at(1); h.at(10)
    h.world.seats = [seat('m1', { idle: false, openTickets: 1 }), seat('m2', { idle: true }), seat('m3', { queued: 0 })]
    h.at(11)
    const lines = h.told.at(-1)!.text.split('\n').filter(line => line.startsWith('- ')).map(line => line.split(':')[0])
    expect(h.told.at(-1)!.text).toContain('2 event(s)')
    expect(lines).toEqual(['- BACK m1', '- BACK m3'])
    expect(h.told.filter(row => row.text.includes('PILE')).length).toBeGreaterThan(0)
  })

  it('does nothing while it is off or cleared, and turning it off forgets what was kept', () => {
    const h = harness()
    h.world.rule = undefined
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(0); h.at(1)
    expect(h.told).toEqual([]); expect(h.file.writes).toBe(0); expect(h.file.clears).toBe(0)
    h.world.rule = { ...on, enabled: false }
    h.at(2)
    expect(h.file.clears).toBe(0)
    h.world.rule = on
    h.at(3)
    expect(h.file.writes).toBe(1)
    h.world.rule = { ...on, enabled: false }
    h.at(4)
    expect(h.file.text).toBeUndefined(); expect(h.file.clears).toBe(1)
    h.at(5)
    expect(h.file.clears).toBe(1)
  })

  it('turned on again after being off begins as a fresh listener: what already holds is not told', () => {
    const h = harness()
    h.world.seats = [seat('m1', { queued: 5 })]
    h.world.rule = on; h.at(0)
    expect(h.told).toEqual([])
    h.world.rule = { ...on, enabled: false }; h.at(1)
    h.world.seats = [seat('m1', { queued: 9 })]
    h.world.rule = on; h.at(2)
    expect(h.told).toEqual([])
  })

  it('does nothing when there is no observer to tell, or the team cannot be seen, and changes nothing', () => {
    const h = harness()
    h.world.seats = [seat('m1', { queued: 5 })]
    h.world.observers = []
    h.at(0)
    expect(h.file.writes).toBe(0)
    h.world.observers = ['obs']; h.world.seats = undefined
    h.at(1)
    expect(h.told).toEqual([]); expect(h.file.writes).toBe(0); expect(h.logs).toEqual([])
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(2)
    expect(h.file.writes).toBe(1)
  })

  it('does not count an event as told when nobody took it, and tells it on the next beat that can', () => {
    const h = harness()
    h.world.seats = [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]
    h.world.takes = false
    h.at(0); h.at(10); h.at(11)
    expect(h.told).toEqual([])
    expect(h.logs.some(line => line.startsWith('warn') && line.includes('not delivered'))).toBe(true)
    expect(parseEngineState(h.file.text === undefined ? undefined : JSON.parse(h.file.text)).conditions['IDLE:m1']?.told).toBeUndefined()
    h.world.takes = true
    h.at(12)
    expect(h.told).toHaveLength(1)
    h.at(13)
    expect(h.told).toHaveLength(1)
  })

  it('a delivery that throws is a refusal, not a crash', () => {
    const h = harness({ deliver: () => { throw new Error('boom') } })
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 })]
    expect(() => h.at(1)).not.toThrow()
    expect(h.logs.some(line => line.includes('not delivered'))).toBe(true)
  })

  it('never throws: a source that fails is a skipped beat', () => {
    const h = harness({ snapshot: () => { throw new Error('boom') } })
    expect(() => h.at(0)).not.toThrow()
    expect(h.logs.some(line => line.startsWith('warn') && line.includes('skipped'))).toBe(true)
  })
})

describe('what is kept', () => {
  it('is written when it changes and not on a beat that changes nothing', () => {
    const h = harness()
    h.world.seats = [seat('m1')]
    h.at(0); const first = h.file.writes
    h.at(1); h.at(2); h.at(3)
    expect(h.file.writes).toBe(first)
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(4)
    expect(h.file.writes).toBe(first + 1)
  })

  it('is read back by a new runner, so a restart tells nothing twice', () => {
    const a = harness()
    a.world.seats = [stuck()]
    a.at(0); a.at(10)
    expect(a.told).toHaveLength(1)
    const b = harness({ kept: a.deps.kept })
    b.world.seats = [stuck()]
    b.at(11); b.at(12); b.at(30)
    expect(b.told).toEqual([])
  })

  it('a file that cannot be read is a fresh start that adopts what already holds', () => {
    const a = harness()
    a.world.seats = [seat('m1', { queued: 5 })]
    a.file.text = 'not json at all {'
    const b = harness({ kept: { read: () => { throw new Error('unreadable') }, write: a.deps.kept.write, clear: a.deps.kept.clear } })
    b.world.seats = [seat('m1', { queued: 5 })]
    b.at(0)
    expect(b.told).toEqual([])
  })
})

describe('the message', () => {
  it('names each event and says what a recovery is', () => {
    const text = renderEvents([
      { code: 'IDLE', subject: 'm1', detail: { openTickets: 2, lastReport: 'working' } }, { code: 'FREE', subject: 'm2', detail: {} }, { code: 'HALT', detail: { seats: 3 } }, { code: 'QUIET', detail: { quietMinutes: 20, carriedOver: true } },
      { code: 'PILE', subject: 'm1', detail: { queued: 4 } }, { code: 'JAM', subject: 'm1', detail: { queued: 1 } }, { code: 'CARD', subject: 'c1', detail: { reason: 'new' } }, { code: 'CARD', subject: 'c2', detail: { reason: 'stale' } },
      { code: 'CARD', subject: 'c3', detail: { reason: 'waiting', minutes: 20 } }, { code: 'CARD', subject: 'c4', detail: { reason: 'carried-over', minutes: 200 } }, { code: 'BACK', of: 'IDLE', subject: 'm1', detail: {} }, { code: 'MOVE', of: 'HALT', detail: {} },
    ], '2026-12-09T10:00:00.000Z')
    expect(text.split('\n')[0]).toBe('[助理事件] 2026-12-09T10:00:00.000Z · 12 event(s)')
    for (const part of ['- IDLE m1: a seat holding 2 open ticket(s)', '- FREE m2: a member has no ticket', '- HALT: the whole team has stood idle with nothing waiting (3 seat(s))', '- QUIET: nothing on any ticket has changed for 20 minutes (it was already so when the host started)',
      '- PILE m1: 4 messages are waiting', '- JAM m1: an idle seat still has 1 message(s) waiting', '- CARD c1: a new card is waiting', '- CARD c2: a card is no longer current', '- CARD c3: a card has been waiting 20 minutes',
      '- CARD c4: a card has been waiting 200 minutes (it was already waiting when the host started)', '- BACK m1: IDLE is over', '- MOVE: HALT is over']) expect(text, part).toContain(part)
    expect(text.split('\n').at(-1)).toContain('observations, not requests')
  })
})
