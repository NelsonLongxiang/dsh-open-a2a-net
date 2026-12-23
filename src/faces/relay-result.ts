/**
 * #1477 3b-3a: A's `POST /a2a/relay-result`, where B's signed final result for a task A sent through a relay arrives,
 * carried by the relay or sent straight here (docs/design/1477-relay-result.md). A takes it on its own records only: the
 * task row names the grant it went under and B's pairing here, that grant is in force here with A as the sender, and the
 * signature holds under the key A pinned for B. A then settles the row by the same path as a receipt on `/a2a/direct`, and
 * answers a repeat of the same result as it answered the first one. Every refusal about A's own records is the same opaque
 * 404, so a caller cannot learn which tasks or grants A holds.
 * Nothing sends here yet: tasks go out through a relay, with the two row fields this face reads, from 3b-3b on.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-result
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { IdempotencyStore } from '../idempotency-store.ts'
import { ORIGIN_CLAIM_SKEW_MS, originOf } from '../origin-claim.ts'
import { PairRateLimit } from '../pair-intake.ts'
import { PairedPeers } from '../paired-peers.ts'
import { RelayGrants } from '../relay-grants.ts'
import { RELAY_RESULT_MAX_BYTES, RELAY_RESULT_PATH, readRelayResult, verifyRelayResult } from '../relay-result.ts'
import { pairingIn } from './relay-grant.ts'
import { registerFace } from './route-policy.ts'

/** Results taken in per sliding minute: from one address (a relay carries many results), and in all. */
export const RELAY_RESULT_RATE = { perSource: 60, total: 240 } as const

/**
 * The key a task's result is kept under, in the store /a2a/direct books its tasks in. The space keeps the two apart: no
 * task id holds one (`taskIdRefusal`), so no task sent to /a2a/direct can take this key first (#1583 review 应改 2).
 */
export const relayResultKey = (taskId: string): string => `relay-result ${taskId}`

/** What A holds for a task id it sent: still owed, or ended; when it went through a relay, the grant, B's pairing and the key it pinned then. */
export interface RelayResultRow {
  readonly standing: 'owed' | 'archived'
  readonly relayGrantId?: string
  readonly targetPairId?: string
  readonly peerKey?: string
}

/** How results fared here since the host started (state and net-doctor). */
export interface RelayResultCounts {
  settled: number
  replay: number
  conflict: number
  refused: number
  late: number
}

export interface RelayResultFaceDeps {
  readonly ctx: Context
  readonly relayGrantsPath: string
  readonly pairedPeersPath: string
  /** This host's audiences: its card URL and `originClaimAudiences`. */
  readonly audiences: () => readonly string[]
  /** The outbound row this host holds for a task id, owed or archived; undefined when there is none. */
  readonly row: (taskId: string) => RelayResultRow | undefined
  readonly idempotency: Pick<IdempotencyStore, 'claim' | 'recordOutcome' | 'query' | 'releaseUncompleted'>
  /**
   * Settle the owed row with the result, as a receipt on `/a2a/direct` signed by that key would.
   * @param body the receipt text the result was read from: the one decoding of the request body, naming this task
   * @param publicKey the key it verified under: B's, as A pinned it
   * @param taskId the task it settles
   * @returns whether the row has ended
   */
  readonly settle: (body: string, publicKey: string, taskId: string) => boolean
  /** Where the face counts what arrives. */
  readonly counts: RelayResultCounts
  readonly logger?: { readonly info: (msg: string) => void; readonly warn: (msg: string) => void }
  readonly now?: () => number
}

/** The request body, up to `max` bytes. */
export async function readBounded(req: IncomingMessage, max: number): Promise<Buffer | 'too-large' | 'body'> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      size += buf.length
      if (size > max) return 'too-large'
      chunks.push(buf)
    }
  } catch {
    return 'body'
  }
  return Buffer.concat(chunks)
}

/**
 * Register `POST /a2a/relay-result`.
 * @param webServer the host's web server
 * @param d the context, the two books' paths, this host's audiences, the task rows, the idempotency store, the settler and
 * the counts
 */
