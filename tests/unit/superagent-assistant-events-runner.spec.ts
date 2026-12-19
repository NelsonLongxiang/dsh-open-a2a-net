// @vitest-environment node
/** #931 R3a-2b: the beat — what it reads, what it tells the observer, what it keeps, and when it does nothing. Fake team, fake clock. */
import { describe, expect, it } from 'vitest'
import { DEFAULT_EVENT_CONFIG, parseEngineState, type AssistantEventsRule, type SeatSnapshot, type TeamSnapshot } from '../../src/superagent/host/assistant-events.ts'
import { AssistantEventRunner, ASSISTANT_EVENTS_BEAT_MS, ASSISTANT_EVENTS_HOUR_MS, eventToken, renderEvents, type RunnerDeps } from '../../src/superagent/host/assistant-events-runner.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const on: AssistantEventsRule = { enabled: true, ...DEFAULT_EVENT_CONFIG }
const seat = (session: string, over: Partial<SeatSnapshot> = {}): SeatSnapshot => ({ session, role: 'member', loaded: true, idle: false, openTickets: 0, queued: 0, ...over })

function harness(over: Partial<RunnerDeps> = {}) {
  let minute = 0
  const told: Array<{ session: string; text: string }> = []
  const logs: string[] = []
  const escalated: Array<{ token: string; text: string; why: string }> = []
  const file: { text: string | undefined; writes: number; clears: number } = { text: undefined, writes: 0, clears: 0 }
  const world: { rule: AssistantEventsRule | undefined; observers: string[]; seats: SeatSnapshot[] | undefined; takes: boolean; escalates: boolean; lastActivityMin: number; cards: TeamSnapshot['cards'] } =
    { rule: on, observers: ['obs'], seats: [seat('m1')], takes: true, escalates: true, lastActivityMin: 0, cards: [] }
  const deps: RunnerDeps = {
    rule: () => world.rule,
    observers: () => world.observers,
    snapshot: () => world.seats === undefined ? undefined : { nowMs: T0 + minute * MIN, seats: world.seats, lastActivityMs: T0 + world.lastActivityMin * MIN, cards: world.cards },
    deliver: (session, text) => { if (!world.takes) return false; told.push({ session, text }); return true },
    kept: { read: () => file.text === undefined ? undefined : JSON.parse(file.text) as unknown, write: (data: object) => { file.text = JSON.stringify(data); file.writes++ }, clear: () => { file.text = undefined; file.clears++ } },
    escalate: item => { escalated.push(item); return world.escalates },
    now: () => new Date(T0 + minute * MIN).toISOString(),
    logger: { info: (...args) => logs.push(`info ${String(args[0])}`), warn: (...args) => logs.push(`warn ${String(args[0])}`) },
    ...over,
  }
  const runner = new AssistantEventRunner(deps)
  return { runner, world, told, logs, file, escalated, at: (m: number) => { minute = m; world.lastActivityMin = Math.max(world.lastActivityMin, m); runner.tick() }, quietAt: (m: number) => { minute = m; runner.tick() }, deps }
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
    expect(h.told[0]!.text.replace(/ \[助理事件 [0-9a-f]{8}\]/g, '')).toMatch(/^\[助理事件\] 2026-12-09T10:10:00\.000Z · 1 event\(s\)\n- IDLE m1: a seat holding 1 open ticket\(s\) has stood idle without a ready report \(last report: working\)/)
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
    const lines = h.told.at(-1)!.text.replace(/ \[助理事件 [0-9a-f]{8}\]/g, '').split('\n').filter(line => line.startsWith('- ')).map(line => line.split(':')[0])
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
    ], '2026-12-09T10:00:00.000Z', Array.from({ length: 12 }, (_, i) => String(i).padStart(8, '0')))
    expect(text.split('\n')[0]).toBe('[助理事件] 2026-12-09T10:00:00.000Z · 12 event(s)')
    expect(text.split('\n').filter(line => line.startsWith('- ')).map(line => /\[助理事件 (\d{8})\]/.exec(line)?.[1])).toEqual(Array.from({ length: 12 }, (_, i) => String(i).padStart(8, '0')))
    const plain = text.replace(/ \[助理事件 \d{8}\]/g, '')
    for (const part of ['- IDLE m1: a seat holding 2 open ticket(s)', '- FREE m2: a member has no ticket', '- HALT: the whole team has stood idle with nothing waiting (3 seat(s))', '- QUIET: nothing on any ticket has changed for 20 minutes (it was already so when the host started)',
      '- PILE m1: 4 messages are waiting', '- JAM m1: an idle seat still has 1 message(s) waiting', '- CARD c1: a new card is waiting', '- CARD c2: a card is no longer current', '- CARD c3: a card has been waiting 20 minutes',
      '- CARD c4: a card has been waiting 200 minutes (it was already waiting when the host started)', '- BACK m1: IDLE is over', '- MOVE: HALT is over']) expect(plain, part).toContain(part)
    expect(text.split('\n').at(-2)).toContain('observations, not requests')
    expect(text.split('\n').at(-1)).toContain('Settle an event by quoting its [助理事件 …] token')
  })
})

