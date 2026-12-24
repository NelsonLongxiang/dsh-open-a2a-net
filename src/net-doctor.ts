/**
 * #838 A: the network doctor. A read-only, offline view of how this host's four hot network keys are set: the effective
 * value, which layer it came from, whether the home-layer file and the running value agree, and the checks the host can
 * make on its own (no network, no peer call).
 *
 * What it must not do: turn a peer's report about us into an action. The rejected-request rows (`claimRejectsRecent`)
 * are the caller's own, unverified declarations (caller and callerUrl are self-reported and the signature did not
 * verify), so they only become a hint about what the OTHER host might change. With `unknown-host` the signature did
 * verify, and the hint is for this host's owner. This module never drafts a change for either host from these rows.
 * Credentials never appear in the output (apiKey and linkKeys are not read here).
 * @module @nelsonlongxiang/dsh-open-a2a-net/net-doctor
 */

import { splitCanvasOwner } from './canvas-id.ts'
import { splitQualifiedMember } from './canvas-member.ts'
import { CLI_HANDLE_RE } from './cli-deposit.ts'
import { cliHomeOrigin } from './cli-home.ts'
import { normalizeOriginClaimByPeer, originClaimByPeerWarning } from './origin-claim-by-peer.ts'
import { NETWORK_KEYS, type NetworkKey, type Taken } from './owner-settings.ts'
import type { PairedPeer } from './paired-peers.ts'
import { isLoginAnswer, type AddressShut } from './peer-door.ts'
import { BLUEPRINT_OPS_MAX, blueprintHttpUrl } from './superagent/host/staffing.ts'
import { remoteCliBasis, type AdmissionRecords } from './task-auth.ts'
import type { VerifiedUnadmittedRow } from './verified-unadmitted.ts'

/** `unknown`: the home file could not be read. */
export type NetLayer = 'default' | 'profile' | 'home' | 'unknown'

/** The schema defaults of the hot network keys (src/config.ts), for the layer reading. */
export const NET_KEY_DEFAULTS: Readonly<Record<NetworkKey, unknown>> = { peers: [], originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {}, originClaimPinnedKeys: false }

/** The a2a settings of the home patch file. */
export interface HomeBlock {
  readonly blockPresent: boolean
  readonly values: Partial<Record<NetworkKey, unknown>>
  /** Keys whose value cannot be told from the file: one the host works out when it starts (`!!js`), or all of them. */
  readonly unparsed: readonly NetworkKey[]
  /** Why nothing is known of the file. */
  readonly unread?: string
}

/**
 * The network keys of the home patch file.
 * @param read - what the host takes from that file (src/home-layer.ts `takesFrom`).
 */
export function readHomeBlock(read: Taken | Error | undefined): HomeBlock {
  const nothing = (unread: string): HomeBlock => ({ blockPresent: false, values: {}, unparsed: NETWORK_KEYS, unread })
  if (read instanceof Error) return nothing(`The host cannot read its home settings file as it is now${read.message === '' ? '' : ` (it stops at ${read.message}, line:column)`}, and will not start again before that is mended.`)
  if (read === undefined) return nothing('The home settings file was not read: the host\'s own reader is not at hand. A standalone node (`a2a-net serve`) does not use that file: it has its settings in node.json.')
  const config = (read.config ?? {}) as Record<string, unknown>, named = NETWORK_KEYS.filter(key => Object.hasOwn(config, key))
  const unparsed = named.filter(key => JSON.stringify(config[key])?.includes('"__jsExpr"'))
  return { blockPresent: read.config !== undefined, values: Object.fromEntries(named.filter(key => !unparsed.includes(key)).map(key => [key, config[key]])), unparsed }
}

