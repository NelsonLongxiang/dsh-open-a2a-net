/**
 * #91 file channel, slice F1b (docs/design/file-channel.md §3.2, §3.4, §5): the two HTTP faces
 * over the sender host's {@link BlobStore}.
 *
 * - `GET /a2a/blob?sha256=<hex>&caller_session=<label>` — the PULL face. Admission is the same
 *   reading the delivery face gives `已验证来源`: an OriginClaim that verifies, and for a host the
 *   audience-bound (v2) form signed from a ROOT card URL whose zone covers `caller_session`; a
 *   deposited CLI identity proves its own handle. The caller must then match a live grant's `to`:
 *   the caller's own label, the signer host itself or one of its canvas teams, or a canvas team of
 *   THIS host the caller itself is a member of ({@link grantAdmits}).
 *   A refusal never says whether the blob exists. Pulls are rate-limited per proven signer.
 * - `POST /__dsh_a2a/blob?to=<team>&name=<file>[&task_id=<id>]` — the control-gated STAGE face (CLI
 *   `file send`, design §3.4): raw bytes in, a grant out. No peer can write into the store.
 * - `POST /a2a/blob-stage` — a deposited CLI identity stages a file AS ITSELF (#692 review F2): the body is one
 *   JSON line `{ to, name, task_id? }`, a newline, then the bytes, and the whole body is covered by the identity's
 *   signed, body-bound OriginClaim. The grant's sender is the handle the signature proves. The control stage face
 *   above records its grants under the operator namespace `control`: a control key proves no particular identity,
 *   so its `by` query is not taken.
 * - `POST /a2a/blob-grants` `{ op: 'list' }` | `{ op: 'revoke', sha256, to }` — a deposited CLI identity
 *   manages ITS OWN grants (market request 2026-11-14). It takes a signed, body-bound CLI OriginClaim:
 *   the sender is the handle the claim proves, never a field of the body. Revoking another sender's
 *   grant is answered as a missing one.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/files
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Config } from '../index.ts'
import { LOCAL_TICKET_BLOB_PREFIX, BLOB_FILE_MAX, formatFileRef, type BlobGrant, type BlobStore } from '../blob-store.ts'
import type { CanvasStore } from '../canvas-store.ts'
import { isRootOriginUrl, originClaimRefusalNext, unknownHostText } from '../origin-claim.ts'
import { claimCovers } from '../task-auth.ts'
import { splitQualifiedMember } from '../canvas-member.ts'
import type { OriginClaimResult } from './wire.ts'
import { attended, registerFace } from './route-policy.ts'

/** Pulls per proven signer (host zone or CLI handle) in a sliding minute (design §8; the FloodGuard figure). */
export const BLOB_PULLS_PER_MINUTE = 16
/** Distinct signers the pull limiter remembers; a full table refuses new signers rather than forgetting live ones. */
const PULL_CALLERS_MAX = 1024

/**
 * #282 S1: map a file-channel refusal code to one concrete next step the caller can take.
 * Keeps `not-granted` non-oracle (never hints whether a blob exists or expired).
 *
 * This catalog is shared by the pull face (GET /a2a/blob), the session tools, the control face and the signed
 * CLI stage face, so the default text must hold for every one of them. `caller: 'cli'` selects the two entries whose
 * correct action depends on WHO is calling; only the signed stage face passes it.
 */
