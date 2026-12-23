/**
 * #1477 3b-3b-ii-c: which relay, if any, carries A's direct request for B (docs/design/1477-relay-send.md). A request
 * goes through a relay when this host's owner confirmed a sender grant for B; it goes straight otherwise, as before.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-send
 */
import type { RelayResultRoute, RelayRoute } from './a2a-client.ts'
import type { PairedPeer, PairedPeers } from './paired-peers.ts'
import type { ReceiptAttemptResult, ReceiptLane } from './receipt-outbox.ts'
import type { RelayGrants, RelayGrantScope } from './relay-grants.ts'
import { originOf } from './link-keys.ts'
import { resultIn } from './relay-result.ts'
import type { TaskRecord } from './task-ledger-rows.ts'

/**
 * The relay a request for `baseUrl` goes through: this host's sender grant for B's pairing, in force, in its period and
 * open to the face the request is for, through the relay pairing it pins. The first such grant in the book wins.
 * @param baseUrl B's address, as this host routes to it; it names B's pairing (same origin and mount path)
 * @param books this host's grant and pairing books
 * @param now this host's clock, epoch milliseconds
 * @param scope the face: `direct` for a request to B's `/a2a/direct`, `check` for a link check (#1477 3b-5 slice 5b)
 * @returns the relay's address and its pairing here, the grant, B's pairing and the key it pins; undefined to send straight
 */
export function relayRouteFor(baseUrl: string, books: { readonly grants: RelayGrants; readonly paired: PairedPeers }, now: number, scope: RelayGrantScope = 'direct'): RelayRoute | undefined {
  const target = books.paired.lookup(baseUrl)
  if (target.state !== 'active') return undefined
  const peers = books.paired.list() ?? []
  for (const grant of books.grants.list() ?? []) {
    if (grant.role !== 'sender' || grant.targetPairId !== target.peer.id || !(grant.scope as readonly string[]).includes(scope)) continue
    if (books.grants.stateOf(grant) !== 'active' || !(Date.parse(grant.notBefore) <= now && now <= Date.parse(grant.expiresAt))) continue
    const relay = peers.find(peer => peer.id === grant.relayPairId && peer.revokedAt === null)
    if (relay !== undefined) return { baseUrl: relay.baseUrl, relayPairId: relay.id, grantId: grant.id, targetPairId: target.peer.id, peerKey: target.peer.publicKey }
  }
  return undefined
}

/**
 * #1477 3b-5 slice 6 (docs/design/1477-relay-first-contact.md §13 item 6): the paired hosts this host has a route to
 * through a relay (a route needs the pairing in force). The owner confirmed and reviewed each pairing, so like a seed it
 * is linked and may bind team names (#282 S4).
 * @param books this host's grant and pairing books
 * @param now this host's clock, epoch milliseconds
 * @param at only the host at this address under this key; each route looked for reads both books again
 * @returns their rows in the pairing book
 */
export function relayPairedHosts(books: { readonly grants: RelayGrants; readonly paired: PairedPeers }, now: number, at?: { readonly url: string; readonly key: string | undefined }): readonly PairedPeer[] {
  return (books.paired.list() ?? []).filter(row => row.review !== undefined
    && (at === undefined || (row.publicKey === at.key && originOf(row.baseUrl) === originOf(at.url)))
    && relayRouteFor(row.baseUrl, books, now) !== undefined)
}

/**
 * #1477 3b-5 slice 5b: what a link check sent through a relay reads as when the answer is neither 200 nor 429
 * (docs/design/1477-relay-first-contact.md §10). The relay answers 409 when the card it holds or fetches for the peer
 * does not declare `relayCheck`, a card it could not read included (docs/design/1477-relay-forward.md item 7), and 502
 * when it could not reach the peer; a 404 is the relay's refusal or the peer's, both opaque. The peer's own answers
 * come back as it gave them.
 * @param status the HTTP status of the answer
 * @returns the check's result, without the peer
 */
export function relayedCheckOutcome(status: number): Record<string, unknown> {
  if (status === 409) return { status: 'unsupported', httpStatus: 409, reason: 'relay-capability-missing', note: 'The relay could not confirm that the peer takes a check through it: the peer\'s card does not declare relayCheck (upgrade the peer), or the relay could not read the card (see whether the peer is up).' }
  if (status === 502) return { status: 'unreachable', httpStatus: 502, error: 'the relay could not reach the peer' }
  return { status: 'refused', httpStatus: status, note: 'Through a relay a refusal is the relay\'s or the peer\'s, and never says why: the relay holds no grant for this host and the peer under that id, or the peer has confirmed none open to check, or it does not pin this host\'s key or the relay\'s. Read the relay\'s and the peer\'s own doctor.' }
}

