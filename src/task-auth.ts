/**
 * Task authorization (gh#114, design docs/design/114-task-authorization.md).
 *
 * S1: the inbound admission rules as ONE pure decision over this host's own
 * records. It answers not only "is this caller admissible?" (the refusal text
 * the faces have always shown, byte for byte) but also WHICH rule admitted it
 * and on which shared teams — the facts the immutable per-task authorization
 * record (S2) freezes at birth. The host's closures (`a2aCallerRefusal`,
 * `joinedFaceAdmissionRefusal`) are thin wrappers over this module, so the
 * faces and the record can never disagree.
 *
 * Also here, as the single implementation: the allowlist version hash (§2.3).
 * @module @nelsonlongxiang/dsh-open-a2a-net/task-auth
 */
import { createHash } from 'node:crypto'
import { CLI_HANDLE_RE } from './cli-deposit.ts'
import { cliHomeOrigin } from './cli-home.ts'
import { activeDelegationHolder, type TaskDelegation } from './task-delegation.ts'

/** The admission basis (closed set, design §2.2). */
export type Via = 'host-face' | 'joined-session' | 'canvas-member' | 'peer-org' | 'cli-deposit' | 'open'

/** The exact rule that admitted a caller (closed set, design §2.2). */
export type AdmissionRule =
  | 'scope-off'
  | 'host-face'
  | 'local-exempt'
  /** Roster teams are removed (#282): no decision produces it; records born before still carry it and must stay readable. */
  | 'roster-shared'
  | 'canvas-shared'
  | 'remote-ref-samezone'
  | 'remote-ref-foreign'
  | 'remote-ref-cli'
  | 'peer-org'
  | 'node-fact'
  | 'cli-deposit'
  /**
   * Owner ruling 2026-11-14 (option B): a session on a host the operator linked asks a superagent team at its canvas
   * address. The team owner decides whether it takes the request (M12 sender card); the host only checks the link.
   */
  | 'superagent-intake'
  | 'request-recovery'

/** Every rule's basis — the mapping the authorization record stores beside the rule. */
export const VIA_OF: Readonly<Record<AdmissionRule, Via>> = {
  'scope-off': 'open',
  'host-face': 'host-face',
  'local-exempt': 'host-face',
  'roster-shared': 'joined-session',
  'canvas-shared': 'canvas-member',
  'remote-ref-samezone': 'canvas-member',
  'remote-ref-foreign': 'canvas-member',
  'remote-ref-cli': 'canvas-member',
  'peer-org': 'peer-org',
  'node-fact': 'joined-session',
  'cli-deposit': 'cli-deposit',
  'superagent-intake': 'peer-org',
  'request-recovery': 'peer-org',
}


/**
 * One admission decision. `basis` lists every shared team that held; `rule`
 * is the first branch of the decision that hit (deterministic, so a record
 * built from it is reproducible).
 */
export type Admission =
  | { readonly ok: true; readonly via: Via; readonly rule: AdmissionRule; readonly basis: readonly string[] }
  | { readonly ok: false; readonly refusal: string; readonly next?: string }

/** The refusal text of a decision, or undefined when admitted — the shape the faces have always read. */
export const refusalOf = (admission: Admission): string | undefined => (admission.ok ? undefined : admission.refusal)

const admitted = (rule: AdmissionRule, basis: readonly string[] = []): Admission => ({ ok: true, via: VIA_OF[rule], rule, basis })
/** #282 S1: a refusal may carry the one step the caller (or this host's operator) can take next. */
const refused = (refusal: string, next?: string): Admission => ({ ok: false, refusal, ...(next !== undefined ? { next } : {}) })
/** The next step of a refused decision, or undefined. */
export const nextOf = (a: Admission): string | undefined => (a.ok ? undefined : a.next)
const linkNext = (caller: string, target?: string): string => `ask this host's operator to put ${caller} in a canvas team${target !== undefined ? ` with ${target}` : ''} in the A2A workbench, or route through a member of a team you already share`

/** One cached peer card's published canvas org (gh#71). */
export interface PeerOrgEntry { readonly team?: unknown; readonly members?: unknown }

/**
 * This host's records, read at decision time. Every field the admission
 * rules consult and nothing else — the caller's self-description never
 * appears here (gh#7 N3, V5).
 */
export interface AdmissionRecords {
  readonly zone: string
  readonly teamScope: boolean
  id8(id: string): string
  canvasTeamOf(name: string): string
  joined(): readonly string[]
  /** Caller-only proof projection; targets still use the complete local registry. */
  callerJoined?(): readonly string[]
  canvasNames(): readonly string[]
  /** Canvas names the session sits in. */
  canvasTeamsOf(sessionId: string): readonly string[]
  canvasMembersOf(name: string): readonly string[]
  callerCanvasMembersOf?(name: string): readonly string[]
  canvasRemoteMembersOf(name: string): readonly string[]
  /** The canvasOrg lists of the warm peer-card cache. */
  peerOrgs(): Iterable<readonly PeerOrgEntry[]>
  /** Those of the hosts this one lists alone: not of one that was only referred to, or that a session has looked at. */
  listedPeerOrgs?(): Iterable<readonly PeerOrgEntry[]>
  liveNodeIds(): readonly string[]
  cliDeposited(handle: string): boolean
  /** An operator-pinned CLI home, absent for ambiguous/unlinked CLI refs. */
  cliHomeOf?(handle: string): string | undefined
  /**
   * superagent-root-team S5: the CLI identities on other hosts the operator linked to a canvas as requesters (a root
   * team's identity a child team admitted). A remote CLI's operator link, like a remote member; never a member.
   */
  canvasRequestersOf?(name: string): readonly string[]
}

