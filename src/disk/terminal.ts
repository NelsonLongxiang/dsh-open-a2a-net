/** Local only. Convert the terminal's verified pair into the same origin as a signed disk request. */
import type { PairedPeers } from '../paired-peers.ts'
import type { PairedTrustReader } from '../paired-trust.ts'
import { cliHomeOrigin } from '../cli-home.ts'
import type { Principal as Signer } from '../terminal/service.ts'
import { missing } from './address.ts'
import { digest } from './outbox.ts'
import type { DiskNode } from './node.ts'
import { refused, type Principal } from './protocol.ts'
import type { StopRef, StopResult } from './handoff.ts'

type Hosts = Pick<PairedPeers, 'lookup'>
type Pin = Pick<PairedTrustReader, 'lookupForPinnedKey'>
type ChangeIdentity<T> = T extends unknown
  ? Omit<T, 'by' | 'hand'> & { by: Signer; hand: Signer; current(): boolean }
  : never
export type ConfirmedStop = ChangeIdentity<StopResult>

/** Never accept a disk site supplied by a caller, or confuse a machine key with a CLI key. */
export function diskSigner(who: Signer, hosts: Hosts, pins: Pin): Principal {
  const { handle, publicKey, via } = who
  if (!handle || !publicKey || 'home' in who || 'site' in who) missing()
  if (via === undefined) return { handle, publicKey }
  const { home, pairId } = via
  if (!home || !pairId || cliHomeOrigin(home) !== home) missing()
  const link = hosts.lookup(home)
  if (link.state !== 'active' || link.peer.id !== pairId || cliHomeOrigin(link.peer.baseUrl) !== home) missing()
  const peer = link.peer
  const trusted = pins.lookupForPinnedKey({ team: peer.team, callerUrl: home })
  if (trusted.state !== 'active' || trusted.row.id !== pairId || trusted.row.publicKey !== peer.publicKey ||
      !peer.publicKey || peer.publicKey === publicKey) missing()
  return { handle, publicKey, home, site: digest([home, peer.publicKey, publicKey]) }
}

export function diskTerminals(node: Pick<DiskNode, 'attachTerminal' | 'stopReceipt'>, hosts: Hosts, pins: Pin) {
  const identity = (who: Signer) => diskSigner(who, hosts, pins)
  const still = (who: Signer, original: Principal) => {
    try {
      const now = identity(who)
      return now.handle === original.handle && now.publicKey === original.publicKey &&
        now.home === original.home && now.site === original.site
    } catch { return false }
  }
  return {
    async attach(team: string, who: Signer, work: string) {
      // Only a local opener may select a live folder on this host.
      if (who.via !== undefined) missing()
      const lease = await node.attachTerminal(team, identity(who), work)
      return {
        root: lease.root, piece: lease.piece, notice: lease.notice, release: lease.release, bindTerminal: lease.bindTerminal,
        async verify(actor: Signer) {
          try {
            const member = identity(actor)
            return await lease.verify(member) && still(actor, member)
          } catch { return false }
        },
        async stopped(event: ConfirmedStop) {
          try {
            const by = identity(event.by)
            const hand = identity(event.hand)
            if (event.by.via?.pairId !== event.hand.via?.pairId) missing()
            const current = () => event.current() === true && still(event.by, by) && still(event.hand, hand)
            return await lease.stopped({ ...event, by, hand }, current)
          } catch { return refused('not-found') }
        },
      }
    },
    async stopReceipt(team: string, who: Signer, ref: StopRef) {
      try {
        const actor = identity(who)
        const answer = await node.stopReceipt(team, actor, ref)
        return still(who, actor) ? answer : refused('not-found')
      } catch { return refused('not-found') }
    },
  }
}
