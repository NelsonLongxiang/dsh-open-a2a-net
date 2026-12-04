/**
 * `/__dsh_a2a/superagent/builder` (#903 S1 + S2): the owner's user scope reaches this host's team builders.
 * - S1 (read-only): `GET ?view=inventory` is the builder's own inventory (`orgInventory`: named fields only, never
 *   credentials, admission lists, MCP servers, tool grants, GitHub settings or file paths); `GET ?view=builders` lists
 *   the builder sessions.
 * - S2 (drafting requests, no execution): `POST { action: 'request', builder, scene, text, plan? }` delivers a host-marked
 *   `owner-delegate` message into a live builder session to draft a blueprint; `POST { action: 'answer', id, text }`
 *   follows up on the same thread; `GET ?view=thread&id=<id>` reads the thread's messages, builder replies, and drafted
 *   blueprints synchronously. None of these ever count as owner consent under TB4/D10.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/builder
 */
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { browserOwnerProof } from '../superagent/host/owner-proof.ts'
import { builderSessions, orgInventory, type DiffContext, type DiffTeamState, type InventoryInput } from '../superagent/host/builder-tools.ts'
import {
  buildBlueprintView,
  buildBuilderDelegateMessage,
  buildThreadView,
  evaluateBlueprintValidity,
  validateBlueprintReviewInput,
  validateBlueprintWithdrawInput,
  validateBuilderAnswerInput,
  validateBuilderRequestInput,
  type BuilderRequestStore,
} from '../superagent/host/builder-requests.ts'
import type { StaffingEntry } from '../superagent/host/staffing.ts'

const BUILDER_BODY_MAX_BYTES = 100_000

export interface BuilderRequestFaceDeps {
  readonly store: BuilderRequestStore
  readonly isBuilder: (sessionId: string) => boolean
  readonly deliver: (sessionId: string, message: UserMessage) => { ok: true } | { ok: false; status: number; code: string; error: string }
  readonly eventsOf: (sessionId: string) => readonly unknown[]
  readonly statusOf: (sessionId: string) => 'running' | 'idle' | 'offline'
}

export interface BuilderBlueprintFaceDeps {
  readonly getEntry: (id: string) => StaffingEntry | undefined
  readonly teamRules: (team: string) => DiffTeamState | undefined
  /** #968 I2: the host's current canvases and session state, so the page shows the same "现在" lines as the builder's tool. */
  readonly diffContext?: () => DiffContext
  readonly ruleRevision: (teamId: string, scope: string) => number | undefined
  readonly withdraw: (id: string, reason?: string) => { ok: true; entry: StaffingEntry } | { ok: false; code: string; error: string }
  readonly now?: () => number
}

interface BuilderFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly readJsonBody?: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void
  readonly inventory: () => InventoryInput
  /**
   * #906 review B2: the builder sessions — loaded ones running the builder preset, and the ones the host noted earlier
   * that are not loaded now (`live: false`); a session holding a team role is never one.
   */
  readonly roster: () => ReadonlyArray<{ readonly id: string; readonly live: boolean; readonly joined: boolean; readonly seenAt?: string }>
  readonly requests?: BuilderRequestFaceDeps
  readonly blueprints?: BuilderBlueprintFaceDeps
}

/**
 * Register the builder face.
 * @param server - the host's web server.
 * @param d - what the face needs.
 */
