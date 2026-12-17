/**
 * The `/__dsh_a2a/nodes` face (docs/design/node-identity.md, slice N1).
 *
 * - GET rides the ordinary control trust (loopback or apiKey): the roster,
 *   and with `?name=` one node plus its version numbers and current layers.
 * - POST is an IDENTITY write (create / update / archive / write-core /
 *   write-mutable / rollback, bind / unbind a session — N2+N3, and track /
 *   untrack a task pointer — N6, and approve / reject a queued remote
 *   self-update — N4). §8-2 (owner ruling 2026-11-02): it requires
 *   the host's apiKey in `X-API-Key` even on loopback — a host with no
 *   apiKey refuses identity writes outright. No model tool reaches it.
 *   Same-host shell access can still edit the files; the design says so
 *   (§7) instead of pretending otherwise.
 * @module src/faces/nodes
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { NodeErrorCode, NodeResult, NodeStore } from '../node-store.ts'
import type { NodeBinder, NodeBindings } from '../node-bind.ts'
import type { NodeTasks } from '../node-tasks.ts'
import type { NodeReviewQueue } from '../node-self.ts'
import { registerFace } from './route-policy.ts'

/** Identity bodies carry layers of up to 3000 CJK characters; the 10 KiB control default is too small. */
export const NODE_BODY_MAX_BYTES = 32_000

export interface NodeFaceDeps {
  readonly ctx: Context
  readonly logger: { warn: (format: string, ...args: unknown[]) => void }
  readonly nodeStore: NodeStore
  readonly bindings: NodeBindings
  readonly binder: NodeBinder
  readonly tasks: NodeTasks
  readonly reviews: NodeReviewQueue
  readonly apiKey: () => string
  readonly secretEqual: (a: string, b: string) => boolean
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: { readonly id?: unknown; readonly name?: unknown; readonly action?: unknown }) => void, maxBytes?: number) => void
}

/**
 * #282 S1: map a `/__dsh_a2a/nodes` refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export function nodeFaceRefusalNext(code: string): string {
  switch (code) {
    case 'method':
      return 'send GET /__dsh_a2a/nodes (or ?name=<name>) to read, or POST /__dsh_a2a/nodes with X-API-Key to write'
    case 'api-key-required':
      return 'configure apiKey on this host first (node-identity §8-2), then retry with X-API-Key'
    case 'unauthorized':
      return 'pass this host apiKey in the X-API-Key header and retry'
    case 'body':
      return 'send a JSON object body with action and required fields, then retry'
    case 'action':
      return 'pass a supported action (create, update, archive, write-core, write-mutable, rollback, bind, unbind, track, untrack, review-approve, or review-reject) and retry'
    case 'layer':
      return 'pass layer: "core" or "mutable" in the rollback JSON body and retry'
    case 'review-not-found':
      return 'run GET /__dsh_a2a/nodes to list pending review item ids and retry with an existing id'
    case 'bad-request':
      return 'fix the invalid or missing parameters for this node action and retry'
    case 'not-found':
      return 'run GET /__dsh_a2a/nodes to list existing nodes, bindings, or tracked tasks and retry with a valid target'
    case 'conflict':
      return 'fetch GET /__dsh_a2a/nodes?name=<name> to inspect current state or sha256 (or pass rebase: true on review-approve), then retry'
    case 'quota':
      return 'shorten the layer or section text to stay within node-identity character limits and retry'
    case 'cap':
      return 'archive an unused node via POST /__dsh_a2a/nodes { action: "archive", name } before creating another'
    case 'unavailable':
      return 'check host node-identity store permissions and read-only status via GET /__dsh_a2a/nodes, then retry'
    case 'internal-error':
      return 'inspect host logs for the nodes face error and retry once the host recovers'
    default:
      return 'inspect GET /__dsh_a2a/nodes and fix the reported node-face refusal before retrying'
  }
}

function refusalPayload(code: string, error: string): Record<string, unknown> {
  return { ok: false, code, error, next: nodeFaceRefusalNext(code) }
}

/** §8-2: identity writes need the configured apiKey in the header — loopback is not enough, and no key means no identity writes. */
export function identityVerdict(apiKey: string, presented: unknown, secretEqual: (a: string, b: string) => boolean): { ok: true } | { ok: false; status: 401 | 403; code: 'api-key-required' | 'unauthorized'; error: string; next: string } {
  if (apiKey === '') {
    return {
      ok: false,
      status: 403,
      code: 'api-key-required',
      error: 'identity writes require apiKey (node-identity §8-2): configure apiKey on this host first',
      next: nodeFaceRefusalNext('api-key-required'),
    }
  }
  if (typeof presented !== 'string' || !secretEqual(presented, apiKey)) {
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      error: 'unauthorized: X-API-Key required for identity writes (loopback is not enough)',
      next: nodeFaceRefusalNext('unauthorized'),
    }
  }
  return { ok: true }
}

