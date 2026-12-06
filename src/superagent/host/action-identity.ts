/**
 * #909 Slice 0 (S0) foundation — B1 trusted ActionIdentity, strict envelope parsing,
 * `WeakMap` token binding, and single-writer durable `ActionJournal`.
 *
 * Guarantees (#909 §2.3 B1):
 * - Strict fail-closed envelope parsing (plain object, no prototype-pollution keys, no caller `contract` field).
 * - Immutable `ActionIdentity` bound to a private `WeakMap` keyed by registry-issued `exec.token`.
 * - Durable `ActionJournal` with explicit `fsyncSync` barrier BEFORE business execution and BEFORE result delivery.
 * - Deterministic lookup for native (`executionId`/`callId`) and PTC (`rootCallId`/`parentCallId`/`subCallId`)
 *   including `fork` ancestor chains; duplicates, conflicts, unknown versions, or corruption fail closed.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/action-identity
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  A2A_DISPATCH_CONTRACT,
  A2A_MANIFEST_REVISION,
  A2A_ROOT_TOOL_NAME,
  isKnownDomain,
  resolveCanonicalAction,
  resolveLegacyCapability,
  type CanonicalActionEntry,
  type PeerContentClass,
} from './tool-manifest.ts'

export const ACTION_IDENTITY_FORMAT_VERSION = 1 as const

const POISON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['domain', 'action', 'params'])
const ALLOWED_HELP_PARAM_KEYS: ReadonlySet<string> = new Set(['action', 'op'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Recursively detects prototype-pollution own keys (`__proto__`, `constructor`, `prototype`) in user input. */
export function hasPrototypePollutionKey(value: unknown, depth = 0): boolean {
  if (depth > 24 || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(item => hasPrototypePollutionKey(item, depth + 1))
  for (const key of Object.keys(value)) {
    if (POISON_KEYS.has(key)) return true
    if (hasPrototypePollutionKey((value as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

export type ParsedEnvelope =
  | { readonly ok: true; readonly kind: 'help'; readonly domain?: string; readonly targetAction?: string; readonly targetOp?: string }
  | { readonly ok: true; readonly kind: 'action'; readonly domain: string; readonly action: string; readonly params: Record<string, unknown> }
  | { readonly ok: false; readonly code: 'invalid-envelope' | 'pollution-key' | 'invalid-help-params'; readonly error: string }

/**
 * Strict fail-closed parser for the `a2a` root envelope (`domain`, `action`, `params`).
 * Rejects extra fields (including caller-supplied `contract`), non-plain objects, non-string selectors,
 * prototype-pollution keys, and invalid `help` parameter combinations.
 */
export function parseEnvelopeInput(raw: unknown): ParsedEnvelope {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'invalid-envelope', error: 'a2a input must be a plain JSON object' }
  }
  for (const key of Object.keys(raw)) {
    if (POISON_KEYS.has(key)) return { ok: false, code: 'pollution-key', error: `disallowed key: ${key}` }
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) return { ok: false, code: 'invalid-envelope', error: `unexpected envelope field: ${key}` }
  }
  const { domain, action, params } = raw
  if (typeof action !== 'string' || action === '' || POISON_KEYS.has(action)) {
    return { ok: false, code: 'invalid-envelope', error: 'action must be a non-empty string' }
  }
  if (domain !== undefined && (typeof domain !== 'string' || domain === '' || POISON_KEYS.has(domain))) {
    return { ok: false, code: 'invalid-envelope', error: 'domain must be a non-empty string when provided' }
  }
  if (params !== undefined) {
    if (!isPlainObject(params)) return { ok: false, code: 'invalid-envelope', error: 'params must be a plain object when provided' }
    if (hasPrototypePollutionKey(params)) return { ok: false, code: 'pollution-key', error: 'params contains a disallowed key' }
  }
  if (action === 'help') {
    const p = params ?? {}
    for (const key of Object.keys(p)) {
      if (!ALLOWED_HELP_PARAM_KEYS.has(key)) {
        return { ok: false, code: 'invalid-help-params', error: `help params only accept action and op; got ${key}` }
      }
    }
    const targetAction = p.action
    const targetOp = p.op
    if (targetAction !== undefined && (typeof targetAction !== 'string' || targetAction === '' || POISON_KEYS.has(targetAction))) {
      return { ok: false, code: 'invalid-help-params', error: 'help params.action must be a non-empty string' }
    }
    if (targetOp !== undefined && (typeof targetOp !== 'string' || targetOp === '' || POISON_KEYS.has(targetOp))) {
      return { ok: false, code: 'invalid-help-params', error: 'help params.op must be a non-empty string' }
    }
    if (targetAction !== undefined && domain === undefined) {
      return { ok: false, code: 'invalid-help-params', error: 'help params.action requires domain' }
    }
    if (targetOp !== undefined && (domain === undefined || targetAction === undefined)) {
      return { ok: false, code: 'invalid-help-params', error: 'help params.op requires domain and params.action' }
    }
    if (targetOp !== undefined && (domain !== 'blueprint' || targetAction !== 'propose')) {
      return { ok: false, code: 'invalid-help-params', error: 'help params.op is only valid for blueprint/propose' }
    }
    return {
      ok: true,
      kind: 'help',
      ...(domain !== undefined ? { domain } : {}),
      ...(targetAction !== undefined ? { targetAction } : {}),
      ...(targetOp !== undefined ? { targetOp } : {}),
    }
  }
  if (domain === undefined) {
    return { ok: false, code: 'invalid-envelope', error: 'domain is required for non-help actions' }
  }
  return { ok: true, kind: 'action', domain, action, params: params ?? {} }
}

export type ActionIdentityKind = 'help' | 'action' | 'unresolved'

export interface ActionIdentity {
  readonly formatVersion: typeof ACTION_IDENTITY_FORMAT_VERSION
  readonly dispatchContract: typeof A2A_DISPATCH_CONTRACT
  readonly manifestRevision: string
  readonly executionId: string
  readonly kind: ActionIdentityKind
  /** Resolved canonical capability ID (`a2a_help` for local help, `undefined` when unresolved). */
  readonly capabilityId: string | undefined
  readonly domain: string | undefined
  readonly action: string | undefined
  readonly legacyName: string | undefined
  readonly peerContent: PeerContentClass | 'unknown'
  /** Transport surface that carried the call (`a2a`, legacy tool name, or `run_code`). */
  readonly transportName: string
  readonly callId: string | undefined
  readonly rootCallId: string | undefined
  readonly parentCallId: string | undefined
  readonly subCallId: string | undefined
  readonly executorSession: string | undefined
  readonly authoritySession: string | undefined
  readonly teamRef: string | undefined
}

export interface ResolveIdentityInput {
  readonly transportName: string
  readonly rawInput: unknown
  readonly callId?: string
  readonly rootCallId?: string
  readonly parentCallId?: string
  readonly subCallId?: string
  readonly executorSession?: string
  readonly authoritySession?: string
  readonly teamRef?: string
  readonly executionId?: string
}

/**
 * Pure, side-effect-free host-side resolution producing an immutable `ActionIdentity`.
 * Works identically for the new `a2a` root envelope and for legacy tool names.
 */
export function resolveActionIdentity(input: ResolveIdentityInput): {
  readonly identity: ActionIdentity
  readonly parsed?: ParsedEnvelope
  readonly entry?: CanonicalActionEntry
} {
  const base = {
    formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
    dispatchContract: A2A_DISPATCH_CONTRACT,
    manifestRevision: A2A_MANIFEST_REVISION,
    executionId: input.executionId ?? `act-${randomUUID()}`,
    transportName: input.transportName,
    callId: input.callId,
    rootCallId: input.rootCallId,
    parentCallId: input.parentCallId,
    subCallId: input.subCallId,
    executorSession: input.executorSession,
    authoritySession: input.authoritySession,
    teamRef: input.teamRef,
  }

  if (input.transportName !== A2A_ROOT_TOOL_NAME) {
    const entry = resolveLegacyCapability(input.transportName)
    if (entry === undefined) {
      return {
        identity: Object.freeze({
          ...base,
          kind: 'unresolved',
          capabilityId: undefined,
          domain: undefined,
          action: undefined,
          legacyName: undefined,
          peerContent: 'unknown',
        }),
      }
    }
    return {
      entry,
      identity: Object.freeze({
        ...base,
        kind: 'action',
        capabilityId: entry.capabilityId,
        domain: entry.domain,
        action: entry.action,
        legacyName: entry.legacyName,
        peerContent: entry.peerContent,
      }),
    }
  }

  const parsed = parseEnvelopeInput(input.rawInput)
  if (!parsed.ok) {
    return {
      parsed,
      identity: Object.freeze({
        ...base,
        kind: 'unresolved',
        capabilityId: undefined,
        domain: undefined,
        action: undefined,
        legacyName: undefined,
        peerContent: 'unknown',
      }),
    }
  }

  if (parsed.kind === 'help') {
    const validDomain = parsed.domain === undefined || isKnownDomain(parsed.domain)
    const validTarget = parsed.targetAction === undefined || resolveCanonicalAction(parsed.domain, parsed.targetAction) !== undefined
    if (!validDomain || !validTarget) {
      return {
        parsed,
        identity: Object.freeze({
          ...base,
          kind: 'unresolved',
          capabilityId: undefined,
          domain: parsed.domain,
          action: 'help',
          legacyName: undefined,
          peerContent: 'unknown',
        }),
      }
    }
    return {
      parsed,
      identity: Object.freeze({
        ...base,
        kind: 'help',
        capabilityId: 'a2a_help',
        domain: parsed.domain,
        action: 'help',
        legacyName: undefined,
        peerContent: 'local',
      }),
    }
  }

  const entry = resolveCanonicalAction(parsed.domain, parsed.action)
  if (entry === undefined) {
    return {
      parsed,
      identity: Object.freeze({
        ...base,
        kind: 'unresolved',
        capabilityId: undefined,
        domain: parsed.domain,
        action: parsed.action,
        legacyName: undefined,
        peerContent: 'unknown',
      }),
    }
  }
  return {
    parsed,
    entry,
    identity: Object.freeze({
      ...base,
      kind: 'action',
      capabilityId: entry.capabilityId,
      domain: entry.domain,
      action: entry.action,
      legacyName: entry.legacyName,
      peerContent: entry.peerContent,
    }),
  }
}

/**
 * Private side-table binding registry-issued `exec.token` objects to immutable `ActionIdentity` records.
 * Never mutates frozen `exec` objects and never accepts caller-supplied token strings.
 */
export class ActionIdentityRegistry {
  private readonly table = new WeakMap<object, ActionIdentity>()

  bind(token: object, identity: ActionIdentity): void {
    if (this.table.has(token)) throw new Error('exec.token already bound to an ActionIdentity')
    this.table.set(token, identity)
  }

  get(token: object | null | undefined): ActionIdentity | undefined {
    return token !== null && token !== undefined && typeof token === 'object' ? this.table.get(token) : undefined
  }
}

export type JournalPhase = 'started' | 'denied' | 'settled' | 'uncertain'

export interface ActionOutcomeFacts {
  readonly phase: Exclude<JournalPhase, 'started'>
  readonly ok: boolean
  readonly peerContent?: boolean
  readonly outboundBody?: boolean
  readonly errorCode?: string
}

export interface ActionJournalRecord {
  readonly formatVersion: typeof ACTION_IDENTITY_FORMAT_VERSION
  readonly dispatchContract: typeof A2A_DISPATCH_CONTRACT
  readonly manifestRevision: string
  readonly at: string
  readonly executionId: string
  readonly phase: JournalPhase
  readonly kind: ActionIdentityKind
  readonly capabilityId: string | undefined
  readonly domain: string | undefined
  readonly action: string | undefined
  readonly legacyName: string | undefined
  readonly transportName: string
  readonly callId: string | undefined
  readonly rootCallId: string | undefined
  readonly parentCallId: string | undefined
  readonly subCallId: string | undefined
  readonly executorSession: string | undefined
  readonly authoritySession: string | undefined
  readonly teamRef: string | undefined
  readonly ok?: boolean
  readonly peerContent?: boolean
  readonly outboundBody?: boolean
  readonly errorCode?: string
}

export type JournalLookupResult =
  | { readonly status: 'found'; readonly started: ActionJournalRecord; readonly final?: ActionJournalRecord; readonly sourceSession: string }
  | { readonly status: 'missing' }
  | { readonly status: 'ambiguous'; readonly reason: string }
  | { readonly status: 'corrupt'; readonly reason: string }

export interface ActionJournalDeps {
  /** Host-controlled runtime directory where session-segmented journal files are stored. */
  readonly dir: string
  readonly now?: () => string
  /** Optional fault-injection hook for verifying fail-closed barriers on start/outcome writes. */
  readonly persistLine?: (filePath: string, line: string, phase: JournalPhase) => void
}

function defaultDurableAppend(filePath: string, line: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const fd = openSync(filePath, 'a', 0o600)
  try {
    writeSync(fd, line, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function sessionSegmentName(sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 32)
  return `${hash}.jsonl`
}

/**
 * Single-writer, session-segmented durable ActionJournal (#909 §2.3 B1).
 * Stores ONLY identity, correlation IDs, lifecycle phase, and boolean/enum provenance facts
 * (never credentials, raw sensitive parameters, or remote body text).
 */
export class ActionJournal {
  private readonly now: () => string
  private readonly persistLine: (filePath: string, line: string, phase: JournalPhase) => void

  constructor(private readonly d: ActionJournalDeps) {
    this.now = d.now ?? (() => new Date().toISOString())
    this.persistLine = d.persistLine ?? ((filePath, line) => defaultDurableAppend(filePath, line))
  }

  segmentPath(sessionId: string): string {
    return join(this.d.dir, sessionSegmentName(sessionId))
  }

  private write(sessionId: string, record: ActionJournalRecord): void {
    const file = this.segmentPath(sessionId)
    this.persistLine(file, `${JSON.stringify(record)}\n`, record.phase)
  }

  private buildRecord(identity: ActionIdentity, phase: JournalPhase, outcome?: ActionOutcomeFacts): ActionJournalRecord {
    return {
      formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
      dispatchContract: identity.dispatchContract,
      manifestRevision: identity.manifestRevision,
      at: this.now(),
      executionId: identity.executionId,
      phase,
      kind: identity.kind,
      capabilityId: identity.capabilityId,
      domain: identity.domain,
      action: identity.action,
      legacyName: identity.legacyName,
      transportName: identity.transportName,
      callId: identity.callId,
      rootCallId: identity.rootCallId,
      parentCallId: identity.parentCallId,
      subCallId: identity.subCallId,
      executorSession: identity.executorSession,
      authoritySession: identity.authoritySession,
      teamRef: identity.teamRef,
      ...(outcome !== undefined ? {
        ok: outcome.ok,
        ...(outcome.peerContent !== undefined ? { peerContent: outcome.peerContent } : {}),
        ...(outcome.outboundBody !== undefined ? { outboundBody: outcome.outboundBody } : {}),
        ...(outcome.errorCode !== undefined ? { errorCode: outcome.errorCode } : {}),
      } : {}),
    }
  }

  /** Must succeed with durable barrier BEFORE any business handler runs. */
  recordStart(sessionId: string, identity: ActionIdentity): ActionJournalRecord {
    const rec = this.buildRecord(identity, 'started')
    this.write(sessionId, rec)
    return rec
  }

  /** Must succeed with durable barrier BEFORE delivering results to model/SDK. */
  recordOutcome(sessionId: string, identity: ActionIdentity, outcome: ActionOutcomeFacts): ActionJournalRecord {
    const rec = this.buildRecord(identity, outcome.phase, outcome)
    this.write(sessionId, rec)
    return rec
  }

  /**
   * Look up a native (`executionId` / `callId`) or PTC (`rootCallId` + `parentCallId` + `subCallId`) action
   * across the current session and its ordered `fork` ancestor chain.
   * Never guesses `'local'` on missing, duplicate, conflicting, unknown-version, or corrupt records.
   */
  lookup(
    sessionChain: readonly string[],
    query: { readonly executionId?: string; readonly callId?: string; readonly rootCallId?: string; readonly parentCallId?: string; readonly subCallId?: string },
  ): JournalLookupResult {
    const wantsPtc = query.rootCallId !== undefined || query.parentCallId !== undefined || query.subCallId !== undefined
    if (query.executionId === undefined && query.callId === undefined && !wantsPtc) {
      return { status: 'missing' }
    }
    if (wantsPtc && (query.rootCallId === undefined || query.subCallId === undefined)) {
      return { status: 'ambiguous', reason: 'PTC lookup requires both rootCallId and subCallId' }
    }

    const matches = new Map<string, { started?: ActionJournalRecord; final?: ActionJournalRecord; sourceSession: string; conflict?: string }>()
    for (const sessionId of sessionChain) {
      const file = this.segmentPath(sessionId)
      if (!existsSync(file)) continue
      let text: string
      try { text = readFileSync(file, 'utf8') } catch (error) { return { status: 'corrupt', reason: String(error) } }
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim()
        if (line === '') continue
        let rec: ActionJournalRecord
        try { rec = JSON.parse(line) as ActionJournalRecord } catch { return { status: 'corrupt', reason: 'malformed JSONL line in ActionJournal' } }
        if (rec.formatVersion !== ACTION_IDENTITY_FORMAT_VERSION || rec.dispatchContract !== A2A_DISPATCH_CONTRACT || typeof rec.executionId !== 'string') {
          return { status: 'corrupt', reason: 'unsupported ActionJournal formatVersion or dispatchContract' }
        }
        const matched = query.executionId !== undefined
          ? rec.executionId === query.executionId
          : wantsPtc
            ? rec.rootCallId === query.rootCallId && rec.subCallId === query.subCallId && (query.parentCallId === undefined || rec.parentCallId === query.parentCallId)
            : rec.callId === query.callId
        if (!matched) continue

        const bucket = matches.get(rec.executionId) ?? { sourceSession: sessionId }
        if (bucket.sourceSession !== sessionId) {
          return { status: 'ambiguous', reason: `duplicate executionId ${rec.executionId} across sessions` }
        }
        if (rec.phase === 'started') {
          if (bucket.started !== undefined) return { status: 'ambiguous', reason: `duplicate started record for ${rec.executionId}` }
          bucket.started = rec
        } else {
          if (bucket.final !== undefined) return { status: 'ambiguous', reason: `duplicate final record for ${rec.executionId}` }
          bucket.final = rec
        }
        matches.set(rec.executionId, bucket)
      }
    }

    if (matches.size === 0) return { status: 'missing' }
    if (matches.size > 1) return { status: 'ambiguous', reason: `multiple distinct executions (${String(matches.size)}) matched correlation key` }
    const [only] = [...matches.values()]
    if (only!.started === undefined) {
      return { status: 'corrupt', reason: 'final record found without preceding started barrier' }
    }
    return {
      status: 'found',
      started: only!.started,
      ...(only!.final !== undefined ? { final: only!.final } : {}),
      sourceSession: only!.sourceSession,
    }
  }
}
