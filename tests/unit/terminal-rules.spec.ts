/** Shared terminals: who may start, read, type, take over and stop (docs/design/shared-terminal.md). */
import { describe, expect, it } from 'vitest'
import { keysTurn, startRefusal, terminalRefusal, type Caller, type MachineTerminals, type TerminalNow } from '../../src/terminal/rules.ts'

const boxed: MachineTerminals = { on: true, sandboxed: true, trusted: new Set() }
const open: MachineTerminals = { on: true, sandboxed: false, trusted: new Set(['z/trusted']) }
const who = (handle: string, over: Partial<Caller> = {}): Caller => ({ handle, teams: new Set(['z/canvas/work']), owner: false, ...over })
const opener = who('z/opener'), hand = who('z/hand'), member = who('z/member'), trusted = who('z/trusted'), stranger = who('z/stranger', { teams: new Set(['z/canvas/other']) }), owner = who('z/owner', { teams: new Set(), owner: true })
const terminal = (over: Partial<TerminalNow> = {}): TerminalNow => ({ team: 'z/canvas/work', opener: 'z/opener', hand: 'z/hand', handAway: false, over: false, ...over })

describe('every cell of the team permission table', () => {
  const named = who('z/named')
  const at = terminal({ next: named.handle })
  // One independent assertion per cell, including all denials. Treat taking one's own keyboard as a no-op.
  for (const [role, caller, read, type, take, stop] of [
    ['hand', hand, undefined, undefined, undefined, undefined],
    ['opener', opener, undefined, 'not-your-turn', undefined, undefined],
    ['nominee', named, undefined, 'not-your-turn', undefined, 'not-your-turn'],
    ['member', member, undefined, 'not-your-turn', 'not-your-turn', 'not-your-turn'],
    ['owner', owner, undefined, 'not-your-turn', undefined, undefined],
    ['outsider', stranger, 'not-found', 'not-found', 'not-found', 'not-found'],
  ] as const) {
    const verdicts = { read, type, take, stop }
    for (const action of ['read', 'type', 'take', 'stop'] as const) {
      it(`${role} / ${action}`, () => {
        expect(terminalRefusal(action, boxed, caller, at)).toBe(verdicts[action])
        const namedHere = { ...open, trusted: new Set([caller.handle]) }
        expect(terminalRefusal(action, namedHere, caller, at)).toBe(verdicts[action])
        const needsTrust = (action === 'type' || action === 'take') && !caller.owner && caller !== stranger
        expect(terminalRefusal(action, open, caller, at)).toBe(needsTrust ? 'not-trusted' : verdicts[action])
      })
    }
  }
})

describe('starting', () => {
  it('is off until the owner of the machine turns it on, for the owner too', () => {
    for (const caller of [member, trusted, owner]) expect(startRefusal({ ...boxed, on: false }, caller, 'z/canvas/work')).toBe('off')
  })
  it('is for members of the team it is started for', () => {
    expect(startRefusal(boxed, member, 'z/canvas/work')).toBeUndefined()
    expect(startRefusal(boxed, stranger, 'z/canvas/work')).toBe('not-found')
  })
  it('without a sandbox is for those whom the owner named, and only within their team', () => {
    expect(startRefusal(open, member, 'z/canvas/work')).toBe('not-trusted')
    expect(startRefusal(open, trusted, 'z/canvas/work')).toBeUndefined()
    expect(startRefusal(open, trusted, 'z/canvas/other')).toBe('not-found')
    expect(startRefusal(open, owner, 'z/canvas/work')).toBeUndefined()
  })
})

describe('a terminal that is there', () => {
  it('is hidden from everybody outside its team, in the same words as one that does not exist', () => {
    for (const act of ['read', 'type', 'take', 'stop'] as const) {
      expect(terminalRefusal(act, boxed, stranger, terminal({ next: 'z/stranger', handAway: true }))).toBe('not-found')
      expect(terminalRefusal(act, boxed, owner, undefined)).toBe('not-found')
    }
  })
  it('is read by the whole team, also when it is over or terminals were turned off', () => {
    expect(terminalRefusal('read', boxed, member, terminal())).toBeUndefined()
    expect(terminalRefusal('read', { ...open, on: false }, member, terminal({ over: true }))).toBeUndefined()
  })
  it('hears one at a time: not even its opener or the owner types without taking it', () => {
    expect(terminalRefusal('type', boxed, hand, terminal())).toBeUndefined()
    for (const caller of [opener, member, owner]) expect(terminalRefusal('type', boxed, caller, terminal())).toBe('not-your-turn')
  })
  it('is taken by its opener, the owner, or the one the hand named', () => {
    for (const caller of [opener, owner]) expect(terminalRefusal('take', boxed, caller, terminal())).toBeUndefined()
    expect(terminalRefusal('take', boxed, member, terminal())).toBe('not-your-turn')
    expect(terminalRefusal('take', boxed, member, terminal({ next: 'z/member' }))).toBeUndefined()
  })
  it('is taken up by any member when the hand has gone', () => {
    expect(terminalRefusal('take', boxed, member, terminal({ handAway: true }))).toBeUndefined()
  })
  it('without a sandbox is neither taken nor typed into by somebody the owner has not named', () => {
    expect(terminalRefusal('take', open, member, terminal({ next: 'z/member', handAway: true }))).toBe('not-trusted')
    expect(terminalRefusal('type', open, hand, terminal())).toBe('not-trusted')
    expect(terminalRefusal('take', open, trusted, terminal({ handAway: true }))).toBeUndefined()
  })
  it('is stopped by its opener, the hand and the owner, also after terminals were turned off', () => {
    for (const caller of [opener, hand, owner]) expect(terminalRefusal('stop', { ...open, on: false }, caller, terminal())).toBeUndefined()
    expect(terminalRefusal('stop', boxed, member, terminal({ next: 'z/member', handAway: true }))).toBe('not-your-turn')
  })
  it('takes no more keys once it is over or terminals were turned off', () => {
    for (const act of ['type', 'take'] as const) {
      expect(terminalRefusal(act, boxed, hand, terminal({ over: true }))).toBe('over')
      expect(terminalRefusal(act, { ...boxed, on: false }, owner, terminal({ hand: 'z/owner' }))).toBe('off')
    }
  })
})

it('keys go in once and in their order', () => {
  expect([keysTurn(0, 1), keysTurn(4, 5)]).toEqual(['next', 'next'])
  expect([keysTurn(4, 4), keysTurn(4, 1)]).toEqual(['again', 'again'])
  for (const number of [0, -1, 6, 1.5, Number.NaN]) expect(keysTurn(4, number)).toBe('gap')
})