const STATUS: Record<NodeErrorCode, number> = { 'bad-request': 400, 'not-found': 404, conflict: 409, quota: 413, cap: 409, unavailable: 503 }

/** One POST body → status + payload. Pure: the route below only does I/O and the identity gate. */
export function nodeAction(store: NodeStore, binder: NodeBinder, tasks: NodeTasks, reviews: NodeReviewQueue, raw: unknown): { status: number; payload: Record<string, unknown> } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { status: 400, payload: refusalPayload('body', 'body must be a JSON object') }
  const body = raw as Record<string, unknown>
  const by = typeof body.by === 'string' && body.by.trim() !== '' ? `human:${body.by.trim().slice(0, 64)}` : 'human:owner'
  const name = typeof body.name === 'string' ? body.name : ''
  const answer = (result: NodeResult<unknown>): { status: number; payload: Record<string, unknown> } => result.ok
    ? { status: 200, payload: { ok: true, value: result.value } }
    : { status: STATUS[result.code], payload: refusalPayload(result.code, result.error) }
  switch (body.action) {
    case 'create': return answer(store.create(body, by))
    case 'update': return answer(store.update(name, { ...body, name: body.rename }))
    case 'archive': {
      const archived = store.archive(name)
      if (archived.ok) {
        binder.nodeArchived(name)
        tasks.dropNode(name)
        reviews.dropNode(name)
      }
      return answer(archived)
    }
    case 'write-core': return answer(store.writeLayer(name, 'core', { core: body.text }, { expectedSha: body.expected_sha256, reason: body.reason, by, via: 'host-face' }))
    case 'write-mutable': return answer(store.writeLayer(name, 'mutable', body.sections, { expectedSha: body.expected_sha256, reason: body.reason, by, via: 'host-face' }))
    case 'rollback':
      if (body.layer !== 'core' && body.layer !== 'mutable') return { status: 400, payload: refusalPayload('layer', "layer must be 'core' or 'mutable'") }
      return answer(store.rollback(name, body.layer, body.to, { expectedSha: body.expected_sha256, reason: body.reason, by }))
    case 'bind': return answer(binder.bind(typeof body.session === 'string' ? body.session : '', name, by))
    case 'unbind': return answer(binder.unbind(typeof body.session === 'string' ? body.session : ''))
    case 'track': {
      // §6 归因: the pointer records the node's versions at the moment it is tracked.
      const node = store.get(name)
      if (node === undefined) return { status: 404, payload: refusalPayload('not-found', `no node ${name}`) }
      return answer(tasks.track(name, body.ref, { core: node.prompt.core_version, mutable: node.prompt.mutable_version }, by))
    }
    case 'untrack': return answer(tasks.untrack(name, body.ref))
    case 'review-approve': {
      // N4: a human applies a parked self-update. By default its own CAS sha still has to match (409 keeps it
      // queued); `rebase: true` is the human's explicit choice to apply the proposed section onto the CURRENT
      // version after reading the diff the GET view shows (current section text beside the proposal).
      const item = typeof body.id === 'string' ? reviews.get(body.id) : undefined
      if (item === undefined) return { status: 404, payload: refusalPayload('review-not-found', `no review item ${String(body.id)}`) }
      const expectedSha = body.rebase === true ? store.get(item.node)?.prompt.mutable_sha256 ?? '' : item.expected_sha256
      const written = store.writeLayer(item.node, 'mutable', { [item.section]: item.text }, { expectedSha, reason: item.reason, by: `${by} approved${body.rebase === true ? ' (rebased)' : ''} node:${item.session}`, via: 'review-approved' })
      if (!written.ok) return answer(written)
      const removed = reviews.remove(item.id)
      return { status: 200, payload: { ok: true, value: written.value, ...(removed.ok ? {} : { queue_warning: removed.error }) } }
    }
    case 'review-reject': return answer(typeof body.id === 'string' ? reviews.remove(body.id) : { ok: false, code: 'bad-request', error: 'id is required' })
    default: return { status: 400, payload: refusalPayload('action', 'action must be create | update | archive | write-core | write-mutable | rollback | bind | unbind | track | untrack | review-approve | review-reject') }
  }
}

