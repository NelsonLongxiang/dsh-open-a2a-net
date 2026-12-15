// @vitest-environment node
/** #931 R3a: which events a team's assistant is told, from one beat to the next. Synthetic teams, injected clock. */
import { describe, expect, it } from 'vitest'
import { ASSISTANT_EVENT_CODES, DEFAULT_EVENT_CONFIG, eventKey, FRESH_STATE, parseEngineState, parseEventConfig, stepAssistantEvents, type CardSnapshot, type EngineState, type EventConfig, type SeatSnapshot, type TeamSnapshot } from '../../src/superagent/host/assistant-events.ts'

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
    expect(parseEventConfig({ cooldownMin: 30 })).toEqual({ ...DEFAULT_EVENT_CONFIG, cooldownMin: 30 })
    expect(DEFAULT_EVENT_CONFIG).toMatchObject({ idleMin: 10, freeMin: 5, haltMin: 5, quietMin: 15, pile: 3, cardWaitMin: 15, cooldownMin: 60, maxPerHour: 12 })
    expect(parseEventConfig({ maxPerHour: 30 })).toEqual({ ...DEFAULT_EVENT_CONFIG, maxPerHour: 30 })
  })

  it('refuse a threshold that is not a whole number in range, an unknown name, and an unknown event', () => {
    for (const bad of [null, 7, 'x', [1], { idleMin: 0 }, { idleMin: 1.5 }, { idleMin: '10' }, { idleMin: 1441 }, { freeMin: -1 }, { haltMin: Number.NaN }, { quietMin: null }, { cardWaitMin: 0 }, { cooldownMin: 0 }, { cooldownMin: 1441 }, { maxPerHour: 0 }, { maxPerHour: 101 }, { maxPerHour: 1.5 }, { maxPerHour: '12' }, { pile: 0 }, { pile: 101 }, { pile: 2.5 }, { nope: 1 }, { on: 'IDLE' }, { on: ['NOPE'] }, { on: ['idle'] }, { on: [7] }]) {
      expect(typeof parseEventConfig(bad), JSON.stringify(bad)).toBe('string')
    }
    expect(parseEventConfig({ idleMin: 1, quietMin: 1440, pile: 100 })).toMatchObject({ idleMin: 1, quietMin: 1440, pile: 100 })
  })

  it('keep the events in their own order whatever order they are listed in', () => {
    expect(parseEventConfig({ on: ['CARD', 'IDLE', 'IDLE'] })).toMatchObject({ on: ['IDLE', 'CARD'] })
    expect(ASSISTANT_EVENT_CODES).toEqual(['IDLE', 'FREE', 'HALT', 'QUIET', 'PILE', 'JAM', 'CARD', 'FOCUS', 'BALANCE', 'SELF'])
  })
})

