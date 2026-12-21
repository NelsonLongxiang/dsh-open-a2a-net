/**
 * #1477 3b-2: the owner's entry for relay grants, `GET`/`POST /__dsh_a2a/relay-grants`. Control-gated and browser-owner
 * only, as the pairing surface is: owner-delegate tokens and API credentials are refused. GET lists this host's grants
 * (`<dsh-home>/a2a/relay-grants.json`, src/relay-grants.ts). POST takes one action, writes it to the owner audit, and only
 * then changes the book; when the audit cannot be written, nothing changes:
 * - `approve`, on the relay: `{ sourcePairId, targetPairId, scope, expiresAt, notBefore? }` makes a grant at generation 1
 *   (`notBefore` defaults to now);
 * - `approve-pair`, on the relay: the same body makes the grant and the one back at once, each naming the other as
 *   `reverseId` (#1477 3b-5): only such a pair is offered to its two hosts (`GET /a2a/relay/offers`);
 * - `confirm`, on the sender or the receiver: `{ id, role, generation, scope, notBefore, expiresAt }` and the two pairings
 *   its role names, as the relay's owner gave them (`relayPairId` with `targetPairId` on the sender, with `sourcePairId` on
 *   the receiver);
 * - `change`, on the relay: `{ id, scope?, notBefore?, expiresAt? }` makes the next generation;
 * - `revoke`, anywhere: `{ id }`, at once.
 * The owner audit names what the book writes: the rows' ids, generation and pairings. It is written once the book has taken
 * the action and before the book changes, so a refused action leaves no line (#1581).
 * The relay's forwarding (src/faces/relay-forward.ts) and the sender's and the receiver's checks read the book.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-grant
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { hostKeyFingerprint } from '../pair-intake.ts'
import { PairedPeers } from '../paired-peers.ts'
import { RelayGrants, type RelayGrant, type RelayGrantCommit, type RelayGrantPairing, type RelayGrantRefusal, type RelayGrantResult, type RelayGrantTerms } from '../relay-grants.ts'
import { OWNER_DELEGATE_HEADER } from '../superagent/host/owner-delegate.ts'
import { browserOwnerProof } from '../superagent/host/owner-proof.ts'
import { registerFace } from './route-policy.ts'

export interface RelayGrantFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void
  readonly relayGrantsPath: string
  readonly pairedPeersPath: string
  readonly logger?: { readonly info: (msg: string) => void; readonly warn?: (msg: string) => void }
  readonly now?: () => number
}

/** One concrete next step for each refusal of the book. */
const NEXT: Readonly<Record<RelayGrantRefusal, string>> = {
  input: 'Check the fields: pairings are pair_<16 hex> ids of the two other hosts, scope lists distinct faces from "direct", "pair" and "check", notBefore and expiresAt are ISO times with Z or an offset, no later than the year 9999 in UTC, and expiresAt is after notBefore; confirm also names id (grant_<16 hex>), role (sender or receiver) and generation (an integer from 1); change gives at least one of scope, notBefore and expiresAt a value other than the one held.',
  unpaired: 'Pair with that host first (/__dsh_a2a/pair), then approve or confirm the grant. A grant whose pairing was undone or made again since cannot be changed: revoke it, and the relay\'s owner approves a new one.',
  revoked: 'That grant was revoked here; relaying again needs a new grant from the relay\'s owner.',
  unknown: 'No grant with that id is held here; list them with GET.',
  role: 'Approve and change grants on the relay; confirm them on the sender and the receiver.',
  'stale-generation': 'Confirm the generation the relay\'s owner shows now; a change takes a higher one than this host holds.',
  full: 'This host has as many grants in force as it keeps: revoke one no longer used (a pair takes two places), then try again.',
  unreadable: 'The grants book cannot be read; it was left as it is. Check relay-grants.json in the host\'s a2a directory.',
  audit: 'The owner audit could not be written, so nothing changed; try again once the host can write it.',
}

/** The next step when the book cannot be written; the error itself goes to the host's log only. */
const WRITE_FAILED = 'The grants book could not be written, so nothing changed; check the disk under the host\'s a2a directory and try again.'

/** HTTP status per refusal; the rest are conflicts with what the book holds (409). */
const STATUS: Readonly<Partial<Record<RelayGrantRefusal, number>>> = { input: 400, unknown: 404, unreadable: 503, audit: 503 }

/**
 * An active pairing in `paired`, by id, as a relay grant pins it: its full key fingerprint and its pairing time.
 * @param paired this host's pairing book
 */
export const pairingIn = (paired: PairedPeers) => (pairId: string): RelayGrantPairing | undefined => {
  const row = paired.list()?.find(peer => peer.id === pairId && peer.revokedAt === null)
  const keyFp = row === undefined ? undefined : hostKeyFingerprint(row.publicKey)
  return row === undefined || keyFp === undefined ? undefined : { keyFp, pairedAt: row.pairedAt }
}

const optionalTerm = <K extends keyof RelayGrantTerms>(body: Record<string, unknown>, key: K): Partial<Pick<RelayGrantTerms, K>> =>
  (body[key] === undefined ? {} : { [key]: body[key] }) as Partial<Pick<RelayGrantTerms, K>>

