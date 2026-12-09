// @vitest-environment node
/** #931 R3a: which events a team's assistant is told, from one beat to the next. Synthetic teams, injected clock. */
import { describe, expect, it } from 'vitest'
import { ASSISTANT_EVENT_CODES, DEFAULT_EVENT_CONFIG, FRESH_STATE, parseEngineState, parseEventConfig, stepAssistantEvents, type CardSnapshot, type EngineState, type EventConfig, type SeatSnapshot, type TeamSnapshot } from '../../src/superagent/host/assistant-events.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const seat = (session: string, over: Partial<SeatSnapshot> = {}): SeatSnapshot => ({ session, role: 'member', loaded: true, idle: false, openTickets: 0, queued: 0, ...over })
const team = (minute: number, seats: SeatSnapshot[], over: Partial<TeamSnapshot> = {}): TeamSnapshot => ({ nowMs: T0 + minute * MIN, seats, lastActivityMs: T0 + minute * MIN, cards: [], ...over })
const card = (id: string, atMinute: number, stale = false): CardSnapshot => ({ id, atMs: T0 + atMinute * MIN, stale })

const only = (code: typeof ASSISTANT_EVENT_CODES[number]): EventConfig => ({ ...DEFAULT_EVENT_CONFIG, on: [code] })
/** A listener that has already taken its first beat, so nothing that was already true is skipped. */
const listening: EngineState = { v: 1, baselined: true, conditions: {}, cards: {} }
/** Runs beats one after another from a state; each is `[minute, seats, over?]`. Returns what each told. */
function beats(start: EngineState, steps: Array<[number, SeatSnapshot[], Partial<TeamSnapshot>?]>, cfg: EventConfig = DEFAULT_EVENT_CONFIG): { told: string[][]; state: EngineState } {
  let state = start
  const told: string[][] = []
  for (const [minute, seats, over] of steps) {
    const out = stepAssistantEvents(state, team(minute, seats, over), cfg)
    told.push(out.events.map(event => `${event.code}${event.of !== undefined ? `(${event.of})` : ''}${event.subject !== undefined ? `:${event.subject}` : ''}`))
    state = out.state
  }
  return { told, state }
}

/** `beats` with one event on, for a case about that one: a team of one seat that stands idle is a halted team too. */
const beatsOn = (code: typeof ASSISTANT_EVENT_CODES[number], start: EngineState, steps: Array<[number, SeatSnapshot[], Partial<TeamSnapshot>?]>): ReturnType<typeof beats> => beats(start, steps, only(code))

describe('the thresholds', () => {
  it('default when none are given, and fill in what is missing', () => {
    expect(parseEventConfig(undefined)).toEqual(DEFAULT_EVENT_CONFIG)
    expect(parseEventConfig({})).toEqual(DEFAULT_EVENT_CONFIG)
    expect(parseEventConfig({ idleMin: 3, pile: 5 })).toEqual({ ...DEFAULT_EVENT_CONFIG, idleMin: 3, pile: 5 })
    expect(DEFAULT_EVENT_CONFIG).toMatchObject({ idleMin: 10, freeMin: 5, haltMin: 5, quietMin: 15, pile: 3, cardWaitMin: 15 })
  })

  it('refuse a threshold that is not a whole number in range, an unknown name, and an unknown event', () => {
    for (const bad of [null, 7, 'x', [1], { idleMin: 0 }, { idleMin: 1.5 }, { idleMin: '10' }, { idleMin: 1441 }, { freeMin: -1 }, { haltMin: Number.NaN }, { quietMin: null }, { cardWaitMin: 0 }, { pile: 0 }, { pile: 101 }, { pile: 2.5 }, { nope: 1 }, { on: 'IDLE' }, { on: ['NOPE'] }, { on: ['idle'] }, { on: [7] }]) {
      expect(typeof parseEventConfig(bad), JSON.stringify(bad)).toBe('string')
    }
    expect(parseEventConfig({ idleMin: 1, quietMin: 1440, pile: 100 })).toMatchObject({ idleMin: 1, quietMin: 1440, pile: 100 })
  })

  it('keep the events in their own order whatever order they are listed in', () => {
    expect(parseEventConfig({ on: ['CARD', 'IDLE', 'IDLE'] })).toMatchObject({ on: ['IDLE', 'CARD'] })
    expect(ASSISTANT_EVENT_CODES).toEqual(['IDLE', 'FREE', 'HALT', 'QUIET', 'PILE', 'JAM', 'CARD'])
  })
})