export interface EffectiveRow {
  readonly key: NetworkKey
  readonly running: unknown
  readonly source: NetLayer
  /** The value the home file holds for this key, when it holds one. */
  readonly file?: unknown
  /** same: file and running agree; differs: the file was written but the running value is another (restart pending, or the reload ignored it); none: the file does not name the key; unparsed: present, shape not read. */
  readonly fileState: 'same' | 'differs' | 'none' | 'unparsed'
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

export function effectiveNetView(args: { readonly running: Readonly<Record<NetworkKey, unknown>>; readonly defaults: Readonly<Record<string, unknown>>; readonly home: HomeBlock }): { readonly rows: readonly EffectiveRow[]; readonly notes: readonly string[] } {
  const { running, defaults, home } = args
  const rows = NETWORK_KEYS.map((key): EffectiveRow => {
    const inFile = Object.hasOwn(home.values, key)
    const unparsed = home.unparsed.includes(key)
    // A home a2a block replaces the lower layers' a2a keys whole (#812/#814): a key it does not name is the schema default.
    const source: NetLayer = home.unread !== undefined ? 'unknown' : inFile || unparsed ? 'home' : home.blockPresent ? 'default' : sameValue(running[key], defaults[key]) ? 'default' : 'profile'
    return {
      key, running: running[key], source,
      ...(inFile ? { file: home.values[key] } : {}),
      fileState: unparsed ? 'unparsed' : !inFile ? 'none' : sameValue(home.values[key], running[key]) ? 'same' : 'differs',
    }
  })
  const notes: string[] = []
  if (home.unread !== undefined) notes.push(home.unread)
  if (home.blockPresent) notes.push('The home layer sets an a2a config block: every a2a key it does not name falls back to the schema default, whatever the profile layer says (#812/#814). The profile layer itself is not visible from here.')
  if (rows.some(row => row.fileState === 'differs')) notes.push('A key whose file value differs from the running value was written but is not what runs: it takes effect on restart, or the hot reload ignored it as malformed (the log says which).')
  return { rows, notes }
}

export interface DoctorFinding {
  readonly code: string
  readonly severity: 'warn' | 'info'
  /** Whose configuration the finding is about. */
  readonly about: 'this-host' | 'peer-declared-unverified'
  readonly message: string
}

/** What a rejected inbound request usually means for the host that sent it. A hint only: the row it came from is unverified. */
export const REJECT_HINTS: Readonly<Record<string, string>> = {
  'bad-caller-shape': 'the caller headers were malformed: its originClaimUrl should be one root card URL',
  'bad-ts': 'the clocks differ by more than the signature window: sync time on either host',
  'no-card': 'this host could not fetch the caller card: the caller originClaimUrl must be a card URL this host can reach with no login in front of it, and the caller must be in this host peers',
  'bad-sig': 'the signature did not verify: usual cause is the caller originClaimUrl unset while it is bound to loopback (#814), its originClaimByPeer giving this host an address that is not its own, or its key changed',
  'not-derivable': 'the caller URL is not a card URL this host can derive: it should be the root card URL or a seeded mounted card',
  'wrong-audience': 'the caller signed for an address this host does not list: add the address the caller actually dials to this host originClaimAudiences (see audienceMisses)',
  'unbound-closed': 'the caller sent only the unbound signature after that window closed: the caller needs the audience-bound form',
  'body-mismatch': 'the body changed in transit (a proxy rewrote it)',
  'verification-timeout': 'this host timed out reaching the caller card URL: check reachability from this host',
  // #1477 C-min: the pinned-key path's refusals.
  'paired-store-unreadable': 'the receiving host could not read its pairing book: its owner repairs a2a/paired-peers.json there',
  'paired-revoked': 'the receiving host owner revoked the pairing with this caller: pair again if that was a mistake',
  'paired-ambiguous': 'more than one pairing on the receiving host matches this caller: its owner unpairs the stale one',
  'paired-unreviewed': 'the pairing predates owner review: the receiving host owner reviews it (review-pair)',
  'paired-url-not-allowed': 'the caller URL is not an address confirmed for this pairing, or an unpaired host uses a paired team name: pair that host, or give it its own team name',
  'paired-bad-sig': 'the signature did not verify under the key pinned at pairing: the caller key changed (revoke and pair again) or the request was forged',
  'paired-sig-version': 'a paired caller signs the bound form (Sig3 with a body, Sig2 without): upgrade the caller',
  'paired-key-conflict': 'a cached card for this caller URL holds a key other than the pinned one: compare fingerprints with the peer owner',
  absent: 'no origin claim at all: the caller is not a signing peer',
}

export interface DoctorRejectRow { readonly caller: string; readonly callerUrl: string; readonly reason: string; readonly count: number; readonly lastAt: number }
export interface DoctorMissRow { readonly caller: string; readonly audience: string; readonly count: number; readonly lastAt: number }

const originOfUrl = (url: string): string => { try { return new URL(url).origin } catch { return '' } }
const canonical = (url: string): string => { try { const u = new URL(url); return u.origin + u.pathname.replace(/\/+$/, '') } catch { return url } }

/** The checks this host can make about itself, offline. */
export function localFindings(args: {
  readonly running: Readonly<Record<NetworkKey, unknown>>
  readonly announce: boolean
  /** The address the web server is bound to, when known. */
  readonly boundHost?: string | undefined
  /** The own port for other hosts, when one is set (src/peer-door.ts). */
  readonly peerDoor?: { readonly port: number; readonly host: string; readonly open: boolean; readonly why?: string } | undefined
  /** What other hosts got at this host's own address when it was last tried, if not its card. */
  readonly addressShut?: AddressShut | undefined
  readonly claimRejects: readonly DoctorRejectRow[]
  readonly boundMisses: readonly DoctorMissRow[]
  /** #838 S2f: cryptographically verified callers refused for missing canvas/team admission on this host. */
  readonly verifiedUnadmitted?: readonly VerifiedUnadmittedRow[]
  /** #1477 C-min O4 A: paired requests refused because a cached card for the caller URL holds another key. */
  readonly pairedPinKeyConflict?: number
}): DoctorFinding[] {
  const out: DoctorFinding[] = []
  const peers = Array.isArray(args.running.peers) ? args.running.peers as string[] : []
  const byPeer = (args.running.originClaimByPeer ?? {}) as Record<string, string>
  const url = typeof args.running.originClaimUrl === 'string' ? args.running.originClaimUrl : ''
  if (args.announce && url === '' && args.boundHost === '127.0.0.1') {
    out.push({ code: 'claim-url-loopback', severity: 'warn', about: 'this-host', message: 'originClaimUrl is empty and the web server is bound to loopback: the card URL this host declares is 127.0.0.1, which no peer can fetch, so peers will see bad-sig (#814). Set originClaimUrl to the card URL peers reach.' })
  }
  if (args.peerDoor?.open === false) {
    out.push({ code: 'peer-port-shut', severity: 'warn', about: 'this-host', message: `The port for other hosts (peerPort ${String(args.peerDoor.port)} on ${args.peerDoor.host}) is not open${args.peerDoor.why !== undefined ? `: ${args.peerDoor.why}` : ''}, so nobody comes in there. EADDRINUSE means that something else on this machine has the port, as a login proxy in front of DSH does until it is given another one; this host tries again every few seconds.` })
  }
  if (args.addressShut !== undefined) {
    const { url: at, status, moved } = args.addressShut
    const door = args.peerDoor
    const [as, next] = moved !== undefined ? [`, leading on to ${moved}`, `Set originClaimUrl to that address, and have the other hosts name it in their peers.`]
      : !isLoginAnswer(args.addressShut) ? ['', 'Look at what stands in front of this host there.']
        : [', as a login in front of DSH does', door === undefined ? 'Give A2A a port of its own (peerPort) and let that address lead to it: README, "A login in front of DSH".'
          : new URL(at).port === String(door.port) ? `The own port has that number as well (peerPort ${String(door.port)}), and at that address the login still holds it: give the login another one.`
            : `The own port is ${String(door.port)}: let that address lead to it, or set originClaimUrl to the one they reach it at.`]
    out.push({ code: 'own-address-shut', severity: 'warn', about: 'this-host', message: `Other hosts are turned away at ${at}, the address this host gives them: it answers a read of the card with HTTP ${String(status)}${as!}. They cannot deliver to this host, and they refuse what it sends, because they cannot check its signature. ${next!}` })
  }
  const claims = normalizeOriginClaimByPeer(byPeer)
  for (const row of claims.ignored) out.push({ code: 'by-peer-ignored', severity: 'warn', about: 'this-host', message: originClaimByPeerWarning(row) })
  // The peer's address in place of ours: all the peer can say is that our signature does not hold (`bad-sig`), so only this
  // host can tell why. On loopback it can be right: a tunnel may end on the same local port at both ends.
  const named = new Set(Object.keys(byPeer).map(canonical))
  for (const { key, claimUrl } of claims.rules) {
    if (!named.has(claimUrl) || /^(?:(?:.+\.)?localhost|127\..*|\[::1\])$/.test(new URL(claimUrl).hostname)) continue
    out.push({ code: 'by-peer-claims-peer', severity: 'warn', about: 'this-host', message: `originClaimByPeer tells ${key} this host is at ${claimUrl}, which the table names as a peer. If ${key} refuses us as bad-sig, set our card URL as it reaches us, or remove the entry.` })
  }
  const peerOrigins = new Set(peers.map(originOfUrl).filter(origin => origin !== ''))
  for (const key of Object.keys(byPeer)) {
    const origin = originOfUrl(key)
    if (origin !== '' && !peerOrigins.has(origin)) out.push({ code: 'by-peer-not-in-peers', severity: 'warn', about: 'this-host', message: `originClaimByPeer names ${key}, which is not in peers (no peer has that origin): the mapping can never apply. Check the spelling or add the peer.` })
  }
  const seen = new Map<string, string>()
  for (const peer of peers) {
    const c = canonical(peer)
    const prior = seen.get(c)
    if (prior !== undefined && prior !== peer) out.push({ code: 'peer-duplicate-spelling', severity: 'warn', about: 'this-host', message: `peers lists ${prior} and ${peer}: one peer written two ways. Keep one.` })
    else seen.set(c, peer)
  }
  for (const row of args.boundMisses) {
    out.push({ code: 'audience-miss', severity: 'warn', about: 'this-host', message: `A verified caller (${row.caller}) signed for ${row.audience}, which this host does not list as an audience (${String(row.count)}x). If that is the address it should dial, add it to originClaimAudiences on THIS host.` })
  }
  for (const row of args.verifiedUnadmitted ?? []) {
    out.push({ code: 'verified-caller-unadmitted', severity: 'info', about: 'this-host', message: `A verified ${row.isCli ? 'CLI ' : ''}caller (${row.caller}@${row.signerFp8} from ${row.callerOrigin}) reached ${row.targetTeam} but lacks canvas/team admission on THIS host (${String(row.count)}x). Draft an owner-confirmed admission blueprint if this caller should be admitted.` })
  }
  if ((args.pairedPinKeyConflict ?? 0) > 0) {
    out.push({ code: 'paired-key-conflict', severity: 'warn', about: 'this-host', message: `${String(args.pairedPinKeyConflict)} request(s) from a paired host were refused because a cached card for its address holds a key other than the one pinned at pairing (#1477 C-min O4): the peer changed its key, or something serves a forged card at its address. Compare the fingerprint with the peer's owner; to accept a new key, revoke the pairing and pair again.` })
  }
  for (const row of args.claimRejects) {
    if (row.reason === 'unknown-host') {
      out.push({ code: 'peer-rejected:unknown-host', severity: 'info', about: 'this-host', message: `A host that this one does not know asked for something ${String(row.count)}x and got nothing: ${row.caller} at ${row.callerUrl}. Its signature holds, so the address is its own. If it is one of yours, list that address in \`peers\` here or pair the two hosts.` })
      continue
    }
    out.push({ code: `peer-rejected:${row.reason}`, severity: 'info', about: 'peer-declared-unverified', message: `A request that declared itself ${row.caller === '' ? 'anonymous' : row.caller} (${row.callerUrl === '' ? 'no URL' : row.callerUrl}) was refused ${String(row.count)}x as ${row.reason}. UNVERIFIED: the caller is self-reported. Hint for the host that sent it: ${REJECT_HINTS[row.reason] ?? 'see docs/protocol/delivery-origin-auth.md'}` })
  }
  return out
}

/** The most audiences a host lists (the staffing executor refuses a 17th; a test pins the two together). */
export const SUGGEST_AUDIENCE_MAX = 16

/** One step of a suggested blueprint fragment: the same `{ op, params }` shape a team builder's blueprint carries. */
export interface SuggestedOp { readonly op: 'network.audience.add' | 'network.peer.remove'; readonly params: { readonly url: string } }

/**
 * #838 Slice 1 T1: a read-only blueprint fragment that would fix what this host found about ITSELF.
 *
 * Only findings whose fix is one unambiguous step become an op: an audience a verified caller signed for and this host does
 * not list (`audience-miss` → `network.audience.add`), and one peer written two ways (`peer-duplicate-spelling` → remove the
 * later spelling, unless an originClaimByPeer entry is keyed by it, which the remove would refuse). An empty originClaimUrl on
 * loopback, or a mapping for a host not in peers, has more than one right fix, so it stays a finding only.
 *
 * The peers' rejected-request rows are not an input here at all (`claimRejectsRecent` is the caller's own, unverified
 * declaration): no argument can carry them, so nothing a peer reports can turn into a change for this host.
 * The fragment is returned, never run: it names this host as its `targetHost` and goes through the owner's blueprint
 * confirmation like any other. Without a known host id there is no fragment (a fragment that cannot name its host could run
 * on the wrong one).
 */
export function suggestFixes(args: {
  readonly running: Readonly<Record<NetworkKey, unknown>>
  readonly boundMisses: readonly DoctorMissRow[]
  /** This host's id as a blueprint's `targetHost` names it (`<team>@<fp8>`). */
  readonly hostId: string | undefined
}): { readonly targetHost: string; readonly ops: readonly SuggestedOp[]; readonly basis: readonly string[] } | undefined {
  if (typeof args.hostId !== 'string' || args.hostId === '') return undefined
  const ops: SuggestedOp[] = []
  const basis: string[] = []
  const audiences = Array.isArray(args.running.originClaimAudiences) ? (args.running.originClaimAudiences as unknown[]).filter((a): a is string => typeof a === 'string') : []
  const listed = new Set(audiences)
  for (const row of args.boundMisses) {
    const audience = row.audience
    // #1133 gap 1: the executor's own URL rule, so a URL carrying a user name or password never reaches the suggestion.
    if (!blueprintHttpUrl(audience) || listed.has(audience)) continue
    // Audiences come first and stop at 16, below the 32-op blueprint limit, so they never reach it on their own.
    if (listed.size >= SUGGEST_AUDIENCE_MAX) break
    listed.add(audience)
    ops.push({ op: 'network.audience.add', params: { url: audience } })
    basis.push(`audience-miss:${audience}`)
  }
  const peers = Array.isArray(args.running.peers) ? (args.running.peers as unknown[]).filter((u): u is string => typeof u === 'string') : []
  const byPeer = (args.running.originClaimByPeer ?? {}) as Record<string, unknown>
  const seen = new Map<string, string>()
  // #1133 gap 2: a spelling repeated more than once is removed once (the remove deletes every copy; a second would be refused).
  const removed = new Set<string>()
  for (const peer of peers) {
    const c = canonical(peer)
    const prior = seen.get(c)
    if (prior === undefined) { seen.set(c, peer); continue }
    if (prior === peer || removed.has(peer) || Object.hasOwn(byPeer, peer) || !blueprintHttpUrl(peer)) continue
    // #1133 gap 3: one blueprint carries at most the executor's op limit; what is left over is suggested by the next check.
    if (ops.length >= BLUEPRINT_OPS_MAX) break
    removed.add(peer)
    ops.push({ op: 'network.peer.remove', params: { url: peer } })
    basis.push(`peer-duplicate-spelling:${peer}`)
  }
  return ops.length === 0 ? undefined : { targetHost: args.hostId, ops, basis }
}

/** #838 S2f: read-only summary of persisted `paired-peers.json` for `net-doctor` and `superagent_net_doctor` (no raw keys). */
export interface PairedHostDoctorRow {
  readonly id: string
  readonly name: string
  readonly team: string
  readonly baseUrl: string
  readonly fingerprint: string
  readonly pairedAt: string
  readonly revokedAt: string | null
}

export type PairedHostsSummary =
  | { readonly ok: false; readonly code: 'unreadable' }
  | { readonly ok: true; readonly activeCount: number; readonly revokedCount: number; readonly peers: readonly PairedHostDoctorRow[] }

function originOnly(raw: string): string {
  try {
    const u = new URL(raw)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '') return ''
    return u.origin
  } catch {
    return ''
  }
}