/**
 * Register `/__dsh_a2a/relay-grants`.
 * @param webServer the host's web server
 * @param d the context, the control-route guard, the body reader and the two books' paths
 */
export function registerRelayGrantFace(webServer: WebServer, d: RelayGrantFaceDeps): void {
  const now = d.now ?? (() => Date.now())
  const paired = new PairedPeers(d.pairedPeersPath, now)
  const grants = new RelayGrants(d.relayGrantsPath, pairingIn(paired), now)
  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/relay-grants',
    handler: d.controlRoute((req: IncomingMessage, res: ServerResponse) => {
      const send = (status: number, value: Record<string, unknown>): void => {
        const payload = JSON.stringify(value)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' })
        res.end(payload)
      }
      // Like pairing: an owner-delegate token is told so before anything else (#1581).
      if (req.headers[OWNER_DELEGATE_HEADER] !== undefined) {
        send(403, { ok: false, code: 'owner-delegate', error: 'relay grants need the logged-in DSH browser owner; owner-delegate tokens are not accepted' })
        return
      }
      const prove = () => {
        let connection: unknown
        try { connection = d.ctx.get('connection') } catch { /* refused below */ }
        return browserOwnerProof(connection, req, { delegate: false, deferAudit: true })
      }
      if (req.method === 'GET') {
        const proof = prove()
        if (!proof.ok) { send(proof.status, proof); return }
        const rows = grants.list()
        send(200, rows === undefined ? { ok: false, code: 'unreadable', error: 'relay grants book unreadable', next: NEXT.unreadable } : { ok: true, grants: rows.map(row => ({ ...row, state: grants.stateOf(row) })) })
        return
      }
      if (req.method !== 'POST') { send(405, { ok: false, code: 'method', error: 'GET or POST only' }); return }
      d.readJsonBody(req, res, body => {
        const proof = prove()
        if (!proof.ok) { send(proof.status, proof); return }
        const action = body.action
        const id = typeof body.id === 'string' ? body.id : ''
        let run: ((commit: RelayGrantCommit) => RelayGrantResult & { readonly reverse?: RelayGrant }) | undefined
        if (action === 'approve' || action === 'approve-pair') {
          const terms = { ...optionalTerm(body, 'sourcePairId'), ...optionalTerm(body, 'targetPairId'), ...optionalTerm(body, 'relayPairId'),
            ...optionalTerm(body, 'scope'), notBefore: body.notBefore ?? new Date(now()).toISOString(), ...optionalTerm(body, 'expiresAt') } as RelayGrantTerms
          run = commit => (action === 'approve' ? grants.approve(terms, commit) : grants.approvePair(terms, commit))
        } else if (action === 'confirm') {
          const input = { ...optionalTerm(body, 'relayPairId'), ...optionalTerm(body, 'sourcePairId'), ...optionalTerm(body, 'targetPairId'),
            ...optionalTerm(body, 'scope'), ...optionalTerm(body, 'notBefore'), ...optionalTerm(body, 'expiresAt'),
            id, role: body.role, generation: body.generation } as Parameters<RelayGrants['confirm']>[0]
          run = commit => grants.confirm(input, commit)
        } else if (action === 'change') {
          const change = { ...optionalTerm(body, 'scope'), ...optionalTerm(body, 'notBefore'), ...optionalTerm(body, 'expiresAt') }
          run = commit => grants.change(id, change, commit)
        } else if (action === 'revoke') {
          run = commit => grants.revoke(id, commit)
        }
        if (run === undefined) { send(400, { ok: false, code: 'action', error: 'action must be approve, approve-pair, confirm, change or revoke' }); return }
        if (action !== 'approve' && action !== 'approve-pair' && typeof body.id !== 'string') { send(400, { ok: false, code: 'input', next: NEXT.input }); return }
        const commit: RelayGrantCommit = rows => proof.commit({
          action: `relay-grant.${String(action)}`, target: rows.map(row => row.id).join(' '), generation: rows[0].generation, pairings: Object.keys(rows[0].pinned),
        })
        let result: RelayGrantResult & { readonly reverse?: RelayGrant }
        try { result = run(commit) } catch (error) {
          d.logger?.warn?.(`[a2a] relay grant ${String(action)} could not be written: ${error instanceof Error ? error.message : String(error)}`)
          send(500, { ok: false, code: 'write-failed', next: WRITE_FAILED })
          return
        }
        if (!result.ok) { send(STATUS[result.reason] ?? 409, { ok: false, code: result.reason, next: NEXT[result.reason] }); return }
        d.logger?.info(`[a2a] relay grant ${String(action)}: ${result.grant.id}${result.reverse !== undefined ? ` and ${result.reverse.id} back` : ''} as ${result.grant.role}, generation ${String(result.grant.generation)}${result.grant.revokedAt !== null ? ', revoked' : ''}`)
        send(200, { ok: true, grant: result.grant, ...(result.reverse !== undefined ? { reverse: result.reverse } : {}) })
      })
    }),
  }), 'a2a relay grants face')
}