describe('the state kept between beats', () => {
  it('reads back what it wrote, and is fresh when the file is missing or not its own', () => {
    const { state } = beats(listening, [[0, [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]], [11, [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]]])
    expect(parseEngineState(JSON.parse(JSON.stringify(state)))).toEqual(state)
    for (const bad of [undefined, null, 7, 'x', [], {}, { v: 2 }, { v: 1, baselined: 'yes', conditions: {}, cards: {} }, { v: 1, baselined: true, conditions: null, cards: {} }, { v: 1, baselined: true, conditions: { A: { since: 'x' } }, cards: {} },
      { v: 1, baselined: true, conditions: { A: { since: 1, told: 'maybe' } }, cards: {} }, { v: 1, baselined: true, conditions: {}, cards: { c: { stale: 1, waitTold: false } } }]) {
      expect(parseEngineState(bad), JSON.stringify(bad)).toEqual(FRESH_STATE)
    }
  })
})

describe('IDLE and its recovery', () => {
  const stuck = (over: Partial<SeatSnapshot> = {}): SeatSnapshot => seat('m1', { idle: true, openTickets: 1, lastReport: 'working', ...over })

  it('is told once, after the seat has stood idle for the whole time, not before and not again', () => {
    const { told } = beatsOn('IDLE', listening, [[0, [stuck()]], [5, [stuck()]], [9, [stuck()]], [10, [stuck()]], [11, [stuck()]], [30, [stuck()]]])
    expect(told).toEqual([[], [], [], ['IDLE:m1'], [], []])
  })

  it('carries the tickets and the last report', () => {
    const first = stepAssistantEvents(listening, team(0, [stuck({ openTickets: 2 })]), only('IDLE'))
    const out = stepAssistantEvents(first.state, team(10, [stuck({ openTickets: 2 })]), only('IDLE'))
    expect(out.events).toEqual([{ code: 'IDLE', subject: 'm1', detail: { openTickets: 2, lastReport: 'working' } }])
  })

  it('is not told for a seat whose last report was ready, that holds no ticket, is not loaded, or whose state is not known', () => {
    for (const odd of [{ lastReport: 'ready' }, { openTickets: 0 }, { loaded: false }, { idle: undefined }, { idle: false }]) {
      expect(beatsOn('IDLE', listening, [[0, [stuck(odd)]], [10, [stuck(odd)]], [20, [stuck(odd)]]]).told.flat().filter(code => code.startsWith('IDLE')), JSON.stringify(odd)).toEqual([])
    }
  })

  it('starts again from nothing when the seat moves in between', () => {
    const { told } = beatsOn('IDLE', listening, [[0, [stuck()]], [8, [stuck()]], [9, [stuck({ idle: false })]], [10, [stuck()]], [17, [stuck()]], [19, [stuck()]], [20, [stuck()]]])
    expect(told).toEqual([[], [], [], [], [], [], ['IDLE:m1']])
  })

  it('is followed by BACK once, when the seat moves again; and no BACK for one that was never told', () => {
    const { told } = beatsOn('IDLE', listening, [[0, [stuck()]], [10, [stuck()]], [11, [stuck({ idle: false })]], [12, [stuck({ idle: false })]]])
    expect(told).toEqual([[], ['IDLE:m1'], ['BACK(IDLE):m1'], []])
    expect(beatsOn('IDLE', listening, [[0, [stuck()]], [5, [stuck({ idle: false })]], [6, [stuck({ idle: false })]]]).told).toEqual([[], [], []])
  })

  it('is told per seat', () => {
    const { told } = beatsOn('IDLE', listening, [[0, [stuck(), seat('m2', { idle: true, openTickets: 1, lastReport: 'blocked' })]], [10, [stuck(), seat('m2', { idle: true, openTickets: 1, lastReport: 'blocked' })]]])
    expect(told[1]).toEqual(['IDLE:m1', 'IDLE:m2'])
  })
})