export function pairedHostsSummary(rows: readonly PairedPeer[] | undefined): PairedHostsSummary {
  if (rows === undefined) return { ok: false, code: 'unreadable' }
  const peers = rows.map(row => ({
    id: row.id,
    name: row.name,
    team: row.team,
    baseUrl: originOnly(row.baseUrl),
    fingerprint: row.fingerprint,
    pairedAt: row.pairedAt,
    revokedAt: row.revokedAt,
  }))
  const activeCount = peers.filter(row => row.revokedAt === null).length
  return { ok: true, activeCount, revokedCount: peers.length - activeCount, peers }
}

/** #838 S2g: one read-only admission step derived strictly from cryptographically verified unadmitted attempts. */
export type SuggestedAdmissionOp =
  | { readonly op: 'canvas.requester.add'; readonly params: { readonly canvas: string; readonly handle: string; readonly home: string } }
  | { readonly op: 'canvas.member.add'; readonly params: { readonly canvas: string; readonly member: string; readonly home?: string } }

export interface AdmissionSuggestion {
  readonly targetHost: string
  readonly ops: readonly SuggestedAdmissionOp[]
  readonly basis: readonly string[]
}

const CANVAS_NAME_RE = /^[^\s/]{1,64}$/
const FP8_RE = /^[0-9a-f]{8}$/
const REMOTE_SESSION_BARE_RE = /^[A-Za-z0-9._-]{1,64}\/[0-9a-f]{8}$/
const REMOTE_MEMBER_RE = /^[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._@-]{1,96}$/

