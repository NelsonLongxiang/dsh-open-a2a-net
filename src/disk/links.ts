/** The owner selects both endpoints. Only the current, pinned member of the linked home may act. */
import type { IncomingMessage } from 'node:http'
import { bodyBoundCanonical, isRootOriginUrl, originBodySha256, ORIGIN_CLAIM_SKEW_MS, verifiesUnder } from '../origin-claim.ts'
import { config } from './node.ts'
import { missing } from './address.ts'

export const peerPath = '/a2a/disk-sync'
export const resultPath = peerPath + '/result'
export interface Endpoint { origin: string; key: string }
export interface Guest extends Endpoint { members: Record<string, string> }

export function safeOrigin(origin: string) {
  if (!isRootOriginUrl(origin) || new URL(origin).origin !== origin) return false
  const url = new URL(origin)
  return url.protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
}

export function owner(file: string, team: string): Endpoint | undefined {
  const value = config(file)?.teams
  if (!value || !Object.hasOwn(value, team)) missing()
  const row = value[team]
  if (!row || typeof row !== 'object') missing()
  if (!Object.hasOwn(row, 'authority')) return
  const authority = row.authority
  if (Object.hasOwn(row, 'guests') || typeof authority?.origin !== 'string' || !safeOrigin(authority.origin)
    || typeof authority.key !== 'string' || !authority.key) missing()
  return { origin: authority.origin, key: authority.key }
}

export function guest(file: string, team: string, origin: string): Guest | undefined {
  const value = config(file)?.teams
  if (!value || !Object.hasOwn(value, team) || !safeOrigin(origin)) return
  const row = value[team]
  if (!row || Object.hasOwn(row, 'authority') || !row.guests || !Object.hasOwn(row.guests, origin)) return
  const item = row.guests[origin]
  if (typeof item?.key !== 'string' || !item.key || !item.members || typeof item.members !== 'object') return
  return { origin, key: item.key, members: item.members }
}

export function acceptsGuests(file: string) {
  const teams = config(file)?.teams
  return !!teams && Object.keys(teams).some(team => Object.keys(teams[team]?.guests ?? {}).some(url => !!guest(file, team, url)))
}

export type Evidence = { caller: string; url: string; time: number; audience: string; signature: string }
export function evidence(req: IncomingMessage): Evidence {
  return {
    caller: String(req.headers['x-a2a-caller'] ?? ''),
    url: String(req.headers['x-a2a-caller-url'] ?? ''),
    time: Number(req.headers['x-a2a-caller-ts']), audience: String(req.headers['x-a2a-caller-aud'] ?? ''),
    signature: String(req.headers['x-a2a-caller-sig3'] ?? ''),
  }
}

export function verifies(key: string, proof: Evidence, audience: string, path: string, raw: string): boolean {
  if (!proof || typeof proof.signature !== 'string' || typeof proof.caller !== 'string' || !proof.caller ||
      typeof proof.url !== 'string' || proof.audience !== audience || !Number.isSafeInteger(proof.time) ||
      Math.abs(Date.now() - proof.time) > ORIGIN_CLAIM_SKEW_MS) return false
  const bound = bodyBoundCanonical(proof.caller, proof.url, proof.time, audience, 'POST', path, originBodySha256(raw))
  return verifiesUnder(key, bound, proof.signature)
}

export function cliProof(peer: Guest, handle: string, proof: Evidence, raw: string): string {
  if (!proof || !Object.hasOwn(peer.members, handle) || !/^[a-z0-9-]+\/[0-9a-f]{16}$/.test(handle)) missing()
  const key = peer.members[handle]
  const base = proof.audience
  // The CLI signed a request to its local home. The enclosing peer claim binds that home and these exact bytes.
  if (!key || typeof key !== 'string' || !safeOrigin(base) || !['127.0.0.1', '[::1]', 'localhost'].includes(new URL(base).hostname)
    || proof.url !== base + '/a2a/cli/' + encodeURIComponent(handle) || proof.caller !== handle.split('/')[0]
    || !verifies(key, proof, base, '/a2a/disk', raw)) missing()
  return key
}
