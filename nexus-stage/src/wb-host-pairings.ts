/**
 * #838 S2e: browser-owner host-pairing panel for `GET/POST /__dsh_a2a/pair`.
 *
 * Host pairing stays strictly browser-owner-only (`delegate: false` on the host): this panel shows the host's own
 * pairing identity, issues one-time invites, proposes to a peer with the invite its owner gave (directly, or through a
 * relay this host is paired with, #1477 3b-5), lets the owner inspect the ops of pending inbound proposals and their
 * full 64-hex fingerprints (except through a relay, where the owner types the fingerprint read on the peer itself)
 * before confirming or rejecting, and runs bilateral link-check / unpair / revoke (with opt-in network rollback) on
 * paired hosts. On a host paired with two others it also approves them as a pair this host relays between, and takes that
 * back (`/__dsh_a2a/relay-grants`, #1477). Every string from the host is rendered strictly via `textContent`.
 * @module
 */
import { inPlace } from './wb-names'
import { bringIntoSight } from './wb-pairings'

type Json = Record<string, unknown>

const PAIR_ID_RE = /^pair_[0-9a-f]{16}$/
const FP8_RE = /^[0-9a-f]{8}$/
const FP64_RE = /^[0-9a-f]{64}$/
const GRANT_ID_RE = /^grant_[0-9a-f]{16}$/
/** An invite's addresses as the host reads them: at most this many (src/pair-intake.ts), each this long at most (blueprintHttpUrl). */
const INVITE_ADDRESSES_MAX = 8
const INVITE_ADDRESS_CHARS_MAX = 200
/** The line while an action runs; an answer that came for a route or invite the owner has since left gives way to the next. */
const SUBMITTING = '正在提交…'
const STALE_ANSWER = '路线或邀请已换，先前那次中继的应答不再显示'
const OFFER_READ = '已读到中继的要约，核对后选依据再提出'
const OFFER_CHANGED = '中继的要约变了：上面是它现在给的，核对新条款后再提出'
/** The page approves a relayed pair for at most ten years. */
const RELAY_DAYS_MAX = 3650
/** A peer's name or team as shown: the host keeps 128 characters of either. */
const clip = (text: string): string => text.length > 128 ? `${text.slice(0, 128)}…` : text

/**
 * How one action's answer is taken: `refreshAfter` reads the state again after a success, or 'always', for what may be
 * done though the answer says otherwise; `stale` says the owner has since left what it was for; `refused` sees a refusal
 * once it is shown.
 */
interface ActionOptions {
  readonly refreshAfter?: boolean | 'always'
  readonly stale?: () => boolean
  readonly refused?: (body: Json) => void
}

export interface HostPairOp {
  readonly op: string
  readonly params: Readonly<Record<string, unknown>>
}

export interface PendingHostPairRow {
  readonly pairId: string
  readonly source: string
  readonly fromUrl: string
  readonly peer: {
    readonly id: string
    readonly name: string
    readonly team: string
    readonly fp8: string
    readonly fingerprint: string
  }
  readonly ops: readonly HostPairOp[]
  readonly receivedAt: number
  readonly expires: number
  /** #1477 3b-5: the proposal came through a relay; the owner checks the peer's fingerprint and address independently. */
  readonly relay?: PendingRelayInfo
}

/** One grant of a relay's offer: its faces, period and generation, as the relay signed them. */
export interface PendingRelayGrant {
  readonly scope: readonly string[]
  readonly notBefore: string
  readonly expiresAt: string
  readonly generation: string
}

/**
 * #1477 3b-5: what the relay's offer says, as the owner sees it before accepting (docs/design/1477-relay-first-contact.md
 * §8): the pairing with the relay, and the grant to this host with the one back. The host verified the offer when the
 * proposal came in; the page only reads it to show it.
 */
export interface PendingRelayInfo {
  readonly pairId: string
  /** The peer to this host. */
  readonly grant: PendingRelayGrant
  /** This host back to the peer. */
  readonly back: PendingRelayGrant
  /** The peer's address as the relay holds it. */
  readonly sourceUrl: string
}

/**
 * #1477 3b-5 slice 4: an offer a relay holds for this host and the invite's host, as `relay-offers` answers it: the grant
 * this host sends under, the one back, and the two addresses the relay holds. The host verified the offer under the key
 * it pinned for the relay; the page only reads it to show it.
 */
export interface RelayOfferView {
  /** The id of the grant this host to the peer; a proposal under this offer names it and its generation. */
  readonly grantId: string
  /** The id of the grant the peer back to this host; a proposal names it and its generation too. */
  readonly reverseId: string
  /** This host to the peer. */
  readonly grant: PendingRelayGrant
  /** The peer back to this host. */
  readonly back: PendingRelayGrant
  /** This host's address as the relay holds it. */
  readonly sourceUrl: string
  /** The peer's address, one the invite lists. */
  readonly targetUrl: string
}

export interface RelayOffersView {
  readonly relayPairId: string
  readonly offers: readonly RelayOfferView[]
  /** The peer's card as read through the relay: its name, its team and the fingerprint of its key, which the page checks against the invite. */
  readonly peer: { readonly name: string; readonly team: string; readonly fingerprint: string }
}

export interface PairedHostRow {
  readonly id: string
  readonly name: string
  readonly team: string
  readonly baseUrl: string
  readonly fingerprint: string
  readonly pairedAt: string
  readonly revokedAt: string | null
  readonly hasAppliedNetwork: boolean
}

export interface OwnHostPairInfo {
  readonly hostId: string
  readonly team: string
  readonly fp8: string
  readonly fingerprint: string
  readonly addresses: readonly string[]
}

export interface HostPairState {
  readonly own: OwnHostPairInfo
  readonly autoAdmit: boolean
  readonly canLinkCheck: boolean
  readonly pending: readonly PendingHostPairRow[]
  readonly paired: { readonly ok: true; readonly peers: readonly PairedHostRow[] } | { readonly ok: false; readonly code: string }
}

interface Answer { readonly status: number; readonly body: Json }

/** One browser-owner face of this host: GET reads its state, POST takes one action. */
export interface OwnerFace {
  read(): Promise<Answer>
  act(body: Json): Promise<Answer>
}

/** `/__dsh_a2a/pair` itself, and what the panel shows only when it is given. */
export interface HostPairingsDeps extends OwnerFace {
  /** `/__dsh_a2a/relay-grants`: the hosts this one relays between. */
  readonly relayGrants?: OwnerFace
  /** `/__dsh_a2a/owner-settings`: the switch every host of a relayed pair needs on. */
  readonly settings?: OwnerFace
  /** Copies the whole one-time invite, whose `nonce` the page never shows. Says whether it is there now. */
  copy(text: string): Promise<boolean>
  /** Optional clock for invite-expiry checks (defaults to `Date.now`). */
  now?(): number
  /** Optional hook invoked after each refresh updates `waiting()`. */
  onChange?(): void
}