function parseHostId(hostId: string | undefined): { readonly ownTeam: string; readonly ownFp8: string } | undefined {
  if (typeof hostId !== 'string' || hostId === '' || hostId.length > 120) return undefined
  const sep = hostId.lastIndexOf('@')
  if (sep <= 0) return undefined
  const ownTeam = hostId.slice(0, sep)
  const ownFp8 = hostId.slice(sep + 1)
  if (ownTeam.includes('/') || ownTeam.includes('@') || /\s/.test(ownTeam) || !FP8_RE.test(ownFp8)) return undefined
  return { ownTeam, ownFp8 }
}

/**
 * #838 S2g (§2.4): derive a read-only admission blueprint fragment for the team builder from cryptographically
 * VERIFIED inbound callers that lacked canvas admission (`verifiedUnadmitted`).
 *
 * Security boundary:
 * - Takes ONLY `verifiedUnadmitted` (already Ed25519-verified on wire). No parameter accepts `claimRejectsRecent`.
 * - Returned as a read-only fragment bound to `targetHost` (`<team>@<fp8>`); NEVER executed here.
 * - Superagent team canvases receive `canvas.requester.add` only for verified remote CLI handles (`CLI_HANDLE_RE`)
 *   with a credential-free http(s) `home` origin. Plain canvases receive `canvas.member.add` for verified remote CLI
 *   handles (with `home`) or verified remote sessions owner-qualified with `@<signerFp8>` (without `home`).
 */