/** The canvas teams whose operator linked this remote CLI handle: as a remote member or as a requester (S5). */
export function remoteCliBasis(r: AdmissionRecords, caller: string): string[] {
  return r.canvasNames().filter(name => r.canvasRemoteMembersOf(name).includes(caller) || (r.canvasRequestersOf?.(name) ?? []).includes(caller)).map(name => r.canvasTeamOf(name))
}

/** Bound signer evidence and a fresh full-card online check, never caller self-description. */
export interface RemoteCliProof { readonly origin: string; readonly viaUrl: string; readonly bound: boolean; readonly online: boolean; readonly key?: string }

const ZONE_ID8 = /^[a-z0-9-]+\/[0-9a-f]{8}$/i

const teamlessText = (caller: string): string =>
  `caller "${caller}" declares no team membership on this host — a teamless node has no network (S3 phase-3 admission). Put both ends in one canvas team, or route through a teamed member.`

/**
 * W1/W2 shared-team admission core: a same-zone zone/id8 caller passes when
 * it holds a team this host's records also hold. The caller's basis is its
 * canvas memberships (W2②); a handle that
 * resolves to no local session is a cross-host member whose basis is this
 * host's remote member refs (#43) and the warm cache's two-way canvasOrg
 * (gh#71 ②). F5: with a target, the intersection is at target level, where a
 * team on a listed peer's card that names both ends counts for a local caller too.
 */
export function sameZoneAdmission(r: AdmissionRecords, caller: string, targetTeam?: string): Admission {
  // Declared team → the rule that declared it, in first-hit order.
  const declared = new Map<string, AdmissionRule>()
  const declare = (team: string, rule: AdmissionRule): void => { if (!declared.has(team)) declared.set(team, rule) }
  let callerSessionId: string | undefined
  for (const id of r.callerJoined?.() ?? r.joined()) {
    if (`${r.zone}/${r.id8(id)}` === caller) { callerSessionId = id; break }
  }
  // Canvas members mix two shapes: a local session sits by session id, but a
  // member added across hosts (gh#41 fleet editing) is stored by its
  // zone/id8 handle even when the session is local here. Match either — the
  // sending side's gate already does (review of PR #129).
  if (callerSessionId !== undefined) {
    for (const name of r.canvasTeamsOf(callerSessionId)) declare(r.canvasTeamOf(name), 'canvas-shared')
    for (const name of r.canvasNames()) {
      if ((r.callerCanvasMembersOf?.(name) ?? r.canvasMembersOf(name)).includes(caller)) declare(r.canvasTeamOf(name), 'canvas-shared')
    }
  } else {
    for (const name of r.canvasNames()) {
      if (r.canvasRemoteMembersOf(name).includes(caller)) declare(r.canvasTeamOf(name), 'remote-ref-samezone')
    }
    const ownHandles = new Set<string>([r.zone, ...r.joined().map(id => `${r.zone}/${r.id8(id)}`)])
    for (const org of r.peerOrgs()) {
      for (const e of org) {
        if (typeof e.team !== 'string' || e.team === '' || !Array.isArray(e.members)) continue
        if (e.members.includes(caller) && e.members.some(m => typeof m === 'string' && ownHandles.has(m))) declare(e.team, 'peer-org')
      }
    }
  }
  // Target links → whether only the warm peer-card cache supplied them.
  const viaCacheOnly = new Map<string, boolean>()
  /**
   * Admit on the declared teams that `holds`. A team the decision owes to the
   * peer-card cache alone (declared from a cached org, or linked to the
   * target only by one) is basis `peer-org:<team>`, and an admission that
   * would vanish without the cache is labelled `peer-org` — the record (S2)
   * must re-judge it on every change, since the cache is not in the
   * allowlist version (design §2.3; review of PR #126 P2).
   */
  const pass = (holds: (team: string) => boolean): Admission | undefined => {
    const hits = [...declared.keys()].filter(holds)
    if (hits.length === 0) return undefined
    const cached = (team: string): boolean => declared.get(team) === 'peer-org' || viaCacheOnly.get(team) === true
    const firm = hits.find(team => !cached(team))
    return admitted(firm === undefined ? 'peer-org' : declared.get(firm)!, hits.map(team => (cached(team) ? `peer-org:${team}` : team)))
  }
  const routable = new Set<string>([r.zone])
  for (const id of r.joined()) routable.add(`${r.zone}/${r.id8(id)}`)
  for (const name of r.canvasNames()) routable.add(r.canvasTeamOf(name))
  if (targetTeam !== undefined && targetTeam !== r.zone) {
    let targetLinks: Set<string> | undefined
    // gh#128: a canvas team (`<zone>/canvas/<name>`) also starts with
    // `<zone>/`. Resolve it as a canvas FIRST — read as a session id8 it
    // matched no session, the canvas branch below was unreachable, and a
    // canvas target fell back to the host-level basis (any shared link
    // opened every canvas team).
    const targetCanvas = r.canvasNames().find(name => r.canvasTeamOf(name) === targetTeam)
    const targetId8 = targetCanvas === undefined && targetTeam.startsWith(`${r.zone}/`) ? targetTeam.slice(r.zone.length + 1) : undefined
    if (targetId8 !== undefined) {
      const targetSession = r.joined().find(sessionId => r.id8(sessionId) === targetId8)
      if (targetSession !== undefined) {
        targetLinks = new Set<string>()
        for (const name of r.canvasTeamsOf(targetSession)) targetLinks.add(r.canvasTeamOf(name))
        for (const name of r.canvasNames()) {
          if (r.canvasMembersOf(name).includes(targetTeam)) targetLinks.add(r.canvasTeamOf(name))
        }
        // A caller that lives here as the target does has not been checked by its host: of those teams only a listed host's counts.
        for (const org of callerSessionId === undefined ? r.peerOrgs() : r.listedPeerOrgs?.() ?? []) {
          for (const e of org) {
            if (typeof e.team !== 'string' || e.team === '' || !Array.isArray(e.members)) continue
            if (!e.members.includes(caller) || !e.members.includes(targetTeam)) continue
            declare(e.team, 'peer-org')
            if (!targetLinks.has(e.team)) { targetLinks.add(e.team); viaCacheOnly.set(e.team, true) }
          }
        }
      }
    } else {
      const canvasName = targetCanvas
      if (canvasName !== undefined) {
        targetLinks = new Set<string>([targetTeam])
      }
    }
    if (targetLinks !== undefined) {
      const links = targetLinks
      const hit = pass(t => links.has(t))
      if (hit !== undefined) return hit
      return refused(declared.size === 0
        ? teamlessText(caller)
        : `caller "${caller}" shares no team with target "${targetTeam}" — declared [${[...declared.keys()].join(', ')}], target links [${[...links].join(', ')}] (F5 target-level admission: a host-level link alone does not open every session team).`, linkNext(caller, targetTeam))
    }
  }
  const hit = pass(t => routable.has(t))
  if (hit !== undefined) return hit
  return refused(declared.size === 0
    ? teamlessText(caller)
    : `caller "${caller}" declares teams [${[...declared.keys()].join(', ')}] — none is routable on this node (shared-team admission). Put both ends in one canvas team, or route through a teamed member.`, linkNext(caller, targetTeam))
}

