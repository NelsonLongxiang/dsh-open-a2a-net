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
import { browserOwnerProof, keepControlRefusal } from '../superagent/host/owner-proof.ts'
import { isConsentKind, type ConsentDecision, type ConsentRecord, type StructuredConsentGate } from '../superagent/host/consent-gate.ts'
import { registerFace } from './route-policy.ts'

const CONSENT_BODY_MAX_BYTES = 16_384
/** #282 S1: map a consent-face refusal code to one concrete next step the caller can take. */
export function consentRefusalNext(code: string): string {
  switch (code) {
    case 'method':
      return 'use GET /__dsh_a2a/superagent/consent to list records, or POST the same path with { kind, proposalId, decision } to record one'
    case 'owner-ui-only':
      return 'confirm or reject structured consent from the logged-in browser owner UI; an owner delegate token is refused here by design'
    case 'structured-consent-disabled':
      return 'enable superagentStructuredConsent on this host, then retry; no decision was recorded'
    case 'kind':
      return "pass kind as blueprint, issue, router-rules or member-rules and retry"
    case 'proposalId':
      return 'pass the proposalId of the pending proposal you are deciding, then retry'
    case 'decision':
      return "pass decision as approve or reject and retry"
    case 'unknown':
      return 'read the pending proposals with GET /__dsh_a2a/superagent/consent and pass the proposalId it lists; nothing matched this one'
    case 'forbidden-actor':
      return 'decide this proposal from the logged-in browser owner UI; this actor may not decide it'
    case 'owner-proof':
      return 'retry from a logged-in DSH browser owner session (delegates cannot record structured consent)'
    // #282 S1 review M1: POST reaches these through browserOwnerProof(..., { deferAudit: true }) and none of them had a
    // next step, so "every refusal carries one" was true for 8 of the 9 sites before this.
    case 'owner-delegate':
      return 'the owner delegate token presented here is unknown, revoked or expired: present a live one, or record this decision from the logged-in browser owner UI'
    case 'owner-delegate-scope':
      return 'this owner delegate token is not scoped for the consent route: use a token whose scope includes it, or record the decision from the logged-in browser owner UI'
    case 'owner-auth-unavailable':
      return 'restore or upgrade the host DSH browser owner auth service, then retry; no decision was recorded'
    case 'on-behalf-of':
      return 'send a valid on-behalf-of header carrying both id and name, or drop it and act as the browser owner, then retry'
    default:
      return 'read the error in this reply, correct it and resend'
  }
}

export interface ConsentFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void
  readonly enabled: () => boolean
  readonly gate: StructuredConsentGate
  /** #967: close the records of proposals that are over, before the owner is shown them or decides one. */
  readonly closeDead?: () => void
  /** #852 D-2: told once after each decision that was recorded; whatever it does or throws never changes the answer. */
  readonly onDecided?: (record: ConsentRecord, decision: ConsentDecision) => void
}

export function registerConsentFace(server: WebServer, d: ConsentFaceDeps): void {
  d.ctx.effect(() => registerFace(server, {
    kind: 'exact',
    path: '/__dsh_a2a/superagent/consent',
    handler: d.controlRoute((req, res) => {
      const send = (status: number, value: unknown): void => {
        const payload = JSON.stringify(value)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        send(405, { ok: false, code: 'method', error: 'method must be GET or POST', next: consentRefusalNext('method') })
        return
      }
      let connection: unknown
      try { connection = d.ctx.get('connection') } catch { /* refused below */ }

      if (req.method === 'GET') {
        const proof = browserOwnerProof(connection, req)
        if (!proof.ok) { send(proof.status, { ...proof, next: consentRefusalNext(String(proof.code)) }); return }
        if (!d.enabled()) {
          send(200, { ok: true, enabled: false, records: [] })
          return
        }
        d.closeDead?.()
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const session = params.get('session') ?? undefined
        send(200, { ok: true, enabled: true, records: d.gate.list(session) })
        return
      }

      const proof = browserOwnerProof(connection, req, { deferAudit: true })
      if (!proof.ok) { send(proof.status, { ...proof, next: consentRefusalNext(String(proof.code)) }); return }
      if (proof.delegate !== undefined) {
        keepControlRefusal(req, 403, 'owner-ui-only') // #1213
        send(403, { ok: false, code: 'owner-ui-only', error: 'structured consent decisions require the browser owner UI; delegates cannot confirm', next: consentRefusalNext('owner-ui-only') })
        return
      }
      if (!d.enabled()) {
        send(409, { ok: false, code: 'structured-consent-disabled', error: 'superagentStructuredConsent is disabled on this host', next: consentRefusalNext('structured-consent-disabled') })
        return
      }
      d.readJsonBody(req, res, (body) => {
        const fields = (body ?? {}) as Record<string, unknown>
        if (!isConsentKind(fields.kind)) { send(400, { ok: false, code: 'kind', error: 'kind must be blueprint, issue, router-rules, or member-rules', next: consentRefusalNext('kind') }); return }
        const proposalId = typeof fields.proposalId === 'string' ? fields.proposalId.trim() : ''
        if (proposalId === '') { send(400, { ok: false, code: 'proposalId', error: 'proposalId is required', next: consentRefusalNext('proposalId') }); return }
        const contentHash = typeof fields.contentHash === 'string' ? fields.contentHash.trim().toLowerCase() : ''
        const decision = fields.decision
        if (decision !== 'approve' && decision !== 'reject') { send(400, { ok: false, code: 'decision', error: 'decision must be approve or reject', next: consentRefusalNext('decision') }); return }
        d.closeDead?.()
        const out = d.gate.decide({
          kind: fields.kind,
          proposalId,
          contentHash,
          decision,
          actor: { kind: 'owner-ui', by: 'browser-owner' },
        })
        if (!out.ok) {
          const status = out.code === 'unknown' ? 404 : out.code === 'forbidden-actor' ? 403 : 409
          send(status, { ...out, next: consentRefusalNext(String(out.code)) })
          return
        }
        try { d.onDecided?.(out.record, decision) } catch { /* a note that cannot be sent does not undo the owner's decision */ }
        send(200, out)
      }, CONSENT_BODY_MAX_BYTES)
    }),
  }), 'a2a: structured owner consent face')
}
