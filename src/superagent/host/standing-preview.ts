/**
 * #852 B0: the read-only preview of a standing authorization for a team builder's blueprint (design
 * docs/design/superagent-builder-standing-authorization.md §0.3, §1, §5).
 *
 * It compares a HYPOTHETICAL authorization record with a blueprint entry, the host's identity and what the host can show of
 * its own state, and answers `match`, `mismatch` or `unprovable` with one line per check. It is not an authorization and runs
 * nothing: it writes no record, uses no quota, consumes no challenge, and calls no confirmation or execution entry point. The
 * standing path itself is off: there is no issuing path, no store and no effect adapter in this host, so a `match` only says
 * "the hypothetical record would cover this blueprint if it existed". Anything the host cannot read is `unprovable`, never
 * guessed, and an unprovable check keeps the verdict from being `match`.
 *
 * Only the first candidate of the design is previewed: a blueprint of exactly one `session.seatName.set`. Everything the page
 * keeps with the owner's own confirmation (keys, admission lists, network and trust, canvas and team members, rules, tools,
 * cross-host effects, issuing or revoking an authorization) is a mismatch here, by category.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/standing-preview
 */

export const STANDING_PREVIEW_NOTICE = 'This is a preview, not an authorization: nothing is written, no quota is used and nothing will run. Standing authorization is off on this host.'
export const PREVIEWED_ACTION = 'session.seatName.set'

/** What a record the owner might one day issue would hold (design §2). Here it is only ever supplied by the caller. */
export interface HypotheticalAuthorization {
  readonly version?: unknown
  readonly id?: unknown
  /** The digest of the exact proposal (the blueprint's content hash). */
  readonly proposalDigest?: unknown
  readonly host?: { readonly id?: unknown; readonly generation?: unknown }
  readonly builder?: { readonly session?: unknown; readonly generation?: unknown }
  readonly action?: unknown
  readonly target?: { readonly session?: unknown; readonly sessionGeneration?: unknown; readonly resourceRevision?: unknown }
  readonly params?: { readonly name?: unknown }
  readonly notBefore?: unknown
  readonly expiresAt?: unknown
  readonly maxUses?: unknown
  readonly rate?: { readonly max?: unknown; readonly windowMs?: unknown }
  readonly confirmation?: { readonly by?: unknown; readonly challenge?: unknown; readonly digest?: unknown }
}

export interface PreviewBlueprint {
  readonly id: string
  readonly hash: string
  readonly state: string
  readonly by: { readonly session?: string }
  readonly ops: ReadonlyArray<{ readonly op: string; readonly params: Readonly<Record<string, unknown>> }>
}

/** What the host can read about itself. Every field is optional: a missing one makes its checks `unprovable`. */
export interface PreviewHost {
  readonly id?: string
  readonly generation?: string
  /** The builder session the host currently binds, and that binding's generation. */
  readonly builderBinding?: { readonly session: string; readonly generation: string }
  /** The target session's identity generation and the current revision of the resource a write would change. */
  readonly target?: { readonly session: string; readonly generation?: string; readonly resourceRevision?: string }
}

/** The authoritative state of the record. No such store exists yet, so callers other than tests leave it out. */
export interface PreviewRecordState {
  readonly revoked: boolean
  readonly uses: number
  readonly usesInWindow: number
  readonly consumedChallenges: readonly string[]
}