/**
 * W1: the joined-face gate for the LOCAL dispatch candidate — only a
 * zone/id8 label of THIS zone is judged (the shared-team core); every other
 * label is outside this gate.
 */
export function joinedFaceAdmission(r: AdmissionRecords, callerSession: string | undefined, targetTeam?: string): Admission | undefined {
  if (callerSession === undefined || callerSession === '') return undefined
  if (!ZONE_ID8.test(callerSession)) return undefined
  if (callerSession.slice(0, callerSession.indexOf('/')) !== r.zone) return undefined
  return sameZoneAdmission(r, callerSession, targetTeam)
}

/**
 * #139: the admission an in-process dispatch is recorded under (design §2.4):
 * the joined face's shared-team verdict, or `local-exempt` for the callers
 * dispatchLocalCandidate does not gate (the initiator face, a foreign-zone
 * label, an agent-less call). A refused joined face never dispatches.
 */
export function localCandidateAdmission(r: AdmissionRecords, callerSession: string | undefined, targetTeam?: string): Admission {
  return joinedFaceAdmission(r, callerSession, targetTeam) ?? admitted('local-exempt')
}

/** Inbound admission for the peer faces (/a2a/direct, /a2a/log): caller_session is the contract. */
export function callerAdmission(r: AdmissionRecords, caller: string, targetTeam?: string, cliProof?: RemoteCliProof): Admission {
  if (!r.teamScope) return admitted('scope-off')
  if (caller === '') {
    return refused('caller_session is required — anonymous deliveries are refused (S3 phase-3b). Pass caller_session as <zone>/<id8>.', 'send caller_session as your <zone>/<id8> handle (a2a-net does this for you)')
  }
  if (caller === r.zone) return admitted('host-face')
  if (ZONE_ID8.test(caller)) {
    const callerZone = caller.slice(0, caller.indexOf('/'))
    if (callerZone === r.zone) return sameZoneAdmission(r, caller, targetTeam)
    // Foreign-zone handle (N3/N4): only this host's operator-added remote member refs.
    const basis = r.canvasNames().filter(name => r.canvasRemoteMembersOf(name).includes(caller)).map(name => r.canvasTeamOf(name))
    if (basis.length > 0) return admitted('remote-ref-foreign', basis)
    return refused(`caller "${caller}" has no operator-established link on this node — cross-host admission requires a canvas remote membership this host's operator added (N3/N4: the caller's own card claims are self-description, not links). Ask this host's operator to add the member in the A2A workbench, or route through a linked member.`, linkNext(caller, targetTeam))
  }
  // A foreign CLI handle is never a free-form node fact: its operator link,
  // pinned home, bound signer, and fresh online row must ALL hold.
  if (CLI_HANDLE_RE.test(caller) && !r.cliDeposited(caller)) {
    const basis = remoteCliBasis(r, caller)
    if (basis.length === 0) return refused(`remote CLI ${caller} has no operator-established canvas link`, linkNext(caller, targetTeam))
    const home = r.cliHomeOf?.(caller)
    if (home === undefined) return refused(`remote CLI ${caller} home is not pinned`, `ask this host's operator to pin ${caller}'s home host when adding it to the canvas team (workbench member dialog)`)
    if (cliProof?.bound !== true || cliHomeOrigin(cliProof.origin) !== home || cliHomeOrigin(cliProof.viaUrl) !== home) return refused(`remote CLI ${caller} signer does not match pinned home`, `send through ${caller}'s pinned home host only`)
    if (cliProof.online !== true) return refused(`remote CLI ${caller} is offline or home card could not be read`, 'run `a2a-net publish` on the home host, then send again with a new task id')
    return admitted('remote-ref-cli', basis)
  }
  // Free-form label: only this host's own node facts (V3).
  if (r.joined().includes(caller)) return admitted('node-fact')
  for (const id of r.joined()) {
    if (`${r.zone}/${r.id8(id)}` === caller) return admitted('node-fact')
  }
  if (r.liveNodeIds().includes(caller)) return admitted('node-fact')
  // gh#45: a deposited CLI handle is a published node fact of this host.
  if (r.cliDeposited(caller)) return admitted('cli-deposit')
  return refused(`caller_session "${caller}" matches no node fact on this host (joined session id, live node label, or deposited CLI handle) — free-form caller labels are self-description and are not admissible (N3). Pass caller_session as <zone>/<id8> with an operator-established link.`, 'send caller_session as a <zone>/<id8> handle this host has linked; free-form labels are never admitted')
}

