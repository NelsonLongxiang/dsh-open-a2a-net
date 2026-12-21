/**
 * #838 Slice 2a, first piece: the paired blueprint object — one signed proposal that names two hosts and the network change each
 * of them would make, so two owners can each agree to their own half (the later slices).
 *
 * This is the OBJECT only. It reads no file, makes no request, writes no configuration and opens no route. Nothing here is a
 * pairing record (that is #952 P1, a long-lived trust record): a paired blueprint is one short-lived proposal.
 *
 * What `verifyPairBlueprint` proves: the object is whole (no field changed since signing), self-consistent (each host's id
 * carries the fingerprint of its own key), unexpired, and signed by one of the two hosts it names. What it does NOT prove: that
 * either key belongs to the host the reader means. A key here is checked against an 8-hex fingerprint only, which is far too
 * short to be an identity. Trust comes from the first-contact step that pins the other host's key from a card fetched from it
 * (a later slice); until then a verified object is a well-formed claim, never an authorisation, and nothing may act on it.
 *
 * Each half is then an ordinary `targetHost` blueprint for the host it names: the executor still checks every parameter, the
 * owner still confirms, and the other host's half is never run here.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pair-blueprint
 */
import { createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto'
import { canvasOwnerFingerprint } from './canvas-id.ts'
import { encodePublicKey } from './card.ts'
import { blueprintHttpUrl, BLUEPRINT_OPS_MAX } from './superagent/host/staffing.ts'

export const PAIR_VERSION = 1
/** A paired blueprint lives at most this long (the invite it will travel with expires in 15 minutes). */
export const PAIR_TTL_MAX_MS = 15 * 60_000
/** How far ahead of this host's clock a signing time may be. */
export const PAIR_SKEW_MS = 5 * 60_000
/** The largest wire form read (UTF-8 bytes). */
export const PAIR_WIRE_MAX = 32 * 1024

/** The only operations a pair may carry: this host's network lists, one entry at a time. Anything else is refused. */
export const PAIR_OPS = ['network.peer.add', 'network.peer.remove', 'network.originClaimByPeer.set', 'network.audience.add', 'network.audience.remove'] as const
export type PairOp = typeof PAIR_OPS[number]
export interface PairOpInput { readonly op: PairOp; readonly params: Readonly<Record<string, string>> }
/** A host as a blueprint's `targetHost` names it (`<team>@<fp8>`), with the public key the fingerprint is taken from. */
export interface PairHost { readonly id: string; readonly publicKey: string }

export interface PairBlueprint {
  readonly v: typeof PAIR_VERSION
  readonly pairId: string
  readonly issuedAt: number
  readonly expires: number
  /** Exactly two, in a fixed order; `ops[i]` is the half for `hosts[i]`. */
  readonly hosts: readonly [PairHost, PairHost]
  readonly ops: readonly [readonly PairOpInput[], readonly PairOpInput[]]
  /** Index into `hosts` of the host whose node key signed. */
  readonly signer: 0 | 1
}
export type SignedPairBlueprint = PairBlueprint & { readonly signature: string }

export type PairRefusal = 'malformed' | 'version' | 'too-large' | 'ttl' | 'expired' | 'not-yet' | 'host' | 'key' | 'ops' | 'signer' | 'signature' | 'own-host' | 'own-key'
export type PairVerification = { readonly ok: true; readonly blueprint: SignedPairBlueprint } | { readonly ok: false; readonly reason: PairRefusal; readonly detail: string }

const PAIR_ID = /^pair_[0-9a-f]{16}$/
const HOST_ID = /^([A-Za-z0-9._-]{1,64})@([0-9a-f]{8})$/
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const refuse = (reason: PairRefusal, detail: string): PairVerification => ({ ok: false, reason, detail })

/** Deterministic JSON: object keys sorted, so the signed bytes do not depend on how a sender ordered its fields. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (isObject(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  return JSON.stringify(value)
}
/** The signed bytes: a domain tag first, so a signature made for a pair is never valid as anything else. */
function payload(b: PairBlueprint): string {
  return 'a2a-pair-blueprint/' + String(PAIR_VERSION) + '\n' + canonical({ pairId: b.pairId, issuedAt: b.issuedAt, expires: b.expires, hosts: b.hosts, ops: b.ops, signer: b.signer })
}

/** The ed25519 key a base64 SPKI string holds, or undefined. */
function keyOf(publicKey: string): KeyObject | undefined {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ed25519' ? key : undefined
  } catch { return undefined }
}

