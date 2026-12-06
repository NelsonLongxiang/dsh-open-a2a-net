/**
 * `/__dsh_a2a/superagent/consent` (#967 G2/G3): browser-owner-only UI face for structured consent decisions.
 *
 * - `GET`: lists pending/decided structured consent records (optional `?session=<id>`).
 * - `POST { kind, proposalId, contentHash, decision: 'approve' | 'reject' }`: records a browser owner UI decision.
 *   Owner delegates (`proof.delegate !== undefined`) are explicitly refused with 403 (`owner-ui-only`): only a
 *   logged-in browser owner may confirm or reject structured consent proposals.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/consent
 */
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { browserOwnerProof } from '../superagent/host/owner-proof.ts'
import { isConsentKind, type ConsentDecision, type ConsentRecord, type StructuredConsentGate } from '../superagent/host/consent-gate.ts'

const CONSENT_BODY_MAX_BYTES = 16_384

export interface ConsentFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void
  readonly enabled: () => boolean
  readonly gate: StructuredConsentGate
  /** #852 D-2: told once after each decision that was recorded; whatever it does or throws never changes the answer. */
  readonly onDecided?: (record: ConsentRecord, decision: ConsentDecision) => void
}

export function registerConsentFace(server: WebServer, d: ConsentFaceDeps): void {
  d.ctx.effect(() => server.register({
    kind: 'exact',
    path: '/__dsh_a2a/superagent/consent',
    handler: d.controlRoute((req, res) => {
      const send = (status: number, value: unknown): void => {
        const payload = JSON.stringify(value)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        send(405, { ok: false, error: 'method must be GET or POST' })
        return
      }
      let connection: unknown
      try { connection = d.ctx.get('connection') } catch { /* refused below */ }

      if (req.method === 'GET') {
        const proof = browserOwnerProof(connection, req)
        if (!proof.ok) { send(proof.status, proof); return }
        if (!d.enabled()) {
          send(200, { ok: true, enabled: false, records: [] })
          return
        }
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const session = params.get('session') ?? undefined
        send(200, { ok: true, enabled: true, records: d.gate.list(session) })
        return
      }

      const proof = browserOwnerProof(connection, req, { deferAudit: true })
      if (!proof.ok) { send(proof.status, proof); return }
      if (proof.delegate !== undefined) {
        send(403, { ok: false, code: 'owner-ui-only', error: 'structured consent decisions require the browser owner UI; delegates cannot confirm' })
        return
      }
      if (!d.enabled()) {
        send(409, { ok: false, code: 'structured-consent-disabled', error: 'superagentStructuredConsent is disabled on this host' })
        return
      }
      d.readJsonBody(req, res, (body) => {
        const fields = (body ?? {}) as Record<string, unknown>
        if (!isConsentKind(fields.kind)) { send(400, { ok: false, code: 'kind', error: 'kind must be blueprint, issue, router-rules, or member-rules' }); return }
        const proposalId = typeof fields.proposalId === 'string' ? fields.proposalId.trim() : ''
        if (proposalId === '') { send(400, { ok: false, code: 'proposalId', error: 'proposalId is required' }); return }
        const contentHash = typeof fields.contentHash === 'string' ? fields.contentHash.trim().toLowerCase() : ''
        const decision = fields.decision
        if (decision !== 'approve' && decision !== 'reject') { send(400, { ok: false, code: 'decision', error: 'decision must be approve or reject' }); return }
        const out = d.gate.decide({
          kind: fields.kind,
          proposalId,
          contentHash,
          decision,
          actor: { kind: 'owner-ui', by: 'browser-owner' },
        })
        if (!out.ok) {
          const status = out.code === 'unknown' ? 404 : out.code === 'forbidden-actor' ? 403 : 409
          send(status, out)
          return
        }
        try { d.onDecided?.(out.record, decision) } catch { /* a note that cannot be sent does not undo the owner's decision */ }
        send(200, out)
      }, CONSENT_BODY_MAX_BYTES)
    }),
  }), 'a2a: structured owner consent face')
}
