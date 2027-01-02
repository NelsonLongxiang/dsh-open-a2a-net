/**
 * #91 file channel, slice F2 (docs/design/file-channel.md §3.1–§3.3, §3.5–§3.6): the two model
 * tools over the blob store and the pull face.
 *
 * - `a2a_file_send { paths, team, note? }` reads one or more files from the session's workspace,
 *   stages each (by sha256, granted to `team`), and routes ONE message carrying one reference line
 *   per file through the ordinary route trunk — admission, ledger and receipts are a2a_route's. The
 *   route's host-written `peer_content` flag rides the result (N4: a route that reached a peer taints).
 *   With `grant_only: true` it stages the grants and sends NOTHING (a member seat takes no direct
 *   delivery): no message is routed, and the result carries each file's reference line for the sender to
 *   hand over through an admitted channel. The audience's pull admission is the pull face's own, unchanged.
 * - Refusal consistency (ticket 9c22cfa8): a refusal the HOST produced before anything left it
 *   (routeTrunk's local-route shapes) rolls this call's new grants back — a pre-existing grant of the
 *   same (sha256, to, by) is kept (stage() only extended its expiry). A refusal from beyond this host,
 *   or an unknown outcome, revokes nothing: the result says the grants are live (files[].expiresAt)
 *   and names the exact revoke entry. A failure part-way through staging (a missing/oversized file, a
 *   full store) rolls the same fresh set back too. The join gate runs BEFORE staging, so an unjoined
 *   session is refused with nothing staged.
 * - `a2a_file_fetch { ref }` pulls one referenced file — from this host's own store when the
 *   reference names this host, else over the pull face with this host's OriginClaim envelope — checks
 *   sha256 and size, and lands it at `<workspace>/a2a-inbox/<sha12>-<name>`, never following a link.
 *   Its result always counts as content from outside this host (N4).
 * - `a2a_file_grants {}` lists the grants THIS session made that are still live (sha256, size, name,
 *   to, granted/expiry times, task id, whether the target fetched it) and the store's occupancy and
 *   ceilings; `a2a_file_revoke { sha256, to }` revokes one of them (market request 2026-11-14). A
 *   session revokes only its own grants: another sender's is answered as missing. A blob no grant
 *   names any more is deleted, so its bytes are free at once.
 * @module @nelsonlongxiang/dsh-open-a2a-net/tools/files
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { BLOB_FILE_MAX, BLOB_TASK_RE, formatFileRef, formatLocalFileRef, parseFileRef, parseLocalFileRef, sanitizeBlobName } from "../blob-store.js";
import { splitTeamRef } from "../canvas-member.js";
import { fileRefusalNext, grantAdmits, grantView } from "../faces/files.js";
import { routeAnswer } from "../node-self.js";
import { originOf } from "../origin-claim.js";
import { normalizeLinkKeys, outboundKeyFor } from "../link-keys.js";
/** Files one send may carry (one message; the FloodGuard per-transfer figure). */
export const FILE_SEND_MAX = 16;
/** The inbox directory under a session's workspace. */
export const FILE_INBOX_DIR = 'a2a-inbox';
export function isSameHostFileTarget(team, d) {
    if (d.resolveLocalHandle(team) !== undefined)
        return true;
    const qualified = splitTeamRef(team);
    const canvasHandle = qualified === undefined ? team : qualified.fingerprint === d.ownFingerprint ? qualified.team : '';
    const canvas = canvasHandle === '' ? undefined : d.parseLocalCanvas(canvasHandle);
    if (canvas === undefined)
        return false;
    const members = d.canvasMembersOf(canvas);
    return members.length > 0 && members.every(m => !d.isRemoteMember(m) && d.isLocalSessionKnown(m));
}
/** The session's workspace directory, or '' when it has none. */
const workspaceOf = (agent) => {
    const cwd = agent?.session?.header?.cwd;
    return typeof cwd === 'string' ? cwd : '';
};
export function createFileTools(d) {
    // #854 review B2: per (sha256, to, by) stage generation and in-flight count. A send rolls back only a grant no
    // other send has staged since its own stage() — a concurrent send that re-staged the key may already have delivered
    // a reference to it. The entry is dropped once no send holds the key, so the map stays bounded.
    const stageGens = new Map();
    const genKey = (sha, to, by) => `${sha}\u0000${to}\u0000${by}`;
    const { ctx, config, blobStore } = d;
    const alias = d.alias ?? ((_id, full) => full);
    function registerFileSend() {
        ctx.tools.register(defineTool({
            name: 'a2a_file_send',
            description: alias('a2a_file_send', 'Send one or more files to an A2A team WITHOUT putting their bytes in a session message (#91 file channel). '
                + 'When the target is on this same host (#922), returns { local: true, path, sha256 } and "[A2A file] v1 local …" '
                + 'reference lines without copying bytes or staging grants; the receiver verifies the path and sha256 via a2a_file_fetch. '
                + 'Across hosts, each file is stored on this host by sha256 and granted to the team for 24h; the team receives ONE message '
                + 'with one "[A2A file] v1 …" reference line per file and pulls them with a2a_file_fetch. At most 16 files, '
                + '64 MiB each. Paths are relative to your workspace (or absolute). '
                + 'With grant_only: true nothing is sent: the grants are staged and the "[A2A file] v1 …" reference lines come '
                + 'back in the result, for you to hand over through an admitted channel (a member seat takes no direct delivery).'),
            parameters: {
                paths: { type: 'array', items: { type: 'string' }, required: true, description: 'Files to send (1–16).' },
                team: { type: 'string', required: true, description: 'Target team, as for a2a_route.' },
                note: { type: 'string', description: 'Optional text to put above the references.' },
                task_id: { type: 'string', description: 'Optional task id to record on the grants (default: the task this send goes out in).' },
                grant_only: { type: 'boolean', description: 'Stage the grants for the team WITHOUT routing any message (no direct delivery, no task, no receipt). The result carries the "[A2A file] v1 …" reference lines: hand them to the designated audience through a channel that admits it (e.g. your ticket report). For an audience that must not be direct-messaged, such as a member seat.' },
            },
            output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: value.ok !== true
                            ? value.grants === 'rolled-back'
                                ? `File send refused before anything left this host: ${String(value.error)} — ${String(value.rolled_back)} grant(s) from this send revoked, nothing was delivered.`
                                : value.grants === 'live'
                                    ? `File send refused beyond this host (delivery may already have happened): ${String(value.error)} — the grants from this send are STILL LIVE until they expire (files[].expiresAt); revoke unwanted ones with a2a_file_revoke { sha256, to }.`
                                    : `File send refused: ${String(value.error)}`
                            : value.local === true
                                ? `Same-host target ${String(value.team)}: no bytes copied or grants staged — hand these local reference line(s) over:\n${value.refs.join('\n')}`
                                : value.grant_only === true
                                    ? `Granted ${String(value.files.length)} file(s) to ${String(value.team)} for pull; nothing was sent — hand these reference lines over yourself:\n${value.refs.join('\n')}`
                                    : `Sent ${String(value.files.length)} file(s) to ${String(value.team)} (task ${String(value.task_id)}).` }],
            },
            presentCall: args => ({ card: 'generic', title: args.grant_only === true ? `A2A file grant → ${String(args.team)}` : `A2A file send → ${String(args.team)}`, kind: 'other', rawInput: args }),
            execute: async (args, exec) => {
                const agent = exec.agent;
                const team = String(args.team ?? '').trim();
                const paths = Array.isArray(args.paths) ? args.paths.map(p => String(p)) : [];
                if (team === '')
                    return { ok: false, error: 'team is required', next: 'pass a target team handle from a2a_teams (e.g. "<zone>/<id8>" or "<zone>/canvas/<name>")', peer_content: false };
                if (paths.length === 0 || paths.length > FILE_SEND_MAX)
                    return { ok: false, error: `paths must name 1–${String(FILE_SEND_MAX)} files`, next: `pass between 1 and ${String(FILE_SEND_MAX)} file paths in paths[]`, peer_content: false };
                const taskId = typeof args.task_id === 'string' && args.task_id.trim() !== '' ? args.task_id.trim() : undefined;
                if (taskId !== undefined && !BLOB_TASK_RE.test(taskId))
                    return { ok: false, error: 'task_id is 1–80 of A-Z a-z 0-9 . _ : -', next: 'use 1–80 characters matching [A-Za-z0-9._:-] for task_id, or omit it', peer_content: false };
                const grantOnly = args.grant_only === true;
                if (grantOnly && typeof args.note === 'string' && args.note.trim() !== '')
                    return { ok: false, error: 'grant_only sends no message, so it carries no note: put the note in the channel you hand the reference lines over through', next: 'omit note when using grant_only: true, or set grant_only: false to route a message', peer_content: false };
                // #922: same-host target — hash in place and return { local: true, path, sha256 } + local refs, with zero byte copy, no grants, no routed delivery.
                if (d.isSameHostTarget?.(team) === true) {
                    d.a2aJoinGateRefusal(agent === undefined ? undefined : { agent });
                    const cwd = workspaceOf(agent);
                    const localFiles = [];
                    for (const p of paths) {
                        const abs = isAbsolute(p) ? resolve(p) : cwd !== '' ? resolve(cwd, p) : '';
                        if (abs === '')
                            return { ok: false, error: `relative path ${p} needs a session workspace`, next: fileRefusalNext('no-workspace'), peer_content: false };
                        let bytes;
                        let realPath;
                        try {
                            const st = statSync(abs);
                            if (!st.isFile())
                                return { ok: false, error: `${p} is not a file`, next: fileRefusalNext('not-file'), peer_content: false };
                            if (st.size > BLOB_FILE_MAX)
                                return { ok: false, error: `${p} is ${String(st.size)} bytes; the file channel takes at most ${String(BLOB_FILE_MAX)}`, next: fileRefusalNext('too-large'), peer_content: false };
                            realPath = realpathSync(abs);
                            bytes = readFileSync(realPath);
                        }
                        catch (error) {
                            return { ok: false, error: `cannot read ${p}: ${error instanceof Error ? error.message : String(error)}`, next: fileRefusalNext('read-failed'), peer_content: false };
                        }
                        const sha256 = createHash('sha256').update(bytes).digest('hex');
                        const name = sanitizeBlobName(realPath.split(/[\\/]/).pop() ?? p);
                        localFiles.push({ path: realPath, sha256, size: bytes.byteLength, name });
                    }
                    const refs = localFiles.map(f => formatLocalFileRef(f));
                    // Round-trip guard (#1021 B1): never return ok:true with a local ref that parseLocalFileRef would reject.
                    const unparseableIdx = refs.findIndex(r => parseLocalFileRef(r) === undefined);
                    if (unparseableIdx >= 0) {
                        return { ok: false, code: 'bad-path', error: `cannot encode local file reference for ${localFiles[unparseableIdx].path}`, next: fileRefusalNext('bad-path'), peer_content: false };
                    }
                    const single = localFiles.length === 1 ? localFiles[0] : undefined;
                    return {
                        ok: true,
                        local: true,
                        team,
                        notified: false,
                        ...(single !== undefined ? { path: single.path, sha256: single.sha256, size: single.size, name: single.name } : {}),
                        files: localFiles,
                        refs,
                        peer_content: false,
                    };
                }
                // #787: file-channel `from` is still the default ownCardUrl origin, not a per-peer claim URL. A cloud that cannot reach that origin cannot pull the blob; this map does not cover the file channel.
                const from = originOf(d.ownCardUrl());
                if (from === '')
                    return { ok: false, error: 'this host publishes no card URL yet (announce is off or the web server has not settled): a receiver could not pull from it', next: 'enable announce (or wait for the host web server to settle) and check a2a_status before retrying', peer_content: false };
                // The join gate runs here, before anything is staged: an unjoined session is refused with nothing staged, for a
                // routed send (the trunk would apply it only after staging) and for a grant-only send (which never reaches the trunk).
                d.a2aJoinGateRefusal(agent === undefined ? undefined : { agent });
                const cwd = workspaceOf(agent);
                const by = agent !== undefined ? String(agent.id) : 'host';
                // Rollback safety: only grants THIS call creates may be revoked on a local refusal. A grant that already
                // existed for the same (sha256, to, by) is a prior legitimate send — stage() only extended its expiry.
                const preExisting = new Set(blobStore.grantsBy(by).filter(g => g.to === team).map(g => g.sha256));
                const mine = new Map(); // sha256 → the stage generation this call wrote
                try {
                    const staged = [];
                    // Nothing has left this host while the loop below runs: a failure part-way through (a missing or
                    // oversized file, a full store) rolls this call's NEW grants back — a partial send must not leave
                    // grants the result never hands a reference for. Pre-existing keys are kept (only their expiry moved).
                    const rollBackFresh = () => {
                        const shas = [...new Set(staged.map(f => f.sha256))];
                        const ours = shas.filter(sha => !preExisting.has(sha));
                        // Another send re-staged the key after this call did (its generation moved on): it may have delivered a reference, keep it.
                        const fresh = ours.filter(sha => stageGens.get(genKey(sha, team, by))?.gen === mine.get(sha));
                        for (const sha of fresh)
                            blobStore.revoke(sha, team, by);
                        return { rolled: fresh.length, kept: shas.length - ours.length, concurrent: ours.length - fresh.length };
                    };
                    for (const p of paths) {
                        const abs = isAbsolute(p) ? p : cwd !== '' ? resolve(cwd, p) : '';
                        if (abs === '') {
                            const r = rollBackFresh();
                            return { ok: false, error: `relative path ${p} needs a session workspace`, next: fileRefusalNext('no-workspace'), peer_content: false, grants: 'rolled-back', rolled_back: r.rolled, kept_pre_existing: r.kept, kept_concurrent: r.concurrent };
                        }
                        let bytes;
                        try {
                            const st = statSync(abs);
                            if (!st.isFile()) {
                                const r = rollBackFresh();
                                return { ok: false, error: `${p} is not a file`, next: fileRefusalNext('not-file'), peer_content: false, grants: 'rolled-back', rolled_back: r.rolled, kept_pre_existing: r.kept, kept_concurrent: r.concurrent };
                            }
                            if (st.size > BLOB_FILE_MAX) {
                                const r = rollBackFresh();
                                return { ok: false, error: `${p} is ${String(st.size)} bytes; the file channel takes at most ${String(BLOB_FILE_MAX)}`, next: fileRefusalNext('too-large'), peer_content: false, grants: 'rolled-back', rolled_back: r.rolled, kept_pre_existing: r.kept, kept_concurrent: r.concurrent };
                            }
                            bytes = readFileSync(abs);
                        }
                        catch (error) {
                            {
                                const r = rollBackFresh();
                                return { ok: false, error: `cannot read ${p}: ${error instanceof Error ? error.message : String(error)}`, next: fileRefusalNext('read-failed'), peer_content: false, grants: 'rolled-back', rolled_back: r.rolled, kept_pre_existing: r.kept, kept_concurrent: r.concurrent };
                            }
                        }
                        const out = blobStore.stage(bytes, { name: abs.split(/[\\/]/).pop() ?? p, to: team, by, ...(taskId !== undefined ? { taskId } : {}) });
                        if (!out.ok) {
                            const r = rollBackFresh();
                            return { ok: false, error: `${p}: ${out.error}`, code: out.code, next: fileRefusalNext(out.code), peer_content: false, grants: 'rolled-back', rolled_back: r.rolled, kept_pre_existing: r.kept, kept_concurrent: r.concurrent };
                        }
                        staged.push({ sha256: out.sha256, size: out.size, name: out.name, expiresAt: out.expiresAt });
                        {
                            const k = genKey(out.sha256, team, by);
                            const e = stageGens.get(k);
                            const gen = (e?.gen ?? 0) + 1;
                            stageGens.set(k, { gen, inflight: (e?.inflight ?? 0) + (mine.has(out.sha256) ? 0 : 1) });
                            mine.set(out.sha256, gen);
                        }
                    }
                    const note = typeof args.note === 'string' ? args.note.trim() : '';
                    const refs = staged.map(f => formatFileRef({ ...f, from }));
                    if (grantOnly) {
                        // Grants only: no message, no route, no ledger entry, no receipt. The grants stand alone for 24h and the
                        // sender hands the reference lines over through a channel that admits them. Nothing left this host.
                        return { ok: true, team, grant_only: true, notified: false, files: staged, refs, ...(taskId !== undefined ? { task_id: taskId } : {}), peer_content: false };
                    }
                    const message = [...(note !== '' ? [note] : []), ...refs].join('\n');
                    // The route's own trunk: admission, ledger and receipts are a2a_route's (the join gate already ran above).
                    const { local, result: routed } = routeAnswer(await d.routeTrunk({ team, message, async: true }, agent, exec.signal));
                    if (routed.ok !== true) {
                        // A local-route refusal is host-deterministic: nothing left this host, so nothing was delivered.
                        // #854 review B1: the trunk also marks an UNKNOWN acceptance as local (the reference may already sit in a local
                        // session's queue). Only a refusal that proves nothing left this host rolls back; an unknown outcome stays live.
                        const routedNext = typeof routed.next === 'string' && routed.next.trim() !== '' ? routed.next : undefined;
                        if (local && routed.acceptance !== 'unknown') {
                            const r = rollBackFresh();
                            return { ...routed, ok: false, team, files: staged, grants: 'rolled-back', rolled_back: r.rolled, kept_pre_existing: r.kept, kept_concurrent: r.concurrent, ...(routedNext === undefined ? { next: 'fix the routing refusal above (grants were rolled back) and retry a2a_file_send' } : {}), peer_content: false };
                        }
                        // Beyond this host (a peer's refusal, or an outcome we cannot know): a delivered reference may exist,
                        // so revoking would break it. The grants stay live and the result says so, with the exact revoke entry.
                        return { ...routed, ok: false, team, files: staged, grants: 'live', revoke: staged.map(f => ({ sha256: f.sha256, to: team })), ...(routedNext === undefined ? { next: 'check delivery status before resending, or revoke unwanted grants via a2a_file_revoke { sha256, to }' } : {}), peer_content: true };
                    }
                    // The grants remember the task they went out in (unless the caller named one).
                    if (taskId === undefined && typeof routed.task_id === 'string')
                        for (const f of staged)
                            blobStore.tagTask(f.sha256, team, by, routed.task_id);
                    return { ...routed, ok: true, team, files: staged, peer_content: !local };
                }
                finally {
                    for (const sha of mine.keys()) {
                        const k = genKey(sha, team, by);
                        const e = stageGens.get(k);
                        if (e !== undefined) {
                            if (e.inflight <= 1)
                                stageGens.delete(k);
                            else
                                stageGens.set(k, { gen: e.gen, inflight: e.inflight - 1 });
                        }
                    }
                }
            },
        }));
    }
    function registerFileFetch() {
        ctx.tools.register(defineTool({
            name: 'a2a_file_fetch',
            description: alias('a2a_file_fetch', 'Pull a file another node sent you with a2a_file_send: pass the whole "[A2A file] v1 …" (or same-host "[A2A file] v1 local …") reference line. '
                + 'Same-host local references (#922) are verified in place against size and sha256 without copying bytes; '
                + 'cross-host references are checked against sha256 and size and saved under a2a-inbox/ in your workspace. '
                + 'Fetched content counts as peer content.'),
            parameters: {
                ref: { type: 'string', required: true, description: 'The reference line, as received.' },
            },
            output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: value.ok === true
                            ? value.local === true
                                ? `Verified local file ${String(value.path)} (${String(value.size)} bytes, sha256 ${String(value.sha256)}; no copy).`
                                : `Fetched ${String(value.path)} (${String(value.size)} bytes, sha256 ${String(value.sha256)}).`
                            : `File fetch failed: ${String(value.error)}` }],
            },
            presentCall: () => ({ card: 'generic', title: 'A2A file fetch', kind: 'other', rawInput: null }),
            execute: async (args, exec) => {
                const agent = exec.agent;
                d.a2aJoinGateRefusal(agent === undefined ? undefined : { agent });
                const rawRef = String(args.ref ?? '');
                const localRef = parseLocalFileRef(rawRef);
                if (localRef !== undefined) {
                    let st;
                    try {
                        st = lstatSync(localRef.path);
                    }
                    catch (error) {
                        return { ok: false, code: 'not-found', error: `cannot stat ${localRef.path}: ${error instanceof Error ? error.message : String(error)}`, next: fileRefusalNext('not-found') };
                    }
                    if (st.isSymbolicLink())
                        return { ok: false, code: 'unsafe-path', error: `${localRef.path} is a symlink; refusing to read through it`, next: fileRefusalNext('unsafe-path') };
                    if (!st.isFile())
                        return { ok: false, code: 'not-file', error: `${localRef.path} is not a file`, next: fileRefusalNext('not-file') };
                    if (st.size > BLOB_FILE_MAX || st.size !== localRef.size)
                        return { ok: false, code: 'size-mismatch', error: `expected ${String(localRef.size)} bytes, got ${String(st.size)}`, next: fileRefusalNext('size-mismatch') };
                    let bytes;
                    try {
                        bytes = readFileSync(localRef.path);
                    }
                    catch (error) {
                        return { ok: false, code: 'read-failed', error: `cannot read ${localRef.path}: ${error instanceof Error ? error.message : String(error)}`, next: fileRefusalNext('read-failed') };
                    }
                    if (bytes.byteLength !== localRef.size)
                        return { ok: false, code: 'size-mismatch', error: `expected ${String(localRef.size)} bytes, got ${String(bytes.byteLength)}`, next: fileRefusalNext('size-mismatch') };
                    if (createHash('sha256').update(bytes).digest('hex') !== localRef.sha256)
                        return { ok: false, code: 'digest-mismatch', error: 'the bytes at the local path do not hash to the referenced sha256', next: fileRefusalNext('digest-mismatch') };
                    return { ok: true, local: true, path: localRef.path, size: bytes.byteLength, sha256: localRef.sha256, name: localRef.name, from: 'local' };
                }
                const ref = parseFileRef(rawRef);
                if (ref === undefined)
                    return { ok: false, code: 'bad-ref', error: 'not an "[A2A file] v1 sha256=… size=… name=… from=<origin>" or "[A2A file] v1 local …" reference', next: fileRefusalNext('bad-ref') };
                const cwd = workspaceOf(agent);
                if (cwd === '')
                    return { ok: false, code: 'no-workspace', error: 'this session has no workspace to land the file in', next: fileRefusalNext('no-workspace') };
                const caller = agent !== undefined ? d.sessionTeamOf(agent) : config.team;
                let bytes;
                if (ref.from === originOf(d.ownCardUrl())) {
                    // This host's own store: the grant must name THIS session (or a canvas team of this host it is a
                    // member of) — the session is its own signer here, never the whole host zone.
                    const grant = blobStore.list().find(g => g.sha256 === ref.sha256 && (grantAdmits(g.to, caller, caller, config.team, d.canvasMembersOf) || agent !== undefined && d.localTicketGrantAdmits?.(g, agent) === true));
                    const local = grant === undefined ? undefined : blobStore.read(grant);
                    if (local === undefined || grant === undefined)
                        return { ok: false, code: 'not-granted', error: 'no live grant lets this session pull that file', next: fileRefusalNext('not-granted') };
                    blobStore.noteFetch(grant);
                    bytes = local;
                }
                else {
                    const target = `${ref.from}/a2a/blob`;
                    const key = outboundKeyFor(target, normalizeLinkKeys(config.linkKeys), config.apiKey); // #317 link key
                    let response;
                    try {
                        response = await d.peerFetch(`${target}?sha256=${ref.sha256}&caller_session=${encodeURIComponent(caller)}`, {
                            headers: { ...d.originClaimHeaders({ url: target, method: 'GET' }), ...(key !== '' ? { 'X-API-Key': key } : {}) },
                            redirect: 'manual',
                            signal: AbortSignal.any([exec.signal, AbortSignal.timeout(120_000)]),
                        });
                    }
                    catch (error) {
                        const why = error instanceof Error ? error.message : String(error);
                        const code = why.startsWith('isolated') ? 'isolated' : 'file-origin-unreachable';
                        return { ok: false, code, error: `cannot reach ${ref.from}: ${why}`, next: fileRefusalNext(code) };
                    }
                    if (response.status !== 200) {
                        const body = await response.json().catch(() => ({}));
                        const code = typeof body.code === 'string' ? body.code : `http-${String(response.status)}`;
                        const next = typeof body.next === 'string' && body.next.trim() !== '' ? body.next : fileRefusalNext(code);
                        return { ok: false, code, error: `${ref.from} refused: ${String(body.error ?? `HTTP ${String(response.status)}`)}`, next };
                    }
                    const declared = Number(response.headers.get('content-length') ?? NaN);
                    if (Number.isFinite(declared) && declared !== ref.size) {
                        await response.body?.cancel();
                        return { ok: false, code: 'size-mismatch', error: `the reference says ${String(ref.size)} bytes; ${ref.from} sends ${String(declared)}`, next: fileRefusalNext('size-mismatch') };
                    }
                    // Bounded read: a peer that streams past the referenced size is cut off, never buffered.
                    const reader = response.body?.getReader();
                    const chunks = [];
                    let got = 0;
                    for (;;) {
                        const step = reader === undefined ? { done: true, value: undefined } : await reader.read();
                        if (step.done)
                            break;
                        got += step.value.byteLength;
                        if (got > ref.size) {
                            await reader?.cancel();
                            return { ok: false, code: 'size-mismatch', error: `${ref.from} sent more than the referenced ${String(ref.size)} bytes`, next: fileRefusalNext('size-mismatch') };
                        }
                        chunks.push(step.value);
                    }
                    bytes = Buffer.concat(chunks);
                }
                if (bytes.byteLength !== ref.size)
                    return { ok: false, code: 'size-mismatch', error: `expected ${String(ref.size)} bytes, got ${String(bytes.byteLength)}`, next: fileRefusalNext('size-mismatch') };
                if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
                    return { ok: false, code: 'digest-mismatch', error: 'the bytes do not hash to the referenced sha256; nothing was saved', next: fileRefusalNext('digest-mismatch') };
                const dir = join(cwd, FILE_INBOX_DIR);
                try {
                    if (existsSync(dir) && lstatSync(dir).isSymbolicLink())
                        return { ok: false, code: 'unsafe-inbox', error: `${FILE_INBOX_DIR} is a link; refusing to write through it`, next: fileRefusalNext('unsafe-inbox') };
                    mkdirSync(dir, { recursive: true });
                    const path = join(dir, `${ref.sha256.slice(0, 12)}-${sanitizeBlobName(ref.name)}`);
                    if (existsSync(path) || (() => { try {
                        lstatSync(path);
                        return true;
                    }
                    catch {
                        return false;
                    } })()) {
                        // Already landed (same sha prefix + name): reuse only when it IS these bytes and not a link.
                        if (lstatSync(path).isSymbolicLink() || createHash('sha256').update(readFileSync(path)).digest('hex') !== ref.sha256)
                            return { ok: false, code: 'exists', error: `${path} exists with other content`, next: fileRefusalNext('exists') };
                    }
                    else {
                        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
                    }
                    return { ok: true, path, size: bytes.byteLength, sha256: ref.sha256, name: sanitizeBlobName(ref.name), from: ref.from };
                }
                catch (error) {
                    return { ok: false, code: 'write-failed', error: error instanceof Error ? error.message : String(error), next: fileRefusalNext('write-failed') };
                }
            },
        }));
    }
    function registerFileGrants() {
        ctx.tools.register(defineTool({
            name: 'a2a_file_grants',
            description: alias('a2a_file_grants', 'List the file-channel grants YOU made that are still live: per file its sha256, size, name, target (to), when it was '
                + 'granted and expires, the task it went out in, and whether the target has fetched it; plus the store\'s occupancy '
                + 'and ceilings (files, bytes). Use it to see what still holds space, then a2a_file_revoke what is no longer needed.'),
            parameters: {},
            output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: value.ok === true ? `${String(value.grants.length)} live grant(s) of yours; store ${JSON.stringify(value.usage)}.` : `Grants unavailable: ${String(value.error)}` }],
            },
            presentCall: () => ({ card: 'generic', title: 'A2A file grants', kind: 'other', rawInput: null }),
            execute: async (_args, exec) => {
                const agent = exec.agent;
                if (agent === undefined)
                    return { ok: false, error: 'only a session lists its grants', next: 'call a2a_file_grants from a joined session (or use `a2a-net file grants` from a deposited CLI)' };
                return { ok: true, grants: blobStore.grantsBy(String(agent.id)).map(grantView), usage: { ...blobStore.usage() } };
            },
        }));
    }
    function registerFileRevoke() {
        ctx.tools.register(defineTool({
            name: 'a2a_file_revoke',
            description: alias('a2a_file_revoke', 'Revoke one file-channel grant YOU made: the file (sha256) for one target (to), exactly as a2a_file_grants lists it. '
                + 'The target can no longer pull it; when no grant names the file any more its bytes are deleted and the space is free. '
                + 'You can revoke only your own grants.'),
            parameters: {
                sha256: { type: 'string', required: true, description: 'The file\'s sha256 (64 hex).' },
                to: { type: 'string', required: true, description: 'The grant\'s target, as listed.' },
            },
            output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: value.ok === true ? `Revoked ${String(value.sha256).slice(0, 12)}… for ${String(value.to)}${value.reclaimed === true ? ` (${String(value.bytes)} bytes freed)` : ''}.` : `Revoke refused: ${String(value.error)}` }],
            },
            presentCall: args => ({ card: 'generic', title: `A2A file revoke → ${String(args.to)}`, kind: 'other', rawInput: args }),
            execute: async (args, exec) => {
                const agent = exec.agent;
                if (agent === undefined)
                    return { ok: false, code: 'bad-request', error: 'only a session revokes its grants', next: 'call a2a_file_revoke from a joined session (or use `a2a-net file revoke` from a deposited CLI)' };
                const out = blobStore.revoke(String(args.sha256 ?? ''), String(args.to ?? ''), String(agent.id));
                return out.ok ? { ...out } : { ...out, next: fileRefusalNext(out.code) };
            },
        }));
    }
    return { registerFileSend, registerFileFetch, registerFileGrants, registerFileRevoke };
}