export function registerRelayResultFace(webServer: WebServer, d: RelayResultFaceDeps): void {
  const now = d.now ?? (() => Date.now())
  const counts = d.counts
  const paired = new PairedPeers(d.pairedPeersPath, now)
  const grants = new RelayGrants(d.relayGrantsPath, pairingIn(paired), now)
  const rateLimit = new PairRateLimit(now, RELAY_RESULT_RATE)
  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: RELAY_RESULT_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      const send = (status: number, value: Record<string, unknown>): void => {
        const payload = JSON.stringify(value)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' })
        res.end(payload)
      }
      if (req.method !== 'POST') { send(404, { ok: false }); return }
      // §5 item 1, before the body: the rate per address, then the declared and the streamed size.
      if (rateLimit.admit(req.socket.remoteAddress ?? 'unknown') !== undefined) { send(429, { ok: false, code: 'rate-limited' }); return }
      if (Number(req.headers['content-length'] ?? 0) > RELAY_RESULT_MAX_BYTES) { send(413, { ok: false, code: 'too-large' }); return }
      const body = await readBounded(req, RELAY_RESULT_MAX_BYTES)
      if (body === 'too-large') { send(413, { ok: false, code: 'too-large' }); return }
      if (body === 'body') { send(400, { ok: false, code: 'input' }); return }
      // §5 item 2: the headers and a receipt that settles a task.
      const read = readRelayResult(body, name => { const value = req.headers[name]; return typeof value === 'string' ? value : undefined })
      if (!read.ok) { send(400, { ok: false, code: read.reason }); return }
      const { fields, signature, text } = read
      const refuse = (why: string): void => {
        counts.refused += 1
        d.logger?.warn(`[a2a] relay result for task ${fields.taskId} refused (${why})`)
        send(404, { ok: false })
      }
      // §5 items 3–6: this host is the audience, the row went through a relay, the grant is in force here with this host as
      // the sender and names the same pairing, and the signature holds under that pairing's key. The period and the scope are
      // left alone on purpose (§5 item 5, L6 A): here the task's grant turns a result away only once it is no longer active
      // (revoked, or a pairing it pins undone or re-keyed). R and B each hold a result to a grant open to `direct` and within
      // its period (src/faces/relay-forward.ts, src/relay-send.ts).
      if (!d.audiences().some(audience => originOf(audience) === fields.audience)) { refuse('audience'); return }
      const row = d.row(fields.taskId)
      if (row?.relayGrantId === undefined || row.targetPairId === undefined) { refuse('no relayed task'); return }
      const held = grants.lookup(row.relayGrantId)
      // `active` already says both pairings stand as pinned (`pairingIn`); the check of the pairing below is a second guard.
      if (held.state !== 'active' || held.grant.role !== 'sender' || held.grant.targetPairId !== row.targetPairId) { refuse('grant'); return }
      const publicKey = paired.list()?.find(peer => peer.id === row.targetPairId && peer.revokedAt === null)?.publicKey
      // The key is the one the task went out for: a pairing made again under another key does not bring an old task back (#1583).
      if (publicKey === undefined || publicKey !== row.peerKey || !verifyRelayResult(fields, signature, publicKey)) { refuse('signature'); return }
      // L6 A: the time never refuses a result; outside the window it is counted as late.
      if (Math.abs(now() - fields.ts) > ORIGIN_CLAIM_SKEW_MS) counts.late += 1
      // §7: one answer per task. The same result again gets the same 200; another one, 409; the first stays.
      const key = relayResultKey(fields.taskId)
      const answer = { ok: true, taskId: fields.taskId, outcome: fields.outcome }
      if (row.standing === 'owed') {
        if (d.idempotency.claim(key, fields.bodySha256) === 'conflict') { counts.conflict += 1; send(409, { ok: false, code: 'relay-result-conflict' }); return }
        if (!d.settle(text, publicKey, fields.taskId)) { d.idempotency.releaseUncompleted(key, fields.bodySha256); refuse('not settled'); return }
        d.idempotency.recordOutcome(key, { status: 'completed', reply: fields.outcome ?? '' })
        counts.settled += 1
        d.logger?.info(`[a2a] relay result settled task ${fields.taskId}`)
        send(200, answer)
        return
      }
      // An ended row is never settled again (a late receipt would rewrite it): only what was recorded answers.
      const recorded = d.idempotency.query(key, fields.bodySha256)
      if (recorded.found && recorded.status !== 'pending') { counts.replay += 1; send(200, answer); return }
      if (!recorded.found && recorded.reason === 'payload-mismatch') { counts.conflict += 1; send(409, { ok: false, code: 'relay-result-conflict' }); return }
      refuse('ended elsewhere')
    },
  }), 'a2a relay result face')
}
