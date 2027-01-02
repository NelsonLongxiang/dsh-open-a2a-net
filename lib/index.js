/**
 * A2A node extension (decentralized topology): registers the `a2a_teams` and
 * `a2a_route` model tools over verified peer agent cards and direct peer
 * routes, publishes this node's card and joined session teams, and dispatches
 * inbound direct routes into live agent sessions.
 * @module @nelsonlongxiang/dsh-open-a2a-net
 */
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, timingSafeEqual, sign as edSign } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { selectLanIPv4 } from "./lan-ip.js";
import { isLinkKey, normalizeLinkKeys, originOf, outboundKeyFor } from "./link-keys.js";
import { dirname, join } from 'node:path';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
// The package own version, read from package.json at load time so the
// panel never drifts from the manifest the installer actually resolved.
const PLUGIN_VERSION = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
/**
 * Fix 1 (能发即能收): resolve the caller's routable label for one routed
 * dispatch. Priority: the joined session's node team > the exempt initiator
 * face (the NODE team — bare, team-name routable) > the session label (not
 * routable; the dispatch registers receiptless per fix 2).
 */
export function resolveCallerLabel(input) {
    if (input.joined && input.joinedTeam !== undefined)
        return input.joinedTeam;
    if (input.initiatorFace)
        return input.nodeTeam;
    return input.sessionLabel;
}
import { encodePublicKey, signCard, verifyCard } from "./card.js";
import { CanvasStore, canvasNameReserved, isRemoteMemberRef, legacyBareMember } from "./canvas-store.js";
import { childRegistration, linkRootRequester } from "./canvas-root.js";
import { splitQualifiedMember, memberProvenance, qualifiedSessionMember, pinnedCallerDeclares } from "./canvas-member.js";
import { LayoutStore } from "./layout-store.js";
import { peerLinkDisplay } from "./peer-link-display.js";
import { canvasOwners, canvasFailure } from "./canvas-discovery.js";
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { JoinedSessions } from "./joined-store.js";
import { createHandoverWake } from "./handover-wake.js";
import { HOME_FILES, takesFrom } from "./home-layer.js";
import { homeA2aBrought, loadSeatNames, onHomeA2aWritten, writeHomeA2a } from "./owner-settings.js";
import { createLiveNetConfig, forgetPeerEntries, liveChange } from "./live-net-config.js";
import { CLI_HANDLE_RE, CliDepositStore, markReturnedReceipt, remoteCliTarget } from "./cli-deposit.js";
import { countLogHeapBytes } from "./log-heap-estimate.js";
import { WAKE_HEAP_HEADROOM_RATIO, WakeBlockedError, WakeCoordinator, collectGarbage, estimateWakeHeapExpansionBytes, heapPressureWarning, readProcessSwapBytes, refusedWake, wakeRefusalText } from "./wake-guard.js";
import { archivedBySameReceipt, relayPair } from "./task-ledger-rows.js";
import { relayedCheckOutcome, relayedResultOf, relayPairedHosts, relayResultAttempt, relayRouteFor } from "./relay-send.js";
import { relayCardPinned } from "./faces/relay-contact.js";
import { relayRollbackTasks, writeRelayRollback } from "./relay-rollback.js";
import { signRelayResult } from "./relay-result.js";
import { cliHomeChoices, cliHomeOrigin, decideCliHome } from "./cli-home.js";
import { forwardScope, outboundScope } from "./outbound-scope.js";
import { createDirectForward, ForwardBirths, preflightDirectForward, receiptBypassLimitsFrom } from "./direct-forward.js";
import { retiredRosterWarnings } from "./retired-roster.js";
import { PeerStore } from "./peer-store.js";
import { SelfReferralFilter } from "./self-suppress.js";
import { TaskLedger, TASK_STALE_TTL_MS, SUMMARY_CAP, briefOf } from "./task-ledger.js";
import { formatReceipt, holdsRow, parseReceipt, receiptExtras, receiptTaskId, taskIdRefusal } from "./receipt.js";
import { holdsOpenTicket, readSelfChecks, readSeatNotes } from "./superagent/host/self-check-read.js";
import { workerRemotes } from "./superagent/host/index.js";
import { presentsByMode, ptcGap, SeatRequests } from "./superagent/ptc.js";
import { auditCallRefs } from "./superagent/host/credential-audit.js";
import { registerSuperagentTools } from "./superagent/host/tools.js";
import { ActionJournal } from "./superagent/host/action-identity.js";
import { createProgressiveDisclosure, effectiveToolName } from "./superagent/host/progressive-wiring.js";
import { peerDeliveryId, peerMessageText, signPeerStatus } from "./superagent/host/peer-channel.js";
import { ASSISTANT_PRESET, BUILDER_PRESET, RoleTools, YGL_WORK_TOOLS, scopeKeyOf, toolNames, toolSourceOf } from "./superagent/host/role-tools.js";
import { assistantMcpServersOf } from "./superagent/host/assistant-mcp.js";
import { ReconciliationReminders } from "./reconciliation-reminders.js";
import { ReconciliationInbox, receiptDeliveryBlocked, reconciliationDue } from "./reconciliation-inbox.js";
import { REMINDER_SCAN_MS, reminderView } from "./reconciliation-state.js";
import { AdmittedBookkeepingError, ADMITTED_BOOKKEEPING_NOTE } from "./admitted-bookkeeping.js";
import { FollowupAcceptanceUnknown, ACCEPTANCE_UNKNOWN_NOTE, ACCEPTANCE_INSERTED_NOTE } from "./followup-admission.js";
import { capacityRefusalOf, capacityRefusalNote, capacityRefusalFields } from "./task-delivery-capacity.js";
import { ReceiptOutbox, receiptBirth, receiptTransportId, receiptPayloadHash } from "./receipt-outbox.js";
import { receiptFailure, readReceiptReplay, RECEIPT_RETRYABLE, RECEIPT_NOT_INSERTED, RECEIPT_CONFIRMED, RECEIPT_PRECONNECT_REFUSED } from "./receipt-retry.js";
import { IdempotencyStore, WIRE_ERROR_IDEMPOTENCY_CONFLICT, WIRE_ERROR_REPLAY_REJECTED, peerPayloadFingerprint } from "./idempotency-store.js";
import { createFloodGuard, fileChannelAdvice } from "./flood-guard.js";
import { createQueueGuard, queueFullRefusal, QUEUE_FULL_NEXT, WIRE_ERROR_QUEUE_FULL } from "./queue-guard.js";
import { resolveZone } from "./zone.js";
import { registerA2aNetworkSkill } from "./skill-registration.js";
import { isRootOriginUrl, sameMountedUrl, originClaimTeamWarning, originClaimForeignCard, requestAudiences, signOriginClaim, verifyOriginClaim as verifyOriginClaimOf } from "./origin-claim.js";
import { allOwnClaimUrls, cardListsOwnClaim, claimUrlForTarget, isOwnClaimCaller, normalizeOriginClaimByPeer, originClaimByPeerWarning, ownClaimUrlsForPeer } from "./origin-claim-by-peer.js";
import { AuthObserver } from "./auth-observer.js";
import { claimCovers, allowlistVersion, authorizationRef, buildAuthorization, callerAdmission, localCandidateAdmission, canonicalAllowlist, judgeSettlement, joinedFaceAdmission, refusalOf, recheckRemoteCliAuthorization, recheckCallerAdmission } from "./task-auth.js";
import { activeDelegationHolder, validateLocalDelegation } from "./task-delegation.js";
import { MessageId } from '@deepseek-ai/dsh-llm';
import { FollowupDelivery, takeOutOfQueue } from "./followup-delivery.js";
import { ParkedFollowups, putBack, resumeInterruptedTurn, resumeParkedFollowups } from "./parked-followups.js";
import { SessionId } from '@deepseek-ai/dsh-session';
import { liveRootAgents } from "./live-roots.js";
import { A2aClient, RELAY_SEND_BUDGET_MS } from "./a2a-client.js";
import { WIRE_ERROR_PAYLOAD_TOO_LARGE } from "./transport-caps.js";
import { BoundedCardCache, CARD_CACHE_CAP } from "./runtime.js";
import { registerAdminFaces } from "./faces/admin.js";
import { cameByPeerDoor, isLoginAnswer, PeerDoor, shutBy } from "./peer-door.js";
import { scopeHints } from "./scope-hints.js";
import { originClaimUnboundWindowReading, WindowMeasure } from "./window-measure.js";
import { ToolCallCounts } from "./tool-call-counts.js";
import { OriginClaimMeter } from "./origin-claim-meter.js";
import { registerNodeFaces } from "./faces/nodes.js";
import { NodeStore } from "./node-store.js";
import { createNodeBinder, NodeBindings, reminderMessage } from "./node-bind.js";
import { NodeTasks, settledReminder } from "./node-tasks.js";
import { onceAfter, repeatEvery } from "./timers.js";
import { githubProbe } from "./node-github.js";
import { NodeReviewQueue, SessionTaint, localRoute, toolTaint } from "./node-self.js";
import { registerBuilderIssueTools, registerBuilderTools } from "./superagent/host/builder-tools.js";
import { hostDiffWiring } from "./superagent/host/builder-diff-state.js";
import { BuilderRegistry } from "./superagent/host/builder-registry.js";
import { BLUEPRINT_REVIEW_TTL_MS, BuilderRequestStore, buildBlueprintView, delegateRequestIdFrom } from "./superagent/host/builder-requests.js";
import { BlueprintCardLedger, BlueprintCards } from "./superagent/host/blueprint-card.js";
import { formatBlueprintCardState } from "./superagent/host/blueprint-audit.js";
import { atWork, goalWithPickup, objectiveFrom, readSeatStatus, lastTurnReason, seatQueuesOf, sessionGoalFrom } from "./user-sessions.js";
import { collectMemberSessionResetReading, createCachedMemberSessionResetReader, INPLACE_RESET_PACKAGE, probeInplaceResetCapability, readInstalledPackageVersion, INPLACE_RESET_SERVICE, MEMBER_SESSION_RESET_SWEEP_INTERVAL_MS, MemberSessionResetRunner } from "./superagent/host/member-session-reset.js";
import { collectIdleUnloadMembers, deliverToMember, dropSessionsRead, readGoalRunning, within, IDLE_UNLOAD_RELEASE_TIMEOUT_MS, IDLE_UNLOAD_RESUME_TIMEOUT_MS, IDLE_UNLOAD_SETTLE_MS, IDLE_UNLOAD_SWEEP_INTERVAL_MS, releaseMemberRuntime, resumeReleasedMember, StillLoading, idleUnloadEnabled, releaseIdleRuntime, runIdleUnloadSweep, storedSessions, OPEN_IN_PAGE_MS } from "./superagent/host/member-idle-unload.js";
import { symbols as cordisSymbols } from '@deepseek-ai/cordis';
import { logFile } from "./log-file.js";
import { registerBuilderFace } from "./faces/builder.js";
import { registerConsentFace } from "./faces/consent.js";
import { consentWaiting } from "./superagent/host/consent-waiting.js";
import { deadProposal } from "./superagent/host/consent-liveness.js";
import { StructuredConsentGate } from "./superagent/host/consent-gate.js";
import { buildConsentNotice, deliverConsentNotice } from "./superagent/host/consent-notice.js";
import { OBSERVER_CONTEXT_TURNS_MAX, OBSERVER_VISIBLE_INPUT_KINDS } from "./superagent/host/observer-context.js";
import { defaultGh } from "./superagent/host/pr-follow.js";
import { createStaffing, staffingTeamRef } from "./superagent/host/staffing-wiring.js";
import { TeamMcpTools } from "./superagent/host/team-mcp-tools.js";
import { missingReceiptReturn, sameReceiptReturn } from "./receipt-return-guard.js";
import { createProviderCacheUsageTracker, registerTeamRolePrompt, teamRoleResidentProbe } from "./superagent/host/team-role-prompt.js";
import { sessionEventAt, sessionEventCount, sessionEventsView, stoppedByHand } from "./session-events.js";
import { bringsDelegate, browserOwnerProof, configureOwnerDelegates, configureOwnerHost, configureOwnerRefusalAudit, delegateAlone, keepControlRefusal, keepDelegateUse, scopedOwnerControl } from "./superagent/host/owner-proof.js";
import { OwnerRefusalAudit } from "./superagent/host/owner-refusal-audit.js";
import { createOwnerDelegateVerifier } from "./superagent/host/owner-delegate-verifier.js";
import { OwnerDelegates, readOwnerDelegateAudit } from "./superagent/host/owner-delegate.js";
import { ASSISTANT_AUDIT_NAME, ASSISTANT_AUDIT_PATH } from "./superagent/host/assistant-user.js";
import { deliverToSeat } from "./superagent/host/assistant-session.js";
import { SuperagentTeams, ensureMarketYglRoute, ensureTeamYglHome, ensureTeamYglProject, exportYglBin, startWhenYglKnown, yglCapabilities, yglSettled } from "./superagent/host/teams.js";
import { buildSuperagentYglState } from "./superagent/host/ygl-preset-state.js";
import { registerWireFaces } from "./faces/wire.js";
import { IntakeOrigins } from "./intake-origins.js";
import { redeliverLost, TaskBodies } from "./task-bodies.js";
import { registerTaskRead } from "./tools/task-read.js";
import { registerGoalRest } from "./tools/goal-rest.js";
import { registerHostQuiet } from "./tools/host-quiet.js";
import { createInfoTools } from "./tools/info.js";
import { registerSessionLogFaces } from "./faces/session-log.js";
import { registerUserSessionFaces } from "./faces/user-sessions.js";
import { registerDeskFaces } from "./faces/desk.js";
import { registerTeamFaces } from "./faces/teams.js";
import { SaidBook } from "./team-say.js";
import { FarWords, fromBodies, fromMail, talkOf } from "./team-talk.js";
import { TRUSTED_PROOFS } from "./superagent/a2a-watch.js";
import { rosterOf } from "./team-roster.js";
import { DESK_DISPOSE_TIMEOUT_MS, DeskService, isDeskSessionId, normalizeDesks } from "./desk.js";
import { workspaceFolders } from "./dsh-open.js";
import { hostSessionTitle } from "./user-session-rename.js";
import { MachineReports } from "./machine-reports.js";
import { OwnerAsks } from "./owner-asks.js";
import { detectSystem, homeNumber, thisMachine } from "./machine.js";
import { createMachineSampler } from "./machine-stats.js";
import { MemberAcceptBook, MEMBER_ACCEPT_REFUSAL } from "./member-accept.js";
import { readSessionLogTailBounded, TranscriptCache } from "./session-log-page.js";
import { dshEventsPage } from "./session-events-page.js";
import { projectRecentTranscriptEvents, projectTranscriptEvents } from "./session-transcript.js";
import { scopeRefusal } from "./superagent/host/owner-delegate-scope.js";
import { BODY_LEVELS_MAX, controlRefusalNext, hostControlRouteRefusalNext } from "./control-refusal.js";
import { registerFileFaces } from "./faces/files.js";
import { registerTerminalFace } from "./faces/terminal.js";
import { registerNetDoctorFaces } from "./faces/net-doctor.js";
import { registerPairFaces } from "./faces/pair.js";
import { pairingIn, registerRelayGrantFace } from "./faces/relay-grant.js";
import { registerRelayForwardFace } from "./faces/relay-forward.js";
import { registerRelayResultFace } from "./faces/relay-result.js";
import { PairedPeers } from "./paired-peers.js";
import { PairedTrust } from "./paired-trust.js";
import { PinnedKeyVerifier, pinnedClaim, warmCardFor } from "./pinned-verify.js";
import { RelayGrants } from "./relay-grants.js";
import { relayedClaim } from "./relay-hop-check.js";
import { networkDeps } from "./superagent/host/staffing-wiring.js";
import { effectiveNetView, evaluateTargetCliChecks, LINK_CHECK_CLI_MAX, localFindings, pairedHostsSummary, sanitizeTargetCliChecksFromPeer, suggestFixes, NET_KEY_DEFAULTS, readHomeBlock } from "./net-doctor.js";
import { VerifiedUnadmittedRing } from "./verified-unadmitted.js";
import { pairingInventory } from "./pairing-inventory.js";
import { NET_CAPABILITY_BITS } from "./peer-net-capability.js";
import { locateTeam } from "./team-locator.js";
import { liveSeatCwds, registerOwnerDelegateFaces, registerSuperagentFaces, ticketDirTeams } from "./faces/superagent.js";
import { TICKET_DIR_RETIRE_EVERY_MS, TICKET_DIR_RETIRE_FIRST_MS, scheduleTicketIds, TicketDirRetirer, timerTicketIds } from "./superagent/host/ticket-dir-retire.js";
import { ticketDirPurger } from "./superagent/host/ticket-dir-purge.js";
import { ticketDirSources, ticketDirsView } from "./superagent/host/ticket-dirs.js";
import { RequestRecoveryStore } from "./request-recovery.js";
import { restrictDirToCurrentUser } from "./windows-private-dir.js";
import { RequestRecoveryRuntime } from "./request-recovery-runtime.js";
import { registerRequestRecoveryFace } from "./faces/request-recovery.js";
import { registerNodeOpsFace } from "./faces/node-ops.js";
import { captureRunningHost, checkHostPackageDrift } from "./superagent/host/host-package-drift.js";
import { createCachedSessionLogHealthReader, DEFAULT_SESSION_LOG_TOTAL_WARN_MIB, DEFAULT_SESSION_LOG_WARN_MIB, evaluateSessionLogHealth } from "./superagent/host/session-log-health.js";
import { createOrphanSubprocessReader } from "./superagent/host/orphan-subprocess.js";
import { NodeOps, ownPackageRoot } from "./superagent/host/node-ops.js";
import { registerReceiptCapacityFace } from "./faces/receipt-capacity.js";
import { cut, SidebarSends, TO_SEVERAL } from "./sidebar-sends.js";
import { KeptWords } from "./kept-words.js";
import { keptKey, wordsFor } from "./user-session-queue.js";
import { SessionResets } from "./user-session-reset.js";
import { SessionFile } from "./session-file.js";
import { givenUpAtStop, noteAtStop, readWaitedAtStop } from "./words-over-stop.js";
import { PI_PLATFORM, piDeliverable, piSeatAdmission } from "./superagent/platforms/pi.js";
import { cancelAgentTurn, memberTurnFrom, personMessageFrom, selectSessionModel, stageCardFiles } from "./superagent/session-reads.js";
import { createFileTools, isSameHostFileTarget } from "./tools/files.js";
import { BlobStore, parseFileRef } from "./blob-store.js";
import { DECISION_PENDING_BY, decisionPendingAudience } from "./superagent/host/decisions.js";
import { canvasCandidateMatches, canvasTargetAmbiguous, peerDirectoryRows, routableCallerLabel, sessionCandidateMatches, unroutableCallerNote } from "./peer-directory.js";
import { createActTools } from "./tools/act.js";
import { acts, argsCheckpoint, assistantCheckpoint, GoalPickup, isOwnerSpoke, isTurnInput, RESTART_COOLDOWN_MS, RESTART_MAX_AGE_MS, RESTART_MAX_IN_WINDOW, toolError } from "./goal-pickup.js";
import { goalOpenNotice, goalRestedNotice } from "./goal-open.js";
export { A2aClient } from "./a2a-client.js";
export const name = 'a2a';
export const inject = ['tools', 'systemPrompt'];
import { Config, isWakeExcludedSession, legacyTeamScopeKeys } from "./config.js";
import { ambiguousCanvasNext, canvasOwnerFingerprint, splitCanvasOwner, homeCanvasTeam } from "./canvas-id.js";
import { forwardReceiptBasis, teamReceiptBasis } from "./direct-forward.js";
import { NudgeObservability } from "./nudge-observability.js";
import { attended, registerFace } from "./faces/route-policy.js";
import { freePrograms } from "./stuck-programs.js";
import { thrown, unattended } from "./unattended.js";
import { shortSessionId } from "./session-short-id.js";
export { Config };
/**
 * Register the outbound peer tools, the direct-route endpoint, and (when
 * composed) the announced card and session-node control surface.
 * @param ctx - registrant context carrying the tool registry and timer.
 * @param config - deployment's A2A node facts.
 */
/**
 * gh#9 control-face leniency audit (docs/protocol/delivery-origin-auth.md
 * §10): a keyless host that runs session nodes rides loopback leniency for
 * every control write — on a host that grants sessions a shell that is a
 * speed bump, not authentication. Pure logic so the boot warning is
 * testable without a mount.
 * @param apiKey - the configured API key ('' disables header auth).
 * @param sessionNodes - whether session nodes are enabled.
 * @returns the warning to log, or undefined.
 */
export function controlFaceLeniencyWarning(apiKey, sessionNodes) {
    return apiKey === '' && sessionNodes
        ? 'a2a: control-face leniency — apiKey is empty and session nodes are enabled: on a host that grants sessions a shell, loopback trust is a speed bump, not authentication (gh#9 N7). Set apiKey for the control-plane norm; see docs/protocol/delivery-origin-auth.md §10'
        : undefined;
}
/** The shortest node-card lifetime `apply()` accepts: the card is re-signed every TTL/4, so this keeps that at 25ms or more. */
export const CARD_TTL_MIN_MS = 100;
/** The longest delay a Node timer keeps: 2^31 - 1 ms. A longer one is cut to 1 ms (TimeoutOverflowWarning). */
export const TIMER_MAX_DELAY_MS = 2_147_483_647;
/**
 * The longest node-card lifetime `apply()` accepts. The card is re-signed every Math.floor(TTL / 4) ms, which must stay
 * within TIMER_MAX_DELAY_MS: floor(TTL / 4) <= 2^31 - 1 exactly when TTL <= 4 * (2^31 - 1) + 3 = 8_589_934_591 ms
 * (about 99.4 days). One millisecond more and the re-sign timer runs every millisecond.
 */
export const CARD_TTL_MAX_MS = 4 * TIMER_MAX_DELAY_MS + 3;
/** What {@link apply} counts as gone from memory, by its place in the host: that memory is there after a restart of this plugin too. */
const goneFrom = new WeakMap();
export function apply(ctx, bootConfig) {
    const logger = ctx.logger('a2a');
    // #838 H: peers / originClaimUrl / originClaimAudiences / originClaimByPeer / originClaimPinnedKeys are read through one live snapshot that the
    // home-layer writer swaps after a write (src/live-net-config.ts); every read below goes through `config`, never `bootConfig`.
    const liveNet = createLiveNetConfig(bootConfig);
    const config = liveNet.config;
    // The node card's lifetime (#835 review): it sets the signed card's expiresAt and the TTL/4 re-sign timer. A missing,
    // non-finite, zero or tiny value would sign a NaN or already-expired card and re-sign every millisecond, so refuse to
    // start instead of guessing a lifetime for a signed card.
    if (!Number.isSafeInteger(config.cardTtlMs) || config.cardTtlMs < CARD_TTL_MIN_MS) {
        throw new Error(`a2a: cardTtlMs must be a whole number of milliseconds, at least ${String(CARD_TTL_MIN_MS)} (got ${String(config.cardTtlMs)}); refusing to sign node cards with an invalid lifetime`);
    }
    // Owner decision card 2026-11-23 (#839 review, note 2): too long a lifetime is refused at the same place, never shortened.
    if (config.cardTtlMs > CARD_TTL_MAX_MS) {
        throw new Error(`a2a: cardTtlMs must be a whole number of milliseconds, at most ${String(CARD_TTL_MAX_MS)} (got ${String(config.cardTtlMs)}): the card is re-signed every TTL/4, and a longer interval overflows the timer into a re-sign every millisecond; refusing to sign node cards with an invalid lifetime`);
    }
    const home = config.dshHome === '' ? resolveDshHome() : resolveDshHome(config.dshHome);
    // #731: Windows ignores the 0600 every journal here is created with; give the a2a directory an owner-only ACL.
    const a2aDirPrivacy = restrictDirToCurrentUser(join(home, 'a2a'));
    ctx.logger.exporter(logFile(join(home, 'a2a', 'plugin.log'), 'a2a'));
    if (a2aDirPrivacy.mode === 'windows-acl' && !a2aDirPrivacy.ok)
        logger.warn('a2a: could not restrict the a2a directory to the current user (%s); its journals keep the inherited ACL', a2aDirPrivacy.error);
    // Plugin-owned agent skill (obelisk pattern): the packaged SKILL.md rides
    // the standard DSH skill catalog through ctx.skills; uninstall is implicit
    // — the registration disposer unwinds with the fiber, so the skill lives
    // and dies with the plugin. Presence-guarded: hosts without the skills
    // service simply don't get the guidance surface.
    try {
        registerA2aNetworkSkill(ctx);
    }
    catch (error) {
        logger.warn('a2a skill surface unavailable: %s', String(error));
    }
    // Lifecycle guidance section (owner directive 2026-09-02): the network is
    // self-service — a session that needs cross-session or cross-node work may
    // join, team up (prefer joining an existing fitting team, create as
    // fallback), and is expected to leave both once the task is done and no
    // work is pending. Static section (tool-guidance band, 100-199): the rules
    // are stable for the fiber lifetime; current membership state belongs to
    // the a2a_teams tool, not the prompt.
    ctx.systemPrompt.section({
        name: 'a2a:lifecycle',
        order: 150,
        text: [
            '## A2A Network Lifecycle',
            '',
            'The A2A network is self-service. When a task needs cross-session or cross-node collaboration, you may join the network and team up:',
            '',
            '- **Joining**: call `a2a_teams` to discover reachable teams and nodes. Outbound routing NEVER requires join — the session that originates a task is always exempt (initiator face); join buys presence, discovery, and being routed to. Joining itself is a host-side human control (the GUI sidebar A2A panel); check your state anytime with `a2a_whoami`.',
            '- **Teaming**: prefer joining an existing team that fits the task (visible via `a2a_teams`); create a new team (canvas team) only as a fallback when no existing team fits. A node may participate in multiple teams; collaboration happens inside teams.',
            '- **Hygiene**: when your task is complete and no work is pending, leave your teams and the network — stale joined nodes and abandoned teams are network debt. Rejoining later is cheap.',
            '- **Boundaries**: an unjoined session can still route out (initiator face) and report (`a2a_report`), but has no presence — it is invisible to peer discovery and cannot be routed to. Membership is visible; leaving removes you from peer discovery too. Team-scoped admission (`teamScope`) applies to joined session callers, never to the originating face.',
        ].join('\n'),
    });
    const teamWarning = originClaimTeamWarning(config.team);
    if (teamWarning !== undefined)
        logger.warn(teamWarning);
    let originClaimByPeer = normalizeOriginClaimByPeer(config.originClaimByPeer);
    for (const row of originClaimByPeer.ignored)
        logger.warn(originClaimByPeerWarning(row));
    // gh#9 control-face norm (docs/protocol/delivery-origin-auth.md §10): on a
    // host that runs agent sessions WITHOUT an apiKey, the loopback leniency
    // is a speed bump, not a gate — a session with a shell reaches every
    // control write. Name it at boot so the operator configures with eyes
    // open; the GUI key plumbing rides the same release.
    const leniencyWarning = controlFaceLeniencyWarning(config.apiKey ?? '', config.sessionNodes === true);
    if (leniencyWarning !== undefined)
        logger.warn(leniencyWarning);
    // The production seams: Node's globals. Tests inject their own A2aClient
    // seams through src/a2a-client.ts directly. During fiber teardown the context
    // takes nothing on any more; a timer armed then belongs to nobody, so the
    // arming fails closed (callback never fires).
    const schedule = (callback, delayMs) => {
        try {
            return onceAfter(ctx, callback, delayMs);
        }
        catch {
            /* v8 ignore next 2 -- reachable only when the context is disposed
               mid-flight; the client owns no teardown-time arming site anymore, so
               no test can drive this without re-adding a teardown unregister. */
            return () => { };
        }
    };
    // gh#193: the one door to peers — while isolated nothing leaves this host.
    // Review of #318 R4: never follow a peer's redirect — X-API-Key and the OriginClaim headers are not stripped on
    // a cross-origin hop, so a 3xx would hand them to whoever the Location names. A redirect is an HTTP failure.
    const peerFetch = (url, init) => config.isolated ? Promise.reject(new Error('isolated: outbound peer traffic is off on this host')) : globalThis.fetch(url, { ...init, redirect: 'manual' });
    const fetchImpl = (url, init) => peerFetch(url, init);
    /** Constant-time secret comparison: hash both sides to equal-length digests. */
    function secretEqual(a, b) {
        const digestA = createHash('sha256').update(a).digest();
        const digestB = createHash('sha256').update(b).digest();
        return timingSafeEqual(digestA, digestB);
    }
    const peerDoor = new PeerDoor(config.peerPort ?? 0, config.peerHost ?? '0.0.0.0', logger, req => bringsDelegate(req) || bringsControlKey(req));
    // #317 link keys (src/link-keys.ts): a per-peer X-API-Key on the peer faces, never on the control routes.
    const linkKeyMap = normalizeLinkKeys(config.linkKeys);
    /**
     * The peer-face key gate (/a2a/direct, /a2a/log, /a2a/blob): this host's apiKey as before; a link key only
     * from a host whose OriginClaim verifies here BOUND to this very request (audience-bound v2 — never a v1
     * envelope replayed onto another path; a POST also body-bound, Sig3), and only the key configured for that
     * signer's own origin (review of #318 R1, R3). A leaked link key cannot act without that peer's node key.
     * An empty apiKey asks for none: these faces then answer the hosts this one knows ({@link knownHost}).
     * @param req - the inbound peer request.
     * @param rawBody - the request body, for a POST.
     */
    async function peerKeyAdmits(req, rawBody) {
        if (config.apiKey === '')
            return true;
        const presented = String(req.headers['x-api-key'] ?? '');
        if (secretEqual(presented, config.apiKey))
            return true;
        if (!isLinkKey(presented, linkKeyMap, secretEqual))
            return false;
        const claim = await verifyOriginClaim(req, rawBody !== undefined ? { rawBody } : undefined);
        if (!claim.ok || claim.cli === true || !claim.bound || (rawBody !== undefined && claim.bodyBound !== true))
            return false;
        const expected = linkKeyMap.get(originOf(claim.callerUrl));
        return expected !== undefined && secretEqual(presented, expected);
    }
    /** #838 A: the address the web server bound, learned when the doctor face registers. */
    let webBoundHost;
    /** #838 A: this host's own effective network view and offline checks; no peer call, no credential. */
    function netDoctorReport() {
        const patchPath = join(home, 'cordis.patch.yml');
        const running = { peers: config.peers, originClaimUrl: config.originClaimUrl ?? '', originClaimAudiences: config.originClaimAudiences ?? [], originClaimByPeer: config.originClaimByPeer ?? {}, originClaimPinnedKeys: config.originClaimPinnedKeys === true };
        const view = effectiveNetView({ running, defaults: NET_KEY_DEFAULTS, home: readHomeBlock(takesFrom(patchPath)) });
        const unadmitted = verifiedUnadmitted.list();
        return { ...view, pairing: pairingInventory({ peers: config.peers, originClaimByPeer: config.originClaimByPeer ?? {}, originClaimAudiences: config.originClaimAudiences ?? [], cards: [...cardCache.entries()].map(([url, entry]) => ({ url, card: entry.card, ...(entry.missAt !== undefined ? { miss: true } : {}) })), ownPublicKey: encodePublicKey(createPublicKey(nodePrivateKey)) }), pairedHosts: pairedHostsSummary(pairedPeersBook.list()), verifiedUnadmitted: unadmitted, pairedPinVerifiedInbound: pairedPinCounts.verified, pairedPinKeyConflict: pairedPinCounts.keyConflict, pairedPinRevokedRefused: pairedPinCounts.revokedRefused, findings: localFindings({ running, announce: config.announce === true, boundHost: webBoundHost, peerDoor: peerDoor.report(), addressShut: ownAddressShut, claimRejects: claimRejectsRecent, boundMisses: openMisses(), verifiedUnadmitted: unadmitted, pairedPinKeyConflict: pairedPinCounts.keyConflict }),
            // #838 T1: a read-only fragment for what this host found about itself; never run here, never fed the peers' reject rows.
            ...((fix => fix === undefined ? {} : { suggestion: fix })(suggestFixes({ running, boundMisses: openMisses(), hostId: `${config.team}@${ownCanvasFingerprint}` }))) };
    }
    /** #838 A / S2d / #57 S3: ask one configured peer how it sees this host (POST /a2a/link-check, signed and body-bound). A 404 is uninformative on purpose; non-empty `you.audienceMisses` degrades a 200 to `status: 'degraded'`. */
    async function linkCheckPeer(peer, options) {
        // #1477 3b-5 slice 5b: under this host's sender grant open to `check` the check goes through the relay, and each result
        // says which way it went (docs/design/1477-relay-first-contact.md §10).
        const route = relayRouteFor(peer, { grants: relayHopGrants, paired: pairedPeersBook }, Date.now(), 'check');
        const result = await linkCheckThrough(peer, route, options);
        return { ...result, ...(route === undefined ? { via: 'direct' } : { via: 'relay', relay: { relayPairId: route.relayPairId, grantId: route.grantId } }) };
    }
    /** One link check, straight to the peer, or through the relay `route` names. */
    async function linkCheckThrough(peer, route, options) {
        // #1214: this is the door the operator uses to ask "am I reachable and accepted?" — and, after
        // fixing the address, to CONFIRM the fix. A cached verdict here would keep refusing, so this
        // door reads fresh every time (the signer's separate staleness rule still applies).
        const within = options?.withinMs === undefined ? undefined : AbortSignal.timeout(options.withinMs);
        await readOwnCardNow(within);
        const target = peer.replace(/\/+$/, '') + '/a2a/link-check';
        const onlineCli = options?.checkCli === true
            ? cliDeposits.directoryRows()
                .filter(row => row.offline !== true && CLI_HANDLE_RE.test(row.team))
                .map(row => row.team)
                .sort()
            : [];
        const cliBatch = onlineCli.slice(0, LINK_CHECK_CLI_MAX);
        const cliTruncated = onlineCli.length > cliBatch.length;
        const body = JSON.stringify({
            ...(options?.bilateral === true ? { bilateral: true } : {}),
            ...(cliBatch.length > 0 ? { checkCli: cliBatch } : {}),
        });
        // Through a relay the request carries no key: the relay admits it by this host's signature, and the peer by its grant.
        // This host's own key goes only to a peer it lists, as a check coming in needs; a peer met through a relay gets its
        // link key or none (#1618 review).
        const key = route === undefined ? outboundKeyFor(target, linkKeyMap, configuredSeedCaller(peer) ? config.apiKey : '') : '';
        const url = route === undefined ? target : `${route.baseUrl.replace(/\/+$/, '')}/a2a/relay/${route.grantId}/check`;
        try {
            const response = await peerFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...originClaimHeaders({ url: target, method: 'POST', body }), ...(key !== '' ? { 'X-API-Key': key } : {}) }, body, redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(route === undefined ? 5_000 : RELAY_SEND_BUDGET_MS), ...(within !== undefined ? [within] : [])]) });
            if (response.status === 200) {
                const answer = JSON.parse(await response.text());
                if (answer === null || typeof answer !== 'object' || answer.ok !== true) {
                    return { status: 'error', peer, error: 'unexpected link-check answer', answer };
                }
                const sanitizedCliChecks = cliBatch.length > 0 && Array.isArray(answer.cliChecks)
                    ? sanitizeTargetCliChecksFromPeer(answer.cliChecks, cliBatch)
                    : undefined;
                const cleanAnswer = sanitizedCliChecks !== undefined ? { ...answer, cliChecks: sanitizedCliChecks } : answer;
                const cliSummary = cliBatch.length === 0
                    ? {}
                    : sanitizedCliChecks !== undefined
                        ? {
                            cliChecksStatus: sanitizedCliChecks.every(row => row.status === 'ready') ? 'ready' : 'attention',
                            cliChecks: sanitizedCliChecks,
                            ...(cliTruncated ? { cliChecksTruncated: true } : {}),
                        }
                        : {
                            cliChecksStatus: 'unsupported',
                            cliChecksNote: 'Peer host predates #57 S3 target-side CLI admission checks (cliChecks); upgrade the peer host or inspect its canvas membership and home pins directly.',
                            ...(cliTruncated ? { cliChecksTruncated: true } : {}),
                        };
                const misses = Array.isArray(answer.you?.audienceMisses) ? answer.you.audienceMisses : [];
                if (misses.length > 0) {
                    return { status: 'degraded', peer, reason: 'audience-miss', audienceMisses: misses, ...cliSummary, answer: cleanAnswer };
                }
                return { status: 'ok', peer, ...cliSummary, answer: cleanAnswer };
            }
            if (response.status === 429)
                return { status: 'rate-limited', peer };
            if (route !== undefined)
                return { ...relayedCheckOutcome(response.status), peer };
            const shut = shutBy(url, response.status, response.headers?.get('location'));
            if (shut.moved !== undefined)
                return { status: 'refused', peer, httpStatus: response.status, note: `This address leads on to ${shut.moved}. Put that one in this host's peers in its place.` };
            if (isLoginAnswer(shut))
                return { status: 'refused', peer, httpStatus: response.status, note: 'This is not the peer\'s A2A answering: something in front of it, as a login in front of its DSH, turns this host away. Its owner gives A2A a port of its own there (peerPort).' };
            return { status: 'refused', peer, httpStatus: response.status, note: 'A refusal never says why. It means the peer does not accept us as a verified peer on this face: our key, our declared URL, our entry in its peers, or our signature. Read the peer host\'s own doctor for the reason.' };
        }
        catch (error) {
            return { status: 'unreachable', peer, error: error instanceof Error ? error.message : String(error) };
        }
    }
    /** #838 A: the peer key gate without any request: the apiKey, or the link key of the declared caller origin. */
    function peerKeyPrecheck(req) {
        if (config.apiKey === '')
            return true;
        const presented = String(req.headers['x-api-key'] ?? '');
        if (secretEqual(presented, config.apiKey))
            return true;
        if (!isLinkKey(presented, linkKeyMap, secretEqual))
            return false;
        const expected = linkKeyMap.get(originOf(String(req.headers['x-a2a-caller-url'] ?? '')));
        return expected !== undefined && secretEqual(presented, expected);
    }
    /**
     * The headers of one signed peer read (the remote session-log proxy): the OriginClaim for `url` (origin and
     * path, no query) and the key for that target — its link key, else this host's apiKey (review of #318 R2).
     */
    function peerRequestHeaders(url, method) {
        const key = outboundKeyFor(url, linkKeyMap, config.apiKey);
        return { ...originClaimHeaders({ url, method }), ...(key !== '' ? { 'X-API-Key': key } : {}) };
    }
    /** A browser page of another site, by the browser's own Sec-Fetch-Site; non-browser clients send none. */
    function isCrossSite(req) {
        const site = req.headers['sec-fetch-site'];
        return typeof site === 'string' && site !== 'same-origin' && site !== 'none';
    }
    /**
     * No-key trust for the control routes (gh#7 N1, V1): ONLY a loopback
     * socket — header-only trust (Sec-Fetch-Site, Origin) admitted any
     * reachable process that forged two headers. Deployments that must
     * drive control routes from off-host set apiKey; the local GUI and
     * operator CLIs ride loopback as before. A cross-site page is still
     * rejected even on loopback binds (the web-app restart-control rule).
     * @param req - the inbound control request.
     * @returns whether the caller is trusted without a key.
     */
    function controlTrustedWithoutKey(req) {
        // At the own port nobody is trusted for where the request comes from: a tunnel may end on this machine. What counts is the
        // owner's delegate.
        if (cameByPeerDoor(req))
            return delegateAlone(req)?.ok === true;
        // gh#7 N1 (V1): header-only trust is NOT authentication — Sec-Fetch-Site
        // and Origin are attacker-written bytes. Without a key, only a loopback
        // socket is trusted (the local GUI and operator CLIs); a cross-site
        // page is still rejected even on loopback binds. Off-host control
        // callers must present apiKey.
        if (isCrossSite(req))
            return false;
        // A reverse proxy or tunnel on this host (Caddy, nginx, a tunnel agent) reaches us over loopback for EVERY
        // remote client: a forwarding header says the real caller is elsewhere, so loopback trust does not apply —
        // otherwise the workbench shell would hand the apiKey to anyone on the internet. Forging one only denies trust.
        if (req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined || req.headers['x-real-ip'] !== undefined)
            return false;
        // Pocket rewrites Host to the upstream loopback authority and always adds
        // Origin and Sec-Fetch-Site: same-origin, even for CLI requests. Treat
        // that shape as ineligible for socket-only trust. Browser owner proof
        // and the configured key are evaluated separately.
        if (config.rejectProxiedLoopbackControl === true) {
            if (req.headers.origin !== undefined && req.headers['sec-fetch-site'] === 'same-origin')
                return false;
            const host = req.headers.host;
            if (host !== undefined && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(host))
                return false;
        }
        const remote = req.socket.remoteAddress;
        return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    }
    /**
     * No-key trust for the DSH host's own logged-in browser owner (#783). A DSH Web behind a reverse proxy on this host
     * (Tailscale Serve, Caddy, nginx) reaches us with a forwarding header, so the loopback rule above refuses it — rightly,
     * since the header says nothing about who is calling. The host's Connection, however, has already authenticated this
     * very request: its `admit` checks the browser login and the Host/Origin fence (`--trusted-host`). Only the browser-owner
     * Peer counts — never an API Peer — and this plugin trusts no proxy header itself. The cross-site veto still applies,
     * and a missing, older or failing Connection service refuses (fail-closed, `owner-auth-unavailable`).
     * @param req - the inbound control request.
     * @returns whether the request is the host's authenticated browser owner.
     */
    function controlTrustedBrowserOwner(req) {
        if (isCrossSite(req))
            return false;
        let connection;
        try {
            connection = ctx.get('connection');
        }
        catch {
            return false;
        }
        // A delegate token never stands in for the control key: only a real browser login opens the route without it.
        return browserOwnerProof(connection, req, { delegate: false, probe: true }).ok;
    }
    /**
     * Control-route authorization. With `apiKey` set, the `X-API-Key` header
     * (or `api_key` query, for non-browser clients) must match in constant
     * time, or the request is the host's authenticated browser owner (#790,
     * owner decision 2026-11-21): the browser panel never carries the key, so
     * without this a keyed host's own logged-in browser could not read its
     * panel. CLI, API and peer callers still need the key; loopback alone is
     * not enough. With no key, the loopback trust applies, and so does the
     * host's authenticated browser owner (#783) — the explicit exposure
     * assumption: an empty-key deployment accepts control from loopback and
     * from its own logged-in browser, and from nothing else.
     * @param req - the inbound control request.
     * @returns whether the request may drive the control routes.
     */
    function controlAuthorized(req) {
        return (config.apiKey !== '' ? bringsControlKey(req) : controlTrustedWithoutKey(req)) || controlTrustedBrowserOwner(req);
    }
    /** Whether a request presents this host's control key; without one set, none does. */
    function bringsControlKey(req) {
        return config.apiKey !== '' && secretEqual(String(req.headers['x-api-key'] ?? new URL(req.url ?? '/', 'http://x').searchParams.get('api_key') ?? ''), config.apiKey);
    }
    /**
     * Answer an unauthorized control request: 401 names the missing key,
     * 403 names the untrusted origin. A cross-site browser page is an origin
     * refusal on a keyed host too (#1024): no key would be asked of it.
     * @param req - the inbound request.
     * @param res - the response.
     */
    function rejectControl(req, res) {
        const missingKey = config.apiKey !== '' && !isCrossSite(req);
        const code = missingKey ? 401 : 403;
        keepControlRefusal(req, code, missingKey ? 'control-key-missing' : 'untrusted-origin');
        const refusal = missingKey ? 'unauthorized' : 'untrusted-origin';
        const payload = JSON.stringify({ code: refusal, error: missingKey ? 'unauthorized: X-API-Key required' : 'forbidden: untrusted origin', next: controlRefusalNext(refusal) });
        res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
    }
    /**
     * Wrap one control handler with the authorization guard.
     * @param handler - the route's inner handler.
     * @returns the guarded handler.
     */
    function controlRoute(handler) {
        return (req, res) => {
            const refuse = (why) => {
                res.writeHead(why.status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ...why, next: controlRefusalNext(why.code) }));
            };
            const alone = cameByPeerDoor(req) ? delegateAlone(req) : undefined;
            if (alone?.ok === false) {
                refuse(alone);
                return;
            }
            const scoped = scopedOwnerControl(req);
            if (scoped === false) {
                keepControlRefusal(req, 403, 'owner-delegate-scope');
                refuse(scopeRefusal);
                return;
            }
            if (scoped !== true && !controlAuthorized(req)) {
                rejectControl(req, res);
                return;
            }
            if (alone !== undefined && req.method !== 'GET' && req.method !== 'HEAD') {
                // Kept with the answer: many a face refuses with a 200 and `ok: false`.
                const end = res.end.bind(res);
                res.end = ((...args) => {
                    const refused = (() => { try {
                        return JSON.parse(String(args[0]))?.ok === false;
                    }
                    catch {
                        return false;
                    } })();
                    if (res.statusCode < 400 && !refused)
                        keepDelegateUse(req, alone);
                    return end(...args);
                });
            }
            attended(res, ctx, () => handler(req, res));
        };
    }
    /**
     * A control address a command-line identity asks of its home (`forOtherHosts` in peer-door.ts). At the own port the
     * request mostly comes without the control's trust, and then the handler takes only what the identity's own key signed.
     * @param handler - `trusted` says whether the caller may drive the control routes.
     */
    function clientRoute(handler) {
        const guarded = controlRoute((req, res) => { handler(req, res, true); });
        return (req, res) => { if (cameByPeerDoor(req) && !controlAuthorized(req))
            handler(req, res, false);
        else
            guarded(req, res); };
    }
    /**
     * Read one JSON object body and hand it to the handler; malformed input
     * answers 400. Bounded like the direct endpoint's reader.
     * @param req - the inbound request.
     * @param res - the response for the malformed-body rejection.
     * @param use - receives the parsed body.
     */
    // Wire code for boundary-refused corrupted text (cluster-C error-code
    // registry): -32004 belongs to the route verdict, -32005 to the client's
    // DELIVERED-UNSETTLED family, so the corrupted-text guard owns -32006.
    const WIRE_ERROR_TEXT_CORRUPTED = -32006;
    /**
     * Boundary guard for undecodable text (consumed by the readJsonBody
     * guard): U+FFFD is produced by a lossy decoder upstream of us — the bytes
     * arrived already destroyed, so storing them would only immortalize
     * garbage names and excerpts. What was said in a session's log is taken
     * `asWritten`: a tool that shows a broken file puts such a character there.
     * @throws when the body has more levels than any of ours.
     */
    function anyReplacementChar(value, asWritten, levels = BODY_LEVELS_MAX) {
        if (typeof value === 'string')
            return !asWritten && value.includes('\uFFFD');
        if (value === null || typeof value !== 'object')
            return false;
        if (levels === 0)
            throw new RangeError('too many levels');
        return Object.values(value).some(entry => anyReplacementChar(entry, asWritten, levels - 1));
    }
    function readJsonBody(req, res, use, maxBytes = 10_000, asWritten = false) {
        const chunks = [];
        let size = 0;
        // Same contract as the direct endpoint's reader (B5 enforcement): an
        // oversized body is rejected, never truncated and never connection-
        // killed mid-read — buffering stops at the crossing chunk, the stream
        // drains to `end`, and the client receives one structured 413 (the old
        // behavior tore the socket down with no diagnosis at all). The default
        // keeps the historical 10 KiB control cap; the layout save route passes
        // MAX_LAYOUT_BODY_BYTES because a full-fleet document legitimately
        // exceeds it (LayoutStore still clamps every value server-side).
        let overflowed = false;
        const declared = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
        if (Number.isFinite(declared) && declared > maxBytes)
            overflowed = true;
        req.on('data', (chunk) => {
            if (overflowed)
                return;
            const next = size + chunk.length;
            if (next > maxBytes) {
                overflowed = true;
                chunks.length = 0;
                return;
            }
            size = next;
            chunks.push(chunk);
        });
        req.on('end', () => attended(res, ctx, () => {
            if (overflowed) {
                if (!res.writableEnded && !res.headersSent) {
                    const payload = JSON.stringify({ error: 'payload too large', code: WIRE_ERROR_PAYLOAD_TOO_LARGE, next: controlRefusalNext('too-large', maxBytes) });
                    res.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                    res.end(payload);
                }
                return;
            }
            let body, garbled;
            try {
                const sent = Buffer.concat(chunks); // `a2a-net user report` packs what it sends: the line it has is often a slow one
                body = JSON.parse((req.headers['content-encoding'] === 'gzip' ? gunzipSync(sent, { maxOutputLength: maxBytes }) : sent).toString('utf8'));
                if (body === null || typeof body !== 'object' || Array.isArray(body))
                    throw new TypeError('control body must be a JSON object'); // `null` crashed every route reading body.id
                garbled = anyReplacementChar(body, asWritten);
            }
            catch {
                const payload = JSON.stringify({ code: 'malformed-body', error: 'malformed body', next: controlRefusalNext('malformed-body') });
                res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
                return;
            }
            // P0 garbled-text guard (panel mojibake report): U+FFFD means the
            // sender's encoder destroyed the text BEFORE the wire. Persisting it
            // immortalizes the loss and re-displays garbage forever — refuse at
            // the boundary so corruption never reaches any store.
            if (garbled) {
                const payload = JSON.stringify({
                    error: 'text contains undecodable characters (U+FFFD) — fix the sender encoding and retry',
                    code: WIRE_ERROR_TEXT_CORRUPTED,
                    next: controlRefusalNext('text-corrupted'),
                });
                res.writeHead(422, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
                return;
            }
            return use(body);
        }));
    }
    /**
     * The web server is a sibling row, not a declared injection, so in a Loader
     * tree it can activate after this row: the optional read waits for the tree
     * to settle (immediate in a hand-built context with no Loader). The
     * callback runs at most once and never after this fiber's teardown.
     * @param use - receives the webServer service when the settled tree has one.
     * @param onAbsent - runs when the settled tree has no webServer.
     */
    function whenWebServerSettled(use, onAbsent) {
        const read = () => {
            const webServer = ctx.get('webServer');
            if (webServer !== undefined)
                use(peerDoor.beside(webServer));
            else
                onAbsent?.();
        };
        const settled = ctx.get('loader')?.await();
        if (settled === undefined)
            read();
        // What fails this late is told to the log, and the rest goes on. An activation that is over by then sets nothing up: the plugin
        // was unloaded, or a service it injects came back and it began anew on the same fiber, which waits for the tree by itself.
        else
            void settled.then(() => {
                if (!wakeCoordinator.disposed)
                    unattended(logger, 'a2a: what waited for the web server', read);
            }, () => {
                // A failed boot never mounts the web server row; the absent path stays
                // silent so a dying tree logs its own failure once.
            });
    }
    // Slice 2: the configured peer list is a seed set; referral URLs learned
    // from fetched cards join a bounded, quality-scored store persisted under
    // the same home as the node key.
    const memberAccept = new MemberAcceptBook(join(home, 'a2a', 'member-accept.json'));
    const memberAccepting = (id) => !id.startsWith('session-') || memberAccept.accepting(id);
    const memberAcceptState = (id) => {
        if (superagentTeams?.ofSession(id)?.roleOf(id) !== 'member')
            return undefined;
        return memberAccepting(id);
    };
    // Schedule activation is a host-owned delivery boundary. A rejected activation admits no new reminder.
    const onScheduleResolve = ctx.on.bind(ctx);
    onScheduleResolve('schedule/resolve-agent', async (id, next) => {
        if (memberAcceptState(String(id)) === false)
            throw Error(MEMBER_ACCEPT_REFUSAL);
        // Nobody waits here: the host sees to one schedule after the other, and whoever stops some would wait as well, the reset among them.
        // A reminder that comes due while its session is being reset is given afterwards (`SessionResets.remind`).
        if (resets?.over(String(id)) !== undefined)
            throw Error('its session is being reset: a reminder that is due is given afterwards');
        // As long as nothing may be said to the session as a reset left it, a reminder stays due.
        if (resets?.shut(String(id)) === true)
            await materializeOnce(String(id));
        return await next();
    });
    /** The owner's resets of sessions. */
    let resets;
    const onSessionActivity = ctx.on.bind(ctx);
    onSessionActivity('workspace/session-activity', async ({ sessionId }, next) => {
        const all = await next();
        return resets?.asks(String(sessionId)) === true ? all.filter(({ kind }) => kind !== 'schedule') : all;
    }, { prepend: true });
    // #1442: freeze the running `@deepseek-ai/dsh` host version once at boot; every status/health read compares it read-only against disk.
    const runningHostSnapshot = captureRunningHost();
    const readHostPackageDrift = () => checkHostPackageDrift(runningHostSnapshot);
    // #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone; reported, never cleaned.
    const readOrphanSubprocess = createOrphanSubprocessReader();
    // The control API's user scope: tokens the owner issued with `a2a-net user issue` stand in for the browser owner.
    const ownerDelegates = new OwnerDelegates(join(home, 'a2a', 'owner-delegates.json'), join(home, 'a2a', 'owner-delegates-audit.jsonl'));
    configureOwnerDelegates(ownerDelegates);
    // #1213: the owner surface's 401/403 refusals, kept apart from the accepted-use audit above.
    configureOwnerRefusalAudit(new OwnerRefusalAudit(join(home, 'a2a', 'owner-refusals-audit.jsonl')));
    // #1450: a host up to DSH 0.2.2 does not have the second service, and this never runs. DSH 0.3 has it with a dot; 0.4.0 has it with a
    // colon and takes the dot for one, which a later version will not.
    for (const authentication of ['connection.authentication', 'connection:authentication'])
        ctx.inject(['connection', authentication], signIn => {
            const devices = () => signIn.get('deviceHub');
            configureOwnerHost({ connection: signIn.get('connection'), signedIn: peer => peer.principal?.kind === 'owner' && devices()?.lookup(peer) !== undefined });
            return () => { configureOwnerHost(undefined); };
        });
    const toolCallCounts = new ToolCallCounts(join(home, 'a2a', 'tool-call-counts.json'), Date.now, message => logger.warn(message));
    ctx.on('tools/pre-execute', (exec, next) => {
        toolCallCounts.note(exec.name);
        return next();
    });
    ctx.effect(() => {
        const timer = setInterval(() => toolCallCounts.touch(), 3_600_000);
        timer.unref?.();
        return () => { clearInterval(timer); toolCallCounts.touch(); };
    }, 'a2a: daily tool call counts');
    const peerStore = new PeerStore(config.peers, join(home, 'a2a', 'peers.json'));
    // Node identity (docs/design/node-identity.md, N1): human-named nodes and their prompt versions.
    const nodeStore = new NodeStore(join(home, 'a2a'));
    // Restored live sessions synchronize role tools during apply. Their canvas lookup reads this cache through both
    // localHandleResolver (seeded peers) and remote-member resolution, before the later discovery faces are registered.
    const cardCache = new BoundedCardCache({
        cap: CARD_CACHE_CAP,
        ttlMs: () => config.cardCacheTtlMs,
        protectedUrls: () => [...peerStore.list(), ...config.delegates.map(delegate => delegate.url)],
    });
    // Peer boundary model (docs/design/peer-boundary-model.md) — connection
    // layer. referralLearning off freezes the seed set: referrals are neither
    // learned nor offered. A non-empty peerAllowlist admits a referral only
    // when its host matches an entry (exact host[:port], bare domain suffix,
    // or the full URL); the seeds are owner-configured and unaffected.
    const peerAdmissible = (url) => {
        // `=== false` and the ?? [] tolerate compositions built without the
        // schema defaults (older hosts, test literals): an absent gate is open.
        if (config.referralLearning === false)
            return false;
        if ((config.peerAllowlist ?? []).length === 0)
            return true;
        let host = url;
        try {
            host = new URL(url).host;
        }
        catch {
            /* a non-URL string is judged raw against the entries */
        }
        return config.peerAllowlist.some((entry) => {
            if (entry === url || entry === host)
                return true;
            const domain = entry.startsWith('.') ? entry : `.${entry}`;
            return host.endsWith(domain);
        });
    };
    // Graceful disposal lands the debounced peer state on disk before a
    // restart reads it back (fiber teardown awaits effect disposers).
    ctx.effect(() => () => peerStore.close());
    // Slice 3: an unset session derives from a per-home node id, and the
    // configured delegations become signed zone records on every card.
    const session = config.session === '' ? deriveSession(home) : config.session;
    const records = config.delegates.map(delegate => ({
        type: 'delegate',
        name: delegate.name,
        url: delegate.url,
        ...(delegate.publicKey !== '' ? { publicKey: delegate.publicKey } : {}),
    }));
    const nodePrivateKey = loadOrCreateNodeKey(join(home, 'a2a', 'node-key.pem'));
    /** #282 S2: this host's canvas owner fingerprint (`<canvas>@<fp8>` names our own canvas). */
    const ownCanvasFingerprint = canvasOwnerFingerprint(encodePublicKey(createPublicKey(nodePrivateKey)));
    /** Our own card URL once the web server settles — the OriginClaim anchor. */
    let ownCardUrl = '';
    /** #1477 3b-5: our own signed card as published, once the web server settles with announce on. */
    let ownSignedCard = () => undefined;
    /** The card URL the web server's own address gives, kept so clearing `originClaimUrl` falls back to it without a restart. */
    let ownCardUrlDefault = '';
    /**
     * The OriginClaim envelope headers (gh#9+gh#10, src/origin-claim.ts): the
     * bound form names the target's origin, method and path; the unbound
     * legacy form rides along only while originClaimUnboundWindow is open.
     * Signed with the node card key; shared by the a2a client (every peer
     * request) and the relay/notify faces.
     */
    function originClaimHeaders(target) {
        // No local web/card anchor yet: keep the preexisting absent-envelope migration posture, not a malformed Sig3.
        if (ownCardUrl === '')
            return {};
        // #787: a mapped peer gets the operator-selected local claim URL; everyone else keeps ownCardUrl.
        const callerUrl = claimUrlForTarget(target.url, originClaimByPeer.rules, ownCardUrl);
        if (callerUrl === '')
            return {};
        // #1214: the receiver fetches the card at callerUrl and verifies this envelope with THAT card's
        // public key. When another node answers at the callerUrl (the live finding: two nodes on one IP,
        // both on the default team), every push is refused as bad-sig and nothing here can tell — the team
        // rule is blind to it because both cards carry the same team. If the last self-read of our own
        // callerUrl found a card that is not ours, refuse here with the actual cause instead of signing
        // into a guaranteed 401.
        const foreign = foreignCardAtOwnUrl();
        // A verdict older than cardTtl/4 counts as UNKNOWN, not foreign (#1214 review round 3): the
        // refusal must not outlive the fix it reported. The next net-doctor check re-reads regardless,
        // and an unknown verdict signs as before.
        const stale = ownCardReadAt !== 0 && Date.now() - ownCardReadAt >= Math.max(1, Math.floor(config.cardTtlMs / 4));
        if (foreign !== undefined && stale !== true && callerUrl === ownCardUrl)
            throw new Error(foreign);
        return signOriginClaim(target, { caller: config.team, callerUrl, privateKey: nodePrivateKey, unbound: config.originClaimUnboundWindow === true, now: Date.now() });
    }
    /**
     * The self-read verdict for our own callerUrl (#1214): a message once a fetch found some OTHER
     * node's card there, undefined while unknown or when the card is ours. Set by readOwnPublishedCard().
     * It says nothing about an address set since.
     */
    let foreignCard;
    /** When the last completed read finished; 0 means none yet. A verdict older than cardTtl/4 counts as unknown. */
    let ownCardReadAt = 0;
    let ownCardReadInFlight;
    function foreignCardAtOwnUrl() {
        return foreignCard?.at === ownCardUrl ? foreignCard.message : undefined;
    }
    /**
     * #1214 review round 3: the door the operator uses to CONFIRM a fix must not answer with a
     * cached verdict, or the refusal outlives the fix indefinitely (the cardTtl/4 cache can keep a
     * stale foreign verdict alive for up to 12h, and nothing else ever refreshes it). The doctor
     * read therefore ignores freshness; a refused verdict still de-duplicates through the in-flight
     * promise, so concurrent doctor calls share one read.
     */
    async function readOwnCardNow(signal) {
        if (ownCardReadInFlight !== undefined)
            return ownCardReadInFlight;
        ownCardReadInFlight = readOwnPublishedCard(signal).finally(() => { ownCardReadInFlight = undefined; });
        return ownCardReadInFlight;
    }
    /**
     * Read the card the outside world gets at ownCardUrl and compare its public key with the key this
     * host signs with. A mismatch means every origin-claim we send is refused as bad-sig (the receiver
     * verifies with the fetched card's key), reported together with not-derivable under one error code.
     * Never throws: a failed read leaves the verdict unknown and signing continues as before.
     */
    async function readOwnPublishedCard(signal) {
        if (ownCardUrl === '')
            return;
        if (signal?.aborted === true)
            return;
        const at = ownCardUrl;
        try {
            const text = await cardServedAt(at, signal);
            const served = text === undefined ? undefined : verifyCard(JSON.parse(text), Date.now());
            if (served?.ok !== true) {
                foreignCard = undefined;
                return;
            }
            const ours = encodePublicKey(createPublicKey(nodePrivateKey));
            foreignCard = served.card.publicKey === ours ? undefined : { at, message: originClaimForeignCard(at, served.card.session) };
        }
        catch {
            foreignCard = undefined;
        }
        finally {
            ownCardReadAt = Date.now();
        }
    }
    /** What other hosts got at `ownCardUrl` when it was last read, if not a card. */
    let ownAddressShut;
    /**
     * Read the card another host gets at `at`, this host's own address. An answer that is none is kept: a login in front of
     * DSH shows there, and nowhere else on this host. No answer at all says nothing: some networks do not lead a host back
     * to itself.
     * @returns the text; undefined when the answer was a refusal. Throws when there was no answer.
     */
    async function cardServedAt(at, signal) {
        const base = new URL(at);
        base.pathname = `${base.pathname.replace(/\/+$/, '')}/.well-known/agent-card.json`;
        base.search = '';
        base.hash = '';
        // #1214 review: through the host's own door (fetchImpl), never the global fetch. A global call
        // here is invisible to config.isolated, outlives disposal, and is counted by anything that
        // stubs global fetch — tests/wire/apply.spec.ts counts every fetch a directory sweep makes.
        const timeout = AbortSignal.timeout(5_000);
        const response = await fetchImpl(base.toString(), { method: 'GET', headers: {}, signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) });
        const text = await response.text();
        const shut = response.ok ? undefined : { url: at, ...shutBy(base.toString(), response.status, response.headers?.get('location')) };
        if (shut !== undefined && shut.status !== ownAddressShut?.status)
            logger.warn(`a2a: other hosts are turned away at ${at}, the address this host gives them (HTTP ${String(shut.status)}${shut.moved !== undefined ? `, leading on to ${shut.moved}` : isLoginAnswer(shut) ? ', as a login in front of DSH answers' : ''}); a2a-net doctor says what to do`);
        ownAddressShut = shut;
        return response.ok ? text : undefined;
    }
    /** Whether other hosts still get the card there: once a minute, and before the doctor reports. */
    const readOwnAddress = async () => { if (ownCardUrl !== '')
        await cardServedAt(ownCardUrl, AbortSignal.timeout(2_000)).catch(() => undefined); };
    /** Local card URLs this host recognizes when judging a specific peer (default + that peer's mapping only). */
    function ownClaimUrlsFor(peerUrl) {
        return ownClaimUrlsForPeer(peerUrl, originClaimByPeer.rules, ownCardUrl);
    }
    const client = new A2aClient({
        apiKey: config.apiKey,
        apiKeyFor: url => outboundKeyFor(url, linkKeyMap, config.apiKey),
        sessionId: session,
        cardCaller: config.team,
        budgetMs: config.directSyncBudgetMs,
        // gh#9+gh#10 OriginClaim (docs/protocol/delivery-origin-auth.md): every
        // peer request carries a verifiable origin bound to its target, signed
        // with the node card key (single identity anchor). Until the server
        // settles the URL is unknown; receivers read that as an absent claim.
        originClaim: originClaimHeaders,
        // #1477 3b-3b-ii-c: a direct request for a host this host's owner granted a relay for goes through that relay.
        relayFor: baseUrl => relayRouteFor(baseUrl, { grants: relayHopGrants, paired: pairedPeersBook }, Date.now()),
        schedule,
        fetch: fetchImpl,
    });
    // Persisted join intent: a join is a user gesture over a durable session,
    // but the node it mounts dies with the session's Agent — page reloads and
    // host restarts silently dropped every join. The store remounts the node
    // whenever the Agent comes back, until the user leaves.
    const joinedSessions = new JoinedSessions(join(home, 'a2a', 'joined.json'));
    // #1408: a corrupt store reads as no joins at all (its contract); say so once at boot instead of dropping every seat
    // from the network in silence, and hold the canvas member prune for this process (see pruneCanvasMemberships).
    let joinedCorruptHold = joinedSessions.isCorrupt();
    if (joinedCorruptHold)
        logger.warn('a2a: joined.json could not be read as a join document; every join intent reads as empty until seats re-join (the unreadable bytes are kept beside it as joined.json.corrupt-*). Canvas member pruning is held for this run.');
    // gh#34 owner panel hot-apply state: ownerTeamScope is read at call time, so the panel's write applies WITHOUT a restart;
    // announce is boot-time publishing (restart pending flag for the UI).
    let ownerSeatNames = loadSeatNames(config.seatNames ?? {}, reason => logger.warn(reason));
    ctx.tools.guard(exec => isDeskSessionId(String(exec.agent?.id ?? '')) ? 'desk sessions may not call any tool' : undefined);
    ctx.tools.guard(exec => exec.name.startsWith('a2a_') && exec.arguments !== null && typeof exec.arguments === 'object' && (Object.hasOwn(exec.arguments, 'seatName') || Object.hasOwn(exec.arguments, 'seatNames')) ? 'seatName is human-owned; use the workbench owner settings, not model tools' : undefined);
    // Truthiness matches the original read site: literal compositions without the schema default carry undefined,
    // which reads as the OPEN plane — `!== false` would silently scope them.
    // Owner ruling 2026-11-18 (simplify D3) & #282 T1/T4: one `teamScope` switch and one runtime boolean (`ownerTeamScope`).
    // #282 T1: the deprecated per-half keys are gone — a config that still carries them is told so, and they are ignored.
    const legacyScopeKeys = legacyTeamScopeKeys(config);
    if (legacyScopeKeys.length > 0)
        logger.warn(`a2a: ${legacyScopeKeys.join(' / ')} are no longer supported (removed #282 T1); they are ignored — set teamScope (one switch for routing and information)`);
    let ownerTeamScope = config.teamScope === true;
    let ownerAnnounceRestartPending = false;
    for (const line of retiredRosterWarnings(config, join(home, 'a2a', 'teams.json')))
        logger.warn(line);
    // gh#45 CLI 户口: deposited CLI identities (one key, multiple registrations,
    // ≤4h online by owner ruling — expiry auto-deregisters).
    const cliDeposits = new CliDepositStore(join(home, 'a2a', 'cli-deposits.json'));
    // S4 audit ring, hoisted beside the stores: the boot-settlement prune runs
    // before the tools section initializes, and it records archive-prune events.
    const teamAuditRing = [];
    const recordTeamAudit = (action, team, id, ok, reason) => {
        teamAuditRing.push({ at: Date.now(), action, team, id, ok, ...(reason !== undefined ? { reason } : {}) });
        if (teamAuditRing.length > 32)
            teamAuditRing.splice(0, teamAuditRing.length - 32);
    };
    /**
     * Recent routing activity for the network panel: a bounded ring of the
     * latest inbound and outbound route outcomes, newest last. The state route
     * serves a copy; the panel derives unread badges from new entries.
     */
    const ACTIVITY_CAP = 20;
    const recentActivity = [];
    /**
     * In-flight outbound routes: a route registers on dial and unregisters on
     * settlement, so the panel can show collaboration in progress ("who is
     * waiting on whom") — the state route serves a snapshot.
     */
    const inFlightRoutes = new Map();
    let inFlightSeq = 0;
    const beginRoute = (team, peer) => {
        const id = ++inFlightSeq;
        inFlightRoutes.set(id, { id, team, peer, startedAt: Date.now() });
        return id;
    };
    const endRoute = (id) => { inFlightRoutes.delete(id); };
    const recordActivity = (dir, team, peer, ok) => {
        recentActivity.push({ ts: Date.now(), dir, team, peer, ok });
        if (recentActivity.length > ACTIVITY_CAP)
            recentActivity.splice(0, recentActivity.length - ACTIVITY_CAP);
    };
    /**
     * This host's primary LAN IPv4 (RFC1918 > other external IPv4 > CGNAT), computed once:
     * a node fact the card and state route publish so peers and operators can
     * tell machines apart in a same-team fleet. Empty when no external address
     * exists (loopback-only deployments).
     */
    const lanIp = selectLanIPv4(networkInterfaces());
    /** The harness the sessions here run in. A standalone node (`a2a-net serve`) has no sessions and no harness. */
    const ownHarness = () => ctx.get('agents') === undefined ? 'a2a-net' : 'dsh';
    // Canvas teams: user-composed multi-member routing groups. A session node
    // may sit in many teams; routing to <team>/canvas/<name> resolves the
    // first live member or wakes the first cold one (member order = priority).
    const pairedPeersPath = join(home, 'a2a', 'paired-peers.json');
    const pairedPeersBook = new PairedPeers(pairedPeersPath);
    const verifiedUnadmitted = new VerifiedUnadmittedRing();
    const canvasStore = new CanvasStore(join(home, 'a2a', 'canvas.json'), {
        legacyBareMembers: config.canvasLegacyBareMembers !== false,
        ownPublicKey: encodePublicKey(createPublicKey(nodePrivateKey)),
        isPairActive: pairId => pairedPeersBook.isActive(pairId),
    });
    // #91 file channel: the sender host's blob store (docs/design/file-channel.md).
    const blobStore = new BlobStore(join(home, 'a2a'));
    // #697 review: the origin and key each superagent-intake caller was admitted under, for the rechecks.
    const intakeOrigins = new IntakeOrigins(join(home, 'a2a', 'superagent-intake.json'));
    // Inbound session deliveries' text (market request 2026-11-14): a2a_task_read and the idle redelivery read it.
    const taskBodies = new TaskBodies(join(home, 'a2a', 'task-bodies.json'));
    // What members of teams here sent to members on other hosts, for the owner's page of a team.
    const farWords = new FarWords(join(home, 'a2a', 'team-talk.json'), message => { logger.warn(message); });
    // What the owner said to some of a team by name.
    const saidBook = new SaidBook(join(home, 'a2a', 'team-say.json'), message => { logger.warn(message); });
    ctx.effect(() => {
        const timer = setInterval(() => { farWords.tidy(); saidBook.tidy(); }, 3_600_000);
        timer.unref?.();
        return () => { clearInterval(timer); };
    }, 'a2a: words for other hosts');
    // Spatial presentation state for the full-page stage (contract v2).
    const layoutStore = new LayoutStore(join(home, 'a2a', 'canvas-layout.json'));
    // The async-task ledger: every route that leaves a task owed a receipt is
    // queryable here, and the correlating `[A2A receipt] task <id>` message
    // resolves it — the caller-side half of the receipt contract, persisted so
    // a restart does not orphan the reconciliation.
    const nudgeObservations = new NudgeObservability(message => logger.warn(message));
    const taskLedger = new TaskLedger(join(home, 'a2a', 'tasks.json'), { staleTtlMs: config.taskStaleTtlMs, warn: message => logger.warn(message) });
    const enforceBlockers = taskLedger.settlementEnforceBlockers();
    const enforceRefused = config.settlementAuth === 'enforce' && enforceBlockers.length > 0 ? { reason: 'legacy forwarded canvas debts lack receiver facts', blockers: enforceBlockers } : undefined;
    if (enforceRefused !== undefined) {
        logger.error('settlementAuth enforce refused; running observe (#125/#275): %s', JSON.stringify(enforceRefused));
        Object.defineProperty(config, 'settlementAuth', { value: 'observe', enumerable: true, writable: true, configurable: true }); /* keep the live getters: never spread config */
    }
    // Unjoined-node reporting ingress (design: docs/design/unjoined-report-ingress.md):
    // a one-way signal channel for sessions with no network membership — a
    // fallen-off or never-joined session reports "I exist / I have a task"
    // here. It grants no presence: reports land in a bounded ring the state
    // route serves, never in any routable surface.
    const reportRing = [];
    // Quick-dispatch face (0.6.9): the workbench POSTs /__dsh_a2a/dispatch as a
    // human gesture; the window keeps a runaway page (or a stuck autorefresh)
    // from flooding the mesh. Keyed by client address, mirror of reportLastAt.
    const dispatchLastAt = new Map();
    /**
     * #114 S4: the judge of one settler against each correlated row's
     * authorization chain (design §4.2). `observe` records what enforce would
     * refuse and settles as before; `enforce` keeps a refused row owed. No
     * settler (a path that knows none), or settlementAuth off, judges nothing.
     */
    function settlementJudgeFor(settler, parsedForJudge, alwaysEnforce = false) {
        return settler === undefined || (config.settlementAuth === 'off' && !alwaysEnforce) ? undefined : {
            enforce: alwaysEnforce || config.settlementAuth === 'enforce',
            settler: { caller: settler.caller, proof: settler.proof, ingress: settler.ingress },
            check: (row, echo) => judgeSettlement(row, settler, {
                hostLabel: session,
                membersOf: (team) => {
                    const name = parseCanvasTeamName(team);
                    if (name === undefined)
                        return undefined;
                    // Canvas members by session id and by handle, as the faces store them.
                    return canvasStore.membersOf(name).flatMap(m => {
                        const qualified = splitQualifiedMember(m);
                        if (qualified) {
                            const local = localHandleResolver()(m);
                            return local !== undefined || settler.claimKey === canvasStore.ownerKeyOf(m) ? [m, qualified.handle] : [m];
                        }
                        return m.includes('/') ? [m] : [m, `${config.team}/${id8(m)}`];
                    });
                },
                ...(parsedForJudge?.envelope?.onBehalfOf !== undefined ? { onBehalfOf: parsedForJudge.envelope.onBehalfOf } : {}),
                echo,
            }),
        };
    }
    /**
     * Settle one message through the ledger and announce what it correlated
     * on `a2a/receipt-resolved` — the seam peer plugins
     * consume to settle their outstanding async submissions. Fence honesty:
     * the try/catch contains SYNCHRONOUS listener throws (cordis dispatch is
     * synchronous, so a throw lands here and the routing path survives); an
     * ASYNC listener that rejects escapes as an unhandled rejection and is
     * the consumer's own discipline — keep seam listeners synchronous.
     * @param message - the inbound or relayed message text.
     */
    const forwardingBirths = new ForwardBirths();
    async function waitForForwardBirth(message) {
        const receipt = parseReceipt(message);
        if (receipt !== null)
            await forwardingBirths.wait(receipt.taskId);
    }
    function settleAndAnnounce(message, settler, to) {
        return settleWithVerdict(message, settler, to).refusal;
    }
    /**
     * #881 v2 B2: settle a receipt and say what the ledger did with it, as a positive verdict a mailbox row can carry:
     * `settled` only when this receipt resolved an owed row, `held` only when an interim one marked it. Silence is never
     * a verdict: a receipt that settled nothing it may (another identity's row, a task not owed here, an echo) is `none`.
     * `taken`: it ended or marked the owed row all the same, as under observe a settler's does whom the judge does not accept.
     * @param to - whom the receipt is for: what a CLI here answers to a message that no receipt was owed for stands beside that message.
     */
    function settleWithVerdict(message, settler, to) {
        const parsedForJudge = parseReceipt(message);
        if (to !== undefined && parsedForJudge !== null && !holdsRow(parsedForJudge.envelope) && (settler?.proof === 'cli-identity' || settler?.proof === 'in-process'))
            cliDeposits.answered(settler.caller, parsedForJudge.taskId, to, parsedForJudge.summary);
        const far = parsedForJudge === null || holdsRow(parsedForJudge.envelope) ? undefined : farWords.get(parsedForJudge.taskId);
        if (far !== undefined && parsedForJudge !== null && settlementJudgeFor(settler, parsedForJudge, true)?.check({ team: far.to, peer: far.peer, direction: 'outbound', ...(far.peerKey !== undefined ? { peerKey: far.peerKey } : {}), ...(far.peerHost !== undefined ? { peerHost: far.peerHost } : {}) }, false).ok === true)
            farWords.answered(far.task, parsedForJudge.summary);
        const judge = settlementJudgeFor(settler, parsedForJudge);
        // W7 slice-2 hook 3: a receipt that correlates an id THIS node's
        // idempotency ledger claimed records the receipt's human line as that
        // key's outcome. Parsed DIRECTLY off the receipt codec — a claimed key
        // usually is NOT in the owed book (the claim lives on the receiving
        // side, the owed book on the dispatcher side), so the ledger's own
        // correlation would never reach it. `summary` is the one-line text;
        // the envelope's controlled-vocabulary outcome is never a product and
        // must not be recorded as one. First-write wins inside the store, so a
        // late receipt never overwrites a precise sync-hook record.
        const parsed = parsedForJudge;
        // A header that names an owed row and comes back unresolved was refused
        // (enforce): that is the verdict — the echo fallback must not judge the
        // same message a second time.
        const owedRow = parsed !== null && parsed.taskId !== '' ? taskLedger.find(parsed.taskId) : undefined;
        // p1-mailbox-owes (S33, a): a row owed by a CLI identity on this host (the inbound row an owing deposit keeps, or a
        // same-host caller's local row) is answered by that identity alone — keyed on the row, so it holds after the deposit
        // lapses too. A receipt header from anyone else names it without touching it: no settlement, no echo, no outcome.
        if (owedRow !== undefined && (owedRow.direction === 'inbound' || owedRow.peer === 'local') && CLI_HANDLE_RE.test(owedRow.team) && settler?.caller !== owedRow.team)
            return { settlement: 'none', reason: 'not-payer' };
        const owedByHeader = owedRow !== undefined;
        // #139 (design §4.4): an enforce refusal of the row the header names is
        // told to the sender on the wire response, not only in /state.
        // #884 review B1: the judge's word on the owed row, in every mode (the ledger records it, but only enforce acts on it).
        const rowVerdict = judge !== undefined && owedRow !== undefined ? judge.check(owedRow, false) : undefined;
        const headerVerdict = judge?.enforce === true ? rowVerdict : undefined;
        // Capture authority while the owed row is still present; successful resolve archives it.
        const outcomeAllowed = judge?.enforce !== true || (owedRow !== undefined && headerVerdict?.ok === true);
        const resolved = taskLedger.resolveFromMessage(message, judge);
        // An acknowledgement marks the owed row and settles nothing: no waiter is answered, no outcome is recorded, and the
        // settlement seam is not told (its consumers treat a resolution as the end of the task).
        if (holdsRow(parsed?.envelope)) {
            if (resolved?.acknowledged === true)
                logger.info(`a2a: task ${resolved.taskId} ${parsed?.envelope?.disposition === 'attention' ? 'has a question from' : 'acknowledged by'} its target; it stays owed until the result`);
            // #884 review B1: an interim receipt is held only for a row owed here, by a settler the judge accepts. An off-chain
            // one is refused under enforce (and the sender is told), and under observe marks the row but is no verdict.
            if (owedRow === undefined)
                return { settlement: 'none', reason: 'not-owed' };
            if (rowVerdict !== undefined && !rowVerdict.ok)
                return judge.enforce ? { settlement: 'refused', reason: rowVerdict.reason, refusal: { status: 'refused', reason: rowVerdict.reason, task_id: parsed.taskId } } : { settlement: 'none', reason: rowVerdict.reason, taken: true };
            return resolved?.acknowledged === true ? { settlement: 'held', taken: true } : { settlement: 'none', reason: 'not-resolved' };
        }
        if (resolved !== undefined)
            pruneReceiptWaiters();
        if (parsed !== null && parsed.taskId !== '') {
            const line = parsed.summary.trim();
            // #114 S4 (design §4.2.2): under enforce, the receipt hook writes the
            // outcome a /a2a/query answers only for a row THIS ledger owes and
            // whose settler is on the chain — anyone sending a receipt line could
            // otherwise rewrite another caller's answer.
            if (line !== '' && outcomeAllowed) {
                idempotencyStore.recordOutcome(parsed.taskId, { status: 'completed', reply: line.slice(0, SUMMARY_CAP) });
            }
        }
        if (resolved === undefined && owedByHeader) {
            return headerVerdict !== undefined && !headerVerdict.ok ? { settlement: 'refused', reason: headerVerdict.reason, refusal: { status: 'refused', reason: headerVerdict.reason, task_id: parsed.taskId } } : { settlement: 'none', reason: 'not-resolved' };
        }
        if (resolved === undefined) {
            // F5 (settlement integrity): the formal envelope missed — an inbound
            // message that still echoes a pending task id means the peer
            // demonstrably responded to it, which settles the debt even when the
            // receipt formality never rode the reply.
            // #125 (owner data 2026-11-03: two production rows settled by a relay and by another task's receipt):
            // an echo is weak evidence, so under observe it is judged as enforce — only an on-chain settler's echo
            // settles. Formal receipt headers keep observing; settlementAuth 'off' still judges nothing.
            const echoed = taskLedger.resolveEcho(message, judge !== undefined && !judge.enforce ? { ...judge, enforce: true } : judge);
            if (echoed.length > 0) {
                pruneReceiptWaiters();
                logger.info(`a2a: ${String(echoed.length)} pending task(s) settled by content echo (${echoed.join(', ')})`);
            }
            // An echo settles weakly and a receipt for a task not owed here settles nothing: neither is a verdict on this receipt.
            return { settlement: 'none', reason: 'not-owed' };
        }
        try {
            ctx.emit('a2a/receipt-resolved', resolved);
        }
        catch (error) {
            logger.warn(`a2a: receipt-resolved listener rejected: ${String(error)}`);
        }
        // #884 review B2: resolved without an owed row means a late answer to a row already archived (abandoned, cancelled, or
        // settled by another receipt): it settled nothing, so it is never a positive verdict. A dead-lettered row is still owed
        // (the sweep only flips its status): its revival is `late` too, and is judged like any owed row below (#884 review B3).
        if (!owedByHeader) {
            const ended = taskLedger.archive().find(r => r.taskId === resolved.taskId)?.endedBy;
            return ended === 'cancelled' || ended === 'abandoned' ? { settlement: 'refused', reason: 'task-ended' } : { settlement: 'none', reason: ended === 'receipt' ? 'already-settled' : 'not-owed' };
        }
        // Under observe the ledger still settles an off-chain settler's receipt (and records it as would-refuse): that is not a
        // positive verdict the team may take as an answer.
        return offChainSettled(resolved.taskId) ? { settlement: 'none', reason: 'settler-off-chain', taken: true } : { settlement: 'settled', taken: true };
    }
    /** #881 v2 B2: whether the row a receipt just settled was settled by an off-chain settler (recorded by the judge). */
    function offChainSettled(taskId) {
        return taskLedger.archive().find(r => r.taskId === taskId)?.settledBy?.chain_role === 'off-chain';
    }
    /**
     * gh#141: a receipt this node sent across hosts pays its own debt — the
     * inbound row the answered delivery was born with (F2'). The same-host
     * path settles in settleAndAnnounce, as the receipt lands in-process; a
     * receipt that leaves over the wire never passed this ledger, so the row
     * stayed owed (and kept the async nudge armed) until its dead TTL. Only
     * an inbound row whose receipt target is the team the receipt reached
     * settles, and only for an on-chain payer, whatever settlementAuth says:
     * this path is new, so "observe settles as before" has no before to keep
     * (review of PR #149 P2-1) — another session on this host never pays a
     * row it was not delivered. A settled row records the receipt's line as
     * its claimed key's outcome, as the in-process path does (hook 3).
     * @param message - the receipt text as delivered.
     * @param creditor - the team the receipt was delivered to.
     * @param payer - who sent it on this host.
     */
    function settleOwnInbound(message, creditor, payer) {
        const parsed = parseReceipt(message);
        if (parsed === null || parsed.taskId === '')
            return true;
        try {
            const settled = taskLedger.resolveFromMessage(message, settlementJudgeFor(payer, parsed, true), row => row.direction === 'inbound' && row.peer === `local:${creditor}`);
            // An acknowledgement only marks the row it was born with (it stays owed until the result).
            if (settled?.acknowledged === true)
                return true;
            const line = parsed.summary.trim();
            if (settled !== undefined)
                pruneReceiptWaiters();
            if (settled !== undefined && line !== '')
                idempotencyStore.recordOutcome(parsed.taskId, { status: 'completed', reply: line.slice(0, SUMMARY_CAP) });
            return true;
        }
        catch {
            logger.warn('a2a: own inbound settlement commit failed; task remains owed');
            return false;
        }
    }
    /**
     * #1477: a result that comes back through a relay settles its row and reaches nobody by that, so whoever asked is told
     * here, where a receipt sent straight would arrive and in the same words: in the team tab the request was sent from, in a
     * CLI's mailbox, which keeps it while the CLI is offline, or in the session, woken when it sleeps.
     * @param row - the task's row, as it was before the result ended it.
     * @param key - the key the result verified under.
     * @param text - the receipt text.
     */
    function tellAsker(row, key, text) {
        // A session is found by its own handle, also when it had not joined and wrote under the host's name.
        const asker = (row.sender?.kind === 'host' ? row.sender.face : undefined) ?? row.sender?.id ?? '';
        if (sidebarSends.take(asker, text, row.team, true))
            return;
        const transportId = receiptTransportId(row.taskId, asker, text);
        const words = `[A2A direct] (task ${transportId}) 已验证来源 ${originOf(row.peer)} ${sanitizeFromClause(row.team)} (routed to ${asker}) sent:\n\n${text}`;
        if (cliDeposits.heldKey(asker) !== undefined) {
            const thread = { taskId: transportId, receiptFor: row.taskId, proof: 'origin-claim', settlement: 'settled', ...(row.contextId !== undefined ? { contextId: row.contextId } : {}) };
            for (const gone of cliDeposits.mail(asker, row.team, words, undefined, thread))
                if (gone.task_id !== undefined)
                    taskLedger.evictInbound(gone.task_id, taskLedger.find(gone.task_id)?.team ?? asker);
            return;
        }
        // Only this host's own sessions count, as for a receipt sent straight: another host's card may list the same handle.
        const archived = archivedSessionFilter();
        const id = [...new Set([...joinedSessions.list(), ...sessionNodes.keys()])].find(own => `${config.team}/${id8(own)}` === asker && archived?.(own) !== true && memberAcceptState(own) !== false);
        if (id === undefined) {
            logger.warn(`a2a: nobody was told the result of task ${row.taskId}: ${asker} is archived, has left the network or takes no work`);
            return;
        }
        try {
            const agent = deliverableNode(id);
            if (agent === undefined)
                keepFor(id, words);
            else
                followupRelay(agent, words, row.team, undefined, transportId, key, false);
        }
        catch (error) {
            logger.warn(`a2a: ${id8(id)} was not told the result of task ${row.taskId}: ${String(error)}`);
        }
    }
    // Server-side idempotency keys (work-order P3): a caller-born task id
    // executes at most once inside the 24h window — same-key replays answer
    // refused-but-idempotent, same-key different-payload answers conflict.
    const idempotencyStore = new IdempotencyStore(join(home, 'a2a', 'idempotency.json'));
    const requestRecovery = new RequestRecoveryRuntime({ key: nodePrivateKey, home: () => originOf(ownCardUrl), ledger: taskLedger, idempotency: idempotencyStore,
        store: new RequestRecoveryStore(join(home, 'a2a', 'request-recovery.json')),
        peer: async (url) => { const card = await fetchPeerCard(url); if (card)
            cardCache.set(url, { at: Date.now(), card }); return card; }, linked: (url, key) => intakeHostLinked(url, key) && !relayedOnly(url, key),
        cli: (url, caller) => client.fetchCard(url + '/a2a/cli/' + encodeURIComponent(caller)),
        localCli: caller => { const row = cliDeposits.get(caller); if (!row)
            return undefined; try {
            const v = verifyCard(JSON.parse(row.cardJson), Date.now());
            return v.ok ? v.card : undefined;
        }
        catch {
            return undefined;
        } },
        target: team => resolveAgentForTeam(team), awaken: id => awaken(id, 10_000),
        targetValid: (agent, team) => sessionTeamOf(agent) === team && joinedSessions.has(String(agent.id)) && archivedSessionFilter()?.(String(agent.id)) !== true && superagentRouterRefusal(undefined, String(agent.id)) === undefined,
        post: async (url, path, body) => { const target = url + path, text = JSON.stringify(body), key = outboundKeyFor(url, linkKeyMap, config.apiKey); const res = await peerFetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}), ...originClaimHeaders({ url: target, method: 'POST', body: text }) }, body: text, signal: AbortSignal.timeout(15000) }); if (!res.ok) {
            void res.body?.cancel().catch(() => { });
            throw Error('recovery peer refused HTTP ' + res.status);
        } return await res.json(); },
    });
    // What a person sent from a page (a session's team tab, the workbench), and what came back for it.
    const sidebarSends = new SidebarSends(join(home, 'a2a', 'sidebar-sends.json'));
    const rowOf = (taskId) => taskLedger.find(taskId) ?? taskLedger.archive().find(row => row.taskId === taskId);
    /** Who has such work: the ledger says while it keeps the row, then the page's own book, which was told whenever a word came. */
    function holderOf(work) {
        const row = rowOf(work.taskId);
        return row === undefined ? work.to ?? work.address : activeDelegationHolder(row).holder;
    }
    /** An answer given on this host to work a person sent from a page: the ledger takes it as any receipt, the page shows it, and no session hears of it. False when it answers no such work. */
    function toPage(to, text, from) {
        const work = sidebarSends.find(to, text);
        if (work === undefined)
            return false;
        return sidebarSends.take(to, text, from, settleAndAnnounce(text, { caller: from, proof: 'in-process', ingress: 'local' }) === undefined, holderOf(work));
    }
    /**
     * The same for one that came over the wire and was put to the ledger there. It counts when the ledger took it or, with nothing owed for that work any
     * more, when it is from the one who has it: a command-line client, which its key or the host registered as its home proves, anybody else by the work's row.
     */
    function toPageFromWire(to, text, settler, { refusal, taken }) {
        const work = sidebarSends.find(to, text);
        if (work === undefined)
            return false;
        const row = rowOf(work.taskId), holder = holderOf(work);
        // Which session got what went to a team of another host, or to that host itself, is known there alone: any of its sessions counts.
        const someoneThere = row?.deliveredTo === undefined && /\/canvas\/|^[^/]+$/.test(work.address) ? { deliveredTo: settler.caller } : {};
        const proved = settler.proof === 'cli-identity' || (settler.claimOrigin !== undefined && settler.claimOrigin === canvasStore.cliHomeOf(holder));
        const hasIt = CLI_HANDLE_RE.test(settler.caller) ? settler.caller === holder && proved
            : row !== undefined && settlementJudgeFor(settler, parseReceipt(text), true).check({ ...row, ...someoneThere }, false).ok;
        return sidebarSends.take(to, text, settler.caller, refusal === undefined && (taken === true || hasIt), holder);
    }
    const refuseIfFlooded = createFloodGuard(idempotencyStore, recordActivity);
    const ownTask = (taskId) => taskLedger.list().some(r => r.taskId === taskId) || taskLedger.archive().some(r => r.taskId === taskId);
    // Who is handing a task on just now, by task: refused, it comes back to them, so its place there is kept until it has arrived.
    const handedBy = new Map();
    const queueRows = () => taskLedger.list().map(row => handedBy.has(row.taskId) ? { ...row, handedBy: handedBy.get(row.taskId) } : row);
    const refuseIfQueueFull = createQueueGuard(queueRows, () => config.targetQueueCap, ownTask, idempotencyStore, recordActivity, id => reminderView(taskLedger.reminderState(id)), () => taskLedger.receiptCapacityAvailable(), () => taskLedger.receiptCapacityRefusal('no new work delivered; retained results require reconciliation'), team => takersOf(team));
    // Unmasked-identity suppression: gossip mirrors peer lists back and forth,
    // so a URL whose fetch just proved it serves this node — or an already
    // tracked node (an alias spelling) — keeps coming home as an inbound
    // referral; see src/self-suppress.ts for the shape of the fix.
    const selfReferrals = new SelfReferralFilter();
    // Session nodes: every joined top-level session is its own addressable
    // team (label `<session>-<agentId8>`, team `<team>/<agentId8>`). Joining
    // is a local fact: the entry dispatches `/a2a/direct` routes and rides
    // the announced card's unsigned sessionTeams listing.
    const sessionNodes = new Map();
    /**
     * #990: what was said to a session that sleeps, in order, until it is loaded. What a team sends again by itself (work
     * for a ticket, a reply, a card) is not kept here but refused, as for any session that is not loaded.
     */
    const kept = new KeptWords(join(home, 'a2a', 'kept-words.json'), message => { logger.warn(message); });
    /** Durable ids of owner sayings recalled while a session slept (no message text or hash), so repeats return `replayed: true`. */
    const keptRecalled = new SessionFile({
        path: join(home, 'a2a', 'kept-recalled.json'),
        what: 'recalled sayings of sleeping sessions',
        warn: message => { logger.warn(message); },
    });
    const KEPT_RECALLED_CAP = 200;
    /** Say what is kept for a session. Set where the deliveries are built, below: one mounted before that hears it then. */
    let sayKept = () => { };
    /** Late-bound handle to the teams registry: mountSessionNode runs before the registry's const initializes. */
    let teamsHandle;
    // Live top-level agents: the join surface's candidates and the cold-row
    // complement (apply scope — the direct-route wake below reads it too).
    const liveRoots = new Map();
    /** A session's name as the team shows it: `name (id8)`, so two members of one name can be told apart; undefined when it is neither loaded nor asleep. */
    const sessionLabel = (id) => {
        const agent = sessionNodes.get(id);
        const name = agent === undefined ? asleepOf(id)?.name : nodeMetadataOf(agent).name;
        return name === undefined ? undefined : `${name} (${id8(id)})`;
    };
    /**
     * The agent preset a live session runs (the preset registry's inspection of its exact revision), or ran when the host
     * unloaded it for being idle; undefined for any other session that is not loaded, or without a preset registry.
     */
    const sessionPresetOf = (id) => {
        const agent = liveRoots.get(id);
        if (agent === undefined)
            return asleepOf(id)?.preset;
        const presets = ctx.get('agentPresets');
        if (presets?.inspectCompositions === undefined)
            return undefined;
        try {
            return presets.inspectCompositions(agent.ctx)[0]?.id;
        }
        catch {
            return undefined;
        }
    };
    const toolSource = toolSourceOf(ctx, logger);
    /** The names of the tools a loaded session can call; undefined when the host cannot say. */
    const toolsOf = (agent) => {
        try {
            const own = agent.ctx, scope = scopeKeyOf(own);
            return scope === undefined ? undefined : toolNames(toolSource(own) ?? own?.tools, scope);
        }
        catch {
            return undefined;
        }
    };
    // Node identity N2+N3: a joined session that carries a node gets that node's layers on its own scope.
    const nodeBindings = new NodeBindings(join(home, 'a2a'));
    const nodeReviews = new NodeReviewQueue(join(home, 'a2a'));
    const nodeTaint = new SessionTaint(join(home, 'a2a'));
    // N4: a SUBAGENT's mark climbs to every ancestor it reports to (session.header: origin 'subagent' + parentSession). A
    // fork is not climbed: its source never sees the fork's text, and the fork's inherited log carries its own evidence.
    const markLineage = (agent, via) => {
        const seen = new Set();
        for (let a = agent; a !== undefined && !seen.has(String(a.id));) {
            seen.add(String(a.id));
            nodeTaint.mark(String(a.id), via);
            const header = a.session?.header;
            if (header?.origin !== 'subagent' || typeof header.parentSession !== 'string' || header.parentSession === '')
                return;
            const next = ctx.get('agents')?.get(header.parentSession);
            if (next === undefined) {
                nodeTaint.mark(header.parentSession, via);
                return;
            }
            a = next;
        }
    };
    const actionJournal = new ActionJournal({ dir: join(home, 'a2a', 'action-journal') });
    const sessionJournalChainOf = (agent, fallbackSession) => {
        const chain = [];
        const seen = new Set();
        let cur = agent;
        for (let depth = 0; cur !== undefined && depth < 8; depth++) {
            const id = typeof cur.id === 'string' && cur.id !== '' ? cur.id : undefined;
            if (id !== undefined && !seen.has(id)) {
                seen.add(id);
                chain.push(id);
            }
            const header = cur.session?.header;
            const parent = typeof header?.parentSession === 'string' && header.parentSession !== ''
                ? header.parentSession
                : typeof header?.forkedFrom === 'string' && header.forkedFrom !== ''
                    ? header.forkedFrom
                    : undefined;
            if (parent === undefined || seen.has(parent))
                break;
            seen.add(parent);
            chain.push(parent);
            cur = ctx.get('agents')?.get(parent);
        }
        if (chain.length === 0 && fallbackSession !== undefined && fallbackSession !== '')
            chain.push(fallbackSession);
        return chain;
    };
    ctx.on('tools/post-execute', (exec, result, next) => {
        const named = effectiveToolName(exec.name, exec.arguments);
        const errCode = !result.isError && result.value !== null && typeof result.value === 'object' ? result.value.code : undefined;
        const barrierUncertain = exec.name === 'a2a' && (errCode === 'journal-outcome-failed' || errCode === 'handler-error');
        const via = result.isError || barrierUncertain
            ? (/^a2a_(route|tasks|teams|status|probe|file_send|file_fetch|task_read)$/.test(named) ? `${named}:error` : barrierUncertain ? 'a2a:error' : '')
            : toolTaint(named, result.value);
        if (via !== '')
            markLineage(exec.agent, via);
        return next();
    });
    const nodeTasks = new NodeTasks(join(home, 'a2a'), { probe: githubProbe(), logger, onSettled: (node, p) => {
            // Those that run come first: one that sleeps may be loaded by the time it is asked awake.
            const text = settledReminder(p), reached = nodeBinder.remind(node, text);
            const asleep = nodeBindings.list().filter(row => row.node === node && asleepNow(row.session));
            for (const row of asleep)
                keepFor(row.session, reminderMessage(node, text));
            return reached + asleep.length;
        } });
    nodeTasks.schedule(ctx);
    const nodeBinder = createNodeBinder({ store: nodeStore, bindings: nodeBindings, logger, joined: id => joinedSessions.has(id), joinedList: () => joinedSessions.list(), archived: id => archivedSessionFilter()?.(id) === true, live: id => away(id) ? undefined : liveRoots.get(id), tasksText: node => nodeTasks.render(node), pendingReminders: (node, id) => { const owed = nodeTasks.takePending(node).map(settledReminder); if (!away(id))
            return owed; for (const text of owed)
            kept.keep(id, reminderMessage(node, text)); return []; }, selfUpdate: { store: nodeStore, queue: nodeReviews, taint: nodeTaint, events: agent => sessionEventsOf(agent), localSession: id => liveRoots.has(id) || joinedSessions.has(id), journal: actionJournal, sessionChain: (agent, session) => sessionJournalChainOf(agent, session) } });
    // No boot reconcile: a joined.json that failed to parse reads as empty, and ending every binding on that
    // reading would destroy them (the 3081 lesson). A stale row is harmless — mount checks joined itself.
    ctx.effect(() => joinedSessions.onChange(() => { nodeBinder.reconcile(); }), 'a2a: node bindings follow join');
    ctx.effect(() => () => { nodeBinder.disposeAll(); }, 'a2a: node mounts');
    const wakeFace = () => {
        const controller = ctx.get('sessionController');
        return typeof controller?.resolveAgent === 'function' ? controller : undefined;
    };
    const materialize = (id) => {
        const face = wakeFace();
        if (face === undefined)
            return undefined;
        // The successor face reports failure as a result value; re-throw it so
        // every caller's rejection policy (the route's error, the handover's)
        // keeps working unchanged. #756: a face can also throw before any promise
        // exists (an in-place reset's lifecycle guard does); that becomes a
        // rejection too, so it reaches the same policies instead of escaping a
        // timer callback and taking the host down.
        let resolving;
        try {
            resolving = face.resolveAgent(SessionId(id));
        }
        catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
        return resolving.then(result => {
            if (result.agent !== undefined)
                return result.agent;
            throw new Error(`materialize refused: ${result.error?.message ?? 'unknown session resolution failure'}`);
        });
    };
    // #990: single-session on-disk log lookup (mirrors scanSessionLogList's newest session.*.jsonl[.zstd] stat)
    // without scanning unrelated sessions on every wake admission check.
    const sessionLogOnDisk = (id) => {
        try {
            for (const sessionsRoot of sessionLogRoots()) {
                for (const bucket of readdirSync(sessionsRoot, { withFileTypes: true })) {
                    if (!bucket.isDirectory())
                        continue;
                    const dir = join(sessionsRoot, bucket.name, id);
                    if (!existsSync(dir))
                        continue;
                    const files = readdirSync(dir).filter(name => name.startsWith('session.') && (name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl')));
                    let newest;
                    for (const name of files) {
                        const path = join(dir, name), st = statSync(path);
                        if (newest === undefined || st.mtimeMs > newest.mtimeMs)
                            newest = { path, mtimeMs: st.mtimeMs, sizeBytes: st.size };
                    }
                    if (newest !== undefined)
                        return newest;
                }
            }
        }
        catch { /* unreadable dir: treat size as unknown so wake admission falls back safely */ }
        return undefined;
    };
    const sessionLogSizeBytes = (id) => sessionLogOnDisk(id)?.sizeBytes;
    const counted = new Map();
    let counting = Promise.resolve();
    /** What a session's log takes in the heap. One that was not counted as it is now is counted in the background, after those before it: until then nothing is known. */
    const sessionLogHeapBytes = (id) => {
        const newest = sessionLogOnDisk(id);
        if (newest === undefined)
            return undefined;
        const log = JSON.stringify(newest), known = counted.get(id);
        if (known?.log === log)
            return known.bytes;
        const now = { log, size: newest.sizeBytes, before: known?.bytes === undefined ? known?.before : known };
        counted.set(id, now);
        counting = counting.then(async () => {
            if (wakeCoordinator.disposed)
                return;
            now.bytes = await countLogHeapBytes(newest.path, estimateWakeHeapExpansionBytes(newest.sizeBytes));
            now.before = undefined;
            // It may be that something else held the file just then: whoever asks next has it counted again.
            if (now.bytes === undefined && counted.get(id) === now)
                counted.delete(id);
        });
        return undefined;
    };
    /** What loading each session takes of the memory this host has for that, for the owner's list: of one whose log is large, once it was counted. That grows with the log, which is counted anew only when it is larger by a quarter: a session at work writes all the time. */
    const wakes = () => {
        const MIB = 1024 * 1024, { memoryBudgetMiB: budget, heapSizeLimitMiB = Infinity } = wakeCoordinator.snapshot(), limit = Math.min(budget, heapSizeLimitMiB * WAKE_HEAP_HEADROOM_RATIO);
        return (id, size = 0) => {
            if (budget === 0 || estimateWakeHeapExpansionBytes(size) < limit * MIB / 2)
                return undefined;
            const last = counted.get(id), known = last?.bytes === undefined ? last?.before : last, grown = size / (known?.size || Infinity);
            // One that is being counted is waited for; until then the count before it stands.
            if (last === undefined || (last.bytes !== undefined && (grown < 1 || grown >= 1.25)))
                sessionLogHeapBytes(id);
            // A log that is smaller than it was is another one: the session was made empty in place.
            return known?.bytes === undefined || grown < 1 ? undefined : { takes: Math.round(known.bytes * grown / MIB), limit: Math.round(limit) };
        };
    };
    const readWakeMemorySample = () => {
        const defaultHeapLimit = getHeapStatistics().heap_size_limit;
        const custom = ctx.get('a2aWakeMemoryReader');
        if (typeof custom === 'function') {
            const value = custom();
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
                return {
                    rss: value,
                    heapUsed: Math.min(process.memoryUsage().heapUsed, value),
                    heapSizeLimit: defaultHeapLimit,
                };
            }
            if (value !== null && typeof value === 'object') {
                const rec = value;
                const mem = process.memoryUsage();
                const rss = typeof rec.rss === 'number' && Number.isFinite(rec.rss) && rec.rss >= 0 ? rec.rss : mem.rss;
                const heapUsed = typeof rec.heapUsed === 'number' && Number.isFinite(rec.heapUsed) && rec.heapUsed >= 0
                    ? rec.heapUsed
                    : Math.min(mem.heapUsed, rss);
                const heapSizeLimit = typeof rec.heapSizeLimit === 'number' && Number.isFinite(rec.heapSizeLimit) && rec.heapSizeLimit > 0
                    ? rec.heapSizeLimit
                    : defaultHeapLimit;
                const swapBytes = typeof rec.swapBytes === 'number' && Number.isSafeInteger(rec.swapBytes) && rec.swapBytes >= 0 ? rec.swapBytes : undefined;
                return { rss, heapUsed, heapSizeLimit, ...(swapBytes !== undefined ? { swapBytes } : {}) };
            }
        }
        const mem = process.memoryUsage();
        const swapBytes = readProcessSwapBytes();
        return { rss: mem.rss, heapUsed: mem.heapUsed, heapSizeLimit: defaultHeapLimit, ...(swapBytes !== undefined ? { swapBytes } : {}) };
    };
    const readWakeRssBytes = () => readWakeMemorySample().rss;
    const readWakeHeapStats = () => {
        const sample = readWakeMemorySample();
        return { heapUsed: sample.heapUsed, heapSizeLimit: sample.heapSizeLimit };
    };
    const wakeGuardConfig = () => ({
        excludeSessions: config.wakeExcludeSessions ?? [],
        maxConcurrent: config.wakeMaxConcurrent ?? 0,
        memoryBudgetMiB: config.wakeMemoryBudgetMiB ?? 0,
    });
    // Global wake coordinator (#990): per-id single-flight and a shared concurrency cap.
    const wakeCoordinator = new WakeCoordinator({
        config: wakeGuardConfig,
        readRssBytes: readWakeRssBytes,
        readSwapBytes: () => readWakeMemorySample().swapBytes,
        readHeapStats: readWakeHeapStats,
        readLogSizeBytes: sessionLogSizeBytes,
        readLogHeapBytes: sessionLogHeapBytes,
        startMaterialize: id => {
            const load = () => { const live = liveRoots.get(id); return live === undefined ? materialize(id) : Promise.resolve(live); };
            // One that a reset left so that nothing is said to it is made whole first, and hears what was kept for it.
            return resets?.shut(id) === true ? resets.whole(id).then(load).then(agent => { if (agent === undefined)
                throw new Error('the host has no way to load a session now'); sayKept(id); return agent; }) : load();
        },
        canStartQueued: id => archivedSessionFilter()?.(id) !== true,
        giveBack: share => giveBack(share),
    });
    /** About what the sessions took that went from memory since it was last given back, and when the last of them ended: also before a restart of this plugin. */
    const gone = goneFrom.get(ctx.fiber) ?? { bytes: 0, endedAt: 0 };
    goneFrom.set(ctx.fiber, gone);
    /** Counts these, which just ended, and what the host kept of others it only read: it lets go of that. */
    const went = (...ended) => {
        const loaded = (id) => !ended.includes(id) && (liveRoots.has(id) || wakeCoordinator.hasInFlight(id));
        for (const id of new Set([...ended, ...dropSessionsRead(ctx, loaded)]))
            gone.bytes += estimateWakeHeapExpansionBytes(sessionLogSizeBytes(id));
        if (ended.length > 0)
            gone.endedAt = Date.now();
    };
    /** Gives their memory back when it is likely to be this share of the heap in use: the host stands still for what stays. Says how much that was. */
    const giveBack = (share) => {
        went();
        const { heapUsed } = readWakeMemorySample();
        if (gone.bytes < heapUsed * share)
            return 0;
        // One that ended just now the host still holds, for what it does then: it counts on.
        if (Date.now() - gone.endedAt > IDLE_UNLOAD_SETTLE_MS / 2)
            gone.bytes = 0;
        const started = Date.now();
        const result = collectGarbage();
        const after = readWakeMemorySample().heapUsed;
        const ms = result?.durationMs ?? (Date.now() - started);
        if (result?.ok === false) {
            logger.warn(`a2a: heap gc failed (before=${(heapUsed / 1_048_576).toFixed(1)}MiB, ms=${String(ms)}): ${result.error}`);
            return 0;
        }
        logger.info(`a2a: heap gc before=${(heapUsed / 1_048_576).toFixed(1)}MiB after=${(after / 1_048_576).toFixed(1)}MiB ms=${String(ms)}`);
        return heapUsed - after;
    };
    ctx.effect(() => () => { wakeCoordinator.dispose(); }, 'a2a: wake coordinator');
    ctx.effect(() => {
        const sample = () => {
            try {
                const warning = heapPressureWarning(readWakeMemorySample());
                if (warning !== undefined)
                    logger.warn(warning);
            }
            catch { /* diagnostics must not affect host operation */ }
        };
        const timer = setInterval(sample, 5 * 60_000);
        timer.unref?.();
        return () => clearInterval(timer);
    }, 'a2a: periodic V8 heap pressure warning');
    // One the host is just loading itself is handed back at once, while its `agent/created` may still be with another listener:
    // whoever woke it has to find it here, or would wake it again, and again, and nothing else would get a turn.
    const materializeOnce = (id) => {
        if (isDeskSessionId(id))
            return undefined;
        // What it was woken for goes to it first; then its team may hold work for it, or for the next one when it could not be loaded.
        const over = () => { onceAfter(ctx, () => { superagentTeams?.resumeHeld(); }, 0); };
        const wake = wakeCoordinator.enqueue(id);
        return wake?.then(agent => { takeUp(agent); if (!early.has(wake))
            over(); return agent; }, (error) => { over(); throw error; });
    };
    /** Wakes that were over while the host was still loading the session: a card written then lacks the tools that come up last. The end of the wake in front sends it. */
    const early = new WeakSet();
    // #990: 30s-cached read-only session log size & RSS health snapshot (`statSync` metadata only, never reads log bodies).
    const readSessionLogHealth = createCachedSessionLogHealthReader(() => {
        const mem = process.memoryUsage();
        return evaluateSessionLogHealth({
            entries: scanSessionLogList(),
            isLoaded: id => sessionNodes.has(id) || liveRoots.has(id),
            isArchived: id => archivedSessionFilter()?.(id) === true,
            warnMiB: config.sessionLogWarnMiB ?? DEFAULT_SESSION_LOG_WARN_MIB,
            totalWarnMiB: config.sessionLogTotalWarnMiB ?? DEFAULT_SESSION_LOG_TOTAL_WARN_MIB,
            memoryUsage: { rss: readWakeRssBytes(), heapUsed: mem.heapUsed },
        });
    });
    const readSessionLogHealthReading = () => readSessionLogHealth().reading;
    // #1416: follow-ups a host exit left queued on an idle session, with no turn to take them.
    const parkedFollowups = new ParkedFollowups(() => config.parkedFollowupGraceMs);
    /**
     * Wake one cold joined session on demand — the route-triggered half:
     * the join consented to network reachability, so a route addressed to
     * its team pays the wake rather than failing.
     * @param team - the routed team name.
     * @param skipId - the dispatching session's id (issue #41): a canvas
     * team's cold tier skips the initiator — waking the author would loop the
     * dispatch home. Bare session-team matches ignore it (an exact team match
     * is the addressed target by definition).
     * @param failed - a canvas team's members this route could not load.
     * @returns the wake outcome: a flight, or the reason none was started.
     */
    /**
     * #1408: deterministically reconcile in-memory join intents and mounted session nodes
     * against `joined.json`.
     * - Valid disk snapshot: updates in-memory intents to the snapshot and unmounts any
     *   mounted `sessionNodes` no longer named on disk (reconciling reverse divergence at
     *   every join-reading seam, independent of request order).
     * - Absent or corrupt/unreadable file: preserves in-memory intents and mounted
     *   `sessionNodes` unchanged (for corrupt files, `joinedSessions.isCorrupt()` stays true
     *   and `pruneCanvasMemberships()` holds).
     */
    // Within one run of code the file is read once: the owner's list asks this again for each session, several times over.
    let joinedAsOnDisk;
    const syncJoinedFromDisk = () => {
        if (joinedAsOnDisk !== undefined)
            return joinedAsOnDisk;
        queueMicrotask(() => { joinedAsOnDisk = undefined; });
        const status = joinedAsOnDisk = joinedSessions.reload();
        if (status === 'valid') {
            for (const mountedId of [...sessionNodes.keys()]) {
                if (!joinedSessions.has(mountedId)) {
                    sessionNodes.delete(mountedId);
                    nodeBinder.suspend(mountedId);
                    logger.info(`a2a: joined.json no longer names ${id8(mountedId)}; unmounted its session node`);
                }
            }
        }
        return status;
    };
    /** Whether the team names a joined session of this host that is running but archived, its node still mounted or not. */
    const runsArchived = (team, skipId) => {
        const isArchived = archivedSessionFilter();
        if (isArchived === undefined)
            return false;
        const canvas = parseCanvasTeamName(team);
        const members = canvas === undefined ? [] : canvasLocalMembersOf(canvas, true);
        return [...new Set([...joinedSessions.list(), ...sessionNodes.keys()])].some(id => id !== skipId && isArchived(id)
            && (liveRoots.has(id) || sessionNodes.has(id)) && (`${config.team}/${id8(id)}` === team || members.includes(id)));
    };
    const wakeColdTeam = (team, skipId, failed = new Set()) => {
        // F7 / #1408: reconcile with joined.json up front so forward and reverse divergence
        // converge deterministically regardless of request order.
        syncJoinedFromDisk();
        const aliasId = joinedSessions.list().find(entry => notLoaded(entry) && `${config.team}/${id8(entry)}` === team);
        const isArchived = archivedSessionFilter();
        const canvas = aliasId === undefined ? parseCanvasTeamName(team) : undefined;
        let id = aliasId;
        if (id !== undefined) {
            if (isArchived?.(id) === true)
                return { kind: 'archived' };
            const admission = wakeCoordinator.check(id);
            if (!admission.allow) {
                wakeCoordinator.recordBlocked(id, admission);
                logger.warn(`a2a: route wake blocked for ${id8(id)} (${admission.reason}): ${admission.detail}`);
                return { kind: 'blocked', reason: admission.reason, detail: wakeRefusalText(admission.reason, admission.detail) };
            }
        }
        else {
            // Canvas teams wake the member that sleeps and stands first, as `canvasLiveAgent` reads the order; with none, their
            // first admissible cold joined member (skipping archived, initiator, and wake-blocked members).
            const cold = canvas === undefined
                ? []
                : canvasLocalMembersOf(canvas, true).filter(memberId => memberId !== skipId && !failed.has(memberId) && joinedSessions.has(memberId) && notLoaded(memberId) && isArchived?.(memberId) !== true);
            const asleep = cold.find(wokenInPlace);
            const candidates = asleep === undefined ? cold : [asleep];
            if (candidates.length === 0)
                return runsArchived(team, skipId) ? { kind: 'archived' } : { kind: 'no-match' };
            let firstBlocked;
            for (const candidate of candidates) {
                const admission = wakeCoordinator.check(candidate);
                if (admission.allow) {
                    id = candidate;
                    break;
                }
                firstBlocked ??= { id: candidate, admission };
            }
            if (id === undefined) {
                if (firstBlocked !== undefined) {
                    wakeCoordinator.recordBlocked(firstBlocked.id, firstBlocked.admission);
                    logger.warn(`a2a: route wake blocked for ${id8(firstBlocked.id)} (${firstBlocked.admission.reason}): ${firstBlocked.admission.detail}`);
                    return { kind: 'blocked', reason: firstBlocked.admission.reason, detail: wakeRefusalText(firstBlocked.admission.reason, firstBlocked.admission.detail) };
                }
                return runsArchived(team, skipId) ? { kind: 'archived' } : { kind: 'no-match' };
            }
        }
        const flight = materializeOnce(id);
        if (flight === undefined)
            return { kind: 'no-face' };
        if (canvas === undefined)
            return { kind: 'flight', flight };
        // One that cannot be loaded is passed over: the members after it are read as if it were not on the canvas.
        const passed = new Set([...failed, id]);
        return { kind: 'flight', flight: flight.catch((error) => {
                const live = canvasLiveAgent(canvas, skipId, passed);
                if (live !== undefined)
                    return live;
                const next = wakeColdTeam(team, skipId, passed);
                if (next.kind !== 'flight')
                    throw error;
                return next.flight;
            }) };
    };
    /** Route-error text for a team with no live node and no wakeable cold match. */
    const noColdMatchText = (team) => `No live DSH session node accepts team "${team}" and no cold joined session matches it.`;
    /** Route-error text for the matched-but-archived shape: archive is
     *  closure, so the honest answer names the restore remedy instead of
     *  claiming "no cold match". */
    const archivedColdMatchText = (team) => `A joined session matches team "${team}" but it is archived — archive is closure, so archived sessions never wake and nothing is delivered to them. Restore the session from the workspace archive to make it routable, then send again.`;
    /** Route-error text for the matched-but-unwakeable shape: names the missing
     *  face and the manual remedy instead of claiming "no cold match". */
    const noWakeFaceText = (team) => `No live DSH session node accepts team "${team}"; a cold joined session matches but this host composes no wake face (sessionController.resolveAgent) — open the session once to make it live.`;
    /**
     * The workspace registry's archived set, when composed. Archiving is a
     * registry state — the session store stays — so this list is the one
     * authoritative archive signal. Read structurally: the registry is an
     * optional neighbor, not a dependency.
     */
    function archivedSessionFilter() {
        const registry = ctx.get('workspaceRegistry');
        if (registry === undefined || !Array.isArray(registry.archivedSessionIds))
            return undefined;
        const archived = new Set(registry.archivedSessionIds.map(String));
        return (id) => archived.has(id);
    }
    /**
     * Archived sessions leave the node network: archive is closure, so the
     * persisted join intent goes, a mounted live node unmounts, and the next
     * listing stops advertising the team. Runs at boot settlement and on every
     * state read — the panel's poll makes a mid-session archive disappear
     * within one poll interval.
     */
    /** #1291: running sessions whose node the archive took down. */
    const archivePruned = new Set();
    /** #1291: put those nodes back once the session is restored; a running session is not created again, so nothing else would. */
    const remountRestored = () => {
        if (archivePruned.size === 0)
            return;
        const isArchived = archivedSessionFilter();
        for (const id of [...archivePruned]) {
            if (isArchived?.(id) === true)
                continue;
            archivePruned.delete(id);
            const agent = liveRoots.get(id);
            if (agent === undefined || !joinedSessions.has(id) || sessionNodes.has(id))
                continue;
            mountSessionNode(agent);
            nodeBinder.mount(agent);
            logger.info(`a2a: restored session ${id8(id)} is back on the node network`);
        }
    };
    /**
     * #1408: a live root that holds a join intent but has no node — the intent arrived after its Agent did (a reload
     * that restored it from joined.json, a join written by another path) and agent/created does not fire again for a
     * running session. Such a seat answered neither as live (no node) nor as cold (it has a live root), so routes,
     * team deliveries and the card all missed it. Mount it; archived sessions stay off the network.
     * @param only - check just this session; every live root when omitted.
     */
    const syncJoinedLiveRoots = (only) => {
        const ids = only === undefined ? [...liveRoots.keys()] : [only];
        let isArchived;
        let archivedRead = false;
        for (const id of ids) {
            if (sessionNodes.has(id) || !joinedSessions.has(id))
                continue;
            const agent = liveRoots.get(id);
            if (agent === undefined)
                continue;
            if (!archivedRead) {
                isArchived = archivedSessionFilter();
                archivedRead = true;
            }
            if (isArchived?.(id) === true)
                continue;
            mountSessionNode(agent);
            logger.info(`a2a: joined session ${id8(id)} was running without its node; mounted it on the network`);
        }
    };
    const pruneArchivedJoins = () => {
        remountRestored();
        syncJoinedFromDisk();
        syncJoinedLiveRoots();
        const isArchived = archivedSessionFilter();
        if (isArchived === undefined)
            return;
        for (const id of joinedSessions.list()) {
            if (!isArchived(id))
                continue;
            try {
                revokeCanvasMember(id, 'archive');
            }
            catch (error) {
                logger.error('canvas archive suspension failed: %s', String(error));
                continue;
            }
            if (sessionNodes.delete(id))
                archivePruned.add(id);
            goalPickup?.forget(id, true);
            // Sections come back at the next mount (re-publish) if this archived reading was transient; the row stays.
            nodeBinder.suspend(id);
            // The archived session's JOIN INTENT is retained: deleting it was the
            // 3081 wake-defect root cause (a transient archived-window reading
            // wiped intents at boot, and cold sessions then never woke — "no cold
            // joined session matches"). Safety without the deletion: wake refuses
            // archived intents (:804), card assembly and the state cold rows filter
            // them, and JOIN_CAP bounds the file.
            // S4 audit face: record the prune-visible event (silent intent
            // deletion is exactly what made this incident hard to evidence).
            recordTeamAudit('archive-prune', `archived node pruned from join surface: ${id8(id)}`, id, true);
            logger.info(`a2a: archived session ${id8(id)} left the node network (intent retained)`);
        }
    };
    /**
     * Lifecycle revalidation for canvas membership: a member is legitimate
     * only while it is live on the network (a mounted session node) or while
     * a join intent is remembered. The control route enforces this at write
     * time, but canvas.json is a plain file — an external edit (or a join
     * intent that vanished between restarts) can leave a stale id behind.
     * Routing is already safe by construction (live resolution needs a
     * mounted node; cold wake needs the remembered intent), so this sweep is
     * hygiene, not a security backstop: it drops dead ids at the same seams
     * the archive prune runs (boot settlement and the state poll).
     */
    const pruneCanvasMemberships = () => {
        // #1408: with joined.json unreadable every local member looks intent-less, and this sweep used to delete them all
        // from canvas.json for good. An empty reading is not the user leaving: hold the sweep until a run starts from a
        // readable store (a later reload that reads the file again does not lift the hold; a restart does).
        if (joinedCorruptHold || joinedSessions.isCorrupt()) {
            if (!joinedCorruptHold)
                logger.warn('a2a: joined.json could not be read as a join document; canvas member pruning is held for this run');
            joinedCorruptHold = true;
            return;
        }
        for (const name of canvasStore.list()) {
            for (const id of canvasStore.membersOf(name)) {
                // Remote member refs (zone-qualified team handles) have no local
                // join intent by design — their liveness is the directory's question
                // at route time, so the prune never touches them.
                if (isRemoteMemberRef(id))
                    continue;
                if (sessionNodes.has(id) || joinedSessions.has(id))
                    continue;
                try {
                    canvasStore.removeMember(name, id);
                }
                catch (error) {
                    logger.error('canvas stale-member prune failed (%s/%s): %s', name, id, String(error));
                    continue;
                }
                logger.info(`a2a: canvas team "${name}" dropped stale member ${id8(id)} (no live node, no join intent)`);
            }
        }
    };
    /**
     * The short id suffix session-node labels and teams key on. Web agents
     * carry `SessionId`-branded ids whose first 8 characters are the literal
     * `session-` prefix — every node would share one team — so the brand
     * strips before the slice. Imported sessions (`import-<uuid>`) keep the
     * `import-` prefix plus the uuid's first 8 hex chars: a bare 8-char slice
     * would collapse the whole import family into 16 possible ids (the uuid's
     * 8th char), which collides as soon as several sessions are imported.
     */
    function id8(id) {
        return shortSessionId(id);
    }
    /**
     * gh#131: the local session one of this host's own handles names — the
     * `<zone>/<id8>` of a joined or live, unarchived session here — when that
     * is the only reading. An id8 shared by two local sessions names neither,
     * and a handle a configured peer's card also publishes (an id8 collision
     * across hosts: the operator may mean the peer's session) stays remote.
     * Only the peers the directory resolves through count (seeded and
     * delegates, review of PR #151 P3-1): a host learned by referral cannot
     * veto the local reading with an unsigned sessionTeams row.
     * @param ref - a remote-shaped member ref.
     * @returns the local session id, or undefined.
     */
    function localSessionOfHandle(ref) {
        return localHandleResolver()(ref);
    }
    /**
     * One snapshot of {@link localSessionOfHandle} for many lookups: the
     * archived filter, the local id8 index and the seeded peers' cards are
     * read once (review of PR #151 P3-e).
     * @param includeArchived - count archived sessions too (the archive prune
     *   drops an archived session's own handle).
     */
    function localHandleResolver(includeArchived = false, count = false, legacyOverride = false) {
        const isArchived = includeArchived ? undefined : archivedSessionFilter();
        const byHandle = new Map();
        for (const id of new Set([...joinedSessions.list(), ...sessionNodes.keys()])) {
            if (isArchived?.(id) === true)
                continue;
            const handle = `${config.team}/${id8(id)}`;
            byHandle.set(handle, [...(byHandle.get(handle) ?? []), id]);
        }
        const published = new Set();
        for (const url of new Set([...peerStore.listSeeded(), ...config.delegates.map(delegate => delegate.url)])) {
            const card = cardCache.get(url)?.card;
            if (card !== undefined && card.session !== session)
                for (const row of card.sessionTeams ?? [])
                    published.add(row.team);
        }
        return (ref) => {
            const qualified = splitQualifiedMember(ref);
            if (qualified !== undefined) {
                const ownKey = encodePublicKey(createPublicKey(nodePrivateKey));
                if (memberProvenance(ref, canvasStore.ownerKeyOf(ref), ownKey) !== 'confirmed-local')
                    return undefined;
                const hits = byHandle.get(qualified.handle);
                return hits?.length === 1 ? hits[0] : undefined;
            }
            if (!legacyOverride && config.canvasLegacyBareMembers === false)
                return undefined;
            const hits = byHandle.get(ref);
            const collision = (hits?.length ?? 0) > 1 || (hits?.length === 1 && published.has(ref));
            if (count && legacyBareMember(ref)) {
                legacyInferenceResolutions++;
                if (collision) {
                    legacyCollisionWarnings++;
                    if (legacyCollisionRecent.length >= 16)
                        legacyCollisionRecent.shift();
                    legacyCollisionRecent.push({ member: ref, at: Date.now() });
                }
            }
            return hits?.length === 1 && !published.has(ref) ? hits[0] : undefined;
        };
    }
    /**
     * gh#131: the handle a canvas may hold for one local session — its own
     * `<zone>/<id8>` when that handle reads as this session — so leave,
     * archive and removal drop it with the id (review of PR #151 P2: a
     * handle-stored membership must not outlive the session's consent).
     * @param id - the local session id (still joined when this is read).
     */
    const canvasMigrationEpoch = new Date().toISOString();
    let legacyInferenceResolutions = 0, legacyCollisionWarnings = 0;
    const legacyCollisionRecent = [];
    function revokeCanvasMember(id, reason, name) {
        if (!joinedSessions.has(id) && !sessionNodes.has(id))
            return false;
        const bare = config.team + '/' + id8(id);
        const inferred = localHandleResolver(true, false, true)(bare) === id ? bare : undefined;
        const qualified = bare + '@' + ownCanvasFingerprint;
        const sameId8 = new Set([...joinedSessions.list(), ...sessionNodes.keys()].filter(local => id8(local) === id8(id)));
        const pinned = canvasStore.ownerKeyOf(qualified);
        const proof = sameId8.size === 1 && (pinned === undefined || pinned === encodePublicKey(createPublicKey(nodePrivateKey))) ? qualified : undefined;
        return canvasStore.revokeLocal(id, proof, inferred, reason, name);
    }
    function canvasMigrationState() {
        const raw = canvasStore.list().flatMap(name => canvasStore.rawMembersOf(name).filter(legacyBareMember).map(member => ({ name, member })));
        const resolve = localHandleResolver(false, false);
        return { canvasLegacyBareMembers: config.canvasLegacyBareMembers !== false, epoch: canvasMigrationEpoch,
            legacyBareMembers: raw.length,
            legacyInferredMembers: raw.filter(r => canvasStore.membersOf(r.name).includes(r.member) && resolve(r.member) !== undefined).length,
            legacyInferenceResolutions, legacyCollisionWarnings, legacyCollisionRecent: [...legacyCollisionRecent],
            suspendedMembersCount: new Set(canvasStore.state().suspendedMembers.map(r => JSON.stringify([r.team, r.member]))).size,
            memberSlots: canvasStore.list().flatMap(name => canvasStore.rawMembersOf(name).map(member => {
                const provenance = memberProvenance(member, canvasStore.ownerKeyOf(member), encodePublicKey(createPublicKey(nodePrivateKey)));
                return { name, member, ownerKey: canvasStore.ownerKeyOf(member) ?? null, provenance, suspended: canvasStore.isSuspended(name, member), compatibilityInference: provenance === 'unknown' && canvasStore.membersOf(name).includes(member) && resolve(member) !== undefined };
            })),
            ...canvasStore.state() };
    }
    /**
     * gh#152: a local session's canvas teams as every READ face sees them — the
     * stored member id, or one of this host's own handles that reads as this
     * session (a fleet edit stored it by handle; routing has read that shape
     * through canvasLocalMembersOf since gh#131). Visibility now matches
     * routability: whoami, the scoped teams listing and the state face show the
     * canvas a handle-stored membership puts the session in.
     */
    function canvasTeamsOfSession(id) {
        const resolve = localHandleResolver();
        return canvasStore.list().filter(name => canvasStore.membersOf(name).some(ref => ref === id || resolve(ref) === id));
    }
    /**
     * gh#131: a canvas team's members as the local routing tiers read them —
     * one of this host's own handles stands for the session it names (a fleet
     * edit stored it by handle). Read at route time, never written back: a
     * reading that depends on which peer cards are cached must not rewrite
     * the store (review of PR #151 P2-2).
     */
    function canvasLocalMembersOf(name, count = false) {
        const resolve = localHandleResolver(false, count);
        return canvasStore.membersOf(name).map(id => (isRemoteMemberRef(id) ? resolve(id) ?? id : id));
    }
    /** The 8-char suffix of one agent's id. */
    function agentId8(agent) {
        return id8(String(agent.id));
    }
    /** The session node's wire label. */
    function sessionLabelOf(agent) {
        return `${session}-${agentId8(agent)}`;
    }
    /** The session node's team name. */
    function sessionTeamOf(agent) {
        return `${config.team}/${agentId8(agent)}`;
    }
    /**
     * Resolve the live agent a session-node team names, when that node exists.
     * @param team - the routed team name.
     * @returns the node's agent, or undefined for any other team.
     */
    function resolveAgentForTeam(team) {
        const prefix = `${config.team}/`;
        if (!team.startsWith(prefix))
            return undefined;
        const suffix = team.slice(prefix.length);
        remountRestored();
        syncJoinedFromDisk();
        // #1408: a running seat whose join intent never got its node is live, not missing.
        for (const id of liveRoots.keys()) {
            if (id8(id) === suffix && !sessionNodes.has(id))
                syncJoinedLiveRoots(id);
        }
        const isArchived = archivedSessionFilter();
        const found = [...sessionNodes.values()].find(agent => agentId8(agent) === suffix && isArchived?.(String(agent.id)) !== true);
        // #1488: a session whose runtime is being unloaded is handed to nobody: the route takes the cold
        // path, which waits for the unload and takes the runtime loaded after it.
        return found !== undefined && away(String(found.id)) ? undefined : found;
    }
    /**
     * #1488: sessions whose runtime is being unloaded right now. `deliverableNode` hands out nothing
     * for them: the host still answers with the disposing agent and drops its inbox.
     */
    const unloading = new Set();
    const terminalHosts = new Set();
    const hostingTerminal = (id) => {
        for (const service of terminalHosts)
            if (service.hosts(id))
                return true;
        return false;
    };
    /** Whether a session is out of reach although the host may have it loaded: it is just being unloaded, or a reset left it so that nothing is said to it. What comes for it is kept, or waits for its wake. */
    const away = (id) => unloading.has(id) || resets?.shut(id) === true;
    const goalsApi = () => ctx.get('goals');
    const goalStore = config.goalPickup !== false && config.goalPickupOnRestart === true ? new SessionFile({ path: join(home, 'a2a', 'goal-pickup.json'), what: 'goals to pick up', warn: message => { logger.warn(message); } }) : undefined;
    const wakeForGoal = async (id) => {
        if (archivedSessionFilter()?.(id) === true || (ctx.get('agents')?.get(SessionId(id)) !== undefined && !away(id)))
            return undefined;
        const wake = materializeOnce(id);
        if (wake === undefined) {
            logger.warn(`a2a: goal pickup could not load ${id8(id)}: host has no session loader`);
            return 'load-failed';
        }
        try {
            await wake;
            return undefined;
        }
        catch (error) {
            logger.warn(`a2a: goal pickup could not load ${id8(id)}: ${error instanceof Error ? error.message : String(error)}`);
            return error instanceof WakeBlockedError ? error.reason : 'load-failed';
        }
    };
    /** What waited for which session when the host was told to stop, by number: it gives up every queue then, and only the log still has the words. */
    const waitedAtStop = new SessionFile({ path: join(home, 'a2a', 'waited-at-stop.json'), what: 'the sessions whose words the last stop gave up', warn: message => { logger.warn(message); }, read: readWaitedAtStop });
    ctx.effect(() => {
        const told = () => {
            const at = Date.now(), waits = [];
            for (const [id, agent] of liveRoots) {
                // The host's own listener comes after this one, whatever is wrong with a session here.
                try {
                    if (isDeskSessionId(id))
                        continue;
                    const { inbox: { nextTurn, nextStep }, session, status } = agent, team = teamsHandle?.ofSession(id);
                    const note = noteAtStop({ ran: status !== 'idle', queued: [...nextTurn, ...nextStep], events: sessionEventsView(session) }, waitedAtStop.get(id), at, message => team?.carriesRun(id, message) === true);
                    if (note !== undefined)
                        waits.push([id, note]);
                }
                catch (error) {
                    logger.warn(`a2a: what waits for ${id8(id)} could not be noted: ${String(error)}`);
                }
            }
            if (waits.length > 0)
                waitedAtStop.replace([...waitedAtStop, ...waits]);
        };
        // Before the host's own listener, which ends the sessions. Without that one a listener here would keep the signal from ending the program.
        const signals = ['SIGTERM', 'SIGINT'].filter(signal => process.listenerCount(signal) > 0);
        for (const signal of signals)
            process.prependListener(signal, told);
        return () => { for (const signal of signals)
            process.off(signal, told); };
    }, 'a2a: what waits when the host stops');
    const goalPickup = config.goalPickup === false ? undefined : new GoalPickup({
        read: id => { try {
            const agent = ctx.get('agents')?.get(SessionId(id));
            return agent === undefined || archivedSessionFilter()?.(id) === true || away(id) ? undefined : { idle: agent.status === 'idle', goal: goalsApi()?.get?.(agent) };
        }
        catch {
            return undefined;
        } },
        resume: (id, ref) => { const agent = ctx.get('agents')?.get(SessionId(id)), goals = goalsApi(); if (agent === undefined || typeof goals?.resume !== 'function')
            throw new Error('goals service unavailable'); goals.resume(agent, ref); },
        disarm: id => { const agent = ctx.get('agents')?.get(SessionId(id)); if (agent !== undefined)
            goalsApi()?.disarm?.(agent); },
        audit: row => { ownerDelegates.audit({ id: null, name: 'a2a-net' }, { method: 'TIMER', url: '/__dsh_a2a/goal-pickup' }, row); },
        ...(goalStore !== undefined ? { store: goalStore, wake: wakeForGoal } : {}),
        run: (what, work) => unattended(logger, what, work),
    });
    if (goalPickup !== undefined) {
        ctx.on('session/event', (session, event) => {
            if (isDeskSessionId(String(session.id)))
                return;
            const type = event.type;
            if (type !== 'turn/start' && type !== 'turn/end' && type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result' && type !== 'workspace/changes')
                return;
            unattended(logger, 'a2a: goal pickup', () => {
                const agent = ctx.get('agents')?.get(session.id);
                if (agent?.session !== session)
                    return;
                if (event.type === 'turn/start')
                    goalPickup.began(String(session.id));
                else if (event.type === 'turn/end')
                    goalPickup.ended(String(session.id), event.data.reason);
                else if (event.type === 'assistant/message') {
                    const id = String(session.id);
                    goalPickup.answered(id);
                    const mark = assistantCheckpoint(event.data?.message?.content);
                    if (mark !== undefined)
                        goalPickup.marked(id, mark);
                }
                else if (event.type === 'tool/result')
                    goalPickup.result(String(session.id), toolError(event.data.message));
                else if (type === 'workspace/changes')
                    goalPickup.acted(String(session.id));
                else if (event.type === 'user/message') {
                    const source = event.data?.source;
                    if (isOwnerSpoke(source))
                        goalPickup.spoke(String(session.id));
                    if (isTurnInput(source))
                        goalPickup.input(String(session.id));
                }
            });
        });
        ctx.on('tools/result', (exec, result) => {
            if (exec.agent === undefined || isDeskSessionId(String(exec.agent.id)))
                return;
            unattended(logger, 'a2a: goal pickup', () => {
                const id = String(exec.agent.id);
                if (exec.name === 'selfcheck_conclude') {
                    const mark = argsCheckpoint(exec.arguments);
                    if (mark !== undefined)
                        goalPickup.marked(id, mark);
                    const conclusion = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments.conclusion : undefined;
                    const value = result.isError !== true && result.value !== null && typeof result.value === 'object' ? result.value : undefined;
                    if (result.isError !== true && value?.ok !== false && conclusion === 'waiting')
                        goalPickup.waited(id);
                    return;
                }
                if (acts(exec.name, exec.arguments))
                    goalPickup.acted(id);
            });
        });
        ctx.on.bind(ctx)('goal/changed', ({ agent }) => { if (isDeskSessionId(String(agent.id)))
            return; unattended(logger, 'a2a: goal pickup', () => { goalPickup.changed(String(agent.id)); }); });
        if (goalStore !== undefined) {
            const settled = ctx.get('loader')?.await(), start = () => { if (!wakeCoordinator.disposed)
                unattended(logger, 'a2a: goal pickup boot', () => { goalPickup.boot(); }); };
            if (settled === undefined)
                start();
            else
                void settled.then(start, () => { });
        }
        ctx.effect(() => () => { goalPickup.end(); }, 'a2a: goal pickup');
        registerGoalRest({ ctx, rest: (id, ms) => goalPickup.rest(id, ms) });
    }
    // Tell the model that an active goal will keep running whenever a human message enters a step.
    ctx.on('agent/pre-step', async ({ agent }, next) => {
        const decision = await next();
        if (decision.kind === 'reject' || isDeskSessionId(String(agent.id)))
            return decision;
        try {
            const id = String(agent.id), g = goalsApi()?.get?.(agent);
            const openNotice = goalOpenNotice(decision.messages, g, goalPickup?.told(id)?.next !== undefined);
            const restedNotice = openNotice === undefined ? goalRestedNotice(decision.messages, g, goalPickup?.peekWoke(id)) : undefined;
            if (restedNotice !== undefined)
                goalPickup?.consumeWoke(id);
            const notice = openNotice ?? restedNotice;
            return notice === undefined ? decision : { ...decision, messages: [...decision.messages, notice] };
        }
        catch (error) {
            logger.warn(`a2a: goal-open hint skipped for ${id8(String(agent.id))}: ${error instanceof Error ? error.message : String(error)}`);
            return decision;
        }
    });
    ctx.on('session/event', (session, event) => {
        if (event.type !== 'tool/result' || event.data.message.isError !== true)
            return;
        unattended(logger, 'a2a: a program that could not be ended', async () => {
            const agent = ctx.get('agents')?.get(session.id);
            const freed = agent?.session === session ? await freePrograms(ctx.get('ptcRuntime'), session.id, agent) : undefined;
            if (freed !== undefined)
                logger.warn(`a2a: the host could not see a program of ${id8(String(session.id))} end: ${freed === 'cleaned' ? 'it is gone now' : 'the next one begins in a new environment'}`);
        });
    });
    /** Where the plugin that resets a session in place is installed: its version stands there. */
    const memberResetPackagePaths = () => {
        const rawProfile = (() => { try {
            return ctx.get('profileContext')?.name;
        }
        catch {
            return undefined;
        } })();
        const profileName = typeof rawProfile === 'string' && /^[A-Za-z0-9._-]+$/.test(rawProfile) ? rawProfile : 'default';
        return [join(resolveDshHome(), 'profiles', profileName, 'node_modules', ...INPLACE_RESET_PACKAGE.split('/'), 'package.json')];
    };
    /** Whether a route to the session loads it first; one being unloaded counts, as its wake waits for that. */
    const notLoaded = (id) => !liveRoots.has(id) || away(id);
    /**
     * #1488: sessions this host unloaded for being idle and nothing has loaded since. Loading one again clears the mark.
     *
     * What each showed when it was unloaded stays with the mark: its name, preset and folder can be read from a loaded
     * session only, and the router and the board go on naming it. A host that is started again still has the marks; what a
     * session said last is in memory only.
     */
    const idleReleased = new SessionFile({
        path: join(home, 'a2a', 'asleep.json'), what: 'who sleeps', warn: message => { logger.warn(message); },
        write: ({ recent: _recent, ...shown }) => shown,
    });
    const stored = new Map();
    let storedAskedAt = 0;
    const readStored = async () => {
        storedAskedAt = Date.now();
        const found = await storedSessions(ctx.get('sessionController'));
        for (const id of [...found.keys()])
            if (isDeskSessionId(id))
                found.delete(id);
        for (const id of [...stored.keys()])
            if ((!found.has(id) && !joinedSessions.has(id)) || isDeskSessionId(id))
                stored.delete(id);
        for (const id of new Set([...found.keys(), ...joinedSessions.list()])) {
            if (isDeskSessionId(id))
                continue;
            const { title, workspace, folder, preset, choice, queued, steered, goal, talk } = found.get(id) ?? {};
            stored.set(id, { name: shownTitle(title), workspace, folder, preset: typeof preset === 'string' ? preset : undefined, choice, queued, steered, goal: sessionGoalFrom(goal, false), goalRead: goal === null || sessionGoalFrom(goal, false) !== undefined, objective: objectiveFrom(goal), talk });
        }
        return found;
    };
    /** The owner's list has the sessions that joined. Of the others it says how many there are, and which of them have a goal that is not finished: a loaded one is asked, of any other the host's own list says it, read again in the background once a minute. Nothing is loaded for it, and nobody waits. */
    const clicks = [];
    const outside = () => {
        if (Date.now() - storedAskedAt >= 60_000 && ctx.get('sessionController') !== undefined)
            void readStored().catch(() => { });
        const isArchived = archivedSessionFilter();
        const goalNow = (agent) => { try {
            const goal = sessionGoalFrom(goalsApi()?.get?.(agent), true), pickup = goalPickup?.told(String(agent.id));
            return goal === undefined ? undefined : goalWithPickup(goal, pickup);
        }
        catch {
            return undefined;
        } };
        const ids = [...new Set([...liveRoots.keys(), ...stored.keys()])].filter(id => !isDeskSessionId(id) && !joinedSessions.has(id) && isArchived?.(id) !== true && (stored.get(id)?.talk ?? liveRoots.has(id)));
        return {
            total: ids.length,
            goals: ids.flatMap(id => {
                const agent = liveRoots.get(id), saved = stored.get(id);
                const base = agent !== undefined ? goalNow(agent) : saved?.old === true ? undefined : saved?.goal;
                const pickup = agent === undefined && base !== undefined ? goalPickup?.told(id) : undefined;
                const goal = base === undefined ? undefined : goalWithPickup(base, pickup);
                return goal === undefined || goal.why === 'complete' ? [] : [{
                        id,
                        name: agent !== undefined ? nodeMetadataOf(agent).name : (ownerSeatNames[id] ?? saved?.name ?? id),
                        state: agent !== undefined ? (atWork(agent, heardAt.get(id)).state ?? 'idle') : 'idle',
                        goal,
                    }];
            }),
        };
    };
    /** When a piece of an answer last came in, of the sessions that are loaded: their logs have an answer only when it is whole. */
    const heardAt = new Map();
    ctx.on('agent/assistant-stream', ({ agent }) => { heardAt.set(String(agent.id), Date.now()); });
    ctx.on('agent/disposed', ({ agent }) => { heardAt.delete(String(agent.id)); goalPickup?.forget(String(agent.id)); });
    // What a session asks of a person stands on DSH's own page; the owner's list says so too, as long as nobody has answered.
    const ownerAsks = new OwnerAsks(() => { try {
        return ctx.get('ptcRuntime')?.timeout;
    }
    catch {
        return undefined;
    } });
    const onAsking = ctx.on.bind(ctx);
    for (const name of ['user-questions/request', 'approval/request'])
        onAsking(name, (asking, answer) => ownerAsks.during(asking, answer), { prepend: true });
    const storedOf = (id) => {
        if ((stored.get(id)?.old ?? !stored.has(id)) && joinedSessions.has(id) && Date.now() - storedAskedAt >= 60_000 && ctx.get('sessionController') !== undefined) {
            void readStored().catch(() => { });
        }
        return stored.get(id);
    };
    /** The sessions of this host that are not loaded and a person talks to, the last used first. Each can join as it is: what comes for it loads it. */
    const unloadedSessions = async () => {
        const found = await readStored(), isArchived = archivedSessionFilter();
        return [...found].filter(([id, { talk }]) => !isDeskSessionId(id) && talk && !liveRoots.has(id) && isArchived?.(id) !== true)
            .map(([id]) => ({ id, label: `${session}-${id8(id)}`, name: stored.get(id)?.name, workspace: stored.get(id)?.workspace }));
    };
    /** What is known of a session that is not loaded: what it showed when this host put it to sleep, and since when; of any other what the host's list says. */
    const asleepOf = (id) => {
        const asleep = idleReleased.get(id) ?? storedOf(id);
        return asleep === undefined || ownerSeatNames[id] === undefined ? asleep : { ...asleep, name: ownerSeatNames[id] };
    };
    /** The folder a session of this host works in now, loaded or not: it may be another than the one it began in. Empty when it has none, undefined when there is no such session. */
    const folderOf = async (id) => {
        if (isDeskSessionId(id))
            return undefined;
        // The host's own registry: it has the subagents too.
        const session = ctx.get('agents')?.get(SessionId(id))?.session;
        if (session === undefined) {
            if (stored.get(id)?.folder === undefined || stored.get(id)?.old === true)
                await readStored();
            const known = stored.get(id);
            return known === undefined ? undefined : known.folder ?? '';
        }
        const now = ctx.get('sessionProjections')?.snapshot?.(session, ['workingDirectory']);
        return now?.values.workingDirectory ?? session.header?.cwd ?? '';
    };
    /** The title of a session that is loaded or sleeps; undefined for any other. The host's list does not say whether a person set it. */
    const titleOf = (id) => {
        const agent = liveRoots.get(id);
        if (agent === undefined) {
            if (idleReleased.has(id) || !asleepNow(id))
                return idleReleased.get(id)?.title;
            const title = storedOf(id)?.name;
            return title === undefined ? {} : { title };
        }
        const entry = ctx.get('sessionTitle')?.get(agent.session);
        return { ...(entry?.title !== undefined ? { title: entry.title } : {}), pinned: entry?.source.kind === 'user' };
    };
    /** Whether this host has a way to load a session. One that is just replacing its controller has: reading that throws then (#756). */
    const canLoad = () => { try {
        return wakeFace() !== undefined;
    }
    catch {
        return true;
    } };
    /**
     * Whether a session sleeps: it is not loaded, and what comes for it loads it. That is one this host put to sleep or is
     * unloading, and just as well one it has not loaded since it started, if this host can load it: it has a way to, the
     * session still has its log, and the wake guard lets it.
     */
    const asleepNow = (id) => (idleReleased.has(id) || away(id)
        || (joinedSessions.has(id) && !liveRoots.has(id) && canLoad() && sessionLogSizeBytes(id) !== undefined && wakeCoordinator.lastingRefusal(id) === undefined)) && archivedSessionFilter()?.(id) !== true;
    const sleepers = () => joinedSessions.list().filter(asleepNow);
    /** Whose queue may hold a message with no turn to take it: every loaded session, and one that has not been loaded since the host went down. */
    const queues = () => new Map([...liveRoots, ...sleepers().filter(id => !idleReleased.has(id))
            .map(id => [id, { status: 'idle', inbox: { nextTurn: storedOf(id)?.queued } }])]);
    /** Keep what is said to a session that sleeps, and ask it awake to hear it. */
    const keepFor = (id, word) => {
        kept.keep(id, word);
        wakeForHandover(id);
        return true;
    };
    /** When each loaded session was loaded: its idle time starts no earlier. */
    const loadedAt = new WeakMap();
    /** When this host last let go of a joined session, if it did since it started. */
    const droppedAt = new Map();
    /** When a page last said it holds the session open. */
    const openInPageAt = new Map();
    /** Why the last sweep left each loaded member loaded. */
    let awakeWhy = new Map();
    /** Whether an owner release is armed for the seat: it fires into a running seat only. Set by the owner's session routes. */
    let armedRelease = () => false;
    /**
     * #1291: a session's node when it may be handed something. An archived session's node can stay mounted until the next
     * state read; the host accepts a message for it and then refuses the turn, so nothing is handed to it.
     */
    function deliverableNode(id) {
        remountRestored();
        syncJoinedFromDisk();
        // #1488: while the runtime is being unloaded the registry still answers with the disposing
        // agent, whose inbox is dropped — it may not be handed anything. `undefined` sends every caller
        // down its own cold path, which waits on the held slot and takes the resumed runtime instead.
        if (away(id))
            return undefined;
        // #1408: a joined seat that is running without its node takes the handover too.
        if (!sessionNodes.has(id) && liveRoots.has(id))
            syncJoinedLiveRoots(id);
        return archivedSessionFilter()?.(id) === true ? undefined : sessionNodes.get(id);
    }
    /**
     * Load a joined seat that is not running before something is said to it, and wait for it: the wake a route to it pays,
     * under the same wake guard, for at most `limitMs`. A seat that runs is left alone. When the wake fails or takes longer,
     * the caller's own check answers as it does for any seat that is not running.
     * @returns why it is not there, when the wake failed or takes longer.
     */
    const woken = async (id, limitMs = IDLE_UNLOAD_RESUME_TIMEOUT_MS) => {
        if (deliverableNode(id) !== undefined || !joinedSessions.has(id) || archivedSessionFilter()?.(id) === true)
            return undefined;
        const wake = materializeOnce(id);
        if (wake === undefined)
            return { why: 'failed', error: 'this host has no way to load a session' };
        const loaded = wake.then(() => undefined, (failure) => {
            const error = failure instanceof Error ? failure.message : String(failure);
            logger.warn(`a2a: seat ${id8(id)} could not be woken for a message: ${error}`);
            if (failure instanceof WakeBlockedError)
                return refusedWake(failure.reason, error);
            if (failure instanceof StillLoading)
                return { why: 'loading', error };
            // What the host says, or its plugin for resets, may quote the session's log or name a file: it stays in this plugin's log.
            return resets?.shut(id) === true ? { why: 'reset', error: 'nothing is said to the session as its last reset left it; a2a/plugin.log on the host says why' }
                : { why: 'failed', error: 'the host could not load the session; a2a/plugin.log on it says why' };
        });
        return await Promise.race([loaded, new Promise(resolve => { setTimeout(() => { resolve({ why: 'loading', error: new StillLoading(limitMs).message }); }, limitMs).unref(); })]);
    };
    const awaken = async (id, limitMs) => { await woken(id, limitMs); };
    /**
     * The subagent runs under way, each with the session at the top of its tree, as the host says when a run starts and when
     * it is settled, in this process or outside it. What a subagent ends with goes to a loaded session only.
     */
    const subagentRuns = new Map();
    ctx.on('subagent/start', (({ runId, id, parentSessionId }) => {
        const agents = ctx.get('agents'), subagents = ctx.get('subagents');
        const agent = agents?.get(id) ?? agents?.get(parentSessionId);
        if (agent !== undefined && subagents !== undefined)
            subagentRuns.set(runId, String(subagents.rootOf(agent).id));
    }));
    ctx.on('subagent/end', (({ runId }) => { subagentRuns.delete(runId); }));
    /**
     * The canvas team's wire name: `<team>/canvas/<name>`. The extra path
     * segment can never collide with a node alias (`<team>/<id8>`), so the
     * two namespaces coexist without reservation tables.
     */
    const canvasTeamOf = (name) => `${config.team}/canvas/${name}`;
    /** The canvas team name a routed team string names, when it exists. */
    const parseCanvasTeamName = (team) => {
        const prefix = `${config.team}/canvas/`;
        if (!team.startsWith(prefix))
            return undefined;
        const name = team.slice(prefix.length);
        return canvasStore.hasTeam(name) ? name : undefined;
    };
    /**
     * The canvas team's first live member agent (member order = priority).
     * `skipId` (issue #41, self-route rule on the canvas tiers): the
     * dispatching session's own id — a live initiator occupying a member slot
     * must not capture the dispatch, or the message only echoes home. Inbound
     * faces pass no skip (a remote caller never equals a local member id).
     * `failed` names the members a route could not load.
     */
    function canvasLiveAgent(name, skipId, failed) {
        if (name === undefined)
            return undefined;
        for (const id of canvasLocalMembersOf(name, true)) {
            if (id === skipId || failed?.has(id) === true)
                continue;
            const agent = deliverableNode(id);
            if (agent !== undefined)
                return agent;
            if (wokenInPlace(id))
                return undefined;
        }
        return undefined;
    }
    /** Whether a member that sleeps keeps its place in its canvas's order: the caller's cold path wakes it for what comes. */
    function wokenInPlace(id) {
        return asleepNow(id) && wakeCoordinator.check(id).allow;
    }
    /**
     * Whose name work sent from the workbench goes out under. A session of this host gets it from the host itself, whatever
     * team it is in. A mailbox and another host (`elsewhere`: what nobody here takes goes on there) judge the sender by its
     * canvases (gh#36), and a superagent team takes nothing from the bare host name: there it goes under a session here that
     * is loaded or sleeps, one that shares a canvas with the target before any other. Either way the answer is the page's
     * (`toPage`), and no session hears of it.
     */
    function pageFaceFor(target, elsewhere = cliDeposits.get(teamMailboxOf(target) ?? target) !== undefined) {
        if (!elsewhere)
            return config.team;
        const handle = (id) => `${config.team}/${id8(id)}`, canvas = parseCanvasTeamName(target);
        const near = (canvas !== undefined ? [canvas] : canvasStore.list().filter(name => canvasStore.membersOf(name).some(ref => (splitQualifiedMember(ref)?.handle ?? ref) === target))).flatMap(name => canvasLocalMembersOf(name));
        const up = joinedSessions.list().filter(id => liveRoots.has(id) || asleepNow(id));
        const lent = up.find(id => near.includes(id)) ?? up[0];
        return lent === undefined ? config.team : handle(lent);
    }
    /**
     * The sessions here, by handle, that can take what a team is sent: the one it names, a canvas's members besides the sender
     * (`skipId`), or for the process team the one {@link liveAgent} names, unless that is the sender. Issue #41: the sender's
     * own slot never makes a canvas local, or the message would come home to it. Each member is joined and not archived; one
     * that is not loaded is woken for it, unless it is never to be woken (`all` names that one too). Undefined for a CLI on
     * deposit: it takes what it is sent itself.
     */
    function takersOf(team, skipId, all = false) {
        if (cliDeposits.get(teamMailboxOf(team) ?? team) !== undefined)
            return undefined;
        if (team === config.team) {
            const live = liveAgent();
            return new Set(live === undefined || String(live.id) === skipId ? [] : [sessionTeamOf(live)]);
        }
        // #1408: reconcile with joined.json before deciding locality so forward and reverse divergence
        // converge deterministically (parity with /a2a/direct and owner faces).
        syncJoinedFromDisk();
        const canvas = parseCanvasTeamName(team), isArchived = archivedSessionFilter();
        const handle = (id) => `${config.team}/${id8(id)}`;
        const ids = canvas === undefined ? joinedSessions.list().filter(id => handle(id) === team) : canvasLocalMembersOf(canvas, true).filter(id => id !== skipId && joinedSessions.has(id));
        return new Set(ids.filter(id => isArchived?.(id) !== true && (all || !notLoaded(id) || !isWakeExcludedSession(id, config.wakeExcludeSessions))).map(handle));
    }
    /**
     * Human-facing node facts for one session: the session title (fallback:
     * the node label), a one-line recent-activity excerpt, and the session's
     * working directory (from the durable session header — a storage fact
     * read fresh, never baked into any prompt).
     * @param agent - the session the facts describe.
     * @returns the name/description/workspace triple the card and state route serve.
     */
    // The title service derives its answer from the session log, so calling
    // it per agent per panel poll re-derives 24 titles every 2s on a busy
    // host. Memoize per agent with the same fingerprint the excerpt cache
    // uses (event count + tail identity): a title only changes when the log
    // grows or its tail event object changes.
    const titleCache = new WeakMap();
    function sessionEventsOf(agent) {
        // #990: prefer zero-copy O(1) `seq` + `eventAt` view over full-array `snapshotEvents()`.
        // Legacy hosts and test mocks without `seq` + `eventAt` fall back to `snapshotEvents()` -> `.events` -> empty.
        return sessionEventsView(agent.session);
    }
    /** #990: O(1) zero-copy event count when the host Session exposes `seq`, falling back to `sessionEventsOf`. */
    function sessionEventCountOf(agent) {
        return sessionEventCount(agent.session);
    }
    /** #990: O(1) zero-copy single-event read when the host Session exposes `eventAt`, falling back to `sessionEventsOf`. */
    function sessionEventAtOf(agent, index) {
        return sessionEventAt(agent.session, index);
    }
    /** #990: zero-copy suffix check without allocating `snapshotEvents()` or `.slice(floor)`. */
    function hasEventTypeSince(agent, floor, type) {
        const events = sessionEventsOf(agent);
        const start = Math.max(0, Math.floor(floor));
        for (let i = start; i < events.length; i += 1) {
            if (events.at(i)?.type === type)
                return true;
        }
        return false;
    }
    /** #990: collapse whitespace into at most `cap` chars without allocating a full-string regex copy on multi-MB text. */
    function collapseSummary(raw, cap) {
        let out = '';
        let inSpace = true;
        for (let i = 0; i < raw.length && out.length < cap; i += 1) {
            const ch = raw[i];
            if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || /\s/.test(ch)) {
                if (!inSpace) {
                    out += ' ';
                    inSpace = true;
                }
            }
            else {
                out += ch;
                inSpace = false;
            }
        }
        return out.endsWith(' ') ? out.slice(0, -1) : out;
    }
    function sessionTitleOf(agent) {
        const length = sessionEventCountOf(agent);
        const tail = length > 0 ? sessionEventAtOf(agent, length - 1) : undefined;
        const cached = titleCache.get(agent);
        if (cached !== undefined && cached.length === length && cached.tail === tail)
            return cached.title;
        const title = ctx.get('sessionTitle')?.get(agent.session)?.title;
        // An undefined answer is transient (service not yet ready on a cold
        // wake) - caching it would pin the miss until the log grows again.
        // Read-through instead: the title service is cheap, and the next poll
        // picks up the real title as soon as the service can produce one.
        if (title !== undefined)
            titleCache.set(agent, { length, tail, title });
        return title;
    }
    /**
     * Legacy prewarm probe title (frozen historical marker): the pre-0.5.45
     * prewarm steered this exact message into cold sessions to force their
     * first model call, and the session-title service derived those sessions'
     * titles from it — permanently, for seats that never chatted since. The
     * injector was removed at 6f13847 (the wake now rides
     * sessionController.resolveAgent with no message), so the string is a
     * frozen residue: exact-equality matching cannot drift and cannot mis-hit
     * a real user message (peer boundary model, docs/design/peer-boundary-
     * model.md §Layer 2 provenance).
     */
    const LEGACY_PREWARM_PROBE_TITLE = '[prewarm] 请回复 ok。';
    /**
     * Display-layer fallback (pure presentation, zero data mutation): a title
     * that IS the legacy probe reads as machine junk in every directory and
     * card, so the stable seat label is shown instead. The session-title
     * service's stored value is untouched.
     */
    const shownTitle = (title) => typeof title === 'string' && title !== '' && title !== LEGACY_PREWARM_PROBE_TITLE ? title : undefined;
    function nodeMetadataOf(agent) {
        const title = sessionTitleOf(agent);
        const cwd = agent.session?.header?.cwd;
        return {
            name: ownerSeatNames[String(agent.id)] ?? shownTitle(title) ?? sessionLabelOf(agent),
            ...(ownerSeatNames[String(agent.id)] !== undefined ? { seatName: ownerSeatNames[String(agent.id)] } : {}),
            description: recentActivityOf(agent),
            ...(cwd !== undefined && cwd !== '' ? { workspace: cwd } : {}),
        };
    }
    /** The joined sessions that are not loaded, as the card and the directory list them: a route to one wakes it. */
    function unloadedRows() {
        const isArchived = archivedSessionFilter();
        return joinedSessions.list().filter(id => !liveRoots.has(id) && isArchived?.(id) !== true).map(id => ({
            team: `${config.team}/${id8(id)}`,
            name: ownerSeatNames[id] ?? asleepOf(id)?.name ?? `${session}-${id8(id)}`,
            ...(ownerSeatNames[id] !== undefined ? { seatName: ownerSeatNames[id] } : {}),
            description: 'cold — not loaded; routing here wakes the session',
            ...(asleepOf(id)?.workspace !== undefined ? { workspace: asleepOf(id).workspace } : {}),
        }));
    }
    /**
     * One line of recent activity: the newest user or assistant text,
     * whitespace-collapsed and truncated.
     * @param agent - the session whose event log is scanned.
     * @returns the excerpt, or a placeholder for a fresh session.
     */
    // Memoized per agent: quiet sessions with no text events would otherwise
    // rescan their whole (multi-MB) event arrays on every panel poll. The
    // cache invalidates when the log grows or its tail event object changes;
    // the backward scan itself stops after RECENT_ACTIVITY_SCAN_LIMIT events
    // so a textless log costs one bounded pass, not a full walk.
    const recentActivityCache = new WeakMap();
    const RECENT_ACTIVITY_SCAN_LIMIT = 500;
    function recentActivityOf(agent) {
        const length = sessionEventCountOf(agent);
        const tail = length > 0 ? sessionEventAtOf(agent, length - 1) : undefined;
        const cached = recentActivityCache.get(agent);
        if (cached !== undefined && cached.length === length && cached.tail === tail)
            return cached.value;
        const events = sessionEventsOf(agent);
        const floor = Math.max(0, events.length - RECENT_ACTIVITY_SCAN_LIMIT);
        let value = 'no activity yet';
        for (let index = events.length - 1; index >= floor; index -= 1) {
            const event = events.at(index);
            if (event === undefined)
                continue;
            const blocks = event.type === 'user/message'
                ? event.data?.content
                : event.type === 'assistant/message'
                    ? event.data?.message?.content
                    : undefined;
            if (blocks === undefined)
                continue;
            let snippet = '';
            for (const block of blocks) {
                if (block?.type !== 'text' || typeof block.text !== 'string' || block.text === '')
                    continue;
                const part = collapseSummary(block.text, 160 - snippet.length);
                if (part === '')
                    continue;
                snippet = snippet === '' ? part : `${snippet} ${part}`.slice(0, 160);
                if (snippet.length >= 160)
                    break;
            }
            if (snippet !== '') {
                value = snippet;
                break;
            }
        }
        recentActivityCache.set(agent, { length, tail, value });
        return value;
    }
    /**
     * #19 D2: apply the owner-level excerpt knob to a session-team
     * description at the card face. 'full' keeps the verbatim excerpt;
     * 'masked' reduces to a shape-only prefix (16 chars — enough to
     * recognize, not enough to read); 'off' omits the field entirely.
     */
    function exposureDescription(description) {
        if (config.exposureExcerpt === 'off')
            return undefined;
        if (config.exposureExcerpt === 'masked')
            return `${description.slice(0, 16)}${description.length > 16 ? '…' : ''}`;
        return description;
    }
    /**
     * Join one live top-level session: its team dispatches direct routes and
     * rides the announced card from this moment.
     * @param agent - the session to join.
     */
    function mountSessionNode(agent) {
        sessionNodes.set(String(agent.id), agent);
        // A team session that just loaded catches up the model the team set for it (design M11: after the host wakes its
        // sessions) - the start-time pass may have run before this session existed (review of #566 third round). Through the
        // late-bound handle: this function runs before the teams registry's const initializes (a TDZ crash, review four).
        teamsHandle?.ofSession(String(agent.id))?.applyModelFor(String(agent.id));
        sayKept(String(agent.id));
    }
    /** Agents already checked for interrupted unclaimed messages on load (at most once per live Agent instance). */
    const interruptedChecked = new WeakSet();
    const GOAL_PICKUP_YIELD_MS = 60_000;
    /** After an agent finishes loading and reaches idle, resume once if its last turn ended before `step/start` (`interrupted` or `aborted/disposed`) and left returned messages queued. */
    function scheduleInterruptedResume(agent) {
        if (interruptedChecked.has(agent))
            return;
        interruptedChecked.add(agent);
        const id = String(agent.id);
        const goalPickupSoon = () => {
            const now = Date.now();
            const told = goalPickup?.told(id);
            if (typeof told?.next === 'number')
                return told.next - now <= GOAL_PICKUP_YIELD_MS;
            if (told === undefined) {
                const rec = goalStore?.get(id);
                if (rec !== undefined) {
                    const recent = (rec.resumes ?? []).filter(t => now - t < RESTART_COOLDOWN_MS);
                    if (now - rec.at <= RESTART_MAX_AGE_MS && recent.length < RESTART_MAX_IN_WINDOW)
                        return true;
                }
            }
            return false;
        };
        const gone = () => wakeCoordinator.disposed || liveRoots.get(id) !== agent || unloading.has(id) || archivedSessionFilter()?.(id) === true || resets?.shut(id) === true;
        /** Whether words were put back that are to wait for a person. */
        let waitOn = false;
        const back = () => {
            const noted = waitedAtStop.get(id);
            if (noted === undefined || gone())
                return;
            const { words, begins } = givenUpAtStop(sessionEventsView(agent.session), noted.words);
            if (words.length > 0) {
                // Those of a session that was at rest waited for a person, and after a long time all do.
                const wake = begins && noted.ran && Date.now() - noted.at <= RESTART_MAX_AGE_MS;
                waitOn = !wake;
                putBack(agent, words, wake, () => { markLineage(agent, 'relay'); });
                logger.info('a2a: put %d message(s) back for %s that waited when the host stopped', words.length, id8(id));
            }
            waitedAtStop.delete(id);
        };
        const run = () => {
            if (gone() || waitOn)
                return;
            const goalRunning = readGoalRunning(ctx.get('goals'), agent) === true || goalPickupSoon();
            const outcome = resumeInterruptedTurn(agent, { taint: () => { markLineage(agent, 'relay'); }, goalRunning });
            if (!outcome.ok)
                logger.warn(`a2a: interrupted resume on ${id8(id)} failed (${outcome.code}): ${outcome.error}`);
            else if (outcome.woken)
                logger.info('a2a: auto-resumed %s for %d interrupted message(s) (attempt %d)', id8(id), outcome.ids.length, outcome.attempts);
            else if (outcome.reason === 'retry-limit')
                logger.warn('a2a: interrupted message(s) on %s reached auto-resume limit; leaving queued for a person', id8(id));
        };
        const defer = () => { onceAfter(ctx, () => { unattended(logger, 'a2a: resume interrupted turn', run); }, 0); };
        // Also into one that is at work already.
        onceAfter(ctx, () => { unattended(logger, 'a2a: put back what waited when the host stopped', back); }, 0);
        const idle = agent.whenIdle;
        if (typeof idle === 'function')
            void Promise.resolve(idle.call(agent)).then(defer, () => { });
        else
            defer();
    }
    /** A session that is loaded is known here from now on: what comes for it finds it, and it has its node when it joined. */
    function takeUp(agent) {
        const id = String(agent.id), agents = ctx.get('agents');
        // #291: hosts without roots() (0.2.2-rc) resolve top-level via list()+delegation depth; never throws.
        // The plugin was unloaded or started anew while the host was loading it: whoever came after this one takes it up.
        if (wakeCoordinator.disposed || !config.sessionNodes || liveRoots.get(id) === agent || agents === undefined || !liveRootAgents(agents).some(root => root.id === agent.id))
            return;
        liveRoots.set(id, agent);
        loadedAt.set(agent, Date.now());
        idleReleased.delete(id);
        if (joinedSessions.has(id))
            mountSessionNode(agent);
        nodeBinder.mount(agent);
        // A wake for one that nothing may be said to yet has to make it whole first.
        const wake = resets?.shut(id) === true ? undefined : wakeCoordinator.arrived(id, agent);
        if (wake !== undefined)
            early.add(wake);
        scheduleInterruptedResume(agent);
    }
    /** Take these words out of where they wait for a session; `loaded` gives it as it has them in its queue. @returns false when they do not wait any more. */
    const takeOut = async (id, { key, text }, loaded) => {
        if (kept.drop(id, word => keptKey(word) === key))
            return true;
        const agent = await loaded(), delivery = taskLedger.deliveryByMessage(id, key)?.taskId;
        if (agent === undefined)
            throw new Error('the session could not be loaded');
        if (delivery === undefined)
            return takeOutOfQueue(ctx.get('sessionController'), id, key);
        if (await withdrawQueuedTask(delivery) !== 'removed')
            return false;
        // Work that was handed on is delivered under an id of its own: its header names the task.
        const taskId = STEER_HEADER.exec(text)?.[1] ?? delivery;
        unattended(logger, `a2a: the answer that ${taskId} was taken back`, () => { notTakenUp(agent, taskId); });
        return true;
    };
    const waiting = {
        stored: id => { const { queued, steered } = storedOf(id) ?? {}; return { nextTurn: queued, nextStep: steered }; },
        kept: id => kept.of(id),
        takeBack: (id, words) => takeOut(id, words, async () => { await awaken(id); return deliverableNode(id); }),
        noteRecalled: (id, said, delegateId) => {
            const raw = keptRecalled.get(id);
            const prev = Array.isArray(raw)
                ? raw.filter(e => e !== null && typeof e === 'object' && typeof e.said === 'string' && (e.delegateId === null || typeof e.delegateId === 'string'))
                : [];
            if (prev.some(e => e.said === said && e.delegateId === delegateId))
                return;
            keptRecalled.set(id, [...prev, { said, delegateId }].slice(-KEPT_RECALLED_CAP));
        },
        wasRecalled: (id, said, delegateId) => {
            const raw = keptRecalled.get(id);
            return Array.isArray(raw) && raw.some(e => e !== null && typeof e === 'object' && e.said === said && e.delegateId === delegateId);
        },
    };
    /** The sessions the host is at taking out of memory at a reset's word. */
    const leaving = new WeakSet();
    const loadAnew = async (id) => { await resets?.whole(id); return await resumeReleasedMember(wakeFace(), SessionId(id), IDLE_UNLOAD_RESUME_TIMEOUT_MS); };
    resets = new SessionResets({
        plugin: () => {
            const service = ctx.get(INPLACE_RESET_SERVICE), found = probeInplaceResetCapability({ service, packageVersion: readInstalledPackageVersion(memberResetPackagePaths()) });
            return found.available ? service : `this host has no plugin for resets that can be used (${found.reason}; ${found.minVersion} or later)`;
        },
        agent: id => ctx.get('agents')?.get(SessionId(id)),
        moving: id => wakeCoordinator.hasInFlight(id),
        mayNotLoad: id => { const admission = wakeCoordinator.check(id); return admission.allow ? undefined : refusedWake(admission.reason, admission.detail); },
        activity: async (id) => await ctx.waterfall.bind(ctx)('workspace/session-activity', { sessionId: id }, async () => []),
        schedules: () => { const service = ctx.get('schedule'); return service?.[cordisSymbols.original] ?? service; },
        projections: async (id, opts) => {
            const liveAgent = ctx.get('agents')?.get(SessionId(id));
            if (liveAgent === undefined && opts?.allowCache === true) {
                // Reading an asleep session for look() must not load its entire log into the host's heap when the persisted projection cache is fresh to the log tail.
                const persistence = ctx.get('sessionPersistence');
                const projCache = ctx.get('sessionProjectionCache');
                if (typeof persistence?.stat === 'function' && typeof projCache?.cachedSnapshot === 'function') {
                    const snap = await persistence.stat(SessionId(id));
                    const cached = snap === undefined ? undefined : projCache.cachedSnapshot(snap.header);
                    if (cached !== undefined && cached.values !== undefined && typeof snap?.eventCount === 'number' && snap.eventCount > 0 && cached.asOfSeq === snap.eventCount - 1) {
                        const { goal, modelSelection, inbox, permissions, plan } = cached.values;
                        const logPath = sessionLogOnDisk(id)?.path;
                        try {
                            const tail = logPath === undefined ? undefined : dshEventsPage(logPath, { limit: 100, chars: 1 }).events;
                            return { goal, modelSelection, inbox, permissions, plan, stopped: stoppedByHand(tail === undefined ? undefined : { events: tail }, resets?.restsSince(id)) };
                        }
                        catch { /* fall through to observeSession if the tail cannot be read directly */ }
                    }
                }
            }
            const read = await ctx.get('sessionQuery').observeSession(id);
            try {
                const { goal, modelSelection, inbox, permissions, plan } = read.projections.values;
                return { goal, modelSelection, inbox, permissions, plan, stopped: stoppedByHand(read, resets?.restsSince(id)) };
            }
            finally {
                read[Symbol.dispose]();
                if (liveAgent === undefined)
                    went();
            }
        },
        afterLook: id => { if (!liveRoots.has(id) && !wakeCoordinator.hasInFlight(id))
            went(); },
        goals: () => ctx.get('goals'),
        hasModel: async (choice) => await ctx.get('llm').resolveCallConfig(choice),
        may: permission => ctx.get('permissionPresets')?.names.includes(permission) === true,
        permit: ({ session }, permission) => {
            const presets = ctx.get('permissionPresets');
            presets.set(session, permission);
            if (presets.current(session) !== permission)
                throw new Error('the host kept another one');
        },
        // The plan mode belongs to the session's preset: only its command is there for everybody.
        plan: async (agent) => {
            const commands = ctx.get('commands');
            const ran = await commands?.execute(agent, '/plan', [], new AbortController().signal);
            if (ran?.result.kind !== 'success')
                throw new Error(ran?.result.text ?? 'the session has no plan mode now');
        },
        // As when a session is unloaded: whoever wants it awake waits, and what is said to it is kept (#1488).
        alone: async (id, work) => {
            let over = false;
            try {
                await wakeCoordinator.holdDuring(id, async () => {
                    unloading.add(id);
                    try {
                        await work();
                    }
                    finally {
                        unloading.delete(id);
                    }
                    return over = true;
                }, async () => await loadAnew(id));
            }
            catch (error) {
                if (!over)
                    throw error;
            } // else whoever waited for the session hears by itself that it could not be loaded
            finally {
                sayKept(id);
            }
        },
        load: async (id) => await loadAnew(id),
        letGo: async (id) => {
            const agent = ctx.get('agents')?.get(SessionId(id));
            if (agent === undefined)
                return true;
            // The host may be at it for longer than anybody waits: it is not asked once more meanwhile, nor waited for again.
            if (!leaving.has(agent)) {
                leaving.add(agent);
                // When something goes wrong with it the host has often taken it off its lists before.
                await within(releaseIdleRuntime(ctx, cordisSymbols, id).catch((error) => { logger.warn(`a2a: taking a session that a reset had built out of memory: ${String(error)}`); }).finally(() => { leaving.delete(agent); }), IDLE_UNLOAD_RELEASE_TIMEOUT_MS);
            }
            return ctx.get('agents')?.get(agent.id) !== agent;
        },
        // Work that waited is answered for by what the session says after it read it: that is looked for from the new beginning.
        emptied: id => { goalPickup?.forget(id, true); for (const entry of pendingFinals.get(id) ?? [])
            Object.assign(entry, { sinceEvents: 0, scannedTo: 0, consumedAt: undefined }); },
        waiting: id => wordsFor({ ...waiting, agent: deliverableNode }, id)?.length ?? 0,
        takeBack: (id, words) => takeOut(id, words, async () => ctx.get('agents')?.get(SessionId(id)) ?? await loadAnew(id)),
        kept, say: (agent, word) => { sayWord(agent, word); },
        last: new SessionFile({ path: join(home, 'a2a', 'session-resets.json'), what: 'the resets of sessions', warn: message => { logger.warn(message); } }),
        warn: message => { logger.warn(message); },
    });
    /** What the neighbours' cards tell of who is there. */
    let neighbours = async () => [];
    /** For the first two minutes a session that is not loaded is not a problem: the host may still be putting itself together. */
    const bootStartedAt = Date.now();
    if (config.sessionNodes) {
        // Track live top-level sessions for the join surface; joining is
        // explicit (the sidebar control), never automatic. A throwing
        // agent/created listener vetoes publication, so tracking is strictly
        // side-effect-only.
        ctx.on('agent/created', ({ agent }) => { takeUp(agent); return undefined; });
        // The host opens its watchers on a folder's skills in the turn that first needs them, and keeps them. What is opened in a
        // session's turn holds on to the session, which then stays in memory when it sleeps. Asked for here, they are no session's.
        const openSkillWatchers = async (agent) => {
            if (isDeskSessionId(String(agent.id)))
                return;
            const skills = ctx.get('skills');
            const cwd = ctx.get('workingDirectory')?.get(agent.session);
            if (cwd !== undefined)
                await ctx.get('agents')?.withoutInitiator(() => skills?.list({ cwd, scope: agent }));
        };
        ctx.on('agent/created', ({ agent }) => { void openSkillWatchers(agent).catch(() => { }); return undefined; });
        ctx.on('agent/disposed', ({ agent }) => {
            const root = liveRoots.delete(String(agent.id));
            if (joinedSessions.has(String(agent.id))) {
                droppedAt.set(String(agent.id), Date.now());
                sessionLogHeapBytes(String(agent.id));
            }
            // It may have been renamed while it was loaded, or be younger than the last look at the host's list: that is read again, and until then says what it said last.
            const said = stored.get(String(agent.id));
            if (said !== undefined)
                stored.set(String(agent.id), { ...said, queued: undefined, steered: undefined, old: true });
            if (root)
                storedAskedAt = 0;
            nodeBinder.forget(String(agent.id));
            // Disposal unmounts the runtime node; the persisted intent stays for
            // the remount above (leave is the only intent remover).
            sessionNodes.delete(String(agent.id));
            nudgeBudget.delete(String(agent.id));
            went(String(agent.id));
        });
        for (const agent of liveRootAgents(ctx.get('agents'))) {
            liveRoots.set(String(agent.id), agent);
            idleReleased.delete(String(agent.id));
            if (joinedSessions.has(String(agent.id)))
                mountSessionNode(agent);
            nodeBinder.mount(agent, { atFrozen: true });
            scheduleInterruptedResume(agent);
        }
        {
            // Archive pruning rides the loader tree's settlement: the workspace registry may activate after this row in the
            // same tree, and an apply-time snapshot would not see it. Only whoever was at work when the host was stopped,
            // with something waiting, is loaded here, one after the other, and gets it (`scheduleInterruptedResume`). Whoever else is not
            // loaded sleeps (`asleepNow`) and is woken by what comes for it.
            const prune = () => {
                pruneArchivedJoins();
                pruneCanvasMemberships();
                // What the host has stored of them is asked for now: a name, a preset or a folder is known before anybody needs it. So is what their logs take.
                for (const id of joinedSessions.list()) {
                    storedOf(id);
                    sessionLogHeapBytes(id);
                }
                const waited = [...waitedAtStop].flatMap(([id, { at, ran }]) => ran && Date.now() - at <= RESTART_MAX_AGE_MS ? [id] : []);
                unattended(logger, 'a2a: what waited when the host stopped', async () => { for (const id of waited)
                    if (!wakeCoordinator.disposed)
                        await wakeForGoal(id); });
            };
            const settled = ctx.get('loader')?.await();
            if (settled === undefined)
                prune();
            else
                void settled.then(() => {
                    if (!wakeCoordinator.disposed)
                        unattended(logger, 'a2a: the look for archived sessions', prune);
                }, () => { });
        }
        // Cold-row ids are the expensive half of the state read: enumerating
        // the persistence layer walks every stored session's metadata, and the
        // panel polls this route every 2s. Stale-while-revalidate: the first
        // read after boot pays one enumeration to seed the snapshot; every later
        // read serves the snapshot synchronously (fresh within the TTL, stale
        // past it while a single-flight background refresh runs) — the polled
        // handler never blocks on the persistence layer again. A rejecting list
        // degrades to the previous snapshot instead of an unhandled rejection.
        let coldRowsCache;
        let coldRowsRefresh;
        const refreshColdIds = () => {
            if (coldRowsRefresh !== undefined)
                return coldRowsRefresh;
            const persistence = ctx.get('sessionPersistence');
            if (persistence === undefined)
                return Promise.resolve();
            coldRowsRefresh = persistence.list()
                .then(snapshots => {
                coldRowsCache = { at: Date.now(), ids: new Set(snapshots.map(snapshot => String(snapshot.header.id)).filter(id => !isDeskSessionId(id))) };
            })
                .catch(() => {
                // Keep serving the last snapshot; the next expiry retries.
            })
                .finally(() => {
                coldRowsRefresh = undefined;
            });
            return coldRowsRefresh;
        };
        const coldJoinedIds = async () => {
            if (coldRowsCache === undefined) {
                await refreshColdIds();
                // The refresh assigns inside a closure, so the outer narrowing does
                // not follow it — re-read through an explicitly typed view.
                return coldRowsCache?.ids ?? new Set();
            }
            if (Date.now() - coldRowsCache.at >= config.stateColdRowsTtlMs)
                void refreshColdIds();
            return coldRowsCache.ids;
        };
        // Peer-side rows for the panel, grouped there by origin: the sweep is
        // real network work, so a shared window serves the 2s panel poll without
        // hammering peers. The state read answers synchronously from the cache
        // (never awaiting inside the handler) and kicks a background refresh when
        // stale — the next poll picks the fresh rows up. With the shared card
        // cache serving the sweep\x27s fetches, the window length is pure cadence:
        // remoteRowsTtlMs (default 15s) spaces the real network activity while
        // staying well inside a peer restart\x27s noticeability. Single-flight: a
        // refresh already in flight serves every poll that arrives before it
        // settles — no stacked sweeps.
        let remoteRowsCache;
        let remoteRowsInFlight;
        const refreshRemoteRows = () => {
            const now = Date.now();
            if (remoteRowsCache !== undefined && now - remoteRowsCache.at < config.remoteRowsTtlMs)
                return;
            if (remoteRowsInFlight !== undefined)
                return;
            remoteRowsInFlight = listDirectoryTeams(false)
                .then(all => {
                remoteRowsCache = {
                    at: now,
                    rows: all
                        .filter(row => row.local !== true)
                        .map(row => ({ team: row.team, name: row.name, ...(row.memberRef !== undefined ? { memberRef: row.memberRef } : {}), ...(row.ownerRef !== undefined ? { ownerRef: row.ownerRef } : {}), ...(row.origin !== undefined ? { origin: row.origin } : {}), ...(row.via !== undefined ? { via: row.via } : {}), ...(row.workspace !== undefined ? { workspace: row.workspace } : {}), harness: row.harness, ...(row.legacy === true ? { legacy: true } : {}), ...(row.unreachable === true ? { unreachable: true } : {}), ...(row.offline === true ? { offline: true } : {}) })),
                };
            })
                .catch(() => { })
                .finally(() => {
                remoteRowsInFlight = undefined;
            });
        };
        neighbours = async () => {
            refreshRemoteRows();
            // What was read a while ago is not told as what is so now: the new look is waited for, though not for long.
            if (Date.now() - (remoteRowsCache?.at ?? 0) > 60_000)
                await Promise.race([remoteRowsInFlight, new Promise(go => { setTimeout(go, 3_000).unref(); })]);
            return (remoteRowsCache?.rows ?? []).map(({ via = '', ...row }) => ({ ...row, home: originOf(via) }));
        };
        // #990 Slice 1/2: opt-in member session reset candidate reader (30s cache) + Slice 2 execution runner (both default off).
        const memberResetLiveSessionOf = (id) => sessionNodes.get(id) ?? (() => { try {
            return ctx.get('agents')?.get(SessionId(id));
        }
        catch {
            return undefined;
        } })();
        let memberResetCacheVersion = 0;
        const memberSessionResetRunner = new MemberSessionResetRunner({
            enabled: () => config.superagentMemberSessionResetEnabled === true,
            execute: () => config.superagentMemberSessionResetExecute === true,
            logMiB: () => config.superagentMemberSessionResetLogMiB ?? 0,
            maxAgeHours: () => config.superagentMemberSessionResetMaxAgeHours ?? 0,
            statePath: join(home, 'a2a', 'member-session-reset.json'),
            service: () => ctx.get(INPLACE_RESET_SERVICE),
            packageVersionPaths: memberResetPackagePaths,
            workloads: () => superagentTeams?.localMemberResetWorkloads() ?? [],
            logSizes: () => new Map(scanSessionLogList().map(row => [row.id, row.sizeBytes])),
            sessionOf: memberResetLiveSessionOf,
            archived: id => archivedSessionFilter()?.(id) === true,
            materializing: id => wakeCoordinator.hasInFlight(id),
            seatQueues: id => { const agent = memberResetLiveSessionOf(id); return agent === undefined ? undefined : seatQueuesOf(agent); },
            jobsService: () => ctx.get('jobs'),
            castQueueService: () => ctx.get('promptTemplates'),
            goalsService: () => ctx.get('goals'),
            resolveAgent: async (id) => {
                const face = wakeFace();
                if (face === undefined)
                    return { error: { message: 'sessionController unavailable' } };
                return face.resolveAgent(SessionId(id));
            },
            logger,
            onAttempt: () => { memberResetCacheVersion += 1; },
        });
        if (config.superagentMemberSessionResetEnabled === true && config.superagentMemberSessionResetExecute === true) {
            ctx.effect(() => {
                const timer = setInterval(() => { void memberSessionResetRunner.runOnce(); }, MEMBER_SESSION_RESET_SWEEP_INTERVAL_MS);
                timer.unref();
                return () => { clearInterval(timer); };
            }, 'a2a: member session reset runner');
        }
        // #990: unload the runtimes of idle sessions, unless superagentIdleUnload: false, the rollback switch, and ask again for
        // whoever was told something and is not loaded.
        ctx.effect(() => {
            let running = false;
            const timer = setInterval(() => {
                if (running)
                    return;
                running = true;
                unattended(logger, 'a2a: the look for idle sessions', () => runIdleUnloadOnce().finally(() => { running = false; }));
            }, IDLE_UNLOAD_SWEEP_INTERVAL_MS);
            timer.unref();
            return () => { clearInterval(timer); };
        }, 'a2a: member idle unload');
        /** Which sessions took a task and still owe its receipt, as the reminders count it: a task nobody expects a receipt for owes nothing. */
        const owing = () => {
            try {
                const ids = new Set(taskLedger.list().filter(row => reconciliationDue(row) || receiptDeliveryBlocked(row)).map(row => activeDelegationHolder(row).sessionId ?? String(exactReminderTarget(row)?.id)));
                return id => ids.has(id);
            }
            catch {
                return () => undefined;
            }
        };
        const runIdleUnloadOnce = async () => {
            const { unloaded } = await runIdleUnloadSweep({
                enabled: () => idleUnloadEnabled(config.superagentIdleUnload),
                thresholdMs: (config.superagentIdleUnloadMinutes ?? 15) * 60_000,
                releaseTimeoutMs: IDLE_UNLOAD_RELEASE_TIMEOUT_MS,
                awake: why => { awakeWhy = why; },
                members: () => collectIdleUnloadMembers({
                    // One that leaves the network while its unload hangs still counts as unloading.
                    sessions: () => [...new Set([...joinedSessions.list(), ...unloading])],
                    workloads: () => superagentTeams?.localMemberResetWorkloads() ?? [],
                    sessionOf: memberResetLiveSessionOf,
                    archived: id => archivedSessionFilter()?.(id) === true,
                    materializing: id => wakeCoordinator.hasInFlight(id),
                    unloading: id => unloading.has(id),
                    seatQueues: id => { const agent = memberResetLiveSessionOf(id); return agent === undefined ? undefined : seatQueuesOf(agent); },
                    jobsService: ctx.get('jobs'),
                    goalsService: ctx.get('goals'),
                    eventsOf: agent => agent === undefined ? undefined : sessionEventsOf(agent),
                    unsettled: owing(),
                    // #1488: a member the wake guard would not load again (excluded, or its log alone fills the wake budget) stays
                    // loaded: unloaded, the work that comes for it could not wake it.
                    wakeRefusal: id => wakeCoordinator.lastingRefusal(id)?.reason,
                    subagentRunning: id => [...subagentRuns.values()].includes(id),
                    armedRelease: id => armedRelease(id),
                    hostingTerminal,
                    openInPage: id => Date.now() - (openInPageAt.get(id) ?? 0) < OPEN_IN_PAGE_MS,
                    loadedAtMs: agent => loadedAt.get(agent),
                    goalPickup: id => goalPickup?.told(id)?.next !== undefined,
                }),
                // #1488: the wake slot is held for the whole release, and the resume is owed only to a wake
                // that actually waited — with nobody waiting the member stays released, and marked as asleep.
                // The real-host probe runs this same function.
                release: async (id) => {
                    const member = memberResetLiveSessionOf(id);
                    const shown = member === undefined ? {} : {
                        name: nodeMetadataOf(member).name, workspace: nodeMetadataOf(member).workspace, preset: sessionPresetOf(id), title: titleOf(id), tools: toolsOf(member),
                        // Its team's observer reads them; for any other session they would only take memory.
                        recent: superagentTeams?.ofSession(id) === undefined ? undefined : projectRecentTranscriptEvents(sessionEventsOf(member), { maxTurns: OBSERVER_CONTEXT_TURNS_MAX }), stopReason: lastTurnReason(sessionEventsOf(member)),
                    };
                    // The host takes the session's row off the open pages with its runtime. A sleeping member is one the owner still
                    // opens and writes to, so the last row the host sent for it goes back.
                    let row;
                    const stopReading = ctx.on('api-session/added', summary => { if (String(summary.sessionId) === id)
                        row = summary; });
                    const outcome = await releaseMemberRuntime({
                        coordinator: wakeCoordinator,
                        nodeOf: id => memberResetLiveSessionOf(id),
                        // A terminal may have opened while the sweep waited for the wake slot.
                        isIdle: agent => agent.status === 'idle' && !hostingTerminal(String(agent.id)),
                        eventsOf: agent => sessionEventCountOf(agent),
                        seatQueues: id => { const agent = memberResetLiveSessionOf(id); return agent === undefined ? undefined : seatQueuesOf(agent); },
                        unloading,
                        // The list of stored sessions may be older than the session is.
                        forget: memberId => { goalPickup?.forget(memberId); sessionNodes.delete(memberId); liveRoots.delete(memberId); idleReleased.set(memberId, { since: Date.now(), ...shown }); coldRowsCache?.ids.add(memberId); },
                        releaseIdleRuntime: memberId => releaseIdleRuntime(ctx, cordisSymbols, memberId),
                        resume: loadAnew,
                        log: message => logger.info('a2a: %s', message),
                    }, id);
                    stopReading();
                    if (!idleReleased.has(id))
                        return outcome;
                    if (row !== undefined)
                        ctx.emit('api-session/added', row);
                    // It sleeps: a load somebody waited for meanwhile may have failed, the unload did not.
                    return { ok: true };
                },
                log: message => logger.info('a2a: %s', message),
            });
            if (unloaded.length > 0)
                await new Promise(resolve => { setTimeout(resolve, IDLE_UNLOAD_SETTLE_MS).unref(); });
            if (wakeCoordinator.disposed)
                return;
            if (idleUnloadEnabled(config.superagentIdleUnload))
                wakeCoordinator.giveBack(0.5);
            // One that left the network does not sleep any longer, and hears nothing later. A joined.json that cannot be read says nothing of who left.
            for (const id of joinedCorruptHold ? [] : [...idleReleased.keys(), ...kept.sessions(), ...keptRecalled.keys()])
                if (!joinedSessions.has(id)) {
                    idleReleased.delete(id);
                    keptRecalled.delete(id);
                    const words = kept.take(id).length;
                    if (words > 0)
                        logger.info(`a2a: seat ${id8(id)} left the network, and what was kept for it is dropped (${String(words)})`);
                }
            for (const id of counted.keys())
                if (sessionLogOnDisk(id) === undefined)
                    counted.delete(id);
            if (!joinedCorruptHold) {
                for (const map of [droppedAt, openInPageAt])
                    for (const id of map.keys())
                        if (!liveRoots.has(id) && !joinedSessions.has(id))
                            map.delete(id);
            }
            // A session told something while it was being unloaded, or whose wake was refused, is asked awake again.
            for (const id of kept.sessions())
                sayKept(id);
        };
        const cachedMemberSessionResetRead = createCachedMemberSessionResetReader(() => collectMemberSessionResetReading({
            enabled: config.superagentMemberSessionResetEnabled === true, logMiB: config.superagentMemberSessionResetLogMiB ?? 0, maxAgeHours: config.superagentMemberSessionResetMaxAgeHours ?? 0,
            service: ctx.get(INPLACE_RESET_SERVICE), packageVersionPaths: memberResetPackagePaths(),
            workloads: () => superagentTeams?.localMemberResetWorkloads() ?? [], logSizes: () => new Map(scanSessionLogList().map(row => [row.id, row.sizeBytes])),
            sessionOf: memberResetLiveSessionOf, archived: id => archivedSessionFilter()?.(id) === true, materializing: id => wakeCoordinator.hasInFlight(id),
            seatQueues: id => { const agent = memberResetLiveSessionOf(id); return agent === undefined ? undefined : seatQueuesOf(agent); },
            jobsService: ctx.get('jobs'), castQueueService: ctx.get('promptTemplates'), goalsService: ctx.get('goals'),
            lastResetAt: id => memberSessionResetRunner.lastResetAtOf(id),
            degradedSession: id => memberSessionResetRunner.isSessionDegraded(id),
        }), { version: () => memberResetCacheVersion });
        const readMemberSessionReset = () => {
            const base = cachedMemberSessionResetRead();
            return config.superagentMemberSessionResetEnabled === true && config.superagentMemberSessionResetExecute === true
                ? { ...base, mode: 'execute', execution: memberSessionResetRunner.status() }
                : base;
        };
        whenWebServerSettled((webServer) => {
            // gh#77 B1: the admin faces live in src/faces/admin.ts.
            registerAdminFaces(webServer, {
                reminderDiagnostics: () => ({ ...idleReminders.diagnostics }),
                nudgeEscalations: () => nudgeObservations.snapshot(),
                sentFromPage: () => sidebarSends.of(''),
                ownerConsentWaiting: () => structuredConsent ? consentWaiting(consentGate.list().filter(record => deadConsent(record) === undefined), Date.now(), consentGate.loadError !== undefined) : undefined,
                a2aDirPrivacy, ctx, config, logger, home, session, lanIp, PLUGIN_VERSION, controlRoute, clientRoute, peerDoor: () => peerDoor.report(), addressShut: () => ownAddressShut, controlTrustedWithoutKey, readJsonBody, peerFetch, peerStore, peerLinkState, originClaimHeaders, refreshRemoteRows, joinedSessions, cliDeposits, canvasStore, revokeCanvasMember, canvasMigrationState, canvasMemberForWrite, cliHomeForAdd, cliHomeOptions, layoutStore, taskLedger, idempotencyStore, inFlightRoutes, recentActivity, teamAuditRing, reportRing, sessionNodes, liveRoots, mountSessionNode, unloadedSessions, joinedUnloaded: sessionLogHeapBytes, coldJoinedIds, asleepOf: id => { const known = asleepOf(id); return known?.since === undefined && asleepNow(id) ? { ...known, since: droppedAt.get(id) ?? bootStartedAt } : known; }, awakeWhyOf: id => awakeWhy.get(id), openInPage: ids => { for (const id of ids)
                    if (liveRoots.has(id))
                        openInPageAt.set(id, Date.now()); }, wakeGuard: () => wakeCoordinator.snapshot(), parkedFollowups: () => parkedFollowups.observe(queues()), ticketDirs: () => ticketDirRetirer?.state(), teamRolePrompt: () => { const metrics = teamRoleResolver?.metrics(); if (metrics === undefined)
                    return undefined; const teamSessions = []; for (const [id, agent] of liveRoots)
                    if (superagentTeams?.ofSession(id) !== undefined)
                        teamSessions.push({ key: agent, events: sessionEventsOf(agent) }); return { ...metrics, providerCache: providerCacheTracker.summarize(teamSessions) }; }, superagentYgl: () => { if (superagentTeams === undefined)
                    return undefined; const hasToolOn = (id, name) => { try {
                    const agent = ctx.get('agents')?.get(SessionId(id));
                    return agent?.ctx?.tools?.get(name, scopeKeyOf(agent.ctx)) !== undefined;
                }
                catch {
                    return false;
                } }; return buildSuperagentYglState({ teams: superagentTeams.rows().flatMap(row => { const team = superagentTeams.get(row.id); if (team === undefined)
                        return []; const routerId = team.settings.router !== undefined && team.settings.router !== '' ? team.settings.router : null; const routerLoaded = routerId !== null && (liveRoots.has(routerId) || sessionNodes.has(routerId)); return [{ teamId: row.id === '' ? 'primary' : row.id, canvas: team.settings.canvas ?? null, routerSessionId: routerId, routerLoaded, routerPreset: routerId !== null ? (sessionPresetOf(routerId) ?? null) : null, routerRegisteredYglTools: routerId !== null ? YGL_WORK_TOOLS.filter(name => hasToolOn(routerId, name)) : [], routerExtraTools: team.settings.extraTools?.router ?? [], teamMcpServers: team.settings.mcp ?? [], teamMcpStatuses: team.mcp.status() }]; }) }); }, id8, sessionLabelOf, sessionTeamOf, localSessionOfHandle, canvasTeamsOfSession, nodeMetadataOf, canvasTeamOf, archivedSessionFilter, syncJoinedFromDisk, pruneArchivedJoins, pruneCanvasMemberships, verifyOriginClaim, callerLinkedToThisHost, cachedCardFetch, authorizationView,
                indexUrl: import.meta.url, enforceRefused,
                teamCanvasRefusal: (canvas, member) => superagentTeams?.canvasMemberRefusal(canvas, member, sessionPresetOf),
                sessionPresetOf, memberAccepting: memberAcceptState,
                rootChildrenOpen: canvas => { const open = new Map(); for (const row of superagentTeams?.all().find(team => team.settings.canvas === canvas)?.root.open() ?? [])
                    open.set(row.child, (open.get(row.child) ?? 0) + 1); return open; },
                rootIdentityOf: canvas => superagentTeams?.all().find(team => team.settings.canvas === canvas)?.a2a.address,
                rootChildRegistration: (canvas, childRef, rootHandle) => childRegistration({ keyOf: ref => canvasStore.ownerKeyOf(ref), ownKey: encodePublicKey(createPublicKey(nodePrivateKey)), cards: [...cardCache.values()].map(entry => ({ card: entry.card ?? {} })) }, childRef, rootHandle),
                canvasRoot: { store: canvasStore, zone: config.team, ownKey: encodePublicKey(createPublicKey(nodePrivateKey)),
                    localSuperagentCanvas: (name) => superagentTeams?.all().some(team => team.a2aAddress !== undefined && team.settings.canvas === name) === true,
                    peerCards: async () => (await freshCliHomeCards()).flatMap(row => row.card !== undefined ? [{ url: row.url, card: row.card, linked: row.linked }] : []) },
                admissionRecheck: (caller, handle, local, task) => {
                    const verdict = recheckCallerAdmission(linkRecheckRecords(), caller, handle, local);
                    // Owner ruling 2026-11-14 (option B): a linked host's session that asked a superagent team still counts as linked.
                    return verdict.ok || local ? verdict : superagentIntakeRecheck(caller, handle, task) ?? verdict;
                },
                forwardPreflight: async (req, handle, team, audience) => {
                    const audOrigin = audience === undefined ? undefined : originOf(audience);
                    const localCliProof = audOrigin === undefined
                        ? true
                        : audOrigin !== '' && requestAudiences(req, [ownCardUrl, ...config.originClaimAudiences ?? []], (config.originClaimUrl ?? '') === '').has(audOrigin);
                    const localTargetAvailable = (target) => {
                        const qualified = splitQualifiedMember(target);
                        const split = qualified === undefined ? splitCanvasOwner(target) : undefined;
                        const ownerFp = qualified?.fingerprint ?? split?.owner;
                        if (ownerFp !== undefined && ownerFp !== ownCanvasFingerprint)
                            return false;
                        const plain = qualified?.handle ?? split.team;
                        if (cliDeposits.get(plain) !== undefined)
                            return true;
                        if (resolveAgentForTeam(plain) !== undefined)
                            return true;
                        const isArchived = archivedSessionFilter();
                        if (joinedSessions.list().some(id => `${config.team}/${id8(id)}` === plain && isArchived?.(id) !== true))
                            return true;
                        if (plain === config.team && ([...sessionNodes.values()].some(a => isArchived?.(String(a.id)) !== true) || joinedSessions.list().some(id => isArchived?.(id) !== true)))
                            return true;
                        const canvasName = parseCanvasTeamName(plain);
                        if (canvasName !== undefined && canvasStore.hasTeam(canvasName)) {
                            if (canvasLiveAgent(canvasName) !== undefined)
                                return true;
                            const resolve = localHandleResolver();
                            return canvasStore.membersOf(canvasName).some(ref => {
                                const id = resolve(ref);
                                return id !== undefined && joinedSessions.has(id) && isArchived?.(id) !== true;
                            });
                        }
                        return false;
                    };
                    return await preflightDirectForward({
                        enabled: () => config.forwardDirect === true,
                        isolated: () => config.isolated,
                        deposited: h => cliDeposits.get(h) !== undefined,
                        localMatch: localTargetAvailable,
                        scope: (h, t) => ownerTeamScope ? forwardScope(cardAuthorizedSend, () => outboundScope(senderScopeRecords, h, h, t), h, t) : Promise.resolve({ ok: true }),
                        scopeHint: config.forwardDirectScopeHint,
                        candidates: async (t, failures, c) => {
                            const fetch = memoizedCardFetch();
                            return { urls: await directoryPeerCandidates(fetch, t, failures, { id: c, handle: c }), card: fetch };
                        },
                    }, { team, caller: handle, localCliProof });
                },
                // Production feedback 2026-11-14: the owner board's one-click suggestions for peer sessions that share a peer canvas
                // with local sessions but are declared nowhere here (kept cards that missed their last read give no hint).
                scopeHints: () => {
                    const resolve = localHandleResolver();
                    const raw = new Set(canvasStore.list().flatMap(name => canvasStore.rawMembersOf(name)));
                    return scopeHints({
                        cards: peerStore.list().flatMap(url => { const entry = cardCache.get(url); return entry?.card !== undefined && entry.missAt === undefined ? [{ url, card: entry.card }] : []; }),
                        resolveLocal: resolve,
                        joined: id => joinedSessions.has(id),
                        handleOf: id => `${config.team}/${id8(id)}`,
                        canvasesOf: id => canvasTeamsOfSession(id),
                        declared: ref => raw.has(ref),
                    });
                },
                get cardCache() { return cardCache; },
                get remoteRowsCache() { return remoteRowsCache; },
                get legacyInboundCount() { return legacyInboundCount; },
                originClaimWindowMeasure: () => windowMeasure.view(),
                toolCallCounts: () => ({ ...toolCallCounts.view(), progressiveDisclosureEnabled: config.superagentProgressiveDisclosure === true }),
                originClaimUnboundWindow: () => originClaimUnboundWindowStatus(),
                hostPackageDrift: readHostPackageDrift,
                sessionLogHealth: readSessionLogHealthReading,
                orphanSubprocess: readOrphanSubprocess,
                originClaimSources: () => originClaimSources(),
                memberSessionReset: readMemberSessionReset,
                get unboundInboundCount() { return unboundInboundCount; },
                get boundMissInboundCount() { return boundMissInboundCount; },
                get boundMissRecent() { return boundMissRecent; },
                get claimRejectsInboundCount() { return claimRejectsInboundCount; },
                get claimRejectsRecent() { return claimRejectsRecent; },
                get pairedPinCounts() { return pairedPinCounts; },
                get relayResultCounts() { return relayResultCounts; },
                get relayHopCounts() { return relayHopCounts; },
                get relayRollback() { return relayRollback; },
                get relayForwardCounts() { return relayForwardCounts; },
                get relayResultForwardCounts() { return relayResultForwardCounts; },
                get ownCardUrl() { return ownCardUrl; }, ownCanvasFingerprint,
                get ownerSeatNames() { return ownerSeatNames; },
                set ownerSeatNames(v) { ownerSeatNames = v; },
                get ownerTeamScope() { return ownerTeamScope; },
                set ownerTeamScope(v) { ownerTeamScope = v; },
                get ownerAnnounceRestartPending() { return ownerAnnounceRestartPending; },
                set ownerAnnounceRestartPending(v) { ownerAnnounceRestartPending = v; },
            });
            registerNodeFaces(webServer, { ctx, logger, nodeStore, bindings: nodeBindings, binder: nodeBinder, tasks: nodeTasks, reviews: nodeReviews, apiKey: () => config.apiKey, secretEqual, controlRoute, readJsonBody });
        });
    }
    if (config.announce) {
        whenWebServerSettled((webServer) => {
            const privateKey = nodePrivateKey;
            // The OriginClaim anchor URL: explicit config wins (loopback-bound
            // hosts behind a pocket tunnel must name their reachable card URL),
            // else the web server's own address.
            const bound = webServer.host;
            const urlOverride = config.originClaimUrl ?? '';
            ownCardUrlDefault = peerDoor.url(lanIp) ?? `http://${bound === '0.0.0.0' && lanIp !== '' ? lanIp : '127.0.0.1'}:${String(webServer.port)}`;
            ownCardUrl = urlOverride !== '' ? urlOverride : ownCardUrlDefault;
            const cardCore = () => ({
                name: config.agentName,
                session,
                team: config.team,
                // async: wait:false is honored (steer + delivered, no final hold);
                // the signed capability turns async dialing into a deterministic
                // check instead of a timeout race against pre-0.5.2 peers.
                // roster: kept although roster teams are removed (#282) — it says team-scope routing admission ships, and peers
                // read its absence as a legacy node (0.5.43 and older).
                // superagent named dispatch: a host running superagent teams reads a request's [A2A dispatch] line (for, rework), so a
                // requester (the workbench market) writes one only to a host that declares it — the same names a requester declares.
                // relayHop, relayPair, relayCheck (#1477): this host takes business, a pairing proposal and a link check through a
                // relay; a relay forwards each only to a host that declares it (docs/design/1477-relay-first-contact.md §2).
                capabilities: { harness: ownHarness(), route: true, async: true, roster: true, canvasMemberProvenance: true, sourcedFollowup: true, queuedTaskCancellation: true, taskHandoff: true, relayHop: true, relayPair: true, relayCheck: true, ...NET_CAPABILITY_BITS, ...(config.superagent === true ? { directedSeats: true, reworkReturns: true } : {}) },
                expiresAt: Date.now() + config.cardTtlMs,
                ...(records.length > 0 ? { records: [...records] } : {}),
            });
            let currentCard = signCard(cardCore(), privateKey);
            ownSignedCard = () => currentCard;
            // Re-sign at TTL/4: four publication opportunities per validity window
            // tolerate three lost refreshes (GNUnet zonemaster cadence).
            const refresh = repeatEvery(ctx, () => {
                unattended(logger, 'a2a: signing the card again', () => { currentCard = signCard(cardCore(), privateKey); });
            }, Math.max(1, Math.floor(config.cardTtlMs / 4)));
            ctx.effect(() => registerFace(webServer, {
                kind: 'exact',
                path: '/.well-known/agent-card.json',
                // gh#9+gh#10: the FULL card now requires a VERIFIED OriginClaim
                // envelope (four headers, card-key signature) — the v1 shape-only
                // named face (self-asserted zone via ?caller_session=/header)
                // closed with the envelope flip: shape NEVER substitutes for
                // signature (ruling's no-dual-track). Everything else gets the
                // MINIMAL discovery card.
                handler: async (req, res) => {
                    const send = (named, body_) => {
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body_), 'Cache-Control': 'private, no-store' });
                        res.end(body_);
                        void named;
                    };
                    const claim = await verifyOriginClaim(req);
                    // #312: signed discovery is a reduced face; it never requests a full-card callback.
                    const discoveryOnly = new URL(req.url ?? '/', 'http://x').searchParams.get('discovery') === '1';
                    // W3 (#18 half-side, 0.6.25): a VERIFIED envelope proves the
                    // caller holds a real node key — it does not prove a relationship
                    // with THIS host. The full card (sessionTeams/rosters =
                    // collaboration facts) additionally requires a LINK (same-host
                    // membership, canvas remote ref, or the caller's own card seeding
                    // us — see callerLinkedToThisHost). An unlinked-but-verified
                    // stranger gets the MINIMAL discovery card, #18 X1's shape.
                    // Interaction with the OriginClaim narrowing: the caller is a
                    // bare zone; linkage judges that zone face against our canvas
                    // remote refs, joined handles, and the caller card's peers.
                    const linkedCaller = claim.ok && callerLinkedToThisHost(claim.caller, claim.callerUrl, claim.card);
                    const showPeers = claim.ok && (configuredSeedCaller(claim.callerUrl) || linkedCaller);
                    const named = !discoveryOnly && linkedCaller;
                    // gh#7 G1 (review-seat R2 ruling): the card serves two faces.
                    // A NAMED caller — ?caller_session= or the X-A2A-Caller header in
                    // the zone or zone/id8 shape — gets the FULL card. An anonymous
                    // fetcher (or an invalid shape, fail-closed) gets the MINIMAL
                    // card: name/team/session/capabilities/records/signature stay.
                    // #312/#324 F1: peers requires a verified caller that we explicitly seed
                    // or already link; unrelated self-signed strangers get no topology.
                    // Meanwhile sessionTeams/lanIp are
                    // omitted — session membership is a collaboration
                    // fact, not a discovery fact. Named determination does NOT
                    // require a shared team (ruling text). The signature
                    // covers the same signed core either way; only the unsigned
                    // served-fresh fields differ.
                    const cardUrl = new URL(req.url ?? '/', 'http://x');
                    void cardUrl;
                    // The unsigned peers and sessionTeams fields carry this node's
                    // current peer set and joined sessions at serve time (between
                    // re-signs), so each card read spreads the publisher's latest
                    // view of the network. `version` and `lanIp` are likewise
                    // unsigned served-fresh facts: fleet auditability without SSH.
                    // Cold joined teams (intent remembered, agent not loaded) are
                    // advertised too: their routes are wake-on-route's to honor, and
                    // without the listing a cross-node caller has no candidate and
                    // the wake never fires.
                    // #1408: a joined seat running without its node is published as live, not left out of both kinds of row.
                    syncJoinedFromDisk();
                    syncJoinedLiveRoots();
                    // Discovery invisibility for unjoined sessions (owner ruling B,
                    // 2026-09-02): an unjoined session node is not advertised at all —
                    // peers neither see it in the card's sessionTeams nor can address
                    // it through the directory. Visibility follows membership: join
                    // and the node appears; leave and it vanishes from discovery.
                    const isJoinedNode = (agent) => {
                        try {
                            return joinedSessions.list().includes(agent.id);
                        }
                        catch {
                            return false;
                        }
                    };
                    // #19 D2: the excerpt knob rides the served-fresh rows at the
                    // card face — live nodes (nodeMetadataOf description) and cold
                    // rows alike. 'off' omits the field (undefined drops out).
                    const exposureRow = (team, meta) => {
                        const { description, ...rest } = meta;
                        const excerpt = exposureDescription(description ?? '');
                        return { team, ...rest, ...(excerpt !== undefined ? { description: excerpt } : {}) };
                    };
                    const sessionTeams = [
                        ...[...sessionNodes.values()].filter(isJoinedNode).map(agent => exposureRow(sessionTeamOf(agent), nodeMetadataOf(agent))),
                        ...unloadedRows().map(({ team, ...meta }) => exposureRow(team, meta)),
                        // gh#45/47: deposited CLI identities publish as directory rows —
                        // the fleet sees them as member cards (draggable = the operator
                        // link). Their "zone" is the agent-name. gh#47: an EXPIRED
                        // deposit stays as an OFFLINE row (tombstone) so the board keeps
                        // the member card grayed-but-present and canvas refs never
                        // dangle silently; re-publish (same handle) un-tombstones.
                        ...cliDeposits.directoryRows().map(row => exposureRow(row.team, { name: row.name, description: row.description, offline: row.offline, harness: row.harness })),
                    ];
                    const body = JSON.stringify({
                        ...currentCard,
                        // #324 F1: possession of an arbitrary self-signed identity is not a local relationship.
                        ...(showPeers ? { peers: peerStore.list() } : {}),
                        ...(named && sessionTeams.length > 0 ? { sessionTeams } : {}),
                        // gh#41 fleet planning (owner ruling: any peer composes and
                        // regulates): the host's own canvas org rides the FULL card as a
                        // served-fresh unsigned field — linked peers render each other's
                        // team structure on the planning board; the minimal face omits
                        // it exactly like sessionTeams. Members are CANONICALIZED to
                        // zone/id8 handles (local session ids translate to the node's
                        // session-team handle) — one form on the wire, so readers never
                        // mix id/handle shapes (owner: 数据对不上).
                        // gh#152: members are read through the local tiers' lens — one of
                        // this host's own handles resolves to the session it names, and
                        // the two stored shapes of one session publish as ONE handle.
                        ...(named ? { canvasOrg: canvasStore.list().map(name => ({ name, team: canvasTeamOf(name), ...(canvasStore.labelOf(name) !== undefined ? { label: canvasStore.labelOf(name) } : {}), members: [...new Set(canvasLocalMembersOf(name))].map(id => sessionNodes.has(id) || joinedSessions.has(id) ? `${config.team}/${id8(id)}` : id), ...((team => team?.a2aAddress !== undefined ? { superagentTeam: true, identity: team.a2aAddress } : {})(superagentTeams?.all().find(team => team.a2aAddress !== undefined && team.settings.canvas === name))), ...(canvasStore.isRoot(name) ? { root: true } : {}), ...((admits => admits.length > 0 ? { admits } : {})(superagentTeams?.all().find(team => team.a2aAddress !== undefined && team.settings.canvas === name)?.admittedRoots() ?? [])) })) } : {}),
                        ...(named && lanIp !== '' ? { lanIp } : {}),
                        ...(PLUGIN_VERSION !== '' ? { version: PLUGIN_VERSION } : {}),
                        description: `A2A node exposing team ${config.team}${named ? '' : ' (minimal card — OriginClaim envelope required for the full card: X-A2A-Caller/-Url/-Ts/-Sig signed with your card key)'}`,
                    });
                    send(named, body);
                },
            }), 'a2a: agent card route');
            ctx.effect(() => refresh, 'a2a: card refresh timer');
        }, () => {
            logger.warn('announce is on but no web server is composed; the agent card is not published');
        });
    }
    /**
     * Resolve the live agent for inbound steering: the initiator when
     * recoverable, else the first root that can be told something.
     * @returns the agent, or undefined when no agent is live.
     */
    function liveAgent() {
        const agents = ctx.get('agents');
        if (agents === undefined)
            return undefined;
        try {
            return agents.requireInitiator();
        }
        catch {
            return liveRootAgents(agents).find(root => !away(String(root.id)));
        }
    }
    /** Whether `caller` names exactly this agent's own session team — the
     * self-route shape. The bare-team fallback must never deliver a session's
     * dispatch back into itself: the sender would watch its own message
     * arrive as an [A2A direct], and armReceiptAutosend would bounce its
     * confused "this is just an echo" reply back as a synthetic receipt —
     * delivered:true plus a receipt for work nobody did (defect 2026-10-18:
     * the ygl-trees monitor self-echo). */
    function callerIsAgent(agent, caller) {
        return caller === `${config.team}/${agentId8(agent)}`;
    }
    /** Maximum pending owed tasks listed in a self-route refusal hint (ids + receipt targets only, never bodies). */
    const SELF_ROUTE_PENDING_CAP = 3;
    /** Honest refusal text for the self-route shape, shared by the sync, async,
     * handoff, and transport faces so all failures read identically. */
    const selfRouteText = (team, detail) => `Self-route refused: team "${team}" resolves to the issuing session itself — nothing was delivered (dispatching would loop your own message back to you with an echo and a synthetic auto-receipt).${detail !== undefined && detail !== ''
        ? ` ${detail}`
        : ` Route a concrete session team (e.g. ${config.team}/<id8>), a canvas team, or do the work inline.`}`;
    /** Receipt callback address for a local/inbound ledger row (never points back at the caller itself). */
    function selfRouteReceiptTarget(row, callerHandle) {
        const raw = row.auth?.receipt_target
            ?? row.sender?.face
            ?? row.sender?.id
            ?? (row.peer.startsWith('local:') ? row.peer.slice(6) : undefined);
        const target = typeof raw === 'string' ? raw.trim() : '';
        return target !== '' && target !== callerHandle ? target : undefined;
    }
    /** Whether a local/inbound ledger row is currently assigned to (held by) `agent`. */
    function taskAssignedToSession(row, agent) {
        if (row.direction !== 'inbound' && row.peer !== 'local')
            return false;
        const active = activeDelegationHolder(row);
        return active.holder === sessionTeamOf(agent) && (active.sessionId === undefined || active.sessionId === String(agent.id));
    }
    /** Build a self-route refusal with actionable receipt target guidance (task id + address only; never task bodies or other sessions' tasks). */
    function selfRouteRefusal(team, agent, message) {
        const callerHandle = sessionTeamOf(agent);
        const parsed = parseReceipt(message);
        const pendingRows = taskLedger.peek();
        if (parsed !== null) {
            const ownPending = pendingRows.find(row => row.taskId === parsed.taskId && taskAssignedToSession(row, agent));
            const ownArchived = ownPending === undefined
                ? taskLedger.archive().find(row => row.taskId === parsed.taskId && taskAssignedToSession(row, agent))
                : undefined;
            const matched = ownPending ?? ownArchived;
            const target = matched === undefined ? undefined : selfRouteReceiptTarget(matched, callerHandle);
            if (matched !== undefined && target !== undefined) {
                const settledNote = ownArchived !== undefined ? ' (already settled in local ledger)' : '';
                return {
                    ok: false,
                    code: -32000,
                    error: selfRouteText(team, `Task ${parsed.taskId} owes its receipt to "${target}"${settledNote}; route the receipt there instead of "${team}".`),
                    next: `a2a_route { team: "${target}", message: "[A2A receipt] task ${parsed.taskId} <one-line outcome>" }`,
                };
            }
        }
        const owed = [];
        for (const row of pendingRows) {
            if (row.status !== 'pending' || row.receiptExpected === false || !taskAssignedToSession(row, agent))
                continue;
            const target = selfRouteReceiptTarget(row, callerHandle);
            if (target === undefined)
                continue;
            owed.push({ taskId: row.taskId, target });
            if (owed.length >= SELF_ROUTE_PENDING_CAP)
                break;
        }
        if (owed.length > 0) {
            const list = owed.map(item => `${item.taskId} -> ${item.target}`).join(', ');
            const missing = parsed !== null ? `Task "${parsed.taskId}" was not found among tasks assigned to this session. ` : '';
            return {
                ok: false,
                code: -32000,
                error: selfRouteText(team, `${missing}Pending tasks this session owes a receipt for: ${list}.`),
                next: `a2a_route { team: "${owed[0].target}", message: "[A2A receipt] task ${owed[0].taskId} <one-line outcome>" }`,
            };
        }
        if (parsed !== null) {
            return {
                ok: false,
                code: -32000,
                error: selfRouteText(team, `Task "${parsed.taskId}" was not found among tasks assigned to this session, and this session has no pending receipts owed.`),
                next: `Call a2a_tasks to verify the task id and requester address, or call a2a_teams to pick another session handle ("${config.team}/<id8>").`,
            };
        }
        return {
            ok: false,
            code: -32000,
            error: selfRouteText(team),
            next: `Call a2a_teams and route to another session handle ("${config.team}/<id8>") or canvas team, or do the work inline.`,
        };
    }
    /**
     * Steer one relay-form user message into the agent; the caller owns
     * rejection handling.
     * @param agent - the steering target.
     * @param text - the fully formatted relay message.
     * @param sender - the sending peer's routable label, recorded on the source
     * so ui-chat renders the relay body ("来自 X" + full text) instead of an
     * opaque row; omitted when the sender is not meaningfully addressable.
     */
    const followupDelivery = new FollowupDelivery({
        ledger: taskLedger,
        taint: (target, localFrom) => { if (localFrom === undefined || nodeTaint.of(localFrom) !== '')
            markLineage(target, 'relay'); },
        warn: code => logger.warn('a2a: sourced followup (%s); check ledger persistence and original task', code),
        claimed: ({ taskId, sessionId }) => { taskBodies.taken(taskId, sessionId); },
    });
    const followupRelay = (agent, text, sender, localFrom, taskId, callerKey, taskExpected = true) => followupDelivery.deliver(agent, text, sender, localFrom, taskId, callerKey, taskExpected);
    function peerDeliveryStatus(id, message, binding) {
        const delivery = taskLedger.deliveryFor(peerDeliveryId(message, binding));
        return delivery?.sessionId === id && delivery.callerKey === binding && (delivery.state === 'enqueued' || delivery.state === 'claimed') ? 'queued' : 'unknown';
    }
    // superagent design v4, PR-B: superagent's domain engine in this host (on by default, idle until a team is bound). The router gets
    // candidate cards in its own session (host relay, not A2A) and decides only through the superagent_* tools.
    let staffing;
    // #903 P0 card: the node's blueprint cards, built with the builder face below (the teams' deps reach them lazily).
    let blueprintCards;
    let builderRequestsRef;
    let teamMcpTools;
    const transcriptCache = new TranscriptCache();
    // #967 S1: on unless the owner wrote false, also when the config reaches apply() without the schema's default filled in.
    const structuredConsent = config.superagentStructuredConsent !== false;
    // #967 S1 review: consent records survive a restart, so an upgrade or a restart does not strand a pending proposal.
    const consentGate = new StructuredConsentGate(undefined, join(home, 'a2a', 'superagent', 'consent.json'));
    if (consentGate.loadError !== undefined)
        logger.warn('a2a: %s', consentGate.loadError);
    // #967: a proposal that is over leaves nothing to decide. Its record is closed when it is withdrawn and before the owner's
    // consent face lists or decides; the state face only leaves it out. A keeper that fails leaves the records as they were.
    let issueDraftOpen;
    const deadConsent = (record) => {
        try {
            return deadProposal(record, { staffing: () => staffing, ruleChanges: () => superagentTeams?.all().map(team => team.ruleChanges), issueDraftOpen: id => issueDraftOpen?.(id) });
        }
        catch (error) {
            logger.warn('a2a: could not tell whether a consent record is still open: %s', String(error));
            return undefined;
        }
    };
    const closeDeadConsents = () => {
        try {
            consentGate.closeDead(deadConsent);
        }
        catch (error) {
            logger.warn('a2a: structured consent records were not closed: %s', String(error));
        }
    };
    // #961 S2: the resident section's resolver, once registered; a card drops its definitions only while this can render them.
    let teamRoleResolver;
    // #990: incremental per-session provider-cache counter so /__dsh_a2a/state polls never re-scan old history.
    const providerCacheTracker = createProviderCacheUsageTracker();
    // #1408: a team handover that finds its seat joined but not loaded wakes it; the handover still reports refused, and the
    // team's retry delivers as soon as the seat is up (materializeOnce).
    const wakeForHandover = createHandoverWake({
        joined: id => { syncJoinedFromDisk(); return joinedSessions.has(id); },
        archived: id => archivedSessionFilter()?.(id) === true,
        live: id => liveRoots.has(id) && (unloading.has(id) || resets?.shut(id) !== true),
        materialize: materializeOnce,
        woken: id => { logger.info(`a2a: seat ${id8(id)} woke for a team handover`); },
        warn: message => { logger.warn(message); },
    });
    // #1488: the host keeps answering with the disposing agent while a member's runtime is being unloaded, and drops its
    // inbox — a turn taken now would be accepted and never run. No node is handed out then: the turn is refused, the team
    // sends it again, and it runs once on the woken runtime. The real-host probe runs that same function.
    const deliverToSession = (id, text, meta, options) => {
        if (asleepNow(id) && meta === undefined && options?.oncePending !== true && options?.again !== true)
            return keepFor(id, text);
        return deliverToMember({
            deliver: agent => {
                let messageId;
                followupDelivery.deliver(agent, text, config.team, undefined, undefined, undefined, true, mid => { messageId = mid; options?.onMessageId?.(mid); }, options?.oncePending === true);
                return messageId !== undefined ? { ok: true, messageId } : true;
            },
            nodeOf: deliverableNode,
            wakeForHandover,
        }, id, text);
    };
    /** Say to a session what was kept for it. */
    const sayWord = (agent, word) => { if (typeof word === 'string')
        followupDelivery.deliver(agent, word, config.team, undefined, undefined, undefined, true);
    else
        agent.followup(word); };
    sayKept = id => {
        if (!kept.has(id))
            return;
        const agent = deliverableNode(id);
        if (agent === undefined) {
            wakeForHandover(id);
            return;
        }
        for (const word of kept.take(id)) {
            try {
                sayWord(agent, word);
            }
            catch (error) {
                logger.warn(`a2a: what ${id8(id)} was told while it slept was lost: ${String(error)}`);
            }
        }
    };
    for (const id of kept.sessions())
        if (liveRoots.has(id))
            sayKept(id);
    /** #1529 (review of #1532, B1, S3): each seat's latest request this process built, kept while it is idle-released. */
    const seatRequests = new SeatRequests();
    const superagentTeams = config.superagent === true ? new SuperagentTeams({
        home: join(home, 'a2a'), logger, memberAccepting, teamRoleInPrompt: config.superagentTeamRoleInPrompt === true,
        // #1308: the state document's keep window; 0 leaves the document growing as before.
        stateKeepDays: config.superagentStateKeepDays,
        teamRoleResident: teamRoleResidentProbe(() => teamRoleResolver),
        onTeamRoleFallback: () => { teamRoleResolver?.recordFallback(); },
        structuredConsent, consentGate,
        deliverToSession,
        peerTeamAddress: canvas => canvasTeamOf(canvas) + '@' + ownCanvasFingerprint,
        peerHostMatches: async (url, key) => (await fetchPeerCard(url))?.publicKey === key,
        // Both roots use this host's filesystem. Remote members have no shared-files authority.
        peerSharedFiles: (sender, recipient) => sessionNodes.has(sender) && sessionNodes.has(recipient),
        deliverPeerMessage: (id, message, binding) => {
            if (!memberAccepting(id))
                return 'refused';
            const agent = deliverableNode(id);
            if (agent === undefined || typeof agent.followup !== 'function')
                return 'refused';
            const task = peerDeliveryId(message, binding);
            try {
                followupRelay(agent, peerMessageText(message), message.sender, undefined, task, binding, false);
            }
            catch { /* The queue may already have accepted the stable message. */ }
            return peerDeliveryStatus(id, message, binding);
        },
        peerDeliveryStatus,
        awaken,
        interval: (fn, ms) => repeatEvery(ctx, fn, ms),
        // The team's A2A address (PR-B2b) is a CLI identity the a2a-net CLI runs against this very host.
        homeUrl: () => superagentHomeUrl,
        // T5-B: the idle sweep reads the same host's prompt-template self-check log, and only while that check is on.
        selfChecksOf: sessionId => readSelfChecks(ctx.get('promptTemplates'), sessionId),
        // #931 R2b: an `a2a_user` call is written to the owner-delegate audit before it runs, as the assistant's own (no delegate token is involved).
        assistantUserAudit: row => ownerDelegates.audit({ id: null, name: ASSISTANT_AUDIT_NAME }, { method: 'TOOL', url: ASSISTANT_AUDIT_PATH }, { caller: row.caller, action: row.action, target: row.target, argsDigest: row.argsDigest }),
        // #931 R2c: the team panel lists this team's `a2a_user` calls from the same audit file.
        assistantAuditRead: (match, limit) => readOwnerDelegateAudit(join(home, 'a2a', 'owner-delegates-audit.jsonl'), { match, limit }),
        // #902 S3: whether a local session is in a turn now, for trigger and idle releases. One that sleeps is not.
        sessionBusy: id => { const agent = sessionNodes.get(id); if (agent === undefined)
            return asleepNow(id) ? false : undefined; try {
            return agent.status === 'running';
        }
        catch {
            return undefined;
        } },
        // T5-A: dsh-prompt-templates' cast, reached through this plugin's own context so the plugin recognizes the caller.
        // #902 review (#910 B1): the plugin's declared cast capabilities (#89+); an older plugin declares none.
        castCapabilities: () => {
            const svc = ctx.get('promptTemplates');
            try {
                return typeof svc?.castCapabilities === 'function' ? svc.castCapabilities() : undefined;
            }
            catch {
                return undefined;
            }
        },
        castCard: input => {
            const svc = ctx.get('promptTemplates');
            return typeof svc?.cast === 'function' ? svc.cast(input) : undefined;
        },
        // #902 S2: the same plugin's author-session cards (write and delete), only when the service has them.
        cardDrafts: () => {
            const svc = ctx.get('promptTemplates');
            return typeof svc?.draftCard === 'function' && typeof svc.draftDelete === 'function' ? { draft: i => svc.draftCard(i), remove: i => svc.draftDelete(i), has: (author, id) => { try {
                    return typeof svc.templates === 'function' && svc.templates(author).some(t => t.id === id);
                }
                catch {
                    return true;
                } } } : undefined;
        },
        // #902 S1: the durable cast queue of the same plugin (0.23.1+): list and withdraw, only when the service has them.
        castQueue: () => {
            const svc = ctx.get('promptTemplates');
            return typeof svc?.castQueue === 'function' && typeof svc.castWithdraw === 'function' ? { list: f => svc.castQueue(f), withdraw: i => svc.castWithdraw(i) } : undefined;
        },
        claimAudience: () => (ownCardUrl !== '' ? originOf(ownCardUrl) : undefined),
        apiKey: () => config.apiKey,
        // PR-C2: remote members and served teams talk host to host, signed with this host's card key and bound to the body.
        signedPost: async (baseUrl, path, body) => {
            const target = baseUrl.replace(/\/$/, '') + path;
            const text = JSON.stringify(body);
            const reply = await peerFetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json', ...originClaimHeaders({ url: target, method: 'POST', body: text }) }, body: text, signal: AbortSignal.timeout(15_000) });
            if (!reply.ok) {
                void reply.body?.cancel().catch(() => { });
                return { ok: false, status: reply.status, error: `HTTP ${String(reply.status)}` };
            }
            try {
                const out = JSON.parse(await reply.text());
                return out !== null && typeof out === 'object' && !Array.isArray(out) ? out : { ok: false, error: 'not a JSON object' };
            }
            catch {
                return { ok: false, error: 'not JSON' };
            }
        },
        handleOf: id => `${config.team}/${id8(id)}`,
        localSessionOf: handle => localSessionOfHandle(handle),
        relayedMember: ref => relayPaired().some(host => canvasOwnerFingerprint(host.publicKey) === splitQualifiedMember(ref)?.fingerprint && straightUrl(host.publicKey) === undefined),
        onRolesChanged: () => { syncRoleTools(); },
        ensureYglProject: name => { void ensureTeamYglProject(name, { logger }); },
        yglCapabilities,
        originClaimSources: () => originClaimSources(),
        originClaimUnboundWindow: () => originClaimUnboundWindowStatus(),
        hostPackageDrift: readHostPackageDrift,
        sessionLogHealth: readSessionLogHealth,
        orphanSubprocess: readOrphanSubprocess,
        codeModeGap: () => ptcGap(ctx.get('tools')),
        seatRequest: id => seatRequests.read(id, sessionNodes.get(id), asleepNow(id), sessionPresetOf(id)),
        toolsRowMode: () => presentsByMode(ctx.get('tools')),
        yglReady: yglSettled,
        // Owner ruling 2026-11-18: what the team still owes a requester is read from this one ledger (the team identity publishes
        // with --owes, so each request it receives has an inbound row here); its own memory is only the fallback without a row.
        receiptLedger: task => taskLedger.inboundReceiptState(task),
        outboundStanding: task => taskLedger.outboundStanding(task),
        // Design v5: the team is a canvas team this host owns. Its local sessions in canvas order, and its remote session slots
        // with the key the canvas pinned and the base URL of the linked peer whose signed card carries that key.
        // Pi platform P1/P2/P3: whether a CLI handle is a Pi seat deposited here, and the mailbox delivery to one.
        piSeat: handle => piSeatAdmission(handle, cliDeposits.get(handle)),
        piDeliver: (handle, pinnedKey, text, ticketId, run) => {
            if (!piDeliverable(cliDeposits.get(handle), pinnedKey))
                return false;
            cliDeposits.mail(handle, 'superagent', text, undefined, { taskId: ticketId, ...(run !== undefined ? { contextId: run } : {}) });
            return true;
        },
        canvasLabel: name => canvasStore.labelOf(name),
        canvasTeam: name => {
            if (!canvasStore.hasTeam(name))
                return undefined;
            const ownKey = encodePublicKey(createPublicKey(nodePrivateKey));
            const local = canvasLocalMembersOf(name, true).filter(id => !id.includes('/'));
            const remote = canvasStore.membersOf(name).flatMap(ref => {
                // Pi platform P2/P3: a CLI handle with a pinned key is a Pi seat (only a seat's row is pinned); its home is this host.
                if (CLI_HANDLE_RE.test(ref)) {
                    const key = canvasStore.seatKeyOf(ref);
                    return key === undefined ? [] : [{ ref, key, url: '', platform: PI_PLATFORM }];
                }
                if (splitQualifiedMember(ref) === undefined)
                    return [];
                const key = canvasStore.ownerKeyOf(ref);
                if (key === undefined || key === ownKey || memberProvenance(ref, key, ownKey) !== 'confirmed-remote')
                    return [];
                const url = straightUrl(key) ?? [...cardCache.entries()].find(([, entry]) => entry.card?.publicKey === key)?.[0];
                return [{ ref, key, url: url !== undefined ? new URL(url).origin : '' }];
            });
            // superagent-root-team: a root's child teams are its workers too (kept apart from the canvas members).
            const children = canvasStore.isRoot(name) ? canvasStore.childrenOf(name).map(child => ({ ref: child.ref, slots: child.slots })) : [];
            return { local, remote, children };
        },
        admitAtChild: (childCanvas, rootHandle) => { superagentTeams?.all().find(team => team.settings.canvas === childCanvas)?.admitRequester(rootHandle); },
        canvasesOf: id => canvasTeamsOfSession(id),
        canvasNames: () => canvasStore.list(),
        presetOf: id => sessionPresetOf(id),
        cancelTurn: id => cancelAgentTurn(sessionNodes.get(id)),
        // Design D11: the latest message in the session that is not host context, when a person typed it. `source` is set by
        // the host on arrival; a nudge the plugin itself sends through the same RPC is marked by its rpcId.
        personMessage: id => { const agent = sessionNodes.get(id); return agent === undefined ? undefined : personMessageFrom(sessionEventsOf(agent)); },
        sessionName: sessionLabel,
        sessionLoaded: id => sessionNodes.has(id) || asleepNow(id),
        // #1488: the team offers work to a loaded member before one that sleeps, and a card that starts such a member's wake
        // waits for it instead of waking the next one.
        asleep: asleepNow,
        waking: id => wakeCoordinator.hasInFlight(id),
        wake: id => { wakeForHandover(id); },
        // #1502: such a member still counts as loaded, so a wake its work needed and did not get is said by the team's health.
        wakeRefused: id => asleepNow(id) ? wakeForHandover.refused(id)?.reason : undefined,
        sessionWakeExcluded: id => isWakeExcludedSession(id, config.wakeExcludeSessions),
        // The team's model choices (owner 2026-11-10): in-process sessionController.selectModel, not HTTP - the host's
        // /api/session/* answers 401 without a browser cookie, so the loopback call could never work (review of #566).
        // A session not loaded yet is skipped; the next start or pool change applies it.
        selectModel: (sessionId, pick) => selectSessionModel(sessionNodes.has(sessionId), ctx.get('sessionController'), sessionId, pick),
        staffingDecided: (changeId, team, confirmed) => { const ref = staffingTeamRef(superagentTeams, team); if (ref !== undefined)
            unattended(logger, 'superagent: acting on a decided staffing card', () => staffing?.cardDecided(changeId, ref, confirmed)); },
        blueprintCards: {
            claim: (blueprint, card) => blueprintCards?.claim(blueprint, card) ?? { ok: false, code: 'unavailable', error: 'blueprint cards are not ready on this host' },
            release: (blueprint, card) => { blueprintCards?.release(blueprint, card); },
            run: async (blueprint, card, via) => { await blueprintCards?.run(blueprint, card, via); },
            declined: (blueprint, card) => { blueprintCards?.declined(blueprint, card); },
        },
        mcpToolsChanged: () => teamMcpTools?.refresh(),
        registeredTools: () => {
            const registry = toolSource() ?? ctx.get('tools');
            if (registry?.schemas === undefined && registry?.getAll === undefined)
                return undefined;
            const names = new Set();
            try {
                for (const name of toolNames(registry) ?? [])
                    names.add(name);
            }
            catch { /* ignore */ }
            for (const own of [...[...sessionNodes.values()].map(toolsOf), ...[...idleReleased.values()].map(asleep => asleep.tools)])
                for (const name of own ?? [])
                    names.add(name);
            return [...names];
        },
        sessionTools: id => { const agent = sessionNodes.get(id); return agent === undefined ? undefined : toolsOf(agent); },
        toolsKnown: id => liveRoots.has(id) || idleReleased.has(id),
        // Seat tokens for the market's MCP: the node key signs the exchange; the root is the origin this host publishes its card on.
        seatSigner: { root: () => originOf(ownCardUrl), host: () => ownCanvasFingerprint, sign: text => edSign(undefined, Buffer.from(text, 'utf8'), nodePrivateKey).toString('base64') },
        bootSettled: () => Date.now() - bootStartedAt >= 120_000,
        workspaceOf: id => { const cwd = sessionNodes.get(id)?.session?.header?.cwd; return typeof cwd === 'string' ? cwd : asleepOf(id)?.workspace; },
        hasTool: (id, name) => {
            const agent = ctx.get('agents')?.get(SessionId(id)), own = agent?.ctx;
            // The team memory's server may have come up after a router's tools were narrowed to those that were there.
            if (agent !== undefined && name.startsWith('mcp__ygl__'))
                superagentRoleTools.sync(agent);
            // Without its own scope the question would be whether anyone on this host has the tool: a member on another host does not.
            return own !== undefined && (toolSource(own) ?? own.tools)?.get(name, scopeKeyOf(own)) !== undefined;
        },
        ticketFileChannel: { store: blobStore, origin: () => originOf(ownCardUrl) },
        // Decision cards C8: a proposer's files go on the file channel, granted to its team's canvas, as a2a_file_send stages them.
        stageFiles: (id, paths, canvas) => stageCardFiles({ blobStore, from: originOf(ownCardUrl), cwd: sessionNodes.get(id)?.session?.header?.cwd, team: `${config.team}/canvas/${canvas}`, by: id }, paths),
        // #952: an approved outbound card grants its held files to the other team's address (the file channel's own grant), and a declined one revokes them.
        grantFiles: (id, files, canvas, to) => {
            const held = `${config.team}/canvas/${canvas}`;
            const staged = [];
            for (const file of files) {
                const grant = blobStore.list().find(row => row.sha256 === file.sha256 && row.by === id && row.to === held);
                const bytes = grant === undefined ? undefined : blobStore.read(grant);
                if (bytes === undefined) {
                    for (const sha of staged)
                        blobStore.revoke(sha, to, id);
                    return { ok: false, error: `${file.name} is no longer held on the file channel (grants last 24h); ask again` };
                }
                const out = blobStore.stage(bytes, { name: file.name, to, by: id });
                if (!out.ok) {
                    for (const sha of staged)
                        blobStore.revoke(sha, to, id);
                    return { ok: false, error: `${file.name}: ${out.error}` };
                }
                staged.push(out.sha256);
            }
            return { ok: true };
        },
        revokeFiles: (id, files, canvas, to) => { for (const file of files) {
            blobStore.revoke(file.sha256, `${config.team}/canvas/${canvas}`, id);
            if (to !== '')
                blobStore.revoke(file.sha256, to, id);
        } },
        // #931 R1d: a loaded session's own events as turns, for the observer's context read; one that sleeps, as it was when it was
        // unloaded; any other answers no-log.
        sessionTurns: id => { const agent = sessionNodes.get(id); return agent === undefined ? undefined : projectTranscriptEvents(sessionEventsOf(agent)); },
        sessionRecentTurns: (id, opts) => { const agent = sessionNodes.get(id); return agent === undefined ? asleepOf(id)?.recent : projectRecentTranscriptEvents(sessionEventsOf(agent), opts); },
        // #1259: of the input lines, only those whose author the host proves are shown; the rest stay redacted.
        observerContextAgentKinds: OBSERVER_VISIBLE_INPUT_KINDS,
        // #931 R1e: the summary view's facts about a loaded seat: counts and a reason kind, never a message.
        seatQueues: id => { const agent = sessionNodes.get(id); return agent === undefined ? undefined : seatQueuesOf(agent); },
        sessionStopReason: id => {
            const agent = sessionNodes.get(id);
            return agent === undefined ? asleepOf(id)?.stopReason : lastTurnReason(sessionEventsOf(agent));
        },
        seatNotes: id => readSeatNotes(ctx.get('promptTemplates'), id),
        memberTurn: id => { const agent = sessionNodes.get(id); return agent === undefined ? undefined : { ...memberTurnFrom(id, sessionEventsOf(agent), ctx.get('jobs'), message => logger.warn(message)), stopped: rests(id) }; },
        teamSend: teamCanvasSend,
        // #888 D3: a file input must still be on the file channel when the owner decides.
        blobExists: sha256 => blobStore.list().some(grant => grant.sha256 === sha256),
        // #929 / #951 S1b: read-only pre-commit verification of decision/answer file refs (zero blobStore writes before commit).
        verifyDecisionFiles: ({ files, teamId, cardId, questionVersion, canvas }) => {
            if (canvas === '')
                return { ok: false, code: 'file-not-granted', error: 'team has no canvas configured for decision attachments' };
            const ownOrigin = originOf(ownCardUrl);
            const targetTo = `${config.team}/canvas/${canvas}`;
            const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion);
            const grants = blobStore.list();
            for (const file of files) {
                const parsed = parseFileRef(file.ref);
                if (parsed === undefined || parsed.sha256 !== file.sha256 || parsed.size !== file.size || (ownOrigin !== '' && parsed.from !== ownOrigin)) {
                    return { ok: false, code: 'file-not-granted', error: `attachment ${file.name} must reference a staged file on this host` };
                }
                const liveGrant = grants.find(g => g.sha256 === file.sha256 && g.to === targetTo && g.size === file.size);
                if (liveGrant !== undefined && blobStore.read(liveGrant) !== undefined)
                    continue;
                const pendingGrant = grants.find(g => g.sha256 === file.sha256 && g.to === pendingTo && g.by === DECISION_PENDING_BY && g.size === file.size);
                const pendingBytes = pendingGrant === undefined ? undefined : blobStore.read(pendingGrant);
                if (pendingBytes === undefined) {
                    return { ok: false, code: 'file-not-granted', error: `attachment ${file.name} is not granted to ${targetTo} or is no longer staged for this card; stage it again` };
                }
            }
            return { ok: true };
        },
        // #929 / #951 S1b: idempotent post-commit grant promotion (called ONLY after durable ticket/decision commit; never rolls back).
        grantDecisionFiles: ({ files, teamId, cardId, questionVersion, canvas }) => {
            if (canvas === '')
                return { ok: false, code: 'file-not-granted', error: 'team has no canvas configured for decision attachments' };
            const targetTo = `${config.team}/canvas/${canvas}`;
            const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion);
            const grants = blobStore.list();
            const pendingShas = [];
            for (const file of files) {
                const liveGrant = grants.find(g => g.sha256 === file.sha256 && g.to === targetTo && g.size === file.size);
                if (liveGrant !== undefined && blobStore.read(liveGrant) !== undefined) {
                    pendingShas.push(file.sha256);
                    continue;
                }
                const pendingGrant = grants.find(g => g.sha256 === file.sha256 && g.to === pendingTo && g.by === DECISION_PENDING_BY && g.size === file.size);
                const pendingBytes = pendingGrant === undefined ? undefined : blobStore.read(pendingGrant);
                if (pendingBytes === undefined) {
                    return { ok: false, code: 'file-not-granted', error: `attachment ${file.name} is no longer staged for this card; stage it again` };
                }
                const staged = blobStore.stage(pendingBytes, { name: file.name, to: targetTo, by: 'control' });
                if (!staged.ok) {
                    return { ok: false, code: 'file-stage-failed', error: `${file.name}: ${staged.error}` };
                }
                pendingShas.push(file.sha256);
            }
            // Clean up pending grants only after every canvas grant in this committed answer has persisted.
            for (const sha of pendingShas)
                blobStore.revoke(sha, pendingTo, DECISION_PENDING_BY);
            return { ok: true };
        },
        discardPendingDecisionFiles: ({ files, teamId, cardId, questionVersion }) => {
            const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion);
            for (const file of files)
                blobStore.revoke(file.sha256, pendingTo, DECISION_PENDING_BY);
        },
        // #881 v2: a body reaches a session only after it is durably marked restricted (and tainted).
        restrict: id => nodeTaint.markRestricted(id),
        restricted: id => nodeTaint.isRestricted(id),
        externalMarkOf: id => nodeTaint.of(id) !== '',
        // #931 5d: the assistant's `session prompt`: the line goes into a loaded, joined session as the owner's does, under its own source kind.
        markExternal: id => { markLineage(sessionNodes.get(id), 'relay'); },
        // #1488: `agent` is the shared guard, so a seat being unloaded takes no line into its disposing runtime.
        seatPrompt: (id, message, mode) => !memberAccepting(id) ? { ok: false, code: 'member-accept', error: MEMBER_ACCEPT_REFUSAL } : deliverToSeat({ live: s => sessionNodes.has(s), joined: s => joinedSessions.has(s), archived: s => archivedSessionFilter()?.(s) === true, agent: s => deliverableNode(s) }, id, message, mode),
        narrowRecovery: { identity: caller => requestRecovery.identity(caller), proposal: binding => requestRecovery.proposal(binding), transport: (permit, mode, current) => requestRecovery.transport(permit, mode, current), receipt: (binding, caller, message) => requestRecovery.receipt(binding, caller, message) },
        outboundOutcome: ({ sender, task, address, message }) => {
            const verdict = idempotencyStore.query(task, peerPayloadFingerprint({ caller: sender, team: homeCanvasTeam(address, ownCanvasFingerprint), message, noWait: true }));
            if (!verdict.found)
                return { delivery: 'unknown' };
            const row = taskLedger.find(task);
            if (verdict.status === 'completed')
                return { delivery: 'accepted' };
            // Forwarded/in-flight ledger rows may have unknown acceptance; they veto a retry, not certify delivery.
            if (row !== undefined)
                return { delivery: 'unknown' };
            if (verdict.status === 'failed' && verdict.delivery === 'not-sent')
                return { delivery: 'not-sent' };
            return { delivery: 'unknown' };
        },
        memberDeclares: (ref, capability) => { const member = splitQualifiedMember(ref); return member !== undefined && callerCapability(member.handle, capability); },
        callerDeclares: (caller, capability) => callerCapability(caller, capability),
        rosterSend: async (ref, text, taskId) => { await dispatchAnywhere(ref, text, session, undefined, AbortSignal.timeout(15_000), true, taskId); },
        hostFingerprint: () => canvasOwnerFingerprint(encodePublicKey(createPublicKey(nodePrivateKey))),
        warmPeerCards: () => { for (const url of peerStore.list())
            void cachedCardFetch(url).catch(() => undefined); },
        a2aPollSeconds: config.superagentA2aPollSeconds,
    }) : undefined;
    teamsHandle = superagentTeams;
    /** The working directory of every seat that is loaded or sleeps: a seat comes back to its own. */
    const seatCwds = () => [...liveSeatCwds(sessionNodes), ...sleepers().flatMap(id => asleepOf(id)?.workspace ?? [])];
    // #1420 slice 2b: a pass over the ticket work directories 10 minutes after start, then hourly. `report` lists what it would
    // do in the ticket-dirs view and admin state; `act` retires them (ticket-dir-retire.ts).
    const ticketDirRetirer = superagentTeams === undefined || config.superagentTicketDirRetire === 'off' ? undefined : new TicketDirRetirer({
        mode: () => config.superagentTicketDirRetire,
        rows: () => {
            const { roots, ledger } = ticketDirSources(ticketDirTeams(superagentTeams), seatCwds());
            return ticketDirsView({ roots, ledger, now: new Date().toISOString(), limit: Number.MAX_SAFE_INTEGER }).rows;
        },
        seatCwds,
        // A DSH schedule (any status) that names a ticket holds its directory, as a system timer does. A schedule service that
        // is there but cannot be read leaves the pass unable to tell, so nothing is removed or moved. So does a session that
        // sleeps while the host's list, which names its folder, has not been read.
        scheduledIds: async () => {
            if (sleepers().some(id => asleepOf(id) === undefined))
                return undefined;
            const timers = await timerTicketIds();
            let schedule;
            try {
                schedule = ctx.get('schedule');
            }
            catch {
                return undefined;
            }
            if (typeof schedule?.catalog !== 'function')
                return timers;
            try {
                const items = await schedule.catalog(), registry = ctx.get('workspaceRegistry');
                const workspaces = new Map(registry?.list().map(workspace => [workspace.id, workspaceFolders(registry, workspace)]));
                return Array.isArray(items) ? new Set([...timers, ...scheduleTicketIds(items, workspaces)]) : undefined;
            }
            catch {
                return undefined;
            }
        },
        log: line => logger.info(line),
        // #1420 slice 2c: in the same pass, rebuildable middleware and the tmp/ scratch of ended tickets (ticket-dir-purge.ts).
        ...(config.superagentTicketDirPurge !== 'off' ? { purge: ticketDirPurger(() => config.superagentTicketDirPurge) } : {}),
    });
    ctx.effect(() => {
        if (ticketDirRetirer === undefined)
            return () => { };
        const first = onceAfter(ctx, () => { void ticketDirRetirer.pass(); }, TICKET_DIR_RETIRE_FIRST_MS);
        const every = repeatEvery(ctx, () => { void ticketDirRetirer.pass(); }, TICKET_DIR_RETIRE_EVERY_MS);
        return () => { first(); every(); };
    }, 'a2a: ticket directory retirement');
    // #1408: what the join cap keeps longest. An archived session is closure; a seat that is running or asleep, sits on a canvas
    // team or holds a superagent team role is the network the owner built, and it stays. Dead ids go first.
    joinedSessions.setProtected(id => {
        if (archivedSessionFilter()?.(id) === true)
            return false;
        if (liveRoots.has(id) || sessionNodes.has(id) || asleepNow(id))
            return true;
        if (canvasStore.list().some(name => canvasStore.membersOf(name).includes(id)))
            return true;
        return superagentTeams !== undefined && (superagentTeams.ofSession(id) !== undefined || superagentTeams.all().some(team => team.isObserver(id)));
    });
    // Staffing changes (S1a): the host's executor, through the canvas and team routes' own checks.
    // T5-B (dispatcher's PT-4 addition 1): whether a session holds an open a2a ticket, for dsh-prompt-templates' wrap-up
    // self-check. Read-only; undefined (unknown) when this host runs no superagent team.
    ctx.provide('a2aDeliverables', {
        list: (teamId) => teamId === undefined ? superagentTeams?.all().flatMap(t => t.deliverableRows()) ?? [] : superagentTeams?.get(teamId)?.deliverableRows() ?? [],
        forSession: (sessionId) => superagentTeams?.all().flatMap(t => t.deliverableRows().filter(r => r.memberSession === sessionId)) ?? [],
        score: (proof, teamId, id, score, reason = '', feedback = '') => superagentTeams?.get(teamId)?.scoreDeliverable(proof, id, score, reason, feedback) ?? { ok: false, code: 'team' },
        skip: (proof, teamId, id, reason, feedback = '') => superagentTeams?.get(teamId)?.skipDeliverable(proof, id, reason, feedback) ?? { ok: false, code: 'team' },
    });
    // #951 S6: lets a plugin's own read-only route (dsh-prompt-templates /lessons/summary, #95) verify an owner delegate for
    // one action and seat against the same book and audit the control API uses.
    ctx.provide('a2aOwnerDelegate', createOwnerDelegateVerifier(ownerDelegates));
    ctx.provide('a2aTickets', {
        hasOpenTicket: (sessionId) => holdsOpenTicket(superagentTeams?.all(), sessionId),
    });
    /** Join one live local session into the A2A network (shared by workbench staffing join and DSH session open). */
    const joinLocalSession = (id) => {
        if (isDeskSessionId(id))
            return { ok: false, error: 'desk sessions cannot join the network' };
        let agent = liveRoots.get(id);
        if (agent === undefined) {
            const live = ctx.get('agents')?.get(SessionId(id));
            if (live !== undefined) {
                takeUp(live);
                agent = liveRoots.get(id);
            }
        }
        if (agent === undefined)
            return { ok: false, error: `no live local session ${id}` };
        try {
            joinedSessions.add(id);
        }
        catch (error) {
            return { ok: false, error: String(error) };
        }
        mountSessionNode(agent);
        return { ok: true };
    };
    const writeSeatNames = (names) => {
        const out = writeHomeA2a(home, { seatNames: names }, config, Config({}), HOME_FILES);
        if (!out.ok)
            return { ok: false, error: out.error };
        ownerSeatNames = names;
        return { ok: true };
    };
    const clearSeatName = (id) => {
        if (!Object.hasOwn(ownerSeatNames, id))
            return;
        const { [id]: _removed, ...rest } = ownerSeatNames;
        try {
            const out = writeSeatNames(rest);
            if (!out.ok)
                logger.warn(`a2a: clearing seatName for session ${id} failed: ${out.error}`);
        }
        catch (error) {
            logger.warn(`a2a: clearing seatName for session ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    };
    // DSH 0.4 permanent session deletion (`workspace/session-deleted`, `{ sessionIds }`):
    // `agent/disposed` already drops `liveRoots`, `joinedSessions.onChange` reconciles `nodeBinder`,
    // and the periodic sweep clears `idleReleased`/`kept`/`keptRecalled`/`droppedAt`/`openInPageAt`/`stored`
    // once the session leaves `joinedSessions`. Here we only remove state that does not self-clean
    // (canvas membership, join intent, mounted node if still present, persisted goal pickup, and seatName).
    const onSessionDeleted = ctx.on.bind(ctx);
    onSessionDeleted('workspace/session-deleted', payload => {
        const rawIds = payload?.sessionIds;
        if (!Array.isArray(rawIds) || rawIds.length === 0)
            return;
        for (const rawId of rawIds) {
            let id;
            try {
                id = typeof rawId === 'string' ? rawId : String(rawId ?? '');
            }
            catch (error) {
                logger.warn(`a2a: invalid deleted session id skipped: ${String(error)}`);
                continue;
            }
            if (id === '')
                continue;
            const wasTracked = joinedSessions.has(id) || sessionNodes.has(id);
            if (wasTracked) {
                try {
                    revokeCanvasMember(id, 'leave');
                }
                catch (error) {
                    logger.warn(`a2a: canvas cleanup on deleted session ${id8(id)} failed: ${String(error)}`);
                }
                try {
                    joinedSessions.remove(id);
                }
                catch (error) {
                    logger.warn(`a2a: join removal on deleted session ${id8(id)} failed: ${String(error)}`);
                }
            }
            sessionNodes.delete(id);
            try {
                goalPickup?.forget(id, true);
            }
            catch (error) {
                logger.warn(`a2a: goal pickup cleanup on deleted session ${id8(id)} failed: ${String(error)}`);
            }
            clearSeatName(id);
            if (wasTracked) {
                recordTeamAudit('leave', `deleted session pruned from join surface: ${id8(id)}`, id, true);
                logger.info(`a2a: deleted session ${id8(id)} left the node network`);
            }
        }
    });
    if (superagentTeams !== undefined)
        staffing = createStaffing({ hostId: () => `${config.team}@${ownCanvasFingerprint}`, path: join(home, 'a2a', 'superagent', 'staffing.json'), teams: superagentTeams, canvasStore, canvasNameReserved,
            sessionValid: id => joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true, presetOf: sessionPresetOf, memberForWrite: (id, peer) => canvasMemberForWrite(id, peer), cliHomeForAdd, cliDeposited: h => cliDeposits.directoryRows().some(row => row.team === h), a2aHome: home, a2aConfig: config, sessionOps: { join: joinLocalSession, leave: id => { let staged; let canvasRollback; let canvasRevoked = false; try {
                    syncJoinedFromDisk();
                    staged = joinedSessions.prepareRemove(id);
                    canvasRollback = canvasStore.captureRevokeRollback();
                    canvasRevoked = revokeCanvasMember(id, 'leave');
                    staged.commit();
                    sessionNodes.delete(id);
                    return true;
                }
                catch {
                    staged?.abort();
                    if (canvasRevoked && canvasRollback !== undefined) {
                        try {
                            canvasStore.restoreRevokeRollback(canvasRollback);
                        }
                        catch (rollbackError) {
                            logger.warn(`a2a: sessionOps leave rollback of canvas store failed for ${id}: ${String(rollbackError)}`);
                        }
                    }
                    return false;
                } }, joined: id => joinedSessions.has(id) }, seatNames: { read: () => ownerSeatNames, write: writeSeatNames },
            sessionTitles: { awaken, read: id => { const title = titleOf(id)?.title; return { live: titleOf(id) !== undefined, ...(title !== undefined ? { title } : {}) }; }, rename: (id, title) => { const agent = liveRoots.get(id), titles = ctx.get('sessionTitle'); if (agent === undefined || titles === undefined)
                    return { ok: false, error: `no live local session ${id} or no session-title service` }; try {
                    return { ok: true, title: titles.rename(agent.session, title).title };
                }
                catch (error) {
                    return { ok: false, error: error instanceof Error ? error.message : String(error) };
                } }, reset: async (id) => { const agent = liveRoots.get(id), titles = ctx.get('sessionTitle'); if (agent === undefined || titles === undefined)
                    return false; try {
                    await titles.refresh(agent.session);
                }
                catch {
                    return false;
                } return titles.get(agent.session)?.source.kind !== 'user'; }, available: () => ctx.get('sessionTitle') !== undefined },
            teamCanvasRefusal: (canvas, member) => superagentTeams.canvasMemberRefusal(canvas, member, sessionPresetOf), revokeCanvasMember: (id, reason, name) => revokeCanvasMember(id, reason, name),
            logger,
            // #903 P1: the withdraw linkage hangs on the state owner, so every way a blueprint is withdrawn (its own session
            // through the builder tool, the owner route, the automatic withdrawal after a refused consent) takes the card off
            // the owner's desk and voids the ledger row. Resolved when it fires: the cards are built after
            // the executor.
            onWithdrawn: (id, reason) => {
                superagentTeams?.all().forEach(team => team.voidBlueprintCard(id));
                blueprintCards?.withdrawn(id, reason);
                closeDeadConsents();
            },
            onEnded: (id, state) => { superagentTeams?.all().forEach(team => team.voidBlueprintCard(id)); blueprintCards?.ended(id, `the blueprint is ${state}`); },
            blueprintAttribution: entry => {
                const thread = builderRequestsRef?.boundThreadForBlueprint(entry.id, entry.by.session);
                if (thread === undefined)
                    return undefined;
                const review = builderRequestsRef?.reviewOf(entry.id);
                const reviewer = review !== undefined && review.verdict === 'pass' && review.sha256 === entry.hash ? review.reviewer.name : undefined;
                return { threadId: thread.id, ...(reviewer !== undefined ? { reviewer } : {}) };
            }, });
    const superagentHost = superagentTeams?.primary;
    // PR-D: the router and the members call only their role's tools — a host guard, whatever preset the session runs.
    // #909 S4w: the single `a2a` entry exists only while this switch is on; off, nothing below changes.
    const progressive = config.superagentProgressiveDisclosure === true ? createProgressiveDisclosure({ journal: actionJournal }) : undefined;
    const superagentRoleTools = new RoleTools({
        toolSource,
        ...(progressive !== undefined ? { progressive: progressive.roleHooks } : {}),
        // superagent-builder TB1: a session under the builder preset that holds no team role is the team builder.
        roleOf: id => superagentTeams?.ofSession(id)?.toolRoleOf(id) ?? (superagentTeams !== undefined ? (sessionPresetOf(id) === BUILDER_PRESET ? 'builder' : sessionPresetOf(id) === ASSISTANT_PRESET ? 'assistant' : undefined) : undefined), grantedOf: id => superagentTeams?.ofSession(id)?.grantedTools(id) ?? [], blockedOf: id => superagentTeams?.ofSession(id)?.settings.blockedTools ?? [], assistantMcpServersOf: id => assistantMcpServersOf(superagentTeams, id), onRefused: (id, role, name) => superagentTeams?.ofSession(id)?.requestTool(id, role, name),
        yglInstalled: () => yglCapabilities().version !== undefined,
        agentOf: id => ctx.get('agents')?.get(SessionId(id)),
        haltedOf: id => superagentTeams?.ofSession(id)?.haltedOf(id),
        isLocalReceiptNote: (agent, args) => localSessionReceiptNote(args, agent) !== undefined,
        cardNoticeOf: id => superagentTeams?.ofSession(id)?.pendingCardNoticeOf(id),
        peerMessageOf: id => (superagentTeams?.ofSession(id)?.peerGrantViews(id).length ?? 0) > 0,
        assistantUserOf: id => superagentTeams?.ofSession(id)?.assistantUserOffered(id) === true,
        assistantCardProposeOf: id => superagentTeams?.ofSession(id)?.assistantCardProposeOffered(id) === true,
        logger,
    });
    function syncRoleTools() { for (const agent of liveRootAgents(ctx.get('agents')))
        superagentRoleTools.sync(agent); }
    let superagentHomeUrl;
    if (superagentHost !== undefined) {
        whenWebServerSettled(webServer => { superagentHomeUrl = `http://127.0.0.1:${String(webServer.port)}`; });
        exportYglBin(); // #900: the host's own ygl-trees runs (db init, --version) use this node directly on Windows
        ensureMarketYglRoute(); // wm#474: a malformed market route fails the host's start; it never degrades to a silently missing ygl
        ctx.effect(() => {
            void ensureTeamYglHome({ logger });
            // Design Y1d (#739 review R1): the engines start at boot, as before #739 (a late start's recovery restarted assignments
            // the team had already begun, 2026-11-18); the ygl barrier holds candidates and launches until the bounded version
            // read settles, and what it held goes out then.
            superagentTeams.start();
            const cancel = startWhenYglKnown(() => { superagentTeams.resumeHeld(); }, { logger });
            return () => { cancel(); void superagentTeams.stop(); };
        }, 'a2a: superagent engine passes');
        registerSuperagentTools(ctx, id => superagentTeams.ofSession(id), progressive?.alias);
        // #961 S1/S2a: always instantiate the resolver so Arm A (`false`) and Arm B (`true`) share the same read-only telemetry;
        // `registerTeamRolePrompt` skips systemPrompt variable/section registration whenever `enabled()` is false.
        const registeredTeamRolePrompt = registerTeamRolePrompt(ctx.systemPrompt, {
            enabled: () => config.superagentTeamRoleInPrompt === true,
            teamOfSession: id => {
                const team = superagentTeams.ofSession(id);
                if (team === undefined)
                    return undefined;
                const teamKey = superagentTeams.idOf(team) ?? '';
                return {
                    teamKey: teamKey === '' ? 'primary' : teamKey,
                    roleOf: sessionId => team.roleOf(sessionId),
                    displayName: sessionId => sessionLabel(sessionId) ?? sessionId,
                    settings: team.settings,
                    revisions: team.ruleChanges.view().revisions,
                    remoteWorkers: workerRemotes(team.settings),
                    children: team.settings.canvas !== undefined ? canvasStore.childrenOf(team.settings.canvas) : [],
                };
            },
            warn: message => logger.warn(message),
        });
        teamRoleResolver = registeredTeamRolePrompt.resolver;
        ctx.effect(() => () => { registeredTeamRolePrompt.dispose(); }, 'a2a: team-role prompt');
        // superagent-builder BS1 / #968 I1–I3: the team builder's inventory and rule templates (read-only).
        const isBuilderSession = (id) => superagentTeams.ofSession(id) === undefined && sessionPresetOf(id) === BUILDER_PRESET;
        const builderSessionNameOf = (id) => { const agent = sessionNodes.get(id) ?? liveRoots.get(id); return agent === undefined ? asleepOf(id)?.name ?? id : nodeMetadataOf(agent).name; };
        const builderInventory = () => {
            const teamCanvasNames = new Set(superagentTeams.all().map(team => team.settings.canvas).filter((c) => c !== undefined));
            return {
                teams: superagentTeams.all().map(team => ({ ref: (id => id === '' ? 'primary' : id ?? '?')(superagentTeams.idOf(team)), settings: team.settings, revisions: team.ruleChanges.view().revisions, seatOf: (session) => team.named.seatIdOf(session), children: team.settings.canvas !== undefined ? canvasStore.childrenOf(team.settings.canvas) : [] })),
                canvases: canvasStore.list().filter(name => !teamCanvasNames.has(name)).map(name => ({
                    name,
                    ...(canvasStore.labelOf(name) !== undefined ? { label: canvasStore.labelOf(name) } : {}),
                    members: canvasStore.membersOf(name).map(ref => ({ ref, kind: CLI_HANDLE_RE.test(ref) ? 'cli' : isRemoteMemberRef(ref) ? 'remote' : 'local' })),
                })),
                sessions: joinedSessions.list().filter(id => sessionNodes.has(id) || asleepNow(id)),
                unjoinedSessions: [...liveRoots.keys()].filter(id => !joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true),
                nameOf: builderSessionNameOf,
                presetOf: sessionPresetOf,
                seatNameOf: id => ownerSeatNames[id],
                titlePinnedOf: id => (titleOf(id) ?? { pinned: false }).pinned,
                staffing: staffing?.list() ?? [],
            };
        };
        // #903 S1: the owner's user scope reads the same inventory and lists the builder sessions (read-only).
        // #906 review B2: builders that are not loaded right now come from the host's own notes of what it saw loaded.
        const builderRegistry = new BuilderRegistry(join(home, 'a2a', 'builder-sessions.json'), logger);
        const builderRequests = new BuilderRequestStore(join(home, 'a2a', 'builder-requests.json'));
        builderRequestsRef = builderRequests;
        // #968 I2 (#1040 review): one reader of the host's real current state for the builder's tools and the owner's blueprint page.
        const builderDiff = hostDiffWiring({
            teams: superagentTeams,
            canvases: canvasStore,
            liveSessionIds: () => liveRoots.keys(),
            joined: joinedSessions,
            titleOf: id => titleOf(id) ?? { pinned: false },
            seatNames: () => ownerSeatNames,
            nameOf: builderSessionNameOf,
        });
        const builderDiffContext = () => ({ hostId: `${config.team}@${ownCanvasFingerprint}`, teamOfCanvas: (canvas) => { const team = superagentTeams.ofCanvas(canvas); const id = team === undefined ? undefined : superagentTeams.idOf(team); return id === undefined ? undefined : id === '' ? 'primary' : id; }, canvasRequesters: (canvas) => canvasStore.requestersOf(canvas), canvasesOfHandle: (handle) => canvasStore.list().filter(name => canvasStore.requestersOf(name).includes(handle) || canvasStore.membersOf(name).includes(handle)), cliHomeOf: (handle) => canvasStore.cliHomeOf(handle) });
        const combinedBuilderDiff = { ...builderDiff, diffContext: () => ({ ...builderDiff.diffContext(), ...builderDiffContext() }) };
        const blueprintRuleRevision = (teamId, scope) => superagentTeams.get(teamId === 'primary' ? '' : teamId)?.ruleChanges.revision(scope);
        blueprintCards = new BlueprintCards({
            staffing: () => staffing,
            reviewOf: id => builderRequests.reviewOf(id),
            threadOf: entry => builderRequests.boundThreadForBlueprint(entry.id, entry.by.session),
            ruleRevision: blueprintRuleRevision,
            diff: entry => buildBlueprintView(entry, { teamRules: combinedBuilderDiff.teamRules, diffContext: combinedBuilderDiff.diffContext(), ruleRevision: blueprintRuleRevision, review: undefined, thread: undefined, nowMs: Date.now() }).diff,
            now: () => Date.now(),
            ttlHours: BLUEPRINT_REVIEW_TTL_MS / 3_600_000,
            propose: (blueprint, question, reason) => superagentTeams.get(undefined)?.proposeBlueprintCard(blueprint, question, reason),
            withdraw: card => { superagentTeams.get(undefined)?.withdrawBlueprintCard(card); },
            log: message => { logger.warn('a2a: blueprint card: %s', message); },
        }, new BlueprintCardLedger(join(home, 'a2a', 'blueprint-cards.json')));
        whenWebServerSettled(webServer => registerBuilderFace(webServer, { ctx, controlRoute, readJsonBody: readJsonBody, inventory: builderInventory, roster: () => builderRegistry.roster({ loaded: [...new Set([...liveRoots.keys(), ...sleepers()])].map(id => ({ id, preset: sessionPresetOf(id) })), builderPreset: BUILDER_PRESET, onTeam: id => superagentTeams.ofSession(id) !== undefined, now: new Date().toISOString() }).map(row => ({ ...row, joined: joinedSessions.has(row.id) })), requests: { store: builderRequests, isBuilder: id => (liveRoots.has(id) || asleepNow(id)) && isBuilderSession(id), awaken, deliver: (id, message) => { const agent = liveRoots.get(id); if (agent === undefined)
                    return { ok: false, status: 409, code: 'not-live', error: 'builder session is not loaded' }; try {
                    agent.followup(message);
                    return { ok: true };
                }
                catch (error) {
                    return { ok: false, status: 500, code: 'deliver-failed', error: error instanceof Error ? error.message : String(error) };
                } }, eventsOf: id => { const agent = liveRoots.get(id); return agent === undefined ? [] : sessionEventsOf(agent); }, statusOf: id => { const agent = away(id) ? undefined : liveRoots.get(id); if (agent === undefined)
                    return 'offline'; return readSeatStatus(agent) === 'running' ? 'running' : 'idle'; } }, blueprints: { getEntry: id => staffing?.get(id), listEntries: () => staffing?.list() ?? [], hostIdentity: () => ({ id: `${config.team}@${ownCanvasFingerprint}` }), ...combinedBuilderDiff, ruleRevision: (teamId, scope) => superagentTeams.get(teamId === 'primary' ? '' : teamId)?.ruleChanges.revision(scope),
                withdraw: (id, reason) => staffing === undefined ? { ok: false, code: 'unavailable', error: 'staffing executor is not ready' } : staffing.withdrawByOwner(id, reason), raiseCard: id => blueprintCards?.raise(id) ?? { ok: false, code: 'unavailable', error: 'blueprint cards are not ready on this host' }, cardOf: id => { const row = blueprintCards?.ledger.get(id); return row === undefined ? undefined : formatBlueprintCardState(row); } } }));
        whenWebServerSettled(webServer => registerConsentFace(webServer, { ctx, controlRoute, readJsonBody: readJsonBody, enabled: () => structuredConsent, gate: consentGate, closeDead: closeDeadConsents, onDecided: (record, decision) => { const id = record.session; if (notLoaded(id) && joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true)
                keepFor(id, buildConsentNotice(record, decision));
            else
                deliverConsentNotice(id => ctx.get('agents')?.get(SessionId(id)), record, decision, message => { logger.warn('a2a: %s', message); }); } }));
        registerBuilderTools(ctx, isBuilderSession, builderInventory, { netDoctor: async (peer) => { const own = netDoctorReport(); return peer === undefined || peer === '' ? own : config.peers.includes(peer) ? { ...own, peerCheck: await linkCheckPeer(peer, { checkCli: true }) } : { ...own, peerCheck: { status: 'not-a-peer', peer } }; }, staffing: () => staffing, personMessage: id => { const agent = ctx.get('agents')?.get(SessionId(id)); return agent === undefined ? undefined : personMessageFrom(sessionEventsOf(agent)); },
            structuredConsent, consentGate,
            ...combinedBuilderDiff,
            onProposed: (blueprintId, session) => { const agent = ctx.get('agents')?.get(SessionId(session)); const reqId = agent === undefined ? undefined : delegateRequestIdFrom(sessionEventsOf(agent)); if (reqId !== undefined)
                builderRequests.bindBlueprint(blueprintId, reqId, session); } }, progressive?.builderOptions);
        // #791: the builder drafts an issue; the host files it with the operator's gh after the owner's own typed message.
        issueDraftOpen = registerBuilderIssueTools(ctx, id => superagentTeams.ofSession(id) === undefined && sessionPresetOf(id) === BUILDER_PRESET, {
            gh: defaultGh,
            repos: () => [...new Set(superagentTeams.all().flatMap(team => Object.values(team.settings.repos ?? {})).filter((repo) => typeof repo === 'string' && repo !== ''))],
            personMessage: id => { const agent = ctx.get('agents')?.get(SessionId(id)); return agent === undefined ? undefined : personMessageFrom(sessionEventsOf(agent)); },
            structuredConsent, consentGate,
        }, progressive?.alias).draftOpen;
        // superagent-team-mcp M2: each allowed tool of a team's MCP server is a tool of its own; the host holds the token.
        teamMcpTools = new TeamMcpTools(ctx, id => superagentTeams.ofSession(id), () => superagentTeams.all(), logger);
        // A member's turn ending is the executor's turn-end fact (PR-C1), attributed strictly by runtime turn identity (#965 T08).
        const endedTurnOf = (agent) => {
            const events = sessionEventsOf(agent);
            for (let i = events.length - 1; i >= 0; i -= 1) {
                const e = events.at(i);
                if (e?.type === 'turn/end' && typeof e.data?.turn === 'number')
                    return e.data.turn;
                if (e?.type === 'turn/start')
                    return undefined;
            }
            return undefined;
        };
        ctx.on('agent/turn-stopping', ({ agent, turn }) => { const id = String(agent.id); superagentTeams.ofSession(id)?.memberTurnStopping(id, turn); });
        ctx.on('agent/status', payload => { superagentRoleTools.sync(payload.agent); if (payload.status === 'idle') {
            const id = String(payload.agent.id);
            const team = superagentTeams.ofSession(id);
            const rawTurn = payload.turn;
            const turn = typeof rawTurn === 'number' ? rawTurn : endedTurnOf(payload.agent);
            team?.memberIdle(id, undefined, turn);
            if (team?.settings.serves?.members.includes(id))
                unattended(logger, 'superagent: reading what a member may write to', () => team.refreshPeerGrants(id));
        } });
        // A failed turn is retried or fails the ticket for a person (upstream); bound strictly to the failing runtime turn (#965 T08).
        ctx.on('agent/error', ({ agent, turn, error }) => { const id = String(agent.id); superagentTeams.ofSession(id)?.memberFailed(id, error, undefined, typeof turn === 'number' ? turn : undefined); });
        // PR-F: an Input counts as read once the member's session takes the host-issued message into a specific runtime turn.
        ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => { const id = String(agent.id); superagentTeams.ofSession(id)?.memberInboxClaimed(id, String(message.id), typeof turn === 'number' ? turn : undefined); });
        ctx.tools.guard(exec => {
            // The credential-access audit: a team session's call that touches credentials or another session's files is recorded
            // and told to the owner; it is not refused here (the boundary is the owner's to set).
            const held = superagentRoleTools.heldBy(exec.agent);
            if (held !== undefined) {
                const executorSession = exec.agent !== undefined ? String(exec.agent.id) : held.session;
                // #1474: the call's own id, and for a call a run_code program dispatches, the program's (its root).
                try {
                    superagentTeams.ofSession(held.session)?.auditCall(held.session, held.role, exec.name, exec.arguments, { executorSession, ...auditCallRefs(exec) });
                }
                catch (error) {
                    logger.warn('superagent: credential-access audit failed: %s', String(error));
                }
            }
            const refusal = superagentRoleTools.guard(exec.name, exec.agent, exec.arguments);
            if (refusal !== undefined)
                (exec.agent !== undefined ? superagentTeams.ofSession(String(exec.agent.id)) ?? superagentHost : superagentHost).noteRefusal('superagent-role-tools', { ...(exec.agent !== undefined ? { caller: String(exec.agent.id) } : {}), target: exec.name });
            return refusal;
        });
        ctx.on('agent/created', ({ agent }) => { superagentRoleTools.sync(agent); return undefined; });
        ctx.on('agent/disposed', ({ agent }) => {
            const id = String(agent.id);
            superagentRoleTools.forget(id);
            for (const team of superagentTeams.all())
                team.forgetSession(id);
        });
        syncRoleTools();
    }
    /**
     * The router acts only through superagent tools and takes work only as candidates from the team's Sources, so A2A
     * neither reaches it nor leaves it (hard rule, every route seam).
     * @returns the refusal, or undefined when the router is not involved.
     */
    function superagentRouterRefusal(callerSessionId, target) {
        const refusal = superagentRefusalText(callerSessionId, target);
        // Every caller returns this refusal to the route it refused, so each refused route counts once (PR-F: acceptance item 7).
        if (refusal !== undefined)
            (callerSessionId !== undefined ? superagentTeams?.ofSession(callerSessionId) ?? superagentHost : superagentHost)?.noteRefusal(/^\[([a-z-]+)\]/.exec(refusal)?.[1] ?? 'superagent', { ...(callerSessionId !== undefined ? { caller: callerSessionId } : {}), target });
        return refusal;
    }
    function superagentRefusalText(callerSessionId, target) {
        if (superagentHost === undefined)
            return undefined;
        const callerRole = callerSessionId === undefined ? undefined : superagentTeams.ofSession(callerSessionId)?.roleOf(callerSessionId);
        if (callerRole === 'router')
            return '[superagent-router-outbound] the team router does not route A2A; it decides with superagent_route and replies with superagent_reply';
        if (callerRole === 'member')
            return '[superagent-member-outbound] a team member does not route A2A; it works on its assigned ticket and reports with a2a_ticket_report';
        const bare = target.replace(/@[0-9a-f]{8}$/, '');
        const named = (id) => { const handle = `${config.team}/${id8(id)}`; return target === id || (bare === handle && (target === bare || target.endsWith('@' + ownCanvasFingerprint))); };
        if (superagentTeams.all().some(team => [...team.settings.members, ...(team.settings.serves?.members ?? [])].some(id => named(id) && !memberAccepting(id))))
            return '[member-accept-off] ' + MEMBER_ACCEPT_REFUSAL;
        if (superagentTeams.all().some(team => team.routerSession !== undefined && named(team.routerSession)))
            return '[superagent-router-inbound] the team router takes no A2A work; send requests to the team\'s Sources (the workbench or its A2A address), where the gate admits them';
        if (superagentTeams.all().some(team => team.settings.members.some(named)))
            return '[superagent-member-inbound] a team member takes work only as assignments from the team\'s executor; send requests to the team\'s Sources';
        return undefined;
    }
    /**
     * Design v5 (D2): the team's address is its canvas team. A route to the bound canvas — bare, or qualified with this
     * host's own fingerprint — lands in the team's mailbox (the A2A Source reads it), never in a member session.
     */
    function teamMailboxOf(team) {
        const split = splitCanvasOwner(team.trim());
        if (split.owner !== undefined && split.owner !== ownCanvasFingerprint)
            return undefined;
        return superagentTeams?.all().find(host => host.a2aAddress !== undefined && split.team === `${config.team}/canvas/${host.settings.canvas ?? ''}`)?.a2aAddress;
    }
    /** Design v5 (D2): a route straight to the team identity's handle is refused (a receipt to it still lands): the address is the canvas. */
    function teamAddressRefusal(team, message) {
        const owner = superagentTeams?.all().find(host => host.a2aAddress === team.trim());
        const address = owner?.a2aAddress;
        if (owner === undefined || address === undefined || parseReceipt(message) !== null)
            return undefined;
        const bound = owner.settings.canvas;
        owner.noteRefusal('superagent-team-address', { target: team });
        return `[superagent-team-address] ${address} is the team's internal mailbox; send requests to the team's canvas address${bound !== undefined ? ` ${config.team}/canvas/${bound}` : ' (the team is bound to no canvas team yet)'}`;
    }
    /**
     * Design v5 (D2, review R1): the team's own messages to a requester that came through its canvas address — the formal
     * receipt (result, attention or acknowledgement) and follow-ups in the same conversation — go out from this host's
     * process face on the canvas team's behalf, with onBehalfOf spelled exactly as the requester addressed it, so the
     * requester's ledger settles them as host-face. Speaks the a2a-net CLI's `receipt` / `route` JSON contract (stdout, exit
     * codes 4 gone / 5 another receipt) for the A2A Source; undefined when the task did not come through the canvas.
     */
    /**
     * Whether a caller declares a capability on its verified card: a canvas remote member whose full key this host pinned,
     * and whose card (fetched and verified, in the card cache) carries `capabilities[name] === true`. Anything else — a
     * CLI identity, an unpinned or unknown caller, a card not fetched yet — declares nothing.
     */
    /** superagent-root-team S5: the capabilities verified remote CLI identities declared, by handle. */
    const cliCapabilities = new Map();
    function callerCapability(caller, name) {
        if (pinnedCallerDeclares(caller, name, canvasStore.list().flatMap(canvas => canvasStore.membersOf(canvas)), ref => canvasStore.ownerKeyOf(ref), [...cardCache.values()].map(entry => entry.card)))
            return true;
        // superagent-root-team S5: a CLI identity (a root team's) declares on its own signed card — read from the deposit on
        // this host, or from the card verified when its request arrived from another host. The team's bot list still gates it.
        if (!CLI_HANDLE_RE.test(caller))
            return false;
        const local = cliDeposits.get(caller);
        if (local !== undefined) {
            try {
                return JSON.parse(local.cardJson)?.capabilities?.[name] === true;
            }
            catch {
                return false;
            }
        }
        const seen = cliCapabilities.get(caller);
        return seen !== undefined && seen.expiresAt > Date.now() && seen.capabilities[name] === true;
    }
    async function teamCanvasSend(args, mailbox) {
        const verb = args[0];
        if (verb !== 'receipt' && verb !== 'route')
            return undefined;
        const dash = args.indexOf('--');
        const text = dash >= 0 ? args.slice(dash + 1).join(' ') : '';
        const flagOf = (name) => { const i = args.indexOf(name); return i >= 0 && (dash < 0 || i < dash) ? args[i + 1] : undefined; };
        const fail = (code, error) => { const e = new Error(error); e.exitCode = code; throw e; };
        if (verb === 'receipt') {
            const task = args[1] ?? '', to = flagOf('--to') ?? '';
            const pending = taskLedger.find(task);
            const findReturn = () => taskLedger.find(task) ?? taskLedger.archive().find(entry => entry.taskId === task && entry.direction === 'inbound' && (entry.endedBy === 'receipt' || entry.endedBy === 'evicted') && teamMailboxOf(entry.team) !== undefined) ?? taskLedger.receiptReturn(task);
            // Work sent from this host's own page and taken back or given up since: the page's book still says that it is the team's.
            const booked = sidebarSends.find(to, formatReceipt(task, '…'));
            const row = pending ?? findReturn() ?? (booked === undefined ? undefined : { taskId: task, team: booked.address, direction: 'outbound' });
            const teamMailbox = row === undefined ? undefined : teamMailboxOf(row.team);
            if (to === '')
                return undefined;
            if (row === undefined || teamMailbox === undefined) {
                // #125: a bound team's internal mailbox handle (`superagent-team/<hex>`) is never an on-chain settler for a canvas
                // request; fail closed as gone instead of falling through to the uncorrelated CLI transport and emitting `settler-off-chain`.
                const boundTeam = mailbox !== undefined && superagentTeams?.all().some(host => host.a2aAddress === mailbox && host.settings.canvas !== undefined) === true;
                if (boundTeam) {
                    throw missingReceiptReturn();
                }
                return undefined;
            }
            if (mailbox !== undefined && mailbox !== teamMailbox)
                return fail(4, 'original canvas receipt return does not belong to this team mailbox');
            const remoteReturn = row.auth?.carrier_key !== undefined || remoteCliTarget(to, handle => cliDeposits.get(handle) !== undefined);
            const auth = row.auth;
            let remoteHome;
            if (remoteReturn) {
                // A claimed remote canvas return must never fall through to the uncorrelated CLI transport.
                const home = auth?.carrier_url;
                const allowed = () => mailbox === teamMailbox && teamMailboxOf(row.team) === mailbox &&
                    auth !== undefined && auth.admission_rule === 'remote-ref-cli' && auth.ingress === 'wire' && auth.proof === 'origin-claim' &&
                    row.direction === 'inbound' && row.receiptExpected !== false && auth.target === row.team &&
                    auth.receipt_target === to && auth.caller === to && row.peer === 'local:' + to &&
                    CLI_HANDLE_RE.test(to) && home !== undefined && auth.claim?.origin === home && auth.carrier_key !== undefined &&
                    auth.caller_key !== undefined && cliDeposits.get(to) === undefined && canvasStore.cliHomeOf(to) === home &&
                    !config.isolated && recheckRemoteCliAuthorization(admissionRecords, auth).ok &&
                    resolutionPeers().some(url => originOf(url) === home);
                if (!allowed() || home === undefined)
                    return fail(1, 'original canvas receipt return is not authorized');
                const [card, recipient] = await Promise.all([fetchPeerCard(home), client.fetchCard(home + '/a2a/cli/' + encodeURIComponent(to))]);
                if (card === undefined || card.publicKey !== auth?.carrier_key || recipient?.team !== to || recipient.publicKey !== auth.caller_key ||
                    !allowed() || !sameReceiptReturn(row, findReturn()))
                    return fail(1, 'original canvas receipt return could not be verified');
                cardCache.set(home, { at: Date.now(), card });
                if (peerAdmissionLinkState(home).link !== 'linked')
                    return fail(1, 'original canvas receipt return is no longer linked');
                remoteHome = home;
            }
            // Review of #442: switches are read before `--` only — the text after it may be anything.
            const switches = dash >= 0 ? args.slice(0, dash) : args;
            const acknowledged = switches.includes('--acknowledged'), attention = switches.includes('--attention');
            const outcome = flagOf('--outcome');
            const line = text.replace(/\s+/g, ' ').trim();
            // market N1c/N1d: who took it up, what it produced, and an attention's structured question.
            const extras = receiptExtras(name => flagOf(name), attention, line);
            if ('error' in extras)
                return fail(2, extras.error);
            const progress = extras.fields.progress !== undefined;
            if (progress && acknowledged)
                return fail(2, '--progress does not go with --acknowledged');
            // superagent-market-progress-roster P1: an older receiver would settle the row on an unknown disposition, so a
            // progress step goes only to a caller whose verified card declares progressReceipts.
            if (progress && !callerCapability(to, 'progressReceipts'))
                return fail(4, `${to} does not declare progressReceipts; no progress was sent`);
            const fields = progress ? { idempotencyKey: task, disposition: 'progress', onBehalfOf: row.team, ...extras.fields }
                : acknowledged ? { idempotencyKey: task, disposition: 'acknowledged', onBehalfOf: row.team, ...extras.fields }
                    : attention ? { idempotencyKey: task, disposition: 'attention', onBehalfOf: row.team, ...extras.fields }
                        : { outcome: (outcome ?? 'completed'), idempotencyKey: task, disposition: 'result', onBehalfOf: row.team, ...extras.fields };
            const receipt = formatReceipt(task, line, fields);
            const receiptTask = receiptTaskId(task, fields.disposition, extras.fields.question, extras.fields.progress);
            if (receiptTask.length > 80)
                return fail(2, `receipt: its task id ${receiptTask} is longer than 80 characters`);
            try {
                const signal = new AbortController().signal;
                const out = remoteHome !== undefined ? await dispatchPeerCandidate(remoteHome, to, receipt, row.contextId, signal, session, true, receiptTask)
                    : toPage(to, receipt, row.team) ? { ok: true, team: to, reply: '', task_id: receiptTask, context_id: row.contextId ?? '', task_status: 'TASK_STATE_COMPLETED' }
                        : await dispatchAnywhere(to, receipt, session, row.contextId, signal, true, receiptTask);
                if (!out.ok)
                    return fail(1, out.error);
                if (remoteHome !== undefined && (out.settlementRefused === true || out[RECEIPT_CONFIRMED] !== true))
                    return fail(1, 'original canvas receipt settlement was not confirmed');
                // An interim receipt marks the original task without ending it.
                if (row.direction === 'inbound' && !acknowledged && !progress &&
                    !settleOwnInbound(receipt, to, { caller: session, proof: 'in-process', ingress: 'local' }) && remoteHome !== undefined) {
                    return fail(1, 'original canvas receipt local settlement could not be recorded');
                }
                return JSON.stringify({ delivered: true, class: 'sent', task_id: receiptTask, team: to, ...(typeof out.context_id === 'string' ? { context_id: out.context_id } : {}) });
            }
            catch (error) {
                const code = error.code;
                return fail(code === WIRE_ERROR_IDEMPOTENCY_CONFLICT ? 5 : 1, String(error instanceof Error ? error.message : error));
            }
        }
        const to = args[1] ?? '', context = flagOf('--context') ?? '', followTask = flagOf('--task');
        // Beside its one receipt a team says like this whatever else it has to say. Work from the workbench has no context of its own (the task is
        // named), and nobody but its page to say it to.
        const work = mailbox === undefined ? undefined : sidebarSends.find(to, formatReceipt(context, ''));
        if (work !== undefined && teamMailboxOf(work.address) === mailbox) {
            sidebarSends.note(work, text);
            return JSON.stringify({ delivered: true, class: 'sent', ...(followTask !== undefined ? { task_id: followTask } : {}), team: to, context_id: context });
        }
        const origin = taskLedger.list().find(r => r.contextId === context && teamMailboxOf(r.team) !== undefined);
        if (origin === undefined || to === '' || remoteCliTarget(to, handle => cliDeposits.get(handle) !== undefined))
            return undefined;
        try {
            await dispatchAnywhere(to, text, session, context, new AbortController().signal, true, followTask);
            return JSON.stringify({ delivered: true, class: 'sent', ...(followTask !== undefined ? { task_id: followTask } : {}), team: to, context_id: context });
        }
        catch (error) {
            return fail(1, String(error instanceof Error ? error.message : error));
        }
    }
    ctx.on('agent/inbox/claimed', ({ agent, message }) => followupDelivery.claimed(agent, String(message.id)));
    const withdrawQueuedTask = (taskId) => {
        const controller = ctx.get('sessionController');
        return followupDelivery.withdraw(taskId, controller, id => ctx.get('agents')?.get(SessionId(id)));
    };
    const cancelQueuedTask = async (taskId, text, sender, original) => {
        pruneReceiptWaiters();
        let record, withdrawFailed = false, removed = false;
        try {
            record = taskLedger.deliveryFor(taskId);
            // A reset of the session that has it holds in its hands what waits: it is over first.
            if (record !== undefined)
                await resets?.over(record.sessionId);
            removed = await withdrawQueuedTask(taskId) === 'removed';
        }
        catch (error) {
            withdrawFailed = true;
            logger.warn('a2a: queue withdrawal failed; sending immediate cancellation notice: %s', String(error));
        }
        if (removed) {
            taskLedger.recordWithdrawalResult(taskId, 'removed');
            return { removed: true, steered: false, withdrawalResult: 'removed' };
        }
        const row = original ?? taskLedger.find(taskId);
        const receiverId = record?.sessionId ?? row?.receiverSessionId;
        const agent = receiverId ? (away(receiverId) ? undefined : ctx.get('agents')?.get(SessionId(receiverId))) : row ? (resolveAgentForTeam(row.deliveredTo ?? row.team) ?? canvasLiveAgent(parseCanvasTeamName(row.team))) : undefined;
        if (!agent) {
            taskLedger.recordWithdrawalResult(taskId, 'no-agent');
            return { removed: false, steered: false, withdrawalResult: 'no-agent' };
        }
        const notice = cancelNoticeText(taskId);
        // #733 review R1: a stop notice that carries a retired file chunk is replaced by the host's own notice; the stop itself still lands.
        steerRelay(agent, text.includes('If this task reaches you later from the queue, do not execute it.') && fileChannelAdvice(text) === undefined ? text : notice, sender);
        const withdrawalResult = withdrawFailed ? 'withdraw-failed-steered' : 'claimed-steered';
        taskLedger.recordWithdrawalResult(taskId, withdrawalResult);
        return { removed: false, steered: true, withdrawalResult };
    };
    /** Whether somebody stopped a session, and nothing new was said to it since. */
    function rests(id) { return stoppedByHand(ctx.get('agents')?.get(SessionId(id))?.session, resets?.restsSince(id)); }
    function steerRelay(agent, text, sender, localFrom) {
        // N4/gh#198: a relay steer carries content from outside this host — unless it is an in-process delivery from a clean local session (localFrom), whose taint the target then takes.
        if (localFrom === undefined || nodeTaint.of(localFrom) !== '')
            markLineage(agent, 'relay');
        agent.steer({
            id: MessageId(`a2a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'a2a-relay', form: 'relay', ...(sender === undefined ? {} : { senderSessionId: sender }), ...(localFrom === undefined ? {} : { localSender: localFrom }) },
        });
    }
    /** The cooperative stop-notice text, shared by the tasks/cancel control
     * route and the transport face's cancel half (one contract, one wording). */
    function cancelNoticeText(taskId, reason) {
        return `[A2A cancel] (task ${taskId}) the caller cancelled this task${reason !== undefined && reason !== '' ? `: ${reason}` : ''}. This task has been cancelled. If this task reaches you later from the queue, do not execute it. Stop any work tied to it and acknowledge via [A2A receipt] task ${taskId} cancelled.`;
    }
    /**
     * v0.5.23 (async-stall): whether the steered agent actually left idle. A
     * steer on an idle driver flips status to running within the same tick
     * (wakeDriver sets the phase synchronously before kick); still-idle after
     * the steer means the wake was latched (maintenance/abort window) or the
     * driver never claimed it — the delivered-but-stalled shape the defect
     * ticket documented. The probe reads status once, immediately: a message
     * already consumed back to idle reads false-negative-conservative, which
     * only arms the harmless nudge below.
     * @param agent - the steered target.
     * @returns true when the driver shows running (or already errored past the
     * claim, which consumption also implies); false when it stayed idle.
     */
    function probeConsumption(agent, taskId) {
        void taskId;
        try {
            return agent.status === 'running';
        }
        catch {
            return false;
        }
    }
    /**
     * F5 (settlement integrity): whether a receipt routed at this target can
     * actually land. A session team resolves locally (a joined live node) —
     * receipts flow. Anything else carrying the process-label shape
     * (`dsh-host-<8hex>-<rand>`, the node's own label form) resolves to no
     * session and appears in no card directory: every receipt routed at it
     * strands, which is exactly the 08-30 debt pile (six full replies given,
     * zero receipts settled). Those deliveries are born fire-and-forget.
     * Unknown labels stay receipt-expected (conservative — losing a receivable
     * receipt is worse than chasing a stranded one).
     * @param receiptTarget - the callback address or caller label.
     * @returns the expectation verdict for the delivery.
     */
    function receiptExpectationOf(receiptTarget) {
        if (resolveAgentForTeam(receiptTarget) !== undefined)
            return 'receivable';
        if (/^dsh-host-[0-9a-f]{8}-/.test(receiptTarget))
            return 'process-label';
        return 'receivable';
    }
    /**
     * v0.5.23 (async-stall): one delayed nudge per session while a task stays
     * unconsumed. The steer above parked the message; a latched wake replays
     * only at convergence, and a dropped one never does — the nudge re-steers
     * a one-line prompt after the delay, which productizes the manual
     * recovery this defect needed (a synchronous probe re-woke the session).
     * F2' (receipt-settlement): arming is unconditional and the per-session
     * single-flight is a bounded budget (initial delay + one re-arm) instead
     * of a one-shot — a target busy on its own turn at delay time used to
     * drop the shot entirely. At budget expiry the escalation climbs to the
     * host's queue-mode prompt seam when composed: queue-mode enqueues past
     * the maintenance latch that eats steers (08-30 evidence: queue woke a
     * session within 90s where steer stayed silent). No seam composed ⇒ the
     * escalation degrades to a no-op and the ledger row keeps the debt
     * visible for /a2a/query follow-ups.
     */
    const nudgeBudget = new Map();
    const asyncNudgeTimers = new Set();
    ctx.effect(() => () => { for (const timer of asyncNudgeTimers)
        clearTimeout(timer); asyncNudgeTimers.clear(); }, 'a2a: async nudges');
    const nudgeRef = (taskId) => createHash('sha256').update(taskId, 'utf8').digest('hex').slice(0, 16);
    const escalateQueuePrompt = (agent, team, taskId) => {
        // Queue-mode prompt seam (the session controller owns prompt admission); #183: it stamps kind:'user', so nudgeRef stands in for the caller's task id.
        const controller = ctx.get('sessionController');
        if (typeof controller?.prompt !== 'function') {
            nudgeObservations.note('unavailable', team, nudgeRef(taskId));
            return;
        }
        idleReminders.noteNudge(String(agent.id));
        markLineage(agent, 'nudge');
        logger.info(`a2a: async nudge escalates to queue-mode prompt for ${team} (ref ${nudgeRef(taskId)})`);
        try {
            void controller.prompt({
                requestId: `a2a-nudge-${nudgeRef(taskId)}`,
                sessionId: agent.id,
                mode: 'queue',
                content: [{ type: 'text', text: `[A2A nudge] (ref ${nudgeRef(taskId)}) an earlier A2A delivery reached this session while it could not start a turn — please consume the inbox backlog now (ignore if there is nothing pending).` }],
            }, new AbortController().signal).then(result => { const reply = result; nudgeObservations.note(reply?.accepted === false || reply?.ok === false ? 'failed' : 'queued', team, nudgeRef(taskId)); }, error => nudgeObservations.note('failed', team, nudgeRef(taskId), error));
        }
        catch (error) {
            nudgeObservations.note('failed', team, nudgeRef(taskId), error);
        }
    };
    function armAsyncNudge(agent, team, taskId, delayMs) {
        // asyncNudgeDelayMs 0 (or less) turns the nudge off, as the config schema and README promise (#453).
        if (!(delayMs > 0))
            return;
        const key = String(agent.id);
        const spent = nudgeBudget.get(key);
        if (spent !== undefined && spent > 1)
            return;
        nudgeBudget.set(key, spent ?? 0);
        const nudge = () => {
            const currentDebt = taskLedger.find(taskId);
            if (!taskLedger.isPending(taskId) || currentDebt?.answeredAt !== undefined || currentDebt?.receiptDelivery === 'receipt-undelivered') {
                nudgeBudget.delete(key);
                return;
            }
            const current = ctx.get('agents')?.get(SessionId(key));
            if (current === undefined) {
                nudgeBudget.delete(key);
                return;
            }
            // One that is just being unloaded, or emptied, takes nothing.
            if (!idleReminders.nudgeAllowed(key) || away(key)) {
                armAsyncNudge(current, team, taskId, Math.max(delayMs, 120_000));
                return;
            }
            if (current.status !== 'idle') {
                // Busy on its own turn (or wedged): spend the bounded re-arm, then
                // climb to the queue-mode seam. Re-resolve on the steer path below
                // only — a busy target needs the queue, not another steer.
                const spent = nudgeBudget.get(key) ?? 0;
                if (spent < 1) {
                    nudgeBudget.set(key, spent + 1);
                    armAsyncNudge(current, team, taskId, delayMs);
                    return;
                }
                nudgeBudget.delete(key);
                escalateQueuePrompt(current, team, taskId);
                return;
            }
            nudgeBudget.delete(key);
            // Re-resolve rather than reusing the delivered agent: it may be gone
            // since, or archived, and takes nothing more then. Such a session is not
            // nudged: its row stays owed, and the reminders see to it.
            const fresh = resolveAgentForTeam(team) ?? reminderAgents().find(live => String(live.id) === key);
            if (fresh === undefined)
                return;
            logger.info(`a2a: async nudge re-waking ${team} (task ${taskId}, ref ${nudgeRef(taskId)}, delivered but not consumed)`);
            idleReminders.noteNudge(String(fresh.id));
            steerRelay(fresh, `[A2A nudge] (ref ${nudgeRef(taskId)}) an earlier A2A delivery reached this session while it could not start a turn — please consume the inbox backlog now.`);
        };
        const timer = setTimeout(() => {
            asyncNudgeTimers.delete(timer);
            unattended(logger, `a2a: the async nudge for ${taskId}`, nudge);
        }, delayMs);
        asyncNudgeTimers.add(timer);
    }
    /**
     * Receipt auto-synthesis (backlog root fix): an async delivery used to rely
     * on the target model choosing to route a "[A2A receipt] task <id>" message
     * back — a pure convention the models almost never honored, so the owed
     * book filled to TASK_CAP with receipts that would never come. The host
     * already owns the machinery to know when the steered turn produced a final
     * reply (the same final-waiter the sync wait uses), so the receipt is now
     * synthesized host-side: on the target's next final text, one loopback async
     * dispatch returns the receipt to the caller's routable team. Idempotent via
     * isPending (settled/archived/superseded tasks never double-send), and
     * receipts themselves are never tracked as new debts.
     */
    // One that is being unloaded is told once it is loaded again: the host drops its inbox.
    const reminderAgents = () => {
        const service = ctx.get('agents');
        return service ? liveRootAgents(service).filter(a => !away(String(a.id)) && archivedSessionFilter()?.(String(a.id)) !== true) : [];
    };
    const exactReminderTarget = (row) => {
        // Whoever holds the task now owes its answer: once it was handed on, that is not who first received it, and on another host it is nobody here.
        const live = reminderAgents(), { delegated, sessionId: holder } = activeDelegationHolder(row);
        if (delegated || holder)
            return live.find(a => String(a.id) === holder);
        // Legacy concrete face only; never reassign a canvas/process slot to its current roster.
        const face = row.deliveredTo ?? row.team;
        if (face.includes('/canvas/') || face === config.team)
            return undefined;
        const matches = live.filter(a => sessionTeamOf(a) === face);
        return matches.length === 1 ? matches[0] : undefined;
    };
    const reconciliationInbox = new ReconciliationInbox({ sender: config.team, rows: () => taskLedger.list(), taint: agent => markLineage(agent, 'relay') });
    const idleReminders = new ReconciliationReminders({
        ledger: taskLedger, agents: reminderAgents, rests,
        resolve: row => {
            const owes = exactReminderTarget(row), holder = activeDelegationHolder(row).sessionId;
            // Who owes an answer stays loaded, but a restart loads nobody: it is woken, and told at the next look.
            if (owes === undefined && holder !== undefined)
                wakeForHandover(holder);
            return owes;
        },
        sender: row => {
            if (row.peer !== 'local' || row.sender?.kind !== 'session')
                return undefined;
            const matches = reminderAgents().filter(a => sessionTeamOf(a) === row.sender.id);
            // One that sleeps is woken, and told at the next look.
            if (matches.length === 0)
                for (const id of joinedSessions.list())
                    if (`${config.team}/${id8(id)}` === row.sender.id)
                        wakeForHandover(id);
            return matches.length === 1 ? matches[0] : undefined;
        },
        available: agent => reconciliationInbox.available(agent),
        followup: (agent, text, scope) => reconciliationInbox.send(agent, text, scope),
        noticeId: (agent, scope) => reconciliationInbox.messageIdFor(agent, scope),
        noticeState: (agent, id) => reconciliationInbox.noticeState(agent, id),
        // A delivery whose steer was never consumed: its original text, once, as the original sender's content (it taints).
        // #693 review F1/F2: only a delivery the ledger never tracked (a lost steer), as a queued delivery OF THE ORIGINAL TASK,
        // so its reservation, claim, withdrawal and an unknown outcome follow the ordinary correspondence.
        redeliver: (agent, row) => redeliverLost({
            deliveryFor: taskId => taskLedger.deliveryFor(taskId), bodies: taskBodies,
            relay: (text, from, taskId) => { followupRelay(agent, text, from, undefined, taskId, undefined, true); },
            warn: (taskId, error) => logger.warn('a2a: redelivery of %s not admitted: %s', taskId, String(error)),
        }, String(agent.id), row.taskId),
        warn: code => logger.warn('a2a: idle reconciliation reminder failed (%s)', code),
    });
    const requestReminderScan = () => { queueMicrotask(() => idleReminders.scan()); };
    ctx.effect(() => { const timer = repeatEvery(ctx, () => idleReminders.scan(), REMINDER_SCAN_MS); requestReminderScan(); return () => { idleReminders.stop(); timer(); }; }, 'a2a: persistent idle reconciliation reminders');
    const receiptLocalKey = encodePublicKey(createPublicKey(nodePrivateKey));
    const depositKey = (handle) => {
        try {
            const row = cliDeposits.get(handle);
            return row ? String(JSON.parse(row.cardJson).publicKey ?? '') || undefined : undefined;
        }
        catch {
            return undefined;
        }
    };
    /** #1477 3b-3b-ii-d: a final result for a task this host took through a relay goes back through that relay. */
    const relayedResultFor = (record) => relayedResultOf(taskLedger.find(record.taskId), record.lane, record.text, { grants: relayHopGrants, paired: pairedPeersBook }, Date.now());
    function receiptReturnLane(row, target) {
        const incomingKey = taskLedger.deliveryFor(row.taskId)?.callerKey;
        const household = CLI_HANDLE_RE.test(target) ? cliDeposits.heldKey(target) : undefined;
        if (household && (depositKey(target) !== undefined || canvasStore.cliHomeOf(target) === undefined))
            return { kind: 'local-cli', key: household };
        const pinnedCliCarrier = CLI_HANDLE_RE.test(target) && row.auth?.caller_key !== undefined && row.auth.claim !== undefined && canvasStore.cliHomeOf(target) === row.auth.claim.origin;
        if (row.direction === 'inbound' && row.auth?.claim !== undefined && (row.auth.proof === 'origin-claim' || pinnedCliCarrier)) {
            const url = row.auth.carrier_url ?? row.auth.claim.origin;
            const key = incomingKey;
            if (key && key !== receiptLocalKey)
                return { kind: 'peer', url, key, ...(row.auth.caller_key ? { cliKey: row.auth.caller_key } : {}) };
        }
        if (CLI_HANDLE_RE.test(target)) {
            const key = cliDeposits.heldKey(target);
            return key ? { kind: 'local-cli', key } : { kind: 'unresolved' };
        }
        const local = localHandleResolver()(target);
        return local !== undefined ? { kind: 'local-session', sessionId: local } : { kind: 'unresolved' };
    }
    function reserveAuthoredReceipt(target, row, to, text, automatic) {
        const old = taskLedger.receiptFor(row.taskId);
        if (old) {
            if (old.authorId !== String(target.id) || old.target !== to || (!automatic && old.text !== text))
                throw Error('another terminal receipt is already retained');
            return old; // Explicit receipt wins over the later automatic summary of the same turn.
        }
        const authorTeam = sessionTeamOf(target), caller = automatic ? (row.auth?.target.includes('/') ? authorTeam : session) : authorTeam;
        const receipt = { version: 1, taskId: row.taskId, authorId: String(target.id), authorTeam, target: to, text, transportId: receiptTransportId(row.taskId, to, text), caller, payer: automatic ? session : authorTeam, localKey: receiptLocalKey, birth: receiptBirth(row, taskLedger.deliveryFor(row.taskId)?.callerKey), ...(taskLedger.deliveryFor(row.taskId)?.callerKey ? { sourceKey: taskLedger.deliveryFor(row.taskId).callerKey } : {}), lane: receiptReturnLane(row, to), ...(row.contextId !== undefined ? { contextId: row.contextId } : {}), createdAt: Date.now(), deadline: Date.now() + 23 * 60 * 60_000, attempts: 0, nextAt: Date.now(), phase: 'ready' };
        return taskLedger.prepareReceipt({ ...receipt, payloadHash: receiptPayloadHash(receipt) });
    }
    /** What a check of a receipt rests on. When it changed while the check was out, the receipt is checked again; the check itself says whether its authority is gone (#1622 review). */
    function receiptAuthorityStamp(record) {
        const author = sessionNodes.get(record.authorId) ?? reminderAgents().find(a => String(a.id) === record.authorId);
        return JSON.stringify([allowlistVersionNow(), config.isolated, session, receiptLocalKey, author ? sessionTeamOf(author) : '', archivedSessionFilter()?.(record.authorId) === true, superagentTeams?.ofSession(record.authorId) !== undefined, record.lane.kind === 'local-session' ? localHandleResolver()(record.target) : '', record.lane.kind === 'local-cli' ? depositKey(record.target) : '', CLI_HANDLE_RE.test(record.target) ? canvasStore.cliHomeOf(record.target) : '', resolutionPeers()]);
    }
    const receiptTimers = new Set();
    const receiptOutbox = new ReceiptOutbox({
        ledger: taskLedger,
        validate: async (record, row) => {
            const stamp = receiptAuthorityStamp(record);
            const allow = () => stamp === receiptAuthorityStamp(record) ? { ok: true } : { ok: false, code: 'RECEIPT_AUTHORITY_CHANGED', retry: true };
            const refuse = (code, retry = false) => ({ ok: false, code, retry });
            if (record.localKey !== receiptLocalKey || receiptBirth(row, taskLedger.deliveryFor(row.taskId)?.callerKey) !== record.birth || record.sourceKey !== taskLedger.deliveryFor(row.taskId)?.callerKey)
                return refuse('RECEIPT_IDENTITY_CHANGED');
            if (config.isolated)
                return refuse('RECEIPT_ROUTE_UNAVAILABLE', true);
            const author = sessionNodes.get(record.authorId) ?? reminderAgents().find(a => String(a.id) === record.authorId);
            if (!author || sessionTeamOf(author) !== record.authorTeam || archivedSessionFilter()?.(record.authorId) === true)
                return refuse('RECEIPT_AUTHOR_UNAVAILABLE', true);
            if (superagentTeams?.ofSession(record.authorId) !== undefined)
                return refuse('RECEIPT_AUTHORITY_CHANGED');
            const frozenReturn = row.direction === 'inbound' && row.auth?.proof === 'origin-claim' && row.auth.receipt_target === record.target;
            if (row.auth !== undefined && (!frozenReturn || row.auth.admission_rule === 'remote-ref-cli')) {
                const admission = row.auth.admission_rule === 'remote-ref-cli' ? recheckRemoteCliAuthorization(admissionRecords, row.auth) : recheckCallerAdmission(admissionRecords, row.auth.caller, row.auth.target, row.auth.ingress === 'local');
                if (!admission.ok)
                    return refuse('RECEIPT_AUTHORITY_CHANGED');
            }
            if (record.payer !== session) {
                let initiator = false;
                try {
                    initiator = ctx.get('agents')?.requireInitiator() === author;
                }
                catch { /* no initiator */ }
                const frozenReturn = row.direction === 'inbound' && row.auth?.proof === 'origin-claim' && row.auth.receipt_target === record.target;
                if (ownerTeamScope && !initiator && !frozenReturn) {
                    const scope = await outboundScope(senderScopeRecords, record.authorId, record.authorTeam, record.target);
                    if (!scope.ok)
                        return refuse('RECEIPT_AUTHORITY_CHANGED');
                }
            }
            // #1477 3b-3b-ii-d: the grant and the relay's pairing carry a relayed final result; the lane's direct checks do not apply.
            const relayed = relayedResultFor(record);
            if (relayed !== undefined)
                return relayed.route === undefined ? refuse('RECEIPT_RELAY_GRANT') : allow();
            let lane = record.lane;
            if (lane.kind === 'unresolved' && record.attempts === 0) {
                const urls = await directoryPeerCandidates(memoizedCardFetch(), record.target, []);
                const cards = await Promise.all(urls.map(async (url) => ({ url, card: await cachedCardFetch(url) })));
                const available = cards.filter((x) => x.card !== undefined);
                const keys = new Set(available.map(x => x.card.publicKey));
                if (keys.size !== 1 || !available.length)
                    return refuse('RECEIPT_ROUTE_UNAVAILABLE', true);
                lane = { kind: 'peer', url: available[0].url, key: available[0].card.publicKey };
                taskLedger.bindReceiptLane(record.taskId, record.transportId, lane);
            }
            if (lane.kind === 'unresolved')
                return refuse('RECEIPT_RETURN_PROOF_MISSING');
            if (lane.kind === 'local-cli') {
                const key = depositKey(record.target);
                return !key ? refuse('RECEIPT_ROUTE_UNAVAILABLE', true) : key === lane.key ? allow() : refuse('RECEIPT_IDENTITY_CHANGED');
            }
            if (lane.kind === 'local-session') {
                await awaken(lane.sessionId, 10_000);
                const receiver = deliverableNode(lane.sessionId);
                if (!receiver || localHandleResolver()(record.target) !== lane.sessionId)
                    return refuse('RECEIPT_ROUTE_UNAVAILABLE', true);
                return joinedFaceAdmissionRefusal(record.caller, record.target) === undefined && superagentRouterRefusal(undefined, record.target) === undefined && teamAddressRefusal(record.target, record.text) === undefined ? allow() : refuse('RECEIPT_AUTHORITY_CHANGED');
            }
            const pinned = CLI_HANDLE_RE.test(record.target) ? canvasStore.cliHomeOf(record.target) : undefined;
            if (pinned !== undefined && originOf(pinned) !== originOf(lane.url))
                return refuse('RECEIPT_IDENTITY_CHANGED');
            if (!resolutionPeers().some(url => originOf(url) === originOf(lane.url)))
                return refuse('RECEIPT_AUTHORITY_CHANGED');
            const card = await fetchPeerCard(lane.url);
            if (!card)
                return refuse('RECEIPT_ROUTE_UNAVAILABLE', true);
            if (card.publicKey !== lane.key)
                return refuse('RECEIPT_IDENTITY_CHANGED');
            cardCache.set(lane.url, { at: Date.now(), card });
            if (CLI_HANDLE_RE.test(record.target)) {
                const online = await client.fetchCard(lane.url + '/a2a/cli/' + encodeURIComponent(record.target));
                if (!lane.cliKey)
                    return refuse('RECEIPT_RETURN_PROOF_MISSING');
                if (!online || online.team !== record.target)
                    return refuse('RECEIPT_ROUTE_UNAVAILABLE', true);
                if (online.publicKey !== lane.cliKey)
                    return refuse('RECEIPT_IDENTITY_CHANGED');
            }
            // The original authenticated return home is a receipt-only lane, not a discovery membership grant.
            return frozenReturn || peerAdmissionLinkState(lane.url).link === 'linked' || !ownerTeamScope ? allow() : refuse('RECEIPT_AUTHORITY_CHANGED');
        },
        deliver: async (record, reconcile) => {
            const fail = (code, retry, unknown = false) => ({ confirmed: false, code, retry, ...(unknown ? { unknown: true } : {}) });
            const lane = record.lane;
            if (lane.kind === 'unresolved')
                return fail('RECEIPT_RETURN_PROOF_MISSING', false);
            if (lane.kind === 'local-cli') {
                const prior = cliDeposits.readMail(record.target).find(row => row.task_id === record.transportId);
                if (reconcile && !prior)
                    return fail('RECEIPT_ACCEPTANCE_UNKNOWN', true, true);
                try {
                    const evicted = cliDeposits.mailReceipt(record.target, record.caller, record.text, { taskId: record.transportId, contextId: record.contextId, proof: 'in-process', receiptFor: record.taskId, admission: 'local-exempt' });
                    for (const gone of evicted)
                        if (gone.task_id)
                            taskLedger.evictInbound(gone.task_id, taskLedger.find(gone.task_id)?.team ?? record.target);
                }
                catch {
                    return fail('RECEIPT_MAILBOX_COMMIT_FAILED', true);
                }
                return { confirmed: true };
            }
            if (lane.kind === 'local-session') {
                const receiver = deliverableNode(lane.sessionId);
                if (!receiver)
                    return fail('RECEIPT_ROUTE_UNAVAILABLE', true);
                const prior = taskLedger.deliveryFor(record.transportId);
                if (reconcile && (!prior || prior.state === 'reserved'))
                    return fail('RECEIPT_ACCEPTANCE_UNKNOWN', true, true);
                if (prior && (prior.state === 'cancelled' || prior.state === 'failed'))
                    return fail('RECEIPT_PRIOR_TERMINAL', false);
                const header = '[A2A direct] (task ' + record.transportId + ') 未验证（in-process） ' + sanitizeFromClause(record.caller) + ' (routed to ' + record.target + ') sent:';
                followupRelay(receiver, header + '\n\n' + record.text, record.caller, record.authorId, record.transportId, undefined, false);
                const persisted = taskLedger.deliveryFor(record.transportId);
                return persisted && (persisted.state === 'enqueued' || persisted.state === 'claimed') ? { confirmed: true } : fail('RECEIPT_LOCAL_INSERTION_UNCONFIRMED', true, true);
            }
            // #1477 3b-3b-ii-d §5: through the relay, signed for A; a reconcile sends the same text again (A dedupes on it).
            const relayed = relayedResultFor(record);
            if (relayed !== undefined) {
                if (relayed.route === undefined)
                    return fail('RECEIPT_RELAY_GRANT', false);
                const signed = signRelayResult(Buffer.from(record.text, 'utf8'), relayed.audience, nodePrivateKey);
                if (!signed.ok)
                    return fail('RECEIPT_RELAY_REFUSED', false);
                return relayResultAttempt(await client.relayResult(relayed.route, record.text, signed.headers), reconcile);
            }
            const qualified = splitCanvasOwner(record.target);
            const wireTeam = qualified.owner === canvasOwnerFingerprint(lane.key) ? qualified.team : record.target;
            if (reconcile) {
                const fingerprint = peerPayloadFingerprint({ caller: record.caller, message: record.text, noWait: true, team: wireTeam });
                const verdict = await client.queryOutcome(lane.url, record.transportId, fingerprint, new AbortController().signal);
                if (verdict?.found && verdict.status === 'completed' && verdict.receiptDelivery === 'delivered')
                    return { confirmed: true };
                if (verdict?.found && verdict.status === 'completed' && verdict.receiptDelivery === 'refused')
                    return fail('RECEIPT_SETTLEMENT_REFUSED', false);
                if (verdict?.found && verdict.status === 'failed')
                    return fail('RECEIPT_PRIOR_FAILED', false);
                // A fixed id can be replayed safely only while its first claim is still retained, never after unknown/expiry.
                if (!verdict?.found || verdict.status !== 'pending')
                    return fail('RECEIPT_ACCEPTANCE_UNKNOWN', true, true);
                return fail('RECEIPT_PRIOR_PENDING', true, true);
            }
            const result = await client.routeDirect(lane.url, record.target, record.text, record.contextId, new AbortController().signal, record.caller, true, record.transportId);
            recordActivity('out', record.target, lane.url, result.ok);
            if (!result.ok && result.code === WIRE_ERROR_REPLAY_REJECTED) {
                const prior = await client.queryOutcome(lane.url, record.transportId, peerPayloadFingerprint({ caller: record.caller, message: record.text, noWait: true, team: wireTeam }), new AbortController().signal);
                return prior?.found && prior.status === 'completed' && prior.receiptDelivery === 'delivered' ? { confirmed: true } : fail('RECEIPT_REPLAY_UNCONFIRMED', true, true);
            }
            // #747 review M1: an unknown acceptance outranks a no-insertion capability, even an inconsistent one: query, never repost.
            if (!result.ok && result[RECEIPT_NOT_INSERTED] === true && result.acceptance !== 'unknown')
                return fail('RECEIPT_NOT_INSERTED', true);
            // #708 R1: a connection refused before it opened inserted nothing; the same frozen transport is resent when due, never queried forever.
            if (!result.ok && result[RECEIPT_PRECONNECT_REFUSED] === true && result.acceptance !== 'unknown')
                return fail('RECEIPT_PRECONNECT_REFUSED', true);
            if (result.ok && result.settlementRefused === true)
                return fail('RECEIPT_SETTLEMENT_REFUSED', false);
            if (result.ok && (result[RECEIPT_CONFIRMED] !== true || result.acceptance === 'inserted' || result.receiverBookkeeping === 'failed'))
                return fail('RECEIPT_ACCEPTANCE_UNKNOWN', true, true);
            if (result.ok)
                return result.task_id !== record.transportId ? fail('RECEIPT_TRANSPORT_ID_MISMATCH', false, true) : result.settlementRefused === true ? fail('RECEIPT_SETTLEMENT_REFUSED', false) : { confirmed: true };
            if (result.acceptance === 'unknown' || result.code === -32005)
                return fail('RECEIPT_ACCEPTANCE_UNKNOWN', true, true);
            if (result.code === -32011 || result[RECEIPT_RETRYABLE] === true)
                return fail('RECEIPT_TRANSPORT_UNCONFIRMED', true, true);
            return fail(result.code === -32002 ? 'RECEIPT_PAYLOAD_CONFLICT' : 'RECEIPT_DELIVERY_REFUSED', false);
        },
        settle: record => {
            // #881 v2 B2: a receipt returned into a local CLI mailbox was stored before this settlement; its row gets the verdict now.
            return markReturnedReceipt(cliDeposits, record, settleOutboxReceipt(record), message => { logger.warn(message); });
        },
        notify: record => { logger.warn('a2a: receipt delivery blocked ref=%s; retained original return only', nudgeRef(record.taskId)); requestReminderScan(); },
        schedule: ms => {
            let dispose;
            dispose = onceAfter(ctx, () => { receiptTimers.delete(dispose); void receiptOutbox.scan(); }, ms);
            receiptTimers.add(dispose);
        },
        warn: code => logger.warn('a2a: receipt outbox %s', code),
    });
    ctx.effect(() => { const timer = repeatEvery(ctx, () => { void receiptOutbox.scan(); }, REMINDER_SCAN_MS); queueMicrotask(() => { void receiptOutbox.scan(); }); return () => { receiptOutbox.stop(); timer(); for (const stop of receiptTimers)
        stop(); receiptTimers.clear(); }; }, 'a2a: durable original receipt return');
    ctx.on('agent/created', ({ agent }) => { queueMicrotask(() => { receiptOutbox.loaded(String(agent.id)); }); return undefined; });
    /** The original-receipt return's settlement, with the verdict its local mailbox row carries (#881 v2 B2). */
    function settleOutboxReceipt(record) {
        const parsed = parseReceipt(record.text), positive = holdsRow(parsed?.envelope) ? { settlement: 'held' } : { settlement: 'settled' };
        const row = taskLedger.find(record.taskId);
        if (!row) {
            const archived = taskLedger.archive().find(r => r.taskId === record.taskId && r.endedBy === 'receipt');
            if (archived === undefined)
                return { ok: false, settlement: { settlement: 'none', reason: 'not-owed' } };
            return { ok: true, settlement: archivedBySameReceipt(archived, record.payer, parsed?.summary ?? '') ? positive : { settlement: 'none', reason: 'already-settled' } };
        }
        if (row.direction === 'inbound') {
            const ok = settleOwnInbound(record.text, record.target, { caller: record.payer, proof: 'in-process', ingress: 'local' }) && taskLedger.find(record.taskId) === undefined;
            return { ok, settlement: ok ? positive : { settlement: 'none', reason: 'not-resolved' } };
        }
        const judge = settlementJudgeFor({ caller: record.payer, proof: 'in-process', ingress: 'local' }, parsed, true);
        // #884 review B1: an interim return is held only for a settler the judge accepts (an archived row cannot show it).
        const check = judge?.check(row, false);
        const ok = taskLedger.resolveFromMessage(record.text, judge) !== undefined;
        if (ok && check !== undefined && !check.ok)
            return { ok, settlement: { settlement: 'none', reason: check.reason } };
        return { ok, settlement: !ok ? { settlement: 'none', reason: 'not-resolved' } : offChainSettled(record.taskId) ? { settlement: 'none', reason: 'settler-off-chain' } : positive };
    }
    async function deliverRetainedReceipt(record) {
        try {
            const result = await receiptOutbox.send(record.taskId);
            return result.confirmed ? { ok: true, team: record.target, reply: 'original receipt delivered', task_id: record.transportId, context_id: record.contextId ?? '', task_status: 'TASK_STATE_COMPLETED', receipt: 'none', peer_content: record.lane.kind === 'peer' } : { ok: false, error: 'receipt retained; delivery blocked (' + result.code + '); do not redo the original work or replace this receipt', code: -32000, task_id: record.transportId, receipt: 'none', peer_content: false };
        }
        catch {
            return { ok: false, error: 'receipt delivery could not be confirmed; reconcile the retained original transport, do not resend the work', code: -32000, receipt: 'none', peer_content: false };
        }
    }
    function sendAuthoredReceipt(author, row, to, text) {
        let record;
        try {
            record = reserveAuthoredReceipt(author, row, to, text, false);
        }
        catch {
            return Promise.resolve({ ok: false, error: 'original receipt could not be durably reserved; no delivery attempted', code: -32000, receipt: 'none', peer_content: false });
        }
        return deliverRetainedReceipt(record);
    }
    /**
     * Answer for a session: what it ended with, or that its owner took the work back before it had it.
     * v2 envelope projection: header stays byte-compatible for every legacy correlator; the machine JSON rides exactly one
     * following line. #114 S5 binding: onBehalfOf names the session that did the work (the host is only its courier); authRef pins
     * the inbound authorization record the delivery was born with — recorded for audit, judged by S4.
     */
    function answerFor(target, row, to, summary, outcome) {
        const receipt = formatReceipt(row.taskId, `${summary} (auto)`, {
            outcome,
            idempotencyKey: row.taskId,
            onBehalfOf: sessionTeamOf(target),
            ...(row.auth !== undefined ? { authRef: authorizationRef(row.auth) } : {}),
        });
        if (toPage(to, receipt, sessionTeamOf(target)))
            return;
        void deliverRetainedReceipt(reserveAuthoredReceipt(target, row, to, receipt, true)); // what the first throws is the caller's
    }
    /** Whoever gave a session this work hears that it will not do it: one that holds a call open for the answer by that call, one that is owed a receipt by a receipt. */
    function notTakenUp(target, taskId) {
        const id = String(target.id), why = 'not taken up: the owner of this session took it back before the session had it';
        for (const waiter of pendingFinals.get(id) ?? [])
            if (waiter.taskId === taskId) {
                removeFinalWaiter(id, waiter);
                waiter.rejected?.(why);
            }
        const row = taskLedger.find(taskId), to = row?.auth?.receipt_target;
        if (row !== undefined && reconciliationDue(row) && to !== undefined && activeDelegationHolder(row).holder === sessionTeamOf(target))
            answerFor(target, row, to, why, 'rejected');
    }
    function armReceiptAutosend(target, taskId, callerTeam, deliveredText, steerFloor) {
        if (!callerTeam || callerTeam === '')
            return;
        // Never synthesize a receipt for a receipt: answering an envelope by mail
        // would ping-pong both ledgers.
        if (deliveredText.startsWith('[A2A receipt] task '))
            return;
        // Belt and braces for the self-route shape: when the receipt target
        // names the steered agent itself, the waiter's reply would bounce back
        // to the sender as a synthetic receipt for its own task. The delivery
        // guards refuse that shape outright; this keeps the receipt half dead
        // even if a future path reopens it.
        if (callerTeam === `${config.team}/${agentId8(target)}`)
            return;
        // #114 S5: the waiter is tied to THIS task's steer — only a final the
        // target produced after consuming `[A2A direct] (task <id>)` answers it
        // (flushFinals). A busy target's other work line can no longer settle
        // a task it has not read yet (the #61 direct-bb27ec94 shape).
        // Defensive only: no current normal replay/reentry path reaches a second
        // registration. Both wire sites follow the idempotency claim; local tools
        // mint an id per call, background notices mint one, and receipt retries keep
        // their id but exit above (receipts owe no receipts). No present-path mutation
        // coverage claim: this check guards future/internal callers, not replay admission.
        if ((pendingFinals.get(String(target.id)) ?? []).some(entry => entry.purpose === 'receipt' && entry.taskId === taskId))
            return;
        registerFinalWaiter(target, (finalText, placeholder) => {
            // W7 slice-2: a host-authored placeholder (flush timeout, dead
            // session) must not synthesize a COMPLETION receipt — a wedged
            // session has no product, and hook 3 would otherwise ledger the
            // placeholder as one on the same-node loop-back.
            if (placeholder === true)
                return;
            // Idempotency: a row THIS ledger tracks must still be pending
            // (settled/dead rows never re-send). A foreign task id (an inbound
            // route the caller tracks on ITS node) has no local row — the final
            // waiter itself fires at most once per armed task, which is the dedup.
            const row = taskLedger.list().find(entry => entry.taskId === taskId);
            if (row === undefined || row.status !== 'pending' || activeDelegationHolder(row).holder !== sessionTeamOf(target))
                return;
            answerFor(target, row, callerTeam, cut(collapseSummary(finalText, SUMMARY_CAP + 1), SUMMARY_CAP) || 'done', 'completed'); // throws synchronously: the final waiter remains for a later idle
        }, { taskId, steerFloor }, 'receipt');
    }
    /**
     * Register one attributed waiter: HTTP has a flush window, receipt tracking the original task TTL.
     * @param agent - the agent whose next assistant message answers the waiter.
     * @param answer - how the waiter's reply is delivered.
     * @param attribution - #114 S5: attribute by consumption — only the turn
     *   that consumed this task's `[A2A direct] (task <id>)` user message
     *   answers the waiter; the search starts at `steerFloor`, the log length
     *   read just before the steer, so an older steer of a reused id never
     *   anchors it.
     * @returns the registered waiter (for callers that may retract it).
     */
    function registerFinalWaiter(agent, answer, attribution, purpose = 'http') {
        const key = String(agent.id);
        const waiter = {
            answer, purpose,
            sinceEvents: sessionEventCountOf(agent),
            ...(attribution !== undefined && attribution.taskId !== '' ? { taskId: attribution.taskId, scannedTo: attribution.steerFloor } : {}),
        };
        if (purpose === 'receipt') {
            const row = attribution === undefined ? undefined : taskLedger.find(attribution.taskId);
            const remaining = Math.max(0, (row?.startedAt ?? Date.now()) + (config.taskStaleTtlMs ?? TASK_STALE_TTL_MS) - Date.now());
            waiter.timeoutDisposer = onceAfter(ctx, () => removeFinalWaiter(key, waiter), remaining);
        }
        else
            waiter.timeoutDisposer = armFlushTimeout(key, waiter);
        pendingFinals.set(key, [...(pendingFinals.get(key) ?? []), waiter]);
        return waiter;
    }
    /**
     * Keep an admitted session delivery's text for its receiver (src/task-bodies.ts) while `deliver` delivers it; a receipt is settlement traffic, not a task.
     * What was refused is not kept: nobody has it. Whether it arrived is not known of one that is unknown, and that one stays. The ledger has the delivery under `key`: one that is handed on has a number of its own.
     */
    function keepTaskBody(taskId, target, from, message, team, proof, deliver, key = taskId) {
        if (taskId === undefined || key === undefined || taskId === '' || parseReceipt(message) !== null)
            return deliver();
        try {
            taskBodies.keep(taskId, String(target.id), from === '' ? 'unknown' : from, message, { team, unproved: !TRUSTED_PROOFS.has(proof), known: taskLedger.deliveryFor(key) !== undefined });
        }
        catch (error) {
            logger.warn('a2a: task body of %s not kept: %s', taskId, String(error));
        }
        try {
            return deliver();
        }
        catch (error) {
            try {
                if (taskLedger.deliveryFor(key) === undefined)
                    taskBodies.drop(taskId, String(target.id));
            }
            catch { /* it goes with its time */ }
            throw error;
        }
    }
    /**
     * Steer one direct route request into a live agent and resolve with its
     * final reply (final semantics always: the HTTP caller has no other
     * channel to learn the reply). A bridge round that outlived the reply
     * window answers with `status: TASK_STATE_DELIVERED` + the `bridge`
     * marker instead of a (false) completion.
     * @param taskId - the correlation key the steered receipt header carries.
     */
    async function routeIntoAgent(team, message, caller, taskId, proofClause, buildHeader, localFrom, onSteered, callerKey, proof) {
        // Issue #41: a canvas member's own message never comes home to it (`localFrom` is the session here that sends).
        const agent = resolveAgentForTeam(team) ?? canvasLiveAgent(parseCanvasTeamName(team), localFrom);
        if (agent !== undefined) {
            if (localFrom !== undefined && String(agent.id) === localFrom) {
                const ref = selfRouteRefusal(team, agent, message);
                return { ok: false, error: ref.error, next: ref.next };
            }
            return routeIntoAgentFor(agent, team, message, caller, taskId, proofClause, buildHeader, localFrom, onSteered, callerKey, proof);
        }
        // Wake-on-route: a cold joined team materializes on demand, then steers.
        const wake = wakeColdTeam(team, localFrom);
        if (wake.kind === 'flight') {
            return wake.flight.then(agent => routeIntoAgentFor(agent, team, message, caller, taskId, proofClause, buildHeader, localFrom, onSteered, callerKey, proof), (error) => ({ ok: false, error: error instanceof WakeBlockedError
                    ? wakeRefusalText(error.reason, error.message)
                    : `waking the session for team "${team}" failed: ${String(error)}` }));
        }
        // Only the bare process team falls back to the live (initiator) agent.
        // A session-node-shaped team that misses is an error, never a silent
        // redirect: a mistyped or stale short id must not reach another session
        // through the initiator fallback. A bare-team route whose caller IS the
        // resolved agent is refused outright: the initiator is the routing
        // session itself, so delivering would only loop the dispatch home.
        if (team === config.team) {
            const live = liveAgent();
            if (live !== undefined) {
                if (callerIsAgent(live, caller)) {
                    const ref = selfRouteRefusal(team, live, message);
                    return { ok: false, error: ref.error, next: ref.next };
                }
                return routeIntoAgentFor(live, team, message, caller, taskId, proofClause, buildHeader, undefined, onSteered, callerKey, proof);
            }
            return { ok: false, error: 'No live DSH agent is available to accept this message.' };
        }
        return { ok: false, ...(wake.kind === 'no-match' ? { localMiss: true } : {}), error: wake.kind === 'blocked' ? wake.detail : wake.kind === 'no-face' ? noWakeFaceText(team) : wake.kind === 'archived' ? archivedColdMatchText(team) : noColdMatchText(team) };
    }
    /**
     * Steer one direct route request into one named agent and resolve with its
     * final reply.
     * @param agent - the session-node agent the request addresses.
     * @param team - team name the caller routed to (diagnostics).
     * @param message - request text.
     * @param caller - caller label for the steered prefix.
     * @returns the agent's final reply, or the explicit failure.
     */
    function routeIntoAgentFor(agent, team, message, caller, taskId, proofClause, buildHeader, localFrom, onSteered, callerKey, proof) {
        // superagent v4: whatever address resolved to it (a canvas team, the node team), the router takes no A2A work.
        if (superagentTeams?.ofSession(String(agent.id)) !== undefined) {
            return Promise.resolve({ ok: false, error: superagentRouterRefusal(undefined, String(agent.id)) ?? 'superagent team sessions take no A2A work' });
        }
        return new Promise((resolve) => {
            // #306: synchronous replies use the same reading-turn attribution as automatic receipts.
            // Registering and steering are synchronous, so this is the exact pre-steer floor.
            const floorAtRegistration = sessionEventCountOf(agent);
            let admissionFinished = false;
            let earlyReply;
            const waiter = registerFinalWaiter(agent, (text, placeholder) => {
                // Preserve #305's reply_final contract: only this task's own completed reading turn qualifies.
                let ownTurn = false;
                if (placeholder !== true && taskId !== undefined && taskId !== '') {
                    // The session may have been emptied and loaded anew since, and its log with it.
                    const events = sessionEventsOf(ctx.get('agents')?.get(agent.id) ?? agent);
                    const read = consumptionIndex(events, taskId, waiter.sinceEvents);
                    const window = read === undefined ? undefined : readingTurnReply(events, read);
                    ownTurn = window !== undefined && window.completed && window.reply !== '' && window.reply === text;
                }
                const result = { ok: true, reply: text, ...(placeholder === true ? { placeholder: true } : {}), ...(ownTurn ? { ownTurn: true } : {}) };
                if (admissionFinished)
                    resolve(result);
                else
                    earlyReply = result;
            }, taskId !== undefined && taskId !== '' ? { taskId, steerFloor: floorAtRegistration } : undefined);
            // Not a failure: after one the work would be offered to whoever else can take it.
            waiter.rejected = why => { resolve({ ok: true, reply: why, status: 'TASK_STATE_REJECTED' }); };
            // The header names the sender first: `caller` is the routing node's
            // own label (the session that issued the route), while `team` is this
            // request's target — showing the target as "remote team" hid the
            // actual origin behind the receiver's own team name. The task id, when
            // the caller supplied one, rides the header so an "[A2A receipt] task
            // <id>" answer correlates with the caller's own route result.
            const from = caller === '' ? 'an unknown node' : caller;
            const headerLine = buildHeader !== undefined && taskId !== undefined
                ? buildHeader(from)
                : `[A2A direct] ${taskId === undefined ? '' : `(task ${taskId}) `}未验证（in-process） ${sanitizeFromClause(from)} (routed to ${team}) sent:`;
            const text = `${headerLine}\n\n${message}`;
            try {
                const floor = sessionEventCountOf(agent);
                // #693 review F3: the one seam every admitted session delivery passes (wire async and sync, same-host sync).
                const acceptance = keepTaskBody(taskId, agent, caller, message, team, proof ?? 'in-process', () => followupRelay(agent, text, caller === '' ? undefined : caller, localFrom, taskId, callerKey, onSteered !== undefined));
                onSteered?.(agent, floor, acceptance);
                if (acceptance === 'inserted') {
                    removeFinalWaiter(String(agent.id), waiter);
                    resolve({ ok: true, reply: ACCEPTANCE_INSERTED_NOTE, acceptance, placeholder: true });
                    return;
                }
                admissionFinished = true;
                if (earlyReply)
                    resolve(earlyReply);
                if (onSteered !== undefined && hasEventTypeSince(agent, floor, 'assistant/message'))
                    queueMicrotask(() => flushFinals(String(agent.id))); // synchronous final may already have emitted idle
            }
            catch (error) {
                // The waiter was registered above, so the key always holds it; the
                // map-of-arrays stays a plain read.
                const key = String(agent.id);
                const entries = pendingFinals.get(key) ?? [];
                const kept = entries.filter(entry => entry !== waiter);
                if (kept.length === 0)
                    pendingFinals.delete(key);
                else
                    pendingFinals.set(key, kept);
                waiter.timeoutDisposer?.();
                if (error instanceof AdmittedBookkeepingError) {
                    resolve({ ok: true, reply: ADMITTED_BOOKKEEPING_NOTE, receiverBookkeeping: 'failed', placeholder: true });
                    return;
                }
                if (error instanceof FollowupAcceptanceUnknown) {
                    resolve({ ok: false, error: ACCEPTANCE_UNKNOWN_NOTE, acceptance: 'unknown' });
                    return;
                }
                // #713 A2: reserve refused before enqueue — this occurrence was not sent; say so, typed.
                const refusal = capacityRefusalOf(error);
                if (refusal) {
                    resolve({ ok: false, error: capacityRefusalNote(refusal), refusal });
                    return;
                }
                resolve({ ok: false, error: `The DSH session rejected the message: ${String(error)}` });
            }
        });
    }
    /* ── gh#9+gh#10 OriginClaim (docs/protocol/delivery-origin-auth.md,
       src/origin-claim.ts): the caller's card key signs the envelope; the
       bound form must name one of OUR origins and the route it hits. ts skew
       ±5 min, no receiver-side state. Fail-closed everywhere. */
    /** legacyInbound warn metric (M1): envelope-absent deliveries during the
     *  window — the operator watches the tail drain before closing it. */
    let legacyInboundCount = 0;
    /** unboundInbound: accepted unbound (v1) envelopes — the drain gauge for
     *  closing originClaimUnboundWindow; boundMissInbound: those of them whose
     *  bound form missed (a peer dials us by a name not in our audiences). */
    let unboundInboundCount = 0, boundMissInboundCount = 0;
    /** #64 step 2: the same three counts by UTC day on disk, so the 7-day zero measure survives restarts. */
    const windowMeasure = new WindowMeasure(join(home, 'a2a', 'origin-claim-window.json'), Date.now, message => logger.warn(message));
    {
        // A day the host runs is a measured day even when nothing arrives: touch it hourly (cheap no-op once it exists).
        const timer = setInterval(() => { windowMeasure.touch(); }, 3_600_000);
        timer.unref?.();
        // close() writes anything left and marks the run clean; an unclean run's days are invalid on the next boot.
        ctx.effect(() => () => { clearInterval(timer); windowMeasure.close(); }, 'a2a: OriginClaim window measure day tick');
    }
    /** #64: the same traffic by source, since this process started; and the hosts no count can see. Measurement only. */
    const originClaimMeter = new OriginClaimMeter();
    const originClaimSources = () => originClaimMeter.reading(config.team, [...cardCache].flatMap(([url, entry]) => entry.card === undefined ? [] : [{ url, team: entry.card.team }]));
    const originClaimUnboundWindowStatus = () => originClaimUnboundWindowReading({
        open: config.originClaimUnboundWindow === true,
        hits: unboundInboundCount,
        boundMissHits: boundMissInboundCount,
        window: windowMeasure.view(),
        lastHitAt: windowMeasure.lastUnboundHitAt(),
    });
    /** Which verified callers missed, and the origin they dialled: what to add to originClaimAudiences (#64). */
    const boundMissRecent = [];
    const noteBoundMiss = (miss) => {
        boundMissInboundCount += 1;
        windowMeasure.note('boundMiss');
        const at = boundMissRecent.findIndex(row => row.caller === miss.caller && row.audience === miss.audience);
        const row = at >= 0 ? boundMissRecent.splice(at, 1)[0] : { ...miss, count: 0, lastAt: 0 };
        boundMissRecent.unshift({ ...row, count: row.count + 1, lastAt: Date.now() });
        boundMissRecent.length = Math.min(boundMissRecent.length, 16);
    };
    /** The misses still to be mended: a caller of an address this host lists by now is taken. */
    const openMisses = () => boundMissRecent.filter(row => ![ownCardUrl, ...config.originClaimAudiences ?? []].some(url => originOf(url) === originOf(row.audience)));
    /**
     * Envelopes that were present but failed verification, by claimed caller, claimed URL and reason —
     * `bad-ts` is a sender clock off by more than ±5 min, `no-card`/`bad-sig` a key or reachability fault.
     * Observation only: the faces' refusals are unchanged. Caller fields are the sender's unverified
     * header values (capped), so read them as claims, not identities. Counts verification attempts.
     */
    let claimRejectsInboundCount = 0;
    const claimRejectsRecent = [];
    const noteClaimReject = (req, reason) => {
        claimRejectsInboundCount += 1;
        const header = (name) => String(req.headers[name] ?? '').slice(0, 200);
        const caller = header('x-a2a-caller'), callerUrl = header('x-a2a-caller-url');
        const at = claimRejectsRecent.findIndex(row => row.caller === caller && row.callerUrl === callerUrl && row.reason === reason);
        const row = at >= 0 ? claimRejectsRecent.splice(at, 1)[0] : { caller, callerUrl, reason, count: 0, lastAt: 0 };
        claimRejectsRecent.unshift({ ...row, count: row.count + 1, lastAt: Date.now() });
        claimRejectsRecent.length = Math.min(claimRejectsRecent.length, 16);
    };
    /** Whether a claim signed for `callerUrl` speaks for the host listed at `peer`: a root URL for its origin, a mounted card for its exact URL (#189). */
    const speaksFor = (callerUrl, peer) => {
        try {
            return isRootOriginUrl(callerUrl) ? new URL(peer).origin === new URL(callerUrl).origin : sameMountedUrl(peer, callerUrl);
        }
        catch {
            return false;
        }
    };
    /** Our configured seeds anchor origin claims. */
    const configuredSeedCaller = (callerUrl) => config.peers.some(peer => speaksFor(callerUrl, peer));
    /**
     * Whether this host knows the host that signed: itself, one its owner listed, paired with or gave a key, or one whose
     * session the owner confirmed on a canvas under this key. A signature that holds proves the key of the card at that address, and a card
     * certifies only itself (docs/protocol/delivery-origin-auth.md §3). So whatever a host's name opens (words into a session,
     * session logs, files) asks this first.
     *
     * A host is known by its address as the owner wrote it, else by its key, read from the cards at the listed addresses: it may
     * be listed under another of its own. Those the listed hosts merely name on their cards are not known: nobody here chose them.
     * One that is not known is kept with the refused claims, where the owner sees it.
     */
    async function knownHost(req, claim) {
        // Where an `apiKey` is set, whoever comes this far has brought a key of the owner's ({@link peerKeyAdmits}).
        if (config.apiKey !== '' || claim.verifiedVia === 'paired-pin')
            return true;
        const key = claim.card.publicKey, listed = resolutionPeers();
        if (key === encodePublicKey(createPublicKey(nodePrivateKey)) || listed.some(peer => speaksFor(claim.callerUrl, peer)) || confirmedOnCanvas(key))
            return true;
        const ofKey = async (peer) => { if ((await cachedCardFetch(peer))?.publicKey === key)
            return true; throw new Error('another host'); };
        return await Promise.any(listed.map(ofKey)).catch(() => { noteClaimReject(req, 'unknown-host'); return false; });
    }
    // #312: topology-only callbacks must never replace a full session/roster card cache entry.
    const signedDiscoveryPeers = new Map();
    // #838 H: the home-layer writer calls this after every successful a2a write. Tightening must bite at once: a removed
    // peer, audience or per-peer claim URL loses the caches and derived state that would keep it alive; loosening needs none.
    const takeSettings = (overlay) => {
        const diff = liveNet.reload(overlay, message => logger.warn(message));
        if (typeof overlay.teamScope === 'boolean')
            ownerTeamScope = overlay.teamScope;
        if (overlay.seatNames !== undefined)
            ownerSeatNames = loadSeatNames(overlay.seatNames, reason => logger.warn(reason));
        if (diff.changed.length === 0)
            return;
        // #1477 L8 A: pinned keys went off. The relayed tasks still open finish as they entered; list them for the owner.
        if (diff.changed.includes('originClaimPinnedKeys') && config.originClaimPinnedKeys !== true) {
            try {
                const list = writeRelayRollback(join(home, 'a2a', 'relay-rollback.json'), relayRollbackTasks(taskLedger.list()), Date.now());
                relayRollback = { at: list.at, tasks: list.tasks.length };
                logger.warn(`a2a: pinned keys turned off; ${String(list.tasks.length)} relayed task(s) still open, listed in a2a/relay-rollback.json${list.tasks.length > 0 ? `: ${list.tasks.map(task => task.taskId).join(', ')}` : ''}`);
            }
            catch (error) {
                logger.warn(`a2a: pinned keys turned off; the relayed reconciliation list was not written: ${String(error)}`);
            }
        }
        if (diff.changed.includes('originClaimByPeer')) {
            originClaimByPeer = normalizeOriginClaimByPeer(config.originClaimByPeer);
            for (const row of originClaimByPeer.ignored)
                logger.warn(originClaimByPeerWarning(row));
        }
        if (diff.changed.includes('peers')) {
            peerStore.setSeeds(config.peers);
            for (const url of diff.removedPeers)
                peerStore.drop(url);
            forgetPeerEntries(diff.removedPeers, cardCache, signedDiscoveryPeers);
        }
        if (diff.changed.includes('originClaimUrl') && ownCardUrl !== '')
            ownCardUrl = config.originClaimUrl !== '' ? config.originClaimUrl : ownCardUrlDefault;
        // What a peer showed this host under its old address says nothing about the new one: its card is read again when next needed.
        if (diff.changed.includes('originClaimUrl') || diff.changed.includes('originClaimByPeer'))
            for (const [url, entry] of [...cardCache])
                cardCache.set(url, { ...entry, at: 0 });
        logger.info(`a2a: network config hot-applied (${diff.changed.join(', ')})`);
    };
    const stopHotNet = onHomeA2aWritten(home, takeSettings);
    ctx.effect(() => () => { stopHotNet(); }, 'a2a: hot network config');
    // The host watches its settings files as well: about two seconds after a write it brings the plugin the new configuration
    // and restarts it, unless the plugin takes the change itself. A restart drops the invites and the pairing proposals waiting
    // here, and whatever is under way, so a change that applies at once is taken; any other still restarts the plugin.
    // The restart is the last argument: cordis 4.0 passes (config, noSave, restart), 4.1 (config, restart).
    // This start was given the settings as the files have them: what was brought or written before it, also while it was off, is in them.
    homeA2aBrought(home, {});
    ctx.effect(() => ctx.on('internal/update', (after, ...rest) => {
        const live = liveChange(bootConfig, after);
        homeA2aBrought(home, live ?? {});
        if (live === undefined)
            return rest.at(-1)();
        takeSettings(live);
    }), 'a2a: settings files');
    // #1477 C-min (3b-1b-ii): a paired host's claim is verified under the key the owner pinned at pairing, without fetching
    // its card (src/pinned-verify.ts). Off by default (O5 A); what the pinned path does not decide goes on to the online path.
    const pairedPinCounts = { verified: 0, keyConflict: 0, revokedRefused: 0 };
    // #1477 3b-3a: results taken in on /a2a/relay-result since the host started.
    const relayResultCounts = { settled: 0, replay: 0, conflict: 0, refused: 0, late: 0 };
    // #1477 3b-3b: requests through a relay taken here, and refused by why (the caller is told only `relay-hop`); `checks`:
    // the link checks among them this host answered (3b-5 slice 5, docs/design/1477-relay-first-contact.md §10).
    const relayHopCounts = { taken: 0, checks: 0, refused: {} };
    /** #1477 L8 A: the last reconciliation list this process wrote when pinned keys went off. */
    let relayRollback;
    // #1477 3b-3b-ii-a: requests this host forwarded as the relay, and refused by why.
    const relayForwardCounts = { forwarded: 0, refused: {} };
    const relayResultForwardCounts = { forwarded: 0, refused: {} };
    const relayHopGrants = new RelayGrants(join(home, 'a2a', 'relay-grants.json'), pairingIn(pairedPeersBook));
    const pinnedVerifier = new PinnedKeyVerifier({ read: () => (config.originClaimPinnedKeys === true ? 'on' : 'off') }, {
        verified: () => { pairedPinCounts.verified += 1; },
        keyConflict: () => { pairedPinCounts.keyConflict += 1; },
        revokedRefused: () => { pairedPinCounts.revokedRefused += 1; },
    });
    const pairedTrust = new PairedTrust(pairedPeersPath);
    async function verifyOriginClaim(req, options) {
        const pinned = pinnedClaim(req, {
            verifier: pinnedVerifier, trust: pairedTrust, cardCache, cardCacheTtlMs: config.cardCacheTtlMs,
            audiences: [ownCardUrl, ...config.originClaimAudiences ?? []], loopbackArrival: (config.originClaimUrl ?? '') === '',
            ...(options?.cli === true ? { cliDeposited: (url) => cliDepositCard(url) !== undefined } : {}),
            ...(options?.rawBody !== undefined ? { rawBody: options.rawBody } : {}),
            now: Date.now(),
        });
        const relayed = relayedClaim({ method: req.method ?? '', url: req.url ?? '', rawHeaders: req.rawHeaders }, options?.relay, pinned, {
            grant: id => relayHopGrants.lookup(id), peer: id => pairedPeersBook.list()?.find(peer => peer.id === id),
            audiences: [ownCardUrl, ...config.originClaimAudiences ?? []], now: Date.now(),
        });
        if (relayed !== undefined) {
            if (relayed.why !== undefined)
                relayHopCounts.refused[relayed.why] = (relayHopCounts.refused[relayed.why] ?? 0) + 1;
            if (!relayed.verdict.ok)
                noteClaimReject(req, relayed.verdict.reason);
            else {
                relayHopCounts.taken += 1;
                originClaimMeter.note(req, 'bound', { source: originOf(relayed.verdict.callerUrl), team: relayed.verdict.caller, verified: true });
            }
            return relayed.verdict;
        }
        if (pinned !== undefined) {
            if (!pinned.ok)
                noteClaimReject(req, pinned.reason);
            else
                originClaimMeter.note(req, 'bound', { source: originOf(pinned.callerUrl), team: pinned.caller, verified: true });
            return pinned;
        }
        const claim = await verifyOriginClaimOf(req, {
            cardCache,
            fetch: fetchImpl,
            freshCard: true,
            audiences: [ownCardUrl, ...config.originClaimAudiences ?? []],
            unboundOpen: config.originClaimUnboundWindow === true,
            onUnbound: () => { unboundInboundCount += 1; windowMeasure.note('unbound'); },
            onBoundMiss: noteBoundMiss,
            loopbackArrival: (config.originClaimUrl ?? '') === '',
            now: Date.now(),
            ...(options?.cli === true ? { cliDeposit: cliDepositCard } : {}),
            ...(options?.rawBody !== undefined ? { rawBody: options.rawBody } : {}),
        });
        if (!claim.ok && claim.reason !== 'absent')
            noteClaimReject(req, claim.reason);
        // A CLI identity is its own source (claim.caller is then its full handle), not the home it signs through.
        if (claim.ok)
            originClaimMeter.note(req, claim.bound ? 'bound' : 'unbound', claim.cli === true
                ? { source: claim.caller, team: claim.caller.split('/')[0], verified: true, cli: true }
                : { source: originOf(claim.callerUrl), team: claim.caller, verified: true });
        // superagent-root-team S5: what a verified remote CLI identity declares, for callerCapability (bounded, newest kept).
        if (claim.ok && claim.cli === true && claim.bound && typeof claim.caller === 'string') {
            const card = claim.card;
            const capabilities = typeof card.capabilities === 'object' && card.capabilities !== null ? card.capabilities : {};
            cliCapabilities.delete(claim.caller);
            cliCapabilities.set(claim.caller, { capabilities, expiresAt: typeof card.expiresAt === 'number' ? card.expiresAt : Date.now() + 3_600_000 });
            if (cliCapabilities.size > 256)
                cliCapabilities.delete(cliCapabilities.keys().next().value);
        }
        // #312: recover bilateral seed evidence from a signed, reduction-only card,
        // never from a caller-selected unseeded URL and never recursively.
        const discovery = new URL(req.url ?? '/', 'http://x').searchParams.get('discovery') === '1';
        if (!discovery && claim.ok && claim.cli !== true && claim.card.peers === undefined && configuredSeedCaller(claim.callerUrl)) {
            const discoveryKey = new URL(claim.callerUrl).href.replace(/\/$/, '');
            const known = signedDiscoveryPeers.get(discoveryKey);
            if (known !== undefined && known.key === claim.card.publicKey && known.expiresAt > Date.now() && Date.now() - known.at < config.cardCacheTtlMs)
                return { ...claim, card: { ...claim.card, peers: known.peers } };
            const target = claim.callerUrl.replace(/\/$/, '') + '/.well-known/agent-card.json?discovery=1';
            try {
                const response = await peerFetch(target, { method: 'GET', headers: peerRequestHeaders(target, 'GET'), redirect: 'manual', signal: AbortSignal.timeout(5_000) });
                if (response.ok) {
                    const verified = verifyCard(JSON.parse(await response.text()), Date.now());
                    if (verified.ok && verified.card.publicKey === claim.card.publicKey && verified.card.team === claim.card.team) {
                        if (verified.card.peers !== undefined) {
                            signedDiscoveryPeers.set(discoveryKey, { at: Date.now(), expiresAt: verified.card.expiresAt, key: verified.card.publicKey, peers: verified.card.peers });
                            if (signedDiscoveryPeers.size > 64)
                                signedDiscoveryPeers.delete(signedDiscoveryPeers.keys().next().value);
                        }
                        return { ...claim, card: { ...claim.card, ...(verified.card.peers !== undefined ? { peers: verified.card.peers } : {}) } };
                    }
                }
            }
            catch { /* unavailable refresh keeps bilateral-link checks closed */ }
        }
        return claim;
    }
    /**
     * gh#133: the deposited card a CLI claim is judged by, or undefined when
     * the claim URL is not a deposit face of a handle held here (the ordinary
     * zone path then decides). The URL's last path segments must be
     * `/a2a/cli/<handle>` (any prefix or origin: the CLI dials its home under
     * whatever address it can — the deposited key, not the address, is the
     * proof). origin-claim.ts verifies the signature under that card and the
     * signed name against the handle's own; the claim's caller is the full
     * HANDLE, so it covers exactly that handle — never a namesake CLI, a zone
     * session, or the host face (review of PR #135 P1).
     */
    function cliDepositCard(callerUrl) {
        let path;
        try {
            path = new URL(callerUrl).pathname;
        }
        catch {
            return undefined;
        }
        const segment = /\/a2a\/cli\/([^/]+)\/?$/.exec(path)?.[1];
        if (segment === undefined)
            return undefined;
        let handle;
        try {
            handle = decodeURIComponent(segment);
        }
        catch {
            return undefined;
        }
        const shape = CLI_HANDLE_RE.exec(handle);
        const deposit = shape === null ? undefined : cliDeposits.get(handle);
        if (shape === null || deposit === undefined)
            return undefined;
        try {
            const verdict = verifyCard(JSON.parse(deposit.cardJson), Date.now());
            return { handle, name: shape[1], card: verdict.ok && verdict.card.team === handle ? verdict.card : undefined };
        }
        catch {
            return { handle, name: shape[1], card: undefined };
        }
    }
    /**
     * W3 (#18 half-side): is a VERIFIED caller LINKED to this host? Key
     * possession proves the caller is a real host; it says nothing about a
     * relationship with US. The full card carries collaboration facts
     * (sessionTeams/rosters), so it additionally requires a link:
     *   1. same-host membership — the caller's card URL origin equals OUR
     *      card URL origin (the loopback self-fetch face: true self is an
     *      ORIGIN equality; zone-name equality carries no identity in a
     *      single-zone fleet), or one of our session pseudo-handles;
     *   2. a canvas remote ref — the EXACT handle only (#19 D1, ruling
     *      final: the zone-sibling variant was a blanket fallback that any
     *      one ref opened to a whole zone's hosts in single-zone fleets; the
     *      operator names THAT node, that node links);
     *   3. BILATERAL seeding (review M1 fix): our config.peers contains the
     *      caller's URL **and** the caller's card (fetched fresh during
     *      verification) carries our origin among its peers — both
     *      operators made the gesture, each on their own side. The single-
     *      sided card-claims variant was a hole the reviewer's adversarial
     *      probe walked through (one config.peers line → full card with
     *      zero commitment from us): peers is an unsigned served-fresh
     *      field, exactly the self-description trust class N3/V5 abolished.
     *      Our operator's config anchors; the card shadow corroborates.
     *   4. #1477 C-min, with originClaimPinnedKeys on: an active pairing the owner reviewed (same team, key and confirmed
     *      address), read from this host's own pairing book.
     */
    function callerLinkedToThisHost(caller, callerUrl, callerCard) {
        // gh#133 review: a CLI identity's card (team = its handle) is never a host link, whatever face asks.
        if (callerCard !== undefined && CLI_HANDLE_RE.test(callerCard.team))
            return false;
        // Basis 1, same-host membership (review second-round M-fix): "self" is
        // an ORIGIN equality, not a zone-name equality. `caller === config.team`
        // granted unconditionally in a single-zone fleet (the deployment
        // reality: every host named 'dsh') — any verified caller naming the
        // shared zone string was "us". True self is the loopback self-fetch
        // face: the caller's card URL origin equals OUR card URL origin.
        try {
            if (callerUrl !== '' && isOwnClaimCaller(callerUrl, allOwnClaimUrls(originClaimByPeer.rules, ownCardUrl)))
                return true;
        }
        catch { /* malformed callerUrl — falls through to the record bases */ }
        for (const id of joinedSessions.list()) {
            if (`${config.team}/${id8(id)}` === caller)
                return true;
        }
        // #19 D1 (ruling final): canvas remote refs admit by EXACT HANDLE only.
        // The zone-sibling variant (`refZone === zone`) was a blanket fallback —
        // in a single-zone fleet any one ref linked the whole zone face, the
        // exact trust shape the exposure ruling removed. Exact handle in, the
        // operator named THAT node.
        for (const name of canvasStore.list()) {
            for (const ref of canvasStore.remoteMembersOf(name)) {
                if (ref === caller)
                    return true;
                const qualified = splitQualifiedMember(ref);
                if (qualified?.handle === caller && callerCard?.publicKey === canvasStore.ownerKeyOf(ref))
                    return true;
            }
        }
        // Basis 3, BILATERAL (review M1 fix): OUR config.peers seeds a URL
        // whose origin matches the caller's card URL, AND the caller's card
        // reciprocates by carrying OUR origin among its peers — both
        // operators made the gesture, each on their own side. The single-
        // sided card-claims variant was a hole the reviewer's adversarial
        // probe walked through (one config.peers line on the CALLER → full
        // card with zero commitment from us): peers is an unsigned
        // served-fresh field, exactly the self-description trust class
        // N3/V5 abolished. Our operator's own config anchors; the card
        // shadow only corroborates.
        // #787: only the default ownCardUrl and the claim URL mapped for THIS caller count as us.
        if (callerCard !== undefined && ownCardUrl !== '' && configuredSeedCaller(callerUrl) && cardListsOwnClaim(callerCard.peers, ownClaimUrlsFor(callerUrl)))
            return true;
        // #1477 C-min (3b-1b-ii): with pinned keys on, an active pairing the owner reviewed is the bilateral gesture basis 3
        // stands for (both owners confirmed it, each on their own side), read from THIS host's book: the same team, the same
        // key and a confirmed address. A revoked or unreviewed pairing never links; with the switch off nothing changes.
        if (config.originClaimPinnedKeys === true && callerCard !== undefined) {
            const paired = pairedTrust.lookupForPinnedKey({ team: caller, callerUrl });
            if (paired.state === 'active' && paired.row.publicKey === callerCard.publicKey)
                return true;
        }
        return false;
    }
    /* ── Inbound admission shared by the peer faces (/a2a/direct,
       /a2a/log) and — since the boundary-hardening wave (W1) — the LOCAL
       dispatch candidate: caller_session is the protocol contract.
       Anonymous is refused, and admission is decided by THIS host's own
       records — never by the caller's self-description (gh#7 N3, V3/V5).
       Returns the refusal detail, or undefined when admissible. */
    /**
     * W1/W2 shared-team admission core (pure over the host's stores): a
     * same-zone zone/id8 caller passes when it holds a team this host's
     * records also hold. The caller's basis is its canvas memberships (W2②:
     * canvas teammates share a team by being in the team); the host's basis is
     * the routable set (bare zone, joined handles, canvas names). Used by both the inbound faces and the local
     * dispatch candidate so the two paths can never diverge.
     */
    // gh#114 S1: the admission rules live in src/task-auth.ts as one pure
    // decision over these records; the closures below are thin wrappers, so
    // the faces' refusal texts and the authorization record (S2) can never
    // disagree. Records are read at decision time, never copied.
    function* orgsOn(cached) {
        for (const { card } of cached) {
            const org = card?.canvasOrg;
            if (Array.isArray(org))
                yield org.map(row => ({ ...row, members: Array.isArray(row.members) ? row.members.map((ref) => splitQualifiedMember(ref) && localHandleResolver()(ref) !== undefined ? splitQualifiedMember(ref).handle : ref) : row.members }));
        }
    }
    const admissionRecords = {
        zone: config.team,
        get teamScope() { return ownerTeamScope; },
        id8,
        canvasTeamOf,
        joined: () => joinedSessions.list(),
        canvasNames: () => canvasStore.list(),
        canvasTeamsOf: sessionId => canvasTeamsOfSession(sessionId),
        canvasMembersOf: name => canvasLocalMembersOf(name),
        canvasRemoteMembersOf: name => canvasStore.remoteMembersOf(name),
        canvasRequestersOf: name => canvasStore.requestersOf(name),
        peerOrgs: () => orgsOn(cardCache.values()),
        listedPeerOrgs: () => orgsOn(resolutionPeers().flatMap(url => cardCache.get(url) ?? [])),
        liveNodeIds: () => [...sessionNodes.values()].map(agent => String(agent.id)),
        cliDeposited: handle => cliDeposits.get(handle) !== undefined,
        cliHomeOf: handle => canvasStore.cliHomeOf(handle),
    };
    /**
     * v5-B2: an identity's `admission` query rechecks a caller it already took (its key was verified when the delivery came
     * in): only that the operator's link still stands. A confirmed canvas remote reference pinned with its key is that link
     * for the bare handle too — the delivery-time records match a qualified reference only under the signer's key, which a
     * recheck does not carry.
     */
    const linkRecheckRecords = () => ({
        ...admissionRecords,
        canvasRemoteMembersOf: name => canvasStore.remoteMembersOf(name).flatMap(ref => {
            const qualified = splitQualifiedMember(ref);
            if (qualified === undefined)
                return [ref];
            return memberProvenance(ref, canvasStore.ownerKeyOf(ref), encodePublicKey(createPublicKey(nodePrivateKey))) === 'confirmed-remote' ? [ref, qualified.handle] : [ref];
        }),
    });
    /** W1: the joined-face gate of the local dispatch candidate (see joinedFaceAdmission). */
    function joinedFaceAdmissionRefusal(callerSession, targetTeam) {
        const verdict = joinedFaceAdmission(admissionRecords, callerSession, targetTeam);
        return verdict === undefined ? undefined : refusalOf(verdict);
    }
    /**
     * Owner ruling 2026-11-14 (option B): the canvas team a session on a linked host may ask — a superagent team's canvas
     * address only. #697 review: the evidence is the request's own — its bound claim from a root card (not this host's key,
     * not a CLI identity), the host at exactly that origin and key linked by the operator ({@link intakeHostLinked}, never a
     * bare-ref zone match), and that host's card, read FRESH now,
     * listing the caller as one of its sessions (never an earlier cached listing). The admitted origin and key are kept for
     * the rechecks. Whether the team takes the request stays the team owner's sender card (M12).
     */
    async function superagentIntakeBasis(team, caller, claim, taskId) {
        if (superagentTeams === undefined || claim.cli === true || claim.bound !== true || !isRootOriginUrl(claim.callerUrl) || !claimCovers(caller, claim.caller))
            return undefined;
        const canvas = canvasStore.list().find(name => canvasTeamOf(name) === team);
        if (canvas === undefined || superagentTeams.ofCanvas(canvas) === undefined)
            return undefined;
        const key = claim.card.publicKey;
        if (typeof key !== 'string' || key === '' || key === encodePublicKey(createPublicKey(nodePrivateKey)))
            return undefined;
        if (!intakeCallerShape(caller))
            return undefined;
        let origin;
        try {
            origin = new URL(claim.callerUrl).origin;
        }
        catch {
            return undefined;
        }
        for (const url of new Set([...peerStore.list(), ...resolutionPeers()])) {
            try {
                if (new URL(url).origin !== origin)
                    continue;
            }
            catch {
                continue;
            }
            const card = await fetchPeerCard(url);
            if (card === undefined || card.publicKey !== key)
                continue;
            cardCache.set(url, { at: Date.now(), card });
            if (!intakeHostLinked(origin, key))
                continue;
            if (!(card.sessionTeams ?? []).some(row => row.team === caller))
                continue;
            // The task's birth provenance, written once (#697 review R1): a replay of this task under another host's key is refused.
            if (taskId === '' || !intakeOrigins.record({ task: taskId, caller, team, origin, key }))
                return undefined;
            return team;
        }
        return undefined;
    }
    /** A session handle shape, and not one of this host's own sessions. */
    function intakeCallerShape(caller) {
        if (!/^[^/\s]+\/[0-9a-f]{8}$/.test(caller))
            return false;
        return !joinedSessions.list().some(id => `${config.team}/${id8(id)}` === caller) && ![...sessionNodes.keys()].some(id => `${config.team}/${id8(id)}` === caller);
    }
    /**
     * #697 review F1: whether the operator linked the host at exactly `origin` under `key` — a bilateral seed (we seed that
     * origin and its card, under that key, seeds us), a pairing through a relay ({@link relayPairedAs}) or a key-pinned
     * canvas remote reference confirmed for that key. A bare legacy reference's zone match (peerAdmissionLinkState's
     * compatibility basis) is never a link here.
     */
    function intakeHostLinked(origin, key) {
        return seededBothWays(origin, key) || relayPairedAs(origin, key) || confirmedOnCanvas(key);
    }
    /** The owner confirmed a session of the host with this key on a canvas here. */
    function confirmedOnCanvas(key) {
        const ownKey = encodePublicKey(createPublicKey(nodePrivateKey));
        return canvasStore.list().some(name => canvasStore.remoteMembersOf(name).some(ref => splitQualifiedMember(ref) !== undefined && canvasStore.ownerKeyOf(ref) === key && memberProvenance(ref, key, ownKey) === 'confirmed-remote'));
    }
    /** This host seeds the one at `origin`, and that one's card, under this key, seeds us. */
    function seededBothWays(origin, key) {
        const ourOrigin = ownCardUrl === '' ? '' : (() => { try {
            return new URL(ownCardUrl).origin;
        }
        catch {
            return '';
        } })();
        const sameOrigin = (u) => { try {
            return new URL(u).origin === origin;
        }
        catch {
            return false;
        } };
        const peerUrl = config.peers.find(sameOrigin) ?? origin;
        return ourOrigin !== '' && config.peers.some(sameOrigin) && [...cardCache.entries()].some(([url, entry]) => sameOrigin(url) && entry.card?.publicKey === key && cardListsOwnClaim(entry.card.peers, ownClaimUrlsFor(peerUrl)));
    }
    /** The address this host's owner listed for the host with this key: a team's work goes to it straight, and a pairing through a relay may hold another one. */
    function straightUrl(key) {
        return config.peers.find(url => cardCache.get(url)?.card?.publicKey === key);
    }
    /**
     * #1477: this host reaches the one at `url` through a relay only. That host is linked, but whatever dials it straight
     * afterwards refuses it at once: work for a superagent team's members and child teams, a CLI's home, request recovery.
     */
    function relayedOnly(url, key = cardCache.get(url)?.card?.publicKey) {
        return key !== undefined && relayPairedAs(url, key) && !config.peers.some(peer => originOf(peer) === originOf(url));
    }
    /**
     * The link recheck of an intake caller (the Source's admission query carries no signer key): the identity it asks for is
     * a superagent team's mailbox, and the host this caller was admitted from — the origin and key kept at intake — is still
     * linked under that key.
     */
    function superagentIntakeRecheck(caller, handle, task) {
        // #697 review R1: only a query about one task, judged by that task's own birth provenance — never by the caller's handle.
        if (task === undefined)
            return undefined;
        const owner = superagentTeams?.all().find(host => host.a2aAddress === handle);
        const canvas = owner?.settings.canvas;
        if (owner === undefined || canvas === undefined || canvas === '')
            return undefined;
        const birth = intakeOrigins.of(task);
        if (birth === undefined || birth.caller !== caller || birth.team !== canvasTeamOf(canvas))
            return undefined;
        return intakeHostLinked(birth.origin, birth.key) ? { ok: true, via: 'peer-org', rule: 'superagent-intake', basis: [birth.team] } : undefined;
    }
    /** The recheck of a superagent-intake record: the target is still a superagent team, and the admitted origin's host is still linked under its key. */
    function recheckSuperagentIntake(target, caller, auth, taskId) {
        const canvas = canvasStore.list().find(name => canvasTeamOf(name) === target);
        const stillTeam = canvas !== undefined && superagentTeams?.ofCanvas(canvas) !== undefined;
        // The row's own task's birth provenance; a row without its task or record fails closed.
        const birth = taskId === undefined ? undefined : intakeOrigins.of(taskId);
        const stillLinked = birth !== undefined && birth.caller === caller && birth.team === target && (auth.claim === undefined || birth.origin === auth.claim.origin) && intakeHostLinked(birth.origin, birth.key);
        return stillTeam && stillLinked
            ? { ok: true, via: 'peer-org', rule: 'superagent-intake', basis: [target] }
            : { ok: false, refusal: `the superagent intake of ${target} no longer holds: ${stillTeam ? 'the sender\'s host is no longer linked under the key it was admitted with' : 'the target is no longer a superagent team'}` };
    }
    /** Inbound admission with the rule and shared teams that admitted the caller (gh#114 S1). */
    function a2aCallerAdmission(caller, targetTeam, cliProof, signerKey) {
        const ownKey = encodePublicKey(createPublicKey(nodePrivateKey));
        const members = (name) => canvasStore.membersOf(name).flatMap(ref => {
            const qualified = splitQualifiedMember(ref);
            if (!qualified)
                return [ref];
            const provenance = memberProvenance(ref, canvasStore.ownerKeyOf(ref), ownKey);
            if (provenance === 'confirmed-local') {
                const local = localHandleResolver()(ref);
                return local ? [local, qualified.handle] : [];
            }
            return provenance === 'confirmed-remote' && signerKey === canvasStore.ownerKeyOf(ref) ? [qualified.handle] : [];
        });
        const foreignSigner = signerKey !== undefined && signerKey !== ownKey;
        const records = { ...admissionRecords,
            callerJoined: () => admissionRecords.joined().filter(id => !foreignSigner || config.team + '/' + id8(id) !== caller),
            callerCanvasMembersOf: (name) => {
                const effective = new Set(members(name));
                return canvasStore.membersOf(name).flatMap(ref => {
                    const qualified = splitQualifiedMember(ref);
                    if (qualified?.handle === caller && foreignSigner && canvasStore.ownerKeyOf(ref) !== signerKey)
                        return [];
                    if (effective.has(ref))
                        return [ref];
                    return qualified && effective.has(qualified.handle) ? [qualified.handle] : [];
                });
            },
            canvasMembersOf: members,
            canvasRemoteMembersOf: (name) => canvasStore.remoteMembersOf(name).flatMap(ref => {
                const qualified = splitQualifiedMember(ref);
                if (!qualified)
                    return [ref];
                return canvasStore.ownerKeyOf(ref) === signerKey && memberProvenance(ref, canvasStore.ownerKeyOf(ref), ownKey) === 'confirmed-remote' ? [qualified.handle] : [];
            }),
        };
        return callerAdmission(records, caller, targetTeam, cliProof);
    }
    function a2aCallerRefusal(caller, targetTeam) {
        return refusalOf(a2aCallerAdmission(caller, targetTeam));
    }
    /**
     * #114 S2: the allowlist version over the operator-controlled records the
     * admission rules read (design §2.3). The peer-card canvasOrg is left out:
     * a record admitted by it carries `peer-org:<team>` in its basis instead.
     */
    function allowlistVersionNow() {
        return allowlistVersion(allowlistInputsNow());
    }
    /** The records allowlistVersionNow hashes (design §2.3), read live. */
    function allowlistInputsNow() {
        const handle = (session) => `${config.team}/${id8(session)}`;
        return {
            zone: config.team,
            scope: [ownerTeamScope, config.originClaimWindow === true],
            joined: joinedSessions.list().map(handle),
            // Local members by their handle (design §2.3), remote refs as they are stored.
            canvas: canvasStore.list().map(name => [canvasTeamOf(name), canvasStore.membersOf(name).map(m => (m.includes('/') ? m : handle(m)))]),
            cli: cliDeposits.list().map(row => row.handle),
            cliHome: canvasStore.pinnedCliHomes(),
            links: config.peers.map(peer => { try {
                return new URL(peer).origin;
            }
            catch {
                return peer;
            } }),
        };
    }
    /*
     * #114 S6 (design §5): when the version moves, the unsettled tasks born
     * under another one are re-judged against today's records and the
     * affected ones recorded — OBSERVE ONLY: nothing is cancelled, no row's
     * state changes, no session is nudged, no receipt is blocked. Called
     * lazily (state/tasks reads, inbound admission) and at the known change
     * points (the stores' onChange hooks below); never on a timer.
     */
    const authObserver = new AuthObserver(join(home, 'a2a', 'auth-versions.json'));
    function observeAuthorization(cause) {
        const inputs = allowlistInputsNow();
        const entry = authObserver.observe({
            version: allowlistVersion(inputs),
            inputs: () => JSON.parse(canonicalAllowlist(inputs)),
            cause,
            // peek(): judging reads the rows as list() shows them but never sweeps the ledger (a read face must not write task state, #1162).
            rows: () => taskLedger.peek(),
            // A local-candidate record (#139) is judged as the local candidate admits; every other one by the wire face.
            judge: (caller, target, ingress, auth, taskId) => auth.admission_rule === 'request-recovery' ? (requestRecovery.authority(auth.basis[0] ?? '', caller, target, taskId) ? { ok: true, via: 'peer-org', rule: 'request-recovery', basis: auth.basis } : { ok: false, refusal: 'original one-request authority revoked or corrupt' }) : auth.admission_rule === 'remote-ref-cli' ? recheckRemoteCliAuthorization(admissionRecords, auth) : auth.admission_rule === 'superagent-intake' ? recheckSuperagentIntake(target, caller, auth, taskId) : (ingress === 'local' ? localCandidateAdmission(admissionRecords, caller, target) : callerAdmission(admissionRecords, caller, target)),
        });
        if (entry === undefined)
            return;
        const revoke = entry.tasks.filter(task => task.verdict === 'would-revoke').length;
        logger.info(`a2a: allowlist ${entry.from_version ?? '(none)'} → ${entry.to_version} (${entry.cause}): ${String(entry.tasks.length)} affected task(s), ${String(revoke)} would-revoke — observe only, nothing cancelled`);
        try {
            ctx.emit('a2a/authorization-affected', entry);
        }
        catch (error) {
            logger.warn(`a2a: authorization-affected listener rejected: ${String(error)}`);
        }
    }
    /** The /state `authorization` block: the version history (newest first, inputs omitted) and the affected entries. */
    function authorizationView() {
        observeAuthorization('lazy');
        return {
            version: allowlistVersionNow(),
            history: authObserver.history().map(({ version, at, cause }) => ({ version, at, cause })),
            affected: authObserver.entries(),
        };
    }
    /* ── Session-log read faces (shared by the local control route and the
       peer /a2a/log face): both answer from <dshHome>/sessions with
       identical semantics — artifact existence is the only gate (archived
       and never-joined sessions stay readable), caps mirror
       session-transcript.ts. */
    /** `dshHome` may move only the plugin's own state, with the host still writing session logs under its own home. */
    function sessionLogRoots() {
        const own = join(home, 'sessions');
        const root = existsSync(own) ? own : join(resolveDshHome(), 'sessions');
        return existsSync(root) ? [root] : [];
    }
    function scanSessionLogList() {
        const rows = [];
        const seen = new Set();
        for (const sessionsRoot of sessionLogRoots()) {
            for (const bucket of readdirSync(sessionsRoot, { withFileTypes: true })) {
                if (!bucket.isDirectory())
                    continue;
                for (const child of readdirSync(join(sessionsRoot, bucket.name), { withFileTypes: true })) {
                    if (!child.isDirectory() || seen.has(child.name) || isDeskSessionId(child.name))
                        continue;
                    const dir = join(sessionsRoot, bucket.name, child.name);
                    const files = readdirSync(dir).filter(name => name.startsWith('session.') && (name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl')));
                    if (files.length === 0)
                        continue;
                    let newest;
                    for (const name of files) {
                        const st = statSync(join(dir, name));
                        if (newest === undefined || st.mtimeMs > newest.mtimeMs)
                            newest = { mtimeMs: st.mtimeMs, sizeBytes: st.size };
                    }
                    if (newest !== undefined) {
                        seen.add(child.name);
                        rows.push({ id: child.name, ...newest });
                    }
                }
            }
        }
        rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return rows;
    }
    function readSessionLogTail(id, limit) {
        if (isDeskSessionId(id))
            return { ok: false, error: 'session not found' };
        return readSessionLogTailBounded(sessionLogRoots(), id, limit);
    }
    whenWebServerSettled((webServer) => {
        registerWireFaces(webServer, {
            teamScope: () => ownerTeamScope,
            ctx,
            logger,
            config,
            cliDeposits,
            keepTaskBody,
            answered: answeredAtOnce,
            requestRecovery,
            canvasStore, canvasMemberForWrite,
            teamCanvasRefusal: (canvas, member) => superagentTeams?.canvasMemberRefusal(canvas, member, sessionPresetOf),
            teamCanvasBound: (canvas) => superagentTeams?.ofCanvas(canvas) !== undefined,
            superagentInbound: team => superagentRouterRefusal(undefined, team),
            memberAcceptRefusal: id => memberAcceptState(id) === false ? MEMBER_ACCEPT_REFUSAL : undefined,
            superagentIntake: team => superagentTeams?.all().some(host => host.a2aAddress === team) === true,
            sidebarReceipt: toPageFromWire,
            sidebarClaims: (team, message) => sidebarSends.claims(team, message),
            teamMailboxOf: team => teamMailboxOf(team),
            teamAddressRefusal: (team, message) => teamAddressRefusal(team, message),
            canvasNameReserved,
            sessionNodes,
            joinedSessions,
            idempotencyStore,
            verifyOriginClaim,
            peerKeyAdmits,
            remoteCliProof,
            forwardReceiptBasis: (taskId, caller, cliHandle, claim) => forwardReceiptBasis(taskLedger.find(taskId), caller, cliHandle, claim),
            superagentIntakeBasis,
            relayAdmissionOpen: (noWait = true) => {
                if (config.originClaimPinnedKeys === true && noWait)
                    return true;
                const reason = noWait ? 'unpinned' : 'waits';
                relayHopCounts.refused[reason] = (relayHopCounts.refused[reason] ?? 0) + 1;
                logger.warn(`a2a: relayed request refused (${reason}) at admission: ${noWait ? 'pinned keys turned off since its check' : 'it would wait for its answer'}`);
                return false;
            },
            teamReceiptBasis: (taskId, caller, target, onBehalfOf, claim) => teamReceiptBasis(taskLedger.find(taskId), caller, target, onBehalfOf, claim),
            forwardDirect: request => forwardDirect(request), ownCanvasFingerprint,
            ownPublicKey: encodePublicKey(createPublicKey(nodePrivateKey)),
            peerCanvasMembersOf: async (signerKey, originUrl, canvas) => {
                const readFromCard = (card) => {
                    if (card === undefined || card.publicKey !== signerKey || !Array.isArray(card.canvasOrg))
                        return undefined;
                    const hit = card.canvasOrg.find(entry => entry.team === canvas && Array.isArray(entry.members));
                    if (hit === undefined)
                        return undefined;
                    return hit.members
                        .filter((m) => typeof m === 'string')
                        .map((ref) => splitQualifiedMember(ref)?.handle ?? ref);
                };
                const now = Date.now();
                for (const cached of cardCache.values()) {
                    if (now - cached.at >= config.cardCacheTtlMs)
                        continue;
                    const found = readFromCard(cached.card);
                    if (found !== undefined)
                        return found;
                }
                const fresh = await fetchPeerCard(originUrl);
                if (fresh !== undefined)
                    cardCache.set(originUrl, { at: Date.now(), card: fresh });
                return readFromCard(fresh);
            },
            id8,
            diagnoseCanvas: (team, reason, caller) => diagnoseCanvas(team, reason, caller),
            callerLinkedToThisHost, knownHost, get ownCardUrl() { return ownCardUrl; },
            recordActivity,
            bumpLegacyInbound: (req, caller) => {
                legacyInboundCount += 1;
                windowMeasure.note('legacy');
                const zone = caller.split('/')[0].split('@')[0] || 'anonymous';
                originClaimMeter.note(req, 'noEnvelope', { source: zone, team: zone, verified: false });
            },
            a2aCallerRefusal,
            a2aCallerAdmission,
            recordVerifiedUnadmitted: event => { verifiedUnadmitted.record(event); },
            allowlistVersionNow,
            observeAuthorization,
            scanSessionLogList,
            readSessionLogTail,
            // #881 v2: sessions that received an outbound result body are not served to peers.
            restrictedSession: id => nodeTaint.isRestricted(id),
            taskLedger,
            receiptReplayAllowed: (message, caller, team, claim) => {
                const parsed = parseReceipt(message);
                if (!parsed || !claim.bound || claim.bodyBound !== true || !isRootOriginUrl(claim.callerUrl))
                    return false;
                const row = taskLedger.archive().find(entry => entry.taskId === parsed.taskId);
                const expectedKey = row ? (activeDelegationHolder(row).last?.toPeerKey ?? row.peerKey) : undefined;
                if (!row || row.endedBy !== 'receipt' || expectedKey !== claim.card.publicKey)
                    return false;
                const creditor = row.auth?.receipt_target ?? row.sender?.id;
                if (creditor !== team)
                    return false;
                const onBehalfOf = parsed.envelope?.onBehalfOf;
                // A team canvas receipt carries the pinned process label rather than a zone-qualified session.
                const forwardedCanvasHost = row.forwarded === true && row.sender?.kind === 'cli' && row.team.includes('/canvas/') &&
                    row.peerHost === caller && onBehalfOf === row.team && claim.cli !== true;
                if (!forwardedCanvasHost && !claimCovers(caller, claim.caller))
                    return false;
                return judgeSettlement(row, { caller, proof: 'origin-claim', claimKey: claim.card.publicKey, claimOrigin: originOf(claim.callerUrl), ingress: 'wire' }, { hostLabel: session, membersOf: () => undefined, ...(onBehalfOf !== undefined ? { onBehalfOf } : {}) }).ok;
            },
            refuseIfFlooded,
            refuseIfQueueFull,
            settleAndAnnounce, settleWithVerdict, waitForForwardBirth,
            session,
            resolveAgentForTeam,
            parseCanvasTeamName,
            canvasLiveAgent,
            wakeColdTeam,
            probeConsumption,
            sessionTeamOf,
            localSessionOfHandle,
            followupRelay, cancelQueuedTask,
            sanitizeFromClause,
            armReceiptAutosend,
            eventCountOf: (agent) => sessionEventCountOf(agent),
            receiptExpectationOf,
            armAsyncNudge,
            liveAgent,
            callerIsAgent,
            selfRouteText,
            noWakeFaceText,
            archivedColdMatchText,
            noColdMatchText,
            routeIntoAgent,
        });
    });
    whenWebServerSettled((webServer) => {
        // Task-ledger control: explicit caller-side abandonment of one owed
        // async task — the orchestrator's give-up path (work-order P1a).
        // Deliberately OUTSIDE the sessionNodes gate: every async route tracks
        // its task whether or not this node exposes joinable sessions. Rides the
        // standard control guard; structured outcome vocabulary
        // {cleared|already-terminal|unknown}; idempotent; never throws.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/tasks/abandon',
            handler: controlRoute((req, res) => {
                readJsonBody(req, res, (body) => {
                    const fields = body;
                    const taskId = typeof fields.task_id === 'string' ? fields.task_id : '';
                    const reason = typeof fields.reason === 'string' ? fields.reason : undefined;
                    const result = taskLedger.abandon(taskId, reason);
                    pruneReceiptWaiters();
                    const payload = JSON.stringify(result);
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                    res.end(payload);
                });
            }),
        }), 'a2a: task abandon route');
    });
    whenWebServerSettled((webServer) => {
        // Cooperative cancellation (work-order P1b): end the owed row AND, when
        // it pointed at a live local target, steer a stop notice so a running
        // turn wraps up instead of burning budget on an orphaned task. Standard
        // control guard; total outcome vocabulary like the abandon sibling.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/tasks/cancel',
            handler: controlRoute((req, res) => {
                readJsonBody(req, res, (body) => {
                    void (async () => {
                        const fields = body;
                        const taskId = typeof fields.task_id === 'string' ? fields.task_id : '';
                        const reason = typeof fields.reason === 'string' ? fields.reason : undefined;
                        const row = taskLedger.find(taskId);
                        const result = taskLedger.cancel(taskId, reason);
                        let removed = false, steered = false, unreachable = false;
                        try {
                            if (row && result.outcome === 'cleared') {
                                const notice = cancelNoticeText(taskId, reason);
                                if (row.peer === 'local' || row.direction === 'inbound') {
                                    const notification = await cancelQueuedTask(taskId, notice, session, row);
                                    removed = notification.removed;
                                    steered = notification.steered;
                                    if (!removed && !steered)
                                        unreachable = true;
                                }
                                else {
                                    const card = await cachedCardFetch(row.peer);
                                    const supportsQueuedCancel = card?.capabilities?.queuedTaskCancellation === true;
                                    const caller = supportsQueuedCancel ? (row.sender?.face ?? (row.sender?.kind === 'session' ? row.sender.id : row.auth?.caller ?? session)) : session;
                                    const remote = await client.routeDirect(row.peer, row.team, notice, undefined, undefined, caller, true, undefined, undefined, undefined, supportsQueuedCancel ? taskId : undefined);
                                    if (!remote.ok)
                                        throw Error('remote queued cancellation was not confirmed');
                                    removed = remote.removed === true;
                                    steered = supportsQueuedCancel ? remote.steered === true : true;
                                    if (!removed && !steered)
                                        unreachable = true;
                                }
                            }
                        }
                        catch (error) {
                            unreachable = true;
                            logger.warn('a2a: cancellation committed; stop notice was best-effort: %s', String(error));
                        }
                        const payload = JSON.stringify({ ...result, steered, removed, ...(unreachable ? { unreachable: true } : {}) });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                    })().catch(() => { if (!res.headersSent) {
                        res.writeHead(503, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, code: 'cancel-failed', error: 'queued task cancellation could not be committed', next: hostControlRouteRefusalNext('cancel-failed') }));
                    }
                    else if (!res.writableEnded)
                        res.end(); });
                });
            }),
        }), 'a2a: task cancel route');
        // #1416: wake a session whose next-turn queue holds parked A2A follow-ups, so its driver takes
        // them in order. Loads a cold session first through the wake coordinator (its guards apply).
        // Delivery is the operator's call: nothing wakes such a session on its own.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/followups/resume',
            handler: controlRoute((req, res) => {
                readJsonBody(req, res, (body) => {
                    const answer = (status, payload) => {
                        const text = JSON.stringify(payload);
                        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
                        res.end(text);
                    };
                    const fields = body;
                    const id = typeof fields.session === 'string' ? fields.session.trim() : '';
                    if (id === '') {
                        answer(400, { ok: false, code: 'followups-resume-input', error: 'session is required: a full local session id', next: hostControlRouteRefusalNext('followups-resume-input') });
                        return;
                    }
                    if (archivedSessionFilter()?.(id) === true) {
                        answer(409, { ok: false, code: 'followups-resume-archived', error: 'the session is archived', next: hostControlRouteRefusalNext('followups-resume-archived') });
                        return;
                    }
                    void (async () => {
                        let agent = away(id) ? undefined : liveRoots.get(id);
                        if (agent === undefined) {
                            const flight = materializeOnce(id);
                            if (flight === undefined) {
                                answer(409, { ok: false, code: 'followups-resume-not-loaded', error: 'the host has no wake face to load the session', next: hostControlRouteRefusalNext('followups-resume-not-loaded') });
                                return;
                            }
                            try {
                                agent = await flight;
                            }
                            catch (error) {
                                answer(409, { ok: false, code: 'followups-resume-not-loaded', error: error instanceof Error ? error.message : String(error), next: hostControlRouteRefusalNext('followups-resume-not-loaded') });
                                return;
                            }
                        }
                        const outcome = resumeParkedFollowups(agent, () => { markLineage(agent, 'relay'); });
                        if (!outcome.ok && outcome.code === 'running') {
                            answer(409, { ok: false, code: 'followups-resume-running', error: outcome.error, next: hostControlRouteRefusalNext('followups-resume-running') });
                            return;
                        }
                        if (!outcome.ok) {
                            answer(500, { ok: false, code: 'followups-resume-failed', error: outcome.error, next: hostControlRouteRefusalNext('followups-resume-failed') });
                            return;
                        }
                        if (outcome.woken)
                            logger.info('a2a: woke %s for %d parked follow-up(s)', id8(id), outcome.parked.length);
                        answer(200, { ok: true, session: id, woken: outcome.woken, parked: [...outcome.parked] });
                    })().catch((error) => {
                        if (!res.headersSent)
                            answer(500, { ok: false, code: 'followups-resume-failed', error: error instanceof Error ? error.message : String(error), next: hostControlRouteRefusalNext('followups-resume-failed') });
                        else if (!res.writableEnded)
                            res.end();
                    });
                });
            }),
        }), 'a2a: parked follow-up resume route');
        // Quick dispatch (0.6.9, design docs/design/quick-dispatch-l3.md): a
        // human at the workbench sends one message to a team without opening a
        // session. Host face by construction — it rides the same routing trunk
        // as a2a_route with no agent: the agent-less audit gate applies, the
        // join gate exempts it (a human gesture, not a session), and the caller
        // label is the bare node team so the target can answer. Async is fixed
        // (fire-and-forget with the receipt contract); the HTTP wait is bounded
        // well under routeTimeoutMs because delivery, not the answer, is what
        // this face returns. Guards: the standard control-plane trust (same
        // origin / loopback / apiKey), a 4000-char message cap, and a 5s
        // per-client window — a human cannot click faster than that.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/dispatch',
            handler: controlRoute((req, res) => {
                readJsonBody(req, res, async (body) => {
                    const fields = body;
                    const message = typeof fields.message === 'string' ? fields.message.trim() : '';
                    const target = typeof fields.team === 'string' ? fields.team.trim() : '';
                    const client = req.socket.remoteAddress ?? 'unknown';
                    const now = Date.now();
                    let result;
                    if (target === '' || message === '') {
                        result = { ok: false, code: 'dispatch-input', error: 'team and message are required', next: hostControlRouteRefusalNext('dispatch-input') };
                    }
                    else if (message.length > 4000) {
                        result = { ok: false, code: 'dispatch-message-too-long', error: 'message exceeds the 4000-char cap', next: hostControlRouteRefusalNext('dispatch-message-too-long') };
                    }
                    else if (now - (dispatchLastAt.get(client) ?? 0) < 5_000) {
                        result = { ok: false, code: 'dispatch-rate-limited', error: 'rate limited: one quick dispatch per 5s per client', next: hostControlRouteRefusalNext('dispatch-rate-limited') };
                    }
                    else {
                        dispatchLastAt.delete(client);
                        dispatchLastAt.set(client, now);
                        if (dispatchLastAt.size > 1_024) {
                            for (const [k, at] of dispatchLastAt) {
                                if (now - at >= 60_000)
                                    dispatchLastAt.delete(k);
                            }
                            while (dispatchLastAt.size > 1_024)
                                dispatchLastAt.delete(dispatchLastAt.keys().next().value);
                        }
                        try {
                            result = await routeTrunk({ team: target, message, async: true }, undefined, AbortSignal.timeout(20_000), pageFaceFor(target));
                            if (result.ok === false && (typeof result.next !== 'string' || result.next.trim() === '')) {
                                const embeddedNext = typeof result.error === 'string' ? /(?:^|\n| — )next:\s*([^\n]+)/.exec(result.error)?.[1]?.trim() : undefined;
                                result = {
                                    ...result,
                                    ...(result.code === undefined ? { code: 'dispatch-failed' } : {}),
                                    next: embeddedNext && embeddedNext.length > 0 ? embeddedNext : hostControlRouteRefusalNext('dispatch-failed'),
                                };
                            }
                        }
                        catch (error) {
                            result = { ok: false, code: 'dispatch-failed', error: `dispatch failed: ${error instanceof Error ? error.message : String(error)}`, next: hostControlRouteRefusalNext('dispatch-failed') };
                        }
                    }
                    const payload = JSON.stringify(result);
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                    res.end(payload);
                });
            }),
        }), 'a2a: quick-dispatch route');
        // gh#77: the session-log faces (local transcript reader + remote-log proxy) live in src/faces/session-log.ts.
        const configuredDesks = normalizeDesks(config.desks, message => logger.warn(message));
        if (configuredDesks.size > 0) {
            let compactionPluginPromise;
            const loadCompactionPlugin = () => {
                compactionPluginPromise ??= (async () => {
                    try {
                        const loader = ctx.get('loader');
                        const mod = typeof loader?.import === 'function'
                            ? await loader.import('@deepseek-ai/dsh-compaction-basic')
                            : await import(__rewriteRelativeImportExtension('@deepseek-ai/dsh-compaction-basic'));
                        const plugin = mod?.default ?? mod;
                        if (plugin === undefined) {
                            logger.warn('a2a: desk compaction plugin (@deepseek-ai/dsh-compaction-basic) returned empty export; long desk conversations will not auto-compact');
                        }
                        return plugin;
                    }
                    catch (error) {
                        logger.warn('a2a: desk compaction plugin (@deepseek-ai/dsh-compaction-basic) could not be loaded (%s); long desk conversations will not auto-compact', thrown(error));
                        return undefined;
                    }
                })();
                return compactionPluginPromise;
            };
            const deskService = new DeskService({
                desks: () => configuredDesks,
                agents: () => ctx.get('agents'),
                defaultModel: () => ctx.get('agentDefaultModel')?.currentSelection?.(),
                renameSession: (session, title) => { hostSessionTitle(name => ctx.get(name))?.rename(session, title); },
                compactionPlugin: loadCompactionPlugin,
                hasPersisted: async (id) => {
                    const p = ctx.get('sessionPersistence');
                    if (typeof p?.stat === 'function') {
                        try {
                            return (await p.stat(SessionId(id))) !== undefined;
                        }
                        catch { /* fallback */ }
                    }
                    return sessionLogOnDisk(id) !== undefined;
                },
                releaseOther: async (id) => {
                    await within(releaseIdleRuntime(ctx, cordisSymbols, id), DESK_DISPOSE_TIMEOUT_MS);
                },
                checkMemory: () => {
                    const a = wakeCoordinator.check('');
                    return a.allow ? undefined : refusedWake(a.reason, a.detail);
                },
                readColdEvents: (id) => {
                    const file = sessionLogOnDisk(id)?.path;
                    return file === undefined ? [] : dshEventsPage(file, { limit: 240, chars: 16_384, said: true, messageId: true }).events;
                },
                warn: message => logger.warn(message),
            });
            ctx.effect(() => () => { deskService.dispose(); }, 'a2a: reception desk service');
            registerDeskFaces(webServer, { ctx, controlRoute, readJsonBody, deskService });
        }
        registerSessionLogFaces(webServer, { ctx, config, controlRoute, scanSessionLogList, readSessionLogTail, peerStore, peerFetch, peerRequestHeaders, directoryPeerCandidates, memoizedCardFetch });
        // #951 S1: owner operations on local sessions. #1408: they see the network's seats as before (mounted nodes and
        // cold joined seats, never an unjoined session); a joined seat that runs without its node gets the node on first
        // touch instead of reading as not live.
        const ownerFaceSeat = (id) => {
            syncJoinedFromDisk();
            if (away(id))
                return undefined;
            if (!sessionNodes.has(id) && liveRoots.has(id))
                syncJoinedLiveRoots(id);
            return sessionNodes.get(id);
        };
        const ownerFaceSeats = {
            has: (id) => ownerFaceSeat(id) !== undefined,
            get: (id) => ownerFaceSeat(id),
            keys: () => { syncJoinedFromDisk(); return sessionNodes.keys(); },
        };
        const ownerFaceJoined = {
            has: (id) => { syncJoinedFromDisk(); return joinedSessions.has(id); },
            list: () => { syncJoinedFromDisk(); return joinedSessions.list(); },
        };
        let machine, hostHomeId, statsSampler, machineBooted = false;
        const readHostStats = () => {
            if (hostHomeId === undefined)
                return undefined;
            const snap = wakeCoordinator.snapshot();
            const heapLimitMiB = Math.round(snap.heapSizeLimitMiB ?? 0);
            const wakeLineMiB = snap.memoryBudgetMiB > 0
                ? Math.round(Math.min(snap.memoryBudgetMiB, (snap.heapSizeLimitMiB ?? Infinity) * WAKE_HEAP_HEADROOM_RATIO))
                : 0;
            return {
                home: hostHomeId,
                rssMiB: Math.round(snap.rssMiB),
                heapUsedMiB: Math.round(snap.heapUsedMiB ?? 0),
                heapLimitMiB,
                wakeLineMiB,
            };
        };
        const sessionMemory = (id, sizeBytes) => {
            const MIB = 1024 * 1024;
            const last = counted.get(id), known = last?.bytes === undefined ? last?.before : last;
            if (known?.bytes !== undefined) {
                const grown = sizeBytes !== undefined && known.size > 0 && sizeBytes >= known.size ? sizeBytes / known.size : 1;
                return { mib: Math.round((known.bytes * grown) / MIB), how: 'estimate' };
            }
            if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes >= 0) {
                return { mib: Math.round((sizeBytes * 9) / MIB), how: 'estimate' };
            }
            return undefined;
        };
        ctx.effect(() => () => { machineBooted = true; statsSampler?.dispose(); statsSampler = undefined; }, 'a2a: machine stats sampler');
        unattended(logger, 'a2a: which machine this is', async () => {
            const [found, system, homeId] = await Promise.all([thisMachine(), detectSystem(), homeNumber(home)]);
            if (machineBooted)
                return;
            machine = found;
            hostHomeId = homeId;
            if (machine !== undefined) {
                statsSampler = createMachineSampler({ system, includeProcesses: false, readHost: readHostStats });
                statsSampler.start();
            }
        });
        const localMachineStats = () => {
            if (machine === undefined)
                return undefined;
            const sample = statsSampler?.latest();
            if (sample === undefined)
                return undefined;
            return { id: machine.id, name: machine.name, ...sample.stats, versions: { host: PLUGIN_VERSION } };
        };
        const machineReports = new MachineReports(join(home, 'a2a', 'machine-reports.json'), undefined, id => ownerDelegates.ended(id));
        const teamsNow = async () => {
            const there = await neighbours(), own = localHandleResolver(), asleep = new Map(unloadedRows().map(({ team, name }) => [team, name])), seats = new Map(cliDeposits.seats().map(row => [row.handle, row])), runs = new Map(machineReports.sessions().flatMap(row => row.ambiguous === true ? [] : [[row.id, row.machine]]));
            const d = {
                sessionOf: ref => isRemoteMemberRef(ref) ? own(ref) : ref,
                own: id => { const handle = `${config.team}/${id8(id)}`, node = sessionNodes.get(id); return { handle, name: node === undefined ? asleep.get(handle) ?? handle : nodeMetadataOf(node).name, joined: node !== undefined || joinedSessions.has(id), live: node !== undefined }; },
                machine, neighbours: there,
                homeOf: handle => canvasStore.cliHomeOf(handle),
                seat: handle => seats.get(handle),
                runsOn: session => { const its = runs.get(session); return its && { id: its.id, name: its.name }; },
            };
            return plainTeams().map(name => { const label = canvasStore.labelOf(name); return { name, team: canvasTeamOf(name), ...(label !== undefined ? { label } : {}), members: rosterOf(canvasStore.membersOf(name), d) }; });
        };
        registerTeamFaces(webServer, {
            ctx, controlRoute, teams: teamsNow,
            // What the owner said to some of them stands in a book of its own.
            talk: team => [...saidBook.talk(team.name), ...talkOf(team, {
                    // A look never puts a row away.
                    rows: taskLedger.peek(), archived: taskLedger.archive(),
                    kept: [...fromBodies(taskBodies.all()), ...team.members.flatMap(({ handle }) => fromMail(handle, cliDeposits.readMail(handle))), ...farWords.all()],
                    // A book of deliveries that is damaged says so at each look; the rest is told all the same.
                    delivery: task => { try {
                        return taskLedger.deliveryFor(task);
                    }
                    catch {
                        return undefined;
                    } },
                })],
        });
        armedRelease = registerUserSessionFaces(webServer, { teamSay: {
                book: saidBook, teams: teamsNow, deposited: handle => cliDeposits.get(handle) !== undefined, mailOf: handle => cliDeposits.readMail(handle), unmail: (handle, task) => cliDeposits.takeBack(handle, task),
                homeOf: async (handle) => {
                    const homes = new Set((await neighbours()).flatMap(row => row.team === handle ? [row.home] : []));
                    return canvasStore.cliHomeOf(handle) ?? (homes.size === 1 ? [...homes][0] : undefined);
                },
                mail: async (handle, task, text) => {
                    const came = await dispatchLocalCandidate(handle, text, config.team, undefined, new AbortController().signal, true, task, config.team);
                    if (came === undefined || !came.ok)
                        return { state: came?.acceptance === 'unknown' ? 'unsure' : 'failed', code: 'not-delivered', error: came?.error ?? 'its mailbox is not here any more' };
                    // The ledger has no row of it: whoever sees the state of this host would see there what was answered. That comes to the page's own book, and wakes nobody.
                    sidebarSends.register({ taskId: task, session: TO_SEVERAL, sender: config.team, address: config.team, to: handle, text: '' });
                    return { state: 'sent' };
                },
            }, ctx, machineReports, machine: () => machine, localMachineStats, sessionMemory, dshOpen: { presetOf: sessionPresetOf, checkMemory: () => { const a = wakeCoordinator.check(''); return a.allow ? undefined : refusedWake(a.reason, a.detail); }, join: joinLocalSession }, transcriptCache, queue: waiting, resets, awaken: woken, wake: wakeForHandover, wakes, memberAccept: { get: memberAcceptState, set: (id, accepting) => { memberAccept.set(id, accepting); for (const team of superagentTeams?.all() ?? [])
                    team.pass(); } }, releasePath: join(home, 'a2a', 'user-releases.json'), ownerDelegates, warn: message => logger.warn(message), controlRoute, readJsonBody, liveSessions: ownerFaceSeats, joinedSessions: ownerFaceJoined, archived: id => archivedSessionFilter()?.(id) === true, sessionLogRoots, scanSessionLogList, nameOf: agent => nodeMetadataOf(agent).name, teamOf: agent => sessionTeamOf(agent), asleepRow: id => { const asleep = asleepOf(id), saved = storedOf(id); return asleep?.since === undefined && !asleepNow(id) ? undefined : { name: asleep?.name, team: `${config.team}/${id8(id)}`, ...(saved?.old === true ? {} : { choice: saved?.choice, goal: saved?.goal, goalRead: saved?.goalRead, objective: saved?.objective }) }; }, heardAt: id => heardAt.get(id), asked: id => ownerAsks.of(id), answerAsk: (id, key, answers) => ownerAsks.answer(id, key, answers), folderOf, sessionName: id => { const agent = liveRoots.get(id); return agent !== undefined ? nodeMetadataOf(agent).name : (ownerSeatNames[id] ?? idleReleased.get(id)?.name ?? stored.get(id)?.name); }, clearSeatName, readStored: async () => { await readStored().catch(() => { }); }, outside, clicks, pickup: id => goalPickup?.told(id), deputyConfirm: () => config.ownerDeputyNeedsOwner, taint: id => markLineage(sessionNodes.get(id), 'relay'), ticketNotice: (id, text) => superagentTeams?.ofSession(id)?.proxyPromptNotice(id, text), prompted: (id, text) => { superagentTeams?.ofSession(id)?.notedProxyPrompt(id, text); }, roleOf: id => superagentTeams?.ofSession(id)?.roleOf(id) ?? (superagentTeams?.all().some(team => team.isObserver(id)) === true ? 'observer' : null) });
        webBoundHost = peerDoor.report()?.host ?? webServer.host;
        registerNetDoctorFaces(webServer, {
            ctx, controlRoute, verifyOriginClaim, peerKeyAdmits, keyPrecheck: peerKeyPrecheck, peerConfigured: configuredSeedCaller,
            boundMisses: openMisses, pinnedCliHomes: () => canvasStore.pinnedCliHomes(),
            report: netDoctorReport,
            readOwnAddress,
            linkCheck: (peer, opts) => linkCheckPeer(peer, opts),
            relayedCheck: (caller, relay) => {
                relayHopCounts.checks += 1;
                logger.info(`a2a: link check from ${caller} through relay pairing ${relay.relayPairId} (grant ${relay.grantId}) answered`);
            },
            checkCli: async ({ handles, callerUrl, signerKey, card }) => {
                const callerOrigin = cliHomeOrigin(callerUrl);
                let verifiedCard;
                if (callerOrigin !== undefined) {
                    for (const peerUrl of peerStore.list()) {
                        if (originOf(peerUrl) !== callerOrigin)
                            continue;
                        const detail = await client.fetchCardDetail(peerUrl).catch(() => undefined);
                        if (detail?.ok === true && detail.card.publicKey === signerKey) {
                            verifiedCard = detail.card;
                            break;
                        }
                    }
                    if (verifiedCard === undefined && card !== undefined && card.publicKey === signerKey && Array.isArray(card.sessionTeams)) {
                        verifiedCard = card;
                    }
                }
                const probes = await mapBounded(handles, 4, async (handle) => {
                    if (callerOrigin === undefined || verifiedCard === undefined)
                        return { handle, online: 'unknown' };
                    const row = verifiedCard.sessionTeams?.find(item => item.team === handle);
                    if (row === undefined || row.offline !== false)
                        return { handle, online: 'unknown' };
                    const cliDetail = await client.fetchCardDetail(`${callerOrigin}/a2a/cli/${encodeURIComponent(handle)}`).catch(() => undefined);
                    return {
                        handle,
                        online: cliDetail?.ok === true && cliDetail.card.team === handle ? 'online' : 'unknown',
                    };
                });
                return evaluateTargetCliChecks({ probes, callerUrl, records: admissionRecords });
            },
        });
        const pairNet = networkDeps(home, config);
        registerPairFaces(webServer, {
            ctx, clicks, controlRoute, nodePrivateKey,
            ownTeam: () => config.team,
            ownCardUrl: () => ownCardUrl,
            currentNetwork: pairNet.networkRead,
            writeNetwork: pairNet.networkWrite,
            pairedPeersPath,
            relayGrantsPath: join(home, 'a2a', 'relay-grants.json'),
            fetchCard: async (url) => { const out = await client.fetchCardDetail(url); return out.ok ? out.card : undefined; },
            peerFetch,
            originClaim: originClaimHeaders,
            ownCard: () => ownSignedCard(),
            linkCheck: linkCheckPeer,
            autoAdmitEnabled: () => config.pairReceiverAutoAdmit === true,
            canvasAdmit: {
                hasCanvas: name => canvasStore.hasTeam(name),
                hasMember: (name, member) => canvasStore.membersOf(name).includes(member),
                admitMember: (name, member, ownerKey, pairId) => canvasStore.addMember(name, member, undefined, { ownerKey, pairId }),
                isSuperagentCanvas: name => superagentTeams?.ofCanvas(name) !== undefined,
                isLocalCliDeposited: handle => cliDeposits.directoryRows().some(row => row.team === handle),
                fetchCliCard: async (homeOrigin, handle) => {
                    const out = await client.fetchCardDetail(`${homeOrigin}/a2a/cli/${encodeURIComponent(handle)}`);
                    return out.ok ? out.card : undefined;
                },
                hasRequester: (name, handle) => canvasStore.requestersOf(name).includes(handle),
                admitRequester: (name, handle, homeOrigin, pairId) => canvasStore.addRequester(name, handle, homeOrigin, { pairId }),
                revokePairGrants: pairId => canvasStore.revokePairGrants(pairId),
                onPairChanged: () => {
                    observeAuthorization('pair');
                    if (superagentTeams !== undefined)
                        for (const team of superagentTeams.all())
                            team.poolChanged();
                },
            },
            logger,
        });
        // #1477 3b-2: the owner's relay grants; nothing reads them until the relay's and the receiver's checks (3b-3b).
        registerRelayGrantFace(webServer, { ctx, controlRoute, readJsonBody, relayGrantsPath: join(home, 'a2a', 'relay-grants.json'), pairedPeersPath, logger });
        // #1477 3b-3a: B's signed results for tasks this host sent through a relay. A row is settled as a receipt on /a2a/direct
        // from the key A pinned for B would settle it; no task goes out through a relay before 3b-3b.
        const outboundRow = (taskId) => taskLedger.peek().find(r => r.taskId === taskId && r.direction !== 'inbound');
        registerRelayResultFace(webServer, {
            ctx, relayGrantsPath: join(home, 'a2a', 'relay-grants.json'), pairedPeersPath,
            audiences: () => [ownCardUrl, ...config.originClaimAudiences ?? []],
            row: taskId => {
                const owed = outboundRow(taskId);
                const row = owed ?? taskLedger.archive().find(r => r.taskId === taskId && r.direction !== 'inbound');
                return row === undefined ? undefined : { standing: owed !== undefined ? 'owed' : 'archived', ...relayPair(row.relayGrantId, row.targetPairId), ...(row.peerKey !== undefined ? { peerKey: row.peerKey } : {}) };
            },
            idempotency: idempotencyStore,
            settle: (body, publicKey, taskId) => {
                const row = outboundRow(taskId);
                settleWithVerdict(body, { caller: row?.peerHost ?? 'relay-result', proof: 'origin-claim', claimKey: publicKey, ingress: 'wire' });
                if (taskLedger.outboundStanding(taskId) !== 'archived')
                    return false;
                if (row !== undefined)
                    tellAsker(row, publicKey, body);
                return true;
            },
            counts: relayResultCounts, logger,
        });
        // #1477 3b-3b-ii-a: this host as the relay. A's request to B under a grant this host's owner approved, checked on the
        // pinned path as B will check it (the warm card's key included), and sent on with this host's proof for the hop.
        registerRelayForwardFace(webServer, {
            ctx, relayGrantsPath: join(home, 'a2a', 'relay-grants.json'), pairedPeersPath,
            verifyClaim: input => {
                const warm = warmCardFor(cardCache, input.callerUrl, input.now, config.cardCacheTtlMs);
                return pinnedVerifier.verify({ ...input, ...(warm !== undefined ? { cachedCardKey: warm.publicKey } : {}) }, pairedTrust);
            },
            card: baseUrl => cachedCardFetch(baseUrl),
            privateKey: nodePrivateKey, audiences: () => [ownCardUrl, ...config.originClaimAudiences ?? []],
            fetch: peerFetch, counts: relayForwardCounts, resultCounts: relayResultForwardCounts, logger,
        });
        registerFileFaces(webServer, { ctx, config, blobStore, ownOrigin: () => originOf(ownCardUrl), canvasStore, verifyOriginClaim, knownHost, peerKeyAdmits, controlRoute, recordActivity });
        registerTerminalFace(webServer, {
            hosts: terminalHosts, warn: message => logger.warn(message),
            ctx, home, verifyOriginClaim, canvas: parseCanvasTeamName, members: canvasStore, deposits: cliDeposits,
            key: req => config.apiKey === '' || secretEqual(String(req.headers['x-api-key'] ?? ''), config.apiKey),
            deposited: url => cliDepositCard(url)?.card !== undefined,
            agent: (team, id) => {
                const name = parseCanvasTeamName(team);
                if (!name || away(id) || !joinedSessions.has(id) || !canvasLocalMembersOf(name).includes(id))
                    return;
                const agent = liveRoots.get(id);
                return agent && ctx.get('agents')?.get(SessionId(id)) === agent ? agent : undefined;
            },
        });
    });
    /**
     * Settle one card-fetch outcome into the peer store and the plain card:
     * the fetch is itself the reachability check — a miss degrades the peer, a
     * verified card raises it and offers its referral list to the store. A
     * peer offered mid-iteration is fetched on a later tool call, so gossip
     * converges across calls.
     * @param peer - base URL of the peer the outcome belongs to.
     * @param outcome - the detailed fetch outcome (probe and discovery share it).
     * @returns the verified card, or undefined when the peer is unreachable, rejected, a self-referral, or a dropped alias.
     */
    function settlePeerCard(peer, outcome) {
        if (!outcome.ok) {
            // gh#193: a fetch the isolation switch refused says nothing about the
            // peer — scoring it would evict learned peers and rewrite peers.json.
            if (!config.isolated)
                peerStore.noteFailure(peer, outcome.stage === 'unreachable' ? outcome.shut : undefined);
            return undefined;
        }
        // A self-referral learned from a peer's card (the peer lists this node's
        // URL back at it) must not track the node as its own peer: the node would
        // list its own teams as remote rows and offer its own URL onward. The
        // signed card session is the identity check — no URL guessing.
        if (outcome.card.session === session) {
            // Remember the alias so mirrored referral lists stop re-offering it
            // between fetches (the drop alone flickers in and out of the store).
            selfReferrals.remember(peer);
            peerStore.drop(peer);
            return undefined;
        }
        // Alias collapse (same-node dedup): one node reaches the fleet under
        // several spellings — loopback vs LAN IP vs hostname — and different
        // gossip sources list different ones, so the store accumulates several
        // peers for one node and the plan canvas renders one card per spelling.
        // The signed card session is the node identity: when another tracked
        // peer already serves it, keep the stronger entry (seed, then score),
        // learn the identity on it, and forget the alias. The suppression
        // window stops the dropped spelling from riding the next gossip round
        // straight back in. A seed alias is config-owned: drop() refuses it and
        // both spellings stay, exactly as the owner configured.
        const known = peerStore.bySession(outcome.card.session);
        if (known !== undefined && known !== peer) {
            const keep = (peerStore.score(known) ?? 0) >= (peerStore.score(peer) ?? 0) ? known : peer;
            const alias = keep === known ? peer : known;
            peerStore.drop(alias);
            selfReferrals.remember(alias);
            peerStore.learnSession(keep, outcome.card.session);
            peerStore.noteSuccess(keep);
            return outcome.card;
        }
        peerStore.noteSuccess(peer);
        peerStore.learnSession(peer, outcome.card.session);
        // #1477: a host paired through a relay is the owner's choice: tracked whoever refers it, though its address was given up
        // before the pairing, when only the straight way to it was tried.
        const paired = relayPairedPeers();
        for (const referral of [...outcome.card.peers ?? [], ...paired]) {
            if (!selfReferrals.shouldOffer(referral))
                continue;
            const chosen = paired.includes(referral);
            if (!chosen && !peerAdmissible(referral))
                continue;
            peerStore.offer(referral, chosen);
        }
        return outcome.card;
    }
    /**
     * Fetch one peer's card and settle it into the store (discovery path). A paired host this host reaches through a relay
     * is read through it, under the key pinned at pairing, and a card under another key counts as unreadable; without a
     * route, straight as before (#1477 3b-5 slice 6, docs/design/1477-relay-first-contact.md §4.1, §13 item 6).
     * @param peer - base URL of the peer to visit.
     * @returns the verified card, or undefined when the peer is unreachable or serves an invalid card.
     */
    async function fetchPeerCard(peer) {
        return settlePeerCard(peer, await peerCardOutcome(peer));
    }
    /**
     * One peer's card read, not yet settled: through the relay a route names, else straight (#1477 3b-5 slice 6).
     * a2a_probe settles it itself, to report how a read failed (#1622 review).
     * @param peer - base URL of the peer to read.
     * @returns the card, or why it could not be read.
     */
    async function peerCardOutcome(peer) {
        const route = relayRouteFor(peer, { grants: relayHopGrants, paired: pairedPeersBook }, Date.now());
        return route === undefined ? await client.fetchCardDetail(peer) : await relayedPeerCard(route);
    }
    /**
     * A paired host's card read through the relay a route names (#1477 3b-5 slice 6), within a relayed request's budget:
     * the relay reads the card within the client's own.
     * @param route - the relay, this host's grant to the paired host and the key pinned for it.
     * @returns the card, or why it could not be read, as a straight fetch says it.
     */
    async function relayedPeerCard(route) {
        const relay = pairedPeersBook.list()?.find(row => row.id === route.relayPairId);
        if (relay === undefined)
            return { ok: false, stage: 'unreachable', detail: `relay pairing ${route.relayPairId} is gone` };
        const read = await relayCardPinned(relay, route.grantId, route.peerKey, { peerFetch, sign: originClaimHeaders, now: Date.now, timeoutMs: RELAY_SEND_BUDGET_MS });
        return read.ok ? { ok: true, card: read.card } : { ok: false, stage: 'unreachable', detail: `through relay ${route.relayPairId}: ${read.reason}${read.detail !== undefined ? ` (${read.detail})` : ''}` };
    }
    /**
     * Apply-scope shared card cache: every caller (teams listing, route
     * candidate walks, panel sweeps) shares one TTL window per URL, so a
     * poll-happy consumer cannot re-fetch a peer's card — or re-punish a dead
     * one — more than once per window. Cards live for days and re-sign at
     * TTL/4, so a 60s serve window is semantically safe. Negative results
     * (unreachable/invalid) cache for a shorter window so a restarting peer
     * reappears quickly. Scoring stays with the real network fetch only: a
     * cache hit never re-scores, which is what keeps the debounced peer-store
     * writes rare. Concurrent callers for one URL join a single in-flight
     * fetch (single-flight) instead of racing N requests.
     */
    // superagent's HTTP faces live in src/faces/superagent.ts (#570 line ratchet); registered after cardCache exists: whenWebServerSettled may run its callback at once.
    if (superagentHost !== undefined && superagentTeams !== undefined)
        whenWebServerSettled((webServer) => {
            registerSuperagentFaces(webServer, {
                transcriptCache,
                ...(ticketDirRetirer !== undefined ? { ticketDirRetire: () => ticketDirRetirer.report() } : {}),
                seatCwds,
                signPeerStatus: (team, member, query, status) => signPeerStatus(team, member, query, status, nodePrivateKey),
                canvasLabel: name => canvasStore.labelOf(name),
                sidebarSends,
                ctx, config, superagentHost, superagentTeams, controlRoute, readJsonBody, recordActivity, routeTrunk,
                sessionNodes, awaken, sessionPresetOf, sessionTeamOf, joinedSessions, archivedSessionFilter, verifyOriginClaim, fetchPeerCard, peerStore, cardCache,
                ownCanvasFingerprint, peerAdmissionLinkState, relayedOnly, blobStore, ownOrigin: () => originOf(ownCardUrl), ...(staffing !== undefined ? { staffing } : {}),
                linkRequester: (canvas, handle, home) => linkRootRequester({ store: canvasStore, deposited: h => cliDeposits.directoryRows().some(row => row.team === h), pinHome: cliHomeForAdd }, canvas, handle, home),
            });
        });
    whenWebServerSettled(webServer => registerOwnerDelegateFaces(webServer, { ctx, clicks, controlRoute, readJsonBody, ownerDelegatesPath: join(home, 'a2a', 'owner-delegates.json') }));
    whenWebServerSettled(webServer => registerRequestRecoveryFace(webServer, { ctx, controlRoute, readJsonBody, recovery: requestRecovery }));
    {
        const root = ownPackageRoot(fileURLToPath(import.meta.url));
        if (root !== undefined) {
            const ops = new NodeOps({ root, dir: join(home, 'a2a', 'node-ops'), hostPackageDrift: readHostPackageDrift, sessionLogHealth: readSessionLogHealthReading, orphanSubprocess: readOrphanSubprocess });
            whenWebServerSettled(webServer => registerNodeOpsFace(webServer, { ctx, controlRoute, readJsonBody, ops }));
        }
    }
    whenWebServerSettled(webServer => registerReceiptCapacityFace(webServer, { ctx, controlRoute, readJsonBody: readJsonBody, ledger: taskLedger, logger }));
    // Last: every face is registered by then.
    whenWebServerSettled(() => { ctx.effect(() => peerDoor.open(), 'a2a: own port for other hosts'); });
    if (config.announce)
        repeatEvery(ctx, () => { void readOwnAddress(); }, 60_000);
    const cardCacheInFlight = new Map();
    // #114 S6: the change hooks and the boot observation start only once every
    // record admission reads exists (the peer-org basis reads cardCache above).
    // The cache is still empty here, so the observer skips cache-resting rows
    // on 'boot' (#138 R1); the first lazy read rechecks them.
    ctx.effect(() => canvasStore.onChange(() => observeAuthorization('canvas')), 'a2a: S6 canvas observer');
    // Design v5: the team's pool is its canvas team's; a canvas change is a pool change.
    if (superagentHost !== undefined)
        ctx.effect(() => canvasStore.onChange(() => { for (const team of superagentTeams.all())
            team.poolChanged(); }), 'a2a: superagent team canvas');
    ctx.effect(() => joinedSessions.onChange(() => observeAuthorization('joined')), 'a2a: S6 joined observer');
    observeAuthorization('boot');
    /** Security headers omit all unsigned peer display metadata. */
    function sanitizeFromClause(from) {
        const caller = from.replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\uff08\uff09\ufe59\ufe5a]/g, '');
        return `from ${JSON.stringify(caller)}`;
    }
    /**
     * gh#20 W-A: THIS host's view of one tracked peer's link state (the
     * display projection, not an admission decision:
     *   · linked — bilateral URL seeding, or a canvas reference to an exact
     *     nonlocal session handle uniquely advertised by that peer card key;
     *     a shared zone or a minimal card alone never proves host identity;
     *   · stranger — no operator-established basis (a verified key is not a
     *     relationship);
     *   · verified — we hold a signature-valid cached card (the badge's
     *     tick/cross: reachable-and-authentic vs unknown/bad).
     * NOTE (gh#20 review observation, ruling-accepted): the UI's third
     * colour — fleet blue — has no data source, so the badge renders two
     * colours (linked green / stranger gray).
     * Pure over warm caches and config; never fetches.
     */
    function peerLinkState(peerUrl) {
        const card = cardCache.get(peerUrl)?.card;
        return peerLinkDisplay(peerUrl, {
            card, relayPaired: relayPairedAs(peerUrl, card?.publicKey), ownUrl: ownCardUrl, ownAudiences: config.originClaimAudiences,
            ownPeerClaimUrls: ownClaimUrlsFor(peerUrl).filter(url => url !== ownCardUrl), seeds: config.peers,
            refs: canvasStore.list().flatMap(name => [...canvasStore.remoteMembersOf(name)]),
            ownHandles: new Set([...joinedSessions.list(), ...liveRoots.keys()].map(id => `${config.team}/${id8(id)}`)),
            cards: [...cardCache.values()].flatMap(entry => entry.card === undefined ? [] : [entry.card]),
        });
    }
    // Compatibility for existing CLI home/admission semantics: badge projection must not change authorization.
    function peerAdmissionLinkState(peerUrl) {
        const cached = cardCache.get(peerUrl)?.card;
        const verified = cached !== undefined;
        const zone = cached?.team ?? '';
        const handles = new Set();
        if (zone !== '')
            handles.add(zone);
        for (const row of cached?.sessionTeams ?? [])
            handles.add(row.team);
        // #1477: a pairing through a relay is the gesture of basis 1, made at both ends, and seeds nobody.
        let linked = relayPairedAs(peerUrl, cached?.publicKey);
        // Basis 1: bilateral seeds (origin match both ways).
        if (!linked && cached !== undefined && ownCardUrl !== '') {
            try {
                const peerOrigin = new URL(peerUrl).origin;
                const weSeedThem = config.peers.some(peer => {
                    try {
                        return new URL(peer).origin === peerOrigin;
                    }
                    catch {
                        return false;
                    }
                });
                if (weSeedThem && cardListsOwnClaim(cached.peers, ownClaimUrlsFor(peerUrl)))
                    linked = true;
            }
            catch { /* malformed peer URL — falls through to the canvas basis */ }
        }
        // Basis 2: a canvas remote ref names the peer's zone or one of its
        // session teams. Exact-handle match first (the admission basis); the
        // ref's ZONE prefix against card.team accepts the common compose form
        // (the operator added the peer's session-team handle; we see the
        // minimal card without sessionTeams until linked — display-level
        // zone matching is exact-host here: the ref names a handle of THAT
        // zone, and the tracked peer IS that zone's card).
        if (!linked && handles.size > 0 && zone !== '') {
            outer: for (const name of canvasStore.list()) {
                for (const ref of canvasStore.remoteMembersOf(name)) {
                    const qualified = splitQualifiedMember(ref);
                    if (qualified) {
                        if (cached?.publicKey === canvasStore.ownerKeyOf(ref) && handles.has(qualified.handle)) {
                            linked = true;
                            break outer;
                        }
                        continue;
                    }
                    if (handles.has(ref)) {
                        linked = true;
                        break outer;
                    }
                    const refZone = ref.includes('/') ? ref.slice(0, ref.indexOf('/')) : ref;
                    if (refZone === zone) {
                        linked = true;
                        break outer;
                    }
                }
            }
        }
        return { link: linked ? 'linked' : 'stranger', verified };
    }
    async function freshCliHomeCards() {
        return await mapBounded(peerStore.list(), 6, async (url) => {
            // A failed read cannot prove a tracked host is unlinked (especially after a cold boot).
            // Conservatively leave automatic ownership unknown; explicit fresh choices still work.
            const card = await fetchPeerCard(url).catch(() => undefined);
            if (card !== undefined)
                cardCache.set(url, { at: Date.now(), card });
            return { url, card, linked: card === undefined || (peerAdmissionLinkState(url).link === 'linked' && !relayedOnly(url)) };
        });
    }
    async function canvasMemberForWrite(ref, requestedPeer, editorCard) {
        if (CLI_HANDLE_RE.test(ref)) {
            // Pi platform P2: a Pi seat deposited here joins with its deposit's key pinned on the row (its later ops must sign with it).
            const seat = piSeatAdmission(ref, cliDeposits.get(ref));
            return seat.ok ? { ok: true, member: ref, ownerKey: seat.key } : { ok: true, member: ref };
        }
        const selected = splitQualifiedMember(ref), handle = selected?.handle ?? ref;
        if (!ref.includes('/')) {
            if (editorCard)
                return { ok: false, error: 'peer writes must use owner-qualified session members; upgrade the editor' };
            return (joinedSessions.has(ref) || sessionNodes.has(ref)) && archivedSessionFilter()?.(ref) !== true ? { ok: true, member: ref } : { ok: false, error: 'local session must be joined and not archived' };
        }
        if (editorCard && !selected)
            return { ok: false, error: 'new bare session member refused; upgrade or confirm locally' };
        const ownKey = encodePublicKey(createPublicKey(nodePrivateKey));
        if (selected && memberProvenance(ref, canvasStore.ownerKeyOf(ref), ownKey) === 'confirmed-local') {
            const locals = [...new Set([...joinedSessions.list(), ...sessionNodes.keys()])].filter(id => config.team + '/' + id8(id) === handle && archivedSessionFilter()?.(id) !== true);
            if (locals.length === 1)
                return { ok: true, member: ref, ownerKey: ownKey };
            return { ok: false, error: 'local qualified member is not uniquely joined' };
        }
        const peers = resolutionPeers();
        if (requestedPeer !== undefined && (typeof requestedPeer !== 'string' || !peers.includes(requestedPeer)))
            return { ok: false, error: 'select an existing linked seed/delegate owner' };
        const cards = [];
        for (const peer of peers) {
            const card = await fetchPeerCard(peer);
            if (!card || !verifyCard(card, Date.now()).ok)
                continue;
            cardCache.set(peer, { at: Date.now(), card });
            if (requestedPeer !== undefined && peer !== requestedPeer)
                continue;
            if (peerAdmissionLinkState(peer).link === 'linked')
                cards.push(card);
        }
        if (editorCard && verifyCard(editorCard, Date.now()).ok)
            cards.push(editorCard);
        if (selected && new Set(cards.filter(card => canvasOwnerFingerprint(card.publicKey) === selected.fingerprint).map(card => card.publicKey)).size > 1)
            return { ok: false, error: 'owner fingerprint collision; no member written' };
        const matching = cards.filter(card => handle.startsWith(card.team + '/') && /^[0-9a-f]{8}$/.test(handle.slice(card.team.length + 1)) && card.sessionTeams?.some(row => row.team === handle) && (!selected || canvasOwnerFingerprint(card.publicKey) === selected.fingerprint));
        const keys = [...new Set(matching.map(card => card.publicKey))];
        if (keys.length !== 1)
            return { ok: false, error: 'member owner is unconfirmed, hidden, offline or ambiguous; select a verifiable host' };
        const member = qualifiedSessionMember(handle, keys[0]);
        if (!member || (selected && member !== ref))
            return { ok: false, error: 'member fingerprint/key mismatch' };
        return { ok: true, member, ownerKey: keys[0] };
    }
    async function cliHomeForAdd(handle, requested) {
        const localHousehold = () => cliDeposits.directoryRows().some(row => row.team === handle);
        if (localHousehold())
            return decideCliHome(handle, requested, [], true);
        return decideCliHome(handle, requested, CLI_HANDLE_RE.test(handle) ? await freshCliHomeCards() : [], localHousehold());
    }
    async function cliHomeOptions(handle) {
        const locallyHeld = () => cliDeposits.directoryRows().some(row => row.team === handle);
        if (locallyHeld())
            return cliHomeChoices(handle, [], true);
        return cliHomeChoices(handle, await freshCliHomeCards(), locallyHeld());
    }
    /** Remote CLI admission never trusts a retained stale cache entry after a failed home read. */
    async function remoteCliProof(handle, claim) {
        const home = canvasStore.cliHomeOf(handle);
        if (home === undefined || !claim.bound || claim.cli === true || !isRootOriginUrl(claim.callerUrl))
            return undefined;
        if (new URL(claim.callerUrl).origin !== home)
            return undefined;
        for (const url of peerStore.list()) {
            try {
                if (new URL(url).origin !== home)
                    continue;
            }
            catch {
                continue;
            }
            const card = await fetchPeerCard(url);
            if (card === undefined || card.publicKey !== claim.card.publicKey)
                continue;
            cardCache.set(url, { at: Date.now(), card });
            if (peerAdmissionLinkState(url).link !== 'linked')
                continue;
            const row = card.sessionTeams?.find(item => item.team === handle);
            if (row !== undefined) {
                const cliCard = row.offline === false ? await client.fetchCard(home + '/a2a/cli/' + encodeURIComponent(handle)) : undefined;
                return { origin: home, viaUrl: claim.callerUrl, bound: true, online: row.offline === false && cliCard?.team === handle, ...(cliCard?.team === handle ? { key: cliCard.publicKey } : {}) };
            }
        }
        return { origin: home, viaUrl: claim.callerUrl, bound: true, online: false };
    }
    function cachedCardFetch(url) {
        const hit = cardCache.get(url);
        const now = Date.now();
        if (hit !== undefined && hit.card !== undefined && hit.missAt !== undefined) {
            // Kept through a miss (PR#96 review P2-2 round 2): serve the old card
            // for the negative window — a dead peer is refetched once per window,
            // the same cadence as a peer that never had a card — and never past the
            // card's own expiresAt: an old key gets no extra trust, and a dead peer
            // leaves the directory when its card lapses.
            if (now - hit.missAt < config.cardCacheNegativeTtlMs && hit.card.expiresAt > now)
                return Promise.resolve(hit.card);
        }
        else if (hit !== undefined && now - hit.at < (hit.card !== undefined ? config.cardCacheTtlMs : config.cardCacheNegativeTtlMs)) {
            return Promise.resolve(hit.card);
        }
        const inFlight = cardCacheInFlight.get(url);
        if (inFlight !== undefined)
            return inFlight;
        const fetch = fetchPeerCard(url)
            .then(card => {
            // P2-2: a miss must not blank the mirror for callers joining this
            // single flight nor for later readers — keep the last good entry,
            // stamped missAt so the window above bounds the retries; a card past
            // its own expiresAt is not kept (undefined, honest exit).
            if (card === undefined) {
                const old = cardCache.get(url);
                if (old !== undefined && old.card !== undefined && old.card.expiresAt > Date.now()) {
                    cardCache.set(url, { at: old.at, card: old.card, missAt: Date.now() });
                    return old.card;
                }
            }
            cardCache.set(url, { at: Date.now(), card });
            return card;
        })
            .finally(() => {
            cardCacheInFlight.delete(url);
        });
        cardCacheInFlight.set(url, fetch);
        return fetch;
    }
    /**
     * Kept for the per-call semantics the route tool documents (one fetch per
     * zone per call): it now reads through the shared cache, so a second call
     * within the window is free but the first always reflects live state.
     */
    function memoizedCardFetch() {
        const seen = new Set();
        return async (url) => {
            if (seen.has(url))
                return cardCache.get(url)?.card;
            seen.add(url);
            return cachedCardFetch(url);
        };
    }
    /**
     * v0.5.24 (join-gate): a session that has not joined the A2A network may
     * not use its outbound tools. Joining is a user gesture (the sidebar
     * control) — never automatic, never proxied — so an unjoined session's
     * model must be told plainly instead of silently failing routes. The gate
     * only applies to in-session calls (an agent context exists); host-side
     * service invocations without an agent (e.g. the taskboard marquee's
     * joined-caller identity) pass through untouched, and a joined session
     * (sessionNodes carries its id) is exempt. appliesToA2aTools returns the
     * refusal error object, or undefined when the call may proceed.
     */
    /**
     * Whether this agent is the process's own initiator session — the face the
     * join gate exempts (it IS the node: its team is config.team, so anything
     * it can send, this node can receive). Shared by the join gate and the
     * route's caller-label resolution (fix ①, 能发即能收).
     */
    const exemptInitiatorFace = (agent) => {
        if (sessionNodes.has(String(agent.id)))
            return false;
        try {
            return ctx.get('agents')?.requireInitiator() === agent;
        }
        catch { /* no initiator in this fiber — a guest stays gated */ }
        return false;
    };
    const a2aJoinGateRefusal = (exec) => {
        const agent = exec?.agent;
        if (agent === undefined)
            return;
        if (sessionNodes.has(String(agent.id)))
            return;
        if (exemptInitiatorFace(agent))
            return;
        // A thrown tool error renders as the model-visible failure surface —
        // loud, structured, and schema-free (no success shape is produced).
        throw new Error('你被禁止使用 a2a 网络：本会话未加入 A2A 网络（join 是用户手势）。Join via the sidebar control to enable, then retry.');
    };
    const SWEEP_CONCURRENCY = 6;
    const infoTools = createInfoTools({
        ...(progressive !== undefined ? { alias: progressive.alias } : {}),
        approvalOf: id => { const h = superagentTeams?.ofSession(id); return h === undefined ? undefined : { approver: h.isDecisionApprover(id), observer: h.isObserver(id), delegationEnabled: h.settings.observerDecides?.armedAt !== undefined && !h.settings.paused }; },
        nudgeEscalations: () => nudgeObservations.snapshot(),
        peerChannelsOf: id => superagentTeams?.ofSession(id)?.refreshPeerGrants(id) ?? Promise.resolve([]),
        ctx, config, get ownCardUrl() { return ownCardUrl; }, ownPublicKey: encodePublicKey(createPublicKey(nodePrivateKey)), peerStore, taskLedger,
        inFlightRoutes, recentActivity, joinedSessions, sessionNodes, canvasStore,
        idempotencyStore, cardCache,
        id8, sessionTeamOf,
        nodeMetadataOf, canvasTeamOf, memoizedCardFetch, mapBounded,
        // Hot-applied owner settings: getters keep the tools' call-time read live.
        // Passing these by value snapshots the apply-scope lets and silently
        // disables owner-settings hot-apply (teams scoping).
        get ownerTeamScope() { return ownerTeamScope; },
        teamAuditRing, a2aJoinGateRefusal, observeAuthorization,
        settlePeerCard, peerCardOutcome, listDirectoryTeams, canvasTeamsOfSession, localHandleResolver, canvasMigrationState,
        SWEEP_CONCURRENCY,
    });
    infoTools.registerWhoami();
    const actTools = createActTools({
        ctx, config, logger, joinedSessions,
        reportRing, recordTeamAudit,
        id8, routeTrunk,
        ...(progressive !== undefined ? { alias: progressive.alias } : {}),
    });
    actTools.registerReport();
    infoTools.registerTeams();
    /**
     * The directory's listing: this host's own teams lead (the loopback
     * candidates a2a_route dials first) — the process team, then every joined
     * session, a live one with its title and activity facts, then the clients
     * registered here; then every tracked
     * peer card's own team plus its joined session teams. Delegated names are
     * not listed — only names a tracked zone publishes directly appear;
     * delegations resolve at route time (a resolvable delegation always
     * aliases a listed team, so rows for them would repeat).
     *
     * Discovery is gossip: each fetch offers the card's referrals to the
     * store, and mid-iteration offers are normally fetched on the next call.
     * A search pass chases one extra hop within the call — after the first
     * sweep, peers that were newly offered get their own card fetched — so a
     * keyword hunt reaches sessions the previous call had not yet gossiped,
     * while staying bounded (one extra sweep, still under the store cap).
     * @param expand - chase one referral hop beyond the current store walk.
     */
    async function listDirectoryTeams(expand, includeCanvas = false) {
        const localOrigin = lanIp === '' ? `${session} [this host]` : `${session} [this host, ${lanIp}]`;
        const teams = [
            { team: config.team, session, name: config.agentName, description: '', local: true, origin: localOrigin, harness: ownHarness() },
            ...[...sessionNodes.values()].map(agent => ({
                team: sessionTeamOf(agent),
                session,
                ...nodeMetadataOf(agent),
                local: true,
                origin: localOrigin,
                harness: ownHarness(),
            })),
            ...unloadedRows().map(row => ({ ...row, session, local: true, origin: localOrigin, harness: ownHarness() })),
            ...cliDeposits.seats().filter(row => !row.offline).map(({ handle: team, name, harness }) => ({ team, session, name, description: 'cli — deposited identity (no wake; mailbox)', local: true, origin: localOrigin, harness })),
            // Canvas teams: user-composed multi-member rows. Member count and live
            // count are the facts a caller needs before routing — resolution picks
            // the first live member at route time.
            ...canvasStore.list().map(name => {
                // gh#152: members as the local tiers read them (gh#131) — a handle
                // naming one of this host's own sessions counts as that member, and
                // the two stored shapes of one session collapse to one.
                const members = [...new Set(canvasLocalMembersOf(name))];
                const live = members.filter(id => sessionNodes.has(id) || asleepNow(id)).length;
                return {
                    team: canvasTeamOf(name),
                    session,
                    name,
                    kind: 'canvas', owner: ownCardUrl, memberCount: canvasStore.membersOf(name).length,
                    description: `canvas team — ${members.length} member${members.length === 1 ? '' : 's'}, ${live} live`,
                    local: true,
                    origin: localOrigin,
                };
            }),
        ];
        const fetch = memoizedCardFetch();
        // Collect per peer in store order (concurrent fetches, ordered merge):
        // the listing's row order follows the peer store's preference order,
        // independent of fetch completion timing.
        const collectPeer = async (peer) => {
            const card = await fetch(peer);
            if (card === undefined)
                return [];
            // Keep the GUI's remote node projection session-only; the model tool
            // opts into the additional canvas-team rows (#159).
            const rows = peerDirectoryRows(card, peer, includeCanvas);
            // gh#106: a card kept through a miss still lists (until its own
            // expiresAt), but the row says the peer did not answer the last read.
            return cardCache.get(peer)?.missAt !== undefined ? rows.map(row => ({ ...row, unreachable: true })) : rows;
        };
        // Bounded-concurrency sweep (mapBounded keeps row order by index, so the
        // listing still follows the peer store's preference order): a cold cache
        // must not open up to PEER_CAP simultaneous card fetches at once.
        const sweep = async (peers) => {
            const collected = await mapBounded(peers, SWEEP_CONCURRENCY, collectPeer);
            for (const rows of collected)
                teams.push(...rows);
        };
        const before = peerStore.list();
        await sweep(before);
        if (expand) {
            // One extra hop: only peers the first sweep's referrals newly offered,
            // collected once each — the memo keeps already-fetched URLs free.
            const fresh = peerStore.list().filter(peer => !before.includes(peer));
            if (fresh.length > 0)
                await sweep(fresh);
        }
        return teams;
    }
    /**
     * Track one routed task in the ledger when its result leaves it owed a
     * receipt: ONLY an explicitly async dispatch (fire-and-forget) owes one —
     * a synchronous wait released early (TASK_STATE_ABORTED_WAIT) is a
     * conversational exchange, and booking it as owed filled the ledger with
     * conversation noise no receipt can ever settle (A-ruling, 2026-09-01
     * decision seat: sync Q&A must not enter pending; only real
     * receipt-awaiting rows stay on the book). A synchronous completion
     * already carries its answer and owes nothing.
     * #114 S3: `sender` is the real originator the row is attributed to.
     */
    /**
     * #139: what an in-process async delivery learned about its own birth —
     * the admission it ran under (design §2.4) and the member that received it
     * — handed from dispatchLocalCandidate to the caller's outbound row, keyed
     * by task id and taken (deleted) by whoever dispatched.
     */
    const localBirths = new Map();
    /** The session here that a message went into, as its delivery was recorded. A damaged ledger names none. */
    const wentInto = (taskId) => {
        try {
            return taskLedger.deliveryFor(taskId)?.sessionId;
        }
        catch {
            return undefined;
        }
    };
    /** The session that a message went into answered it at once: no row of the ledger says what. */
    function answeredAtOnce(taskId, reply) {
        const session = wentInto(taskId);
        if (session !== undefined)
            taskBodies.answered(taskId, session, reply);
    }
    /** The teams of this host that are neither a superagent's canvas nor a root over other teams. */
    const plainTeams = () => canvasStore.list().filter(name => !canvasStore.isRoot(name) && superagentTeams?.ofCanvas(name) === undefined);
    /** What went to a member on another host is kept for the teams here that hear it, and what came back on the same request. */
    function saidFar({ birth, ...message }, result) {
        if (parseCanvasTeamName(message.to) !== undefined || result.ok && result.bridge !== undefined)
            return;
        const handleOf = (ref) => splitQualifiedMember(ref)?.handle ?? (ref.includes('/') ? ref : `${config.team}/${id8(ref)}`);
        if (!plainTeams().some(name => { const all = canvasStore.membersOf(name).map(handleOf); return canvasTeamOf(name) === message.team || all.includes(message.from) && all.includes(message.to); }))
            return;
        farWords.sent({ ...message, ...(birth.peerKey !== undefined ? { peerKey: birth.peerKey } : {}), ...(birth.peerHost !== undefined ? { peerHost: birth.peerHost } : {}) }, result.ok && result.replyFinal === true && result.task_status === 'TASK_STATE_COMPLETED' ? result.reply : undefined);
    }
    const localBirthOf = (team, callerSession, receiptTarget, deliveredTo, receiverSessionId) => {
        const admission = localCandidateAdmission(admissionRecords, callerSession, team);
        const caller = callerSession ?? session;
        const auth = admission.ok && caller !== ''
            ? buildAuthorization(admission, { caller, proof: 'in-process', ingress: 'local', allowlistVersion: allowlistVersionNow(), target: team, receiptTarget: receiptTarget ?? caller, receivedAt: Date.now() })
            : undefined;
        return { receiverSessionId, ...(auth !== undefined ? { auth } : {}), ...(deliveredTo !== team ? { deliveredTo } : {}) };
    };
    /**
     * #139: the peer facts a remote outbound row is born with — the signed
     * card's key and session label (the host identity whatever spelling of its
     * address dialed it) and, for a canvas row, the member handle the request
     * carried. The memo makes the card read free after the directory walk.
     */
    const peerBirth = async (fetch, candidate, member) => {
        const card = await fetch(candidate).catch(() => undefined);
        return {
            ...(card !== undefined && card.publicKey !== '' ? { peerKey: card.publicKey } : {}),
            ...(card !== undefined && card.session !== '' ? { peerHost: card.session } : {}),
            ...(member !== undefined ? { deliveredTo: member } : {}),
        };
    };
    const trackOwedTask = (taskId, team, peer, result, callbackAddress, brief, sender, birth) => {
        if (!result.ok)
            return;
        birth = { ...birth, ...(typeof result.consumed === 'boolean' ? { consumed: result.consumed } : {}) };
        // A peer still running the retired native-teams bridge (0.7.0 and older) marks those rounds: they emit no A2A
        // receipt, so booking them as receipt-owed would fill the owed book with rows no receipt can
        // ever settle (evicting genuinely receivable peer rows past TASK_CAP).
        if (result.bridge !== undefined)
            return;
        if (result.task_status !== 'TASK_STATE_DELIVERED' && result.receiverBookkeeping !== 'failed' && !(result.task_status === 'TASK_STATE_COMPLETED' && result.replyFinal !== true && result.receipt !== 'mailbox'))
            return;
        // Fix ② (ghost-debt stop): a delivered async dispatch with no routable
        // callback address can never be settled — register it receiptless
        // (visible, non-debt; reconcile via context_id) instead of stranding a
        // row whose only exit was the dead-letter sweep (57 dead letters, half
        // this shape).
        if (callbackAddress === undefined || result.receipt === 'none') {
            taskLedger.trackReceiptless(taskId, team, peer, result.context_id === '' ? undefined : result.context_id, brief, sender, birth);
            return;
        }
        taskLedger.track(taskId, team, peer, result.context_id === '' ? undefined : result.context_id, brief, sender, birth);
    };
    /**
     * Build the -32004 verdict. The error string is the calling model's ONLY
     * context for its next decision, so it must carry the failure class, the
     * local reason (the most diagnostic fact: "not joined" vs "no live node"
     * vs a wake failure), nearby advertised teams for typo/wrong-seat catches,
     * and actions the CALLING model can actually take. Joining is the target
     * session's own gesture — the verdict relays that request instead of
     * instructing the caller to perform it (and never cites tooling the
     * caller does not have).
     */
    /**
     * Fix 1 (能发即能收): resolve the caller's routable label for one routed
     * dispatch. Priority: the joined session's node team > the exempt initiator
     * face (the NODE team — bare, team-name routable) > the session label (not
     * routable; the dispatch registers receiptless per fix 2).
     */
    const routeVerdict = (team, failures, candidateCount) => {
        const ambiguous = failures.find(failure => failure.startsWith('ambiguous: '));
        if (candidateCount === 0 && ambiguous !== undefined)
            return { ok: false, error: ambiguous, code: -32004, next: ambiguousCanvasNext(team) };
        // A login in front of a host's DSH shuts out the other hosts as well, and what is behind it does not show from outside.
        const behindLogin = peerStore.list().filter(url => isLoginAnswer(peerStore.lastContactShut(url)));
        const own = ownAddressShut;
        const logins = [
            ...(own !== undefined && (own.moved !== undefined || isLoginAnswer(own)) ? [`this host is cut off: ${own.moved !== undefined ? `the address it gives the other hosts, ${own.url}, leads on to ${own.moved}` : `a login in front of its DSH turns the other hosts away at ${own.url}`}, so they cannot check what it signs; tell the human (a2a-net doctor says what to do)`] : []),
            ...peerStore.list().flatMap(url => { const moved = peerStore.lastContactShut(url)?.moved; return moved === undefined ? [] : [`${url} leads on to ${moved}; tell the human (that address belongs in this host's peers in its place)`]; }),
            ...(behindLogin.length > 0 ? [`a login turns this host away at ${behindLogin.join(', ')}, so nothing gets through to there; tell the human (its owner gives A2A a port of its own, peerPort)`] : []),
        ];
        if (candidateCount > 0) {
            return {
                ok: false,
                error: [`team "${team}" failed on every candidate: ${failures.join('; ')}`, ...logins, 'enumerate live alternatives with a2a_teams instead of retrying unchanged'].join(' — '),
                code: -32004,
            };
        }
        // #282 S1: a full local queue means the target is here and busy. Waiting is the only right next step, so nothing else is said.
        const queueFull = failures.find(entry => entry.startsWith('local: target-queue-full'));
        if (queueFull !== undefined)
            return { ok: false, error: queueFull.slice('local: '.length), code: WIRE_ERROR_QUEUE_FULL, next: QUEUE_FULL_NEXT };
        const remote = failures.filter(entry => !entry.startsWith('local: '));
        const suffix = team.slice(team.indexOf('/') + 1);
        const near = [...new Set([
                ...joinedSessions.list().map(id => `${config.team}/${id8(id)}`),
                ...[...sessionNodes.values()].map(agent => sessionTeamOf(agent)),
                ...canvasStore.list().map(name => `${config.team}/canvas/${name}`),
                config.team,
            ])].filter(candidate => {
            if (candidate === team)
                return false;
            const candidateSuffix = candidate.slice(candidate.indexOf('/') + 1);
            return candidate.includes(suffix) || suffix.includes(candidateSuffix) || candidateSuffix.startsWith(suffix.slice(0, 4));
        }).slice(0, 3);
        const lines = [
            `team "${team}" is not published by any configured peer${remote.length > 0 ? ` (unresolved delegations: ${remote.join('; ')})` : ''}`,
            ...failures.filter(entry => entry.startsWith('local: ')).map(entry => `local reason: ${entry.slice('local: '.length)}`),
            ...logins,
            near.length > 0 ? `nearby advertised teams: ${near.join(', ')}` : undefined,
            'next: enumerate live alternatives with a2a_teams; do not retry unchanged; joining is the target session\'s own gesture (its sidebar) — relay that request to the human',
        ].filter((line) => line !== undefined);
        return { ok: false, error: lines.join(' — '), code: -32004 };
    };
    actTools.registerRoute();
    // #91 file channel F2 + #922 same-host local ref: a2a_file_send / a2a_file_fetch (src/tools/files.ts).
    const fileTools = createFileTools({ ctx, config, blobStore, localTicketGrantAdmits: (grant, agent) => superagentTeams?.all().some(host => host.ticketFileHost.admits(String(agent.id), grant)) === true, canvasMembersOf: name => canvasStore.membersOf(name).map(member => member.startsWith('session-') ? `${config.team}/${id8(member)}` : member), ownCardUrl: () => ownCardUrl, sessionTeamOf, a2aJoinGateRefusal, routeTrunk, peerFetch, originClaimHeaders, isSameHostTarget: team => isSameHostFileTarget(team, { resolveLocalHandle: localHandleResolver(), ownFingerprint: ownCanvasFingerprint, parseLocalCanvas: parseCanvasTeamName, canvasMembersOf: name => canvasStore.membersOf(name), isRemoteMember: isRemoteMemberRef, isLocalSessionKnown: m => sessionNodes.has(m) || joinedSessions.has(m) }), ...(progressive !== undefined ? { alias: progressive.alias } : {}) });
    fileTools.registerFileSend();
    fileTools.registerFileFetch();
    fileTools.registerFileGrants();
    fileTools.registerFileRevoke();
    // Market request 2026-11-14: the receiving session reads an inbound task's original text (src/tools/task-read.ts).
    registerTaskRead({ ctx, taskBodies, markConsumed: (taskId, by) => { taskLedger.markConsumed(taskId, true); taskBodies.taken(taskId, by); }, ...(progressive !== undefined ? { alias: progressive.alias } : {}) });
    /**
     * The routing trunk (0.6.9): the one failover sequence behind both the
     * a2a_route tool (agent face) and the quick-dispatch control route (host
     * face, no agent). Gates — agent-less audit, join gate, team-scoped
     * routing — then caller-label resolution, local dispatch, the canvas
     * remote-member seam, and the directory walk. Faces differ only in who
     * the caller is; the delivery semantics stay identical by construction.
     * The host face (agent === undefined) rides the bare node team as its
     * caller label — the "能发即能收" invariant: whatever it addresses can
     * answer it with one route.
     */
    const knownCanvasOwners = () => canvasOwners(canvasStore.list().map(name => ({ name, team: canvasTeamOf(name), members: canvasStore.membersOf(name) })), ownCardUrl, [...cardCache.entries()].flatMap(([url, entry]) => entry.card === undefined ? [] : [{ url, card: entry.card }]), encodePublicKey(createPublicKey(nodePrivateKey)));
    const diagnoseCanvas = async (team, reason, caller) => {
        const split = splitCanvasOwner(team);
        if (!/^.+\/canvas\/[^/]+$/.test(split.team))
            return reason;
        try {
            await listDirectoryTeams(false, true);
        }
        catch (error) {
            return reason + ' — canvas discovery unavailable: ' + String(error);
        }
        const resolve = localHandleResolver();
        const localId = caller === undefined ? undefined : resolve(caller);
        const owners = knownCanvasOwners().filter(row => !ownerTeamScope || (caller !== undefined && cliDeposits.get(caller) !== undefined) || (row.local ? localId !== undefined && row.members.some(ref => ref === localId || resolve(ref) === localId) : (row.scopeMembers ?? row.members).some(ref => { const id = resolve(ref); return id !== undefined && joinedSessions.has(id); })));
        const missing = [];
        if (caller !== undefined && cliDeposits.get(caller) !== undefined) {
            if (!config.forwardDirect)
                missing.push('home forwardDirect is off');
            if (config.isolated)
                missing.push('home is isolated');
            const scope = ownerTeamScope ? await outboundScope(senderScopeRecords, caller, caller, split.team) : { ok: true };
            if (!scope.ok)
                missing.push('sender scope: ' + scope.error);
            for (const owner of owners.filter(row => row.team === split.team && !row.local && (split.owner === undefined || splitCanvasOwner(row.id ?? '').owner === split.owner))) {
                if (!owner.members.includes(caller))
                    missing.push(owner.owner + ': caller is not an advertised canvas member');
                // #282 S3: no per-member link here; the owner's signed canvas is the return path.
                if (owner.members.every(member => member === caller))
                    missing.push(owner.owner + ': the canvas lists no receiving member besides the caller');
            }
        }
        return canvasFailure(team, owners, reason) + (missing.length === 0 ? '' : ' — missing prerequisites: ' + missing.join('; '));
    };
    const forwardDirect = createDirectForward({
        births: forwardingBirths,
        enabled: () => config.forwardDirect === true, isolated: () => config.isolated, deposited: handle => cliDeposits.get(handle) !== undefined,
        scope: (handle, team) => ownerTeamScope ? forwardScope(cardAuthorizedSend, () => outboundScope(senderScopeRecords, handle, handle, team), handle, team) : Promise.resolve({ ok: true }),
        scopeHint: config.forwardDirectScopeHint,
        candidates: async (team, failures, caller) => { const fetch = memoizedCardFetch(); return { urls: await directoryPeerCandidates(fetch, team, failures, { id: caller, handle: caller }), card: fetch }; },
        locate: team => locateTeam(team, resolutionPeers(), [...cardCache.entries()].map(([url, entry]) => ({ url, card: entry.card }))),
        dispatch: (url, request, guard) => dispatchPeerCandidate(url, request.team, request.message, request.contextId, new AbortController().signal, request.caller, request.noWait, request.taskId, request.caller, guard),
        ledger: taskLedger, said: saidFar, activity: (team, peer, ok) => recordActivity('fwd', team, peer, ok),
        audit: (via, taskId, team, kind) => { logger.info(`a2a: allowed the ${kind} receipt of admitted task ${taskId.slice(0, 80)} to ${team} to skip team-scope (via=${via})`); recordActivity('fwd', team, `via=${via}:${kind}`, true); },
        bypassRefused: (taskId, team, kind, reason) => { logger.warn(`a2a: the ${kind} receipt of admitted task ${taskId.slice(0, 80)} to ${team} is judged by team-scope: ${reason}`); recordActivity('fwd', team, `via=receipt-of-admitted:${kind}:over-limit`, false); },
        receiptBypassLimits: () => receiptBypassLimitsFrom(config.receiptBypassProgressMax, config.receiptBypassProgressIntervalMs, config.receiptBypassAttentionMax),
    });
    /**
     * Owner ruling 2026-11-12 (superagent outbound, O4): a superagent team's own A2A identity sits in no canvas team, so it
     * declares no scope of its own; an approved outbound card is its scope — for that card's exact address, while the host
     * sends it. Signature, deposit and the receiving host's admission still apply.
     */
    function cardAuthorizedSend(handle, team) {
        // superagent-root-team S5: a root's registered child teams are its standing sender scope (R2), like an approved card's
        // address; a child's admitted roots are its own, for the receipts and questions that answer them.
        return superagentTeams?.all().some(host => host.a2aAddress === handle && (host.outboundAuthorizes(team) || host.childAuthorizes(team) || host.admittedRoots().includes(team))) === true;
    }
    const senderScopeRecords = {
        zone: config.team, id8,
        canvasNames: () => canvasStore.list(), canvasMembers: name => canvasStore.membersOf(name), canvasTeam: canvasTeamOf,
        // A local member sits by its session id: map it to its handle too, as inbound admission does (sameZoneAdmission matches
        // either shape), so two canvas teammates on this host can route to each other's handle.
        memberHandle: ref => splitQualifiedMember(ref)?.handle ?? (ref.includes('/') ? ref : `${config.team}/${id8(ref)}`),
        peerOrgs: function* () { for (const hit of cardCache.values())
            if (hit.card?.canvasOrg)
                yield hit.card.canvasOrg.map(row => ({ ...row, members: row.members.map(ref => splitQualifiedMember(ref) && localHandleResolver()(ref) !== undefined ? splitQualifiedMember(ref).handle : ref) })); },
        warmPeers: () => mapBounded(resolutionPeers(), SWEEP_CONCURRENCY, cachedCardFetch),
    };
    function localSessionReceiptNote(args, agent) {
        if (agent === undefined || args === null || typeof args !== 'object')
            return undefined;
        const { team, message, handoff_task_id } = args;
        if (typeof team !== 'string' || typeof message !== 'string' || (typeof handoff_task_id === 'string' && handoff_task_id.trim() !== ''))
            return undefined;
        const receipt = parseReceipt(message);
        const row = receipt === null ? undefined : taskLedger.find(receipt.taskId);
        if (row?.direction !== 'outbound' || row.sender?.kind !== 'session')
            return undefined;
        const targetId = localHandleResolver(false, false, true)(team.trim());
        if (targetId === undefined || targetId === String(agent.id) || row.sender.id !== `${config.team}/${id8(targetId)}`)
            return undefined;
        if (deliverableNode(targetId) === undefined && !asleepNow(targetId))
            return undefined;
        const callerId = String(agent.id);
        const host = superagentTeams?.ofSession(callerId);
        if (host?.toolRoleOf(callerId) !== 'member')
            return undefined;
        const holder = activeDelegationHolder(row);
        const isHolder = holder.holder === sessionTeamOf(agent) && (holder.sessionId === undefined || holder.sessionId === callerId);
        // The task that the requester sent to this holder or team already establishes the reply direction.
        // This proof is only for a note. It never grants settlement authority or opens a new route.
        const canvas = host.settings.canvas;
        const originalReturn = row.peer === 'local' && (isHolder || (canvas !== undefined && row.team === canvasTeamOf(canvas)));
        return { team: row.sender.id, targetId, originalReturn };
    }
    async function routeTrunk(args, agent, signal, hostCaller) {
        // Fix ③ (S4 audit): host-side calls carry no agent identity — every one
        // lands in the team audit ring, and the owner can flip the gate from
        // 'audit' to 'refuse' (config gateAgentLessCalls) when the operator
        // face should not be a routing principal at all.
        if (agent === undefined) {
            recordTeamAudit('agent-less', String(args.team ?? ''), 'host', true, config.gateAgentLessCalls === 'refuse' ? 'refused by gateAgentLessCalls' : 'audited (default)');
            if (config.gateAgentLessCalls === 'refuse') {
                return {
                    ok: false,
                    code: 'agent-less-refused',
                    error: 'gateAgentLessCalls=refuse: host-side (agent-less) routing is disabled by configuration — route from a joined session instead',
                    next: hostControlRouteRefusalNext('agent-less-refused'),
                };
            }
        }
        // The caller identity travels as a routable team (the calling session's
        // node team when it has joined, else the node label), so the receiver
        // can answer with one a2a_route instead of an unroutable display label.
        a2aJoinGateRefusal(agent === undefined ? undefined : { agent });
        // #282 S2: an owner-qualified canvas id. Our own fingerprint is our canvas; a foreign one never
        // lands on a same-named local canvas, and the directory walk keeps only that owner.
        const requestedReceiptTarget = String(args.team ?? '').trim();
        const requestedMember = splitQualifiedMember(requestedReceiptTarget);
        if (requestedMember && localHandleResolver()(String(args.team).trim()) !== undefined)
            args = { ...args, team: requestedMember.handle };
        const ownerQualified = splitCanvasOwner(String(args.team ?? '').trim());
        const diagnosticTeam = ownerQualified.owner !== undefined ? `${ownerQualified.team}@${ownerQualified.owner}` : String(args.team ?? '').trim();
        const foreignOwner = ownerQualified.owner !== undefined && ownerQualified.owner !== ownCanvasFingerprint ? ownerQualified.owner : undefined;
        if (ownerQualified.owner !== undefined)
            args = { ...args, team: ownerQualified.team };
        // A receipt may use only its own frozen return lane; local answer state is not delivery proof.
        const answer = parseReceipt(args.message);
        // #125 S7: carry an off-chain local receipt as a note without touching the settlement ledger.
        const note = localSessionReceiptNote(args, agent);
        if (note !== undefined && agent !== undefined) {
            const callerId = String(agent.id);
            const callerTeam = sessionTeamOf(agent);
            if (signal.aborted)
                return localRoute({ ok: false, code: -32000, error: 'receipt note delivery aborted', next: 'Retry sending the receipt note once the turn is active, or record the outcome in the original conversation.' });
            const text = args.message.split(/\r?\n/).map(line => '> ' + line).join('\n');
            const relay = superagentTeams?.ofSession(callerId)?.relaySessionReceipt(callerId, note.team, text);
            if (relay?.ok === true) {
                recordActivity('out', note.team, callerTeam, true);
                return localRoute({ ok: true, receipt: 'router-note', settled: false, team: note.team, reply: 'Receipt handed to the team router. The original task stays owed until its authorized receipt channel answers.' });
            }
            if (relay?.code === 'router-acceptance-unknown') {
                return localRoute({
                    ok: false, code: -32000, acceptance: 'unknown', settled: false, team: note.team, error: relay.error, note: text,
                    next: 'Keep this outcome and check with the team router using the original task id. Do not resend until acceptance is resolved.',
                });
            }
            const reason = relay?.error ?? 'the sending session has no team router';
            const refusal = superagentRefusalText(undefined, note.team) ?? (note.originalReturn ? undefined : joinedFaceAdmissionRefusal(callerTeam, note.team));
            if (refusal !== undefined)
                return localRoute({ ok: false, code: -32000, settled: false, error: reason + '; note delivery refused: ' + refusal, note: text, next: 'Keep the outcome as a non-settling note in the original conversation.' });
            await awaken(note.targetId);
            try {
                followupRelay(deliverableNode(note.targetId), '[A2A note] From ' + callerTeam + '. Formal receipt not settled because ' + reason + '.\n' + text, callerTeam, callerId, undefined, undefined, false);
            }
            catch {
                return localRoute({ ok: false, code: -32000, settled: false, error: reason + '; note delivery was not confirmed', note: text, next: 'Keep the outcome as a non-settling note in the original conversation.' });
            }
            recordActivity('out', note.team, callerTeam, true);
            return localRoute({ ok: true, receipt: 'note', settled: false, team: note.team, reply: 'Delivered as a non-settling note because ' + reason + '. The original task stays owed.' });
        }
        {
            const refusal = superagentRouterRefusal(agent === undefined ? undefined : String(agent.id), String(args.team ?? '').trim());
            if (refusal !== undefined) {
                recordActivity('out', String(args.team ?? ''), agent !== undefined ? sessionTeamOf(agent) : 'local', false);
                return { ok: false, error: refusal, code: -32000, next: 'Use the team\'s superagent tools (e.g. a2a_ticket_report / superagent_route / a2a_outbound_request) or address the team\'s A2A mailbox instead of routing directly to an internal seat.' };
            }
        }
        // Self-route guard for sync, async, and handoff_task_id: when the calling session and resolved
        // local target session are the same, refuse immediately (zero delivery, zero ledger debt, zero
        // auto-receipt) and point the caller to the real receipt target. Bare process-face handling stays below.
        if (agent !== undefined && foreignOwner === undefined) {
            const selfTeam = String(args.team ?? '').trim();
            const resolvedSelf = resolveAgentForTeam(selfTeam);
            const isSelfTarget = resolvedSelf !== undefined
                ? String(resolvedSelf.id) === String(agent.id)
                : localHandleResolver(false, false, true)(selfTeam) === String(agent.id);
            if (isSelfTarget) {
                recordActivity('out', selfTeam, sessionTeamOf(agent), false);
                return localRoute(selfRouteRefusal(selfTeam, agent, args.message));
            }
        }
        if (answer !== null && taskLedger.archive().some(row => row.taskId === answer.taskId && row.endedBy === 'receipt'))
            return { ok: false, error: 'original task already settled; no duplicate receipt sent', code: -32000, receipt: 'none', peer_content: false, next: 'Do not resend the receipt; check `a2a_tasks` to confirm the settled task record.' };
        const receiptRow = answer === null ? undefined : taskLedger.find(answer.taskId);
        const receiptActive = receiptRow === undefined ? undefined : activeDelegationHolder(receiptRow);
        const retainedTarget = receiptRow?.auth?.receipt_target ?? receiptRow?.sender?.id ?? (receiptRow?.peer.startsWith('local:') ? receiptRow.peer.slice(6) : undefined);
        const originalReceiver = agent !== undefined && receiptRow?.status === 'pending' && (receiptRow.direction === 'inbound' || receiptRow.peer === 'local') && receiptActive !== undefined && receiptActive.holder === sessionTeamOf(agent) && (receiptActive.sessionId === undefined || receiptActive.sessionId === String(agent.id));
        // The answer to work a person sent from a page, by who holds that work: late, after it was taken back, or in between, the page shows it.
        const me = agent === undefined ? undefined : sessionTeamOf(agent), asked = answer === null ? undefined : rowOf(answer.taskId);
        const booked = asked === undefined ? sidebarSends.find(requestedReceiptTarget, args.message) : undefined, holder = asked === undefined ? booked && holderOf(booked) : activeDelegationHolder(asked).holder;
        if (me !== undefined && answer !== null && (holder === me ? toPage(requestedReceiptTarget, args.message, me) : booked !== undefined && sidebarSends.take(requestedReceiptTarget, args.message, me, false))) {
            return localRoute({ ok: true, team: requestedReceiptTarget, reply: 'the answer is on the page the work was sent from', task_id: answer.taskId, context_id: asked?.contextId ?? '', task_status: 'TASK_STATE_COMPLETED', receipt: 'none' });
        }
        if (originalReceiver && answer !== null && !holdsRow(answer.envelope) && retainedTarget === requestedReceiptTarget) {
            return sendAuthoredReceipt(agent, receiptRow, requestedReceiptTarget, args.message);
        }
        // An answer to another host's work goes back the way that work came. After a day, when the row is a dead letter, a session is
        // looked up like any other; a host's own name still has this way alone.
        const ownReceipt = agent !== undefined && receiptRow?.direction === 'inbound' && (receiptRow.status === 'pending' || !args.team.includes('/')) && receiptRow.receiptExpected !== false && receiptRow.auth?.receipt_target === args.team && receiptActive !== undefined && receiptActive.holder === sessionTeamOf(agent) && (receiptActive.sessionId === undefined || receiptActive.sessionId === String(agent.id));
        if (ownReceipt && receiptRow.auth?.proof === 'origin-claim' && receiptRow.auth.claim !== undefined) {
            const birthHome = receiptRow.auth.carrier_url ?? receiptRow.auth.claim.origin;
            const home = CLI_HANDLE_RE.test(args.team) ? canvasStore.cliHomeOf(args.team) ?? birthHome : birthHome;
            if (originOf(home) !== originOf(birthHome))
                return { ok: false, error: 'receipt return home no longer matches the task birth', code: -32000, receipt: 'none', next: 'Confirm the requester\'s registered home URL (`a2a_teams` / `a2a_tasks`) and have the owner reconcile the moved CLI deposit before resending.' };
            const result = await dispatchPeerCandidate(home, args.team, args.message, args.context_id, signal, sessionTeamOf(agent), true);
            if (result.ok && result.settlementRefused !== true && !settleOwnInbound(args.message, args.team, { caller: sessionTeamOf(agent), proof: 'in-process', ingress: 'local' }))
                return { ok: false, error: 'receipt reached the peer but local settlement commit failed; task remains owed', code: -32000, receipt: 'none', next: 'Check local ledger / disk health (`a2a_tasks` and host logs) and reconcile this task before retrying.' };
            return result;
        }
        // Owner ruling: the bare host name (the process face) keeps its exemption on the admission layer, for what the host
        // itself sends and is answered, but a session must not address it: the machine's own mailbox is no member, and a
        // route there would be a hop outside every group. A session's answer to work that came from a host itself left just above.
        if (agent !== undefined && requestedReceiptTarget === config.team) {
            return localRoute({
                ok: false,
                error: `the process face "${config.team}" is the host's own mailbox — model tools must target a member face. Route to a session team handle ("${config.team}/<id8>" from a2a_teams) or a canvas team; receipts and quick dispatch reach the host face on their own paths.`,
                code: -32000,
                next: `call a2a_teams and route to a member handle ("${config.team}/<id8>") or canvas team instead of "${config.team}"; work that "${config.team}" sent you is answered, or asked about, with its receipt: "[A2A receipt] task <id> …"`,
            });
        }
        // #125 P2a: explicit same-host canvas task handoff from the current active holder to a current member of the same canvas.
        const handoffTaskId = typeof args.handoff_task_id === 'string' ? args.handoff_task_id.trim() : '';
        if (handoffTaskId !== '') {
            if (agent === undefined) {
                return localRoute({ ok: false, code: 'not-current-holder', error: 'explicit task handoff requires a joined session context', next: 'Invoke `a2a_route` with `handoff_task_id` from the joined session that currently holds the task.' });
            }
            if (answer !== null) {
                return localRoute({ ok: false, code: 'invalid-delegation', error: 'handoff_task_id cannot be combined with a [A2A receipt] message', next: 'Either omit `handoff_task_id` to send a receipt to the original requester, or send a non-receipt handoff message to a canvas teammate.' });
            }
            const handoffRow = taskLedger.find(handoffTaskId);
            const handoffTarget = String(args.team ?? '').trim();
            const handoffCanvas = handoffRow === undefined ? undefined : parseCanvasTeamName(handoffRow.team);
            const resolveLocal = localHandleResolver();
            const isArchived = archivedSessionFilter();
            const localCanvasMembers = [];
            const remoteCanvasMembers = [];
            if (handoffCanvas !== undefined && canvasStore.hasTeam(handoffCanvas)) {
                for (const ref of canvasStore.membersOf(handoffCanvas)) {
                    if (!ref.includes('/')) {
                        if (isArchived?.(ref) !== true)
                            localCanvasMembers.push(`${config.team}/${id8(ref)}`);
                    }
                    else {
                        const localId = resolveLocal(ref);
                        if (localId !== undefined) {
                            localCanvasMembers.push(splitQualifiedMember(ref)?.handle ?? ref);
                        }
                        else if (cliDeposits.get(ref) !== undefined) {
                            localCanvasMembers.push(ref);
                        }
                        else {
                            remoteCanvasMembers.push(splitQualifiedMember(ref)?.handle ?? ref);
                        }
                    }
                }
            }
            const fromHandle = sessionTeamOf(agent);
            const fromSessionId = String(agent.id);
            const targetAgent = resolveAgentForTeam(handoffTarget);
            const targetSessionId = targetAgent !== undefined ? String(targetAgent.id) : resolveLocal(handoffTarget);
            const isForeignQualifiedMember = requestedMember !== undefined && resolveLocal(requestedReceiptTarget) === undefined;
            const isRemoteTarget = foreignOwner !== undefined || isForeignQualifiedMember || (remoteCanvasMembers.includes(handoffTarget) && !localCanvasMembers.includes(handoffTarget));
            const delegationInput = {
                from: fromHandle,
                fromSessionId,
                to: isForeignQualifiedMember ? requestedMember.handle : handoffTarget,
                ...(targetSessionId !== undefined ? { toSessionId: targetSessionId } : {}),
            };
            if (isRemoteTarget) {
                const allCanvasMembers = [...new Set([...localCanvasMembers, ...remoteCanvasMembers])];
                const precheck = validateLocalDelegation(handoffRow, delegationInput, allCanvasMembers, Date.now());
                if (!precheck.ok)
                    return localRoute({ ok: false, code: precheck.code, error: precheck.error, next: 'Inspect `a2a_tasks` and `a2a_teams` to verify you hold this pending canvas task and the target is a current member of the same canvas.' });
                if (handoffRow?.direction === 'inbound') {
                    return localRoute({ ok: false, code: 'cross-host-handoff-unsupported', error: 'cross-host handoff from an inbound remote task is not supported in 2-host P2b', next: 'Hand off only to a local member of this host\'s canvas, or complete/report the task back to the original requester.' });
                }
                const targetHandle = delegationInput.to;
                const targetForWalk = isForeignQualifiedMember ? requestedReceiptTarget : targetHandle;
                const fetchCard = memoizedCardFetch();
                const failures = [];
                const candidateUrls = await directoryPeerCandidates(fetchCard, targetForWalk, failures, { id: fromSessionId, handle: fromHandle });
                const matchingCanvasRef = handoffCanvas !== undefined && canvasStore.hasTeam(handoffCanvas)
                    ? canvasStore.membersOf(handoffCanvas).find(ref => (splitQualifiedMember(ref)?.handle ?? ref) === targetHandle)
                    : undefined;
                const pinnedOwnerKey = matchingCanvasRef !== undefined ? canvasStore.ownerKeyOf(matchingCanvasRef) : undefined;
                let selected;
                for (const candidateUrl of candidateUrls) {
                    const card = await fetchCard(candidateUrl);
                    if (card === undefined || typeof card.publicKey !== 'string' || card.publicKey === '' || typeof card.session !== 'string' || card.session === '')
                        continue;
                    if (pinnedOwnerKey !== undefined && card.publicKey !== pinnedOwnerKey)
                        continue;
                    const caps = card.capabilities;
                    if (caps?.taskHandoff !== true)
                        continue;
                    selected = { url: candidateUrl, card };
                    break;
                }
                if (selected === undefined) {
                    return localRoute({
                        ok: false,
                        code: 'cross-host-handoff-unsupported',
                        error: `cross-host handoff to "${handoffTarget}" refused: no verified peer advertising taskHandoff capability matches this target${failures.length > 0 ? ` (${failures.join('; ')})` : ''}`,
                        next: 'Run `a2a_probe` / `a2a_teams` to pick a reachable teammate whose host advertises `taskHandoff`, or hand off to a local canvas member instead.',
                    });
                }
                const previousHops = handoffRow?.delegations?.length ?? 0;
                const delegated = taskLedger.delegateTaskCrossHost(handoffTaskId, {
                    from: fromHandle,
                    fromSessionId,
                    to: targetHandle,
                    toPeerKey: selected.card.publicKey,
                    toPeerHost: selected.card.session,
                }, allCanvasMembers);
                if (!delegated.ok) {
                    return localRoute({ ok: false, code: delegated.code, error: delegated.error, next: 'Check `a2a_tasks` to confirm the task is still pending in your hold and retry only with a valid canvas member.' });
                }
                if (signal?.aborted) {
                    taskLedger.rollbackDelegation(handoffTaskId, previousHops + 1);
                    return localRoute({ ok: false, error: 'route aborted before cross-host handoff delivery', code: -32000, next: 'The delegation was rolled back; retry `a2a_route` with `handoff_task_id` once the turn is active.' });
                }
                const handoffCallback = handoffRow?.auth?.receipt_target
                    ?? handoffRow?.sender?.id
                    ?? fromHandle;
                const wireHandoff = {
                    task_id: handoffTaskId,
                    canvas: handoffRow.team,
                    delivered_to: handoffRow.deliveredTo,
                    receipt_target: handoffCallback,
                    ...(ownCardUrl !== '' ? { receipt_origin: originOf(ownCardUrl) } : {}),
                    delegations: delegated.delegations,
                };
                handedBy.set(handoffTaskId, fromHandle);
                const result = await dispatchPeerCandidate(selected.url, targetHandle, args.message, args.context_id ?? handoffRow?.contextId, signal, fromHandle, true, handoffTaskId, handoffCallback, undefined, wireHandoff);
                handedBy.delete(handoffTaskId);
                if (!result.ok) {
                    if (result.acceptance !== 'unknown' && result.code !== -32005) {
                        taskLedger.rollbackDelegation(handoffTaskId, previousHops + 1);
                    }
                    return {
                        ...result,
                        ...(result.handoffCode !== undefined ? { code: result.handoffCode } : {}),
                    };
                }
                if (result.handoffAccepted !== true) {
                    taskLedger.rollbackDelegation(handoffTaskId, previousHops + 1);
                    return localRoute({
                        ok: false,
                        code: 'cross-host-handoff-unsupported',
                        error: `cross-host handoff to "${targetHandle}" was not confirmed with handoff_accepted by peer`,
                        next: 'The delegation was rolled back; keep handling the task locally or pick a peer running a handoff-capable version.',
                    });
                }
                return {
                    ...result,
                    task_id: handoffTaskId,
                    delegated: true,
                    cross_host: true,
                    delegation: delegated.delegation,
                    delegations: delegated.delegations,
                };
            }
            const previousHops = handoffRow?.delegations?.length ?? 0;
            const delegated = taskLedger.delegateTask(handoffTaskId, delegationInput, localCanvasMembers);
            if (!delegated.ok) {
                return localRoute({ ok: false, code: delegated.code, error: delegated.error, next: 'Check `a2a_tasks` and `a2a_teams` to verify you hold this pending canvas task and target a current local member.' });
            }
            if (signal?.aborted) {
                taskLedger.rollbackDelegation(handoffTaskId, previousHops + 1);
                return localRoute({ ok: false, error: 'route aborted before handoff delivery', code: -32000, next: 'The delegation was rolled back; retry `a2a_route` with `handoff_task_id` once the turn is active.' });
            }
            const handoffCallback = handoffRow?.auth?.receipt_target
                ?? handoffRow?.sender?.id
                ?? (handoffRow?.peer.startsWith('local:') ? handoffRow.peer.slice(6) : undefined)
                ?? fromHandle;
            const handoffDeliveryId = `handoff-${handoffTaskId}-${String(delegated.delegations.length)}-${Math.random().toString(16).slice(2, 8)}`;
            // #1374 review: explicit handoff ALWAYS delivers via the async path so the delegated receiver
            // gets the original caller's receiptHint + armReceiptAutosend and settles directly back to the caller.
            handedBy.set(handoffTaskId, fromHandle);
            const outcome = await dispatchLocalCandidate(handoffTarget, args.message, fromHandle, args.context_id ?? handoffRow?.contextId, signal, true, handoffTaskId, handoffCallback, fromSessionId, handoffDeliveryId);
            handedBy.delete(handoffTaskId);
            localBirths.delete(handoffTaskId);
            if (outcome === undefined) {
                taskLedger.rollbackDelegation(handoffTaskId, previousHops + 1);
                return localRoute({ ok: false, code: 'cross-host-handoff-unsupported', error: `handoff target "${handoffTarget}" is not reachable locally on this host`, next: 'Check `a2a_teams` for a live local member of this canvas (or pass a remote member handle for cross-host handoff).' });
            }
            if (!outcome.ok) {
                if (outcome.acceptance !== 'unknown')
                    taskLedger.rollbackDelegation(handoffTaskId, previousHops + 1);
                return localRoute(outcome);
            }
            return localRoute({
                ...outcome,
                task_id: handoffTaskId,
                delegated: true,
                delegation: delegated.delegation,
                delegations: delegated.delegations,
            });
        }
        // S3 (team-scoped routing, phase-2 default ON per the 2026-09-01 owner
        // ruling; set false to restore the open outbound seam): a session
        // caller must have declared membership in the target team before it
        // may address it, and a caller with no teams at all has no network —
        // a teamless node is, by the same ruling, an unjoined one. Host-side
        // calls (no agent)
        // and the initiator face stay exempt, like the join gate; discovery
        // (a2a_teams) stays open so a teamless node can still see what to join.
        let scopedCanvasCaller;
        if (ownerTeamScope && agent !== undefined) {
            const scopeCaller = String(agent.id);
            let initiator = false;
            try {
                initiator = ctx.get('agents')?.requireInitiator() === agent;
            }
            catch { /* no initiator in this fiber */ }
            // Design v5 (Q1): the bound team canvas takes requests from any session of this host; the team's Policy decides
            // whether it works on them, so team scope does not gate the route.
            if (!initiator && teamMailboxOf(String(args.team ?? '')) === undefined) {
                const callerHandle = `${config.team}/${id8(scopeCaller)}`;
                scopedCanvasCaller = { id: scopeCaller, handle: callerHandle };
                const scope = await outboundScope(senderScopeRecords, scopeCaller, callerHandle, String(args.team ?? '').trim());
                if (!scope.ok)
                    return localRoute({ ...scope, error: await diagnoseCanvas(diagnosticTeam, scope.error, callerHandle) });
            }
        }
        let callerSession = resolveCallerLabel({
            joined: agent !== undefined && sessionNodes.has(String(agent.id)),
            initiatorFace: agent !== undefined && exemptInitiatorFace(agent),
            nodeTeam: config.team,
            joinedTeam: agent === undefined ? undefined : sessionTeamOf(agent),
            sessionLabel: agent === undefined ? undefined : sessionLabelOf(agent),
        });
        // The workbench's dispatch face says whose name its work goes under (pageFaceFor).
        // Agent-less TOOL calls keep the legacy fallback (the node session label) — apply.spec pins it.
        if (agent === undefined && hostCaller !== undefined)
            callerSession = hostCaller;
        // P2 receipt-callback: the caller's routable address rides the wire so
        // a peer routes its receipt to THIS session's node team (not to
        // wherever its caller-label heuristics land). The bare node team is
        // team-name routable on the target even though it lacks the /hash
        // suffix the regex demands — accepted explicitly here.
        let callbackAddress = routableCallerLabel(callerSession) || callerSession === config.team
            ? callerSession
            : undefined;
        // #114 S3: the outbound row records who really sent it instead of
        // every row reading as "home". A session is always its own node team
        // (<zone>/<id8>) — joined or not, initiator or not — so one seat keeps
        // one bucket; one that has not joined goes out under the host's own name
        // and is answered there. An agent-less call is the host process itself.
        // The name it went out under is kept apart as `face`, so a human's
        // workbench gesture never lands in that session's seat.
        let sender = agent !== undefined
            ? { kind: 'session', id: sessionTeamOf(agent), ...(callerSession === config.team ? { face: callerSession } : {}) }
            : { kind: 'host', id: session, ...(callerSession !== undefined && callerSession !== session ? { face: callerSession } : {}) };
        const fetch = memoizedCardFetch();
        // The task id is born at the caller (idempotency key semantics): both
        // dispatchers carry the one id, the peer request echoes it, and the
        // steered receipt header names it — so "[A2A receipt] task <id>" from
        // the target correlates with the route's own result verbatim.
        const taskId = `direct-${Math.random().toString(16).slice(2, 10)}`, begun = Date.now();
        /** The row of what was sent; what the page sent is in the page's book too, so that its answer comes there. */
        const track = (peer, result, birth) => {
            trackOwedTask(taskId, args.team, peer, result, callbackAddress, briefOf(args.message), sender, birth);
            if (peer === 'local' && result.ok && result.replyFinal === true && result.task_status === 'TASK_STATE_COMPLETED')
                answeredAtOnce(taskId, result.reply);
            const owed = taskLedger.find(taskId) !== undefined;
            if (hostCaller !== undefined && callbackAddress !== undefined && (owed || result.receipt === 'mailbox'))
                sidebarSends.register({ taskId, session: '', sender: callbackAddress, address: requestedReceiptTarget, to: birth?.deliveredTo, text: args.message, owed });
        };
        const routedReceipt = parseReceipt(args.message) !== null;
        if (!routedReceipt && !taskLedger.receiptCapacityAvailable())
            return localRoute({ ok: false, error: taskLedger.receiptCapacityRefusal('nothing delivered'), code: WIRE_ERROR_QUEUE_FULL, next: QUEUE_FULL_NEXT });
        let retainDispatch = false;
        if (!routedReceipt)
            try {
                taskLedger.reserveDispatch(taskId, peerPayloadFingerprint({ caller: callerSession ?? session, message: JSON.stringify([args.message, args.context_id ?? '', callbackAddress ?? '']), noWait: args.async === true, team: args.team }));
            }
            catch {
                return localRoute({ ok: false, error: 'original dispatch could not reserve durable ledger capacity; nothing delivered', code: WIRE_ERROR_QUEUE_FULL, next: 'Check host disk / ledger health and `a2a_status` delivery capacity before retrying.' });
            }
        try {
            // Candidate order: this host's own teams first (an in-process steer —
            // cheapest possible and immune to nested-signal aborts), then direct
            // publishers, then zone delegations, deduplicated by URL.
            const failures = [];
            // #713 A2: candidates refused for their host's full correspondence window (a fact about each such host, not the network).
            const capacityRefusals = [];
            let capacityCounted = 0;
            if (signal?.aborted)
                return localRoute({ ok: false, error: 'route aborted before dispatch', code: -32000, next: 'Nothing was delivered; retry `a2a_route` once the turn is active.' });
            const outcome = foreignOwner !== undefined ? undefined : await dispatchLocalCandidate(args.team, args.message, callerSession, args.context_id, signal, args.async === true, taskId, callbackAddress, agent === undefined ? undefined : String(agent.id));
            const localBirth = localBirths.get(taskId);
            localBirths.delete(taskId);
            if (outcome !== undefined) {
                if (outcome.ok) {
                    // gh#141: a receipt owes no receipt — booking it would strand a row nothing settles.
                    if (!routedReceipt)
                        track('local', outcome, localBirth);
                    // gh#198: host-built delivery notes, or a reply from a clean local session (the one that took the message), are this host's alone.
                    return ((outcome.bridge === undefined && (outcome.task_status === 'TASK_STATE_DELIVERED' || outcome.task_status === 'TASK_STATE_ABORTED_WAIT' || (id => id !== undefined && nodeTaint.of(id) === '')(wentInto(taskId)))) ? localRoute(outcome) : outcome);
                }
                if (outcome.acceptance === 'unknown') {
                    retainDispatch = true;
                    return localRoute(outcome);
                }
                if (outcome.refusal)
                    capacityRefusals.push(outcome.refusal);
                failures.push(`local: ${outcome.error}`);
            }
            // What the host itself sent and nobody here took goes to a member on another host under a session that is answered there.
            if (agent === undefined && hostCaller === config.team) {
                callerSession = callbackAddress = pageFaceFor(args.team, true);
                sender = { kind: 'host', id: session, face: callerSession };
            }
            // Failover seam for canvas teams: after the local tiers miss, the
            // canvas team's remote members (zone-qualified team handles) are dialed
            // in member order — the same priority rule the local live/cold tiers
            // follow. Each remote handle is a routable team name on its own host,
            // so the directory walk runs per target and the candidate pool is the
            // union in member order. Non-canvas teams keep the single-walk shape
            // unchanged. The ledger stays keyed to the canvas team the caller
            // named; the peer request carries the member handle it must resolve.
            const canvasName = foreignOwner !== undefined ? undefined : parseCanvasTeamName(args.team);
            // gh#131: one of this host's own handles is a local member, never a directory target.
            const remoteTargets = canvasName !== undefined ? ((resolve) => canvasStore.remoteMembersOf(canvasName).filter(ref => resolve(ref) === undefined && (memberProvenance(ref, canvasStore.ownerKeyOf(ref), encodePublicKey(createPublicKey(nodePrivateKey))) !== 'conflict')))(localHandleResolver()) : [];
            const targets = remoteTargets.length > 0 ? [...remoteTargets] : [args.team];
            if (outcome !== undefined) {
                // Refused here for a reason of its own, above: that is the one to read.
            }
            else if (remoteTargets.length > 0) {
                failures.push(`local: canvas team "${args.team}" has no live or wakeable local member`);
            }
            else if (canvasName !== undefined && canvasStore.hasTeam(canvasName)) {
                // Issue #41: no remote members and no usable local tier — the only
                // remaining candidate shape is the initiator itself, and routing
                // there would loop. Name it instead of letting the directory walk
                // report an unrelated miss.
                failures.push(`local: canvas team "${args.team}" has no live or wakeable member besides the initiating session — routing there would loop`);
            }
            const candidatePool = [];
            for (const target of targets) {
                for (const candidate of await directoryPeerCandidates(fetch, ownerQualified.owner !== undefined && target === args.team ? `${target}@${ownerQualified.owner}` : target, failures, scopedCanvasCaller)) {
                    candidatePool.push({ candidate, target: splitQualifiedMember(target)?.handle ?? target });
                }
            }
            // Failover: try every candidate in order — an offline path falls back
            // to the next alternate without a caller-visible error; only
            // exhaustion surfaces, with each candidate's reason.
            for (const { candidate, target } of candidatePool) {
                // Capability gate: wait:false only dials peers whose signed card
                // declares async — against a pre-0.5.2 peer the flag would silently
                // degrade into a minutes-long blocking hold (an async intent must
                // never turn into a surprise wait). The memo keeps the card fetch
                // free after the directory walk.
                let peerAsync = false;
                if (args.async === true) {
                    const card = await fetch(candidate);
                    const caps = card?.capabilities;
                    peerAsync = card !== undefined && caps?.async === true;
                }
                const result = await dispatchPeerCandidate(candidate, target, args.message, args.context_id, signal, callerSession, peerAsync, taskId, callbackAddress);
                const bornThere = async () => {
                    const birth = { ...await peerBirth(fetch, candidate, target === args.team ? undefined : target), ...(result.ok && result.relay !== undefined ? { ...relayPair(result.relay.grantId, result.relay.targetPairId), peerKey: result.relay.peerKey } : {}) };
                    // To the owner of a team elsewhere: that team hears it there.
                    if (foreignOwner === undefined)
                        saidFar({ task: taskId, at: begun, from: sender.id, team: args.team, to: birth.deliveredTo ?? args.team, text: args.message, peer: candidate, birth }, result);
                    return birth;
                };
                if (!result.ok && (result.acceptance === 'unknown' || result.code === -32005)) {
                    retainDispatch = true;
                    if (!routedReceipt && result.acceptance !== 'unknown')
                        await bornThere();
                    return result;
                }
                if (result.ok || signal.aborted) {
                    // A receipt the creditor refused (its enforce verdict) pays nothing here either (review of PR #149 P2-2).
                    if (result.ok && routedReceipt) {
                        if (result.settlementRefused !== true && !settleOwnInbound(args.message, args.team, { caller: callerSession ?? '', proof: 'in-process', ingress: 'local' }))
                            return { ok: false, error: 'receipt reached the peer but local settlement commit failed; task remains owed', code: -32000, receipt: 'none', next: 'Check local ledger / disk health (`a2a_tasks` and host logs) and reconcile this task before retrying.' };
                    }
                    else if (result.ok)
                        track(candidate, result, await bornThere());
                    const notes = [];
                    if (result.ok && args.async === true && result.task_status === 'TASK_STATE_DELIVERED' && callbackAddress === undefined) {
                        notes.push(unroutableCallerNote(String(callerSession ?? session)));
                    }
                    if (result.ok && args.async === true && !peerAsync) {
                        notes.push('\n(Note: the peer does not advertise async; the call waited synchronously.)');
                    }
                    if (result.ok && notes.length > 0) {
                        return { ...result, team: args.team, reply: `${result.reply}${notes.join('')}` };
                    }
                    return { ...result, ...(result.ok ? { team: args.team } : {}) };
                }
                if (!result.ok && result.refusal)
                    capacityRefusals.push(result.refusal);
                else if (!result.ok && result.capacityRefusals !== undefined)
                    capacityCounted += result.capacityRefusals;
                failures.push(`${candidate}: ${result.error}`);
            }
            if (failures.length > 0)
                logger.warn(`route to team "${args.team}" exhausted its candidates: ${failures.join('; ')}`);
            const verdict = routeVerdict(args.team, failures, candidatePool.length);
            return { ...verdict, error: await diagnoseCanvas(diagnosticTeam, verdict.error, callerSession), ...capacityRefusalFields(capacityRefusals, failures.length, capacityCounted) };
        }
        catch {
            retainDispatch = true;
            return { ok: false, acceptance: 'unknown', task_id: taskId, error: 'original dispatch or its final ledger commit is unresolved; reconcile this task id and retained reservation, do not resend the work', code: -32000, receipt: 'none', peer_content: false, next: `Check \`a2a_tasks\` (and the target peer) for task ${taskId} before taking further action; do not resend the work.` };
        }
        finally {
            if (!routedReceipt && !retainDispatch)
                try {
                    taskLedger.releaseDispatch(taskId);
                }
                catch {
                    logger.warn('a2a: dispatch reservation release remains blocked');
                }
        }
    }
    /**
     * The route dispatcher's local half: same-host candidates dial in-process,
     * not over loopback HTTP — a loopback fetch nests the final wait inside the
     * caller's own tool signal, and when that turn budget aborts, the abort
     * surfaces as the peer's failure even though delivery succeeded. The turn
     * signal still races the wait; on abort the honest result reports delivery
     * without a reply. Results use the canonical A2aRouteOk shape — the wire
     * route shape renders as "failed: undefined" through the tool renderer.
     * @param asyncMode - deliver without waiting: the steer fires, the
     * registered waiter still flushes (harmlessly) into the settled promise,
     * and the caller gets the delivered shape with the receipt contract.
     * @returns the canonical result, or undefined when the team is not local.
     */
    async function dispatchLocalCandidate(team, message, callerSession, contextId, signal, asyncMode = false, taskIdFromCaller, callbackAddress, originAgentId, handoffDeliveryId) {
        const webServer = ctx.get('webServer');
        // W1 (boundary hardening): the local in-process candidate is an
        // admission seam like any other — a JOINED session (zone/id8 caller
        // face) must clear the same shared-team admission /a2a/direct applies,
        // or a teamless local node could route to any session team by riding
        // the cheapest path. The initiator face (bare node team) and
        // foreign-zone labels are NOT gated here (F1b host-face rules, R-C
        // pending) — only the joined face closes.
        // Design v5 (D2, Q1): a route to the bound team canvas is a route to the team's mailbox, admitted as one.
        const mailTeam = teamMailboxOf(team) ?? team;
        const joinedRefusal = joinedFaceAdmissionRefusal(callerSession, mailTeam);
        if (joinedRefusal !== undefined) {
            recordActivity('out', team, callerSession ?? 'local', false);
            return { ok: false, error: joinedRefusal, code: -32000, next: 'Check `a2a_teams` for teammates sharing a canvas with you, or ask the owner to place both sessions in one canvas team.' };
        }
        const routerRefusal = superagentRouterRefusal(undefined, team) ?? teamAddressRefusal(team, message);
        if (routerRefusal !== undefined) {
            recordActivity('out', team, callerSession ?? 'local', false);
            return { ok: false, error: routerRefusal, code: -32000, next: 'Route to the team\'s A2A mailbox or use the superagent team tools instead of addressing an internal team seat directly.' };
        }
        // #114 S5: the same header-safe id rule the wire face enforces.
        const idRefusal = taskIdFromCaller === undefined ? undefined : taskIdRefusal(taskIdFromCaller);
        if (idRefusal !== undefined) {
            recordActivity('out', team, callerSession ?? 'local', false);
            return { ok: false, error: idRefusal, code: -32000, next: 'Use a header-safe ASCII task id (letters, digits, `.`, `_`, `-`) and retry.' };
        }
        const canvasName = parseCanvasTeamName(team);
        // Issue #41 shape note: the caller label is the WIRE form (<zone>/<id8>
        // or a session label) and work from the workbench may go out under a
        // session's handle (pageFaceFor) — so the label alone cannot tell an initiating agent
        // from a borrowed one. The exemption keys on the ORIGINATING agent's id
        // (same shape as a member slot) passed down by routeTrunk; the host face
        // passes none and never exempts.
        const callerNodeId = originAgentId;
        const takers = takersOf(team, callerNodeId);
        // One never to be woken takes nothing, but its canvas is this host's to answer: with that reason.
        const teamIsLocal = team === config.team || takers === undefined || takers.size > 0 || takersOf(team, callerNodeId, true).size > 0
            // #1291: an archived session, or a canvas whose only local member is archived, is still this host's to answer, with the archive remedy.
            || joinedSessions.list().some(id => `${config.team}/${id8(id)}` === team)
            || (canvasName !== undefined && runsArchived(team, callerNodeId));
        const cliRow = cliDeposits.get(mailTeam);
        // gh#224: a full target queue refuses a same-host delivery as the wire face does (receipts, CLI mailboxes pass).
        // p1-mailbox-owes (S33): a deposit that declares it owes receipts is under the cap like a session.
        // superagent v4: a request to the team's A2A address is a Trigger; the engine's worker slots govern it, not this cap.
        // A task that is handed on is its new holder's already, before it is delivered: it is not in its own way.
        const queueRefusal = handoffDeliveryId === undefined && parseReceipt(message) === null && !taskLedger.receiptCapacityAvailable(taskIdFromCaller) ? taskLedger.receiptCapacityRefusal('nothing delivered') : queueFullRefusal(queueRows().filter(row => row.taskId !== taskIdFromCaller), team, message, config.targetQueueCap, (cliRow !== undefined && !cliDeposits.owes(mailTeam)) || superagentHost?.a2aAddress === mailTeam, ownTask, takers, { me: originAgentId === undefined ? callerSession : `${config.team}/${id8(originAgentId)}`, here: true });
        if (queueRefusal !== undefined) {
            recordActivity('out', team, callerSession ?? 'local', false);
            return { ok: false, error: queueRefusal, code: WIRE_ERROR_QUEUE_FULL, next: QUEUE_FULL_NEXT };
        }
        // gh#45 CLI mailbox: a delivery targeting a DEPOSITED CLI handle is
        // local by definition — it lands in the deposit's mailbox (the CLI
        // polls while alive; receipts and messages never wake anything).
        // The settler of any receipt on this path: this host's own caller (in-process).
        const localSettler = { caller: callerSession ?? '', proof: 'in-process', ingress: 'local' };
        if (cliRow !== undefined) {
            // #114 S4 (design §4.5): a receipt dropped into a local CLI mailbox is
            // exactly the settlement a CLI-originated task waits for — settle it,
            // as the wire face settles before ITS mailbox split.
            // #881 v2 B2: the verdict rides on the row, so the team reading it can tell a settled answer from a refused one.
            const verdict = settleWithVerdict(message, localSettler, mailTeam);
            const answered = parseReceipt(message);
            const disposition = answered?.envelope?.disposition;
            // p1-mail-admission: the same-host admission this delivery passed (a joined face's rule, else local-exempt).
            const localAdmission = localCandidateAdmission(admissionRecords, callerSession, mailTeam);
            const evicted = cliDeposits.mail(mailTeam, callerSession ?? 'unknown', message, undefined, { taskId: taskIdFromCaller, contextId, proof: 'in-process', ...(originAgentId === undefined ? { host: true } : {}), ...(answered !== null ? { receiptFor: answered.taskId } : {}), ...(disposition !== undefined ? { disposition } : {}),
                ...(localAdmission.ok ? { admission: localAdmission.rule } : {}),
                ...(answered !== null ? { settlement: verdict.settlement, ...(verdict.reason !== undefined ? { settlementReason: verdict.reason } : {}) } : {}) });
            // p1-mailbox-owes (D-5): a row the cap pushed out takes its owed inbound row with it.
            for (const gone of evicted)
                if (gone.task_id !== undefined)
                    taskLedger.evictInbound(gone.task_id, taskLedger.find(gone.task_id)?.team ?? mailTeam);
            recordActivity('in', team, callerSession ?? 'peer', true);
            logger.info(`a2a: cli mailbox delivery for ${mailTeam} (from ${callerSession ?? 'unknown'}${mailTeam !== team ? `, addressed to ${team}` : ''})`);
            // Design v5 (R5): the team works asynchronously — a sync route to it answers at once, delivered.
            if (mailTeam !== team && answered === null && taskIdFromCaller !== undefined)
                return { ok: true, team, reply: `delivered to the superagent team ${team} — it works asynchronously; its result arrives as this task's receipt`, task_id: taskIdFromCaller, context_id: contextId ?? '', task_status: 'TASK_STATE_DELIVERED', receipt: 'mailbox' };
            if (answered === null && taskIdFromCaller !== undefined && cliDeposits.owes(team)) {
                // p1-mailbox-owes (S33, D-2): delivered, not final. On one host the caller and the target share this ledger: the
                // caller's own owed row (peer 'local', booked by trackOwedTask) is the one the per-target cap counts, as for a
                // same-host session, so no separate inbound row is kept.
                return { ok: true, team, reply: `delivered to the mailbox of ${team} — it owes a receipt`, task_id: taskIdFromCaller, context_id: contextId ?? '', task_status: 'TASK_STATE_DELIVERED', receipt: 'mailbox' };
            }
            // S29 / #404: a plain mailbox is final for the caller, as on the wire face (receipt 'mailbox'), so no debt is booked.
            return { ok: true, team, reply: `delivered to the mailbox of ${team} — the CLI polls while online`, task_id: taskIdFromCaller ?? '', context_id: contextId ?? '', task_status: 'TASK_STATE_COMPLETED', receipt: 'mailbox' };
        }
        if (!teamIsLocal || webServer === undefined)
            return undefined;
        // A receipt relayed between same-host sessions (the answering session
        // routing its `[A2A receipt]` back over the in-process candidate)
        // correlates here too — same contract, no HTTP on the path.
        settleAndAnnounce(message, localSettler, team);
        const taskId = taskIdFromCaller ?? `direct-${Math.random().toString(16).slice(2, 10)}`;
        const flight = beginRoute(team, 'local');
        // N1 (review seat 7e4cf94a): dashed composite labels are NOT routable;
        // accept only <zone>/<short-id> shapes so envelopes stop bouncing -32004.
        // An explicit callback address (P2) wins over the caller-label
        // derivation: it is the submitting session's own node team.
        const callerTeam = callbackAddress !== undefined && callbackAddress !== ''
            ? callbackAddress
            : routableCallerLabel(callerSession) ? callerSession : undefined;
        /** #139: the caller's outbound row is born with this admission and the member that received it. */
        const born = (receiver) => {
            if (taskIdFromCaller === undefined || handoffDeliveryId !== undefined)
                return;
            localBirths.delete(taskIdFromCaller);
            localBirths.set(taskIdFromCaller, localBirthOf(team, callerSession, callerTeam, `${config.team}/${id8(receiver)}`, receiver));
            while (localBirths.size > 1_024)
                localBirths.delete(localBirths.keys().next().value);
        };
        if (asyncMode) {
            // Delivery means the message is IN, not merely enqueued: a cold team
            // materializes first (the wake settles, or fails honestly), then the
            // steer fires, then delivered answers. The receipt header carries the
            // task id so the target can echo it back verbatim.
            // Issue #41: the canvas live tier skips the initiating session, so a
            // dispatch from a member never resolves back to its author.
            const agent = resolveAgentForTeam(team) ?? canvasLiveAgent(canvasName, callerNodeId);
            const wake = agent !== undefined ? undefined : wakeColdTeam(team, callerNodeId);
            let woken = agent !== undefined
                ? Promise.resolve(agent)
                : wake?.kind === 'flight' ? wake.flight : undefined;
            if (woken === undefined) {
                // The bare process team still steers the live initiator.
                const live = team === config.team ? liveAgent() : undefined;
                if (live !== undefined && callerIsAgent(live, callerSession ?? session)) {
                    // Self-route refusal (same rule as the sync faces): the initiator
                    // resolving to the routing session itself means the dispatch would
                    // only echo home and arm a synthetic receipt for work nobody does.
                    endRoute(flight);
                    recordActivity('out', team, 'local', false);
                    return selfRouteRefusal(team, live, message);
                }
                if (live === undefined) {
                    endRoute(flight);
                    return { ok: false, error: wake?.kind === 'blocked' ? wake.detail : wake?.kind === 'no-face' ? noWakeFaceText(team) : wake?.kind === 'archived' ? archivedColdMatchText(team) : noColdMatchText(team), code: -32000 };
                }
                woken = Promise.resolve(live);
            }
            try {
                const target = await woken;
                if ((originAgentId !== undefined && String(target.id) === originAgentId) || callerIsAgent(target, callerSession ?? session)) {
                    endRoute(flight);
                    recordActivity('out', team, 'local', false);
                    return selfRouteRefusal(team, target, message);
                }
                // superagent v4: whatever address resolved to it (a canvas team, the node team), the router takes no A2A work.
                if (superagentTeams?.ofSession(String(target.id)) !== undefined) {
                    endRoute(flight);
                    recordActivity('out', team, callerSession ?? 'local', false);
                    return { ok: false, error: superagentRouterRefusal(undefined, String(target.id)) ?? 'superagent team sessions take no A2A work', code: -32000 };
                }
                const receiptHint = callerTeam === undefined ? '' : `\n\n(When done, route your outcome back with one call — a2a_route { team: "${callerTeam}", message: "[A2A receipt] task ${taskId} <one-line outcome>" }.)`;
                // #114 S5: the consumption search starts at the pre-steer log length.
                const steerFloor = sessionEventCountOf(target);
                const deliveryKey = handoffDeliveryId ?? taskId;
                const acceptance = keepTaskBody(taskId, target, callerSession ?? session, message, team, 'in-process', () => followupRelay(target, `[A2A direct] (task ${taskId}) 未验证（in-process） ${sanitizeFromClause(callerSession ?? session)} (routed to ${team}) sent:\n\n${message}${receiptHint}`, callerTeam, originAgentId, deliveryKey, undefined, handoffDeliveryId === undefined && parseReceipt(message) === null), deliveryKey);
                if (acceptance !== 'inserted')
                    armReceiptAutosend(target, taskId, callerTeam, message, steerFloor);
                born(String(target.id));
                endRoute(flight);
                recordActivity('out', team, 'local', true);
                return {
                    ok: true,
                    team,
                    ...(acceptance === 'inserted' ? { acceptance, consumed: false } : {}),
                    reply: acceptance === 'inserted' ? ACCEPTANCE_INSERTED_NOTE : `Delivered to ${team} (async). The target routes a receipt — a message starting "[A2A receipt] task ${taskId} <outcome summary>" — back to your team when done; watch a2a_status activity or follow up with the context id.${callerTeam !== undefined ? '' : unroutableCallerNote(String(callerSession ?? session))}`,
                    task_id: taskId,
                    context_id: contextId ?? `ctx-${Math.random().toString(16).slice(2, 10)}`,
                    task_status: 'TASK_STATE_DELIVERED',
                    consumed: acceptance === 'inserted' ? false : taskLedger.deliveryFor(deliveryKey)?.state === 'claimed',
                };
            }
            catch (error) {
                endRoute(flight);
                recordActivity('out', team, 'local', false);
                if (error instanceof FollowupAcceptanceUnknown)
                    return { ok: false, error: ACCEPTANCE_UNKNOWN_NOTE, acceptance: 'unknown', task_id: taskId, code: -32000 };
                const refusal = capacityRefusalOf(error);
                if (refusal)
                    return { ok: false, error: capacityRefusalNote(refusal), refusal, task_id: taskId, code: -32000 };
                return { ok: false, error: error instanceof WakeBlockedError
                        ? wakeRefusalText(error.reason, error.message)
                        : `waking or steering the session for team "${team}" failed: ${String(error)}`, code: -32000 };
            }
        }
        const wait = routeIntoAgent(team, message, callerSession ?? session, taskId, undefined, undefined, originAgentId);
        const aborted = new Promise((_, reject) => {
            signal.addEventListener('abort', () => { reject(new Error('aborted')); }, { once: true });
        });
        // A reply wait without a deadline parks the caller's whole turn forever
        // when the target session answers on its own (slow or never) cadence. The
        // deadline turns that into the same honest delivered shape the abort path
        // returns: the receipt contract carries the follow-up, the caller keeps
        // moving.
        const REPLY_WAIT_MS = 180_000;
        const expired = new Promise((_, reject) => {
            const timer = setTimeout(() => { reject(new Error('reply-wait-timeout')); }, REPLY_WAIT_MS);
            timer.unref?.();
            const done = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); };
            const onAbort = () => done();
            signal.addEventListener('abort', onAbort, { once: true });
            wait.then(done, done);
        });
        let outcome;
        try {
            outcome = await Promise.race([wait, aborted, expired]);
        }
        catch (error) {
            if (String(error).includes('reply-wait-timeout')) {
                // From here on the answer is owed by a receipt, as when nobody waits for it: the row says to whom.
                const receiver = wentInto(taskId);
                if (receiver !== undefined)
                    born(receiver);
                endRoute(flight);
                recordActivity('out', team, 'local', true);
                return {
                    ok: true,
                    team,
                    reply: `The message was delivered to ${team}, but no reply arrived within ${Math.round(REPLY_WAIT_MS / 1000)}s (the target session answers on its own cadence). It routes a receipt, a message starting "[A2A receipt] task ${taskId}", back to your team when done; check a2a_status activity or follow up with the context id.`,
                    task_id: taskId,
                    context_id: contextId ?? `ctx-${Math.random().toString(16).slice(2, 10)}`,
                    task_status: 'TASK_STATE_DELIVERED',
                };
            }
            endRoute(flight);
            recordActivity('out', team, 'local', true);
            return {
                ok: true,
                team,
                reply: `The message was delivered to ${team}, but the wait for its reply was aborted (the target session answers on its own cadence; route again with the context id).`,
                task_id: taskId,
                context_id: contextId ?? `ctx-${Math.random().toString(16).slice(2, 10)}`,
                task_status: 'TASK_STATE_ABORTED_WAIT',
            };
        }
        endRoute(flight);
        recordActivity('out', team, 'local', outcome.ok);
        if (outcome.ok) {
            return {
                ok: true,
                team,
                reply: outcome.placeholder === true ? '已送达、未得到最终答复，请按 task id 对账。 ' + outcome.reply : outcome.reply,
                task_id: taskId,
                context_id: contextId ?? `ctx-${Math.random().toString(16).slice(2, 10)}`,
                task_status: outcome.placeholder === true || outcome.ownTurn !== true && outcome.status === undefined ? 'TASK_STATE_DELIVERED' : outcome.status ?? 'TASK_STATE_COMPLETED',
                ...(outcome.acceptance === 'inserted' ? { acceptance: 'inserted', consumed: false } : {}),
                ...(outcome.ownTurn === true && outcome.placeholder !== true ? { replyFinal: true } : {}),
                ...(outcome.placeholder === true || outcome.ownTurn !== true ? { receipt: 'none' } : {}),
            };
        }
        return { ok: false, error: outcome.error, code: -32000, ...(outcome.next !== undefined ? { next: outcome.next } : {}), ...(outcome.acceptance === 'unknown' ? { acceptance: 'unknown', task_id: taskId } : {}) };
    }
    /**
     * The route dispatcher's peer half: one candidate dial with the in-flight
     * registration and activity-ring record the panel reads. Async mode sends
     * wait:false — the peer steers and answers delivered immediately (its
     * 0.5.2+ handler), so cross-host long tasks ride the receipt contract
     * exactly like same-host ones; older peers that ignore the flag simply
     * keep the blocking wait (graceful degradation).
     */
    async function dispatchPeerCandidate(url, team, message, contextId, signal, callerSession, asyncMode = false, taskIdFromCaller, callbackAddress, guard, handoff) {
        const flight = beginRoute(team, url);
        const result = await client.routeDirect(url, team, message, contextId, signal, callerSession, asyncMode, taskIdFromCaller, callbackAddress, guard, undefined, handoff);
        endRoute(flight);
        recordActivity('out', team, url, result.ok);
        // F1 half-transaction compensation (t-mth5gmxy): the client's 15s budget
        // firing on a SYNC route leaves the transaction half-done — the delivery
        // landed and the peer keeps executing. One query round-trip asks the
        // peer for the real state; completed upgrades to the honest result,
        // failed becomes the real failure, anything else stays the honest
        // DELIVERED-UNSETTLED (-32005) with the query instruction.
        if (!asyncMode && !result.ok && result.code === -32005 && taskIdFromCaller !== undefined && taskIdFromCaller !== '') {
            const fingerprint = peerPayloadFingerprint({ caller: callerSession ?? session, message, noWait: false, team });
            const answer = await client.queryOutcome(url, taskIdFromCaller, fingerprint, signal);
            if (answer?.found === true && answer.status === 'completed') {
                return {
                    ok: true,
                    team,
                    reply: `${answer.reply}\n\n(The direct wait hit its ${'15s'} transport budget; this answer is the peer's settled outcome, recovered through the task query.)`,
                    task_id: taskIdFromCaller,
                    context_id: contextId ?? '',
                    task_status: 'TASK_STATE_COMPLETED',
                };
            }
            if (answer?.found === true && answer.status === 'failed') {
                return { ok: false, error: answer.error, code: -32000, task_id: taskIdFromCaller };
            }
        }
        // A receipt resent under its fixed transport id that comes back -32003 (same id, same fingerprint) was
        // already taken by this receiver: read the replay through its query answer instead of resending into the
        // same verdict until the budget runs out. Only receipts: any other message keeps its -32003 untouched.
        if (!result.ok && result.code === WIRE_ERROR_REPLAY_REJECTED && taskIdFromCaller !== undefined && taskIdFromCaller !== '' && parseReceipt(message) !== null) {
            const fingerprint = peerPayloadFingerprint({ caller: callerSession ?? session, message, noWait: asyncMode, team });
            const reading = readReceiptReplay(await client.queryOutcome(url, taskIdFromCaller, fingerprint, signal));
            if (reading === 'delivered')
                return { ok: true, team, reply: 'receipt already delivered: the receiver answered an idempotency replay for this transport id', task_id: taskIdFromCaller, context_id: contextId ?? '', task_status: 'TASK_STATE_COMPLETED', receipt: 'none', [RECEIPT_CONFIRMED]: true };
            if (reading === 'retry')
                return { ...result, [RECEIPT_RETRYABLE]: true };
            if (reading === 'unknown')
                return { ...result, acceptance: 'unknown', error: 'receipt replay is not delivery evidence; reconcile the original transport, do not resend the work' };
            return { ...result, error: `${result.error} (the receiver recorded the prior attempt of this receipt as failed)` };
        }
        return result;
    }
    /**
     * Full dispatch for background senders (the receipt autosend): local
     * first, then the directory walk with per-candidate failover. Unlike
     * {@link dispatchLocalCandidate}, a team that is not ours is NOT treated
     * as a silent non-route — the walk either delivers or THROWS, so the
     * receipt ladder can distinguish "delivered" from "no route" and its
     * owner escalation actually fires for cross-node callback addresses.
     */
    async function dispatchAnywhere(team, message, callerSession, contextId, signal, asyncMode, taskId, peerCaller) {
        // A local online household is an owner-established fact and receives locally.
        // Otherwise only the pinned home may receive; never fall back to directory claims.
        const cliReceipt = CLI_HANDLE_RE.test(team) && parseReceipt(message) !== null;
        if (cliReceipt && cliDeposits.get(team) === undefined) {
            const home = canvasStore.cliHomeOf(team);
            if (home === undefined)
                throw new Error(`CLI receipt home is not pinned for ${team}`);
            const delivered = await dispatchPeerCandidate(home, team, message, contextId, signal, peerCaller ?? callerSession, asyncMode, taskId);
            if (!delivered.ok) {
                if (delivered.acceptance === 'unknown')
                    throw new FollowupAcceptanceUnknown();
                throw receiptFailure(delivered);
            }
            return delivered;
        }
        const local = await dispatchLocalCandidate(team, message, callerSession, contextId, signal, asyncMode, taskId);
        // A background send books no outbound row: its birth facts have no row to go on.
        if (taskId !== undefined)
            localBirths.delete(taskId);
        if (local !== undefined) {
            if (!local.ok) {
                if (local.acceptance === 'unknown')
                    throw new FollowupAcceptanceUnknown();
                throw receiptFailure(local);
            }
            return local;
        }
        if (cliReceipt)
            throw new Error(`local CLI household expired before delivery to ${team}; directory fallback refused`);
        const failures = [];
        const candidates = await directoryPeerCandidates(memoizedCardFetch(), team, failures);
        if (candidates.length === 0) {
            throw new Error(`no route to "${team}": not a local team and not published by any tracked peer`);
        }
        let lastError = 'no candidate delivered';
        let receiptError;
        for (const candidate of candidates) {
            const result = await dispatchPeerCandidate(candidate, team, message, contextId, signal, peerCaller ?? callerSession, asyncMode, taskId);
            if (result.ok)
                return result;
            if (result.acceptance === 'unknown')
                throw new FollowupAcceptanceUnknown();
            lastError = result.error;
            const failure = receiptFailure(result);
            if (receiptError === undefined || failure.transient)
                receiptError = failure;
            if (signal.aborted)
                break;
        }
        throw receiptError ?? new Error(`delivery to "${team}" failed on every candidate: ${lastError}`);
    }
    /**
     * The directory's candidate walk for one team: direct publishers first,
     * then every tracked zone's delegation resolutions (cycle/depth/key-binding
     * failures are configuration bugs: closed, logged, and surfaced into
     * {@link failures}), deduplicated by URL. Both passes run their per-peer
     * fetches concurrently under a small cap: a serial walk of a store full of
     * cold-cache dead peers pays their HTTP timeouts one after another (worst
     * case cap × 15s), while a bounded concurrent walk pays one timeout window.
     */
    const CANDIDATE_CONCURRENCY = 6;
    /** Concurrent card fetches in one directory sweep (cold-cache burst bound). */
    async function mapBounded(items, limit, task) {
        const results = new Array(items.length);
        let next = 0;
        const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (next < items.length) {
                const index = next;
                next += 1;
                results[index] = await task(items[index]);
            }
        });
        await Promise.all(workers);
        return results;
    }
    function resolutionPeers() {
        return [...new Set([...peerStore.listSeeded(), ...config.delegates.map(delegate => delegate.url), ...relayPairedPeers()])];
    }
    /** The hosts paired through a relay ({@link relayPairedHosts}); with `at`, the one of that address and key alone. */
    function relayPaired(at) {
        return relayPairedHosts({ grants: relayHopGrants, paired: pairedPeersBook }, Date.now(), at);
    }
    /** Their addresses. */
    function relayPairedPeers() {
        return relayPaired().map(row => row.baseUrl);
    }
    /** Whether the host at `url`, under this key, is one of them: linked, though neither host lists the other among its peers. */
    function relayPairedAs(url, key) {
        return relayPaired({ url, key }).length > 0;
    }
    async function directoryPeerCandidates(fetch, team, failures, scopedCanvasCaller) {
        // gh#8 (N9) + #282 S4: a team name resolves only to hosts an operator
        // linked — the seeded subset of the peer store (config seeds,
        // eviction-immune) plus the delegate records (config-time operator acts),
        // and the reviewed pairings this host reaches through a relay (#1477 3b-5).
        // The referral-learned tail stays in the store for probing and visibility,
        // but its self-published card claims never bind team names (gh#8: a
        // squatter two gossip hops away captured routes by naming itself after the
        // target).
        // #282 S2: `<canvas>@<fp8>` selects only the owner whose signed card key matches; no delegation walk.
        if (!splitQualifiedMember(team)) {
            const qualifiedRefs = [...new Set(canvasStore.list().flatMap(name => canvasStore.membersOf(name)).filter(ref => splitQualifiedMember(ref)?.handle === team))];
            const keys = new Set(qualifiedRefs.map(ref => canvasStore.ownerKeyOf(ref)).filter(Boolean));
            if (keys.size > 1) {
                failures.push('ambiguous member owners; select an owner-qualified handle');
                return [];
            }
            if (qualifiedRefs.length === 1)
                team = qualifiedRefs[0];
        }
        const member = splitQualifiedMember(team);
        const storedMember = team;
        const qualified = member ? { team: member.handle, owner: member.fingerprint } : splitCanvasOwner(team);
        const ownerKey = member ? canvasStore.ownerKeyOf(storedMember) : undefined;
        if (member && !ownerKey) {
            failures.push('member provenance is unconfirmed; owner must confirm the full key first');
            return [];
        }
        team = qualified.team;
        const ownerOk = (card) => (qualified.owner === undefined || canvasOwnerFingerprint(card?.publicKey) === qualified.owner) && (member === undefined || card?.publicKey === ownerKey);
        const peers = resolutionPeers();
        const candidates = [];
        const fetched = await mapBounded(peers, CANDIDATE_CONCURRENCY, async (peer) => ({ peer, card: await fetch(peer) }));
        if (member && fetched.some(entry => entry.card && canvasOwnerFingerprint(entry.card.publicKey) === member.fingerprint && entry.card.publicKey !== ownerKey)) {
            failures.push('member owner fingerprint collision or key change; no payload sent');
            return [];
        }
        const cards = fetched.map(entry => ownerOk(entry.card) ? entry : { peer: entry.peer, card: undefined });
        // Check after fetching all cards: a seeded peer publishing the same id8
        // makes the caller handle ambiguous, so do not send a canvas payload.
        const sessions = scopedCanvasCaller === undefined ? undefined : localHandleResolver();
        const resolveLocal = sessions === undefined ? undefined : (ref) => cliDeposits.get(ref) !== undefined ? ref : sessions(ref);
        const resolutions = qualified.owner !== undefined ? [] : await mapBounded(peers, CANDIDATE_CONCURRENCY, async (peer) => ({ peer, outcome: await resolveZone(fetch, peer, team) }));
        if (canvasTargetAmbiguous(cards.map(entry => entry.card), team, scopedCanvasCaller, resolveLocal, resolutions.some(entry => entry.outcome.ok))) {
            failures.push(`ambiguous: team "${team}" has conflicting owners, identities, or a colliding caller; no payload sent`);
            return [];
        }
        for (const entry of cards) {
            if (entry.card === undefined)
                continue;
            if (member && entry.card.capabilities?.canvasMemberProvenance !== true) {
                failures.push('selected member host needs a provenance-capable upgrade');
                continue;
            }
            if (entry.card.team === team || sessionCandidateMatches(entry.card, team) || canvasCandidateMatches(entry.card, team, scopedCanvasCaller, resolveLocal))
                candidates.push(entry.peer);
        }
        for (const { peer, outcome } of resolutions) {
            if (outcome.ok) {
                if (!candidates.includes(outcome.url))
                    candidates.push(outcome.url);
                continue;
            }
            if (outcome.reason === 'not-found' || outcome.reason === 'unreachable')
                continue;
            failures.push(`${peer} ${outcome.reason}: ${outcome.detail}`);
        }
        return candidates;
    }
    infoTools.registerStatus();
    infoTools.registerTasks();
    infoTools.registerProbe();
    // #909 S4w: every legacy tool the root serves is registered now; enroll them and show the root to the roles that see enough of it.
    progressive?.finish(ctx, superagentRoleTools, syncRoleTools);
    // #1048: member-readable, strictly allowlisted host quietness check (running / queued / inFlight).
    // `liveRoots` is already a superset of `sessionNodes` (every mountSessionNode adds a live root and disposal removes both).
    registerHostQuiet({
        ctx,
        liveRoots,
        isArchived: id => archivedSessionFilter()?.(id) === true,
        id8,
        sessionTeamOf: agent => sessionTeamOf(agent),
        ledgerRows: () => taskLedger.peek(),
        inFlightCount: () => inFlightRoutes.size,
        extraQueued: () => superagentTeams?.all().reduce((sum, team) => sum + team.executor.queued().length, 0) ?? 0,
        isTeamMember: id => superagentTeams?.ofSession(id)?.roleOf(id) === 'member',
        a2aJoinGateRefusal,
    });
    const pendingFinals = new Map();
    function removeFinalWaiter(agentId, entry) {
        const kept = (pendingFinals.get(agentId) ?? []).filter(other => other !== entry);
        if (kept.length)
            pendingFinals.set(agentId, kept);
        else
            pendingFinals.delete(agentId);
        entry.timeoutDisposer?.();
    }
    function pruneReceiptWaiters() {
        for (const [id, entries] of pendingFinals) {
            for (const entry of entries) {
                if (entry.purpose === 'receipt' && entry.taskId !== undefined && !taskLedger.isPending(entry.taskId))
                    removeFinalWaiter(id, entry);
            }
        }
    }
    ctx.effect(() => {
        // Also cover task eviction/expiry independently of session idle events.
        const stop = repeatEvery(ctx, pruneReceiptWaiters, 1000);
        return () => {
            stop();
            for (const entries of pendingFinals.values())
                for (const entry of entries)
                    entry.timeoutDisposer?.();
            pendingFinals.clear();
        };
    }, 'a2a: final waiter lifecycle');
    function answerFinalSafely(entry, text, placeholder) {
        try {
            entry.answer(text, placeholder);
            return true;
        }
        catch (error) {
            logger.warn('a2a: final callback failed; task remains owed: %s', String(error));
            return false;
        }
    }
    const armFlushTimeout = (agentId, waiter) => {
        return onceAfter(ctx, () => {
            const entries = pendingFinals.get(agentId);
            // An already-answered waiter is gone from the list: never answer twice.
            if (entries === undefined || !entries.includes(waiter))
                return;
            const kept = entries.filter(entry => entry !== waiter);
            if (kept.length === 0)
                pendingFinals.delete(agentId);
            else
                pendingFinals.set(agentId, kept);
            answerFinalSafely(waiter, 'The DSH session produced no final reply within the configured window.', true);
        }, config.flushTimeoutMs);
    };
    function flushFinals(agentId) {
        pruneReceiptWaiters();
        const entries = pendingFinals.get(agentId);
        if (entries === undefined || entries.length === 0)
            return;
        const agent = ctx.get('agents')?.get(SessionId(agentId));
        if (agent === undefined) {
            for (const entry of entries)
                if (entry.purpose === 'http') {
                    removeFinalWaiter(agentId, entry);
                    answerFinalSafely(entry, 'The target DSH session is no longer live.', true);
                }
            return;
        }
        // #114 S5: each waiter is answered from its OWN floor. The old shared
        // floor (the minimum sinceEvents) answered every waiter with one text, so
        // a busy target's other work line settled tasks it had not read yet.
        const events = sessionEventsOf(agent);
        const answered = [];
        // Logs that record turn boundaries bound each waiter to its consuming
        // turn; a log without any marker falls back to "this idle ends it".
        const turnMarked = hasTurnMarker(events);
        for (const entry of entries) {
            if (entry.taskId !== undefined) {
                entry.consumedAt ??= consumptionIndex(events, entry.taskId, entry.scannedTo ?? entry.sinceEvents);
                if (entry.consumedAt === undefined) {
                    // Not consumed yet (the steer waits for the running turn's next
                    // step, or the next turn): no final belongs to it — keep waiting.
                    entry.scannedTo = events.length;
                    continue;
                }
                const window = readingTurnReply(events, entry.consumedAt, turnMarked);
                // The consuming turn is still open: wait for its turn/end.
                if (window === undefined)
                    continue;
                // The waiter closes HERE with that turn's last text. A turn that said
                // nothing, or ended aborted/failed/blocked, did no work this host can
                // vouch for: close as a placeholder — no receipt, the row stays owed.
                const { reply, completed } = window;
                answered.push(reply !== '' && completed ? { entry, reply } : { entry, reply: '', placeholder: true });
                continue;
            }
            const reply = latestAssistantText(events, entry.sinceEvents);
            if (reply !== '')
                answered.push({ entry, reply });
        }
        if (answered.length === 0)
            return;
        for (const { entry, reply, placeholder } of answered) {
            // A closed empty/failed reading has no later attributable final: remove it,
            // invoke the existing placeholder no-op, and dispose its timer. HTTP expiry
            // itself does not enter this receipt path (receipt uses the original TTL).
            // Remove one callback before invoking (it may synchronously re-enter), never the whole batch.
            const current = pendingFinals.get(agentId) ?? [];
            if (!current.includes(entry))
                continue;
            const kept = current.filter(other => other !== entry);
            if (kept.length)
                pendingFinals.set(agentId, kept);
            else
                pendingFinals.delete(agentId);
            if (answerFinalSafely(entry, placeholder ? 'The consuming turn produced no completed reply.' : reply, placeholder)) {
                entry.timeoutDisposer?.();
            }
            else {
                // A failed commit is still owed. Keep its original floor/consuming turn for a later idle retry.
                const now = pendingFinals.get(agentId) ?? [];
                if (!now.includes(entry))
                    pendingFinals.set(agentId, [entry, ...now]);
            }
        }
    }
    /** #990: reverse scan finds turn/end at the tail in O(1) on real sessions without allocating a snapshot. */
    function hasTurnMarker(events) {
        for (let index = events.length - 1; index >= 0; index -= 1) {
            const type = events.at(index)?.type;
            if (type === 'turn/start' || type === 'turn/end')
                return true;
        }
        return false;
    }
    /**
     * #114 S5: the consuming turn's window — from the read at `read` up to its own `turn/end`, never into a
     * following turn (back-to-back turns can run with no idle between); without turn markers, up to now (the
     * idle is the turn's end). Undefined while a marked turn is still open. The receipt waiter and the sync
     * answer's `ownTurn` (#298) both read this one window.
     */
    function readingTurnReply(events, read, turnMarked = hasTurnMarker(events)) {
        if (!turnMarked)
            return { reply: latestAssistantText(events, read + 1), completed: true };
        const close = turnEndIndex(events, read + 1);
        if (close === undefined)
            return undefined;
        return { reply: latestAssistantText(events, read + 1, close), completed: events.at(close)?.data?.reason?.kind === 'completed' };
    }
    /** #114 S5: the index of the first `turn/end` at or after `from`, or undefined while the turn is open. */
    function turnEndIndex(events, from) {
        for (let index = from; index < events.length; index++) {
            if (events.at(index)?.type === 'turn/end')
                return index;
        }
        return undefined;
    }
    /** #114 S5: the steer header both delivery paths write; the id is captured whole, never prefix-matched. */
    const STEER_HEADER = /^\[A2A direct\] \(task ([^\s)]+)\) /;
    /**
     * #114 S5: the index of the user/message that consumed one task's steer —
     * the first at or after `from` whose first text block opens with the
     * `[A2A direct] (task <id>)` header for exactly this id.
     * @param from - first index not yet searched (starts at the pre-steer log length).
     * @returns the index, or undefined while the steer is still unconsumed.
     */
    function consumptionIndex(events, taskId, from) {
        for (let index = from; index < events.length; index++) {
            const event = events.at(index);
            if (event?.type !== 'user/message')
                continue;
            const first = event.data?.content?.find(block => block.type === 'text' && typeof block.text === 'string');
            if (STEER_HEADER.exec(first?.text ?? '')?.[1] === taskId)
                return index;
        }
        return undefined;
    }
    /**
     * The newest assistant text at or after `floor`: at an idle flush that is
     * the final of the turn that just ended. Textless messages (tool-only, or
     * empty/whitespace text) are skipped, so a turn ending on a tool call still
     * answers with the last thing it said. '' when no message has text.
     * @param end - exclusive upper bound (default: the whole log).
     */
    function latestAssistantText(events, floor, end = events.length) {
        for (let index = end - 1; index >= floor; index--) {
            const event = events.at(index);
            if (event === undefined || event.type !== 'assistant/message')
                continue;
            const content = event.data?.message?.content;
            if (content === undefined)
                continue;
            const text = content
                .filter((block) => block.type === 'text' && typeof block.text === 'string')
                .map(block => block.text)
                .join('\n');
            if (text.trim() !== '')
                return text;
        }
        return '';
    }
    // Every inbound route is a direct route (final semantics), so the idle
    // flush listens unconditionally — an empty pendingFinals map makes it a
    // no-op. Node facts need no refresh here: the card serves them fresh at
    // read time.
    ctx.on('agent/status', (payload) => {
        if (payload.status === 'idle') {
            flushFinals(String(payload.agent.id));
            requestReminderScan();
        }
    });
}
/**
 * Load the node's Ed25519 private key, generating and persisting it on first
 * use. The key IS the node's card identity: a persisted key keeps signatures
 * verifiable across restarts, which is why storage lands with the announce
 * config surface rather than after it.
 * @param path - absolute PEM path (`<dsh-home>/a2a/node-key.pem`).
 * @returns the private key used to sign every published card.
 */
function loadOrCreateNodeKey(path) {
    if (existsSync(path)) {
        return createPrivateKey(readFileSync(path, 'utf8'));
    }
    const { privateKey } = generateKeyPairSync('ed25519');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    return privateKey;
}
/**
 * Derive the default wire session label from a per-home node id: eight hex
 * characters generated once, so two deployments mounting defaults do not
 * collide while a persisted home keeps the label stable across restarts.
 * @param home - resolved harness home.
 * @returns the derived session label (`dsh-host-<8 hex>`).
 */
function deriveSession(home) {
    const path = join(home, 'a2a', 'node-id');
    if (existsSync(path))
        return `dsh-host-${readFileSync(path, 'utf8').trim()}`;
    const id = randomBytes(4).toString('hex');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${id}\n`, { mode: 0o600 });
    return `dsh-host-${id}`;
}
