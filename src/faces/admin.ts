/**
 * The `/__dsh_a2a/*` admin faces and the two workbench pages (gh#77 batch B1).
 *
 * Moved verbatim out of `apply()` in `src/index.ts`: the routes register
 * when the web server settles, exactly as before. What used to be closure
 * captures now arrives through {@link AdminFaceDeps}:
 * - stable bindings (stores, helpers, config) are destructured once below, so
 *   the route bodies read as they did in index.ts;
 * - the six `let` bindings the routes read or write go through accessors on
 *   `d` (`d.ownerSeatNames = …` writes back into index.ts), keeping the live
 *   binding semantics of the closure; so does `cardCache`, which apply()
 *   declares after this registration (a destructure would hit its TDZ);
 * - `indexUrl` is index.ts's `import.meta.url`: the asset roots
 *   (`../assets/nexusDist`) resolve against the
 *   entry module, not this file (tsc mirrors src/ under lib/).
 * @module src/faces/admin
 */
import type { ScopeHint } from '../scope-hints.ts'
import type { OriginClaimUnboundWindowReading, WindowMeasureView } from '../window-measure.ts'
import type { HostPackageDriftReading } from '../superagent/host/host-package-drift.ts'
import type { Asleep } from '../superagent/host/member-idle-unload.ts'
import type { MemberSessionResetReading } from '../superagent/host/member-session-reset.ts'
import type { SessionLogHealthReading } from '../superagent/host/session-log-health.ts'
import type { OriginClaimReading } from '../origin-claim-meter.ts'
import { isRootAction, rootAction, type CanvasRootDeps } from '../canvas-root.ts'
import { childLabel } from '../superagent/host/root-dispatch.ts'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Config } from '../index.ts'
import { normalizeOriginClaimByPeer, originClaimByPeerMap } from '../origin-claim-by-peer.ts'
import type { CardCacheEntry, InFlightRoute, RouteActivityEntry } from '../runtime.ts'
import { reminderView } from '../reconciliation-state.ts'
import { CanvasStore, canvasNameReserved as reservedCanvasName, isRemoteMemberRef, legacyBareMember } from '../canvas-store.ts'
import { qualifiedCanvasId } from '../canvas-id.ts'
import { refreshPeerCard, registerCanvasNotify, type CanvasNotifyDeps } from './canvas-notify.ts'
import { CLI_HANDLE_RE, cliDepositPublicKey, verifyAdmissionQuery, verifyCliDepositAction, verifyForwardCheckQuery, verifyReceiptRead, type CliDepositStore } from '../cli-deposit.ts'
import type { ForwardPreflightResult } from '../direct-forward.ts'
import type { Admission } from '../task-auth.ts'
import type { ExposureStore } from '../exposure-store.ts'
import type { IdempotencyStore } from '../idempotency-store.ts'
import { JOIN_CAP, type JoinedSessions } from '../joined-store.ts'
import type { LayoutStore } from '../layout-store.ts'
import { HOME_FILES } from '../home-layer.ts'
import { homeA2aWrittenSinceBoot, ownerSettingsRefusalNext, parseOwnerNetworkPeersOp, parseSeatNames, pinnedKeysSwitchOf, writeHomeA2a, type OwnerNetworkPeersOp, type OwnerSettings } from '../owner-settings.ts'
import { Config as ConfigSchema } from '../config.ts'
import { OWNER_DELEGATE_AUDIT_LIMIT_MAX, OWNER_DELEGATE_HEADER, readOwnerDelegateAudit, type OwnerDelegateAuditEntry } from '../superagent/host/owner-delegate.ts'
import type { AddressShut } from '../peer-door.ts'
import { browserOwnerProof, type DeferredOwnerProof } from '../superagent/host/owner-proof.ts'
import type { CliHomeDecision } from '../cli-home.ts'
import { addCanvasMember } from '../canvas-member-write.ts'
import type { PeerStore } from '../peer-store.ts'
import { resolveStageMount } from '../stage-mount.ts'
import { ARCHIVE_CAP, archivedEndedBy, type TaskLedger } from '../task-ledger.ts'
import { MAX_LAYOUT_BODY_BYTES } from '../transport-caps.ts'
import type { OriginClaimTarget } from '../origin-claim.ts'
import type { RelayResultCounts } from './relay-result.ts'
import { queuedFor } from '../queue-guard.ts'
import { harnessOf } from '../harness.ts'
import { registerFace } from './route-policy.ts'
import { unattended } from '../unattended.ts'

/** Remote-team rows cached for the state face (see refreshRemoteRows). */
export type RemoteRowsCache = { at: number; rows: { memberRef?: string; ownerRef?: string; team: string; name: string; origin?: string; via?: string; workspace?: string; harness?: string; legacy?: boolean; unreachable?: boolean; teams?: readonly string[] }[] } | undefined

/** Everything the admin faces used to capture from `apply()`. */
export interface AdminFaceDeps extends Pick<CanvasNotifyDeps, 'verifyOriginClaim' | 'callerLinkedToThisHost' | 'cachedCardFetch' | 'peerFetch'> {
  readonly ctx: Context
  readonly config: Config
  readonly logger: ReturnType<Context['logger']>
  readonly home: string
  readonly session: string
  readonly lanIp: string
  readonly diskOwnerAction?: import('./disk-main.ts').DiskOwnerAction
  readonly PLUGIN_VERSION: string
  /** index.ts's `import.meta.url` — the base the asset roots resolve against. */
  readonly indexUrl: string
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  /** The two addresses a command-line identity asks of its home; `trusted`: the caller may drive the control routes. */
  readonly clientRoute?: (handler: (req: IncomingMessage, res: ServerResponse, trusted: boolean) => void) => (req: IncomingMessage, res: ServerResponse) => void
  /** The own port for other hosts, when one is set, and what they get at this host's own address if not its card. */
  readonly peerDoor?: () => { readonly port: number; readonly host: string; readonly open: boolean; readonly why?: string } | undefined
  readonly addressShut?: () => AddressShut | undefined
  readonly controlTrustedWithoutKey: (req: IncomingMessage) => boolean
  readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: { readonly id?: unknown; readonly name?: unknown; readonly action?: unknown }) => void, maxBytes?: number) => void
  readonly peerStore: PeerStore
  readonly peerLinkState: (peerUrl: string) => { link: 'linked' | 'stranger'; verified: boolean }
  readonly originClaimHeaders: (target: OriginClaimTarget) => Record<string, string>
  readonly refreshRemoteRows: () => void
  readonly joinedSessions: JoinedSessions
  readonly exposureStore: ExposureStore
  readonly cliDeposits: CliDepositStore
  /** superagent p1-mail-admission (M-2): the admission `caller` would get delivering to a deposited handle now. */
  readonly admissionRecheck: (caller: string, handle: string, local: boolean, task?: string) => Admission
  /** #57 S1: read-only H-side forward preflight for one verified CLI identity and one target team. */
  readonly forwardPreflight?: (req: IncomingMessage, handle: string, team: string, audience?: string) => Promise<ForwardPreflightResult>
  readonly canvasStore: CanvasStore
  readonly canvasMemberForWrite: (ref: string, peer?: unknown) => Promise<{ ok: true; member: string; ownerKey?: string } | { ok: false; error: string }>
  /** Design v5 R3/R4: why the superagent team refuses this member on this canvas, if it does (absent: no team). */
  readonly teamCanvasRefusal?: (canvas: string, member: string) => string | undefined
  /** docs/design/superagent-root-team.md R7: the root operations on the canvas route. */
  readonly canvasRoot?: CanvasRootDeps
  /** #650: the agent preset a live session runs (undefined when unknown), shown on its state row. */
  readonly sessionPresetOf?: (id: string) => string | undefined
  /** superagent-root-team R8 (S3): the root tickets each child of a root canvas holds now, for the board's state. */
  readonly rootChildrenOpen?: (canvas: string) => ReadonlyMap<string, number>
  /** The root team identity's handle bound to this canvas (its A2A address), for the registration check. */
  readonly rootIdentityOf?: (canvas: string) => string | undefined
  /** superagent-root-team R8/S5 (S3 review F4): a child's registration as the board reads it — 'ready', 'pending-registration' (its host's card does not list the root identity in `admits` yet), or 'unreachable' (no linked peer card for its key). */
  readonly rootChildRegistration?: (canvas: string, childRef: string, rootHandle: string | undefined) => 'ready' | 'pending-registration' | 'unreachable'
  readonly cliHomeForAdd: (handle: string, requested?: unknown) => Promise<CliHomeDecision>
  readonly cliHomeOptions: (handle: string) => Promise<{ homes: string[]; unreadable: number; held?: true }>
  readonly layoutStore: LayoutStore
  readonly taskLedger: TaskLedger
  /** #731: how this host keeps its a2a journals private (per-file 0600, or the Windows directory ACL result). */
  readonly a2aDirPrivacy?: import('../windows-private-dir.ts').DirPrivacy
  readonly reminderDiagnostics?: () => unknown
  /** #967: confirmations waiting for the owner's click; absent when structured consent is off. */
  readonly ownerConsentWaiting?: () => import('../superagent/host/consent-waiting.ts').ConsentWaitingReport | undefined
  readonly nudgeEscalations?:()=>import('../nudge-observability.ts').NudgeEscalations
  readonly enforceRefused?: { reason: string; blockers: readonly string[] }
  /** #114 S6: observe (lazily) and return the /state `authorization` block. */
  readonly authorizationView: () => unknown
  readonly idempotencyStore: IdempotencyStore
  /** What a person sent from the workbench, newest first. */
  readonly sentFromPage: () => readonly import('../sidebar-sends.ts').SidebarSend[]
  readonly inFlightRoutes: Map<number, InFlightRoute>
  readonly recentActivity: RouteActivityEntry[]
  readonly teamAuditRing: { at: number; action: 'join' | 'leave' | 'archive-prune' | 'agent-less'; team: string; id: string; ok: boolean; actor?: string; reason?: string }[]
  readonly reportRing: { at: number; level: 'info' | 'warning' | 'error'; message: string; session: string; task?: string }[]
  readonly sessionNodes: Map<string, Agent>
  readonly liveRoots: Map<string, Agent>
  readonly memberAccepting?: (id: string) => boolean | undefined
  readonly mountSessionNode: (agent: Agent) => void
  readonly coldJoinedIds: () => Promise<Set<string>>
  /** The sessions of this host that are not loaded and could join. */
  readonly unloadedSessions?: () => Promise<Array<{ id: string; label: string; name?: string | undefined; workspace?: string | undefined }>>
  /** One of them has joined. */
  readonly joinedUnloaded?: (id: string) => void
  /** #990: a session unloaded for being idle: since when, and what it showed. The work or the message that comes for it wakes it. */
  readonly asleepOf?: (id: string) => Partial<Pick<Asleep, 'since' | 'name' | 'workspace' | 'preset'>> | undefined
  /** #990: why the last idle sweep left a loaded member loaded; undefined for a session it does not look at. */
  readonly awakeWhyOf?: (id: string) => readonly string[] | undefined
  /** #990: a page holds these sessions open. */
  readonly openInPage: (ids: readonly string[]) => void
  readonly wakeGuard?: () => import('../wake-guard.ts').WakeGuardSnapshot
  /** #1416: A2A follow-ups queued on an idle session past the grace period. */
  readonly parkedFollowups?: () => readonly import('../parked-followups.ts').ParkedFollowupRow[]
  readonly teamRolePrompt?: () => import('../superagent/host/team-role-prompt.ts').TeamRolePromptStateView | undefined
  /** #1420 slice 2b: the ticket work directories: how many, retired today, blocked (absent when the pass is off). */
  readonly ticketDirs?: () => import('../superagent/host/ticket-dir-retire.ts').TicketDirRetireState | undefined
  /** wm#474: read-only inspection of host preset ygl mode (local vs market) and per-team router preset/tool state. */
  readonly superagentYgl?: () => import('../superagent/host/ygl-preset-state.ts').SuperagentYglStateView | undefined
  readonly id8: (id: string) => string
  readonly sessionLabelOf: (agent: Agent) => string
  readonly sessionTeamOf: (agent: Agent) => string
  readonly revokeCanvasMember: (id: string, reason: 'leave' | 'archive' | 'remove', name?: string) => boolean
  readonly canvasMigrationState: () => Record<string, unknown>
  /** gh#131: the local session a remote-shaped member ref reads as, if unambiguous. */
  readonly localSessionOfHandle: (ref: string) => string | undefined
  /** gh#152: the session's canvas teams read through the local lens — a handle-stored membership of this session counts. */
  readonly canvasTeamsOfSession: (id: string) => string[]
  readonly nodeMetadataOf: (agent: Agent) => { name: string; description: string; workspace?: string }
  readonly canvasTeamOf: (name: string) => string
  readonly archivedSessionFilter: () => ((id: string) => boolean) | undefined
  readonly syncJoinedFromDisk?: () => void
  readonly pruneArchivedJoins: () => void
  readonly pruneCanvasMemberships: () => void
  // Read at use time through `d` (accessors onto index.ts's bindings).
  readonly cardCache: Map<string, CardCacheEntry>
  /** Owner-board suggestions: peer sessions sharing a peer canvas with local sessions, declared nowhere here (scope-hints.ts). */
  readonly scopeHints?: () => readonly ScopeHint[]
  readonly remoteRowsCache: RemoteRowsCache
  readonly legacyInboundCount: number
  /** #64 step 2: the window counters by UTC day, kept across restarts (window-measure.ts). */
  readonly originClaimWindowMeasure?: () => WindowMeasureView
  readonly toolCallCounts?: () => import('../tool-call-counts.ts').ToolCallCountsView & { readonly progressiveDisclosureEnabled: boolean }
  /** #64 step 2 pre-close: unified hit counter & health reading for `originClaimUnboundWindow`. */
  readonly originClaimUnboundWindow?: () => OriginClaimUnboundWindowReading
  /** #1442: read-only check comparing the running `@deepseek-ai/dsh` host against the package on disk at its launch path. */
  readonly hostPackageDrift?: () => HostPackageDriftReading
  /** #990: read-only session log size & RSS health summary (`statSync` metadata only). */
  readonly sessionLogHealth?: () => SessionLogHealthReading
  /** #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone. */
  readonly orphanSubprocess?: () => import('../superagent/host/orphan-subprocess.ts').OrphanSubprocessReading
  /** #64: inbound OriginClaim forms by source since this process started (origin-claim-meter.ts). */
  readonly originClaimSources?: () => OriginClaimReading
  /** #990 Slice 1: read-only member session in-place reset candidate evaluation & capability probe. */
  readonly memberSessionReset?: () => MemberSessionResetReading
  readonly unboundInboundCount: number
  readonly boundMissInboundCount: number
  readonly boundMissRecent: ReadonlyArray<{ caller: string; audience: string; count: number; lastAt: number }>
  readonly claimRejectsInboundCount: number
  readonly claimRejectsRecent: ReadonlyArray<{ caller: string; callerUrl: string; reason: string; count: number; lastAt: number }>
  /** #1477 C-min §3.3: the pinned-key path's own counters, apart from #64's window. */
  readonly pairedPinCounts?: { readonly verified: number; readonly keyConflict: number; readonly revokedRefused: number }
  /** #1477 3b-3a: results taken in on /a2a/relay-result. */
  readonly relayResultCounts?: Readonly<RelayResultCounts>
  /** #1477 3b-3b, 3b-5: requests through a relay taken (on /a2a/direct and /a2a/link-check alike), the checks among them, and refusals by why. */
  readonly relayHopCounts?: { readonly taken: number; readonly checks: number; readonly refused: Readonly<Partial<Record<string, number>>> }
  /** #1477 L8 A: the last reconciliation list written since start when pinned keys went off (a2a/relay-rollback.json). */
  readonly relayRollback?: { readonly at: string; readonly tasks: number }
  /** #1477 3b-3b-ii-a: requests this host forwarded as the relay, and refused by why. */
  readonly relayForwardCounts?: { readonly forwarded: number; readonly refused: Readonly<Partial<Record<string, number>>> }
  readonly relayResultForwardCounts?: { readonly forwarded: number; readonly refused: Readonly<Partial<Record<string, number>>> }
  readonly ownCardUrl: string
  /** #282 S2: this host's canvas owner fingerprint. */
  readonly ownCanvasFingerprint: string
  ownerSeatNames: Record<string, string>
  ownerTeamScope: boolean
  ownerAnnounceRestartPending: boolean
}