export function registerBuilderFace(server: WebServer, d: BuilderFaceDeps): void {
  d.ctx.effect(() => server.register({
    kind: 'exact',
    path: '/__dsh_a2a/superagent/builder',
    handler: d.controlRoute((req, res) => {
      const send = (status: number, value: unknown): void => { const payload = JSON.stringify(value); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload) }
      if (req.method !== 'GET' && req.method !== 'POST') { send(405, { ok: false, error: 'method must be GET or POST' }); return }
      let connection: unknown
      try { connection = d.ctx.get('connection') } catch { /* refused below */ }

      if (req.method === 'GET') {
        const proof = browserOwnerProof(connection, req)
        if (!proof.ok) { send(proof.status, proof); return }
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const view = params.get('view') ?? 'inventory'
        if (view === 'inventory') { send(200, { ok: true, ...orgInventory(d.inventory()) }); return }
        if (view === 'builders') {
          const inventory = d.inventory()
          const roster = d.roster()
          const seen = new Map(roster.map(row => [row.id, row.seenAt]))
          send(200, { ok: true, builders: builderSessions({ sessions: roster, isBuilder: () => true, nameOf: inventory.nameOf, staffing: inventory.staffing as never }).map(row => ({ ...row, ...(seen.get(row.session) !== undefined ? { seenAt: seen.get(row.session) } : {}) })) })
          return
        }
        if (view === 'thread') {
          if (d.requests === undefined) { send(404, { ok: false, code: 'unavailable', error: 'builder request threads are not enabled on this host' }); return }
          const id = (params.get('id') ?? '').trim()
          if (id === '') { send(400, { ok: false, code: 'id', error: 'id is required' }); return }
          const thread = d.requests.store.get(id)
          if (thread === undefined) { send(404, { ok: false, code: 'no-thread', error: `no builder request thread ${id}` }); return }
          const inventory = d.inventory()
          send(200, {
            ok: true,
            thread: buildThreadView(
              thread,
              d.requests.eventsOf(thread.builder),
              inventory.staffing as ReadonlyArray<{ id: string; state: string; summary?: string; at: string; ops?: readonly unknown[]; by?: { session?: string } }>,
              d.requests.statusOf(thread.builder),
            ),
          })
          return
        }
        if (view === 'blueprint') {
          if (d.blueprints === undefined) { send(404, { ok: false, code: 'unavailable', error: 'blueprint review view is not enabled on this host' }); return }
          const id = (params.get('id') ?? '').trim()
          if (id === '') { send(400, { ok: false, code: 'id', error: 'id is required' }); return }
          const entry = d.blueprints.getEntry(id)
          if (entry === undefined) { send(404, { ok: false, code: 'no-blueprint', error: `no blueprint ${id}` }); return }
          const nowMs = d.blueprints.now?.() ?? Date.now()
          send(200, {
            ok: true,
            blueprint: buildBlueprintView(entry, {
              teamRules: d.blueprints.teamRules,
              ...(d.blueprints.diffContext !== undefined ? { diffContext: d.blueprints.diffContext() } : {}),
              ruleRevision: d.blueprints.ruleRevision,
              review: d.requests?.store.reviewOf(entry.id),
              thread: d.requests?.store.boundThreadForBlueprint(entry.id, entry.by.session),
              nowMs,
            }),
          })
          return
        }
        send(400, { ok: false, code: 'view', error: 'view must be inventory, builders, thread, or blueprint' })
        return
      }

      const proof = browserOwnerProof(connection, req, { deferAudit: true })
      if (!proof.ok) { send(proof.status, proof); return }
      if (d.requests === undefined || d.readJsonBody === undefined) {
        send(405, { ok: false, error: 'S1 is read-only: GET ?view=inventory or ?view=builders' })
        return
      }
      const requester = proof.delegate !== undefined ? { id: proof.delegate.id, name: proof.delegate.name } : { id: null, name: 'browser-owner' }
      const requests = d.requests
      d.readJsonBody(req, res, (body) => {
        const fields = (body ?? {}) as Record<string, unknown>
        if (fields.action === 'request') {
          const checked = validateBuilderRequestInput({ builder: fields.builder, scene: fields.scene, text: fields.text, plan: fields.plan })
          if (!checked.ok) { send(400, checked); return }
          if (!requests.isBuilder(checked.builder)) {
            send(409, { ok: false, code: 'not-builder', error: 'target session is not a live team builder session' })
            return
          }
          const { thread, entry } = requests.store.prepareRequest({
            builder: checked.builder,
            scene: checked.scene,
            text: checked.text,
            ...(checked.plan !== undefined ? { plan: checked.plan } : {}),
            requester,
          })
          if (!proof.commit({ action: 'builder.request', target: thread.builder, requestId: thread.id, scene: thread.scene, ...(thread.plan !== undefined ? { plan: thread.plan } : {}) })) {
            send(503, { ok: false, code: 'audit-unavailable', error: 'could not write delegate audit record; nothing delivered' })
            return
          }
          const delivered = requests.deliver(checked.builder, buildBuilderDelegateMessage(thread, entry))
          if (!delivered.ok) { send(delivered.status, { ok: false, code: delivered.code, error: delivered.error }); return }
          requests.store.commitRequest(thread)
          send(200, {
            ok: true,
            id: thread.id,
            builder: thread.builder,
            scene: thread.scene,
            ...(thread.plan !== undefined ? { plan: thread.plan } : {}),
            delivered: true,
            at: entry.at,
          })
          return
        }
        if (fields.action === 'answer') {
          const checked = validateBuilderAnswerInput({ id: fields.id, text: fields.text })
          if (!checked.ok) { send(400, checked); return }
          const prepared = requests.store.prepareAnswer(checked.id, { text: checked.text, requester })
          if (prepared === undefined) { send(404, { ok: false, code: 'no-thread', error: `no builder request thread ${checked.id}` }); return }
          if (!requests.isBuilder(prepared.thread.builder)) {
            send(409, { ok: false, code: 'not-builder', error: 'target session is no longer a live team builder session' })
            return
          }
          if (!proof.commit({ action: 'builder.answer', target: prepared.thread.builder, requestId: prepared.thread.id })) {
            send(503, { ok: false, code: 'audit-unavailable', error: 'could not write delegate audit record; nothing delivered' })
            return
          }
          const delivered = requests.deliver(prepared.thread.builder, buildBuilderDelegateMessage(prepared.thread, prepared.entry))
          if (!delivered.ok) { send(delivered.status, { ok: false, code: delivered.code, error: delivered.error }); return }
          requests.store.commitAnswer(prepared.thread)
          send(200, {
            ok: true,
            id: prepared.thread.id,
            builder: prepared.thread.builder,
            delivered: true,
            at: prepared.entry.at,
          })
          return
        }
        if (fields.action === 'review') {
          if (d.blueprints === undefined) { send(404, { ok: false, code: 'unavailable', error: 'blueprint review is not enabled on this host' }); return }
          const checked = validateBlueprintReviewInput({ blueprint: fields.blueprint, sha256: fields.sha256, verdict: fields.verdict, notes: fields.notes })
          if (!checked.ok) { send(400, checked); return }
          const entry = d.blueprints.getEntry(checked.blueprint)
          if (entry === undefined) { send(404, { ok: false, code: 'no-blueprint', error: `no blueprint ${checked.blueprint}` }); return }
          if (entry.state !== 'awaiting') { send(409, { ok: false, code: 'not-awaiting', error: `blueprint ${entry.id} is ${entry.state}` }); return }
          if (checked.sha256 !== entry.hash) {
            send(409, { ok: false, code: 'hash-mismatch', error: `blueprint ${entry.id} hash mismatch (current ${entry.hash})`, currentSha256: entry.hash })
            return
          }
          const validity = evaluateBlueprintValidity(entry, d.blueprints.ruleRevision, d.blueprints.now?.() ?? Date.now())
          if (!validity.valid) {
            send(409, {
              ok: false,
              code: validity.expired ? 'expired' : 'stale-rules',
              error: validity.reasons.join('; '),
              validity,
            })
            return
          }
          if (!proof.commit({ action: 'builder.review', target: entry.id, verdict: checked.verdict, sha256: checked.sha256 })) {
            send(503, { ok: false, code: 'audit-unavailable', error: 'could not write delegate audit record; review not recorded' })
            return
          }
          const review = requests.store.recordReview({
            blueprint: entry.id,
            sha256: checked.sha256,
            verdict: checked.verdict,
            notes: checked.notes,
            reviewer: requester,
          })
          send(200, { ok: true, review, blueprint: { id: entry.id, state: entry.state, sha256: entry.hash } })
          return
        }
        if (fields.action === 'withdraw') {
          if (d.blueprints === undefined) { send(404, { ok: false, code: 'unavailable', error: 'blueprint withdraw is not enabled on this host' }); return }
          const checked = validateBlueprintWithdrawInput({ blueprint: fields.blueprint, reason: fields.reason })
          if (!checked.ok) { send(400, checked); return }
          const entry = d.blueprints.getEntry(checked.blueprint)
          if (entry === undefined) { send(404, { ok: false, code: 'no-blueprint', error: `no blueprint ${checked.blueprint}` }); return }
          if (entry.state !== 'awaiting') { send(409, { ok: false, code: 'not-awaiting', error: `blueprint ${entry.id} is ${entry.state}` }); return }
          if (proof.delegate !== undefined) {
            const thread = requests.store.boundThreadForBlueprint(entry.id, entry.by.session)
            if (thread === undefined || thread.requester.id === null || thread.requester.id !== proof.delegate.id) {
              send(403, { ok: false, code: 'not-requester', error: `delegate ${proof.delegate.name} did not request blueprint ${entry.id}` })
              return
            }
          }
          if (!proof.commit({ action: 'builder.withdraw', target: entry.id, ...(checked.reason !== undefined ? { reason: checked.reason } : {}) })) {
            send(503, { ok: false, code: 'audit-unavailable', error: 'could not write delegate audit record; blueprint not withdrawn' })
            return
          }
          const withdrawn = d.blueprints.withdraw(entry.id, checked.reason)
          if (!withdrawn.ok) { send(409, withdrawn); return }
          send(200, { ok: true, id: entry.id, state: withdrawn.entry.state, ...(withdrawn.entry.reason !== undefined ? { reason: withdrawn.entry.reason } : {}) })
          return
        }
        send(400, { ok: false, code: 'action', error: 'action must be request, answer, review, or withdraw' })
      }, BUILDER_BODY_MAX_BYTES)
    }),
  }), 'a2a: owner user scope — team builders')
}