/** Why one half's operations are not acceptable, or undefined. Parameters are checked again by the executor when the half runs. */
function opsRefusal(half: unknown): string | undefined {
  if (!Array.isArray(half) || half.length === 0) return 'each host needs at least one operation'
  if (half.length > BLUEPRINT_OPS_MAX) return 'more than ' + String(BLUEPRINT_OPS_MAX) + ' operations for one host'
  for (const entry of half) {
    if (!isObject(entry) || typeof entry.op !== 'string' || !isObject(entry.params)) return 'an operation is not { op, params }'
    if (Object.keys(entry).some(key => key !== 'op' && key !== 'params')) return 'an operation carries a field other than op and params'
    if (!(PAIR_OPS as readonly string[]).includes(entry.op)) return 'operation ' + entry.op.slice(0, 40) + ' is not one a pair may carry'
    const params = entry.params
    const keys = Object.keys(params).sort().join(',')
    if (entry.op === 'network.originClaimByPeer.set') {
      if (keys !== 'peer,url') return 'network.originClaimByPeer.set takes peer and url only'
      if (!blueprintHttpUrl(params.peer) || (params.url !== '' && !blueprintHttpUrl(params.url))) return 'network.originClaimByPeer.set needs http(s) URLs without credentials'
    } else {
      if (keys !== 'url') return entry.op + ' takes url only'
      if (!blueprintHttpUrl(params.url)) return entry.op + ' needs an http(s) URL without credentials'
    }
  }
  return undefined
}

/** A host entry's shape, and that its id carries the fingerprint of its own key. */
function hostRefusal(host: unknown): { reason: 'host' | 'key'; detail: string } | undefined {
  if (!isObject(host) || typeof host.id !== 'string' || typeof host.publicKey !== 'string' || Object.keys(host).length !== 2) return { reason: 'host', detail: 'a host is { id, publicKey }' }
  const match = HOST_ID.exec(host.id)
  if (match === null) return { reason: 'host', detail: 'a host id is <team>@<8 hex>' }
  if (keyOf(host.publicKey) === undefined) return { reason: 'key', detail: 'a host key is not an ed25519 public key' }
  if (canvasOwnerFingerprint(host.publicKey) !== match[2]) return { reason: 'key', detail: 'a host id does not carry the fingerprint of its key' }
  return undefined
}

/**
 * Sign a paired blueprint with one of the two hosts' node keys.
 * @param fields what is proposed; `issuedAt` and `expires` are epoch milliseconds
 * @param privateKey the signing host's ed25519 node key; it must be the key `hosts[signer]` names
 * @param options as for `verifyPairBlueprint`: `emptyHalves` for a pairing proposed through a relay
 * @returns the signed object, or why it cannot be made (the same refusals verification gives)
 */
export function signPairBlueprint(fields: PairBlueprint, privateKey: KeyObject, options: { readonly emptyHalves?: boolean } = {}): SignedPairBlueprint | { readonly ok: false; readonly reason: PairRefusal; readonly detail: string } {
  const own = encodePublicKey(createPublicKey(privateKey))
  if (fields.hosts[fields.signer]?.publicKey !== own) return { ok: false, reason: 'signer', detail: 'the signing key is not the key of hosts[signer]' }
  const signature = edSign(null, Buffer.from(payload(fields), 'utf8'), privateKey).toString('base64')
  const signed: SignedPairBlueprint = { ...fields, signature }
  const checked = verifyPairBlueprint(JSON.parse(JSON.stringify(signed)) as unknown, fields.issuedAt, options)
  return checked.ok ? signed : checked
}

/**
 * Read a paired blueprint from outside. Pure: no I/O. Anything unexpected is a refusal with a short code, never a throw.
 * @param input the object, or its JSON text
 * @param now the reader's clock, epoch milliseconds
 * @param options `emptyHalves`: both halves carry no operation, as in a pairing proposed through a relay (3b-5 §9). Only
 *   the relayed branch sets it; it is never read off the blueprint. By default each half carries at least one.
 */