export function suggestAdmissionFixes(args: {
  readonly verifiedUnadmitted: readonly VerifiedUnadmittedRow[]
  /** This host's id as a blueprint's `targetHost` names it (`<team>@<fp8>`). */
  readonly hostId: string | undefined
  /** Superagent team canvas names currently on this host. */
  readonly teamCanvases: ReadonlySet<string>
  /** Plain (non-team) canvas names currently on this host. */
  readonly plainCanvases: ReadonlySet<string>
  /** Already-admitted external CLI requesters per superagent team canvas, to suppress stale suggestions. */
  readonly existingRequesters?: ReadonlyMap<string, ReadonlySet<string>>
  /** Already-admitted members per plain canvas, to suppress stale suggestions. */
  readonly existingMembers?: ReadonlyMap<string, ReadonlySet<string>>
}): AdmissionSuggestion | undefined {
  const host = parseHostId(args.hostId)
  if (host === undefined) return undefined
  const prefix = `${host.ownTeam}/canvas/`
  const ops: SuggestedAdmissionOp[] = []
  const basis: string[] = []
  const seen = new Set<string>()

  for (const row of args.verifiedUnadmitted) {
    if (ops.length >= BLUEPRINT_OPS_MAX) break
    if (!FP8_RE.test(row.signerFp8)) continue
    const origin = originOnly(row.callerOrigin)
    if (origin === '' || !blueprintHttpUrl(origin)) continue
    const qualifiedTarget = splitCanvasOwner(row.targetTeam)
    if (qualifiedTarget.owner !== undefined && qualifiedTarget.owner !== host.ownFp8) continue
    if (!qualifiedTarget.team.startsWith(prefix)) continue
    const canvas = qualifiedTarget.team.slice(prefix.length)
    if (!CANVAS_NAME_RE.test(canvas)) continue
    const isTeamCanvas = args.teamCanvases.has(canvas)
    const isPlainCanvas = !isTeamCanvas && args.plainCanvases.has(canvas)
    if (!isTeamCanvas && !isPlainCanvas) continue

    if (isTeamCanvas) {
      if (row.isCli !== true || !CLI_HANDLE_RE.test(row.caller)) continue
      if (args.existingRequesters?.get(canvas)?.has(row.caller) === true) continue
      const key = `canvas.requester.add:${canvas}:${row.caller}`
      if (seen.has(key)) continue
      seen.add(key)
      ops.push({ op: 'canvas.requester.add', params: { canvas, handle: row.caller, home: origin } })
      basis.push(`verified-unadmitted:${canvas}:${row.caller}`)
      continue
    }

    if (row.isCli === true) {
      if (!CLI_HANDLE_RE.test(row.caller)) continue
      if (args.existingMembers?.get(canvas)?.has(row.caller) === true) continue
      const key = `canvas.member.add:${canvas}:${row.caller}`
      if (seen.has(key)) continue
      seen.add(key)
      ops.push({ op: 'canvas.member.add', params: { canvas, member: row.caller, home: origin } })
      basis.push(`verified-unadmitted:${canvas}:${row.caller}`)
      continue
    }

    let member: string | undefined
    const alreadyQualified = splitQualifiedMember(row.caller)
    if (alreadyQualified !== undefined) {
      if (alreadyQualified.fingerprint !== row.signerFp8 || !REMOTE_MEMBER_RE.test(row.caller)) continue
      member = row.caller
    } else if (REMOTE_SESSION_BARE_RE.test(row.caller)) {
      const candidate = `${row.caller}@${row.signerFp8}`
      if (!REMOTE_MEMBER_RE.test(candidate)) continue
      member = candidate
    } else {
      continue
    }
    const admitted = args.existingMembers?.get(canvas)
    const bareHandle = alreadyQualified?.handle ?? row.caller
    if (admitted?.has(member) === true || admitted?.has(bareHandle) === true) continue
    const key = `canvas.member.add:${canvas}:${member}`
    if (seen.has(key)) continue
    seen.add(key)
    ops.push({ op: 'canvas.member.add', params: { canvas, member } })
    basis.push(`verified-unadmitted:${canvas}:${member}`)
  }

  return ops.length === 0 ? undefined : { targetHost: args.hostId!, ops, basis }
}