describe('FREE and its recovery', () => {
  const free = (session = 'm1', over: Partial<SeatSnapshot> = {}): SeatSnapshot => seat(session, { idle: true, ...over })

  it('is told for a member with no ticket who has stood idle long enough, and MOVE when it gets work', () => {
    const { told } = beatsOn('FREE', listening, [[0, [free()]], [4, [free()]], [5, [free()]], [6, [free()]], [7, [free('m1', { idle: false, openTickets: 1 })]]])
    expect(told).toEqual([[], [], ['FREE:m1'], [], ['MOVE(FREE):m1']])
  })

  it('is never told for the router, nor for a seat that is not loaded or whose state is not known', () => {
    for (const odd of [{ role: 'router' as const }, { loaded: false }, { idle: undefined }]) {
      expect(beatsOn('FREE', listening, [[0, [free('x', odd)]], [10, [free('x', odd)]]]).told.flat().filter(code => code.startsWith('FREE')), JSON.stringify(odd)).toEqual([])
    }
  })
})

describe('HALT and its recovery', () => {
  const quiet = (): SeatSnapshot[] => [seat('r', { role: 'router', idle: true }), seat('m1', { idle: true }), seat('m2', { idle: true })]

  it('is told when every seat has stood idle with nothing waiting for the whole time, and MOVE when any moves', () => {
    const { told } = beats(listening, [[0, quiet()], [4, quiet()], [5, quiet()], [6, quiet()], [7, [seat('r', { role: 'router', idle: true }), seat('m1', { idle: false }), seat('m2', { idle: true })]]])
    expect(told.map(row => row.filter(code => code.includes('HALT')))).toEqual([[], [], ['HALT'], [], ['MOVE(HALT)']])
  })

  it('is not told while a seat is busy, a seat\'s state is not known, or a message waits for any seat', () => {
    for (const odd of [seat('m2', { idle: false }), seat('m2', { idle: undefined }), seat('m2', { idle: true, queued: 1 })]) {
      expect(beats(listening, [[0, [...quiet().slice(0, 2), odd]], [10, [...quiet().slice(0, 2), odd]]]).told.flat().filter(code => code.includes('HALT'))).toEqual([])
    }
  })

  it('ignores a seat that is not loaded, and a team with nothing loaded', () => {
    const some = [seat('r', { role: 'router', idle: true }), seat('m1', { idle: true, loaded: false })]
    expect(beats(listening, [[0, some], [5, some]]).told.flat().filter(code => code === 'HALT')).toEqual(['HALT'])
    const none = [seat('m1', { idle: true, loaded: false })]
    expect(beats(listening, [[0, none], [10, none]]).told.flat().filter(code => code === 'HALT')).toEqual([])
  })
})