export function verifyPairBlueprint(input: unknown, now: number, options: { readonly emptyHalves?: boolean } = {}): PairVerification {
  let value = input
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > PAIR_WIRE_MAX) return refuse('too-large', 'over ' + String(PAIR_WIRE_MAX) + ' bytes')
    try { value = JSON.parse(input) as unknown } catch { return refuse('malformed', 'not JSON') }
  }
  if (!isObject(value)) return refuse('malformed', 'not an object')
  if (value.v !== PAIR_VERSION) return refuse('version', 'this reader takes version ' + String(PAIR_VERSION))
  const known = ['v', 'pairId', 'issuedAt', 'expires', 'hosts', 'ops', 'signer', 'signature']
  if (Object.keys(value).some(key => !known.includes(key))) return refuse('malformed', 'a field this version does not have')
  if (typeof value.pairId !== 'string' || !PAIR_ID.test(value.pairId)) return refuse('malformed', 'pairId is pair_<16 hex>')
  if (!Number.isSafeInteger(value.issuedAt) || !Number.isSafeInteger(value.expires)) return refuse('malformed', 'issuedAt and expires are epoch milliseconds')
  const issuedAt = value.issuedAt as number, expires = value.expires as number
  if (expires <= issuedAt || expires - issuedAt > PAIR_TTL_MAX_MS) return refuse('ttl', 'a pair lives at most ' + String(PAIR_TTL_MAX_MS / 60_000) + ' minutes')
  if (issuedAt > now + PAIR_SKEW_MS) return refuse('not-yet', 'signed in the future of this clock')
  if (expires <= now) return refuse('expired', 'past its expiry')
  if (!Array.isArray(value.hosts) || value.hosts.length !== 2) return refuse('host', 'exactly two hosts')
  for (const host of value.hosts) { const bad = hostRefusal(host); if (bad !== undefined) return refuse(bad.reason, bad.detail) }
  const hosts = value.hosts as [PairHost, PairHost]
  if (hosts[0].id === hosts[1].id || hosts[0].publicKey === hosts[1].publicKey) return refuse('host', 'the two hosts are one')
  if (!Array.isArray(value.ops) || value.ops.length !== 2) return refuse('ops', 'one list of operations per host')
  for (const half of value.ops) {
    const bad = options.emptyHalves === true ? (Array.isArray(half) && half.length === 0 ? undefined : 'a pairing through a relay carries no operation') : opsRefusal(half)
    if (bad !== undefined) return refuse('ops', bad)
  }
  if (value.signer !== 0 && value.signer !== 1) return refuse('signer', 'signer is 0 or 1')
  if (typeof value.signature !== 'string') return refuse('signature', 'no signature')
  const blueprint = value as unknown as SignedPairBlueprint
  const key = keyOf(hosts[blueprint.signer].publicKey)!
  let valid = false
  try { valid = edVerify(null, Buffer.from(payload(blueprint), 'utf8'), key, Buffer.from(blueprint.signature, 'base64')) } catch { valid = false }
  return valid ? { ok: true, blueprint } : refuse('signature', 'the signature does not match the object')
}

/** What one host may take from a verified pair: its own half, as input for an ordinary `targetHost` blueprint. */
export interface PairHalf { readonly targetHost: string; readonly ops: readonly PairOpInput[]; readonly other: PairHost; readonly pairId: string; readonly expires: number }

/**
 * This host's half of a verified pair. The other host's half is never returned.
 * @param blueprint a verified object
 * @param own this host's id (`<team>@<fp8>`), and its public key when the reader has it (checked when given)
 */
export function halfFor(blueprint: SignedPairBlueprint, own: { readonly id: string; readonly publicKey?: string }): PairHalf | { readonly ok: false; readonly reason: PairRefusal; readonly detail: string } {
  const index = blueprint.hosts.findIndex(host => host.id === own.id)
  if (index === -1) return { ok: false, reason: 'own-host', detail: 'this host is not one of the two the pair names' }
  if (own.publicKey !== undefined && blueprint.hosts[index]!.publicKey !== own.publicKey) return { ok: false, reason: 'own-key', detail: 'the key the pair names for this host is not this host\'s key' }
  return { targetHost: own.id, ops: blueprint.ops[index as 0 | 1], other: blueprint.hosts[1 - index]!, pairId: blueprint.pairId, expires: blueprint.expires }
}