describe('settling', () => {
  const toldTokens = (text: string): string[] => [...text.matchAll(/\[助理事件 ([0-9a-f]{8})\]/g)].map(match => match[1]!)
  const piled = () => {
    const h = harness()
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 6 })]
    h.at(1)
    return h
  }

  it('gives each event of a message its own token, and keeps them open until the observer settles them', () => {
    const h = piled()
    const ids = toldTokens(h.told[0]!.text)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    expect(h.runner.openEvents().map(event => event.id).sort()).toEqual([...ids].sort())
    expect(h.runner.openEvents()[0]).toMatchObject({ to: ['obs'], toldAt: T0 + MIN })
  })

  it('is settled by the session it was told to quoting the token, and only that event, and nothing else', () => {
    const h = piled()
    const [a, b] = toldTokens(h.told[0]!.text)
    expect(h.runner.settle('someone-else', `done ${eventToken(a!)}`)).toBe(0)
    expect(h.runner.settle('obs', 'a note with no token')).toBe(0)
    expect(h.runner.settle('obs', `a note ${eventToken('0'.repeat(8))}`)).toBe(0)
    expect(h.runner.openEvents()).toHaveLength(2)
    expect(h.runner.settle('obs', `I looked at it. ${eventToken(a!)}`)).toBe(1)
    expect(h.runner.openEvents().map(event => event.id)).toEqual([b])
    expect(h.runner.settle('obs', `again ${eventToken(a!)}`)).toBe(0)
    expect(h.runner.settle('obs', `${eventToken(b!)} and ${eventToken(a!)}`)).toBe(1)
    expect(h.runner.openEvents()).toEqual([])
  })

  it('one text that quotes several tokens settles them all', () => {
    const h = piled()
    const [a, b] = toldTokens(h.told[0]!.text)
    expect(h.runner.settle('obs', `both ${eventToken(a!)} ${eventToken(b!)}`)).toBe(2)
    expect(h.runner.openEvents()).toEqual([])
  })

  it('is settled only by a session it was told to: of two observers, the one that took the message', () => {
    const h = harness({ deliver: session => session === 'obs-b' })
    h.world.observers = ['obs-a', 'obs-b']
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(1)
    const [open] = h.runner.openEvents()
    expect(open).toMatchObject({ to: ['obs-b'] })
    expect(h.runner.settle('obs-a', eventToken(open!.id))).toBe(0)
    expect(h.runner.settle('obs-b', eventToken(open!.id))).toBe(1)
  })

  it('a settled event is not escalated, and the open events are kept across a restart', () => {
    const h = piled()
    const [a] = toldTokens(h.told[0]!.text)
    h.runner.settle('obs', eventToken(a!))
    const restarted = harness({ kept: h.deps.kept })
    restarted.world.seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 6 })]
    restarted.at(2)
    expect(restarted.runner.openEvents()).toHaveLength(1)
    const left = restarted.runner.openEvents()[0]!.id
    expect(left).toBe(toldTokens(h.told[0]!.text)[1])
    restarted.at(61)
    expect(restarted.escalated).toHaveLength(1)
    expect(restarted.escalated[0]!.token).toBe(eventToken(left))
  })
})