describe('QUIET and its recovery', () => {
  it('is told when nothing has changed on any ticket for long enough, once, and MOVE when something does', () => {
    const idle = [seat('m1', { idle: true })]
    const out = [
      stepAssistantEvents(listening, team(10, idle, { lastActivityMs: T0 }), DEFAULT_EVENT_CONFIG),
    ]
    expect(out[0]!.events.map(e => e.code)).toEqual([])
    const quiet = stepAssistantEvents(listening, team(16, idle, { lastActivityMs: T0 }), DEFAULT_EVENT_CONFIG)
    expect(quiet.events).toEqual([{ code: 'QUIET', detail: { quietMinutes: 16 } }])
    expect(stepAssistantEvents(quiet.state, team(17, idle, { lastActivityMs: T0 }), DEFAULT_EVENT_CONFIG).events).toEqual([])
    expect(stepAssistantEvents(quiet.state, team(18, idle, { lastActivityMs: T0 + 17 * MIN }), DEFAULT_EVENT_CONFIG).events).toEqual([{ code: 'MOVE', of: 'QUIET', detail: {} }])
  })

  it('is told at exactly the quiet time and not a moment before', () => {
    const idle = [seat('m1', { idle: true })]
    const at = (minutes: number, extra = 0): TeamSnapshot => ({ nowMs: T0 + minutes * MIN + extra, seats: idle, lastActivityMs: T0, cards: [] })
    expect(stepAssistantEvents(listening, at(15, -1), only('QUIET')).events).toEqual([])
    expect(stepAssistantEvents(listening, at(15), only('QUIET')).events).toEqual([{ code: 'QUIET', detail: { quietMinutes: 15 } }])
    expect(stepAssistantEvents(listening, at(15), { ...only('QUIET'), quietMin: 20 }).events).toEqual([])
  })

  it('says nothing when the host does not know when anything last changed', () => {
    const idle = [seat('m1', { idle: true })]
    expect(stepAssistantEvents(listening, team(500, idle, { lastActivityMs: undefined }), DEFAULT_EVENT_CONFIG).events.map(e => e.code)).not.toContain('QUIET')
  })
})

describe('PILE and JAM', () => {
  it('PILE is told at once when messages waiting reach the limit, and BACK when they fall below it', () => {
    const { told } = beats(listening, [[0, [seat('m1', { queued: 2 })]], [1, [seat('m1', { queued: 3 })]], [2, [seat('m1', { queued: 5 })]], [3, [seat('m1', { queued: 2 })]]])
    expect(told).toEqual([[], ['PILE:m1'], [], ['BACK(PILE):m1']])
  })

  it('PILE follows its threshold', () => {
    expect(beats(listening, [[0, [seat('m1', { queued: 2 })]]], { ...DEFAULT_EVENT_CONFIG, pile: 2 }).told).toEqual([['PILE:m1']])
  })

  it('JAM is told when an idle seat still has a message waiting on the next beat, not on the first', () => {
    const jam = (): SeatSnapshot => seat('m1', { idle: true, queued: 1 })
    const { told } = beats(listening, [[0, [jam()]], [1, [jam()]], [2, [jam()]], [3, [seat('m1', { idle: true, queued: 0 })]]])
    expect(told.map(row => row.filter(code => code.includes('JAM')))).toEqual([[], ['JAM:m1'], [], ['BACK(JAM):m1']])
  })

  it('JAM is not told for a busy seat, an unloaded one, or one whose state is not known', () => {
    for (const odd of [{ idle: false }, { loaded: false }, { idle: undefined }]) {
      expect(beats(listening, [[0, [seat('m1', { queued: 1, ...odd })]], [1, [seat('m1', { queued: 1, ...odd })]]]).told.flat().filter(code => code.includes('JAM')), JSON.stringify(odd)).toEqual([])
    }
  })
})