/** #57 S3: maximum CLI handles checked in one signed `POST /a2a/link-check` request (bounded read amplification). */
export const LINK_CHECK_CLI_MAX = 16

export type TargetCliCheckStatus =
  | 'ready'
  | 'missing-admission'
  | 'missing-pin'
  | 'pin-mismatch'
  | 'local-conflict'
  | 'unknown'

export type TargetCliPinState = 'matched' | 'missing' | 'mismatch' | 'unknown'

/** One read-only target-host CLI admission & home-pin configuration verdict (`#57` S3). Never leaks another peer's pinned URL. */
export interface TargetCliCheckRow {
  readonly handle: string
  readonly status: TargetCliCheckStatus
  readonly online: 'online' | 'unknown'
  readonly admitted: boolean | 'unknown'
  readonly pin: TargetCliPinState
  readonly rule?: 'remote-ref-cli' | 'scope-off'
  readonly basis?: readonly string[]
  readonly next?: string
}

export interface TargetCliProbe {
  readonly handle: string
  /** Confirmed online on the verified caller host's fresh card + CLI card, or `'unknown'` when unconfirmed/unowned. */
  readonly online: 'online' | 'unknown'
}

/** Parse, validate, deduplicate, and bound `checkCli` handles from a signed `POST /a2a/link-check` payload. */
export function parseCheckCliHandles(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= LINK_CHECK_CLI_MAX) break
    if (typeof item !== 'string') continue
    const handle = item.trim()
    if (!CLI_HANDLE_RE.test(handle) || seen.has(handle)) continue
    seen.add(handle)
    out.push(handle)
  }
  return out
}