export interface HostPairingsPanel {
  readonly root: HTMLElement
  refresh(): Promise<void>
  /** How many inbound host-pairing proposals wait for the browser owner. */
  waiting(): number
  /** Bring the proposal an address leads to into sight, or say that it does not wait any more. */
  focus(pairId: string): void
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  try {
    const u = new URL(value)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

function nonEmptyText(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

/** #1477 3b-5: one grant of an offer as the accept and propose pages list it. */
const grantText = (grant: PendingRelayGrant): string => `作用面 ${grant.scope.join(', ')}，期限 ${grant.notBefore} 至 ${grant.expiresAt}，代次 ${grant.generation}`

/** #1477 3b-5: a grant cell of a relay's offer, as the relay signed it: id, generation, faces, not before, expires at. */
type GrantCell = [string, string, string[], string, string]
const grantCell = (cell: unknown): cell is GrantCell => Array.isArray(cell) && cell.length === 5
  && cell.every((value, i) => i === 2 ? Array.isArray(value) && value.every(face => typeof face === 'string') : typeof value === 'string')
  && /^(0|[1-9][0-9]*)$/.test(cell[1])
const termsOf = (cell: GrantCell): PendingRelayGrant => ({ scope: cell[2], notBefore: cell[3], expiresAt: cell[4], generation: cell[1] })

/** #1477 3b-5: a pending proposal's relay mark and offer, read for display; undefined when either cannot be read. */
function pendingRelayOf(raw: unknown): PendingRelayInfo | undefined {
  if (!isRecord(raw) || typeof raw.pairId !== 'string' || !PAIR_ID_RE.test(raw.pairId) || !isRecord(raw.offer) || typeof raw.offer.text !== 'string') return undefined
  let cells: unknown
  try { cells = JSON.parse(raw.offer.text) } catch { return undefined }
  if (!Array.isArray(cells) || cells.length !== 9) return undefined
  const [, , , grant, back, , sourceUrl] = cells as unknown[]
  if (!grantCell(grant) || !grantCell(back) || !safeHttpUrl(sourceUrl)) return undefined
  return { pairId: raw.pairId, grant: termsOf(grant), back: termsOf(back), sourceUrl }
}

/** #1477 3b-5 slice 4: what `relay-offers` answers, read for display; undefined when any of it cannot be read. */
export function relayOffersOf(raw: unknown): RelayOffersView | undefined {
  if (!isRecord(raw) || typeof raw.relayPairId !== 'string' || !PAIR_ID_RE.test(raw.relayPairId) || !Array.isArray(raw.offers) || !isRecord(raw.peer)) return undefined
  // The card's name and team as the host reads them: any text, blank included (src/card.ts verifyCard checks the type).
  const { name, team, fingerprint } = raw.peer
  if (typeof name !== 'string' || typeof team !== 'string' || typeof fingerprint !== 'string' || !FP64_RE.test(fingerprint)) return undefined
  const offers: RelayOfferView[] = []
  for (const offer of raw.offers) {
    if (!isRecord(offer) || !grantCell(offer.grant) || !GRANT_ID_RE.test(offer.grant[0]) || !grantCell(offer.reverse) || !GRANT_ID_RE.test(offer.reverse[0])
      || !safeHttpUrl(offer.sourceUrl) || !safeHttpUrl(offer.targetUrl)) return undefined
    offers.push({ grantId: offer.grant[0], reverseId: offer.reverse[0], grant: termsOf(offer.grant), back: termsOf(offer.reverse), sourceUrl: offer.sourceUrl, targetUrl: offer.targetUrl })
  }
  return { relayPairId: raw.relayPairId, offers, peer: { name, team, fingerprint } }
}

/**
 * Validate one pending inbound host-pairing proposal row; malformed rows return undefined and are never rendered. A relay
 * mark the page cannot read drops the row too, so it is never accepted as a direct proposal.
 */
export function pendingHostPairOf(raw: unknown): PendingHostPairRow | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.pairId !== 'string' || !PAIR_ID_RE.test(raw.pairId)) return undefined
  if (!safeHttpUrl(raw.fromUrl)) return undefined
  if (!isRecord(raw.peer)) return undefined
  const peer = raw.peer
  if (!nonEmptyText(peer.name) || !nonEmptyText(peer.team)) return undefined
  if (typeof peer.fp8 !== 'string' || !FP8_RE.test(peer.fp8)) return undefined
  if (typeof peer.fingerprint !== 'string' || !FP64_RE.test(peer.fingerprint)) return undefined
  if (!Array.isArray(raw.ops)) return undefined
  const ops: HostPairOp[] = []
  for (const item of raw.ops) {
    if (!isRecord(item) || !nonEmptyText(item.op, 64) || !isRecord(item.params)) return undefined
    ops.push({ op: item.op, params: item.params })
  }
  if (typeof raw.receivedAt !== 'number' || !Number.isFinite(raw.receivedAt)) return undefined
  if (typeof raw.expires !== 'number' || !Number.isFinite(raw.expires)) return undefined
  const relay = raw.relay === undefined ? undefined : pendingRelayOf(raw.relay)
  if (raw.relay !== undefined && relay === undefined) return undefined
  return {
    pairId: raw.pairId,
    source: typeof raw.source === 'string' ? raw.source : '',
    fromUrl: raw.fromUrl,
    peer: {
      id: typeof peer.id === 'string' ? peer.id : '',
      name: peer.name,
      team: peer.team,
      fp8: peer.fp8,
      fingerprint: peer.fingerprint,
    },
    ops,
    receivedAt: raw.receivedAt,
    expires: raw.expires,
    ...(relay !== undefined ? { relay } : {}),
  }
}

/** A grant this host holds as the relay: from one host it is paired with to another. */
export interface HeldRelayGrant {
  readonly id: string
  /** The grant back, approved with it. */
  readonly reverseId?: string
  readonly sourcePairId: string
  readonly targetPairId: string
  /** Both pairings still stand as they did when the owner approved it. */
  readonly standing: boolean
  readonly terms: PendingRelayGrant
}

/** The grants not revoked that this host holds as the relay, read for display; undefined when any of them cannot be read. */
export function heldRelayGrantsOf(raw: unknown): readonly HeldRelayGrant[] | undefined {
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.grants)) return undefined
  const held: HeldRelayGrant[] = []
  for (const row of raw.grants) {
    if (!isRecord(row)) return undefined
    if (row.role !== 'relay' || row.state === 'revoked') continue
    const cell = [row.id, String(row.generation), row.scope, row.notBefore, row.expiresAt]
    if (!grantCell(cell) || !GRANT_ID_RE.test(cell[0]) || typeof row.sourcePairId !== 'string' || typeof row.targetPairId !== 'string') return undefined
    held.push({ id: cell[0], ...(typeof row.reverseId === 'string' ? { reverseId: row.reverseId } : {}), sourcePairId: row.sourcePairId, targetPairId: row.targetPairId,
      standing: row.state === 'active', terms: termsOf(cell) })
  }
  return held
}

