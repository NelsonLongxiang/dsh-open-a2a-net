/**
 * #64: who still sends this host an old OriginClaim form. The three host-wide counters and the daily measure
 * (window-measure.ts) say how much is left; closing the window also needs to know which source it comes from, and which
 * hosts cannot show up in any count at all. Measurement only: nothing here admits or refuses a request.
 *
 * In memory, from the moment this process started (`since`); a restart starts again.
 *
 * - A verified envelope counts as `bound` or `unbound` (the v1 form), under the verified origin, or the handle of a CLI
 *   identity.
 * - A request accepted with no envelope (the legacy window) counts as `noEnvelope` under the name it claims, marked
 *   unverified.
 * - A team name outside `^[a-z0-9-]+$` cannot carry a verifiable envelope (#1158), so such a host never reaches `bound` or
 *   `unbound`, and its zero says nothing. Those hosts are listed apart, as `uncountable`: this host's own team, peers by
 *   their cards, and unverified senders by the name they claim.
 * @module origin-claim-meter
 */

/** Sources kept per list; a request from one more is counted in `dropped`, never silently lost. */
export const METER_SOURCES = 64

const NAME_SHAPE = /^[a-z0-9-]+$/i
const clip = (text: string): string => text.slice(0, 200)
// Use the same UTF-16 code-unit order on every host.
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

export type ClaimForm = 'bound' | 'unbound' | 'noEnvelope'

export interface ClaimSource {
  /** The verified origin, the CLI identity's handle, or (no envelope) the claimed zone. */
  readonly source: string
  readonly team: string
  readonly verified: boolean
  readonly cli?: true
}

export interface ClaimSourceRow extends ClaimSource {
  readonly bound: number
  readonly unbound: number
  readonly noEnvelope: number
  readonly lastAt: string
  /** ISO timestamp of the latest unbound (v1) request from this source, when unbound > 0. */
  readonly lastUnboundAt?: string
  /** ISO timestamp of the latest no-envelope request from this source, when noEnvelope > 0. */
  readonly lastNoEnvelopeAt?: string
}

export interface UncountableHost {
  /** `this host`, a peer's URL, or the claimed zone of an unverified sender. */
  readonly source: string
  readonly team: string
  /** Requests accepted from it without an envelope, when there were any. */
  readonly noEnvelope?: number
}

export interface OriginClaimReading {
  readonly since: string
  readonly sources: readonly ClaimSourceRow[]
  readonly uncountable: readonly UncountableHost[]
  /** Requests not attributed because a list was full. */
  readonly dropped: number
}

type Row = { -readonly [K in keyof ClaimSourceRow]: ClaimSourceRow[K] }

export class OriginClaimMeter {
  private readonly rows = new Map<string, Row>()
  private readonly seen = new WeakSet<object>()
  private readonly since: string
  private dropped = 0

  constructor(private readonly now: () => number = Date.now) {
    this.since = new Date(now()).toISOString()
  }

  /**
   * Count one inbound request once: a face may verify the same request again (the link-key check, then admission).
   * @param request - the request object, used only to count it once.
   */
  note(request: object, form: ClaimForm, from: ClaimSource): void {
    if (this.seen.has(request)) return
    this.seen.add(request)
    const source = clip(from.source), team = clip(from.team)
    const key = JSON.stringify([from.verified, source, team])
    let row = this.rows.get(key)
    if (row === undefined) {
      // Unverified names are the sender's to choose: they get their own room and cannot push a verified source out.
      let held = 0
      for (const other of this.rows.values()) if (other.verified === from.verified) held += 1
      if (held >= METER_SOURCES) { this.dropped += 1; return }
      row = { source, team, verified: from.verified, ...(from.cli === true ? { cli: true as const } : {}), bound: 0, unbound: 0, noEnvelope: 0, lastAt: '' }
      this.rows.set(key, row)
    }
    row[form] += 1
    const iso = new Date(this.now()).toISOString()
    row.lastAt = iso
    if (form === 'unbound') row.lastUnboundAt = iso
    else if (form === 'noEnvelope') row.lastNoEnvelopeAt = iso
  }

  /**
   * @param ownTeam - this host's configured team.
   * @param peers - peers this host holds a card of.
   */
  reading(ownTeam: string, peers: Iterable<{ readonly url: string; readonly team: string }>): OriginClaimReading {
    const all = [...this.rows.values()].sort((a, b) => compare(a.source, b.source) || compare(a.team, b.team))
    const uncountable: UncountableHost[] = []
    if (!NAME_SHAPE.test(ownTeam)) uncountable.push({ source: 'this host', team: clip(ownTeam) })
    for (const peer of peers) if (!NAME_SHAPE.test(peer.team)) uncountable.push({ source: clip(peer.url), team: clip(peer.team) })
    for (const row of all) if (!NAME_SHAPE.test(row.team)) uncountable.push({ source: row.source, team: row.team, noEnvelope: row.noEnvelope })
    return { since: this.since, sources: all.filter(row => NAME_SHAPE.test(row.team)).map(row => ({ ...row })), uncountable, dropped: this.dropped }
  }
}