describe('what the observer does not settle goes to the owner after an hour', () => {
  const piled = () => { const h = harness(); h.at(0); h.world.seats = [seat('m1', { queued: 5 })]; h.at(1); return h }

  it('raises one card per event with its token and what it said, not before the hour and not twice', () => {
    const h = piled()
    h.at(60)
    expect(h.escalated).toEqual([])
    h.at(61)
    expect(h.escalated).toHaveLength(1)
    expect(h.escalated[0]).toMatchObject({ why: 'unsettled', text: 'PILE m1: 5 messages are waiting for a seat' })
    expect(h.escalated[0]!.token).toMatch(/^\[助理事件 [0-9a-f]{8}\]$/)
    expect(h.runner.openEvents()).toEqual([])
    h.at(62); h.at(300)
    expect(h.escalated).toHaveLength(1)
  })

  it('tries again on the next beat when no card could be raised, and keeps the event open meanwhile', () => {
    const h = piled()
    h.world.escalates = false
    h.at(61); h.at(62)
    expect(h.escalated).toHaveLength(2)
    expect(h.runner.openEvents()).toHaveLength(1)
    h.world.escalates = true
    h.at(63)
    expect(h.escalated).toHaveLength(3)
    expect(h.runner.openEvents()).toEqual([])
  })

  it('an event settled in time is never escalated', () => {
    const h = piled()
    const id = /\[助理事件 ([0-9a-f]{8})\]/.exec(h.told[0]!.text)![1]!
    h.at(30)
    h.runner.settle('obs', `handled ${eventToken(id)}`)
    h.at(120)
    expect(h.escalated).toEqual([])
  })

  it('raises one card for events nobody could be told for an hour, then waits another hour', () => {
    const h = harness()
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 })]
    h.world.takes = false
    h.at(1); h.at(30); h.at(60)
    expect(h.escalated).toEqual([])
    h.at(61)
    expect(h.escalated).toHaveLength(1)
    expect(h.escalated[0]).toMatchObject({ why: 'undelivered', text: 'PILE m1: 5 messages are waiting for a seat' })
    h.at(62); h.at(120)
    expect(h.escalated).toHaveLength(1)
    h.at(121)
    expect(h.escalated).toHaveLength(2)
    h.world.takes = true
    h.at(122)
    expect(h.told).toHaveLength(1)
    // Told at last, and then it is an event like any other: unsettled for an hour, it goes to the owner.
    h.at(181)
    expect(h.escalated).toHaveLength(2)
    h.at(183)
    expect(h.escalated).toHaveLength(3)
    expect(h.escalated[2]).toMatchObject({ why: 'unsettled' })
  })

  it('an undelivered hour is not carried into a later delivery: delivery resets it', () => {
    const h = harness()
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 })]
    h.world.takes = false
    h.at(1); h.at(50)
    h.world.takes = true
    h.at(51)
    h.world.seats = [seat('m1', { queued: 0 }), seat('m2', { queued: 5 })]
    h.world.takes = false
    h.at(52); h.at(100)
    expect(h.escalated).toEqual([])
  })
})