/**
 * GET view: the roster with the bindings (and what each live session froze at mount), or one node
 * with its version numbers and current layers. `current` only shows a version that passes the shape
 * and sha checks (`null` otherwise) — the same reading a mount uses.
 */
export function nodeView(store: NodeStore, bindings: NodeBindings, binder: NodeBinder, tasks: NodeTasks, reviews: NodeReviewQueue, name: string | null, assembled: ReadonlyMap<string, { core: boolean; mutable: boolean }> = new Map()): { status: number; payload: Record<string, unknown> } {
  if (name === null || name === '') {
    return {
      status: 200,
      payload: {
        ok: true, nodes: store.list(), read_only: store.readOnly, dropped: store.dropped,
        // #174: `assembled` is what the session's prompt really carries; `sections_missing` flags a mounted
        // node whose sections a `complete` preset dropped (the workbench hint reads it).
        bindings: bindings.list().map(b => {
          const seen = assembled.get(b.session)
          return { ...b, mounted: binder.mounted(b.session) ?? null, ...(seen !== undefined ? { assembled: seen, sections_missing: !seen.core || !seen.mutable } : {}) }
        }),
        bindings_read_only: bindings.readOnly,
        reviews: reviews.list(),
        reviews_read_only: reviews.readOnly,
      },
    }
  }
  const node = store.get(name)
  if (node === undefined) return { status: 404, payload: refusalPayload('not-found', `no node ${name}`) }
  return {
    status: 200,
    payload: {
      ok: true, node,
      versions: { core: store.versions(name, 'core'), mutable: store.versions(name, 'mutable') },
      current: {
        core: store.current(name, 'core') ?? null,
        mutable: store.current(name, 'mutable') ?? null,
      },
      tasks: tasks.list(name),
      tasks_read_only: tasks.readOnly,
      // Each parked write beside the section text it would replace (the diff the human approves).
      reviews: reviews.list(name).map(r => ({ ...r, current_text: store.current(name, 'mutable')?.sections[r.section] ?? '' })),
    },
  }
}

export function registerNodeFaces(webServer: WebServer, d: NodeFaceDeps): void {
  const { ctx, nodeStore, bindings, binder, tasks, reviews, controlRoute, readJsonBody } = d
  const send = (res: ServerResponse, status: number, payload: Record<string, unknown>): void => {
    const text = JSON.stringify(payload)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' })
    res.end(text)
  }
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/nodes',
    handler: (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'GET') {
        controlRoute((r, s) => {
          try {
            const name = new URL(r.url ?? '/', 'http://x').searchParams.get('name')
            // #174: the roster view assembles each mounted session's prompt (async), then renders.
            void (async () => {
              const assembled = new Map<string, { core: boolean; mutable: boolean }>()
              if (name === null || name === '') {
                for (const b of bindings.list()) {
                  const seen = await binder.assembled(b.session)
                  if (seen !== undefined) assembled.set(b.session, seen)
                }
              }
              const view = nodeView(nodeStore, bindings, binder, tasks, reviews, name, assembled)
              send(s, view.status, view.payload)
            })().catch((error: unknown) => {
              d.logger.warn('nodes face: %s', String(error))
              if (!s.headersSent) send(s, 500, refusalPayload('internal-error', 'internal error'))
            })
          } catch (error) {
            d.logger.warn('nodes face: %s', String(error))
            if (!s.headersSent) send(s, 500, refusalPayload('internal-error', 'internal error'))
          }
        })(req, res)
        return
      }
      if (req.method !== 'POST') return send(res, 405, refusalPayload('method', 'GET or POST'))
      const verdict = identityVerdict(d.apiKey(), req.headers['x-api-key'], d.secretEqual)
      if (!verdict.ok) return send(res, verdict.status, { ok: false, code: verdict.code, error: verdict.error, next: verdict.next })
      readJsonBody(req, res, (body) => {
        // This runs in the body reader's 'end' callback, outside the web server's handler guard:
        // a throw here would be an uncaughtException and take the host down.
        try {
          const out = nodeAction(nodeStore, binder, tasks, reviews, body)
          send(res, out.status, out.payload)
        } catch (error) {
          d.logger.warn('nodes face: %s', String(error))
          if (!res.headersSent) send(res, 500, refusalPayload('internal-error', 'internal error'))
        }
      }, NODE_BODY_MAX_BYTES)
    },
  }), 'a2a: nodes route')
}