/** Validate one persisted paired-peer row; malformed rows return undefined and are never rendered. */
export function pairedHostOf(raw: unknown): PairedHostRow | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.id !== 'string' || !PAIR_ID_RE.test(raw.id)) return undefined
  if (!nonEmptyText(raw.name) || !nonEmptyText(raw.team)) return undefined
  if (!safeHttpUrl(raw.baseUrl)) return undefined
  if (typeof raw.fingerprint !== 'string' || !FP8_RE.test(raw.fingerprint)) return undefined
  if (typeof raw.pairedAt !== 'string' || Number.isNaN(Date.parse(raw.pairedAt))) return undefined
  if (raw.revokedAt !== null && (typeof raw.revokedAt !== 'string' || Number.isNaN(Date.parse(raw.revokedAt)))) return undefined
  const applied = isRecord(raw.appliedNetwork) ? raw.appliedNetwork : undefined
  const hasAppliedNetwork = applied !== undefined && (
    (Array.isArray(applied.addedPeers) && applied.addedPeers.length > 0)
    || (Array.isArray(applied.addedAudiences) && applied.addedAudiences.length > 0)
    || (Array.isArray(applied.claimByPeerChanges) && applied.claimByPeerChanges.length > 0)
  )
  return {
    id: raw.id,
    name: raw.name,
    team: raw.team,
    baseUrl: raw.baseUrl,
    fingerprint: raw.fingerprint,
    pairedAt: raw.pairedAt,
    revokedAt: raw.revokedAt,
    hasAppliedNetwork,
  }
}

/** Validate the `GET /__dsh_a2a/pair` snapshot; fails closed (`undefined`) if required structure is invalid. */
export function hostPairStateOf(raw: unknown): HostPairState | undefined {
  if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.own) || !isRecord(raw.paired)) return undefined
  const own = raw.own
  if (!nonEmptyText(own.hostId) || !nonEmptyText(own.team)) return undefined
  if (typeof own.fp8 !== 'string' || !FP8_RE.test(own.fp8)) return undefined
  if (typeof own.fingerprint !== 'string' || !FP64_RE.test(own.fingerprint)) return undefined
  const addresses = Array.isArray(own.addresses) ? own.addresses.filter(safeHttpUrl) : []
  const pending = Array.isArray(raw.pending)
    ? raw.pending.map(pendingHostPairOf).filter((row): row is PendingHostPairRow => row !== undefined)
    : []
  let paired: HostPairState['paired']
  if (raw.paired.ok === true && Array.isArray(raw.paired.peers)) {
    paired = { ok: true, peers: raw.paired.peers.map(pairedHostOf).filter((row): row is PairedHostRow => row !== undefined) }
  } else {
    paired = { ok: false, code: typeof raw.paired.code === 'string' ? raw.paired.code : 'unreadable' }
  }
  return {
    own: { hostId: own.hostId, team: own.team, fp8: own.fp8, fingerprint: own.fingerprint, addresses },
    autoAdmit: raw.autoAdmit === true,
    canLinkCheck: raw.canLinkCheck === true,
    pending,
    paired,
  }
}

export interface SafeInviteSummary {
  readonly v?: number
  readonly fingerprint?: string
  readonly addresses: readonly string[]
  readonly expiresAt?: string
}

/** Full `parseInviteInput`-compatible payload held strictly in memory for clipboard handoff (never rendered in DOM). */
export interface IssuedHostInvite {
  readonly v: number
  readonly nonce: string
  readonly fingerprint: string
  readonly addresses: readonly string[]
  readonly expires: number
}

/**
 * Strict field allowlist for invite metadata rendered in the DOM: never copies or renders
 * one-time pairing `nonce`, `code`, `apiKey`, `secret`, `token`, `privateKey`, or arbitrary extra fields.
 */
export function safeInviteSummaryOf(raw: unknown): SafeInviteSummary | undefined {
  if (!isRecord(raw)) return undefined
  const v = typeof raw.v === 'number' && Number.isInteger(raw.v) && raw.v > 0 ? raw.v : undefined
  const fingerprint = typeof raw.fingerprint === 'string' && FP64_RE.test(raw.fingerprint) ? raw.fingerprint : undefined
  const addresses = Array.isArray(raw.addresses) ? raw.addresses.filter(safeHttpUrl) : []
  const expiresAt = typeof raw.expires === 'number' && Number.isFinite(raw.expires) ? new Date(raw.expires).toISOString() : undefined
  return {
    ...(v !== undefined ? { v } : {}),
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    addresses,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }
}

/**
 * Strict allowlist parser for the full one-time invite handed off via clipboard (`src/faces/pair.ts` `parseInviteInput`).
 * Drops all extraneous/secret keys (`apiKey`, `code`, `secret`, `token`, `privateKey`, etc.) and fails closed if `nonce`,
 * 64-hex `fingerprint`, or `expires` is missing or malformed.
 */