export function fileRefusalNext(code: string, caller?: 'cli', reason?: string): string {
  switch (code) {
    // The stage face refuses a linked peer key from a CLI identity, so a CLI caller must configure its home host key.
    // A session pulling cross-host (a2a_file_pull) uses a link key, for which the generic text is the right one.
    case 'unauthorized':
      return caller === 'cli'
        ? 'configure this CLI with the home host apiKey (A2A_KEY or --key) and retry'
        : 'pass this host apiKey or a linked peer key in X-API-Key'
    case 'untrusted-origin':
      return originClaimRefusalNext(reason) ?? 'retry with a signed, audience-bound OriginClaim (for CLI stage/grants, run `a2a-net publish` on your home host first)'
    case 'unknown-host': return 'ask the owner of the host that holds the file to list this host in its `peers`, or to pair the two hosts, then retry'
    case 'not-granted': return 'ask the sender to run a2a_file_send / `a2a-net file send` targeting your handle or canvas team'
    case 'rate-limited': return 'wait up to 60 seconds before retrying this file pull'
    case 'gone': return 'ask the sender to re-stage the file and send a fresh reference'
    case 'too-large': return `split or compress the file to at most ${String(BLOB_FILE_MAX)} bytes and retry`
    // A grant belongs to whoever staged it. The signed stage face stages as the CLI identity, whose grants only the
    // CLI commands reach; the session tools stage as the agent and the control face as the operator.
    case 'full':
      return caller === 'cli'
        ? 'run `a2a-net file grants --json` with this same identity, revoke unused grants with `a2a-net file revoke <sha256> <to>`; operator grants from the control face must be revoked by that operator, or wait for expiry'
        : 'free blob store space by revoking unused grants via a2a_file_grants / a2a_file_revoke (or wait for expired grants to clear)'
    case 'not-found': return 'check the file path or run a2a_file_grants / `a2a-net file grants` to verify a live grant exists'
    case 'bad-ref': return 'copy the exact "[A2A file] v1 sha256=… size=… name=… from=<origin>" or "[A2A file] v1 local …" line from the sender\'s message'
    case 'no-workspace': return 'open or attach a session workspace (or pass an absolute path) and retry'
    case 'isolated': return 'disable isolated mode on this host or transfer the file from a connected host'
    case 'file-origin-unreachable': return 'verify the sender host is reachable with a2a_probe / a2a_status, then retry a2a_file_fetch'
    case 'size-mismatch':
    case 'digest-mismatch': return 'ask the sender to re-stage the file and send a fresh reference (do not use modified bytes)'
    case 'unsafe-path':
    case 'unsafe-inbox': return 'replace the symlink with a regular file or directory and retry'
    case 'exists': return 'remove or rename the conflicting file under a2a-inbox/ and retry a2a_file_fetch'
    case 'not-file': return 'pass the path to a regular file (not a directory) and retry'
    case 'bad-path': return 'rename or move the file to a path without control characters or whitespace-only segments and retry'
    case 'read-failed': return 'check that the file exists and is readable by this host, then retry'
    case 'write-failed': return 'check workspace disk space and permissions for a2a-inbox/, then retry'
    case 'bad-request': return 'fix the request arguments (sha256, target team, or JSON payload) and retry'
    default: return 'inspect the error above and retry with valid file-channel parameters'
  }
}

export interface FileFaceDeps {
  readonly ctx: Context
  readonly config: Pick<Config, 'apiKey' | 'team'>
  readonly blobStore: BlobStore
  /** This host's origin as its card names it; '' until it publishes one. */
  readonly ownOrigin?: () => string
  readonly canvasStore: Pick<CanvasStore, 'membersOf'> & Partial<Pick<CanvasStore, 'ownerKeyOf'>>
  readonly verifyOriginClaim: (req: IncomingMessage, options?: { readonly cli?: boolean; readonly rawBody?: Uint8Array }) => Promise<OriginClaimResult>
  /** Whether this host knows the host that signed: a signature that holds is no more than that. */
  readonly knownHost: (req: IncomingMessage, claim: Extract<OriginClaimResult, { ok: true }>) => Promise<boolean>
  /** #317: the peer-face key gate — this host's apiKey, or a link key from the verified peer it belongs to. */
  readonly peerKeyAdmits: (req: IncomingMessage, rawBody?: Uint8Array) => Promise<boolean>
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly recordActivity: (dir: 'in' | 'out', team: string, peer: string, ok: boolean) => void
  readonly now?: () => number
}

/**
 * Whether a grant's target lets this proven caller pull (design §3.2). For a HOST signer: the
 * caller's own label; the signer host itself (a grant to the whole zone); one of the signer host's
 * canvas teams (`<signer>/canvas/<name>` — that host answers for its own membership); or a canvas
 * team of THIS host (`<zone>/canvas/<name>`; another host's same-named team is a different team) of
 * which the caller ITSELF is a member. A grant to one session is not another session's, even on the
 * same host (#91 F2: the honest host's tool names the pulling session, so a mistake cannot cross
 * sessions). A CLI handle is an identity, never a zone (review of PR #208 R1): only its own grant.
 * `caller` is already proven by `signer`.
 */
export function grantAdmits(to: string, caller: string, signer: string, zone: string, localCanvasMembers: (name: string) => readonly string[], cli = false): boolean {
  if (to.startsWith(LOCAL_TICKET_BLOB_PREFIX)) return false // #983: internal local ticket grants never cross the HTTP face
  if (to === caller) return true
  if (cli) return false
  if (to === signer) return true
  const own = `${signer}/canvas/`
  if (to.startsWith(own) && to.length > own.length) return true
  const prefix = `${zone}/canvas/`
  return to.startsWith(prefix) && to.length > prefix.length && localCanvasMembers(to.slice(prefix.length)).includes(caller)
}

