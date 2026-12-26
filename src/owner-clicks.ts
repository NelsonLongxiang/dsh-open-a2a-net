/**
 * What on this host only its owner settles, by a press on this host's own page: a program that asks for a delegate, another host
 * that asks to be paired. The owner's list (`GET /__dsh_a2a/user/sessions`) tells of them wherever it is shown, and leads to the row.
 * @module @nelsonlongxiang/dsh-open-a2a-net/owner-clicks
 */

/** Everything a delegate without limits may do, in place of the names of single actions. */
export const EVERYTHING = '*'

export interface OwnerClick {
  readonly id: string
  readonly kind: 'terminal' | 'host'
  /** What whoever asks calls itself. Anybody who reaches this host can ask, so it proves nothing. */
  readonly name: string
  /** The terminal shows the same one: the owner compares the two before allowing. */
  readonly code?: string
  /** What the terminal wants to be allowed, and for how many days. */
  readonly scope?: readonly string[]
  readonly days?: number
  readonly since: number
  readonly until: number
  /** The path on this host that opens its page at this row. */
  readonly link: string
}

/** The kinds that wait on a host, each asked when somebody looks. */
export type OwnerClicks = Array<() => readonly OwnerClick[]>

export const clickLink = (id: string): string => `/__dsh_a2a_nexus/?pairing=${encodeURIComponent(id)}`
