/**
 * Who is in a team, for its owner to read: `GET /__dsh_a2a/user/teams`.
 *
 * Members stand in the order in which they were added, each once. One whose session stands on the owner's list of sessions
 * (`GET /__dsh_a2a/user/sessions`) is told with the id and the machine it has there, so that both are known to be the same.
 * @module @nelsonlongxiang/dsh-open-a2a-net/team-roster
 */
import { splitQualifiedMember } from './canvas-member.ts'
import { CLI_HANDLE_RE } from './cli-deposit.ts'
import type { Machine } from './machine.ts'

export interface TeamMember {
  /** What a message to it alone is addressed to. */
  readonly handle: string
  readonly name: string
  /** Its id on the owner's list. */
  readonly session?: string
  /** `dsh`, `claude-code` …; left out when nobody has told. */
  readonly harness?: string
  readonly machine?: Machine
  /** Whether it is on the network: its host, or the host it is deposited at, tells of it. */
  readonly joined: boolean
  /** Whether it is there now: a session of this host that is loaded, or one that its host tells of as reachable. */
  readonly live: boolean
}

/** A plain team: `name` is what it is called here, `team` the address everything sent to all of it goes to. */
export interface Team { readonly name: string; readonly team: string; readonly label?: string; readonly members: readonly TeamMember[] }

/** One that another host tells of, as its card does. `ownerRef`: its address with the key that card was signed with; `home`: where the card was read. */
export interface Neighbour { readonly team: string; readonly ownerRef?: string; readonly home: string; readonly name: string; readonly harness?: string; readonly unreachable?: boolean; readonly offline?: boolean }

export interface RosterSources {
  /** The session of this host that a member is. */
  readonly sessionOf: (member: string) => string | undefined
  readonly own: (session: string) => Pick<TeamMember, 'handle' | 'name' | 'joined' | 'live'>
  /** The machine this host runs on, once it is known. */
  readonly machine: Machine | undefined
  /** The other host that a CLI was added with as its home. */
  readonly homeOf: (handle: string) => string | undefined
  /** A CLI that is deposited here. */
  readonly seat: (handle: string) => { readonly name: string; readonly harness?: string; readonly offline: boolean; readonly session?: string } | undefined
  /** Where a session runs that stands on the owner's list; undefined when none does. */
  readonly runsOn: (session: string) => Machine | undefined
  readonly neighbours: readonly Neighbour[]
}

/** The members of one team. */
export function rosterOf(members: readonly string[], d: RosterSources): TeamMember[] {
  const memberOf = (ref: string): TeamMember => {
    const session = d.sessionOf(ref)
    if (session !== undefined) return { ...d.own(session), session, harness: 'dsh', ...(d.machine !== undefined ? { machine: d.machine } : {}) }
    const handle = splitQualifiedMember(ref)?.handle ?? ref, cli = CLI_HANDLE_RE.test(handle), home = cli ? d.homeOf(handle) : undefined, seat = home === undefined ? d.seat(handle) : undefined
    if (seat !== undefined) {
      const machine = seat.session === undefined ? undefined : d.runsOn(seat.session)
      return { handle, name: seat.name, ...(seat.session !== undefined && machine !== undefined ? { session: seat.session, machine } : {}), ...(seat.harness !== undefined ? { harness: seat.harness } : {}), joined: true, live: !seat.offline }
    }
    // Somebody else may have the same address: a CLI is the one of its home, or of the only host that tells of one, one that has signed off there left aside; and a session added with the key of its host the one of that host.
    const named = d.neighbours.filter(({ team }) => team === handle), on = named.filter(row => row.offline !== true), homes = [...new Set((on.length > 0 ? on : named).map(row => row.home))], its = home ?? (homes.length === 1 ? homes[0] : undefined)
    const there = named.find(row => cli ? row.home === its : ref === handle || row.ownerRef === ref)
    return { handle, name: there?.name ?? handle, ...(there?.harness !== undefined ? { harness: there.harness } : {}), joined: there !== undefined, live: there !== undefined && there.unreachable !== true && there.offline !== true }
  }
  const all = new Map<string, TeamMember>()
  for (const one of members.map(memberOf)) if (!all.has(one.handle)) all.set(one.handle, one)
  return [...all.values()]
}