describe('CARD', () => {
  it('is told when a card appears, when it goes stale, and when it has waited too long, each once', () => {
    const seats = [seat('m1')]
    const { told } = beats(listening, [[0, seats, { cards: [card('c1', 0)] }], [5, seats, { cards: [card('c1', 0)] }], [6, seats, { cards: [card('c1', 0, true)] }], [14, seats, { cards: [card('c1', 0, true)] }], [15, seats, { cards: [card('c1', 0, true)] }], [16, seats, { cards: [card('c1', 0, true)] }], [17, seats, { cards: [] }]])
    expect(told.map(row => row.filter(code => code.startsWith('CARD')))).toEqual([['CARD:c1'], [], ['CARD:c1'], [], ['CARD:c1'], [], []])
  })

  it('says which of the three it is', () => {
    const seats = [seat('m1')]
    const a = stepAssistantEvents(listening, team(0, seats, { cards: [card('c1', 0)] }), DEFAULT_EVENT_CONFIG)
    expect(a.events).toEqual([{ code: 'CARD', subject: 'c1', detail: { reason: 'new' } }])
    const b = stepAssistantEvents(a.state, team(1, seats, { cards: [card('c1', 0, true)] }), DEFAULT_EVENT_CONFIG)
    expect(b.events).toEqual([{ code: 'CARD', subject: 'c1', detail: { reason: 'stale' } }])
    const c = stepAssistantEvents(b.state, team(20, seats, { cards: [card('c1', 0, true)] }), DEFAULT_EVENT_CONFIG)
    expect(c.events).toEqual([{ code: 'CARD', subject: 'c1', detail: { reason: 'waiting', minutes: 20 } }])
  })

  it('has no recovery, and forgets a card that is gone, so the same id coming back is new', () => {
    const seats = [seat('m1')]
    const { told, state } = beats(listening, [[0, seats, { cards: [card('c1', 0)] }], [1, seats, { cards: [] }], [2, seats, { cards: [card('c1', 2)] }]])
    expect(told.flat()).toEqual(['CARD:c1', 'CARD:c1'])
    expect(Object.keys(state.cards)).toEqual(['c1'])
    const kept = beats(listening, [[0, [seat('m1')], { cards: [card('c1', 0), card('c2', 0)] }], [1, [seat('m1')], { cards: [card('c2', 0)] }]]).state
    expect(Object.keys(kept.cards)).toEqual(['c2'])
    expect(beats(listening, [[0, [seat('m1')], { cards: [card('c1', 0)] }], [1, [seat('m1')], { cards: [] }]]).state.cards).toEqual({})
  })

  it('tells each card of a beat', () => {
    const out = stepAssistantEvents(listening, team(0, [seat('m1')], { cards: [card('c2', 0), card('c1', 0)] }), DEFAULT_EVENT_CONFIG)
    expect(out.events.map(e => e.subject)).toEqual(['c1', 'c2'])
  })
})

