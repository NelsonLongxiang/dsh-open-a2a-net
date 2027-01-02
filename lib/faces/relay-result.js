import { ORIGIN_CLAIM_SKEW_MS, originOf } from "../origin-claim.js";
import { PairRateLimit } from "../pair-intake.js";
import { PairedPeers } from "../paired-peers.js";
import { RelayGrants } from "../relay-grants.js";
import { RELAY_RESULT_MAX_BYTES, RELAY_RESULT_PATH, readRelayResult, verifyRelayResult } from "../relay-result.js";
import { pairingIn } from "./relay-grant.js";
import { registerFace } from "./route-policy.js";
/** Results taken in per sliding minute: from one address (a relay carries many results), and in all. */
export const RELAY_RESULT_RATE = { perSource: 60, total: 240 };
/**
 * The key a task's result is kept under, in the store /a2a/direct books its tasks in. The space keeps the two apart: no
 * task id holds one (`taskIdRefusal`), so no task sent to /a2a/direct can take this key first (#1583 review 应改 2).
 */
export const relayResultKey = (taskId) => `relay-result ${taskId}`;
/** The request body, up to `max` bytes. */
export async function readBounded(req, max) {
    const chunks = [];
    let size = 0;
    try {
        for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buf.length;
            if (size > max)
                return 'too-large';
            chunks.push(buf);
        }
    }
    catch {
        return 'body';
    }
    return Buffer.concat(chunks);
}
/**
 * Register `POST /a2a/relay-result`.
 * @param webServer the host's web server
 * @param d the context, the two books' paths, this host's audiences, the task rows, the idempotency store, the settler and
 * the counts
 */
export function registerRelayResultFace(webServer, d) {
    const now = d.now ?? (() => Date.now());
    const counts = d.counts;
    const paired = new PairedPeers(d.pairedPeersPath, now);
    const grants = new RelayGrants(d.relayGrantsPath, pairingIn(paired), now);
    const rateLimit = new PairRateLimit(now, RELAY_RESULT_RATE);
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: RELAY_RESULT_PATH,
        handler: async (req, res) => {
            const send = (status, value) => {
                const payload = JSON.stringify(value);
                res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' });
                res.end(payload);
            };
            if (req.method !== 'POST') {
                send(404, { ok: false });
                return;
            }
            // §5 item 1, before the body: the rate per address, then the declared and the streamed size.
            if (rateLimit.admit(req.socket.remoteAddress ?? 'unknown') !== undefined) {
                send(429, { ok: false, code: 'rate-limited' });
                return;
            }
            if (Number(req.headers['content-length'] ?? 0) > RELAY_RESULT_MAX_BYTES) {
                send(413, { ok: false, code: 'too-large' });
                return;
            }
            const body = await readBounded(req, RELAY_RESULT_MAX_BYTES);
            if (body === 'too-large') {
                send(413, { ok: false, code: 'too-large' });
                return;
            }
            if (body === 'body') {
                send(400, { ok: false, code: 'input' });
                return;
            }
            // §5 item 2: the headers and a receipt that settles a task.
            const read = readRelayResult(body, name => { const value = req.headers[name]; return typeof value === 'string' ? value : undefined; });
            if (!read.ok) {
                send(400, { ok: false, code: read.reason });
                return;
            }
            const { fields, signature, text } = read;
            const refuse = (why) => {
                counts.refused += 1;
                d.logger?.warn(`[a2a] relay result for task ${fields.taskId} refused (${why})`);
                send(404, { ok: false });
            };
            // §5 items 3–6: this host is the audience, the row went through a relay, the grant is in force here with this host as
            // the sender and names the same pairing, and the signature holds under that pairing's key. The period and the scope are
            // left alone on purpose (§5 item 5, L6 A): here the task's grant turns a result away only once it is no longer active
            // (revoked, or a pairing it pins undone or re-keyed). R and B each hold a result to a grant open to `direct` and within
            // its period (src/faces/relay-forward.ts, src/relay-send.ts).
            if (!d.audiences().some(audience => originOf(audience) === fields.audience)) {
                refuse('audience');
                return;
            }
            const row = d.row(fields.taskId);
            if (row?.relayGrantId === undefined || row.targetPairId === undefined) {
                refuse('no relayed task');
                return;
            }
            const held = grants.lookup(row.relayGrantId);
            // `active` already says both pairings stand as pinned (`pairingIn`); the check of the pairing below is a second guard.
            if (held.state !== 'active' || held.grant.role !== 'sender' || held.grant.targetPairId !== row.targetPairId) {
                refuse('grant');
                return;
            }
            const publicKey = paired.list()?.find(peer => peer.id === row.targetPairId && peer.revokedAt === null)?.publicKey;
            // The key is the one the task went out for: a pairing made again under another key does not bring an old task back (#1583).
            if (publicKey === undefined || publicKey !== row.peerKey || !verifyRelayResult(fields, signature, publicKey)) {
                refuse('signature');
                return;
            }
            // L6 A: the time never refuses a result; outside the window it is counted as late.
            if (Math.abs(now() - fields.ts) > ORIGIN_CLAIM_SKEW_MS)
                counts.late += 1;
            // §7: one answer per task. The same result again gets the same 200; another one, 409; the first stays.
            const key = relayResultKey(fields.taskId);
            const answer = { ok: true, taskId: fields.taskId, outcome: fields.outcome };
            if (row.standing === 'owed') {
                if (d.idempotency.claim(key, fields.bodySha256) === 'conflict') {
                    counts.conflict += 1;
                    send(409, { ok: false, code: 'relay-result-conflict' });
                    return;
                }
                if (!d.settle(text, publicKey, fields.taskId)) {
                    d.idempotency.releaseUncompleted(key, fields.bodySha256);
                    refuse('not settled');
                    return;
                }
                d.idempotency.recordOutcome(key, { status: 'completed', reply: fields.outcome ?? '' });
                counts.settled += 1;
                d.logger?.info(`[a2a] relay result settled task ${fields.taskId}`);
                send(200, answer);
                return;
            }
            // An ended row is never settled again (a late receipt would rewrite it): only what was recorded answers.
            const recorded = d.idempotency.query(key, fields.bodySha256);
            if (recorded.found && recorded.status !== 'pending') {
                counts.replay += 1;
                send(200, answer);
                return;
            }
            if (!recorded.found && recorded.reason === 'payload-mismatch') {
                counts.conflict += 1;
                send(409, { ok: false, code: 'relay-result-conflict' });
                return;
            }
            refuse('ended elsewhere');
        },
    }), 'a2a relay result face');
}