/**
 * #1477 3b-3b-ii-d: the relay a final result goes back through, for a task this host took through a relay
 * (docs/design/1477-relay-back.md §3): the receiver grant it came under, in force, in its period and open to `direct`,
 * through the relay pairing it pins.
 * @param grantId the grant on the task's row
 * @param books this host's grant and pairing books
 * @param now this host's clock, epoch milliseconds
 * @returns the relay's address and the grant; undefined when the grant no longer carries the result
 */
export function relayResultRouteFor(grantId: string, books: { readonly grants: RelayGrants; readonly paired: PairedPeers }, now: number): RelayResultRoute | undefined {
  const held = books.grants.lookup(grantId)
  if (held.state !== 'active' || held.grant.role !== 'receiver' || !(held.grant.scope as readonly string[]).includes('direct')) return undefined
  if (!(Date.parse(held.grant.notBefore) <= now && now <= Date.parse(held.grant.expiresAt))) return undefined
  const relay = (books.paired.list() ?? []).find(peer => peer.id === held.grant.relayPairId && peer.revokedAt === null)
  return relay === undefined ? undefined : { baseUrl: relay.baseUrl, grantId: held.grant.id }
}

/**
 * #1477 3b-3b-ii-d: whether a receipt goes back through a relay (docs/design/1477-relay-back.md §3). A final result for a
 * task this host took through a relay from a caller it proved (origin-claim) does: its lane was born pointing at A. Any
 * other receipt keeps its lane, an unproven caller's included, and so does one whose callback is a CLI identity deposited
 * here: that lane checks the deposited key (#1597 review).
 * @param row the task's row
 * @param lane the way back the receipt was born with
 * @param text the receipt text
 * @param books this host's grant and pairing books
 * @param now this host's clock, epoch milliseconds
 * @returns undefined to keep the lane; else the route while the grant still carries the result, and A's origin to sign for
 */
export function relayedResultOf(row: Pick<TaskRecord, 'direction' | 'relayGrantId' | 'auth'> | undefined, lane: Pick<ReceiptLane, 'kind'>, text: string, books: { readonly grants: RelayGrants; readonly paired: PairedPeers }, now: number): { readonly route: RelayResultRoute | undefined; readonly audience: string } | undefined {
  if (lane.kind !== 'peer' || row?.direction !== 'inbound' || row.relayGrantId === undefined || row.auth?.claim === undefined || row.auth.proof !== 'origin-claim') return undefined
  if (!resultIn(Buffer.from(text, 'utf8')).ok) return undefined
  return { route: relayResultRouteFor(row.relayGrantId, books, now), audience: originOf(row.auth.claim.origin) }
}

/**
 * #1477 3b-3b-ii-d: what the receipt outbox makes of the relay's answer to a final result (docs/design/1477-relay-back.md §5).
 * A dedupes the same text, so an unknown attempt is sent again; a 404 after one may be A's for a result it settled and
 * no longer remembers, so it is recorded as unknown, not as refused. A busy relay between the two keeps the unknown.
 * @param answer the relay's status, or unreachable when no answer came within the budget
 * @param reconcile whether an earlier attempt ended unknown
 */
export function relayResultAttempt(answer: { readonly status: number } | 'unreachable', reconcile: boolean): ReceiptAttemptResult {
  if (answer === 'unreachable' || answer.status >= 500) return { confirmed: false, code: 'RECEIPT_RELAY_UNREACHABLE', retry: true, unknown: true }
  if (answer.status === 200) return { confirmed: true }
  if (answer.status === 429) return { confirmed: false, code: 'RECEIPT_RELAY_BUSY', retry: true, ...(reconcile ? { unknown: true as const } : {}) }
  if (answer.status === 409) return { confirmed: false, code: 'RECEIPT_RELAY_CONFLICT', retry: false }
  if (answer.status === 404 && reconcile) return { confirmed: false, code: 'RECEIPT_ACCEPTANCE_UNKNOWN', retry: false, unknown: true }
  return { confirmed: false, code: 'RECEIPT_RELAY_REFUSED', retry: false }
}