export function issuedInviteOf(raw: unknown): IssuedHostInvite | undefined {
  if (!isRecord(raw)) return undefined
  // The one version the host reads (src/faces/pair.ts INVITE_VERSION).
  if (raw.v !== 1) return undefined
  if (typeof raw.nonce !== 'string' || raw.nonce.trim() === '' || raw.nonce.length > 128) return undefined
  if (typeof raw.fingerprint !== 'string' || !FP64_RE.test(raw.fingerprint)) return undefined
  if (typeof raw.expires !== 'number' || !Number.isSafeInteger(raw.expires) || raw.expires <= 0) return undefined
  // As the host reads them (src/faces/pair.ts normalizeAddresses): one entry it cannot take makes the whole invite unreadable.
  if (!Array.isArray(raw.addresses) || !raw.addresses.every(address => safeHttpUrl(address) && address.length <= INVITE_ADDRESS_CHARS_MAX)) return undefined
  const addresses = [...new Set(raw.addresses as string[])]
  if (addresses.length === 0 || addresses.length > INVITE_ADDRESSES_MAX) return undefined
  return {
    v: raw.v,
    nonce: raw.nonce,
    fingerprint: raw.fingerprint,
    addresses,
    expires: raw.expires,
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function optionOf(value: string, text: string): HTMLOptionElement {
  const option = el('option', undefined, text)
  option.value = value
  return option
}

function formatOp(op: HostPairOp): string {
  const parts = Object.entries(op.params).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
  return parts.length > 0 ? `${op.op}(${parts.join(', ')})` : op.op
}

function formatRefusal(status: number, body: Json): string {
  if (status === 401 || status === 403) {
    const detail = typeof body.error === 'string' && body.error.trim() !== '' ? `（${body.error.trim()}）` : ''
    const next = typeof body.next === 'string' && body.next.trim() !== '' ? ` · 下一步：${body.next.trim()}` : ''
    return `需要你在这台节点的浏览器里以属主身份登录后操作${detail}${next}`
  }
  const error = typeof body.error === 'string' && body.error.trim() !== '' ? body.error.trim() : `HTTP ${String(status)}`
  const next = typeof body.next === 'string' && body.next.trim() !== '' ? ` · 下一步：${body.next.trim()}` : ''
  return `${error}${next}`
}

const took = (answer: Answer): boolean => answer.status >= 200 && answer.status < 300 && answer.body.ok === true

function formatLinkCheck(raw: unknown): string {
  if (!isRecord(raw)) return '体检结果未知'
  const out = isRecord(raw.outbound) ? raw.outbound : undefined
  const inb = isRecord(raw.inbound) ? raw.inbound : undefined
  const side = (label: string, row: Json | undefined): string => {
    if (row === undefined) return `${label}: unknown`
    const st = typeof row.status === 'string' ? row.status : 'unknown'
    const reason = typeof row.reason === 'string' && row.reason !== '' ? `(${row.reason})` : ''
    // #1477 3b-5 §10: a leg that went through a relay is the relay's report of it (slice 5c).
    const relayed = row.via === 'relay' ? '（经中继转述）' : ''
    return `${label}: ${st}${reason}${relayed}`
  }
  return `${raw.ok === true ? '双向通过' : '双向未完全通过'} · ${side('出站', out)} · ${side('入站', inb)}`
}

export function createHostPairingsPanel(deps: HostPairingsDeps): HostPairingsPanel {
  const root = el('section', 'wb-led-group wb-host-pairings')
  root.dataset.group = 'host-pairings'
  const head = el('div', 'wb-led-group-head')
  head.append(el('span', undefined, '跨主机配对（#838）'))
  const hint = el('div', 'wb-sa-hint', '仅本机浏览器属主可生成一次性邀请码、确认待处理提议或解除/吊销已配对主机；请先核对完整 64 位公钥指纹再确认。')
  const ownBox = el('div', 'wb-host-pair-own')
  const switchBox = el('div', 'wb-host-pair-actions')
  const inviteBar = el('div', 'wb-host-pair-invite-bar')
  const inviteBtn = el('button', 'wb-btn', '生成一次性邀请码')
  inviteBtn.type = 'button'
  const copyInviteBtn = el('button', 'wb-btn', '复制完整邀请给对端')
  copyInviteBtn.type = 'button'
  copyInviteBtn.hidden = true
  const inviteOut = el('pre', 'wb-host-pair-invite-out')
  inviteOut.hidden = true
  inviteBar.append(inviteBtn, copyInviteBtn)
  // #1477 3b-5 slice 4: propose to a peer with the invite its owner gave, directly or through a relay this host is paired with.
  const proposeSection = el('div', 'wb-host-pair-propose')
  const inviteInput = el('input', 'wb-sa-input wb-host-pair-invite-input')
  inviteInput.type = 'password'
  inviteInput.autocomplete = 'one-time-code'
  inviteInput.setAttribute('aria-label', '对端一次性邀请')
  inviteInput.placeholder = '粘贴对端属主给的一次性邀请（整段；读取后从输入框清掉，不显示在页面上）'
  inviteInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); readInviteBtn.click() } })
  const readInviteBtn = el('button', 'wb-btn', '读取对端邀请')
  readInviteBtn.type = 'button'
  const peerInviteLine = el('div', 'wb-host-pair-meta wb-host-pair-propose-invite')
  const routeSelect = el('select', 'wb-sa-select wb-host-pair-route')
  routeSelect.setAttribute('aria-label', '配对路线')
  const offerBox = el('div', 'wb-host-pair-propose-offer')
  const relayFields = el('div', 'wb-host-pair-propose-relay')
  const proposeBasis = el('select', 'wb-sa-select wb-host-pair-basis')
  proposeBasis.setAttribute('aria-label', '邀请核对依据')
  proposeBasis.append(optionOf('peer-host-ui', '邀请是在对端本机界面上拿到的'), optionOf('offline', '邀请是线下从对端属主拿到的'))
  const proposeNote = el('input', 'wb-sa-input wb-host-pair-note')
  proposeNote.setAttribute('aria-label', '依据细节')
  proposeNote.placeholder = '依据细节（可选，如在对端本机界面、何时；不写邀请码）'
  proposeNote.maxLength = 200
  relayFields.append(proposeBasis, proposeNote)
  const proposeBtn = el('button', 'wb-btn wb-btn-primary', '提出配对')
  proposeBtn.type = 'button'
  proposeSection.append(el('div', 'wb-host-pair-subhead', '向对端提出配对'), inviteInput, readInviteBtn, peerInviteLine, routeSelect, offerBox, relayFields, proposeBtn)
  const pendingSection = el('div', 'wb-host-pair-pending')
  const pairedSection = el('div', 'wb-host-pair-paired')
  // #1477: this host as the relay of two others it is paired with.
  const relaySection = el('details', 'wb-host-pair-relays')
  relaySection.hidden = true
  const relayHead = el('summary', 'wb-host-pair-subhead')
  const relayList = el('div', 'wb-host-pair-paired')
  const relayForm = el('div', 'wb-host-pair-actions')
  const [relayOne, relayOther] = ['一台', '另一台'].map(label => {
    const side = el('select', 'wb-sa-select')
    side.setAttribute('aria-label', `转发的${label}`)
    return side
  }) as [HTMLSelectElement, HTMLSelectElement]
  const relayDays = el('input', 'wb-sa-input wb-host-pair-days')
  relayDays.type = 'number'
  relayDays.min = '1'
  relayDays.max = String(RELAY_DAYS_MAX)
  relayDays.value = '365'
  relayDays.setAttribute('aria-label', '有效天数')
  const approveBtn = el('button', 'wb-btn wb-btn-primary', '批准互通')
  approveBtn.type = 'button'
  relayForm.append(relayOne, relayOther, relayDays, el('span', undefined, '天'), approveBtn)
  relaySection.append(relayHead,
    el('div', 'wb-sa-hint', '两台主机互相连不上、又都与本机配对时，在这里批准，请求就由本机转发。批准后两台再配对：一台生成邀请码，另一台提出时选「经中继」。到期就停。'),
    relayList, relayForm)
  const statusLine = el('div', 'wb-sa-status')
  /** What the last action came to; `wrong`: it did not happen, or what was filled in will not do, `at` where. */
  const say = (text: string, wrong = false, at?: HTMLElement): void => {
    statusLine.setAttribute('role', wrong ? 'alert' : 'status')
    statusLine.textContent = text
    at?.focus()
  }
  say('')
  root.append(head, hint, ownBox, switchBox, inviteBar, inviteOut, proposeSection, pendingSection, pairedSection, relaySection, statusLine)

  const now = deps.now ?? (() => Date.now())

  let waitingCount = 0
  let busy = false
  // A relay's offers asked for while another action was in flight: read once it ends, for the route and invite then.
  let offersAgain = false
  // The relay refused a proposal under the offer shown (no-offer): the next read shows what the relay offers now.
  let offerChanged = false
  // Held strictly in closure memory (never written to DOM) so the initiator can copy the full invite
  // (including `nonce` for peer `propose`) without leaking credentials into DOM text/HTML, and so duplicate
  // live invites cannot be minted while one is still active.
  let activeInvite: IssuedHostInvite | undefined

  function syncInviteControls(): void {
    const alive = activeInvite !== undefined && activeInvite.expires > now()
    if (!alive && activeInvite !== undefined) {
      activeInvite = undefined
      inviteOut.hidden = true
      inviteOut.textContent = ''
    }
    inviteBtn.disabled = alive
    copyInviteBtn.hidden = !alive
  }

  /** Send one action, to `/__dsh_a2a/pair` unless it brings its own way, and show its answer, taken as `options` say. */
  async function runAction(action: Json | (() => Promise<Answer>), onOk: (body: Json) => void, options: ActionOptions = {}): Promise<void> {
    if (busy) return
    busy = true
    say(SUBMITTING)
    // Asked for what the owner has left since: nothing of the answer shows, and only the line saying the action runs gives way.
    const left = (): boolean => {
      if (options.stale?.() !== true) return false
      if (statusLine.textContent === SUBMITTING) say(STALE_ANSWER)
      return true
    }
    try {
      const res = await (typeof action === 'function' ? action() : deps.act(action))
      if (left()) return
      if (took(res)) {
        onOk(res.body)
        if (options.refreshAfter !== false) await refresh()
      } else {
        say(formatRefusal(res.status, res.body), true)
        options.refused?.(res.body)
        if (options.refreshAfter === 'always') await refresh()
      }
    } catch (error) {
      if (!left()) say(`请求失败：${error instanceof Error ? error.message : String(error)}`, true)
      if (options.refreshAfter === 'always') await refresh()
    } finally {
      busy = false
      if (offersAgain) { offersAgain = false; readOffer() }
    }
  }

  inviteBtn.addEventListener('click', () => {
    syncInviteControls()
    if (activeInvite !== undefined && activeInvite.expires > now()) {
      say(`当前已有有效一次性邀请（有效期至 ${new Date(activeInvite.expires).toISOString()}），请点击「复制完整邀请给对端」交付或待其过期后再签发。`)
      return
    }
    void runAction({ action: 'invite' }, body => {
      const issued = issuedInviteOf(body.invite)
      const summary = safeInviteSummaryOf(body.invite)
      if (issued !== undefined && summary !== undefined && issued.expires > now()) {
        activeInvite = issued
        const lines: string[] = ['一次性邀请已签发（nonce 与凭据不在页面 DOM 渲染，请点击「复制完整邀请给对端」后通过受控渠道发给对端发起 propose）。']
        if (summary.v !== undefined) lines.push(`版本：v${String(summary.v)}`)
        if (summary.fingerprint !== undefined) lines.push(`本机指纹：${summary.fingerprint}`)
        if (summary.addresses.length > 0) lines.push(`可连接地址：${summary.addresses.join(', ')}`)
        if (summary.expiresAt !== undefined) lines.push(`有效期至：${summary.expiresAt}`)
        inviteOut.hidden = false
        inviteOut.textContent = lines.join('\n')
        say(summary.expiresAt !== undefined
          ? `已签发一次性邀请（有效期至 ${summary.expiresAt}），请点击复制交给对端`
          : '已签发一次性邀请，请点击复制交给对端')
      } else {
        activeInvite = undefined
        inviteOut.hidden = true
        inviteOut.textContent = ''
        say('宿主返回的邀请缺少必要字段（如 nonce 或有效过期时间），未启用复制', true)
      }
      syncInviteControls()
    }, { refreshAfter: false })
  })

  copyInviteBtn.addEventListener('click', () => {
    syncInviteControls()
    if (activeInvite === undefined) {
      say('当前一次性邀请已过期或不可用，请重新生成。', true)
      return
    }
    void deps.copy(JSON.stringify(activeInvite)).then(done => {
      say(done ? '已复制整段一次性邀请，请发给对端用来提出配对。' : '没有复制成：浏览器不允许写剪贴板', !done)
    })
  })

  // The peer's invite, held in closure memory only (its nonce is a one-time credential) until a proposal with it is made.
  let peerInvite: IssuedHostInvite | undefined
  // The relay and invite the shown offer was read for: through a relay, the owner proposes having seen the offer (§8).
  let shownOffer: { readonly relayPairId: string; readonly offer: RelayOfferView } | undefined

  function forgetPeerInvite(): void {
    peerInvite = undefined
    shownOffer = undefined
    peerInviteLine.textContent = ''
    offerBox.replaceChildren()
    proposeNote.value = ''
  }

  function syncPropose(): void {
    if (peerInvite !== undefined && peerInvite.expires <= now()) {
      forgetPeerInvite()
      peerInviteLine.textContent = '对端邀请已过期，请对端属主重新签发'
    }
    // Every new invite goes through forgetPeerInvite, which drops the offer shown with the last one.
    if (shownOffer !== undefined && shownOffer.relayPairId !== routeSelect.value) {
      shownOffer = undefined
      offerBox.replaceChildren()
    }
    relayFields.hidden = routeSelect.value === ''
  }

  /** The routes this host can propose by: directly, or through each pairing in force (the host refuses one not reviewed). */
  function renderRoutes(state: HostPairState): void {
    const chosen = routeSelect.value
    const relays = state.paired.ok ? state.paired.peers.filter(peer => peer.revokedAt === null) : []
    routeSelect.replaceChildren(optionOf('', '直连（邀请里的地址）'), ...relays.map(peer => optionOf(peer.id, `经中继 ${peer.name}（${peer.id}）`)))
    routeSelect.value = relays.some(peer => peer.id === chosen) ? chosen : ''
    syncPropose()
  }

  /** Through a relay: what it offers for this host and the invite's host, and the peer's card read through it. */
  function readOffer(): void {
    const invite = peerInvite, relayPairId = routeSelect.value
    if (invite === undefined || relayPairId === '') return
    if (busy) { offersAgain = true; return }
    const changed = offerChanged
    offerChanged = false
    void runAction({ action: 'relay-offers', invite, relayPairId }, body => {
      const view = relayOffersOf(body)
      const first = view?.offers[0]
      // What the page says of the card and the address, it checks itself against the invite.
      if (view === undefined || first === undefined || view.relayPairId !== relayPairId || view.peer.fingerprint !== invite.fingerprint || !invite.addresses.includes(first.targetUrl)) {
        say('中继的要约格式异常，未显示', true)
        return
      }
      shownOffer = { relayPairId, offer: first }
      offerBox.replaceChildren(
        el('div', 'wb-host-pair-offer', `中继配对：${relayPairId} · 本机到对端：${grantText(first.grant)} · 对端到本机：${grantText(first.back)} · 中继认得的本机地址：${first.sourceUrl} · 对端地址：${first.targetUrl}`),
        el('div', 'wb-host-pair-meta', `对端名片（经中继读到，公钥指纹与邀请相符）：${view.peer.name.trim() === '' ? '（未命名）' : clip(view.peer.name)}（${view.peer.team.trim() === '' ? '—' : clip(view.peer.team)}）`),
        ...(view.offers.length > 1 ? [el('div', 'wb-sa-hint', `中继给了 ${String(view.offers.length)} 条要约，提出时用上面这一条`)] : []),
      )
      say(changed ? OFFER_CHANGED : OFFER_READ)
      // Asked for another route or invite meanwhile: neither this answer nor a refusal shows; the relay chosen since is read
      // when this action ends.
    }, { refreshAfter: false, stale: () => peerInvite !== invite || routeSelect.value !== relayPairId })
  }

  readInviteBtn.addEventListener('click', () => {
    const text = inviteInput.value.trim()
    inviteInput.value = ''
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { parsed = undefined }
    const invite = issuedInviteOf(parsed)
    if (invite === undefined || invite.expires <= now()) {
      forgetPeerInvite()
      say('读不出对端邀请：请粘贴对端属主给的整段一次性邀请（未过期）', true)
      return
    }
    forgetPeerInvite()
    peerInvite = invite
    peerInviteLine.textContent = `对端邀请：指纹 ${invite.fingerprint} · 地址 ${invite.addresses.join(', ')} · 有效期至 ${new Date(invite.expires).toISOString()}`
    say('已读取对端邀请（邀请码只留在内存里），选直连或经中继后提出')
    syncPropose()
    readOffer()
  })

  routeSelect.addEventListener('change', () => {
    syncPropose()
    readOffer()
  })

  proposeBtn.addEventListener('click', () => {
    syncPropose()
    const invite = peerInvite, relayPairId = routeSelect.value
    if (invite === undefined) {
      say('请先粘贴并读取对端的一次性邀请', true, inviteInput)
      return
    }
    const pairIdOf = (body: Json): string => typeof body.pairId === 'string' ? body.pairId : ''
    if (relayPairId === '') {
      void runAction({ action: 'propose', invite }, body => {
        forgetPeerInvite()
        say(`已向对端提出配对 ${pairIdOf(body)}（立即生效）`)
      })
      return
    }
    if (shownOffer === undefined) {
      say('请先读到这条中继的要约，核对后再提出', true)
      return
    }
    const note = proposeNote.value.trim()
    // A refusal keeps the invite: proposing again sends the same proposal through the same grant (§6).
    void runAction({ action: 'propose', invite, relayPairId, grantId: shownOffer.offer.grantId, generation: Number(shownOffer.offer.grant.generation),
      reverseId: shownOffer.offer.reverseId, reverseGeneration: Number(shownOffer.offer.back.generation), basis: proposeBasis.value, ...(note !== '' ? { note } : {}) }, body => {
      forgetPeerInvite()
      say(`已经中继提出配对 ${pairIdOf(body)}：${body.peerState === 'paired' ? '对端已接受' : '对端待接受'}`)
    }, {
      // The relay's owner changed the offer since it was shown (§6): it is read again once this action ends, for the owner
      // to look at before proposing again, if the owner is still on this route and invite. Any other refusal, kept-grant
      // among them, keeps the offer, and proposing again sends the same proposal.
      refused: body => {
        if (body.code !== 'no-offer' || peerInvite !== invite || routeSelect.value !== relayPairId) return
        shownOffer = undefined
        offerBox.replaceChildren()
        offerChanged = true
        offersAgain = true
      },
    })
  })

  /** The proposal an address leads to, until it was brought into sight, and the first read that can tell of it: one on its way may have begun before it was made. */
  let led: { readonly id: string; readonly from: number } | undefined
  /** How many reads have begun, and which of them is shown: an older one that comes in after it has nothing to say. */
  let reads = 0, shown = 0
  // A proposal that reads as before keeps its card, with what the owner has filled in.
  let pendingCards = new Map<string, { readonly of: string; readonly card: HTMLElement }>()
  function renderPending(state: HostPairState): void {
    const before = pendingCards, section = inPlace(pendingSection), place = (node: HTMLElement): void => { section.place(pendingSection, node) }
    pendingCards = new Map()
    place(el('div', 'wb-host-pair-subhead', `待确认配对提议（${String(state.pending.length)}）`))
    if (state.pending.length === 0) place(el('div', 'wb-sa-empty', '当前无待确认的跨主机配对提议。'))
    for (const item of state.pending) {
      const known = before.get(item.pairId), of = JSON.stringify([item, state.canLinkCheck])
      if (known?.of === of) { pendingCards.set(item.pairId, known); place(known.card); continue }
      const card = el('div', 'wb-host-pair-card')
      pendingCards.set(item.pairId, { of, card })
      card.dataset.pairId = item.pairId
      card.append(
        el('div', 'wb-host-pair-title', `${item.peer.name} (${item.peer.team}@${item.peer.fp8}) · ${item.pairId}`),
        el('div', 'wb-host-pair-meta', `来源地址：${item.fromUrl}`),
        // #1477 3b-5 §7.1: through a relay the owner types the full fingerprint read on the peer itself, so the page does not show it.
        ...(item.relay === undefined ? [el('div', 'wb-host-pair-fp', `完整指纹：${item.peer.fingerprint}`)] : []),
        el('div', 'wb-host-pair-ops', `本机变更：${item.ops.length > 0 ? item.ops.map(formatOp).join(' ; ') : '无'}`),
        el('div', 'wb-host-pair-exp', `过期时间：${new Date(item.expires).toISOString()}`),
      )
      const actions = el('div', 'wb-host-pair-actions')
      // #1477 3b-5 §7.1: through a relay, the owner reads A's full fingerprint and address on A's own interface or offline and
      // gives them here; the page never fills them in from the proposal.
      let relayedAccept: (() => Json | undefined) | undefined // undefined: something is missing, and that was said
      if (item.relay !== undefined) {
        const relay = item.relay
        const origin = new URL(item.fromUrl).origin
        card.append(
          el('div', 'wb-sa-warn wb-host-pair-relay', '经中继，须独立核对指纹和地址'),
          el('div', 'wb-host-pair-offer', `中继配对：${relay.pairId} · 对端到本机：${grantText(relay.grant)} · 本机到对端：${grantText(relay.back)} · 中继认得的对端地址：${relay.sourceUrl}`),
        )
        const basis = el('select', 'wb-sa-select wb-host-pair-basis')
        basis.setAttribute('aria-label', '中继核对依据')
        basis.append(optionOf('peer-host-ui', '在对端本机界面核对'), optionOf('offline', '线下与对端属主核对'))
        const fingerprint = el('input', 'wb-sa-input wb-host-pair-fp-input')
        fingerprint.setAttribute('aria-label', '对端完整 64 位指纹')
        fingerprint.placeholder = '对端完整指纹（64 位十六进制，从对端本机或线下得到）'
        const addressLabel = el('label', 'wb-host-pair-address')
        const address = document.createElement('input')
        address.type = 'checkbox'
        addressLabel.append(address, document.createTextNode(`已独立核对对端地址：${origin}`))
        const note = el('input', 'wb-sa-input wb-host-pair-note')
        note.setAttribute('aria-label', '核对依据细节')
        note.placeholder = '依据细节（可选，如在对端本机界面、何时；不写邀请码）'
        actions.append(basis, fingerprint, addressLabel, note)
        relayedAccept = () => {
          const fp = fingerprint.value.trim().toLowerCase()
          if (!/^[0-9a-f]{64}$/.test(fp)) { say('请填入从对端本机或线下得到的完整 64 位指纹', true, fingerprint); return undefined }
          if (!address.checked) { say('请先独立核对对端地址，再勾选', true, address); return undefined }
          const text = note.value.trim()
          return { action: 'accept', pairId: item.pairId, basis: basis.value, fingerprint: fp, addresses: [origin], ...(text !== '' ? { note: text } : {}) }
        }
      }
      const acceptBtn = el('button', 'wb-btn wb-btn-primary', '同意配对')
      acceptBtn.type = 'button'
      acceptBtn.addEventListener('click', () => {
        const relayed = relayedAccept?.()
        if (relayedAccept !== undefined && relayed === undefined) return
        // A relayed pending item is checked the way any check goes (#1477 3b-5 slice 5c).
        const base: Json = relayed ?? { action: 'accept', pairId: item.pairId }
        const payload: Json = state.canLinkCheck ? { ...base, verifyLink: true } : base
        void runAction(payload, body => {
          const check = body.linkCheck !== undefined ? ` · ${formatLinkCheck(body.linkCheck)}` : ''
          say(`已同意配对 ${item.pairId}（立即生效）${check}`)
        })
      })
      const rejectBtn = el('button', 'wb-btn', '拒绝')
      rejectBtn.type = 'button'
      rejectBtn.addEventListener('click', () => {
        void runAction({ action: 'reject', pairId: item.pairId }, () => {
          say(`已拒绝配对提议 ${item.pairId}`)
        })
      })
      actions.append(acceptBtn, rejectBtn)
      card.append(actions)
      place(card)
    }
    section.settle()
  }

  function renderPaired(state: HostPairState): void {
    pairedSection.replaceChildren()
    if (!state.paired.ok) {
      pairedSection.append(
        el('div', 'wb-host-pair-subhead', '已配对主机'),
        el('div', 'wb-sa-warn', `配对记录文件不可读（${state.paired.code}），已拒绝静默视为空列表；请修复 paired-peers.json 后刷新。`),
      )
      return
    }
    pairedSection.append(el('div', 'wb-host-pair-subhead', `已配对主机（${String(state.paired.peers.length)}）`))
    if (state.paired.peers.length === 0) {
      pairedSection.append(el('div', 'wb-sa-empty', '尚无已配对主机。'))
      return
    }
    for (const peer of state.paired.peers) {
      const card = el('div', 'wb-host-pair-card')
      card.dataset.pairedId = peer.id
      const stateLabel = peer.revokedAt === null ? '已配对' : `已吊销（${peer.revokedAt}）`
      card.append(
        el('div', 'wb-host-pair-title', `${peer.name} (${peer.team}@${peer.fingerprint}) · ${stateLabel}`),
        el('div', 'wb-host-pair-meta', `地址：${peer.baseUrl} · 配对号：${peer.id}`),
      )
      if (peer.revokedAt === null) {
        const actions = el('div', 'wb-host-pair-actions')
        let rollbackBox: HTMLInputElement | undefined
        if (peer.hasAppliedNetwork) {
          const label = el('label', 'wb-host-pair-rollback')
          rollbackBox = document.createElement('input')
          rollbackBox.type = 'checkbox'
          label.append(rollbackBox, document.createTextNode('同时回滚本次配对写入的网络配置'))
          actions.append(label)
        }
        if (state.canLinkCheck) {
          const checkBtn = el('button', 'wb-btn', '双向体检')
          checkBtn.type = 'button'
          checkBtn.addEventListener('click', () => {
            void runAction({ action: 'link-check', id: peer.id }, body => {
              say(`${peer.name}：${formatLinkCheck(body.linkCheck)}`)
            }, { refreshAfter: false })
          })
          actions.append(checkBtn)
        }
        const unpairBtn = el('button', 'wb-btn', '解除配对')
        unpairBtn.type = 'button'
        unpairBtn.addEventListener('click', () => {
          const payload: Json = rollbackBox?.checked === true
            ? { action: 'unpair', id: peer.id, rollbackNetwork: true }
            : { action: 'unpair', id: peer.id }
          void runAction(payload, () => {
            say(`已解除配对 ${peer.id}`)
          })
        })
        const revokeBtn = el('button', 'wb-btn', '吊销')
        revokeBtn.type = 'button'
        revokeBtn.addEventListener('click', () => {
          const payload: Json = rollbackBox?.checked === true
            ? { action: 'revoke', id: peer.id, rollbackNetwork: true }
            : { action: 'revoke', id: peer.id }
          void runAction(payload, () => {
            say(`已吊销配对 ${peer.id}`)
          })
        })
        actions.append(unpairBtn, revokeBtn)
        card.append(actions)
      }
      pairedSection.append(card)
    }
  }

  // As last read: this host's switch is off, so it relays nothing; and the hosts it relays between now, two by two.
  let switchedOff = false
  let relayed = new Set<string>()
  const two = (one: string, other: string): string => [one, other].sort().join(' ')

  /** The switch every host of a relayed pair needs on: this one, the relay, and the peer. */
  function renderSwitch(answer: Answer | undefined): void {
    const network = answer?.body.network
    switchedOff = isRecord(network) && network.originClaimPinnedKeys !== true
    if (deps.settings === undefined || !isRecord(network)) { switchBox.replaceChildren(); return }
    const settings = deps.settings, on = !switchedOff
    const flip = el('button', 'wb-btn', on ? '关闭' : '打开')
    flip.type = 'button'
    flip.addEventListener('click', () => {
      void runAction(() => settings.act({ network: { originClaimPinnedKeys: !on } }), () => {
        say(on ? '已关闭按配对公钥验签：经中继来的请求从现在起会被拒' : '已打开按配对公钥验签（立即生效）')
      })
    })
    switchBox.replaceChildren(el('span', undefined, `按配对公钥验签：${on ? '开' : '关'}（用中继时，中继和两端都要打开）`), flip)
  }

  /** The hosts this one relays between, and the form for two more of those it is paired with. */
  function renderRelays(state: HostPairState, answer: Answer | undefined): void {
    const peers = state.paired.ok ? state.paired.peers : []
    const active = peers.filter(peer => peer.revokedAt === null)
    relaySection.hidden = deps.relayGrants === undefined || active.length < 2
    if (deps.relayGrants === undefined || answer === undefined || relaySection.hidden) return
    const face = deps.relayGrants
    for (const [at, side] of [relayOne, relayOther].entries()) {
      const chosen = side.value
      side.replaceChildren(...active.map(peer => optionOf(peer.id, `${clip(peer.name)}（${peer.baseUrl}）`)))
      side.value = active.some(peer => peer.id === chosen) ? chosen : active[at]!.id
    }
    const held = took(answer) ? heldRelayGrantsOf(answer.body) : undefined
    relayed = new Set()
    if (held === undefined) {
      relayHead.textContent = '给两台主机当中继'
      relayList.replaceChildren(el('div', 'wb-sa-warn', `中继授权读不出来：${took(answer) ? '格式异常' : formatRefusal(answer.status, answer.body)}`))
      return
    }
    const nameOf = (pairId: string): string => clip(peers.find(peer => peer.id === pairId)?.name ?? pairId)
    // A pair is approved at once and shown once, with both ways; a grant approved alone, or whose other way is gone, shows alone.
    const pairs = held.map(grant => [grant, ...held.filter(other => other.id === grant.reverseId)])
      .filter(([grant, back]) => back === undefined || held.indexOf(grant!) < held.indexOf(back))
    relayed = new Set(pairs.filter(pair => pair.length > 1 && pair.every(grant => grant.standing && Date.parse(grant.terms.expiresAt) > now())).map(([grant]) => two(grant!.sourcePairId, grant!.targetPairId)))
    relayHead.textContent = `给两台主机当中继（${String(pairs.length)}）`
    relayList.replaceChildren(...pairs.map(pair => {
      const [{ sourcePairId, targetPairId }] = pair as [HeldRelayGrant, ...HeldRelayGrant[]]
      const both = `${nameOf(sourcePairId)} ${pair.length > 1 ? '↔' : '→'} ${nameOf(targetPairId)}`
      const standing = !pair.every(grant => grant.standing) ? '配对解除或重做过，不再转发'
        : pair.some(grant => Date.parse(grant.terms.expiresAt) <= now()) ? '已到期' : switchedOff ? '本机的验签开关关着，暂不转发' : '生效中'
      const card = el('div', 'wb-host-pair-card')
      const revokeBtn = el('button', 'wb-btn', '撤销')
      revokeBtn.type = 'button'
      revokeBtn.addEventListener('click', () => {
        // Each way is revoked on its own; revoking one again changes nothing, so a failure half way is mended by asking again.
        void runAction(async () => {
          let res = await face.act({ action: 'revoke', id: pair[0]!.id })
          for (const back of pair.slice(1)) if (took(res)) res = await face.act({ action: 'revoke', id: back.id })
          return res
        }, () => { say(`已撤销 ${both}：本机不再转发`) }, { refreshAfter: 'always' })
      })
      const actions = el('div', 'wb-host-pair-actions')
      actions.append(revokeBtn)
      card.append(el('div', 'wb-host-pair-title', `${both} · ${standing}`),
        ...pair.map(grant => el('div', 'wb-host-pair-meta', `${nameOf(grant.sourcePairId)} 到 ${nameOf(grant.targetPairId)}：${grantText(grant.terms)}`)), actions)
      return card
    }))
  }

  approveBtn.addEventListener('click', () => {
    const days = Number(relayDays.value), face = deps.relayGrants
    if (face === undefined) return
    if (relayOne.value === relayOther.value || !(days >= 1 && days <= RELAY_DAYS_MAX)) {
      say(`请选两台不同的主机，天数填 1 到 ${String(RELAY_DAYS_MAX)}`, true, relayOne.value === relayOther.value ? relayOther : relayDays)
      return
    }
    // Approved twice, they would have to be revoked twice before this host stops.
    if (relayed.has(two(relayOne.value, relayOther.value))) {
      say('这两台已经批准过，还没到期；要换期限，先撤销再批准', true)
      return
    }
    const expiresAt = new Date(now() + days * 86_400_000).toISOString()
    void runAction(() => face.act({ action: 'approve-pair', sourcePairId: relayOne.value, targetPairId: relayOther.value, scope: ['direct', 'pair', 'check'], expiresAt }), () => {
      say(`已批准，到 ${expiresAt} 为止。${switchedOff ? '本机的验签开关还关着，先在上面打开；' : ''}接下来在那两台上配对：一台生成邀请码，另一台提出时选「经中继」`)
    }, { refreshAfter: 'always' })
  })

  async function refresh(): Promise<void> {
    const read = ++reads
    try {
      const [res, grants, settings] = await Promise.all([deps.read(), deps.relayGrants?.read(), deps.settings?.read()])
      if (read < shown) return
      shown = read
      if (!took(res)) {
        waitingCount = 0
        ownBox.replaceChildren()
        switchBox.replaceChildren()
        relaySection.hidden = true
        pendingSection.replaceChildren()
        pairedSection.replaceChildren()
        say(formatRefusal(res.status, res.body), true)
        return
      }
      const state = hostPairStateOf(res.body)
      if (state === undefined) {
        waitingCount = 0
        say('宿主的配对状态格式异常，未渲染。', true)
        return
      }
      waitingCount = state.pending.length
      ownBox.replaceChildren(
        el('div', 'wb-host-pair-own-id', `本机身份：${state.own.hostId} · 指纹：${state.own.fingerprint}`),
        el('div', 'wb-host-pair-own-addr', `已确认地址：${state.own.addresses.length > 0 ? state.own.addresses.join(', ') : '（无）'} · 自动准入：${state.autoAdmit ? '开' : '关'}`),
      )
      renderPending(state)
      if (led !== undefined && read >= led.from) {
        const card = pendingCards.get(led.id)?.card
        led = undefined
        if (card === undefined) say('没有这个配对提议了：已经处理过，或者过期了。', true); else bringIntoSight(card)
      }
      renderPaired(state)
      renderRoutes(state)
      renderSwitch(settings)
      renderRelays(state, grants)
      syncInviteControls()
    } catch (error) {
      if (read < shown) return
      waitingCount = 0
      say(`读取配对状态失败：${error instanceof Error ? error.message : String(error)}`, true)
    } finally {
      deps.onChange?.()
    }
  }

  return { root, refresh, waiting: () => waitingCount, focus: pairId => { led = { id: pairId, from: reads + 1 }; void refresh() } }
}
