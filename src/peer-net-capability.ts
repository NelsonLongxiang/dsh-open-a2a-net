/**
 * #838 Slice 1 T3: can this peer take a live network change?
 *
 * A later paired blueprint will send network changes to another host. A host older than the hot-load release (0.8.5) reads its
 * network keys only at start, so a change sent there is written but not in force until it restarts, and a host older than the
 * `targetHost` check cannot refuse a blueprint aimed at another host. Before sending, the sender needs an honest answer.
 *
 * The only evidence that counts as "supported" is a signed capability bit on the peer's card (`liveNetConfig`,
 * `blueprintTargetHost`): capabilities are inside the signature, so the peer itself said it. The card `version` is NOT signed:
 * it can say "too old" (a hint, worded as one), never "new enough", because a lie in that direction would turn a silent
 * non-reload into a reported success. A peer that is not provably old and has no bit is `unknown`, and `unknown` is never
 * treated as supported. Nothing here makes a request or reads a credential.
 * @module @nelsonlongxiang/dsh-open-a2a-net/peer-net-capability
 */

/** The first release that hot-loads the network keys (#995). Anything older reads them at start only. */
export const LIVE_NET_CONFIG_SINCE = [0, 8, 5] as const

export type NetCapabilityState = 'supported' | 'unsupported' | 'unknown'
/** `signed-capability`: the peer's own signed bit. `version-hint`: the unsigned version says the peer predates the feature. `none`: nothing to go on. */
export type NetCapabilityBasis = 'signed-capability' | 'version-hint' | 'none'

export interface PeerNetCapabilityVerdict { readonly state: NetCapabilityState; readonly basis: NetCapabilityBasis }
export interface PeerNetCapability {
  readonly liveNetConfig: PeerNetCapabilityVerdict
  readonly blueprintTargetHost: PeerNetCapabilityVerdict
  /** Owner-facing sentences; empty when nothing stands out. A version hint is worded as an unsigned hint. */
  readonly notes: readonly string[]
}

/** The slice of a peer card this reads. `capabilities` is signed; `version` is not. */
export interface CapabilityCard { readonly capabilities?: unknown; readonly version?: unknown }

/** The capability names this host declares on its own signed card (src/index.ts), so a newer peer can read them here. */
export const NET_CAPABILITY_BITS = { liveNetConfig: true, blueprintTargetHost: true } as const

/** The numeric `major.minor.patch` core of a version string, or undefined when it is not one. A prerelease tag is ignored. */
export function versionCore(version: unknown): readonly [number, number, number] | undefined {
  if (typeof version !== 'string') return undefined
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+].*)?$/.exec(version.trim())
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function olderThanHotLoad(core: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (core[i]! !== LIVE_NET_CONFIG_SINCE[i]) return core[i]! < LIVE_NET_CONFIG_SINCE[i]!
  }
  return false
}

function verdict(bit: string, card: CapabilityCard | undefined): PeerNetCapabilityVerdict {
  if (card === undefined) return { state: 'unknown', basis: 'none' }
  const caps = typeof card.capabilities === 'object' && card.capabilities !== null ? card.capabilities as Record<string, unknown> : {}
  if (caps[bit] === true) return { state: 'supported', basis: 'signed-capability' }
  const core = versionCore(card.version)
  if (core !== undefined && olderThanHotLoad(core)) return { state: 'unsupported', basis: 'version-hint' }
  return { state: 'unknown', basis: 'none' }
}

export function peerNetCapability(card: CapabilityCard | undefined): PeerNetCapability {
  const liveNetConfig = verdict('liveNetConfig', card)
  const blueprintTargetHost = verdict('blueprintTargetHost', card)
  const notes: string[] = []
  if (card === undefined) notes.push('No card is cached for this peer, so whether it takes live network changes is unknown.')
  else {
    if (liveNetConfig.state === 'unsupported') notes.push(`This peer's card says version ${String(card.version)} (unsigned, so a hint): older than ${LIVE_NET_CONFIG_SINCE.join('.')}, it reads its network keys at start only. A network change sent there is written but takes effect after that host restarts.`)
    else if (liveNetConfig.state === 'unknown') notes.push('This peer does not declare live network configuration and its version does not show it is older: treat a change sent there as taking effect on restart until it declares otherwise.')
    if (blueprintTargetHost.state === 'unsupported') notes.push('This peer is older than the blueprint target-host check: a blueprint aimed at the wrong host would not be refused there.')
    else if (blueprintTargetHost.state === 'unknown') notes.push('This peer does not declare the blueprint target-host check: do not rely on it to refuse a blueprint aimed at another host.')
  }
  return { liveNetConfig, blueprintTargetHost, notes }
}