describe('the first beat, and a restart', () => {
  it('adopts what is already true and tells none of it: a pile, a long quiet, a card already waiting', () => {
    const seats = [seat('m1', { queued: 4 })]
    const first = stepAssistantEvents(FRESH_STATE, team(0, seats, { lastActivityMs: T0 - 60 * MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(first.events).toEqual([])
    expect(first.state.baselined).toBe(true)
    // What was adopted is not told as recovered either; what was not yet due still comes when it is.
    const second = stepAssistantEvents(first.state, team(1, [seat('m1', { queued: 0 })], { lastActivityMs: T0 + MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(second.events).toEqual([])
    const third = stepAssistantEvents(second.state, team(15, [seat('m1')], { lastActivityMs: T0 + MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(third.events).toEqual([{ code: 'CARD', subject: 'fresh', detail: { reason: 'waiting', minutes: 16 } }])
  })

  it('still counts the time an idle seat has stood from the first beat on', () => {
    const stuck = seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })
    const { told } = beatsOn('IDLE', FRESH_STATE, [[0, [stuck]], [9, [stuck]], [10, [stuck]]])
    expect(told).toEqual([[], [], ['IDLE:m1']])
  })

  it('does not tell again after a restart: the state, written and read back, gives the same beat nothing new', () => {
    const seats = [seat('m1', { idle: true, openTickets: 1, lastReport: 'working', queued: 4 })]
    const steps: Array<[number, SeatSnapshot[], Partial<TeamSnapshot>?]> = [[0, seats], [10, seats, { lastActivityMs: T0 - 40 * MIN, cards: [card('c1', 0)] }]]
    const { state } = beats(listening, steps)
    const restarted = parseEngineState(JSON.parse(JSON.stringify(state)))
    const again = stepAssistantEvents(restarted, team(11, seats, { lastActivityMs: T0 - 40 * MIN, cards: [card('c1', 0)] }), DEFAULT_EVENT_CONFIG)
    expect(again.events).toEqual([])
    expect(again.state.conditions).toEqual(restarted.conditions)
  })

  it('a state that cannot be read is a fresh start: it adopts, and does not tell what was already told', () => {
    const seats = [seat('m1', { queued: 4 })]
    const out = stepAssistantEvents(parseEngineState('garbage'), team(0, seats, { lastActivityMs: T0 - 99 * MIN, cards: [card('c1', -20)] }), DEFAULT_EVENT_CONFIG)
    expect(out.events).toEqual([])
  })
})

describe('one beat is one message', () => {
  it('returns every event of the beat together, in the order of the table, recoveries after their event', () => {
    const before = beats(listening, [[0, [seat('a', { idle: true, openTickets: 1, lastReport: 'working' }), seat('b', { idle: true }), seat('c', { queued: 3 })]]]).state
    const out = stepAssistantEvents(before, team(10, [seat('a', { idle: false, openTickets: 1 }), seat('b', { idle: true }), seat('c', { queued: 0 }), seat('d', { queued: 5 })], { cards: [card('k', 0)] }), DEFAULT_EVENT_CONFIG)
    expect(out.events.map(e => `${e.code}${e.of !== undefined ? `(${e.of})` : ''}:${e.subject ?? ''}`)).toEqual(['FREE:b', 'PILE:d', 'BACK(PILE):c', 'CARD:k'])
  })

  it('returns nothing, and the same state, when nothing changed', () => {
    const seats = [seat('m1', { queued: 1 })]
    const a = stepAssistantEvents(listening, team(0, seats), DEFAULT_EVENT_CONFIG)
    const b = stepAssistantEvents(a.state, team(1, seats), DEFAULT_EVENT_CONFIG)
    expect(b.events).toEqual([])
    expect(b.state).toEqual(a.state)
  })
})

describe('which events are on', () => {
  it('tells only the ones listed, and none of the recoveries of the others', () => {
    const cfg = parseEventConfig({ on: ['PILE'] }) as EventConfig
    const stuck = (queued: number): SeatSnapshot => seat('m1', { idle: true, openTickets: 1, lastReport: 'working', queued })
    const { told } = beats(listening, [[0, [stuck(0)]], [10, [stuck(3)]], [11, [stuck(0)]]], cfg)
    expect(told).toEqual([[], ['PILE:m1'], ['BACK(PILE):m1']])
  })

  it('does not tell the recovery of an event that has been turned off since it was told', () => {
    const stuck = (idle: boolean): SeatSnapshot => seat('m1', { idle, openTickets: 1, lastReport: 'working' })
    const { state } = beatsOn('IDLE', listening, [[0, [stuck(true)]], [10, [stuck(true)]]])
    expect(Object.keys(state.conditions)).toContain('IDLE:m1')
    expect(stepAssistantEvents(state, team(11, [stuck(false)]), only('PILE')).events).toEqual([])
    expect(stepAssistantEvents(state, team(11, [stuck(false)]), only('IDLE')).events).toEqual([{ code: 'BACK', of: 'IDLE', subject: 'm1', detail: {} }])
  })

  it('tells nothing when none are on', () => {
    const cfg = parseEventConfig({ on: [] }) as EventConfig
    expect(beats(listening, [[0, [seat('m1', { idle: true, queued: 9 })]], [30, [seat('m1', { idle: true, queued: 9 })], { cards: [card('c', 0)] }]], cfg).told).toEqual([[], []])
  })
})

describe('purity', () => {
  it('does not change what it is given, and gives the same answer to the same beat', () => {
    const state: EngineState = Object.freeze({ v: 1, baselined: true, conditions: Object.freeze({ 'PILE:m1': Object.freeze({ since: T0, told: 'told' as const }) }), cards: Object.freeze({}) })
    const snap = team(5, Object.freeze([seat('m1', { queued: 0 })]) as SeatSnapshot[], { cards: Object.freeze([card('c', 0)]) as CardSnapshot[] })
    const a = stepAssistantEvents(state, snap, DEFAULT_EVENT_CONFIG)
    const b = stepAssistantEvents(state, snap, DEFAULT_EVENT_CONFIG)
    expect(a).toEqual(b)
    expect(a.events.map(e => e.code)).toEqual(['BACK', 'CARD'])
  })
})
