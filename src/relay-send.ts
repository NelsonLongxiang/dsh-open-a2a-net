/**
 * #1477 3b-3b-ii-c: which relay, if any, carries A's direct request for B (docs/design/1477-relay-send.md). A request
 * goes through a relay when this host's owner confirmed a sender grant for B; it goes straight otherwise, as before.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-send
 */
import type { RelayRoute } from './a2a-client.ts'
import type { PairedPeers } from './paired-peers.ts'
import type { RelayGrants } from './relay-grants.ts'

/**
 * The relay a direct request for `baseUrl` goes through: this host's sender grant for B's pairing, in force, in its
 * period and open to `direct`, through the relay pairing it pins. The first such grant in the book wins.
 * @param baseUrl B's address, as this host routes to it; it names B's pairing (same origin and mount path)
 * @param books this host's grant and pairing books
 * @param now this host's clock, epoch milliseconds
 * @returns the relay's address, the grant, B's pairing and the key it pins; undefined to send straight
 */
export function relayRouteFor(baseUrl: string, books: { readonly grants: RelayGrants; readonly paired: PairedPeers }, now: number): RelayRoute | undefined {
  const target = books.paired.lookup(baseUrl)
  if (target.state !== 'active') return undefined
  const peers = books.paired.list() ?? []
  for (const grant of books.grants.list() ?? []) {
    if (grant.role !== 'sender' || grant.targetPairId !== target.peer.id || !(grant.scope as readonly string[]).includes('direct')) continue
    if (books.grants.stateOf(grant) !== 'active' || !(Date.parse(grant.notBefore) <= now && now <= Date.parse(grant.expiresAt))) continue
    const relay = peers.find(peer => peer.id === grant.relayPairId && peer.revokedAt === null)
    if (relay !== undefined) return { baseUrl: relay.baseUrl, grantId: grant.id, targetPairId: target.peer.id, peerKey: target.peer.publicKey }
  }
  return undefined
}
