/**
 * Shared terminals: who may do what with a terminal that lives in this network (docs/design/shared-terminal.md).
 * Only the rules, without a host, a file or a process: whatever holds the terminals asks here before each act, on the machine where the terminal runs.
 * The caller comes from a verified signature, never from what a request says about itself.
 * @module @nelsonlongxiang/dsh-open-a2a-net/terminal/rules
 */

/** `take`: from now on the caller types, and whoever did so far reads on. */
export type TerminalAct = 'start' | 'read' | 'type' | 'take' | 'stop'

/**
 * What the owner of a machine allows on it. Nothing, until they turn it on.
 * @property sandboxed - whether what runs in a terminal here is kept to its own folder and off the net. Where it is not, whoever types may do all that this user of the machine may.
 * @property trusted - the callers its owner named one by one. Without a sandbox only these start a terminal and type.
 */
export interface MachineTerminals { readonly on: boolean; readonly sandboxed: boolean; readonly trusted: ReadonlySet<string> }

/**
 * @property opener - who started it.
 * @property hand - the one who types now.
 * @property next - whom the hand has named to go on.
 * @property handAway - whether the hand's session has ended or is out of reach: then its work may be taken up without it.
 * @property over - whether what ran in it has ended. Its last output can still be read.
 */
export interface TerminalNow { readonly team: string; readonly opener: string; readonly hand: string; readonly next?: string; readonly handAway: boolean; readonly over: boolean }

/** @property owner - the owner of the machine, in person. */
export interface Caller { readonly handle: string; readonly teams: ReadonlySet<string>; readonly owner: boolean }

export type TerminalRefusal =
  /** The owner of that machine has not turned terminals on. */
  | 'off'
  /** Not a member of the terminal's team. Said also of a terminal that does not exist, so that nobody learns of one by asking. */
  | 'not-found'
  /** No sandbox there, and the owner has not named the caller. */
  | 'not-trusted'
  /** Somebody else is typing. */
  | 'not-your-turn'
  | 'over'

/** Why the caller may not start a terminal for `team` on this machine; undefined when they may. */
export function startRefusal(machine: MachineTerminals, caller: Caller, team: string): TerminalRefusal | undefined {
  if (!machine.on) return 'off'
  if (caller.owner) return undefined
  if (!caller.teams.has(team)) return 'not-found'
  return machine.sandboxed || machine.trusted.has(caller.handle) ? undefined : 'not-trusted'
}

/** Why the caller may not do this with a terminal; undefined when they may. A terminal that does not exist is passed as undefined. */
export function terminalRefusal(act: Exclude<TerminalAct, 'start'>, machine: MachineTerminals, caller: Caller, terminal: TerminalNow | undefined): TerminalRefusal | undefined {
  if (terminal === undefined || (!caller.owner && !caller.teams.has(terminal.team))) return 'not-found'
  // Turning them off must not leave behind one that nobody can end or look at.
  if (act === 'read') return undefined
  const mine = caller.owner || caller.handle === terminal.opener || caller.handle === terminal.hand
  if (act === 'stop') return mine ? undefined : 'not-your-turn'
  if (!machine.on) return 'off'
  if (terminal.over) return 'over'
  if (!caller.owner && !machine.sandboxed && !machine.trusted.has(caller.handle)) return 'not-trusted'
  if (act === 'type') return caller.handle === terminal.hand ? undefined : 'not-your-turn'
  return mine || caller.handle === terminal.next || terminal.handAway ? undefined : 'not-your-turn'
}

/**
 * Keys are numbered from 1 by whoever types, so that what is sent again after a broken line goes in once. A new hand begins at 1 again.
 * `again`: it went in before, answer as then. `gap`: something before it is missing, nothing goes in.
 */
export function keysTurn(last: number, number: number): 'next' | 'again' | 'gap' {
  if (!Number.isSafeInteger(number) || number < 1 || number > last + 1) return 'gap'
  return number <= last ? 'again' : 'next'
}