describe('the hourly limit', () => {
  const limited = (maxPerHour: number) => { const h = harness(); h.world.rule = { ...on, maxPerHour }; return h }
  const subjects = (text: string): string[] => [...text.matchAll(/^- (?:PILE|BACK\(PILE\)|BACK) (\S+)/gm)].map(match => match[1]!)

  it('tells no more than the limit in an hour, in the order of the table, and the rest when there is room', () => {
    const h = limited(2)
    h.at(0)
    h.world.seats = [seat('m3', { queued: 5 }), seat('m1', { queued: 5 }), seat('m2', { queued: 5 })]
    h.at(1)
    expect(h.told).toHaveLength(1)
    expect(subjects(h.told[0]!.text)).toEqual(['m1', 'm2'])
    h.at(2); h.at(30)
    expect(h.told).toHaveLength(1)
    h.at(60)
    expect(h.told).toHaveLength(1)
    h.at(61)
    expect(h.told).toHaveLength(2)
    expect(subjects(h.told[1]!.text)).toEqual(['m3'])
    expect(h.told[1]!.text).toContain('1 event(s)')
  })

  it('counts every event it tells, recoveries too, over the last hour', () => {
    const h = limited(3)
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 5 })]
    h.at(1)
    h.world.seats = [seat('m1', { queued: 0 }), seat('m2', { queued: 0 })]
    h.at(2)
    expect(h.told.map(row => (row.text.match(/^- /gm) ?? []).length)).toEqual([2, 1])
    h.at(3)
    expect(h.told).toHaveLength(2)
    h.at(62)
    expect(h.told).toHaveLength(3)
    expect(h.told[2]!.text).toContain('BACK')
  })

  it('a held-back event is not lost: what it was about is still told when it still holds, and a recovery waits for its turn', () => {
    const h = limited(1)
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 5 })]
    h.at(1)
    h.world.seats = [seat('m1', { queued: 0 }), seat('m2', { queued: 5 })]
    h.at(2)
    h.at(61)
    expect(h.told).toHaveLength(2)
    expect(subjects(h.told[1]!.text)).toEqual(['m2'])
    h.at(122)
    expect(h.told).toHaveLength(3)
    expect(h.told[2]!.text).toContain('- BACK(PILE)'.replace('BACK(PILE)', 'BACK'))
  })

  it('a held-back event does not become told in the state until it is told', () => {
    const h = limited(1)
    h.at(0)
    h.world.seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 5 })]
    h.at(1)
    expect(Object.entries(h.runner.current().conditions).filter(([, entry]) => entry.told === 'told').map(([key]) => key)).toEqual(['PILE:m1'])
  })

  it('the hour is kept across a restart', () => {
    const a = limited(1)
    a.at(0)
    a.world.seats = [seat('m1', { queued: 5 })]
    a.at(1)
    const b = harness({ kept: a.deps.kept })
    b.world.rule = { ...on, maxPerHour: 1 }
    b.world.seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 5 })]
    b.at(2)
    expect(b.told).toEqual([])
    b.at(62)
    expect(b.told).toHaveLength(1)
    expect(subjects(b.told[0]!.text)).toEqual(['m2'])
  })
})

describe('what is kept besides the engine state', () => {
  it('reads an older file that holds the engine state alone as having nothing open and nothing told', () => {
    const h = harness()
    h.file.text = JSON.stringify({ v: 1, baselined: true, conditions: {}, cards: {} })
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(1)
    expect(h.told).toHaveLength(1)
    expect(h.runner.openEvents()).toHaveLength(1)
  })

  it('ignores open events and counts that are not what it wrote', () => {
    const h = harness()
    h.file.text = JSON.stringify({ v: 1, baselined: true, conditions: {}, cards: {}, runner: { open: [{ id: 'zz' }, 7, null, { id: 'abcdef01', key: 'k', line: 'l', toldAt: 'x', to: [] }, { id: 'abcdef02', key: 'k', line: 'l', toldAt: T0, to: ['obs'] }], toldAt: ['x', 4, null], undeliveredSince: 'x' } })
    h.at(1)
    expect(h.runner.openEvents().map(event => event.id)).toEqual(['abcdef02'])
  })

  it('ignores an open event whose id is not what the host makes', () => {
    const h = harness()
    h.file.text = JSON.stringify({ v: 1, baselined: true, conditions: {}, cards: {}, runner: { open: [{ id: 'ZZZZZZZZ', key: 'k', line: 'l', toldAt: T0, to: ['obs'] }, { id: 'abcdef0', key: 'k', line: 'l', toldAt: T0, to: ['obs'] }], toldAt: [] } })
    h.at(1)
    expect(h.runner.openEvents()).toEqual([])
  })

  it('turning it off forgets the open events as well', () => {
    const h = harness()
    h.world.seats = [seat('m1', { queued: 5 })]
    h.at(0); h.at(1)
    h.world.rule = { ...on, enabled: false }
    h.at(2)
    expect(h.runner.openEvents()).toEqual([])
    expect(h.file.text).toBeUndefined()
  })
})