export type CheckStatus = 'pass' | 'fail' | 'unprovable'
export interface PreviewCheck { readonly id: string; readonly status: CheckStatus; readonly detail: string }
export interface StandingPreview {
  readonly preview: true
  readonly notice: string
  readonly standingAuthorization: 'off'
  readonly wouldExecute: false
  readonly verdict: 'match' | 'mismatch' | 'unprovable'
  readonly blueprint: string
  readonly checks: readonly PreviewCheck[]
  /** One line per check that did not pass, for the owner to read. */
  readonly reasons: readonly string[]
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const pass = (id: string, detail: string): PreviewCheck => ({ id, status: 'pass', detail })
const fail = (id: string, detail: string): PreviewCheck => ({ id, status: 'fail', detail })
const unprovable = (id: string, detail: string): PreviewCheck => ({ id, status: 'unprovable', detail })

export function previewStandingAuthorization(args: {
  readonly authorization: HypotheticalAuthorization | undefined
  readonly blueprint: PreviewBlueprint
  readonly host: PreviewHost
  readonly nowMs: number
  readonly state?: PreviewRecordState
}): StandingPreview {
  const { authorization: a, blueprint, host, nowMs, state } = args
  const checks: PreviewCheck[] = []

  // 1. the record is whole: every field the page lists as required, and an expiry.
  const missing: string[] = []
  if (a === undefined || a === null || typeof a !== 'object') missing.push('record')
  else {
    if (a.version !== 1) missing.push('version')
    if (!isStr(a.id)) missing.push('id')
    if (!isStr(a.proposalDigest)) missing.push('proposalDigest')
    if (!isStr(a.host?.id) || !isStr(a.host?.generation)) missing.push('host.id and generation')
    if (!isStr(a.builder?.session) || !isStr(a.builder?.generation)) missing.push('builder.session and generation')
    if (!isStr(a.action)) missing.push('action')
    if (!isStr(a.target?.session) || !isStr(a.target?.sessionGeneration) || !isStr(a.target?.resourceRevision)) missing.push('target.session, sessionGeneration and resourceRevision')
    if (typeof a.params?.name !== 'string') missing.push('params.name')
    if (typeof a.notBefore !== 'number' || !Number.isFinite(a.notBefore)) missing.push('notBefore')
    if (typeof a.expiresAt !== 'number' || !Number.isFinite(a.expiresAt)) missing.push('expiresAt (required)')
    if (!isCount(a.maxUses)) missing.push('maxUses')
    if (!isCount(a.rate?.max) || !isCount(a.rate?.windowMs)) missing.push('rate.max and windowMs')
    if (!isStr(a.confirmation?.by) || !isStr(a.confirmation?.challenge) || !isStr(a.confirmation?.digest)) missing.push('confirmation.by, challenge and digest')
  }
  if (missing.length > 0) {
    checks.push(fail('record-shape', 'the record is missing or malformed: ' + missing.join(', ')))
    return done(blueprint, checks)
  }
  const rec = a as Required<Pick<HypotheticalAuthorization, 'host' | 'builder' | 'target' | 'params' | 'rate' | 'confirmation'>> & HypotheticalAuthorization
  checks.push(pass('record-shape', 'every required field is present'))

  // 2. the blueprint is one that is still waiting, and is the one thing this preview knows how to read.
  checks.push(blueprint.state === 'awaiting' ? pass('blueprint-state', 'the blueprint is awaiting') : fail('blueprint-state', 'the blueprint is ' + blueprint.state + ', not awaiting'))

  // 3. one authorization covers the whole ordered blueprint; nothing is stitched from several, and only the first candidate op is read.
  const onlyOp = blueprint.ops.length === 1 ? blueprint.ops[0]! : undefined
  if (onlyOp === undefined) checks.push(fail('covers-whole-blueprint', 'the blueprint has ' + String(blueprint.ops.length) + ' operations: one authorization must cover the whole ordered blueprint, and authorizations are never combined'))
  else if (onlyOp.op !== PREVIEWED_ACTION) checks.push(fail('covers-whole-blueprint', onlyOp.op + ' is not previewed: it stays with the owner\'s own confirmation (only one session.seatName.set is a candidate)'))
  else if (rec.action !== PREVIEWED_ACTION) checks.push(fail('covers-whole-blueprint', 'the record names action ' + String(rec.action) + ', not ' + PREVIEWED_ACTION))
  else checks.push(pass('covers-whole-blueprint', 'one ' + PREVIEWED_ACTION + ' and a record for that action'))

  // 4. the record names this exact proposal: its digest, and the owner's confirmation of the same digest by the owner in person.
  checks.push(rec.proposalDigest === blueprint.hash ? pass('proposal-digest', 'the digest is this blueprint\'s hash') : fail('proposal-digest', 'the record\'s digest is not this blueprint\'s hash: it was issued for another proposal'))
  if (rec.confirmation.by !== 'browser-owner') checks.push(fail('owner-confirmation', 'confirmed by ' + String(rec.confirmation.by) + ': only the owner in person at the browser can confirm; a delegate, approver or agent cannot'))
  else if (rec.confirmation.digest !== rec.proposalDigest) checks.push(fail('owner-confirmation', 'the owner\'s confirmation covers another digest than the record'))
  else checks.push(pass('owner-confirmation', 'the browser owner confirmed this digest (a digest proves what was confirmed, not that it was agreed to: the host-side proof is not previewed)'))

  // 5. exact action, target and parameters: a session match alone never allows an arbitrary name.
  if (onlyOp !== undefined && onlyOp.op === PREVIEWED_ACTION) {
    const sessionOk = onlyOp.params.session === rec.target.session
    const nameOk = onlyOp.params.name === rec.params.name
    checks.push(sessionOk && nameOk ? pass('exact-target', 'session and name are exactly the record\'s') : fail('exact-target', !sessionOk ? 'the blueprint changes another session than the record names' : 'the blueprint sets another name than the record allows'))
  }

  // 6. the host and the builder the record was issued for.
  if (host.id === undefined) checks.push(unprovable('host-binding', 'this host cannot tell its own identity'))
  else if (host.id !== rec.host.id) checks.push(fail('host-binding', 'the record was issued for another host'))
  else if (host.generation === undefined) checks.push(unprovable('host-binding', 'the host id matches, but this host has no readable generation, so a rebuilt host could not be told from the one the record was issued for'))
  else checks.push(host.generation === rec.host.generation ? pass('host-binding', 'host and generation match') : fail('host-binding', 'the record was issued for another generation of this host'))
  if (blueprint.by.session !== rec.builder.session) checks.push(fail('builder-binding', 'the blueprint was not written by the builder the record is bound to'))
  else if (host.builderBinding === undefined) checks.push(unprovable('builder-binding', 'the host has no readable binding of a builder to a team scope, so the current builder and its generation cannot be proved'))
  else checks.push(host.builderBinding.session === rec.builder.session && host.builderBinding.generation === rec.builder.generation ? pass('builder-binding', 'the bound builder and generation match') : fail('builder-binding', 'the bound builder or its generation changed since the record was issued'))

  // 7. the target's identity generation and the revision of what would be written.
  if (host.target === undefined || host.target.generation === undefined || host.target.resourceRevision === undefined) checks.push(unprovable('target-version', 'the host cannot read the target session\'s generation or a per-key revision of the seat names (a whole-table write has none)'))
  else checks.push(host.target.session === rec.target.session && host.target.generation === rec.target.sessionGeneration && host.target.resourceRevision === rec.target.resourceRevision ? pass('target-version', 'generation and resource revision match') : fail('target-version', 'the target session or its resource changed since the record was issued'))

  // 8. the window.
  if (!Number.isFinite(nowMs)) checks.push(unprovable('time-window', 'the host clock is not trusted'))
  else if (nowMs < (rec.notBefore as number)) checks.push(fail('time-window', 'not effective yet'))
  else if (nowMs >= (rec.expiresAt as number)) checks.push(fail('time-window', 'expired'))
  else checks.push(pass('time-window', 'inside the window'))

  // 9. the record's own state (revocation, quota, challenge): only an authoritative store can say, and none exists.
  if (state === undefined) checks.push(unprovable('record-state', 'there is no authoritative store of revocation, use counts or consumed challenges on this host'))
  else if (state.revoked) checks.push(fail('record-state', 'revoked'))
  else if (state.uses >= (rec.maxUses as number)) checks.push(fail('record-state', 'the use limit is reached'))
  else if (state.usesInWindow >= (rec.rate.max as number)) checks.push(fail('record-state', 'the rate limit is reached'))
  else if (state.consumedChallenges.includes(rec.confirmation.challenge as string)) checks.push(fail('record-state', 'this confirmation challenge was already used: it cannot be reused'))
  else checks.push(pass('record-state', 'not revoked, inside use and rate limits, challenge unused'))

  return done(blueprint, checks)
}

function done(blueprint: PreviewBlueprint, checks: PreviewCheck[]): StandingPreview {
  const verdict = checks.some(c => c.status === 'fail') ? 'mismatch' : checks.some(c => c.status === 'unprovable') ? 'unprovable' : 'match'
  return {
    preview: true, notice: STANDING_PREVIEW_NOTICE, standingAuthorization: 'off', wouldExecute: false, verdict, blueprint: blueprint.id, checks,
    reasons: checks.filter(c => c.status !== 'pass').map(c => c.id + ': ' + c.detail),
  }
}

/** Parse the hypothetical record a caller passes (JSON text, at most 4000 characters); anything else is no record. */
export function parseHypotheticalAuthorization(raw: string | null | undefined): HypotheticalAuthorization | undefined {
  if (raw === null || raw === undefined || raw === '' || raw.length > 4000) return undefined
  try { const v: unknown = JSON.parse(raw); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as HypotheticalAuthorization : undefined } catch { return undefined }
}
