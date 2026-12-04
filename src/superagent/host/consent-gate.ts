/**
 * #967 G2/G3: opt-in content-hash-bound structured owner consent gate for the four apply/file entrypoints
 * (`superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, `a2a_member_rules_apply`).
 *
 * When `superagentStructuredConsent` is enabled (`true`, default `false`):
 * - Proposing registers a pending consent record bound to `{ kind, proposalId, contentHash }`.
 * - Confirming or rejecting requires an explicit browser owner UI action (`actor.kind === 'owner-ui'`).
 *   Model calls, RPC prompts, owner delegates, `a2a-owner-proxy`, and plain chat text (e.g. "不要做" / "先等等")
 *   can never confirm.
 * - Any content mutation after confirmation invalidates the confirmation (`content-changed`) and requires re-confirmation.
 * - When `superagentStructuredConsent` is `false` (default), callers keep their existing D9/D10 timestamp gate unchanged.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/consent-gate
 */
import { createHash } from 'node:crypto'

export type ConsentKind = 'blueprint' | 'issue' | 'router-rules' | 'member-rules'
export type ConsentDecision = 'approve' | 'reject'

export type ConsentActor =
  | { readonly kind: 'owner-ui'; readonly by: string }
  | { readonly kind: 'model' | 'rpc' | 'a2a-owner-proxy' | 'text' | 'delegate'; readonly by: string }

export interface ConsentRecord {
  readonly kind: ConsentKind
  readonly proposalId: string
  readonly contentHash: string
  readonly session: string
  readonly status: 'pending' | 'approved' | 'rejected'
  readonly registeredAt: string
  readonly decidedAt?: string
  readonly decidedBy?: string
}

export type ConsentDecideResult =
  | { readonly ok: true; readonly record: ConsentRecord }
  | { readonly ok: false; readonly code: 'forbidden-actor' | 'unknown' | 'content-changed' | 'already-decided'; readonly error: string }

export type ConsentVerifyResult =
  | { readonly ok: true; readonly record: ConsentRecord }
  | { readonly ok: false; readonly code: 'not-confirmed' | 'rejected' | 'content-changed'; readonly error: string }

const SHA256_HEX = /^[a-f0-9]{64}$/
const MAX_RECORDS = 500

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key]
    if (v !== undefined) sorted[key] = canonicalize(v)
  }
  return sorted
}

/** Deterministic SHA-256 over `{ kind, proposalId, payload }` with recursively sorted object keys. */
export function consentPayloadHash(kind: ConsentKind, proposalId: string, payload: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize({ kind, proposalId, payload })))
    .digest('hex')
}

export function isConsentKind(raw: unknown): raw is ConsentKind {
  return raw === 'blueprint' || raw === 'issue' || raw === 'router-rules' || raw === 'member-rules'
}

export class StructuredConsentGate {
  private readonly records = new Map<string, ConsentRecord>()

  constructor(private readonly now: () => Date = () => new Date()) {}

  private key(kind: ConsentKind, proposalId: string): string {
    return `${kind}:${proposalId}`
  }

  /** Register (or reset on re-proposal) a pending consent record bound to a canonical content hash. */
  register(input: {
    readonly kind: ConsentKind
    readonly proposalId: string
    readonly contentHash: string
    readonly session: string
  }): ConsentRecord {
    const k = this.key(input.kind, input.proposalId)
    const record: ConsentRecord = {
      kind: input.kind,
      proposalId: input.proposalId,
      contentHash: input.contentHash,
      session: input.session,
      status: 'pending',
      registeredAt: this.now().toISOString(),
    }
    this.records.delete(k)
    this.records.set(k, record)
    while (this.records.size > MAX_RECORDS) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
    }
    return record
  }

  /**
   * Record an explicit approve/reject decision. Only a browser owner UI action (`actor.kind === 'owner-ui'`)
   * is accepted; any model, RPC, delegate, proxy, or text actor is refused (`forbidden-actor`).
   */
  decide(input: {
    readonly kind: ConsentKind
    readonly proposalId: string
    readonly contentHash: string
    readonly decision: ConsentDecision
    readonly actor: ConsentActor
  }): ConsentDecideResult {
    if (input.actor.kind !== 'owner-ui') {
      return {
        ok: false,
        code: 'forbidden-actor',
        error: `structured consent requires an owner-ui action (received ${input.actor.kind})`,
      }
    }
    const k = this.key(input.kind, input.proposalId)
    const existing = this.records.get(k)
    if (existing === undefined) {
      return { ok: false, code: 'unknown', error: `no pending structured consent for ${k}` }
    }
    if (!SHA256_HEX.test(input.contentHash) || existing.contentHash !== input.contentHash) {
      return {
        ok: false,
        code: 'content-changed',
        error: `contentHash mismatch for ${k}; reload the latest proposal before deciding`,
      }
    }
    if (existing.status !== 'pending') {
      return { ok: false, code: 'already-decided', error: `consent for ${k} is already ${existing.status}` }
    }
    const updated: ConsentRecord = {
      ...existing,
      status: input.decision === 'approve' ? 'approved' : 'rejected',
      decidedAt: this.now().toISOString(),
      decidedBy: input.actor.by || 'browser-owner',
    }
    this.records.set(k, updated)
    return { ok: true, record: updated }
  }

  /** Verify that the owner explicitly approved the exact current content hash via UI. */
  verify(kind: ConsentKind, proposalId: string, currentContentHash: string): ConsentVerifyResult {
    const existing = this.records.get(this.key(kind, proposalId))
    if (existing === undefined || existing.status === 'pending') {
      return {
        ok: false,
        code: 'not-confirmed',
        error: 'the owner has not confirmed this proposal via structured consent UI (plain chat text does not confirm)',
      }
    }
    if (existing.status === 'rejected') {
      return {
        ok: false,
        code: 'rejected',
        error: 'the owner rejected this proposal via structured consent UI',
      }
    }
    if (existing.contentHash !== currentContentHash) {
      return {
        ok: false,
        code: 'content-changed',
        error: 'proposal content changed after owner confirmation; re-confirmation is required',
      }
    }
    return { ok: true, record: existing }
  }

  /** Consume a verified consent record after execution so it cannot be replayed. */
  consume(kind: ConsentKind, proposalId: string): void {
    this.records.delete(this.key(kind, proposalId))
  }

  /** Read-only snapshot of stored consent records, optionally filtered by session. */
  list(session?: string): readonly ConsentRecord[] {
    const all = [...this.records.values()]
    return session === undefined ? all : all.filter(r => r.session === session)
  }

  get(kind: ConsentKind, proposalId: string): ConsentRecord | undefined {
    return this.records.get(this.key(kind, proposalId))
  }
}