/**
 * Register the admin faces on a settled web server.
 * @param webServer - the settled host web server.
 * @param d - the captures listed on {@link AdminFaceDeps}.
 */
export function registerAdminFaces(webServer: WebServer, d: AdminFaceDeps): void {
  const {
    ctx,
    config,
    logger,
    home,
    session,
    lanIp,
    PLUGIN_VERSION,
    indexUrl,
    controlRoute,
    controlTrustedWithoutKey,
    readJsonBody,
    peerStore,
    peerLinkState,
    originClaimHeaders,
    refreshRemoteRows,
    joinedSessions,
    exposureStore,
    cliDeposits,
    canvasStore,
    layoutStore,
    taskLedger,
    authorizationView,
    idempotencyStore,
    inFlightRoutes,
    recentActivity,
    teamAuditRing,
    reportRing,
    sessionNodes,
    liveRoots,
    mountSessionNode,
    coldJoinedIds,
    id8,
    sessionLabelOf,
    sessionTeamOf,
    localSessionOfHandle,
    canvasTeamsOfSession,
    nodeMetadataOf,
    canvasTeamOf,
    archivedSessionFilter,
    pruneArchivedJoins,
    pruneCanvasMemberships,
  } = d
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/state',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      let delegateAudit: OwnerDelegateAuditEntry[] | undefined
      if (req.method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://local').searchParams
        if (params.get('audit') === '1') {
          const delegateId = params.get('delegate')?.trim()
          const rawLimit = params.get('limit')
          const error = delegateId === undefined || delegateId === ''
            ? { code: 'delegate', error: 'delegate must be a non-empty ID' }
            : rawLimit !== null && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > OWNER_DELEGATE_AUDIT_LIMIT_MAX)
              ? { code: 'limit', error: 'limit must be an integer 1..' + String(OWNER_DELEGATE_AUDIT_LIMIT_MAX) }
              : undefined
          if (error !== undefined) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({ ok: false, ...error }))
            return
          }
          // Whitelist the audit metadata exposed by this projection.
          delegateAudit = readOwnerDelegateAudit(join(d.home, 'a2a', 'owner-delegates-audit.jsonl'), {
            delegateId: delegateId!,
            ...(rawLimit === null ? {} : { limit: Number(rawLimit) }),
          }).map(({ at, id, name, method, path, action, target, caller, request_id, outcome }) =>
            ({ at, id, name, method, path, action, target, caller, request_id, outcome }))
        }
      }
      return (async () => {
        const t0 = Date.now()
        // The panel polls this route: pruning here makes a mid-session
        // archive leave the network within one poll interval, no restart
        // required.
        pruneArchivedJoins()
        pruneCanvasMemberships()
        const tPrune = Date.now()
        // Archived sessions are closed: the GUI hides them everywhere, so
        // the panel must not re-list them as join surface rows — joined
        // or not. (The prune above already took their join intents; this
        // covers never-joined live roots and any intent a restart left.)
        const isArchived = archivedSessionFilter()
        const liveStatusOf = (agent: { status?: unknown }): 'running' | 'idle' | undefined => {
          try { return agent.status === 'running' ? 'running' : agent.status === 'idle' ? 'idle' : undefined } catch { return undefined }
        }
        const tFacts0 = Date.now()
        const sessions: Array<Record<string, unknown>> = [...liveRoots.values()]
          .filter(agent => isArchived?.(String(agent.id)) !== true)
          .map(agent => {
            // gh#152: canvas teams through the local lens — a handle-stored
            // membership (gh#131) shows here exactly as routing reads it.
            const canvasTeams = canvasTeamsOfSession(String(agent.id))
            return {
              id: String(agent.id),
              label: sessionLabelOf(agent),
              team: sessionTeamOf(agent),
              memberRef: `${sessionTeamOf(agent)}@${d.ownCanvasFingerprint}`,
              ...nodeMetadataOf(agent),
              joined: sessionNodes.has(String(agent.id)),
              live: true,
              ...(d.memberAccepting?.(String(agent.id)) !== undefined ? { accepting: d.memberAccepting(String(agent.id)) } : {}),
              // Owner 2026-11-03: whether the session is mid-turn right now, and how many
              // receipt-owing tasks wait on it (the gh#224 queue count) — the board's 工作中/空闲.
              status: liveStatusOf(agent),
              ...(d.awakeWhyOf?.(String(agent.id)) !== undefined ? { awake: d.awakeWhyOf(String(agent.id)) } : {}),
              queued: queuedFor(taskLedger.list(), sessionTeamOf(agent)),
              // #19 D3: the session's exposure tier (linked floor /
              // fleet opt-up) — readable on the state face.
              exposure: exposureStore.tierOf(String(agent.id)),
              // #650: the agent preset it runs, so the board's router picker offers only what a team binding accepts.
              ...(d.sessionPresetOf?.(String(agent.id)) !== undefined ? { preset: d.sessionPresetOf(String(agent.id)) } : {}),
              ...(canvasTeams.length > 0 ? { canvasTeams } : {}),
            }
          })
        // Cold joined sessions: a remembered intent whose Agent is not
        // back yet (host restarted, session not opened, or unloaded for
        // being idle). Only the last kind's row carries facts: what it
        // showed then. It wakes through the normal session-open path,
        // after which the remount above joins it automatically.
        // Cold rows only exist when a joined intent lacks a live agent;
        // with all intents live (or none) the persistence layer is never
        // asked and the handler stays synchronous to its response.
        const tFacts1 = Date.now()
        const coldCandidates = joinedSessions.list().filter(id => !liveRoots.has(id))
        const persistence = ctx.get('sessionPersistence')
        const persisted = persistence !== undefined && coldCandidates.length > 0 ? await coldJoinedIds() : new Set<string>()
        const tCold = Date.now()
        for (const id of coldCandidates) {
          // Archived intents are retained on disk (an archived window is
          // transient; the 3081 wake defect came from deleting them), so
          // the join surface must skip them here instead.
          if (!persisted.has(id) || isArchived?.(id) === true) continue
          const asleep = d.asleepOf?.(id)
          sessions.push({
            id,
            label: `${session}-${id8(id)}`,
            ...(asleep !== undefined ? { name: asleep.name, workspace: asleep.workspace, preset: asleep.preset, asleepSince: asleep.since } : {}),
            ...(d.ownerSeatNames[id] !== undefined ? { name: d.ownerSeatNames[id], seatName: d.ownerSeatNames[id] } : {}),
            team: `${config.team}/${id8(id)}`,
            memberRef: `${config.team}/${id8(id)}@${d.ownCanvasFingerprint}`,
            joined: true,
            live: false,
            ...(d.memberAccepting?.(id) !== undefined ? { accepting: d.memberAccepting(id) } : {}),
            // gh#152: same local lens as the live rows (handle-stored counts).
            ...(canvasTeamsOfSession(id).length > 0 ? { canvasTeams: canvasTeamsOfSession(id) } : {}),
          })
        }
        const body = JSON.stringify({
          nodes: true,
          zone: config.team,
          ownerHost: d.ownCardUrl,
          version: PLUGIN_VERSION,
          // gh#193: a dark host says so — an empty remote list is not an outage.
          ...(config.isolated ? { isolated: true } : {}),
          sessions,
          canvas: {
            ...d.canvasMigrationState(),
            // Raw retained slots are an inspection view, never the effective team member list.
            retainedMembers: canvasStore.list().flatMap(name => canvasStore.rawMembersOf(name).filter(id => !canvasStore.membersOf(name).includes(id)).map(id => ({ team: name, member: id, suspended: canvasStore.isSuspended(name,id), records: canvasStore.suspensionOf(name,id) }))),
            teams: canvasStore.list().map(name => ({
              name,
              team: canvasTeamOf(name),
              // #282 S2: the owner-qualified routing id.
              id: `${canvasTeamOf(name)}@${d.ownCanvasFingerprint}`,
              // #953: the display label, when the owner set one; the name above stays the address.
              ...(canvasStore.labelOf(name) !== undefined ? { label: canvasStore.labelOf(name) } : {}),
              ...canvasStore.rolesOf?.(name),
              // gh#152: members as the local tiers read them (gh#131). One
              // of this host's own handles renders as the local session it
              // names — join/live facts instead of an opaque remote chip — and
              // the two stored shapes of one session collapse to ONE row (the
              // store keeps both). Genuinely remote refs pass through with
              // remote:true for the workbench's member chips and pickers.
              members: (() => {
                const rows: Array<{ suspended?: boolean; suspension?: unknown; provenance?: string; id: string; team: string; joined?: boolean; live?: boolean; remote?: boolean; cliHome?: string | null; cliHeld?: boolean; cliHomeCleared?: boolean }> = []
                const seenLocal = new Set<string>()
                for (const id of canvasStore.membersOf(name)) {
                  const legacy = legacyBareMember(id)
                  if (isRemoteMemberRef(id)) {
                    const localId = localSessionOfHandle(id)
                    if (localId !== undefined) {
                      if (seenLocal.has(localId)) continue
                      seenLocal.add(localId)
                      rows.push({ ...(legacy ? { provenance: 'legacy-inferred' } : {}), id: localId, team: `${config.team}/${id8(localId)}`, joined: sessionNodes.has(localId) || joinedSessions.has(localId), live: sessionNodes.has(localId) })
                      continue
                    }
                    rows.push({ ...(legacy ? { provenance: 'unknown' } : {}), id, team: id, remote: true, ...(CLI_HANDLE_RE.test(id) ? { cliHome: canvasStore.cliHomeOf(id) ?? null, cliHeld: cliDeposits.directoryRows().some(row => row.team === id), ...(canvasStore.wasCliHomeCleared(id) ? { cliHomeCleared: true } : {}) } : {}) })
                    continue
                  }
                  if (seenLocal.has(id)) continue
                  seenLocal.add(id)
                  rows.push({ id, team: `${config.team}/${id8(id)}`, joined: sessionNodes.has(id) || joinedSessions.has(id), live: sessionNodes.has(id) })
                }
                return rows
              })(),
              // #650: a superagent team taking requests here (the card's canvasOrg marker of the same name): a root may take it as a child.
              ...(d.canvasRoot?.localSuperagentCanvas(name) === true ? { superagentTeam: true as const } : {}),
              // superagent-root-team R8 (S3): the board reads a root and its children from the state.
              ...(canvasStore.isRoot(name) ? { root: true as const } : {}),
              ...(canvasStore.isRoot(name) ? {
                children: canvasStore.childrenOf(name).map(child => {
                  const open = d.rootChildrenOpen?.(name)?.get(child.ref) ?? 0
                  const rootHandle = d.rootIdentityOf?.(name)
                  const registration = d.rootChildRegistration?.(name, child.ref, rootHandle) ?? 'ready'
                  return {
                    ref: child.ref,
                    label: childLabel(child.ref),
                    slots: child.slots,
                    open,
                    state: open >= child.slots ? 'full' as const : registration,
                  }
                }),
              } : {}),
            })),
          },
          // #332: home-controlled aliases, never inferred from peer cards or a file reference.
          host: { ...(lanIp !== '' ? { lanIp } : {}), originClaimAudiences: [...config.originClaimAudiences ?? []], originClaimByPeer: originClaimByPeerMap(normalizeOriginClaimByPeer(config.originClaimByPeer).rules),
            peerPort: d.peerDoor?.(), addressShut: d.addressShut?.() },
          // gh#20 W-C (host rail): each peer row also carries its display
          // name and version from the warm card (absent until a fetch),
          // and the last-contact timestamp for the health lamp. W-A's
          // link/verified ride along for the badge.
          peers: peerStore.list().map(url => {
            const card = d.cardCache.get(url)?.card
            const lastContact = peerStore.lastContact(url)
            const lastContactOk = peerStore.lastContactOk(url)
            const lastContactShut = peerStore.lastContactShut(url)
            return {
              url,
              score: peerStore.score(url),
              ...(card?.name !== undefined && card.name !== '' ? { name: card.name } : {}),
              ...(typeof card?.version === 'string' && card.version !== '' ? { version: card.version } : {}),
              ...(lastContact !== undefined ? { lastContactAt: lastContact } : {}),
              ...(lastContactOk !== undefined ? { lastContactOk } : {}),
              ...(lastContactShut !== undefined ? { lastContactShut } : {}),
              ...peerLinkState(url),
            }
          }),
          // The command-line identities that have their home here; what other hosts list of theirs is in `remote`.
          clients: cliDeposits.directoryRows().map(({ team, name, offline, harness }) => ({ team, name, offline, harness })),
          remote: (refreshRemoteRows(), (d.remoteRowsCache?.rows ?? []).map(({ ownerRef: _own, ...row }) => {
            const canvasTeams = [...new Set([...canvasStore.teamsOf(row.team),...(row.memberRef?canvasStore.teamsOf(row.memberRef):[])])]
            return canvasTeams.length > 0 ? { ...row, canvasTeams: [...canvasTeams] } : row
          })),
          activity: recentActivity.slice(),
          ...(delegateAudit !== undefined ? { ownerDelegateAudit: delegateAudit } : {}),
          toolCallCounts: d.toolCallCounts?.(),
          inFlight: [...inFlightRoutes.values()].map(route => ({
            team: route.team,
            peer: route.peer,
            startedAt: route.startedAt,
          })),
          // Owed receipts: pending rows only — the cross-turn waits the
          // in-flight ring cannot show. Dead-lettered rows ride their own
          // list and settled ones just a count, all additive so the panel
          // keeps rendering plain owed rows until it learns the tiers.
          ledgerPersistence: taskLedger.persistenceState(),
          filePrivacy: d.a2aDirPrivacy,
          deliveryBookkeeping:taskLedger.deliveryBookkeepingState(),
          deliveryCapacity:taskLedger.deliveryCapacityState(),
          // #eb6d20df: the receipt-protected gate (TASK_CAP), apart from deliveryCapacity, with what holds each slot.
          receiptCapacity:taskLedger.receiptCapacityState(),
          nudgeEscalations:d.nudgeEscalations?.()??{queued:0,unavailable:0,failed:0},
          reconciliationReminders: d.reminderDiagnostics?.(),
          // #967: for an operator without the web page — which proposal waits for the owner's click, since when, and where.
          ownerConsentWaiting: d.ownerConsentWaiting?.(),
          tasks: taskLedger.list()
            .filter(task => task.status === 'pending')
            .map(task => ({
              ...reminderView(taskLedger.reminderState(task.taskId)),
              taskId: task.taskId, team: task.team, peer: task.peer, startedAt: task.startedAt, status: task.status,
              direction: task.direction ?? 'outbound', receiptExpected: task.receiptExpected !== false,
              ...(task.answeredAt !== undefined ? { answeredAt: task.answeredAt } : {}),
              ...(task.acknowledgedAt !== undefined ? { acknowledgedAt: task.acknowledgedAt } : {}),
              ...(task.receiptDelivery?{receiptDelivery:task.receiptDelivery}:{}),
              ...taskLedger.receiptObservation(task.taskId),
              ...(task.consumed !== undefined ? { consumed:task.consumed,deliveryObservation:task.consumed?'consumed':'delivered-unconsumed' } : {}),
              ...(task.forwarded === true ? { forwarded: true } : {}),
              ...(task.deliveredTo !== undefined ? { deliveredTo: task.deliveredTo } : {}),
              ...(task.receiverMembers !== undefined ? { receiverMembers: task.receiverMembers } : {}),
              // The dispatch brief rides every row: a task id and a team
              // say nothing about WHAT is owed — supervision cannot tell
              // a nudge from an abandon without it.
              ...(task.brief !== undefined ? { brief: task.brief } : {}),
              // #114 S3: the real sender, so supervision buckets by seat, not "home".
              ...(task.sender !== undefined ? { sender: task.sender } : {}),
              // #114 S2: the authority an inbound row was born with; a pre-S2 inbound row says so (S4).
              ...(task.auth !== undefined ? { auth: task.auth } : task.direction === 'inbound' ? { authLegacy: true } : {}),
              // C-ruling bucket split: a pending row is settleable while
              // it is young, expected, and answerable; past the stale
              // hour it is conversational noise waiting on the dead TTL.
              settleable: task.receiptExpected !== false && Date.now() - task.startedAt < 60 * 60_000,
            })),
          // C face: the stale/conversational tail as a count, so the
          // panel can render only truly settleable debt.
          tasksStaleCount: taskLedger.list().filter(task => task.status === 'pending' && (task.receiptExpected === false || Date.now() - task.startedAt >= 60 * 60_000)).length,
          // #1408: the join-intent store itself — how full it is (the old 64 cap silently pushed long-standing seats out)
          // and whether the file read back corrupt (every intent then reads as empty, and the canvas prune holds).
          joinedStore: { count: joinedSessions.list().length, cap: JOIN_CAP, corrupt: joinedSessions.isCorrupt() },
          tasksDead: taskLedger.list()
            .filter(task => task.status === 'dead')
            .map(task => ({ taskId: task.taskId, team: task.team, peer: task.peer, startedAt: task.startedAt, deadAt: task.deadAt ?? task.startedAt, reason: task.reason ?? 'unspecified', ...(task.answeredAt !== undefined ? { answeredAt: task.answeredAt } : {}),
              ...(task.receiptDelivery?{receiptDelivery:task.receiptDelivery}:{}),
              ...taskLedger.receiptObservation(task.taskId), ...(task.brief !== undefined ? { brief: task.brief } : {}), ...(task.direction !== undefined ? { direction: task.direction } : {}), ...(task.sender !== undefined ? { sender: task.sender } : {}), ...(task.auth !== undefined ? { auth: task.auth } : task.direction === 'inbound' ? { authLegacy: true } : {}) })),
          // gh#31: per-task outcomes for rows that LEFT the ledger — the
          // chat drawer used to guess (settled, abandoned or cancelled).
          // Bounded to the archive (≤64), newest first, with the
          // controlled-vocabulary verdict each row settled by.
          // gh#31 follow-up: archive() is already newest first (settles
          // prepend), so the projection keeps that order — the earlier
          // gh#154: the conservation verdict rides the state face — lifetime
          // counters (restart-safe), duplicates checked before the count
          // identity, delta naming any gap. L8 can read this directly instead
          // of cross-round bookkeeping.
          conservation: taskLedger.conservation(),
          // .reverse() served it oldest first. Each row also says HOW it
          // ended (endedBy: abandon and cancel both record outcome
          // 'abandoned', and so does a peer's own 'abandoned' receipt),
          // whether a receipt came after the caller ended it (late), and
          // its direction when known.
          archived: taskLedger.archive().slice(0, ARCHIVE_CAP).map(row => ({
            taskId: row.taskId,
            ...(row.withdrawalResult ? {withdrawalResult:row.withdrawalResult} : {}),
            team: row.team,
            peer: row.peer,
            startedAt: row.startedAt,
            resolvedAt: row.resolvedAt,
            ...(row.answeredAt !== undefined ? { answeredAt: row.answeredAt } : {}),
            // superagent v4: the row was acknowledged before its result settled it.
            ...(row.acknowledgedAt !== undefined ? { acknowledgedAt: row.acknowledgedAt } : {}),
            outcome: row.outcome ?? 'unclassified',
            // p1-receipt-cmd: an attention row has no outcome and stays unclassified, never completed.
            ...(row.disposition !== undefined ? { disposition: row.disposition } : {}),
            endedBy: archivedEndedBy(row),
            ...(row.direction !== undefined ? { direction: row.direction } : {}),
            // gh#68: present only when the row awaited no receipt.
            ...(row.receiptExpected === false ? { receiptExpected: false } : {}),
            ...(row.lateReceiptAt !== undefined ? { late: true } : {}),
            ...(row.brief !== undefined ? { brief: row.brief } : {}),
            ...(row.summary !== undefined && row.summary !== '' ? { summary: row.summary.slice(0, 160) } : {}),
            ...(row.sender !== undefined ? { sender: row.sender } : {}),
            ...(row.forwarded === true ? { forwarded: true } : {}),
            ...(row.deliveredTo !== undefined ? { deliveredTo: row.deliveredTo } : {}),
            ...(row.receiverMembers !== undefined ? { receiverMembers: row.receiverMembers } : {}),
            ...(row.auth !== undefined ? { auth: row.auth } : {}),
            // #114 S4: who settled it and how they stood on the chain.
            ...(row.settledBy !== undefined ? { settledBy: row.settledBy } : {}),
          })),
          archivedCount: taskLedger.archive().length,
          // What a person sent from this page, each with the answer, or the last word before one comes, and beside it what came since.
          sent: d.sentFromPage().slice(0, 20).map(({ taskId, address, brief, at, owed, ended, returns }) => ({ taskId, address, brief, at, ended: ended === true || (owed === true && taskLedger.find(taskId) === undefined), ...(returns[0] !== undefined ? { last: returns[0] } : {}), ...(returns.length > 1 ? { beside: returns.slice(1) } : {}) })),
          // #114 S4: settlement authorization. The team verifier holds
          // `refusalsTotal` (monotonic) to zero; `offChain`, `legacy` and
          // `compat` count the bounded archive window (ARCHIVE_CAP rows), so
          // they are a window, not a lifetime total.
          settlement: (() => {
            const archive = taskLedger.archive()
            const roles = archive.flatMap(row => (row.settledBy !== undefined ? [row.settledBy.chain_role] : []))
            return {
              mode: config.settlementAuth,
              ...(d.enforceRefused !== undefined ? { enforceRefused: d.enforceRefused } : {}),
              enforceBlockers: taskLedger.settlementEnforceBlockers(),
              offChain: roles.filter(r => r === 'off-chain').length,
              legacy: roles.filter(r => r === 'legacy').length,
              compat: roles.filter(r => r === 'compat').length,
              refusals: taskLedger.settlementRefusals(),
              // Monotonic: every refusal noted, including repeats folded into one ring entry.
              refusalsTotal: taskLedger.settlementRefusalsTotal(),
            }
          })(),
          // #57 probe: is CLI direct-forward on here, how many forwarded rows were booked and how many ended, ever (numbers only; no task ids, no peers).
          forward: { enabled: config.forwardDirect !== false, ...taskLedger.forwardTotals() },
          // #114 S6: allowlist version history and the affected-task entries
          // (observe mode: a record of what an allowlist change put on another
          // footing — nothing was cancelled).
          authorization: authorizationView(),
          // Ledger density face: the settled archive split by verdict, so
          // the workbench can say WHICH way those rows settled instead of
          // just how many. Additive and bounded (outcome vocabulary is a
          // closed set); rows without an envelope outcome count as
          // 'unclassified' rather than being dropped.
          archivedSplit: (() => {
            const split: Record<string, number> = {}
            for (const row of taskLedger.archive()) {
              const key = row.outcome ?? 'unclassified'
              split[key] = (split[key] ?? 0) + 1
            }
            return split
          })(),
          // 0.5.36 observability: the idempotency window aggregate —
          // window occupancy, outcome split, and cumulative claim-verdict
          // counters (the data the UNIQUE-ization decision waits on).
          // Read-only; no fingerprints cross here (they are /a2a/query's
          // only auth material).
          idempotency: idempotencyStore.stats(),
          // gh#41 fleet planning: each tracked peer's published canvas
          // org (full-card canvasOrg) from the warm card cache — the
          // board renders REMOTE team frames from this. Absent until a
          // linked fetch warmed the card.
          // Production feedback 2026-11-14: one-click suggestions for the board's team area (owner face only).
          scopeHints: d.scopeHints?.() ?? [],
          peerOrg: peerStore.list().map(url => {
            const entry = d.cardCache.get(url)
            const card = entry?.card
            const org = (card as { canvasOrg?: unknown } | undefined)?.canvasOrg
            // gh#106: a kept card's org is the peer's last known plan, not a live one.
            const unreachable = card !== undefined && entry?.missAt !== undefined ? { unreachable: true } : {}
            return Array.isArray(org)
              ? { url, ...unreachable, org: org.filter((e): e is { name: unknown; team: unknown; members: unknown } => e !== null && typeof e === 'object')
                  .map(e => ({ name: typeof e.name === 'string' ? e.name : '', team: typeof e.team === 'string' ? e.team : '', id: typeof e.team === 'string' ? qualifiedCanvasId(e.team, card?.publicKey) : '', members: Array.isArray(e.members) ? e.members.filter((m): m is string => typeof m === 'string') : [],
                    // #650: the card's own markers, so the board can tell a child candidate (superagent team, no root) before a write.
                    ...((e as { superagentTeam?: unknown }).superagentTeam === true ? { superagentTeam: true as const } : {}), ...((e as { root?: unknown }).root === true ? { root: true as const } : {}) }))
                  .filter(e => e.team !== '') }
              : { url, ...unreachable, org: [] }
          }),
          // gh#9+gh#10 M1: envelope-absent deliveries during the
          // OriginClaim window — the operator watches this drain to
          // zero before closing the window.
          legacyInbound: d.legacyInboundCount,
          // #64 step 2: the same counts by UTC day across restarts, and the streak of whole days at zero.
          ...(d.originClaimWindowMeasure !== undefined ? { originClaimWindow: d.originClaimWindowMeasure() } : {}),
          // #64 step 2 pre-close: unified hit counter and health reading for closing originClaimUnboundWindow.
          ...(d.originClaimUnboundWindow !== undefined ? { originClaimUnboundWindow: d.originClaimUnboundWindow() } : {}),
          // #1442: read-only check comparing the running `@deepseek-ai/dsh` host against the package on disk at its launch path.
          ...(d.hostPackageDrift !== undefined ? { hostPackage: d.hostPackageDrift() } : {}),
          // #990: read-only session log size & RSS health summary (never breaks /state).
          ...(d.sessionLogHealth !== undefined ? { sessionLogs: (() => { try { return d.sessionLogHealth!() } catch { return undefined } })() } : {}),
          // #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone.
          ...(d.orphanSubprocess !== undefined ? { orphanSubprocess: d.orphanSubprocess() } : {}),
          // #64: who sends which form, and the hosts whose names keep them out of every count.
          ...(d.originClaimSources !== undefined ? { originClaimSources: d.originClaimSources() } : {}),
          // #990 Slice 1: read-only candidate evaluation & capability probe for member session in-place reset (never breaks /state).
          ...(d.memberSessionReset !== undefined ? { memberSessionReset: (() => { try { return d.memberSessionReset!() } catch { return { mode: 'read-only' as const, error: 'unreadable' as const } } })() } : {}),
          // Accepted unbound (no-audience) OriginClaim envelopes — the
          // drain gauge for closing originClaimUnboundWindow.
          unboundInbound: d.unboundInboundCount,
          // Of those, envelopes whose bound form missed here: the sender
          // dials an origin missing from originClaimAudiences.
          boundMissInbound: d.boundMissInboundCount,
          // Who missed, by verified caller and the origin it dialled (newest first, ≤16).
          boundMissRecent: d.boundMissRecent,
          // Present-but-unverifiable envelopes by claimed caller and reason (bad-ts = sender clock skew > ±5 min).
          claimRejectsInbound: d.claimRejectsInboundCount,
          claimRejectsRecent: d.claimRejectsRecent,
          // #1477 C-min §3.3: requests verified under a pinned key, refused for a cached card that holds another key (an
          // alarm, see net-doctor), and refused for a revoked pairing. None of them counts toward #64's window.
          pairedPinVerifiedInbound: d.pairedPinCounts?.verified ?? 0,
          pairedPinKeyConflict: d.pairedPinCounts?.keyConflict ?? 0,
          pairedPinRevokedRefused: d.pairedPinCounts?.revokedRefused ?? 0,
          // #1477 3b-3a: relayed results settled here, the same one again, another one for the same task (the first stays),
          // refused (an opaque 404 to the caller), and signed outside the ±5 min window (counted, never refused).
          relayResultSettled: d.relayResultCounts?.settled ?? 0,
          relayResultReplay: d.relayResultCounts?.replay ?? 0,
          relayResultConflict: d.relayResultCounts?.conflict ?? 0,
          relayResultRefused: d.relayResultCounts?.refused ?? 0,
          relayResultLate: d.relayResultCounts?.late ?? 0,
          // #1477 3b-3b: requests through a relay taken here, and refused by why (the caller is told only `relay-hop`).
          relayHopTaken: d.relayHopCounts?.taken ?? 0,
          relayCheckTaken: d.relayHopCounts?.checks ?? 0,
          relayHopRefused: { ...d.relayHopCounts?.refused },
          // #1477 L8 A: when pinned keys last went off since start, and how many relayed tasks were then still open.
          relayRollback: d.relayRollback ?? null,
          // #1477 3b-3b-ii-a: requests this host forwarded to the receiver as the relay, and refused by why (the caller
          // hears an opaque 404, or `relay-capability-missing` and `relay-unreachable` once it has proven itself).
          relayForwarded: d.relayForwardCounts?.forwarded ?? 0,
          relayForwardRefused: { ...d.relayForwardCounts?.refused },
          relayResultsForwarded: d.relayResultForwardCounts?.forwarded ?? 0,
          relayResultsForwardRefused: { ...d.relayResultForwardCounts?.refused },
          // gh#113: CLI mailbox loss, all handles — mail the 64-row cap
          // pushed out, and mail cut at 4000 chars. The team verifier
          // holds `dropped` to zero.
          cliMailbox: cliDeposits.mailStats(),
          ...(d.wakeGuard !== undefined ? { wakeGuard: d.wakeGuard() } : {}),
          // #1416: follow-ups a host exit left queued with no turn to take them; POST /__dsh_a2a/followups/resume wakes one session.
          ...(d.parkedFollowups !== undefined ? { parkedFollowups: d.parkedFollowups().map(row => ({ ...row })) } : {}),
          ...((v => v !== undefined ? { teamRolePrompt: v } : {})(d.teamRolePrompt?.())),
          ...((v => v !== undefined ? { ticketDirs: v } : {})(d.ticketDirs?.())),
          ...((v => v !== undefined ? { superagentYgl: v } : {})(d.superagentYgl?.())),
          // S1: flat node registry — local sessions and remote card
          // nodes in one table, zone-qualified team handles as the
          // stable cross-host addresses. Local ids are the session
          // UUIDs; remote ids are the publishing team handles. (The
          // `nodes` boolean above is the capability flag the panel
          // already consumes; this face rides its own key.)
          registry: {
            nodes: [
              ...sessions.map(row => ({
                id: String(row.id),
                label: String(row.label ?? ''),
                team: String(row.team ?? ''),
                zone: config.team,
                live: row.live === true,
                joined: row.joined === true,
                ...(typeof row.workspace === 'string' && row.workspace !== '' ? { workspace: row.workspace } : {}),
              })),
              ...(d.remoteRowsCache?.rows ?? []).map(row => ({
                id: String(row.team),
                label: String(row.name ?? ''),
                team: String(row.team),
                zone: String(row.team).split('/')[0] ?? config.team,
                host: String(row.origin ?? ''),
                ...(row.workspace !== undefined && row.workspace !== '' ? { workspace: row.workspace } : {}),
                ...(row.legacy === true ? { legacy: true } : {}),
                ...(row.unreachable === true ? { unreachable: true } : {}),
                remote: true,
              })),
            ],
            // S4 audit face: join/leave attempts with outcomes — the
            // queryable half that rotating log lines cannot be.
            teamAudit: [...teamAuditRing],
          },
          // Unjoined-node reports: the one-way signal ring (design:
          // docs/design/unjoined-report-ingress.md), newest first.
          reports: [...reportRing].reverse(),
        })
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(delegateAudit !== undefined ? { 'Cache-Control': 'no-store' } : {}),
          // Phase timing (ms since request start): prune / live-row facts /
          // cold-rows enumeration. Diagnostic for the poll-latency question.
          'X-A2A-Timing': `prune=${tPrune - t0};facts=${tFacts1 - tFacts0};cold=${tCold - tFacts1};total=${Date.now() - t0}`,
        })
        res.end(body)
      })()
    }),
  }), 'a2a: session-node state route')
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/join',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      const answer = (status: number, body: object): void => {
        const payload = JSON.stringify(body)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload)
      }
      const unloaded = async (): Promise<Array<{ id: string; label: string }>> => await d.unloadedSessions?.() ?? []
      // Who can join without being loaded first; the loaded ones are in the state.
      if (req.method === 'GET') { unloaded().then(sessions => { answer(200, { sessions }) }, (error: unknown) => { answer(503, { code: 'join-list', error: String(error) }) }); return }
      readJsonBody(req, res, (body) => {
        const id = typeof body.id === 'string' ? body.id : ''
        return (liveRoots.has(id) ? Promise.resolve([]) : unloaded().catch(() => [])).then(sessions => {
          const row = sessions.find(row => row.id === id)
          if (row === undefined && !liveRoots.has(id)) { answer(404, { code: 'join-session', error: 'no session with that id on this host', next: adminRefusalNext('join-session') }); return }
          try {
            joinedSessions.add(id)
          } catch (error) { answer(503, { ok: false, code: 'join-failed', error: String(error), next: adminRefusalNext('join-failed') }); return }
          const agent = liveRoots.get(id)
          if (agent !== undefined) mountSessionNode(agent)
          else d.joinedUnloaded?.(id)
          answer(200, { id, label: agent !== undefined ? sessionLabelOf(agent) : row!.label, team: `${config.team}/${id8(id)}` })
        })
      })
    }),
  }), 'a2a: session-node join route')
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/leave',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      readJsonBody(req, res, (body) => {
        const id = typeof body.id === 'string' ? body.id : ''
        // gh#131: read while the session is still joined — its own handle reads as it only then.
        // #1408: stage joined.json removal BEFORE revoking canvas membership, capture a canvas rollback
        // snapshot in case the final rename/commit fails, and keep canvas, joined.json, memory, and
        // sessionNodes mutually consistent on every failure path (503 leave-failed).
        let staged: { commit: () => void; abort: () => void } | undefined
        let canvasRollback: ReturnType<CanvasStore['captureRevokeRollback']> | undefined
        let canvasRevoked = false
        try {
          if (id !== '') {
            d.syncJoinedFromDisk?.()
            staged = typeof joinedSessions.prepareRemove === 'function' ? joinedSessions.prepareRemove(id) : undefined
            canvasRollback = typeof canvasStore.captureRevokeRollback === 'function' ? canvasStore.captureRevokeRollback() : undefined
            canvasRevoked = d.revokeCanvasMember(id, 'leave')
            if (staged !== undefined) staged.commit()
            else joinedSessions.remove(id)
            sessionNodes.delete(id)
          }
        } catch (error) {
          staged?.abort()
          let responseError = String(error)
          if (canvasRevoked && canvasRollback !== undefined && typeof canvasStore.restoreRevokeRollback === 'function') {
            try {
              canvasStore.restoreRevokeRollback(canvasRollback)
            } catch (rollbackError) {
              logger.warn(`a2a: leave rollback of canvas store failed for ${id}: ${String(rollbackError)}`)
              responseError = `${responseError}; canvas rollback failed: ${String(rollbackError)}`
            }
          }
          const payload = JSON.stringify({ ok: false, code: 'leave-failed', error: responseError, next: adminRefusalNext('leave-failed') })
          res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(payload); return
        }
        // Leaving the network leaves every canvas team too: membership
        // without join consent would be a routing backdoor — and so does
        // a membership a fleet edit stored by the session's handle.
        const payload = JSON.stringify({ id })
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      })
    }),
  }), 'a2a: session-node leave route')
  // #990: a page says every ten seconds which sessions it holds open (src/client/index.ts); the idle unload leaves them loaded.
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/open-in-page',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      readJsonBody(req, res, (body) => {
        const { sessions } = body as { sessions?: unknown }
        d.openInPage(Array.isArray(sessions) ? sessions.map(String) : [])
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
      })
    }),
  }), 'a2a: sessions open in a page')
  // gh#45 CLI 户口 control face (loopback/key gated like every write):
  // publish (deposit a signed CLI card, ≤4h by ruling), revoke, list,
  // and mailbox readout — the CLI polls this while alive.
  const clientRoute: NonNullable<AdminFaceDeps['clientRoute']> = d.clientRoute ?? (handler => controlRoute((req, res) => { handler(req, res, true) }))
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/cli-deposit',
    handler: clientRoute((req: IncomingMessage, res: ServerResponse, trusted: boolean) => {
      readJsonBody(req, res, async (body) => {
        const action = (body as { action?: unknown }).action
        let status = 200
        let payload: string
        const unsigned = (): string => JSON.stringify({ ok: false, code: 'cli-signature-required', error: `cli-deposit ${String(action)} requires a handle signature — upgrade your a2a-net CLI`, next: adminRefusalNext('cli-signature-required') })
        const badlySigned = (): string => JSON.stringify({ ok: false, code: 'cli-signature-invalid', error: `cli-deposit ${String(action)} handle signature verification failed`, next: adminRefusalNext('cli-signature-invalid') })
        if (action === 'publish') {
          const card = typeof (body as { card?: unknown }).card === 'string' ? (body as { card: string }).card : ''
          // Review of PR #135: a CLI may not be named after this host's zone —
          // its handle would read as one of the zone's own faces.
          const said = (() => { try { return JSON.parse(card) as { team?: unknown; capabilities?: unknown } | null } catch { return null } })()
          const handle = typeof said?.team === 'string' ? said.team : ''
          const zoned = handle.split('/')[0] === config.team
          // Whose agent it is stands in the card of every new identity. One this host holds already goes on as it is.
          const unmarked = handle !== '' && !zoned && harnessOf(said) === undefined && cliDeposits.heldKey(handle) === undefined
          // At the own port a publish renews what this host holds, signed by that key as for the mailbox: a card proves nothing
          // there, every deposited one is public.
          const { ts, sig } = body as { ts?: unknown; sig?: unknown }
          const held = trusted ? undefined : cliDepositPublicKey(cliDeposits, handle)
          if (!trusted && held === undefined) payload = JSON.stringify({ ok: false, code: 'cli-first-publish', error: 'this host does not hold this identity yet, and its port for other hosts only renews what it holds', next: adminRefusalNext('cli-first-publish') })
          else if (!trusted && (typeof ts !== 'number' || typeof sig !== 'string')) payload = unsigned()
          else if (!trusted && (cliDeposits.publishedSince(handle, Number(ts)) || !verifyCliDepositAction(held, { action, handle, ts: Number(ts), sig: String(sig) }, Date.now()))) payload = badlySigned()
          else {
            const out = zoned ? { ok: false as const, error: `a CLI identity may not be named after this host's zone "${config.team}" — choose another agent name` }
              : unmarked ? { ok: false as const, error: 'this identity does not say which harness it runs in' } : cliDeposits.deposit(card, typeof ts === 'number' ? ts : undefined, { session: (body as { session?: unknown }).session, sig: (body as { session_sig?: unknown }).session_sig })
            const homeCleared = out.ok && canvasStore.clearCliHomeForLocal(out.handle)
            payload = JSON.stringify(out.ok
              ? { ok: true, handle: out.handle, expiresAt: out.expiresAt, ...(homeCleared ? { homeCleared: true } : {}), cardUrl: `${d.ownCardUrl}/a2a/cli/${encodeURIComponent(out.handle)}` }
              : unmarked ? { ok: false, code: 'cli-harness-required', error: out.error, next: adminRefusalNext('cli-harness-required') }
                : { ok: false, code: 'cli-publish', error: out.error, next: adminRefusalNext('cli-publish') })
          }
        } else if (action === 'admission') {
          // superagent p1-mail-admission (M-2): how `caller` would be admitted to this identity NOW. Answered only to the
          // identity itself — the query is signed with its deposit's key (the control key alone is not enough) — and only
          // with admitted + rule, never the basis or the refusal text.
          const q = body as { handle?: unknown; caller?: unknown; ingress?: unknown; ts?: unknown; sig?: unknown; task?: unknown }
          const handle = typeof q.handle === 'string' ? q.handle : ''
          const caller = typeof q.caller === 'string' ? q.caller : ''
          const ingress = q.ingress === 'local' ? 'local' as const : 'wire' as const
          const task = typeof q.task === 'string' && q.task !== '' ? q.task : undefined
          const signed = handle !== '' && caller !== '' && verifyAdmissionQuery(cliDeposits.get(handle)?.cardJson, { handle, caller, ingress, ts: typeof q.ts === 'number' ? q.ts : NaN, sig: typeof q.sig === 'string' ? q.sig : '', ...(task !== undefined ? { task } : {}) }, Date.now())
          if (!signed) payload = JSON.stringify({ ok: false })
          else {
            const verdict = d.admissionRecheck(caller, handle, ingress === 'local', task)
            payload = JSON.stringify({ ok: true, admitted: verdict.ok, ...(verdict.ok ? { rule: verdict.rule } : {}) })
          }
        } else if (action === 'revoke' || action === 'inbox' || action === 'forward-check') {
          const q = body as { handle?: unknown; after_seq?: unknown; team?: unknown; audience?: unknown; ts?: unknown; sig?: unknown }
          const handle = typeof q.handle === 'string' ? q.handle : ''
          const after = action === 'inbox' ? q.after_seq : undefined
          const afterSeq = typeof after === 'number' && Number.isInteger(after) && after >= 0 ? after : undefined
          const team = action === 'forward-check' && typeof q.team === 'string' ? q.team.trim() : ''
          const audience = action === 'forward-check' && typeof q.audience === 'string' ? q.audience : undefined
          const badAudience = action === 'forward-check' && q.audience !== undefined && (typeof q.audience !== 'string' || q.audience === '')
          if (typeof q.ts !== 'number' || !Number.isFinite(q.ts) || typeof q.sig !== 'string' || q.sig === '') {
            if (action === 'forward-check') status = 403
            payload = unsigned()
          } else if (action === 'forward-check' && (team === '' || team.length > 256 || badAudience)) {
            status = 400
            payload = JSON.stringify({ ok: false, code: 'cli-forward-check-input', error: 'cli-deposit forward-check requires a non-empty team (at most 256 chars)' })
          } else {
            const badAfter = after !== undefined && afterSeq === undefined
            const key = cliDepositPublicKey(cliDeposits, handle)
            const signed = handle !== '' && (action === 'forward-check'
              ? verifyForwardCheckQuery(key, { handle, team, ts: q.ts, sig: q.sig, ...(audience !== undefined ? { audience } : {}) }, Date.now())
              : !badAfter && !(action === 'revoke' && cliDeposits.publishedSince(handle, q.ts)) && verifyCliDepositAction(key, { action, handle, ts: q.ts, sig: q.sig, ...(afterSeq !== undefined ? { afterSeq } : {}) }, Date.now()))
            if (!signed) {
              if (action === 'forward-check') status = 403
              payload = badlySigned()
            } else if (action === 'forward-check') {
              if (d.forwardPreflight === undefined) {
                status = 501
                payload = JSON.stringify({ ok: false, code: 'cli-forward-check-unavailable', error: 'forward preflight is unavailable on this host' })
              } else {
                try {
                  const report = await d.forwardPreflight(req, handle, team, audience)
                  payload = JSON.stringify({ checked: true, ...report })
                } catch {
                  status = 500
                  payload = JSON.stringify({ ok: false, code: 'cli-forward-check-failed', error: 'forward preflight failed' })
                }
              }
            } else {
              const box = action === 'inbox' ? cliDeposits.readMailbox(handle, afterSeq) : undefined
              // The client names the one task or conversation it looks for: then no other row was read.
              const { only } = body as { only?: unknown }
              if (box !== undefined) cliDeposits.markRead(handle, only === undefined ? box.mail : box.mail.filter(mail => mail.task_id === only || mail.context_id === only))
              payload = JSON.stringify(box === undefined ? { ok: cliDeposits.revoke(handle) } : { ok: true, ...box })
            }
          }
        } else {
          // At the own port nobody is told of the others: an identity asks for itself by its handle.
          const rows = cliDeposits.list().filter(row => trusted || row.handle === (body as { handle?: unknown }).handle)
          payload = JSON.stringify({ ok: true, deposits: rows.map(row => ({ handle: row.handle, name: row.name, depositedAt: row.depositedAt, expiresAt: row.expiresAt })) })
        }
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      })
    }),
  }), 'a2a: cli-deposit route')
  // #1492: one receipt, read by the identity it was mailed to: signed with that identity's deposit key and matched on
  // the task it answers, its sender and its conversation. Read-only, so the inbox cursor and every other row stay as
  // they were; when only a receipt the ledger accepted from another sender or conversation exists it is refused (403),
  // otherwise no match answers null.
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/cli-receipt-read',
    handler: clientRoute((req: IncomingMessage, res: ServerResponse) => {
      readJsonBody(req, res, (body) => {
        const q = body as { handle?: unknown; from?: unknown; taskId?: unknown; contextId?: unknown; ts?: unknown; sig?: unknown }
        const text = (value: unknown): string => typeof value === 'string' ? value : ''
        const handle = text(q.handle), from = text(q.from), taskId = text(q.taskId), contextId = text(q.contextId), sig = text(q.sig)
        let status = 200
        let payload: string
        if (handle === '' || from === '' || taskId === '' || contextId === '' || sig === '' || typeof q.ts !== 'number') {
          status = 400
          payload = JSON.stringify({ ok: false, code: 'cli-receipt-read-input', error: 'cli-receipt-read takes a non-empty handle, from, taskId, contextId and sig, and a numeric ts', next: adminRefusalNext('cli-receipt-read-input') })
        } else if (!verifyReceiptRead(cliDepositPublicKey(cliDeposits, handle), { handle, from, taskId, contextId, ts: q.ts, sig }, Date.now())) {
          status = 403
          payload = JSON.stringify({ ok: false, code: 'cli-receipt-read-signature', error: 'cli-receipt-read handle signature verification failed', next: adminRefusalNext('cli-receipt-read-signature') })
        } else {
          // settlementAuth off stores most receipt rows settled without judging them, so there no verdict on another
          // sender's row stands behind a refusal (the mode is read per request, as the rows are read).
          const row = cliDeposits.receiptRow(handle, taskId, from, contextId, config.settlementAuth !== 'off')
          if (row === 'scope') status = 403
          payload = JSON.stringify(row === 'scope'
            ? { ok: false, code: 'cli-receipt-scope', error: 'the receipt the ledger accepted for this task names another sender or conversation', next: adminRefusalNext('cli-receipt-scope') }
            : { ok: true, receipt: row })
        }
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      })
    }),
  }), 'a2a: cli-receipt-read route')
  // gh#41 fleet planning relay: the GUI asks THIS host to regulate a
  // REMOTE peer's canvas team. The node key never leaves the server —
  // the relay stamps the OriginClaim envelope and forwards to the
  // peer's /a2a/canvas-op face; the peer's link gate authorizes.
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/fleet-canvas-op',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      readJsonBody(req, res, async (body) => {
        const { peer, op, name, id, memberPeer } = body as { peer?: unknown; op?: unknown; name?: unknown; id?: unknown; memberPeer?: unknown }
        const peerUrl = typeof peer === 'string' ? peer : ''
        const opV = typeof op === 'string' ? op : ''
        const nameV = typeof name === 'string' ? name : ''
        const idV = typeof id === 'string' ? id : ''
        const send = (payload: string): void => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
          res.end(payload)
        }
        if (peerUrl === '' || !/^https?:\/\//.test(peerUrl) || !['create', 'add-member', 'remove-member', 'remove'].includes(opV) || (opV !== 'create' && nameV === '')) {
          send(JSON.stringify({ ok: false, code: 'fleet-input', error: 'peer (http url), op (create | add-member | remove-member | remove), and name are required', next: adminRefusalNext('fleet-input') }))
          return
        }
        if (!peerStore.list().includes(peerUrl)) {
          send(JSON.stringify({ ok: false, code: 'fleet-peer-untracked', error: `peer ${peerUrl} is not tracked — regulate tracked peers only`, next: adminRefusalNext('fleet-peer-untracked') }))
          return
        }
        try {
          const target = peerUrl.replace(/\/$/, '') + '/a2a/canvas-op'
          const proof = opV === 'add-member' ? await d.canvasMemberForWrite(idV, memberPeer) : undefined
          if (proof && !proof.ok) { send(JSON.stringify({ ...proof, code: 'fleet-member', next: adminRefusalNext('fleet-member') })); return }
          const selectedId = proof?.ok ? (proof.member.includes('/') ? proof.member : `${config.team}/${id8(proof.member)}@${d.ownCanvasFingerprint}`) : idV !== '' && !isRemoteMemberRef(idV) && (sessionNodes.has(idV) || joinedSessions.has(idV)) ? `${config.team}/${id8(idV)}@${d.ownCanvasFingerprint}` : idV
          const body = JSON.stringify({ op: opV, name: nameV, ...(opV === 'add-member' || opV === 'remove-member' ? { id: selectedId } : {}) })
          const reply = await d.peerFetch(target, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...originClaimHeaders({ url: target, method: 'POST', body }) },
            // A local session id means nothing on the peer: send its zone/id8 handle (the workbench
            // drops a local card into a remote frame with its raw session id, which the peer refused).
            body,
            signal: AbortSignal.timeout(15_000),
          })
          // #320: a JSON body cannot turn a failed/redirected HTTP operation into success.
          if (!reply.ok || reply.status < 200 || reply.status >= 300) {
            void reply.body?.cancel().catch(() => {})
            send(JSON.stringify({ ok: false, status: reply.status, code: 'fleet-peer-http', error: `peer ${peerUrl} answered HTTP ${String(reply.status)} — fleet canvas operation failed`, next: adminRefusalNext('fleet-peer-http') }))
            return
          }
          const raw = await reply.text()
          try {
            const out = JSON.parse(raw) as Record<string, unknown>
            // Single owner + mirror: the op landed on the owner — re-read its
            // card, but never gate the reply on it (two serial card fetches can
            // hang the workbench ~30s past a landed op; the owner's own
            // canvas-changed ping is the freshness backstop). PR#96 review P2-1.
            if (out.ok === true) unattended(logger, `a2a: reading the card of ${peerUrl} again`, () => refreshPeerCard(d, peerUrl))
            send(JSON.stringify(out))
          } catch {
            // A non-JSON reply is a peer WITHOUT the canvas-op face (a
            // pre-gh41 build) or a proxy page — name the shape honestly.
            send(JSON.stringify({ ok: false, code: 'fleet-peer-not-json', error: `peer ${peerUrl} answered HTTP ${String(reply.status)} without JSON — it likely runs a build without the fleet canvas-op face (pre gh#41); upgrade it, or regulate its teams on that host directly`, next: adminRefusalNext('fleet-peer-not-json') }))
          }
        } catch (error) {
          send(JSON.stringify({ ok: false, code: 'fleet-failed', error: `fleet op failed: ${error instanceof Error ? error.message : String(error)}`, next: adminRefusalNext('fleet-failed') }))
        }
      })
    }),
  }), 'a2a: fleet-canvas-op relay route')
  // Owner ruling 2026-10-29 (single owner + mirror): tell linked peers to re-read this host's card on any canvas change.
  registerCanvasNotify(webServer, d)
  // gh#34 owner three-key panel: the remote build-out unlock knobs,
  // surfaced as a control face instead of "翻配置文件". GET reads the
  // effective values; POST writes the HOME patch layer (the
  // authoritative surface) AND hot-applies the two call-time keys
  // (teamScope, which covers routing and information);
  // announce is boot-time
  // publishing, so its change lands on the next host restart and the
  // reply says so. Same key gate as every write face.
  const sendOwnerJson = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
  }
  const currentNetworkState = (): { peers: string[]; originClaimByPeer: Record<string, unknown>; originClaimPinnedKeys: boolean } => {
    const at = { ...(config as unknown as Record<string, unknown>), ...homeA2aWrittenSinceBoot(home) }
    const peers = Array.isArray(at.peers) ? at.peers.filter((x): x is string => typeof x === 'string') : []
    const rawByPeer = at.originClaimByPeer
    const originClaimByPeer = rawByPeer !== null && typeof rawByPeer === 'object' && !Array.isArray(rawByPeer)
      ? rawByPeer as Record<string, unknown>
      : {}
    return { peers, originClaimByPeer, originClaimPinnedKeys: at.originClaimPinnedKeys === true }
  }
  const proveOwnerSettings = (req: IncomingMessage, res: ServerResponse): DeferredOwnerProof | undefined => {
    let connection: unknown
    try { connection = ctx.get('connection') } catch { /* inactive provider: browserOwnerProof fails closed */ }
    const proof = browserOwnerProof(connection, req, { deferAudit: true })
    if (!proof.ok) { sendOwnerJson(res, proof.status, { ...proof, next: ownerSettingsRefusalNext(proof.code) }); return undefined }
    return proof
  }
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/owner-settings',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'GET') {
        if (req.headers[OWNER_DELEGATE_HEADER] !== undefined) {
          const proof = proveOwnerSettings(req, res)
          if (proof === undefined) return
          if (!proof.commit({ action: 'network.peers.read', target: 'network.peers' })) {
            sendOwnerJson(res, 503, { ok: false, code: 'audit', error: '审计记录写不进去，未执行操作。', next: ownerSettingsRefusalNext('audit') })
            return
          }
        }
        sendOwnerJson(res, 200, {
          ok: true,
          seatNames: { ...d.ownerSeatNames },
          teamScope: d.ownerTeamScope,
          announce: config.announce === true,
          announceRestartPending: d.ownerAnnounceRestartPending,
          network: { peers: currentNetworkState().peers, originClaimPinnedKeys: currentNetworkState().originClaimPinnedKeys },
        })
        return
      }
      if (req.method !== 'POST') {
        sendOwnerJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only', next: ownerSettingsRefusalNext('method') })
        return
      }
      readJsonBody(req, res, (rawBody) => {
        const body = rawBody as Record<string, unknown>
        const touchesNetwork = Object.hasOwn(body, 'network')
        const hasDelegate = req.headers[OWNER_DELEGATE_HEADER] !== undefined
        let proof: DeferredOwnerProof | undefined
        if (touchesNetwork || hasDelegate) {
          proof = proveOwnerSettings(req, res)
          if (proof === undefined) return
        }
        const changes: OwnerSettings = {}
        let peerOp: OwnerNetworkPeersOp | undefined
        const pinnedSwitch = touchesNetwork ? pinnedKeysSwitchOf(body.network) : undefined
        if (Object.hasOwn(body, 'seatName') || Object.hasOwn(body, 'seatNames')) {
          const names = body.seatNames
          const parsedNames = parseSeatNames(names)
          if (Object.hasOwn(body, 'seatName') || parsedNames === undefined) {
            sendOwnerJson(res, 400, { ok: false, code: 'seat-names', error: 'seatNames must map full local session ids to nonempty display names (max 64 characters, no controls); clear by omitting the id', next: ownerSettingsRefusalNext('seat-names') })
            return
          }
          changes.seatNames = parsedNames
        }
        if (typeof body.teamScope === 'boolean') changes.teamScope = body.teamScope
        if (typeof body.announce === 'boolean') changes.announce = body.announce
        if (pinnedSwitch !== undefined) changes.network = { originClaimPinnedKeys: pinnedSwitch }
        else if (touchesNetwork) {
          const netState = currentNetworkState()
          const parsed = parseOwnerNetworkPeersOp(body.network, netState.peers, netState.originClaimByPeer)
          if (!parsed.ok) {
            sendOwnerJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.error, next: ownerSettingsRefusalNext(parsed.code) })
            return
          }
          peerOp = parsed.op
          changes.network = { peers: peerOp.nextPeers }
        }
        if (Object.keys(changes).length === 0) {
          sendOwnerJson(res, 200, { ok: false, code: 'no-recognized-keys', error: 'no recognized keys: teamScope (bool), announce (bool), seatNames (Record<string, string>), network.peers ({ add | remove }), network.originClaimPinnedKeys (bool)', next: ownerSettingsRefusalNext('no-recognized-keys') })
          return
        }
        try {
          // #812/#808/#951 S4: one shared home-layer write (src/owner-settings.ts writeHomeA2a), audited before disk write when owner proof applies.
          const written = writeHomeA2a(home, changes, config as unknown as Record<string, unknown>, ConfigSchema({} as never) as unknown as Record<string, unknown>,
            HOME_FILES,
            proof === undefined
              ? undefined
              : {
                  beforeWrite: () => proof.commit(
                    peerOp !== undefined
                      ? { action: peerOp.action, target: peerOp.url, keys: Object.keys(changes) }
                      : pinnedSwitch !== undefined
                        ? { action: 'network.pinned-keys', target: pinnedSwitch ? 'on' : 'off', keys: Object.keys(changes) }
                        : { action: 'owner-settings.write', keys: Object.keys(changes) },
                  ),
                })
          if (!written.ok) {
            sendOwnerJson(res, written.code === 'audit' ? 503 : 409, { ok: false, code: written.code, error: written.error, next: ownerSettingsRefusalNext(written.code) })
            return
          }
          const { restartNeeded } = written
          // Hot-apply the call-time owner keys.
          if (changes.seatNames !== undefined) d.ownerSeatNames = changes.seatNames
          if (changes.teamScope !== undefined) d.ownerTeamScope = changes.teamScope
          if (changes.announce !== undefined && changes.announce !== (config.announce === true)) d.ownerAnnounceRestartPending = true
          if (changes.announce !== undefined && changes.announce === (config.announce === true)) d.ownerAnnounceRestartPending = false
          logger.info(`a2a: owner settings updated (${Object.keys(changes).join(', ')}${restartNeeded ? ' — restart pending' : ''})`)
          sendOwnerJson(res, 200, {
            ok: true,
            restartNeeded,
            keys: Object.keys(changes),
            ...(peerOp !== undefined ? { network: { peers: peerOp.nextPeers } } : {}),
            ...(pinnedSwitch !== undefined ? { network: { originClaimPinnedKeys: pinnedSwitch } } : {}),
          })
        } catch (error) {
          sendOwnerJson(res, 200, { ok: false, code: 'write-failed', error: `patch-layer write failed: ${error instanceof Error ? error.message : String(error)}`, next: ownerSettingsRefusalNext('write-failed') })
        }
      })
    }),
  }), 'a2a: owner-settings route')
  // Canvas control: create/remove named multi-member teams and manage
  // membership. Same key guard as join/leave — membership enumerates
  // session ids. A member must be a joined session (live node or
  // remembered intent): canvas routing only reaches sessions the user
  // put on the network by gesture — no routing backdoor over unjoined
  // sessions.
  const canvasNameReserved = reservedCanvasName
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/canvas',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      readJsonBody(req, res, async (body) => {
        const action = body.action
        let payload: string
        try {
          if (action === 'disk-main' && d.diskOwnerAction) {
            // The disk independently requires the host's browser-owner proof for every request.
            res.setHeader('Cache-Control', 'no-store')
            payload = JSON.stringify(await d.diskOwnerAction(req, body))
          } else if (action === 'confirm-member') {
            const name = typeof body.name === 'string' ? body.name : '', id = typeof body.id === 'string' ? body.id : ''
            const request = body as { replacement?: unknown; peer?: unknown; revision?: unknown; expectedOwner?: unknown }
            const replacement = typeof request.replacement === 'string' ? request.replacement : ''
            const originalHandle = id.replace(/@[0-9a-f]{8}$/, '')
            const localChoice = replacement !== '' && !replacement.includes('/')
            const proof = localChoice && originalHandle !== `${config.team}/${id8(replacement)}` ? { ok: false as const, error: 'local confirmation must match this host zone and the original handle' } : await d.canvasMemberForWrite(replacement, request.peer)
            const refusal = proof.ok ? d.teamCanvasRefusal?.(name, proof.member) : undefined
            const out = refusal !== undefined ? { ok: false as const, error: refusal } : proof.ok ? canvasStore.confirmMember(name, id, proof.member, proof.ownerKey, request.revision, request.expectedOwner) : proof
            logger.info('canvas provenance owner confirmation actor=owner-control at=%s team=%s old=%s new=%s ownerKey=%s ok=%s', new Date().toISOString(), name, id, proof.ok ? proof.member : replacement, proof.ok ? proof.ownerKey ?? 'local-id' : 'unconfirmed', out.ok)
            payload = JSON.stringify({ ...handedBack(out, 'canvas-confirm'), ...canvasStore.state() })
          } else if (action === 'restore-suspended' || action === 'delete-suspended') {
            const request = body as { name?: unknown; id?: unknown; revision?: unknown; expected?: unknown }
            const name = typeof request.name === 'string' ? request.name : '', id = typeof request.id === 'string' ? request.id : ''
            const out = canvasStore.regulateSuspended(action === 'restore-suspended' ? 'restore' : 'delete', name, id, request.revision, request.expected)
            logger.info('canvas suspended owner operation %s %s %s: %s', action, name, id, out.ok)
            payload = JSON.stringify({ ...handedBack(out, 'canvas-suspended'), ...canvasStore.state() })
          } else if (action === 'cli-home-options') {
            const name = typeof body.name === 'string' ? body.name : ''
            const id = typeof body.id === 'string' ? body.id : ''
            if (!CLI_HANDLE_RE.test(id) || !canvasStore.membersOf(name).includes(id)) payload = JSON.stringify({ ok: false, code: 'canvas-cli-member', error: 'an existing canvas CLI member is required', next: adminRefusalNext('canvas-cli-member') })
            else {
              try { payload = JSON.stringify({ ok: true, ...await d.cliHomeOptions(id) }) }
              catch { payload = JSON.stringify({ ok: false, code: 'canvas-home-lookup', error: 'fresh home card lookup failed', next: adminRefusalNext('canvas-home-lookup') }) }
            }
          } else if (isRootAction(action) && d.canvasRoot !== undefined) {
            payload = JSON.stringify({ ...handedBack(await rootAction(action, body as Record<string, unknown>, d.canvasRoot), 'canvas-root'), ...canvasStore.state() })
          } else if (action === 'create') {
            const name = typeof body.name === 'string' ? body.name : ''
            // #650: requireNew refuses a team that is already here; `created` says whether this call made the team.
            const requireNew = (body as { requireNew?: unknown }).requireNew === true
            const before = new Set(canvasStore.list())
            const stored = canvasNameReserved(name) ? undefined : canvasStore.create(name, { requireNew })
            payload = JSON.stringify(stored !== undefined ? { ok: true, name: stored, created: !before.has(stored), teams: canvasStore.list() }
              : requireNew && before.has(name.trim()) ? { ok: false, created: false, code: 'canvas-exists', error: `a canvas team named ${name.trim()} already exists: pick another name`, next: adminRefusalNext('canvas-exists'), teams: canvasStore.list() }
              : { ok: false, created: false, code: 'canvas-name', error: 'invalid, roster-reserved name or team cap reached', next: adminRefusalNext('canvas-name') })
          } else if (action === 'set-label') {
            // #953: a team's display label is the owner's to set (an owner delegate or the browser login on top of the control key);
            // the name, which is the routable address, never changes.
            let connection: unknown
            try { connection = ctx.get('connection') } catch { /* refused below */ }
            const proof = browserOwnerProof(connection, req)
            if (!proof.ok) { const refusal = JSON.stringify(proof); res.writeHead(proof.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(refusal) }); res.end(refusal); return }
            const name = typeof body.name === 'string' ? body.name : ''
            const clear = (body as { clear?: unknown }).clear === true
            const raw = (body as { label?: unknown }).label
            // A missing label is a mistake, not a clear: clearing is asked for with clear: true.
            const out = !clear && (raw === undefined || raw === null || raw === '') ? { ok: false as const, code: 'label' as const, error: 'label is required (or clear: true to remove it)' } : canvasStore.setLabel(name, clear ? undefined : raw)
            logger.info('canvas label owner operation set-label team=%s clear=%s ok=%s', name, clear, out.ok)
            payload = JSON.stringify(out.ok ? { ok: true, name, label: canvasStore.labelOf(name) ?? null, teams: canvasStore.list() } : handedBack(out, 'label'))
          } else if (action === 'remove') {
            const name = typeof body.name === 'string' ? body.name : ''
            payload = JSON.stringify(handedBack({ ok: canvasStore.remove(name), teams: canvasStore.list() }, 'canvas-remove'))
          } else if (action === 'add-member') {
            // #808: one shared write, so the team builder's blueprint passes exactly this gate (src/canvas-member-write.ts).
            const out = await addCanvasMember({ canvasStore, canvasNameReserved, localMember: id => sessionNodes.has(id) || joinedSessions.has(id),
              memberForWrite: d.canvasMemberForWrite, ...(d.teamCanvasRefusal !== undefined ? { teamCanvasRefusal: d.teamCanvasRefusal } : {}), cliHomeForAdd: d.cliHomeForAdd },
            typeof body.name === 'string' ? body.name : '', typeof body.id === 'string' ? body.id : '', { peer: (body as { peer?: unknown }).peer, home: (body as { home?: unknown }).home })
            const name = typeof body.name === 'string' ? body.name : ''
            payload = JSON.stringify(!out.ok ? (out.stored === false ? handedBack({ ok: false, teams: canvasStore.list(), members: canvasStore.membersOf(name) }, 'canvas-add-unsaved') : handedBack(out, 'canvas-add-member')) : out.provenance === 'unknown' ? { ok: true, members: canvasStore.membersOf(name), provenance: 'unknown' } : { ok: true, teams: canvasStore.list(), members: canvasStore.membersOf(name) })
          } else if (action === 'remove-member') {
            const name = typeof body.name === 'string' ? body.name : ''
            const id = typeof body.id === 'string' ? body.id : ''
            if (name === '' || id === '') {
              payload = JSON.stringify({ ok: false, code: 'canvas-member-input', error: 'name and id are required', next: adminRefusalNext('canvas-member-input') })
            } else {
              // gh#131: removing a local session removes its handle-stored slot too.
              let removed = false
              try { removed = isRemoteMemberRef(id) ? (!canvasStore.isSuspended(name, id) && canvasStore.removeMember(name, id)) : d.revokeCanvasMember(id, 'remove', name) } catch (error) { payload = JSON.stringify({ ok: false, code: 'canvas-remove-failed', error: String(error), next: adminRefusalNext('canvas-remove-failed') }); res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(payload); return }
              payload = JSON.stringify(handedBack({ ok: removed, teams: canvasStore.list(), members: canvasStore.membersOf(name) }, 'canvas-remove-member'))
            }
          } else {
            payload = JSON.stringify({ ok: false, code: 'canvas-action', error: 'unknown action', next: adminRefusalNext('canvas-action') })
          }
        } catch (error) {
          const failure = JSON.stringify({ ok: false, code: 'canvas-failed', error: String(error), next: adminRefusalNext('canvas-failed') })
          res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(failure); return
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      })
    }),
  }), 'a2a: session-canvas route')
  // Layout face (contract v2): whole-document GET + save/reset for the
  // stage's spatial presentation state. Validated/clamped server-side by
  // LayoutStore so a buggy client cannot poison persisted geometry.
  ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/canvas-layout',
    handler: controlRoute((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'GET') {
        const payload = JSON.stringify({ ok: true, layout: layoutStore.get() })
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
        return
      }
      readJsonBody(req, res, (body) => {
        const action = (body as { action?: unknown }).action
        if (action === 'reset') {
          layoutStore.reset()
          const payload = JSON.stringify({ ok: true, layout: null })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
          res.end(payload)
          return
        }
        if (action === 'save') {
          const accepted = layoutStore.save((body as { layout?: unknown }).layout)
          const payload = JSON.stringify(accepted ? { ok: true, layout: layoutStore.get() } : { ok: false, code: 'layout-document', error: 'payload is not a version-1 layout document', next: adminRefusalNext('layout-document') })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
          res.end(payload)
          return
        }
        const payload = JSON.stringify({ ok: false, code: 'layout-action', error: 'unknown action', next: adminRefusalNext('layout-action') })
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      }, MAX_LAYOUT_BODY_BYTES)
    }),
  }), 'a2a: canvas-layout route')
  // The dsh-a2a-nexus stage: Three.js infinite-canvas topology viewer.
  // Serves the built Vite tree from assets/nexusDist with a traversal-
  // guarded file map (same discipline as canvas-stage).
  ctx.effect(() => registerFace(webServer, {
    kind: 'prefix',
    path: '/__dsh_a2a_nexus',
    handler: (req: IncomingMessage, res: ServerResponse) => {
      const rootDirNexus = fileURLToPath(new URL('../assets/nexusDist', indexUrl))
      // Directory-classic resolution: the bare
      // `/__dsh_a2a_nexus` form used to serve the shell verbatim, whose
      // `./assets` then 404'd at the web root — a silent black viewer.
      const MOUNT = '/__dsh_a2a_nexus'
      const resolved = resolveStageMount(req.url ?? '/', MOUNT)
      if (resolved.redirectTo !== undefined) {
        res.writeHead(301, { Location: resolved.redirectTo, 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      const rel = decodeURIComponent(resolved.rel).replace(/\\/g, '/')
      if (rel.includes('..')) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end()
        return
      }
      try {
        const file = readFileSync(join(rootDirNexus, rel))
        const ext = rel.slice(rel.lastIndexOf('.') + 1)
        const types: Record<string, string> = {
          html: 'text/html; charset=utf-8',
          js: 'text/javascript; charset=utf-8',
          mjs: 'text/javascript; charset=utf-8',
          css: 'text/css; charset=utf-8',
          png: 'image/png',
          json: 'application/json; charset=utf-8',
          svg: 'image/svg+xml',
        }
        res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store' })
        // gh#9 §10 GUI key plumbing (REVIEW M3 fix): the shell learns
        // the control-plane key ONLY on the loopback leniency face —
        // a remote bare GET of the page serves the shell WITHOUT the
        // key (the reviewer proved the pre-fix shape leaked the
        // credential to any network-reachable fetcher on a
        // 0.0.0.0-bound host, contradicting §10's purpose). Loopback
        // localhost is exactly §10.2's stated leniency posture; keyed
        // hosts behind tunnels use originClaimUrl-style operator
        // plumbing instead.
        if (ext === 'html' && config.apiKey !== '' && controlTrustedWithoutKey(req)) {
          const injected = file.toString('utf8').replace('</head>', `<script>window.__DSH_A2A_KEY__=${JSON.stringify(config.apiKey)};</script></head>`)
          res.end(Buffer.from(injected, 'utf8'))
          return
        }
        res.end(file)
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end()
      }
    },
  }), 'a2a: nexus-stage page')
}

/** A refusal a helper hands back to the canvas route: it keeps its own code when it has one and gains the next step; a success is untouched. */
function handedBack<T extends object>(out: T, code: string): T & { code?: string; next?: string } {
  const row = out as { ok?: unknown; code?: unknown }
  if (row.ok !== false) return out
  const own = typeof row.code === 'string' ? row.code : code
  return { ...out, code: own, next: adminRefusalNext(own) }
}

/**
 * #282 S1: one next step for each admin refusal that carries a `code` from this mapper. Covered so far: join, leave,
 * canvas-layout, fleet-canvas-op and a cli-deposit publish; the other admin routes follow in later slices.
 * The cli-deposit `admission` query stays a bare `{ok:false}` on purpose: it never says why. Names no token or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export function adminRefusalNext(code: string): string {
  switch (code) {
    case 'join-session': return 'send the id of a session of this host: a loaded one as GET /__dsh_a2a/state lists it under sessions, one that is not loaded as GET /__dsh_a2a/join lists it'
    case 'join-failed': return 'the session has not joined the network: clear what the error names, then send the same join again'
    case 'leave-failed': return 'the session has not left the network: clear what the error names, then send the same leave again'
    case 'layout-document': return 'send action save with a version-1 layout document, shaped as GET returns it; the stored layout is unchanged'
    case 'layout-action': return 'use action save (with layout) or reset; read the layout with GET'
    case 'fleet-input': return 'send peer (an http URL this host tracks), op (create | add-member | remove-member | remove) and name; only create may omit name'
    case 'fleet-peer-untracked': return 'send peer exactly as GET /__dsh_a2a/state lists it under peers, or add it to the tracked peers of this host first'
    case 'fleet-member': return 'clear what the error says about the member, then send the same add-member again; nothing was sent to the peer'
    case 'fleet-peer-http': return 'check that the peer is up and accepts this host (its link and keys), re-read its canvas to see what landed, then retry'
    case 'fleet-peer-not-json': return 'check that the URL reaches the peer itself; upgrade that peer, or change its teams on that host directly'
    case 'fleet-failed': return 'the operation may or may not have reached the peer: re-read that peer\'s canvas before sending it again'
    case 'cli-harness-required': return 'publish it again with `a2a-net publish --harness <id>` (claude-code, codex, antigravity, pi, …; script: no harness). A client that does not know the flag is older than this host: install the a2a-net of the host\'s release first'
    case 'cli-publish': return 'clear what the error names (agent name, card signature or handle; a handle held by another key must be revoked first), then publish a freshly signed card'
    case 'cli-first-publish': return 'have the owner allow this client (`a2a-net user pair`) or bring the control key (`--key` / $A2A_KEY), then publish again; or publish this identity once at the host itself. After that the port for other hosts takes its renewals'
    case 'cli-signature-required': return 'upgrade a2a-net CLI to a version that signs its cli-deposit requests (inbox, revoke, publish) with the handle key'
    case 'cli-signature-invalid': return 'sign the request with this handle\'s deposited key and a current timestamp (within 5 minutes), or publish this handle first with `a2a-net publish`'
    case 'cli-receipt-read-input': return 'send it as `a2a receipt-read <task_id> <context_id> <from>` does: handle, from, taskId and contextId as non-empty strings, ts in milliseconds and sig'
    case 'cli-receipt-read-signature': return 'sign with this handle\'s deposited key and a current timestamp (within 5 minutes) over the same task, context and sender, or publish this handle first with `a2a-net publish`'
    case 'cli-receipt-scope': return 'read the rows with `a2a inbox --task <task_id> --json`: the one whose settlement is settled or held is the receipt the ledger accepted (its sender may be the team, one of its members, or the host answering for the team); ask again with its from and context_id'
    case 'canvas-cli-member': return 'send name and the id of a CLI handle that is already a member of that team, as GET /__dsh_a2a/state lists it under canvas.teams'
    case 'canvas-home-lookup': return 'nothing was changed: check that the tracked peers are up, then ask for the home options again'
    case 'canvas-exists': return 'send a name that no team under canvas.teams in GET /__dsh_a2a/state uses, or send create without requireNew to take the existing team'
    case 'canvas-name': return 'send a name of 1 to 40 characters without "/", not all digits, not ending in @ and 8 hex digits and not a roster team\'s; at 64 canvas teams, remove one first'
    case 'canvas-member-input': return 'send both name (the canvas team) and id (the member), as GET /__dsh_a2a/state lists them under canvas.teams'
    case 'canvas-remove-failed': return 'the member may or may not have been removed: clear what the error names, re-read canvas.teams from GET /__dsh_a2a/state, then retry'
    case 'canvas-action': return 'use create, remove, add-member, remove-member, set-label, confirm-member, restore-suspended, delete-suspended or cli-home-options (set-root, add-team, remove-team and set-team-slots need the root-team face)'
    case 'canvas-failed': return 'the change may be partly applied: re-read canvas from GET /__dsh_a2a/state, clear what the error names, then retry'
    case 'canvas-confirm': return 're-read canvas from GET /__dsh_a2a/state and clear what the error names, then send confirm-member again with its revision and, as expectedOwner, that slot\'s ownerKey under canvas.memberSlots (null when it has none)'
    case 'canvas-suspended': return 're-read canvas from GET /__dsh_a2a/state and clear what the error names, then send again with its revision and, as expected, that slot\'s records under canvas.retainedMembers'
    case 'label': return 'send label as plain text of 1 to 64 characters, without control characters and not shaped like an address (a/b), or send clear: true to remove it'
    case 'no-team': return 'send name as a team GET /__dsh_a2a/state lists under canvas.teams'
    case 'read-only': return 'the canvas store takes no writes: repair what canvas.error in GET /__dsh_a2a/state names, restart this host, then send the request again'
    case 'canvas-add-member': return 'nothing was added: clear what the error names (a member is a joined session here, a handle a linked host lists, or a CLI handle with its home), then send add-member again'
    case 'canvas-add-unsaved': return 'the store did not take the member: a team holds at most 32, a slot of unknown owner needs confirm-member, and a conflicting owner key is refused; check this team under canvas.teams, then retry'
    case 'canvas-remove': return 'if teams in this reply no longer lists it there is nothing to remove; otherwise restore or delete its suspended members first (restore-suspended, delete-suspended), then remove it again'
    case 'canvas-remove-member': return 'if members in this reply no longer lists it there is nothing to remove; otherwise send the id as canvas.teams lists it; a suspended slot takes delete-suspended, a local session is removed only while joined'
    case 'canvas-root': return 'clear what the error names if there is one (remove-team without one: that team was not a child), check the root and its children under canvas.teams in GET /__dsh_a2a/state, then send again'
    default: return 'read the error in this reply, correct it and resend'
  }
}