/**
 * Register the pull face and the stage face on the shared web server.
 * @param d - the captures listed on {@link FileFaceDeps}.
 */
export function registerFileFaces(webServer: WebServer, d: FileFaceDeps): void {
  const { ctx, config, blobStore, canvasStore, verifyOriginClaim, knownHost, peerKeyAdmits, controlRoute, recordActivity } = d
  const now = d.now ?? (() => Date.now())
  const pulls = new Map<string, number[]>()
  const json = (res: ServerResponse, status: number, body: Record<string, unknown>): void => {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
  }
  /** One more pull for a proven signer inside the minute, or false when it is over budget (or the table is full). */
  const takePull = (signer: string): boolean => {
    const at = now()
    for (const [key, times] of pulls) if (times.every(t => at - t >= 60_000)) pulls.delete(key)
    const recent = (pulls.get(signer) ?? []).filter(t => at - t < 60_000)
    if (recent.length >= BLOB_PULLS_PER_MINUTE) return false
    if (!pulls.has(signer) && pulls.size >= PULL_CALLERS_MAX) return false
    pulls.set(signer, [...recent, at])
    return true
  }

  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/a2a/blob',
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'GET is the only method on this face', next: 'send GET /a2a/blob?sha256=<64hex>&caller_session=<label>' }); return }
      if (!await peerKeyAdmits(req)) {
        json(res, 401, { ok: false, error: 'unauthorized: X-API-Key required (apiKey is configured)', next: fileRefusalNext('unauthorized') })
        return
      }
      const url = new URL(req.url ?? '/', 'http://x')
      const sha256 = url.searchParams.get('sha256') ?? ''
      const caller = url.searchParams.get('caller_session') ?? ''
      const refuse = (status: number, code: string, error: string, next = fileRefusalNext(code)): void => {
        recordActivity('in', 'blob', caller === '' ? 'anonymous' : caller, false)
        json(res, status, { ok: false, code, error, next })
      }
      if (caller === '') { refuse(403, 'untrusted-origin', 'caller_session is required', 'pass ?caller_session=<handle> together with a signed, audience-bound OriginClaim'); return }
      const claim = await verifyOriginClaim(req, { cli: true })
      if (!claim.ok) { refuse(403, 'untrusted-origin', `OriginClaim verification failed (${claim.reason}) — a file is pulled only with a signed envelope`, fileRefusalNext('untrusted-origin', undefined, claim.reason)); return }
      // A deposited CLI handle proves exactly itself (R1: `H/child` is not H); a host proves its zone.
      const proven = claim.cli === true
        ? caller === claim.caller
        : claim.bound === true && isRootOriginUrl(claim.callerUrl) && claimCovers(caller, claim.caller)
      if (!proven) { refuse(403, 'untrusted-origin', 'the envelope does not prove this caller (it must be the audience-bound form, signed from a root card URL whose zone covers caller_session)'); return }
      if (claim.cli !== true && !await knownHost(req, claim)) { refuse(403, 'unknown-host', unknownHostText(caller, claim.callerUrl)); return }
      const grant = blobStore.list().find(g => g.sha256 === sha256 && grantAdmits(g.to, caller, claim.caller, config.team, name => canvasStore.membersOf(name).flatMap(ref => { const member = splitQualifiedMember(ref); return member ? (canvasStore.ownerKeyOf?.(ref) === claim.card.publicKey ? [member.handle] : []) : [ref] }), claim.cli === true))
      // One answer for "no such blob", "expired" and "not yours": a refusal is no existence oracle.
      if (grant === undefined) { refuse(403, 'not-granted', 'no live grant lets this caller pull that file'); return }
      // Budgeted by the PROVEN signer (a host zone or a CLI handle), never the self-described label (R1).
      if (!takePull(claim.caller)) { refuse(429, 'rate-limited', `at most ${String(BLOB_PULLS_PER_MINUTE)} pulls per signer per minute`); return }
      const bytes = blobStore.read(grant)
      if (bytes === undefined) { refuse(410, 'gone', 'the file is no longer stored on this host'); return }
      recordActivity('in', 'blob', caller, true)
      blobStore.noteFetch(grant)
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.byteLength, 'X-A2A-Blob-Sha256': grant.sha256, 'X-A2A-Blob-Name': encodeURIComponent(grant.name) })
      res.end(bytes)
    },
  }), 'a2a: file-channel pull face')

  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/blob',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST raw bytes with ?to=<team>&name=<file>', next: 'send POST /__dsh_a2a/blob?to=<team>&name=<file> with raw file bytes' }); return }
      const url = new URL(req.url ?? '/', 'http://x')
      const to = url.searchParams.get('to') ?? ''
      const name = url.searchParams.get('name') ?? 'file'
      // #692 review F2: a control key proves no particular sender — its grants are the operator's, never an identity's.
      const by = 'control'
      const taskId = url.searchParams.get('task_id') ?? undefined
      const declared = Number(req.headers['content-length'] ?? NaN)
      if (Number.isFinite(declared) && declared > BLOB_FILE_MAX) { json(res, 413, { ok: false, code: 'too-large', error: `the file channel takes at most ${String(BLOB_FILE_MAX)} bytes`, next: fileRefusalNext('too-large') }); req.resume(); return }
      const chunks: Buffer[] = []
      let size = 0
      let over = false
      req.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > BLOB_FILE_MAX) { over = true; return }
        if (!over) chunks.push(chunk)
      })
      req.on('end', () => attended(res, ctx, () => {
        if (over) { json(res, 413, { ok: false, code: 'too-large', error: `the file channel takes at most ${String(BLOB_FILE_MAX)} bytes`, next: fileRefusalNext('too-large') }); return }
        const staged = blobStore.stage(Buffer.concat(chunks), { name, to, by, ...(taskId !== undefined ? { taskId } : {}) })
        // The reference names this host as its card does, which a page reached by another address cannot know.
        const from = d.ownOrigin?.() ?? ''
        json(res, staged.ok ? 200 : staged.code === 'too-large' ? 413 : staged.code === 'full' ? 507 : 400, { ...staged, ...(!staged.ok ? { next: staged.code === 'full' ? 'ask the host operator to free blob store space, or wait for grants to expire before retrying' : fileRefusalNext(staged.code) } : from !== '' ? { ref: formatFileRef({ sha256: staged.sha256, size: staged.size, name: staged.name, from }) } : {}) })
      }))
    }),
  }), 'a2a: file-channel stage face')

  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/a2a/blob-stage',
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST one JSON line { to, name, task_id? }, a newline, then the bytes', next: 'send POST /a2a/blob-stage with one JSON header line, a newline, and raw bytes' }); return }
      const declared = Number(req.headers['content-length'] ?? NaN)
      const cap = BLOB_FILE_MAX + 4096
      if (Number.isFinite(declared) && declared > cap) { json(res, 413, { ok: false, code: 'too-large', error: `the file channel takes at most ${String(BLOB_FILE_MAX)} bytes`, next: fileRefusalNext('too-large') }); req.resume(); return }
      const chunks: Buffer[] = []
      let size = 0
      let over = false
      req.on('data', (chunk: Buffer) => { size += chunk.byteLength; if (size > cap) { over = true; return } chunks.push(chunk) })
      req.on('end', () => {
        void (async () => {
          if (over) { json(res, 413, { ok: false, code: 'too-large', error: `the file channel takes at most ${String(BLOB_FILE_MAX)} bytes`, next: fileRefusalNext('too-large') }); return }
          const rawBody = Buffer.concat(chunks)
          if (!await peerKeyAdmits(req, rawBody)) { json(res, 401, { ok: false, error: 'unauthorized: X-API-Key required (apiKey is configured)', next: fileRefusalNext('unauthorized', 'cli') }); return }
          const claim = await verifyOriginClaim(req, { cli: true, rawBody })
          if (!claim.ok || claim.cli !== true || claim.bodyBound !== true) {
            recordActivity('in', 'blob-stage', String(req.headers['x-a2a-caller'] ?? 'unknown'), false)
            json(res, 403, { ok: false, code: 'untrusted-origin', error: `a deposited CLI identity's signed, body-bound OriginClaim is required (${claim.ok ? 'not a body-bound CLI claim' : claim.reason})`, next: fileRefusalNext('untrusted-origin', 'cli', claim.ok ? undefined : claim.reason) })
            return
          }
          const newline = rawBody.indexOf(0x0a)
          let meta: { to?: unknown; name?: unknown; task_id?: unknown }
          try { meta = JSON.parse(rawBody.subarray(0, newline < 0 ? 0 : newline).toString('utf8')) as typeof meta } catch { meta = {} }
          if (newline < 0 || newline > 4096 || typeof meta.to !== 'string' || meta.to === '' || (meta.name !== undefined && typeof meta.name !== 'string') || (meta.task_id !== undefined && typeof meta.task_id !== 'string')) {
            json(res, 400, { ok: false, code: 'bad-request', error: 'the body starts with one JSON line { to, name, task_id? } and a newline', next: 'format the body as JSON { "to": "<team>", "name": "<file>" } + "\\n" + file bytes (or use `a2a-net file send`)' })
            return
          }
          const staged = blobStore.stage(rawBody.subarray(newline + 1), { name: meta.name ?? 'file', to: meta.to, by: claim.caller, ...(meta.task_id !== undefined ? { taskId: meta.task_id } : {}) })
          recordActivity('in', 'blob-stage', claim.caller, staged.ok)
          const from = d.ownOrigin?.() ?? ''
          json(res, staged.ok ? 200 : staged.code === 'too-large' ? 413 : staged.code === 'full' ? 507 : 400, { ...staged, ...(!staged.ok ? { next: fileRefusalNext(staged.code, 'cli') } : from !== '' ? { ref: formatFileRef({ sha256: staged.sha256, size: staged.size, name: staged.name, from }) } : {}) })
        })().catch(error => { json(res, 500, { ok: false, error: String(error), next: 'retry staging or check host logs for storage errors' }) })
      })
    },
  }), 'a2a: file-channel signed stage face')

  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/a2a/blob-grants',
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST { op: "list" } or { op: "revoke", sha256, to }', next: 'send POST /a2a/blob-grants with JSON { "op": "list" } or { "op": "revoke", "sha256": "...", "to": "..." }' }); return }
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk: Buffer) => { size += chunk.byteLength; if (size <= 4096) chunks.push(chunk) })
      req.on('end', () => {
        void (async () => {
          if (size > 4096) { json(res, 413, { ok: false, error: 'payload too large', next: 'send a JSON control payload of at most 4096 bytes' }); return }
          const rawBody = Buffer.concat(chunks)
          if (!await peerKeyAdmits(req, rawBody)) { json(res, 401, { ok: false, error: 'unauthorized: X-API-Key required (apiKey is configured)', next: fileRefusalNext('unauthorized') }); return }
          let body: { op?: unknown; sha256?: unknown; to?: unknown }
          try { body = JSON.parse(rawBody.toString('utf8')) as typeof body } catch { json(res, 400, { ok: false, code: 'bad-request', error: 'not JSON', next: 'send valid JSON { "op": "list" } or { "op": "revoke", "sha256": "<64hex>", "to": "<team>" }' }); return }
          // The sender is who the signature proves: a deposited CLI identity, body-bound so a captured envelope cannot carry another op.
          const claim = await verifyOriginClaim(req, { cli: true, rawBody })
          if (!claim.ok || claim.cli !== true || claim.bodyBound !== true) {
            recordActivity('in', 'blob-grants', String(req.headers['x-a2a-caller'] ?? 'unknown'), false)
            json(res, 403, { ok: false, code: 'untrusted-origin', error: `a deposited CLI identity's signed, body-bound OriginClaim is required (${claim.ok ? 'not a body-bound CLI claim' : claim.reason})`, next: fileRefusalNext('untrusted-origin', 'cli', claim.ok ? undefined : claim.reason) })
            return
          }
          const by = claim.caller
          if (body.op === 'list') {
            recordActivity('in', 'blob-grants', by, true)
            json(res, 200, { ok: true, grants: blobStore.grantsBy(by).map(grantView), usage: blobStore.usage() })
            return
          }
          if (body.op === 'revoke') {
            const out = blobStore.revoke(String(body.sha256 ?? ''), String(body.to ?? ''), by)
            recordActivity('in', 'blob-grants', by, out.ok)
            json(res, out.ok ? 200 : out.code === 'not-found' ? 404 : 400, out.ok ? out : { ...out, next: fileRefusalNext(out.code) })
            return
          }
          json(res, 400, { ok: false, code: 'bad-request', error: 'op is list or revoke', next: 'pass op: "list" or op: "revoke" with sha256 and to' })
        })().catch(error => { json(res, 500, { ok: false, error: String(error), next: 'retry or check host logs' }) })
      })
    },
  }), 'a2a: file-channel grants face')
}

/** A grant as its sender sees it: no blob path, ISO times, whether the target fetched it. */
export function grantView(g: BlobGrant): Record<string, string | number | boolean> {
  return {
    sha256: g.sha256, size: g.size, name: g.name, to: g.to,
    grantedAt: new Date(g.grantedAt).toISOString(), expiresAt: new Date(g.expiresAt).toISOString(),
    fetched: (g.fetches ?? 0) > 0, fetches: g.fetches ?? 0,
    ...(g.firstFetchedAt !== undefined ? { firstFetchedAt: new Date(g.firstFetchedAt).toISOString() } : {}),
    ...(g.taskId !== undefined ? { taskId: g.taskId } : {}),
  }
}