describe('the state kept between beats', () => {
  it('reads back what it wrote, and is fresh when the file is missing or not its own', () => {
    const { state } = beats(listening, [[0, [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]], [11, [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]]])
    expect(parseEngineState(JSON.parse(JSON.stringify(state)))).toEqual(state)
    for (const bad of [undefined, null, 7, 'x', [], {}, { v: 2 }, { v: 1, baselined: 'yes', conditions: {}, cards: {} }, { v: 1, baselined: true, conditions: null, cards: {} }, { v: 1, baselined: true, conditions: { A: { since: 'x' } }, cards: {} },
      { v: 1, baselined: true, conditions: { A: { since: 1, told: 'maybe' } }, cards: {} }, { v: 1, baselined: true, conditions: {}, cards: { c: { stale: 1, waitTold: false } } },
      { v: 2, baselined: true, conditions: {}, cards: {} }, { v: 1, baselined: true, conditions: { A: { since: 1, unknownSince: 'x' } }, cards: {} }, { v: 1, baselined: true, conditions: {}, cards: { c: { stale: false, waitTold: false, adoptedAt: 'x' } } }]) {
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
  it('adopts what is already true and tells none of it on that beat: a pile, a long quiet, a card already waiting', () => {
    const seats = [seat('m1', { queued: 4 })]
    const first = stepAssistantEvents(FRESH_STATE, team(0, seats, { lastActivityMs: T0 - 60 * MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(first.events).toEqual([])
    expect(first.state.baselined).toBe(true)
    // What was adopted and then ends is not told as recovered; what was not yet due still comes when it is.
    const second = stepAssistantEvents(first.state, team(1, [seat('m1', { queued: 0 })], { lastActivityMs: T0 + MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(second.events).toEqual([])
    const third = stepAssistantEvents(second.state, team(15, [seat('m1')], { lastActivityMs: T0 + MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(third.events).toEqual([{ code: 'CARD', subject: 'fresh', detail: { reason: 'waiting', minutes: 16 } }])
    // The card that was already waiting when the listener began is told once, a cooldown later.
    const late = stepAssistantEvents(third.state, team(60, [seat('m1')], { lastActivityMs: T0 + 55 * MIN, cards: [card('old', -30), card('fresh', -1)] }), DEFAULT_EVENT_CONFIG)
    expect(late.events).toEqual([{ code: 'CARD', subject: 'old', detail: { reason: 'carried-over', minutes: 90 } }])
  })

  it('tells what was already wrong when the host came up, once, if it still holds a cooldown later: a pile, a long quiet, a waiting card', () => {
    const busy = (queued: number): SeatSnapshot[] => [seat('m1', { queued })]
    const at = (minute: number, queued: number, cards: CardSnapshot[] = [card('old', -180)]): TeamSnapshot => ({ nowMs: T0 + minute * MIN, seats: busy(queued), lastActivityMs: T0 - 240 * MIN, cards })
    for (const start of [FRESH_STATE, parseEngineState('a state file that cannot be read')]) {
      let state = stepAssistantEvents(start, at(0, 20), DEFAULT_EVENT_CONFIG).state
      const told: string[][] = []
      for (const [minute, queued] of [[1, 30], [30, 60], [59, 80], [60, 90], [61, 95], [120, 99], [600, 99]] as const) {
        const out = stepAssistantEvents(state, at(minute, queued), DEFAULT_EVENT_CONFIG)
        told.push(out.events.map(e => `${e.code}${e.subject !== undefined ? `:${e.subject}` : ''}${e.detail.carriedOver === true ? '*' : ''}${typeof e.detail.reason === 'string' ? `/${e.detail.reason}` : ''}`))
        state = out.state
      }
      expect(told).toEqual([[], [], [], ['QUIET*', 'PILE:m1*', 'CARD:old/carried-over'], [], [], []])
    }
  })

  it('tells what was carried over after the cooldown the owner set, not a fixed one', () => {
    const first = stepAssistantEvents(FRESH_STATE, team(0, [seat('m1', { queued: 20 })]), only('PILE'))
    for (const [cooldownMin, minute, count] of [[30, 29, 0], [30, 30, 1], [120, 60, 0], [120, 120, 1]] as const) {
      expect(stepAssistantEvents(first.state, team(minute, [seat('m1', { queued: 20 })]), { ...only('PILE'), cooldownMin }).events, `${cooldownMin} at ${minute}`).toHaveLength(count)
    }
  })

  it('says what the numbers are when it tells what was carried over', () => {
    const first = stepAssistantEvents(FRESH_STATE, team(0, [seat('m1', { queued: 20 })], { lastActivityMs: T0 - 240 * MIN }), DEFAULT_EVENT_CONFIG)
    const out = stepAssistantEvents(first.state, team(60, [seat('m1', { queued: 90 })], { lastActivityMs: T0 - 240 * MIN }), DEFAULT_EVENT_CONFIG)
    expect(out.events).toEqual([{ code: 'QUIET', detail: { quietMinutes: 300, carriedOver: true } }, { code: 'PILE', subject: 'm1', detail: { queued: 90, carriedOver: true } }])
  })

  it('does not tell what was adopted if it ended before the cooldown, and later tells it normally if it comes back', () => {
    const { told } = beatsOn('PILE', FRESH_STATE, [[0, [seat('m1', { queued: 5 })]], [10, [seat('m1', { queued: 0 })]], [70, [seat('m1', { queued: 0 })]], [71, [seat('m1', { queued: 5 })]]])
    expect(told).toEqual([[], [], [], ['PILE:m1']])
  })

  it('does not tell a card carried over if it was told as waiting first', () => {
    const seats = [seat('m1')]
    const { told } = beats(FRESH_STATE, [[0, seats, { cards: [card('c', 0)] }], [15, seats, { cards: [card('c', 0)] }], [61, seats, { cards: [card('c', 0)] }]])
    expect(told.map(row => row.filter(code => code.startsWith('CARD')))).toEqual([[], ['CARD:c'], []])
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

describe('a recovery needs evidence', () => {
  const stuck = (over: Partial<SeatSnapshot> = {}): SeatSnapshot => seat('m1', { idle: true, openTickets: 1, lastReport: 'working', ...over })
  const told = (cfg: EventConfig = only('IDLE')): EngineState => beats(listening, [[0, [stuck()]], [10, [stuck()]]], cfg).state

  it('an unloaded seat, a seat whose state is not known and a seat that has left the team are not recoveries, and what was told is kept', () => {
    for (const [name, gone] of [['unloaded', [stuck({ loaded: false })]], ['unknown', [stuck({ idle: undefined })]], ['left the team', []]] as const) {
      const state = told()
      const away = stepAssistantEvents(state, team(11, [...gone]), only('IDLE'))
      expect(away.events, name).toEqual([])
      expect(away.state.conditions['IDLE:m1'], name).toMatchObject({ told: 'told' })
      // It comes back still stuck: the same state, nothing said again.
      const back = stepAssistantEvents(away.state, team(12, [stuck()]), only('IDLE'))
      expect(back.events, name).toEqual([])
      // It comes back moving: now it is a recovery.
      const moving = stepAssistantEvents(away.state, team(12, [stuck({ idle: false })]), only('IDLE'))
      expect(moving.events.map(e => e.code), name).toEqual(['BACK'])
    }
  })

  it('a source that flickers does not turn one stuck seat into IDLE, BACK, IDLE again', () => {
    let state = told()
    const heard: string[] = []
    for (let minute = 11; minute <= 80; minute++) {
      const out = stepAssistantEvents(state, team(minute, [stuck(minute % 3 === 0 ? { idle: undefined } : {})]), only('IDLE'))
      heard.push(...out.events.map(e => e.code))
      state = out.state
    }
    expect(heard).toEqual([])
  })

  it('a seat that is found moving is a recovery; so is one that no longer holds a ticket or has reported ready', () => {
    for (const next of [stuck({ idle: false }), stuck({ openTickets: 0 }), stuck({ lastReport: 'ready' })]) {
      expect(stepAssistantEvents(told(), team(11, [next]), only('IDLE')).events.map(e => e.code), JSON.stringify(next)).toEqual(['BACK'])
    }
  })

  it('FREE, JAM and PILE do not recover on a seat that is unloaded, unknown or gone either', () => {
    const free = (over: Partial<SeatSnapshot> = {}): SeatSnapshot => seat('m1', { idle: true, ...over })
    const freeTold = beatsOn('FREE', listening, [[0, [free()]], [5, [free()]]]).state
    const jamTold = beatsOn('JAM', listening, [[0, [free({ queued: 1 })]], [1, [free({ queued: 1 })]]]).state
    const pileTold = beatsOn('PILE', listening, [[0, [free({ queued: 4 })]]]).state
    for (const [code, state] of [['FREE', freeTold], ['JAM', jamTold], ['PILE', pileTold]] as const) {
      // A pile is a count, so a seat whose idleness is not known can still show it has gone down; the others cannot.
      for (const gone of code === 'PILE' ? [[free({ loaded: false })], []] : [[free({ loaded: false })], [free({ idle: undefined })], []]) {
        expect(stepAssistantEvents(state, team(9, gone), only(code)).events, `${code} ${JSON.stringify(gone)}`).toEqual([])
      }
    }
    expect(stepAssistantEvents(freeTold, team(9, [free({ idle: false, openTickets: 1 })]), only('FREE')).events.map(e => e.code)).toEqual(['MOVE'])
    expect(stepAssistantEvents(jamTold, team(9, [free({ queued: 0 })]), only('JAM')).events.map(e => e.code)).toEqual(['BACK'])
    expect(stepAssistantEvents(pileTold, team(9, [free({ queued: 1 })]), only('PILE')).events.map(e => e.code)).toEqual(['BACK'])
  })

  it('HALT recovers when a loaded seat is seen moving, and not when a seat only goes unknown or away', () => {
    const quiet = (): SeatSnapshot[] => [seat('r', { role: 'router', idle: true }), seat('m1', { idle: true })]
    const haltTold = beatsOn('HALT', listening, [[0, quiet()], [5, quiet()]]).state
    for (const next of [[seat('r', { role: 'router', idle: true }), seat('m1', { idle: undefined })], [seat('r', { role: 'router', idle: true })], [seat('r', { role: 'router', idle: true }), seat('m1', { idle: true, loaded: false })], []]) {
      expect(stepAssistantEvents(haltTold, team(6, next), only('HALT')).events, JSON.stringify(next)).toEqual([])
    }
    expect(stepAssistantEvents(haltTold, team(6, [seat('r', { role: 'router', idle: true }), seat('m1', { idle: false })]), only('HALT')).events.map(e => e.code)).toEqual(['MOVE'])
    // A message waiting for a seat is not the team moving (it would be a JAM a beat later).
    expect(stepAssistantEvents(haltTold, team(6, [seat('r', { role: 'router', idle: true }), seat('m1', { idle: true, queued: 1 })]), only('HALT')).events).toEqual([])
  })

  it('a seat that is not loaded is no evidence that the team moves, whatever it last said', () => {
    const quiet = (): SeatSnapshot[] => [seat('r', { role: 'router', idle: true }), seat('m1', { idle: true })]
    const haltTold = beatsOn('HALT', listening, [[0, quiet()], [5, quiet()]]).state
    expect(stepAssistantEvents(haltTold, team(6, [seat('r', { role: 'router', idle: true }), seat('m1', { idle: false, loaded: false, queued: 5 })]), only('HALT')).events).toEqual([])
  })

  it('what could not be judged is kept in the state with when it began, and read back', () => {
    const { state } = beatsOn('IDLE', listening, [[0, [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]], [10, [seat('m1', { idle: true, openTickets: 1, lastReport: 'working' })]]])
    const away = stepAssistantEvents(state, team(11, []), only('IDLE')).state
    expect(away.conditions['IDLE:m1']).toMatchObject({ told: 'told', unknownSince: T0 + 11 * MIN })
    expect(parseEngineState(JSON.parse(JSON.stringify(away)))).toEqual(away)
    const first = stepAssistantEvents(FRESH_STATE, team(0, [seat('m1')], { cards: [card('c', -30)] }), DEFAULT_EVENT_CONFIG).state
    expect(first.cards.c).toMatchObject({ adoptedAt: T0 })
    expect(parseEngineState(JSON.parse(JSON.stringify(first)))).toEqual(first)
  })

  it('an IDLE seat that goes unknown does not also make the team\'s HALT recover', () => {
    const both = (idle: boolean | undefined): SeatSnapshot[] => [seat('m1', { idle, openTickets: 1, lastReport: 'working' }), seat('m2', { idle: true })]
    const { state } = beats(listening, [[0, both(true)], [10, both(true)]])
    expect(Object.keys(state.conditions).sort()).toEqual(['FREE:m2', 'HALT', 'IDLE:m1'])
    const out = stepAssistantEvents(state, team(11, both(undefined)), DEFAULT_EVENT_CONFIG)
    expect(out.events).toEqual([])
  })

  it('QUIET recovers only when activity is seen again, not when the host loses sight of it', () => {
    const idle = [seat('m1', { idle: true })]
    const quietTold = stepAssistantEvents(listening, team(20, idle, { lastActivityMs: T0 }), only('QUIET')).state
    expect(stepAssistantEvents(quietTold, team(21, idle, { lastActivityMs: undefined }), only('QUIET')).events).toEqual([])
    expect(stepAssistantEvents(quietTold, team(21, idle, { lastActivityMs: T0 + 20 * MIN }), only('QUIET')).events.map(e => e.code)).toEqual(['MOVE'])
  })

  it('forgets what could not be judged at exactly a day, and not a moment before', () => {
    const away = (minutes: number, extra = 0): TeamSnapshot => ({ nowMs: T0 + minutes * MIN + extra, seats: [], lastActivityMs: T0, cards: [] })
    const first = stepAssistantEvents(told(), away(11), only('IDLE')).state
    expect(first.conditions['IDLE:m1']).toMatchObject({ unknownSince: T0 + 11 * MIN })
    expect(Object.keys(stepAssistantEvents(first, away(11 + 24 * 60, -1), only('IDLE')).state.conditions)).toEqual(['IDLE:m1'])
    expect(Object.keys(stepAssistantEvents(first, away(11 + 24 * 60), only('IDLE')).state.conditions)).toEqual([])
  })

  it('forgets, without a word, what could not be judged for a day, so the state does not grow with seats that never come back', () => {
    let state = told()
    for (const minute of [11, 600, 1450, 1500]) state = stepAssistantEvents(state, team(minute, []), only('IDLE')).state
    expect(Object.keys(state.conditions)).toEqual([])
    const kept = stepAssistantEvents(told(), team(1000, []), only('IDLE')).state
    expect(Object.keys(kept.conditions)).toEqual(['IDLE:m1'])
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

describe('holding an event back', () => {
  const none = (): boolean => false
  const stuckSeat = (over: Partial<SeatSnapshot> = {}): SeatSnapshot => seat('m1', { idle: true, openTickets: 1, lastReport: 'working', ...over })

  it('names an event by its code, what it is about and, for a card, why', () => {
    expect(eventKey({ code: 'IDLE', subject: 'm1', detail: {} })).toBe('IDLE:m1:')
    expect(eventKey({ code: 'HALT', detail: {} })).toBe('HALT::')
    expect(eventKey({ code: 'BACK', of: 'IDLE', subject: 'm1', detail: {} })).toBe('BACK(IDLE):m1:')
    expect(eventKey({ code: 'CARD', subject: 'c1', detail: { reason: 'waiting', minutes: 20 } })).toBe('CARD:c1:waiting')
  })

  it('tells everything when nothing is held back', () => {
    const state = beatsOn('IDLE', listening, [[0, [stuckSeat()]]]).state
    expect(stepAssistantEvents(state, team(10, [stuckSeat()]), only('IDLE'), () => true).events).toHaveLength(1)
    expect(stepAssistantEvents(state, team(10, [stuckSeat()]), only('IDLE')).events).toHaveLength(1)
  })

  it('leaves a held-back event untold, and tells it on the first beat that may', () => {
    const state = beatsOn('IDLE', listening, [[0, [stuckSeat()]]]).state
    const held = stepAssistantEvents(state, team(10, [stuckSeat()]), only('IDLE'), none)
    expect(held.events).toEqual([])
    expect(held.state.conditions['IDLE:m1']).toMatchObject({ told: undefined })
    const later = stepAssistantEvents(held.state, team(11, [stuckSeat()]), only('IDLE'))
    expect(later.events.map(e => e.code)).toEqual(['IDLE'])
    expect(later.state.conditions['IDLE:m1']).toMatchObject({ told: 'told' })
  })

  it('holds back only the events it is asked to, and the rest are told and kept as told', () => {
    const seats = [seat('m1', { queued: 5 }), seat('m2', { queued: 5 })]
    const state = beatsOn('PILE', listening, [[0, [seat('m1'), seat('m2')]]]).state
    const out = stepAssistantEvents(state, team(1, seats), only('PILE'), key => key === 'PILE:m1:')
    expect(out.events.map(e => e.subject)).toEqual(['m1'])
    expect(out.state.conditions['PILE:m1']).toMatchObject({ told: 'told' })
    expect(out.state.conditions['PILE:m2']).toMatchObject({ told: undefined })
  })

  it('leaves a held-back carried-over event adopted, to be told later', () => {
    const first = stepAssistantEvents(FRESH_STATE, team(0, [seat('m1', { queued: 5 })]), only('PILE'))
    const held = stepAssistantEvents(first.state, team(60, [seat('m1', { queued: 5 })]), only('PILE'), none)
    expect(held.events).toEqual([])
    expect(held.state.conditions['PILE:m1']).toMatchObject({ told: 'adopted' })
    expect(stepAssistantEvents(held.state, team(61, [seat('m1', { queued: 5 })]), only('PILE')).events).toMatchObject([{ code: 'PILE', detail: { carriedOver: true } }])
  })

  it('leaves a held-back recovery to be told later, with the evidence still needed', () => {
    const told = beatsOn('PILE', listening, [[0, [seat('m1')]], [1, [seat('m1', { queued: 5 })]]]).state
    const held = stepAssistantEvents(told, team(2, [seat('m1', { queued: 0 })]), only('PILE'), none)
    expect(held.events).toEqual([])
    expect(held.state.conditions['PILE:m1']).toMatchObject({ told: 'told' })
    expect(stepAssistantEvents(held.state, team(3, [seat('m1', { queued: 0 })]), only('PILE')).events.map(e => e.code)).toEqual(['BACK'])
  })

  it('leaves a held-back card as it was: new is new again, stale stays to be told, waiting and carried-over wait', () => {
    const seats = [seat('m1')]
    const fresh = stepAssistantEvents(listening, team(0, seats, { cards: [card('c1', 0)] }), only('CARD'), none)
    expect(fresh.events).toEqual([]); expect(fresh.state.cards).toEqual({})
    expect(stepAssistantEvents(fresh.state, team(1, seats, { cards: [card('c1', 0)] }), only('CARD')).events).toMatchObject([{ detail: { reason: 'new' } }])
    const known = stepAssistantEvents(listening, team(0, seats, { cards: [card('c1', 0)] }), only('CARD')).state
    const staleHeld = stepAssistantEvents(known, team(1, seats, { cards: [card('c1', 0, true)] }), only('CARD'), none)
    expect(staleHeld.events).toEqual([]); expect(staleHeld.state.cards.c1).toMatchObject({ stale: false })
    expect(stepAssistantEvents(staleHeld.state, team(2, seats, { cards: [card('c1', 0, true)] }), only('CARD')).events).toMatchObject([{ detail: { reason: 'stale' } }])
    const waitHeld = stepAssistantEvents(known, team(16, seats, { cards: [card('c1', 0)] }), only('CARD'), none)
    expect(waitHeld.events).toEqual([]); expect(waitHeld.state.cards.c1).toMatchObject({ waitTold: false })
    expect(stepAssistantEvents(waitHeld.state, team(17, seats, { cards: [card('c1', 0)] }), only('CARD')).events).toMatchObject([{ detail: { reason: 'waiting' } }])
    const adopted = stepAssistantEvents(FRESH_STATE, team(0, seats, { cards: [card('c1', -30)] }), only('CARD')).state
    const carriedHeld = stepAssistantEvents(adopted, team(60, seats, { cards: [card('c1', -30)] }), only('CARD'), none)
    expect(carriedHeld.events).toEqual([]); expect(carriedHeld.state.cards.c1).toMatchObject({ adoptedAt: T0 })
    expect(stepAssistantEvents(carriedHeld.state, team(61, seats, { cards: [card('c1', -30)] }), only('CARD')).events).toMatchObject([{ detail: { reason: 'carried-over' } }])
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