/**
 * superagent p1-mail-admission (M-2): the admission `caller` would get delivering to `targetTeam` NOW — the same rules
 * the settlement judge rechecks with (local face: localCandidateAdmission; otherwise callerAdmission). A remote CLI is
 * judged on its operator link and pinned home only, as recheckRemoteCliAuthorization does: being online and the signer
 * binding are facts of one delivery, not of the link.
 */
export function recheckCallerAdmission(r: AdmissionRecords, caller: string, targetTeam: string, local: boolean): Admission {
  if (local) return localCandidateAdmission(r, caller, targetTeam)
  if (r.teamScope && CLI_HANDLE_RE.test(caller) && !r.cliDeposited(caller)) {
    const basis = remoteCliBasis(r, caller)
    if (basis.length === 0) return refused(`remote CLI ${caller} has no operator-established canvas link`)
    if (r.cliHomeOf?.(caller) === undefined) return refused(`remote CLI ${caller} home is not pinned`)
    return admitted('remote-ref-cli', basis)
  }
  return callerAdmission(r, caller, targetTeam)
}

/** Revalidate only mutable operator authority, not already-verified birth-time identity or liveness. */
export function recheckRemoteCliAuthorization(r: AdmissionRecords, auth: TaskAuthorization): Admission {
  if (!r.teamScope) return admitted('scope-off')
  const basis = remoteCliBasis(r, auth.caller)
  if (basis.length === 0) return refused(`remote CLI ${auth.caller} has no operator-established canvas link`)
  const home = r.cliHomeOf?.(auth.caller)
  if (home === undefined || home !== cliHomeOrigin(auth.carrier_url)) return refused(`remote CLI ${auth.caller} pinned home changed`)
  return admitted('remote-ref-cli', basis)
}

/**
 * The inputs of the allowlist version (design §2.3): only operator-controlled
 * records the admission rules really read. The peer-card canvasOrg is left
 * out on purpose — it is the remote's self-description and churns with the
 * cache; a peer-org record carries its org entry in `basis` instead.
 */
export interface AllowlistInputs {
  readonly zone: string
  readonly scope: readonly [teamScope: boolean, originClaimWindow: boolean]
  readonly joined: readonly string[]
  readonly canvas: readonly (readonly [team: string, members: readonly string[]])[]
  readonly cli: readonly string[]
  readonly cliHome?: readonly (readonly [handle: string, origin: string])[]
  readonly links: readonly string[]
}

const sortedUnique = (values: readonly string[]): string[] => [...new Set(values)].sort()
const pairKey = (pair: readonly [string, string]): string => JSON.stringify(pair)

/**
 * The canonical JSON the version hashes: fixed key order, arrays sorted and
 * deduplicated, no whitespace. Strings sort by UTF-16 code unit (JavaScript's
 * default `sort`) and are NOT Unicode-normalized: another implementation must
 * do the same to reproduce a version.
 */
