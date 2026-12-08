/**
 * The OriginClaim envelope an external node signs, in the audience-bound form
 * (docs/protocol/delivery-origin-auth.md §2.1 and §2.2). Node built-ins only.
 *
 * Bound means the signature names who the request is for (the target's
 * origin), the method and the path; a body adds its SHA-256. A host that has
 * closed its unbound window accepts nothing else.
 */
import { createHash, sign as edSign } from 'node:crypto'

/**
 * @param {{ zone: string, baseUrl: string, privateKey: import('node:crypto').KeyObject }} node
 *   `zone` is your card's team (letters, digits and `-`); `baseUrl` is where the receiver fetches your card.
 * @param {{ url: string, method: string, body?: string | Uint8Array }} target the request about to be sent
 * @param {{ now?: number, unbound?: boolean }} [options] `unbound` also adds the old form, which names no audience:
 *   only for a peer too old to read the bound one.
 * @returns {Record<string, string>} the headers to send with that request
 */
export function originClaimHeaders({ zone, baseUrl, privateKey }, { url, method, body }, { now = Date.now(), unbound = false } = {}) {
  const sign = value => edSign(undefined, Buffer.from(JSON.stringify(value), 'utf8'), privateKey).toString('base64')
  const { origin: audience, pathname: path } = new URL(url)
  const verb = method.toUpperCase()
  const headers = {
    'X-A2A-Caller': zone,
    'X-A2A-Caller-Url': baseUrl,
    'X-A2A-Caller-Ts': String(now),
    'X-A2A-Caller-Aud': audience,
    'X-A2A-Caller-Sig2': sign(['a2a-origin-claim/2', zone, baseUrl, now, audience, verb, path]),
  }
  if (body !== undefined) {
    const digest = createHash('sha256').update(body).digest('base64url')
    headers['X-A2A-Body-Sha256'] = digest
    headers['X-A2A-Caller-Sig3'] = sign(['a2a-origin-claim/3', zone, baseUrl, now, audience, verb, path, digest])
  }
  if (unbound) headers['X-A2A-Caller-Sig'] = sign([zone, baseUrl, now])
  return headers
}
