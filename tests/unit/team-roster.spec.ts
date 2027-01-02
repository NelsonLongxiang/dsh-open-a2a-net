/** Who a team's members are, put together from what this host and its neighbours know of them (`src/team-roster.ts`). */
import { describe, expect, it } from 'vitest'
import { rosterOf, type RosterSources } from '../../src/team-roster.ts'

const HERE = { id: '112233445566', name: 'laptop' }, MAC = { id: 'aabbccddeeff', name: 'desk' }
/** A session of this host, a CLI that is deposited here, and a session of another host. */
const DOVE = 'lab/aaaaaaaa', FINCH = 'finch/bbbbbbbbbbbbbbbb', WREN = 'far/cccccccc'
const seat = { name: 'Finch', harness: 'codex', offline: false }
const roster = (members: string[], more: Partial<RosterSources> = {}): object[] => rosterOf(members, { sessionOf: ref => ref === 's-dove' || ref === DOVE ? 's-dove' : undefined, own: () => ({ handle: DOVE, name: 'Dove', joined: true, live: false }), machine: HERE, seat: () => undefined, homeOf: () => undefined, runsOn: () => undefined, neighbours: [], ...more })

describe('who is in a team', () => {
  it('a session of this host, by its id or its handle, once', () => { expect(roster(['s-dove', WREN, DOVE]).slice(0, 1)).toEqual([{ handle: DOVE, name: 'Dove', session: 's-dove', harness: 'dsh', machine: HERE, joined: true, live: false }]); expect(roster(['s-dove', WREN, DOVE])).toHaveLength(2) })
  it('a CLI here; with its session when that stands on the owner\'s list', () => {
    const seats = (more: object) => ({ seat: (handle: string) => handle === FINCH ? { ...seat, ...more } : undefined }), runs = { runsOn: (id: string) => id === 'codex:one' ? MAC : undefined }
    expect(roster([FINCH], seats({ session: 'codex:one' }))).toEqual([{ handle: FINCH, name: 'Finch', harness: 'codex', joined: true, live: true }]); expect(roster([FINCH], { ...seats({ session: 'codex:one' }), ...runs })).toEqual([{ handle: FINCH, name: 'Finch', session: 'codex:one', machine: MAC, harness: 'codex', joined: true, live: true }])
    expect(roster([FINCH], { ...seats({ session: 'codex:two', offline: true, harness: undefined }), ...runs })).toEqual([{ handle: FINCH, name: 'Finch', joined: true, live: false }]); expect(roster([FINCH], { ...seats({}), ...runs })).toEqual([{ handle: FINCH, name: 'Finch', harness: 'codex', joined: true, live: true }])
  })
  it('one of another host, as its card tells', () => {
    const mine = `${WREN}@0123abcd`, wren = { team: WREN, home: 'http://far', name: 'Wren', ownerRef: mine, harness: 'dsh' }, is = { handle: WREN, name: 'Wren', harness: 'dsh', joined: true, live: true }
    expect(roster([mine], { neighbours: [{ team: WREN, home: 'http://other', name: 'Impostor', ownerRef: `${WREN}@ffffffff` }, wren] })).toEqual([is]); expect(roster([WREN], { neighbours: [{ team: WREN, home: 'http://far', name: 'Wren' }] })).toEqual([{ handle: WREN, name: 'Wren', joined: true, live: true }])
    for (const away of [{ unreachable: true }, { offline: true }]) expect(roster([mine], { neighbours: [{ ...wren, ...away }] })).toEqual([{ ...is, live: false }])
    expect(roster([mine, FINCH])).toEqual([{ handle: WREN, name: WREN, joined: false, live: false }, { handle: FINCH, name: FINCH, joined: false, live: false }])
  })
  it('and nobody who has its address on a host that is not its own; where the team does not say whose it is, the address is all there is', () => {
    const mine = `${WREN}@0123abcd`, other = { team: WREN, home: 'http://other', name: 'Impostor', ownerRef: `${WREN}@ffffffff`, harness: 'script' }
    expect(roster([mine], { neighbours: [other] })).toEqual([{ handle: WREN, name: WREN, joined: false, live: false }]); expect(roster([WREN], { neighbours: [other] })).toMatchObject([{ handle: WREN, name: 'Impostor', joined: true }])
  })
  it('a CLI that has another host as its home, as that one tells, whoever else has its address', () => {
    const other = { team: FINCH, home: 'http://other', name: 'Impostor', harness: 'script' }, far = { team: FINCH, home: 'http://far', name: 'Finch', harness: 'codex' }, pinned = { homeOf: () => 'http://far', seat: () => ({ ...seat, name: 'Impostor' }) }, gone = [{ handle: FINCH, name: FINCH, joined: false, live: false }]
    expect(roster([FINCH], { ...pinned, neighbours: [other, far] })).toEqual([{ handle: FINCH, name: 'Finch', harness: 'codex', joined: true, live: true }]); expect(roster([FINCH], { ...pinned, neighbours: [other] })).toEqual(gone)
    // Where the team does not say which host that is: the only one that tells of it, and nobody when there are several.
    expect(roster([FINCH], { neighbours: [far] })).toEqual([{ handle: FINCH, name: 'Finch', harness: 'codex', joined: true, live: true }]); expect(roster([FINCH], { neighbours: [other, far] })).toEqual(gone)
    // It has moved, and where it was before it still stands as one that has signed off.
    expect(roster([FINCH], { neighbours: [{ ...other, offline: true }, far] })).toMatchObject([{ name: 'Finch', live: true }]); expect(roster([FINCH], { neighbours: [{ ...far, offline: true }] })).toMatchObject([{ name: 'Finch', joined: true, live: false }])
  })
})