export function canonicalAllowlist(inputs: AllowlistInputs): string {
  // A canvas team listed twice is one team: union its members, so input order never matters.
  const members = new Map<string, string[]>()
  for (const [team, list] of inputs.canvas) members.set(team, [...(members.get(team) ?? []), ...list])
  const canvas = [...members.entries()].map(([team, list]) => [team, sortedUnique(list)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify({
    zone: inputs.zone,
    scope: [inputs.scope[0], inputs.scope[1]],
    joined: sortedUnique(inputs.joined),
    // Roster teams are removed (#282); the empty key stays so a host that never had one keeps its version.
    roster: [],
    canvas,
    cli: sortedUnique(inputs.cli),
    ...(inputs.cliHome !== undefined && inputs.cliHome.length > 0 ? { cliHome: [...new Map(inputs.cliHome.map(p => [JSON.stringify(p), p])).values()].sort((a, b) => pairKey(a) < pairKey(b) ? -1 : pairKey(a) > pairKey(b) ? 1 : 0) } : {}),
    links: sortedUnique(inputs.links),
  })
}

/** `al1:` + the first 16 hex of sha256 over the canonical inputs. */
export function allowlistVersion(inputs: AllowlistInputs): string {
  return `al1:${createHash('sha256').update(canonicalAllowlist(inputs)).digest('hex').slice(0, 16)}`
}

// ── S2: the immutable per-task authorization record (design §2.1, §2.4, §2.5) ──

/**
 * How strongly the caller's identity was proven at birth:
 * - `origin-claim`: a bound, audience-correct envelope verified on a root-origin card for this caller.
 * - `claim-mismatch`: bound proof names another caller, or root-origin derivation failed.
 * - `legacy-window`: no envelope, admitted inside the OriginClaim window.
 * - `unbound`: a v1 signature proves only key possession, not origin.
 * - `cli-identity`: a deposited CLI key proves the local CLI handle, not market issuer origin.
 * - `in-process`: a local delivery inside this host (S4).
 * - `none`: no identity evidence at all.
 */
export type AuthProof = 'origin-claim' | 'claim-mismatch' | 'legacy-window' | 'unbound' | 'cli-identity' | 'in-process' | 'none'

/**
 * Frozen on an inbound ledger row when it is born, archived with it, never
 * mutated: the answer to "on what authority did this host take this task".
 */
export interface TaskAuthorization {
  readonly v: 1
  /** The caller_session the admission rules judged. */
  readonly caller: string
  readonly proof: AuthProof
  /** Signed claim identity/origin retained for audit even when proof is low-trust unbound or CLI; its presence alone is not trust. */
  readonly claim?: { readonly caller: string; readonly origin: string }
  readonly ingress: 'wire' | 'local'
  readonly via: Via
  /** Signed courier host's card URL for a remote CLI, distinct from the closed-set admission via. */
  readonly carrier_url?: string
  /** Host card key frozen for a body-bound remote CLI request delivered to a team canvas. */
  readonly carrier_key?: string
  /** Verified original CLI card key; the carrier host key is a different principal. */
  readonly caller_key?: string
  readonly admission_rule: AdmissionRule
  /** Every shared team that held (cache-owed ones as `peer-org:<team>`). */
  readonly basis: readonly string[]
  readonly allowlist_version: string
  /** The team the task was delivered to. */
  readonly target: string
  /** Where the receipt is owed. */
  readonly receipt_target: string
  readonly received_at: number
  /** Audit only: the target was running another turn when the task arrived (never used to attribute turns). */
  readonly target_busy?: true
}

/** Bounds a persisted record must respect; anything outside them is malformed, not truncated. */
export const AUTH_STRING_CAP = 256
export const AUTH_BASIS_CAP = 64

const PROOFS: readonly string[] = ['origin-claim', 'claim-mismatch', 'legacy-window', 'unbound', 'cli-identity', 'in-process', 'none']
const RULES = Object.keys(VIA_OF)
/** Rules that admit on shared teams: their basis lists at least one, each once. Every other rule has an empty basis. */
const SHARED_RULES: readonly AdmissionRule[] = ['roster-shared', 'canvas-shared', 'remote-ref-samezone', 'remote-ref-foreign', 'remote-ref-cli', 'peer-org', 'request-recovery']
/** A record born more than this far in the future is a forgery or a broken clock, not a birth. */
export const AUTH_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000

/** Does a verified claim's signed zone cover the judged caller (the same name, or `<zone>/…`)? */
export const claimCovers = (caller: string, claimCaller: string): boolean =>
  claimCaller !== '' && (caller === claimCaller || caller.startsWith(`${claimCaller}/`))

/** The facts of one delivery that the admission decision does not carry. */
export interface AuthorizationFacts {
  readonly caller: string
  readonly proof: AuthProof
  readonly claim?: { readonly caller: string; readonly origin: string }
  readonly carrierUrl?: string
  readonly carrierKey?: string
  readonly callerKey?: string
  readonly ingress: 'wire' | 'local'
  readonly allowlistVersion: string
  readonly target: string
  readonly receiptTarget: string
  readonly receivedAt: number
  readonly targetBusy?: boolean
}

/** The one constructor of a record: from an admitted decision and the delivery's facts. Frozen. */
export function buildAuthorization(admission: Extract<Admission, { ok: true }>, facts: AuthorizationFacts): TaskAuthorization {
  return Object.freeze({
    v: 1 as const,
    caller: facts.caller,
    proof: facts.proof,
    ...(facts.claim !== undefined ? { claim: Object.freeze({ caller: facts.claim.caller, origin: facts.claim.origin }) } : {}),
    ingress: facts.ingress,
    via: admission.via,
    ...(facts.carrierUrl !== undefined ? { carrier_url: facts.carrierUrl } : {}),
    ...(facts.carrierKey !== undefined ? { carrier_key: facts.carrierKey } : {}),
    ...(facts.callerKey!==undefined?{caller_key:facts.callerKey}:{}),
    admission_rule: admission.rule,
    basis: Object.freeze([...admission.basis]),
    allowlist_version: facts.allowlistVersion,
    target: facts.target,
    receipt_target: facts.receiptTarget,
    received_at: facts.receivedAt,
    ...(facts.targetBusy === true ? { target_busy: true as const } : {}),
  })
}

/**
 * #114 S5: the canonical JSON of one authorization record — the single
 * implementation `authRef` hashes. Fixed key order (the {@link
 * TaskAuthorization} declaration order), absent optional fields omitted,
 * `basis` sorted and deduplicated (it is a set: the order admission found its
 * teams in is not part of the authority), no whitespace. Persisted key order
 * never matters, so a restored record yields the same ref as its original.
 */
export function canonicalAuthorization(auth: TaskAuthorization): string {
  return JSON.stringify({
    v: auth.v,
    caller: auth.caller,
    proof: auth.proof,
    ...(auth.claim !== undefined ? { claim: { caller: auth.claim.caller, origin: auth.claim.origin } } : {}),
    ingress: auth.ingress,
    via: auth.via,
    ...(auth.carrier_url !== undefined ? { carrier_url: auth.carrier_url } : {}),
    ...(auth.carrier_key !== undefined ? { carrier_key: auth.carrier_key } : {}),
    ...(auth.caller_key!==undefined?{caller_key:auth.caller_key}:{}),
    admission_rule: auth.admission_rule,
    basis: sortedUnique(auth.basis),
    allowlist_version: auth.allowlist_version,
    target: auth.target,
    receipt_target: auth.receipt_target,
    received_at: auth.received_at,
    ...(auth.target_busy === true ? { target_busy: true } : {}),
  })
}

/**
 * #114 S5: the auto-receipt envelope's `authRef` — the first 16 hex of
 * sha256 over {@link canonicalAuthorization}. Pins which inbound record a
 * host-synthesized receipt answers; recorded for audit, judged by S4.
 */
export function authorizationRef(auth: TaskAuthorization): string {
  return createHash('sha256').update(canonicalAuthorization(auth)).digest('hex').slice(0, 16)
}

const boundedString = (v: unknown, allowEmpty = false): v is string =>
  typeof v === 'string' && (allowEmpty || v !== '') && v.length <= AUTH_STRING_CAP
const validCarrierUrl = (v: unknown): v is string => {
  if (!boundedString(v)) return false
  try { const url = new URL(v); return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === v } catch { return false }
}

/**
 * Restore-side allowlist for one persisted record (design §2.5): all of it or
 * none of it — a record with any field outside its closed set or bounds, or
 * any combination admission could never have produced, is dropped whole (the
 * row is kept, as a pre-S2 row), never partially adopted. Later slices (S4
 * settlement) trust what survives, so a corrupt or hand-edited tasks.json
 * must not be able to plant a plausible record.
 * @param now - the restore clock, for the future-birth bound.
 */
export function parseAuthorization(raw: unknown, now: number = Date.now()): TaskAuthorization | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (r.v !== 1) return undefined
  // Admission always refuses an anonymous caller, and a receipt is always owed to someone.
  if (!boundedString(r.caller) || !boundedString(r.target) || !boundedString(r.receipt_target)) return undefined
  if (typeof r.proof !== 'string' || !PROOFS.includes(r.proof)) return undefined
  if (r.ingress !== 'wire' && r.ingress !== 'local') return undefined
  if (typeof r.admission_rule !== 'string' || !RULES.includes(r.admission_rule)) return undefined
  const rule = r.admission_rule as AdmissionRule
  if (r.via !== VIA_OF[rule]) return undefined
  if (rule === 'remote-ref-cli'||rule==='request-recovery' ? !validCarrierUrl(r.carrier_url) : r.carrier_url !== undefined) return undefined
  if(r.caller_key!==undefined&&(!CLI_HANDLE_RE.test(String(r.caller))||typeof r.caller_key!=='string'||r.caller_key.length===0||r.caller_key.length>512))return undefined
  if (r.carrier_key !== undefined && (rule !== 'remote-ref-cli' || r.ingress !== 'wire' || r.caller_key === undefined || r.receipt_target !== r.caller || !(r.target as string).includes('/canvas/') || !boundedString(r.carrier_key) || r.carrier_key === r.caller_key)) return undefined
  if (!Array.isArray(r.basis) || r.basis.length > AUTH_BASIS_CAP || !r.basis.every(b => boundedString(b))) return undefined
  if (new Set(r.basis).size !== r.basis.length) return undefined
  if (SHARED_RULES.includes(rule) ? r.basis.length === 0 : r.basis.length !== 0) return undefined
  // The wire proves identity by envelope or not at all; an in-process birth is local, and local-exempt only exists there.
  if (r.ingress === 'wire' ? !['origin-claim', 'claim-mismatch', 'legacy-window', 'unbound', 'cli-identity'].includes(r.proof) : r.proof !== 'in-process') return undefined
  if (rule === 'local-exempt' && r.ingress !== 'local') return undefined
  if (typeof r.allowlist_version !== 'string' || !/^al1:[0-9a-f]{16}$/.test(r.allowlist_version)) return undefined
  if (typeof r.received_at !== 'number' || !Number.isInteger(r.received_at) || r.received_at < 0 || r.received_at > now + AUTH_CLOCK_SKEW_MS) return undefined
  if (r.target_busy !== undefined && r.target_busy !== true) return undefined
  let claim: { caller: string; origin: string } | undefined
  if (r.claim !== undefined) {
    const c = r.claim as Record<string, unknown> | null
    if (c === null || typeof c !== 'object' || !boundedString(c.caller) || !boundedString(c.origin)) return undefined
    claim = { caller: c.caller as string, origin: c.origin as string }
  }
  // Unbound and deposited-CLI proofs retain their key/card claim for audit, but do not assert origin.
  const claimProof = ['origin-claim', 'claim-mismatch', 'unbound', 'cli-identity'].includes(r.proof)
  if ((claim !== undefined) !== claimProof) return undefined
  if (claim !== undefined && r.proof === 'origin-claim' && (rule === 'remote-ref-cli'||rule==='request-recovery' ? claim.origin !== r.carrier_url : !claimCovers(r.caller as string, claim.caller))) return undefined
  if ((rule === 'remote-ref-cli'||rule==='request-recovery') && (r.proof !== 'origin-claim' || claim === undefined)) return undefined
  return buildAuthorization(
    { ok: true, via: VIA_OF[rule], rule, basis: r.basis as string[] },
    {
      caller: r.caller as string, proof: r.proof as AuthProof, ...(claim !== undefined ? { claim } : {}),
      ...(rule === 'remote-ref-cli'||rule==='request-recovery' ? { carrierUrl: r.carrier_url as string } : {}),
      ...(r.caller_key!==undefined?{callerKey:r.caller_key as string}:{}),
      ...(r.carrier_key !== undefined ? { carrierKey: r.carrier_key as string } : {}),
      ingress: r.ingress, allowlistVersion: r.allowlist_version, target: r.target as string,
      receiptTarget: r.receipt_target as string, receivedAt: r.received_at, targetBusy: r.target_busy === true,
    },
  )
}

// ── S4: who may settle a task (design §4.1, §4.2, §4.4) ──────────────────────

/** `off`: no judgement. `observe` (default): judge and record, settle as before. `enforce`: an off-chain settlement is refused. */
export type SettlementMode = 'off' | 'observe' | 'enforce'

/** How a settler stands on the task's authorization chain. */
export type ChainRole = 'target' | 'target-member' | 'delegated-member' | 'host-face' | 'compat' | 'legacy'

/** Why a settlement is (or would be) refused — closed set (design §4.4). */
export type SettlementReason = 'settler-off-chain' | 'settler-unverified' | 'on-behalf-mismatch' | 'echo-off-chain'

/** Who carried the receipt to this host (design §4.1). */
export interface Settler {
  /** The caller_session of the message that carries the receipt. */
  readonly caller: string
  readonly proof: AuthProof
  /** The origin of a VERIFIED OriginClaim's card URL (claim-mismatch included), absent without one. */
  readonly claimOrigin?: string
  /** The public key of that claim's verified card (#139): the host identity, whatever address spelling signed it. */
  readonly claimKey?: string
  readonly ingress: 'wire' | 'local'
}

/** The ledger row a receipt correlates, as far as the judgement reads it. */
export interface SettlementRow {
  readonly team: string
  readonly peer: string
  readonly direction?: 'inbound' | 'outbound'
  readonly auth?: TaskAuthorization
  /** #139: the public key of the peer card the row was dispatched to (remote outbound rows). */
  readonly peerKey?: string
  /** #139: that card's session label, the peer host's process label. */
  readonly peerHost?: string
  /** #139: the member that actually received the task (canvas and bare-zone deliveries). */
  readonly deliveredTo?: string
  readonly forwarded?: true
  readonly receiverMembers?: readonly string[]
  /** #125 P2a: bounded explicit canvas handoff chain rooted at `deliveredTo`. */
  readonly delegations?: readonly TaskDelegation[]
}

/** Facts from outside the row. */
export interface SettlementFacts {
  /** This host's process label: the caller its own auto-receipts carry. */
  readonly hostLabel: string
  /** A canvas team's members (session ids and handles), undefined for any other team. */
  membersOf(team: string): readonly string[] | undefined
  /** The receipt envelope's onBehalfOf (S5), when present. */
  readonly onBehalfOf?: string
  /** The row was matched by a content echo, not a receipt header (weak evidence). */
  readonly echo?: boolean
}

/** #139 (design §4.4): what the wire response tells a sender whose receipt enforce refused. */
export interface SettlementRefusal {
  readonly status: 'refused'
  readonly reason: SettlementReason
  readonly task_id: string
}

export type SettlementVerdict =
  | { readonly ok: true; readonly role: ChainRole }
  | { readonly ok: false; readonly reason: SettlementReason }

const originOfUrl = (url: string): string | undefined => {
  try { return new URL(url).origin } catch { return undefined }
}

/**
 * Is this settler on the task's authorization chain? Pure. The chain:
 * - `target`: the settler IS the team the task went to (an inbound row: its
 *   record's target). Where that target lives decides how it may speak: a
 *   LOCAL row's target (an inbound row, or an outbound row delivered on this
 *   host) lives here, so it settles in-process only; a REMOTE row's target
 *   settles over the wire with an OriginClaim that covers it AND comes from
 *   the row's peer origin (a zone name alone is self-signable — review of
 *   PR #140 P1-1/P1-3);
 * - `target-member`: the team is a canvas and the settler the member that
 *   received the task (`deliveredTo`, #139) — one of its current members for
 *   a row born before the field — under the same where-it-lives rule;
 * - `host-face`: the target's host settling on its behalf — an envelope
 *   `onBehalfOf` naming the target (a member, or for a bare zone team one of
 *   that zone's faces — the one that received it once `deliveredTo` is
 *   known), carried locally by THIS host's process label, or across hosts by
 *   the peer's process label (its card's session once recorded) with a
 *   verified claim from the row's peer: its origin, or its card key (#139);
 * - `compat`: an older host's auto-receipt (no onBehalfOf, its process label —
 *   never a session face) with a verified claim from the row's peer origin
 *   (design §6);
 * - `legacy`: an inbound row born before S2 (no record) — allowed, counted.
 * A remote target or member without a covering claim is `settler-unverified`;
 * an onBehalfOf for someone else is `on-behalf-mismatch`; anything else is
 * off-chain (`echo-off-chain` for an echo match).
 */
export function judgeSettlement(row: SettlementRow, settler: Settler, facts: SettlementFacts): SettlementVerdict {
  const inbound = row.direction === 'inbound'
  if (inbound && row.auth === undefined) return { ok: true, role: 'legacy' }
  const target = inbound ? row.auth!.target : row.team
  // #125 P2a: when a valid explicit handoff chain exists, its tail alone is the active delegated holder
  // (single-active-holder enforcement); un-delegated rows keep #139's strict `[deliveredTo]` boundary.
  const delegation = activeDelegationHolder({ team: target, deliveredTo: row.deliveredTo, delegations: row.delegations })
  const delegatedTail = delegation.delegated ? delegation.last : undefined
  const members = delegatedTail !== undefined
    ? [delegatedTail.to]
    : row.deliveredTo !== undefined ? [row.deliveredTo] : row.forwarded === true ? row.receiverMembers ?? [] : facts.membersOf(target) ?? []
  const localBirth = inbound || row.peer === 'local' || row.peer.startsWith('local:')
  // #125 P2b: on a creditor row (`!inbound`), a cross-host delegation pinned to `toPeerKey` moves active
  // settlement authority to that remote host even when the task was originally delivered locally.
  const remoteDelegated = !inbound && delegatedTail?.toPeerKey !== undefined
  const local = localBirth && !remoteDelegated
  const peerOrigin = localBirth ? undefined : originOfUrl(row.peer)
  // #139: the peer is its signing key, not one spelling of its address — a host
  // bound to 0.0.0.0 signs with its LAN URL while it was dialed over Tailscale.
  const fromPeerOrigin = settler.ingress === 'wire' && peerOrigin !== undefined &&
    (settler.claimOrigin === peerOrigin || (row.peerKey !== undefined && settler.claimKey === row.peerKey))
  // #139 (scope-off residual of N1): across hosts the process label is the
  // peer card's session label when the row recorded it; another bare label
  // on that host (an unjoined session) is not its host face.
  const peerHostLabel = (caller: string): boolean => !caller.includes('/') && (row.peerHost === undefined || caller === row.peerHost)
  const offChain = (): SettlementVerdict => ({ ok: false, reason: facts.echo === true ? 'echo-off-chain' : 'settler-off-chain' })
  if (facts.onBehalfOf !== undefined) {
    // A bare zone team (the process face) is answered by one of that zone's session faces.
    const forTarget = remoteDelegated
      ? members.includes(facts.onBehalfOf)
      : facts.onBehalfOf === target || members.includes(facts.onBehalfOf) ||
        (row.deliveredTo === undefined && !target.includes('/') && facts.onBehalfOf.startsWith(`${target}/`))
    // Across hosts the peer signs for ALL its sessions with one zone claim, so the
    // origin alone cannot tell its host from another session on it: the host face
    // is a process label, never a session face (review of PR #140 round 2, N1).
    const delegatedHost = remoteDelegated
      ? settler.ingress === 'wire' && settler.proof === 'origin-claim' && settler.claimKey === delegatedTail.toPeerKey && !settler.caller.includes('/') && (delegatedTail.toPeerHost === undefined || settler.caller === delegatedTail.toPeerHost)
      : fromPeerOrigin && peerHostLabel(settler.caller)
    const asHost = local ? settler.ingress === 'local' && settler.caller === facts.hostLabel : delegatedHost
    if (forTarget && asHost) return { ok: true, role: 'host-face' }
    if (!forTarget && asHost) return { ok: false, reason: 'on-behalf-mismatch' }
  }
  const isTarget = settler.caller === target
  const isMember = !isTarget && members.includes(settler.caller)
  if (isTarget || isMember) {
    // Weak content echoes never settle via a delegated handoff chain (#125 P2a).
    if (!isTarget && delegatedTail !== undefined && facts.echo === true) return offChain()
    const role: ChainRole = isTarget ? 'target' : delegatedTail !== undefined ? 'delegated-member' : 'target-member'
    if (isTarget ? localBirth : local) return settler.ingress === 'local' ? { ok: true, role } : offChain()
    if (settler.ingress !== 'wire') return offChain()
    if (settler.proof !== 'origin-claim') return { ok: false, reason: 'settler-unverified' }
    if (!isTarget && remoteDelegated) {
      return settler.claimKey === delegatedTail.toPeerKey ? { ok: true, role } : offChain()
    }
    return fromPeerOrigin ? { ok: true, role } : offChain()
  }
  // compat is an older HOST's own auto-receipt: its process label, never a
  // session face (another session on the peer host is not the target).
  if (facts.onBehalfOf === undefined && fromPeerOrigin && peerHostLabel(settler.caller)) return { ok: true, role: 'compat' }
  return offChain()
}