/**
 * #57 S3: pure read-only target-host CLI admission and home-pin evaluation.
 *
 * Security & honesty invariants:
 * - Reuses `remoteCliBasis` (src/task-auth.ts) and `cliHomeOrigin` (src/cli-home.ts) so configuration verdicts stay
 *   aligned with live `remote-ref-cli` admission.
 * - When `online !== 'online'` or `callerUrl` has no valid origin, refuses to guess and never discloses this host's
 *   admission or pin records for an unverified/unowned handle (returns `status: 'unknown'`, `admitted: 'unknown'`, `pin: 'unknown'`).
 * - When a handle is pinned to another host (`pin: 'mismatch'`), NEVER reveals the other host's pinned URL.
 */
export function evaluateTargetCliChecks(args: {
  readonly probes: readonly TargetCliProbe[]
  readonly callerUrl: string
  readonly records: AdmissionRecords
}): readonly TargetCliCheckRow[] {
  const callerOrigin = cliHomeOrigin(args.callerUrl)
  const results: TargetCliCheckRow[] = []
  const seen = new Set<string>()
  for (const probe of args.probes) {
    if (results.length >= LINK_CHECK_CLI_MAX) break
    if (!CLI_HANDLE_RE.test(probe.handle) || seen.has(probe.handle)) continue
    seen.add(probe.handle)
    const { handle } = probe
    if (probe.online !== 'online' || callerOrigin === undefined) {
      results.push({
        handle,
        status: 'unknown',
        online: 'unknown',
        admitted: 'unknown',
        pin: 'unknown',
        next: `Confirm ${handle} is published online on ${callerOrigin ?? 'its home host'} ('a2a-net publish') and its agent card is readable from this target host, then rerun 'a2a-net doctor --peer'.`,
      })
      continue
    }
    if (args.records.cliDeposited(handle)) {
      results.push({
        handle,
        status: 'local-conflict',
        online: 'online',
        admitted: false,
        pin: 'mismatch',
        next: `Target host holds ${handle} as a local CLI deposit; revoke the local deposit on the target host ('a2a-net revoke') or use a distinct CLI handle on ${callerOrigin}.`,
      })
      continue
    }
    const pinnedHome = args.records.cliHomeOf?.(handle)
    const pin: TargetCliPinState = pinnedHome === undefined ? 'missing' : pinnedHome === callerOrigin ? 'matched' : 'mismatch'
    if (!args.records.teamScope) {
      results.push({
        handle,
        status: 'ready',
        online: 'online',
        admitted: true,
        pin,
        rule: 'scope-off',
      })
      continue
    }
    const basis = remoteCliBasis(args.records, handle)
    if (basis.length === 0) {
      results.push({
        handle,
        status: 'missing-admission',
        online: 'online',
        admitted: false,
        pin,
        next: `On the target host, add ${handle} to the target canvas team (or as a superagent requester) and pin its home to ${callerOrigin}.`,
      })
      continue
    }
    if (pinnedHome === undefined) {
      results.push({
        handle,
        status: 'missing-pin',
        online: 'online',
        admitted: true,
        pin: 'missing',
        basis,
        next: `On the target host, pin ${handle}'s home to ${callerOrigin} on its canvas admission record.`,
      })
      continue
    }
    if (pinnedHome !== callerOrigin) {
      results.push({
        handle,
        status: 'pin-mismatch',
        online: 'online',
        admitted: true,
        pin: 'mismatch',
        basis,
        next: `Target host pins ${handle} to a different home origin than ${callerOrigin}; ask the target host's operator to re-pin ${handle} to ${callerOrigin}, or send from the currently pinned home.`,
      })
      continue
    }
    results.push({
      handle,
      status: 'ready',
      online: 'online',
      admitted: true,
      pin: 'matched',
      rule: 'remote-ref-cli',
      basis,
    })
  }
  return results
}

const VALID_CLI_STATUS = new Set<TargetCliCheckStatus>(['ready', 'missing-admission', 'missing-pin', 'pin-mismatch', 'local-conflict', 'unknown'])
const VALID_CLI_PIN = new Set<TargetCliPinState>(['matched', 'missing', 'mismatch', 'unknown'])

/**
 * Validate and allowlist peer-returned `cliChecks` against the exact handles this host asked about.
 * Any missing requested handle becomes `unknown` so an empty or partial peer reply never reports false `ready`.
 */
export function sanitizeTargetCliChecksFromPeer(raw: unknown, requestedHandles: readonly string[]): readonly TargetCliCheckRow[] {
  const byHandle = new Map<string, TargetCliCheckRow>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      if (typeof row.handle !== 'string' || !CLI_HANDLE_RE.test(row.handle)) continue
      if (byHandle.has(row.handle)) continue
      const status: TargetCliCheckStatus = typeof row.status === 'string' && VALID_CLI_STATUS.has(row.status as TargetCliCheckStatus)
        ? (row.status as TargetCliCheckStatus)
        : 'unknown'
      const online: 'online' | 'unknown' = row.online === 'online' ? 'online' : 'unknown'
      const admitted: boolean | 'unknown' = typeof row.admitted === 'boolean' ? row.admitted : 'unknown'
      const pin: TargetCliPinState = typeof row.pin === 'string' && VALID_CLI_PIN.has(row.pin as TargetCliPinState)
        ? (row.pin as TargetCliPinState)
        : 'unknown'
      const rule = row.rule === 'remote-ref-cli' || row.rule === 'scope-off' ? row.rule : undefined
      const basis = Array.isArray(row.basis)
        ? row.basis.filter((b): b is string => typeof b === 'string' && b.trim() !== '').slice(0, 16)
        : undefined
      const next = typeof row.next === 'string' && row.next.trim() !== '' ? row.next.trim().slice(0, 400) : undefined
      byHandle.set(row.handle, {
        handle: row.handle,
        status,
        online,
        admitted,
        pin,
        ...(rule !== undefined ? { rule } : {}),
        ...(basis !== undefined && basis.length > 0 ? { basis } : {}),
        ...(next !== undefined ? { next } : {}),
      })
    }
  }
  return requestedHandles.slice(0, LINK_CHECK_CLI_MAX).map(handle => byHandle.get(handle) ?? {
    handle,
    status: 'unknown',
    online: 'unknown',
    admitted: 'unknown',
    pin: 'unknown',
    next: `Peer host omitted ${handle} from cliChecks; rerun 'a2a-net doctor --peer' or inspect target host admission directly.`,
  })
}
