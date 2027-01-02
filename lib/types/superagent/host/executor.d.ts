import { type NoteAuthor } from './note-author.ts';
import { type Assignment, type Engine, type Executor, type PolicyEffect, type Ticket, type TicketInput } from '../upstream/dsh-superagent/src/core/index.ts';
export interface MemberExecutorDeps {
    readonly path: string;
    /** A ticket no member takes: a split parent, which only coordinates its children (docs/design/superagent-split.md). */
    readonly held?: (ticketId: string) => boolean;
    /** The members the owner named, in order (the order is the launch preference). */
    readonly members: () => readonly string[];
    readonly accepting?: (member: string, ticketId: string) => boolean;
    /** Admission of a persisted input, independent of dispatch to a seat. */
    readonly acceptingInput?: (member: string, input: TicketInput) => boolean;
    /** The repository a member works in (`owner/name`), if the owner named one. */
    readonly repoOf: (member: string) => string | undefined;
    /** #1565: how many messages a loaded member's seat takes in ahead of a new card (none while it reads idle: the card wakes it, at once or once its maintenance ends); undefined when that cannot be read. */
    readonly queuedFor?: (member: string) => number | undefined;
    /** #825 review: sessions a ticket must not go to (a ticket the owner took off a session on a credential card), even if named. */
    readonly excluded?: (ticketId: string) => readonly string[];
    /** What a member is told of its own rules and the rules its ticket was accepted on (design D6). */
    readonly memberNotes?: (member: string, ticket: Ticket) => readonly string[];
    /**
     * Put text into a member's session: a local one by host relay, a remote one by a signed request to its host (PR-C2).
     * `kind` says what it carries. False (or a rejected promise) when it did not arrive.
     */
    /** `run`: the binding's run id the work belongs to (#688 R2), for a member whose turn facts name it (a Pi seat). */
    readonly deliver: (member: string, text: string, kind: 'assign' | 'input' | 'stop', ticketId: string, run?: string) => boolean | Promise<boolean>;
    readonly engine: () => Engine;
    /** #1265: end an unbound Assignment whose person answered and start the next one. */
    readonly redispatch?: (ticketId: string, assignmentId: string) => void;
    /** #1049: writes a note stamped with its author; without it the engine's plain note is used (read as the router's). */
    readonly noteAs?: (ticketId: string, text: string, author: NoteAuthor) => void;
    /** The owner paused the team (upstream: evaluation, dispatch and outbound delivery hold). */
    readonly paused?: () => boolean;
    /** False while what the assignment cards depend on is not known yet (#739 review R1): launches wait, nothing else does. */
    readonly ready?: () => boolean;
    /** Stop a member's running turn (upstream cancels the worker on stop). True when a turn was running, and an idle event will follow. */
    readonly cancelTurn?: (member: string) => boolean;
    /** Whether somebody stopped a member of this host, and nothing new was said to it since. */
    readonly stopped?: (member: string) => boolean;
    /** The ticket's report made on the member's behalf (a turn that ended silently, or failed), told to the router as a report is. */
    readonly reportFor: (ticketId: string, member: string, state: 'waiting' | 'failed', summary: string) => void;
    /** A stored ticket (the engine's repositories). */
    readonly ticket: (id: string) => Ticket | undefined;
    /** Text of a stored Trigger, for Inputs. */
    readonly trigger: (id: string) => {
        text: string;
        actor: {
            source: string;
            id: string;
        };
        at: string;
        meta?: Record<string, unknown>;
    } | undefined;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
    /** The team's prepare command (design reliability R1), if it has one. */
    readonly prepare?: () => {
        readonly command: string;
        readonly timeoutMs: number;
    } | undefined;
    /** A local member session's workspace directory. */
    readonly workspaceOf?: (member: string) => string | undefined;
    /** #1420 A: the team's id on this host ('' is the primary team), written into each ticket directory's ticket.json. */
    readonly team?: string;
    /** Run a prepare command; tests replace it. */
    readonly runPrepare?: PrepareRunner;
    /** How many tickets may run at once; 0 is no cap (design reliability R5). */
    readonly maxConcurrent?: () => number;
    /** superagent-root-team S2: how many tickets a member holds at once (a child team: its slots); 1 when unset. */
    readonly capacity?: (member: string) => number;
    /** superagent-root-team: a member whose work goes on through this host's restart (a child team on its own host). */
    readonly outlivesRestart?: (member: string) => boolean;
    /** #1268: follow `move-seat` replacements so restarted/queued tickets prefer the replacement session for the same seat. */
    readonly resolveSuccessor?: (member: string) => string | undefined;
    /** #909 §3.4: true only when this member's live scoped registry holds the guarded `a2a-tools/1` root tool. */
    readonly hasA2aRoot?: (member: string) => boolean;
    /** #1438: whether a member session is currently loaded (never wakes a dormant session). */
    readonly sessionLoaded?: (member: string) => boolean;
    /** #1488: a member the host unloaded for being idle: the card it is offered wakes it, so a loaded member is offered the work first. */
    readonly cold?: (member: string) => boolean;
    /** #1488: whether the member's runtime is being loaded right now. */
    readonly waking?: (member: string) => boolean;
    /** Start the member's wake, as a card for it does. */
    readonly wake?: (member: string) => void;
}
/** Runs a prepare command: whether it exited 0, and the end of what it printed. */
export type PrepareRunner = (command: string, cwd: string, env: Readonly<Record<string, string>>, timeoutMs: number) => Promise<{
    ok: boolean;
    output: string;
}>;
/** `sh -c` in the workspace, with the ticket's variables added to this process's environment. */
export declare const defaultPrepare: PrepareRunner;
/** What a member's turn left when it ended: whether nothing of it still runs (shell jobs), and its last words. */
export interface MemberTurn {
    readonly quiet: boolean;
    readonly text: string; /** The turn answered the owner talking to this session directly. */
    readonly person?: boolean; /** Somebody stopped it: the member rests until something new is said to it. */
    readonly stopped?: boolean;
}
/** One binding: which member runs which ticket's Assignment. */
/** `run`: this binding's own id (#688 R2) — a new one each time a ticket is bound, so a fact from an earlier run is told apart. */
interface Binding {
    readonly member: string;
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly at: string;
    readonly run?: string;
    /** A card send whose result is not durable yet. A restored one is held for reconciliation, never automatically resent. */
    card?: 'sending' | 'unknown';
    /** #965 T08 Rule B: workspace prepare completed while supersede reconcile barrier was active; deliver card once cleared. */
    deferredAssign?: true;
    /** #1281: an owner-side prompt that was not this ticket's reached the seat while it held this Assignment. */
    proxied?: true;
}
/** A binding's run id; bindings stored before runs had ids use their start time. */
export declare function runOf(binding: {
    readonly at: string;
    readonly run?: string;
}): string;
/** A network or provider failure that passes (upstream's `transient`). */
export declare function transientError(error: unknown): boolean;
/** #965: bounded consecutive priority launches before one waiting normal ticket takes the next slot (anti-starvation). */
export declare const PRIORITY_QUOTA = 3;
/** #965: explicit two-tier queue priority for pending tickets (stable FIFO within each tier). */
export type TicketPriority = 'normal' | 'priority';
/** #965 T08: verifiable delivery evidence required before releasing an active execution slot (Rule A). */
export interface DeliveryEvidence {
    readonly pr: string;
    readonly head: string;
    readonly base: string;
    readonly tree: string;
    readonly verdict: string;
    readonly cleanup: true;
    readonly roundKind?: 'review' | 'merge';
    readonly reviewTask?: string;
    readonly mergeCommitSha?: string;
    readonly cleanupVerifiedAt?: string;
}
/** #965 T08 Rule A: host-observed GitHub PR/merge snapshot (written ONLY by host PrFollower / host verification, never member self-report). */
export interface HostPrObservation {
    readonly ticketId: string;
    readonly thread: string;
    readonly head: string;
    readonly base?: string;
    readonly baseRef?: string;
    readonly tree?: string;
    readonly merged: boolean;
    readonly mergeCommitSha?: string;
    readonly observedAt: string;
}
/** #1265 / #1438: why a slot was taken back: a verified delivery, a replacement ticket, a blocked ticket, or a stale/dormant assignment. */
export type SlotReleaseKind = 'delivery-release' | 'supersede' | 'unbind-blocked' | 'stale-assignment';
/** #1438: allowed endedReason values when ending a stale/dormant running assignment. */
export type StaleEndedReason = 'stale' | 'superseded';
/** #1265: a blocked ticket whose seat was taken off it; its Assignment waits for the person and is then dispatched anew. */
export interface UnboundTicket {
    readonly assignmentId: string;
    readonly member: string;
    readonly at: string;
}
/** #965 T08: authoritative durable record of a delivery slot release (Rule A), authorized supersede (Rule B) or #1265 unbind. */
export interface SlotReleaseRecord {
    readonly id: string;
    readonly operationId: string;
    readonly kind: SlotReleaseKind;
    readonly status: 'committed-pending-reconcile' | 'completed';
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly run: string;
    readonly member: string;
    readonly at: string;
    readonly reconciledAt?: string;
    readonly reconcileError?: string;
    readonly actor: string;
    readonly reason: string;
    readonly approval?: string;
    readonly endedReason?: StaleEndedReason;
    /** #1438: owner explicitly forced ending an assignment whose member still had an active turn. */
    readonly force?: boolean;
    /** Whether the host accepted cancelling the member's active turn at commit time. */
    readonly cancelRequested?: boolean;
    readonly evidence?: DeliveryEvidence;
    readonly supersededBy?: {
        readonly ticketId: string;
        readonly sharedRef: string;
        readonly member?: string;
        readonly priority?: TicketPriority;
    };
}
/** #965 T08 Rule A: host-persisted same-run report/PR delivery witness bound to a specific (ticket, assignment, run). Never trusts member self-report for formal round type or cleanup. */
export interface RunDeliveryWitness {
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly run: string;
    readonly member: string;
    readonly reportAt: string;
    readonly reportState: string;
    readonly summary: string;
    readonly originTriggerId: string;
    readonly originSource: string;
    readonly mandateActor: string;
    readonly pullId?: string;
    readonly head?: string;
    readonly base?: string;
    readonly tree?: string;
    readonly verdict?: string;
}
/** #965 T08: run generation consumed by delivery release or supersede; late callbacks for it are reconciled-only. */
export interface ConsumedRun {
    readonly kind: SlotReleaseKind;
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly member: string;
    readonly operationId: string;
    readonly at: string;
}
/** #1268: pre-restart member affinity recorded when a running assignment ends with `hostRestarted`. */
export interface RestartOrigin {
    readonly member: string;
    readonly fromAssignmentId: string;
    readonly at: string;
}
/** #1268: pre-restart run id mapped to the open ticket so late pre-restart reports land on the restarted assignment. */
export interface RestartedRun {
    readonly ticketId: string;
    readonly member: string;
    readonly fromAssignmentId: string;
    readonly at: string;
}
/** #965 T08: separate projection of active execution-slot occupancy vs. parked business tickets for a member. */
export interface MemberSlotProjection {
    readonly member: string;
    readonly executionSlotsUsed: number;
    readonly executionCapacity: number;
    readonly freeExecutionSlots: number;
    readonly activeBindings: readonly {
        readonly ticketId: string;
        readonly assignmentId: string;
        readonly run: string;
        readonly at: string;
        readonly cardDelivery: 'not-sent' | 'sending' | 'unknown' | 'confirmed';
    }[];
    readonly parkedTickets: readonly {
        readonly ticketId: string;
        readonly assignmentId: string;
        readonly run: string;
        readonly at: string;
        readonly deliveryReleased: boolean;
    }[];
}
/** #965 T08 Rule A: input to atomically release an execution slot after verified technical delivery. */
export interface ReleaseDeliveredSlotInput {
    readonly operationId: string;
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly run: string;
    readonly reason: string;
    readonly actor: string;
    readonly approval?: string;
    readonly at: string;
    readonly evidence: DeliveryEvidence;
}
/** #965 T08 Rule A: result of an atomic delivery-release attempt. */
export type ReleaseDeliveredSlotResult = {
    readonly ok: true;
    readonly released: boolean;
    readonly idempotent: boolean;
    readonly record: SlotReleaseRecord;
} | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
    readonly missing?: readonly string[];
};
/** #965 T08 Rule B: input to atomically retire an old ticket run and enqueue/configure its authorized replacement. */
export interface SupersedeBindingInput {
    readonly operationId: string;
    readonly oldTicketId: string;
    readonly oldRun: string;
    readonly newTicketId: string;
    readonly sharedRef: string;
    readonly reason: string;
    readonly actor: string;
    readonly approval?: string;
    readonly member?: string;
    readonly priority?: TicketPriority;
    readonly at: string;
}
/** #965 T08 Rule B: result of the single authoritative durable supersede commit (`committed-pending-reconcile`). */
export type SupersedeBindingResult = {
    readonly ok: true;
    readonly superseded: boolean;
    readonly idempotent: boolean;
    readonly releasedSlot: boolean;
    readonly record: SlotReleaseRecord;
    readonly audit?: SchedulingAuditEntry;
} | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
};
/** #1438: input to atomically end a stale or dormant running assignment without waking its member session. */
export interface EndStaleAssignmentInput {
    readonly operationId: string;
    readonly ticketId: string;
    readonly run: string;
    readonly reason: string;
    readonly endedReason: StaleEndedReason;
    readonly actor: string;
    readonly approval?: string;
    readonly memberLoaded: boolean;
    /** #1438: end an active turn as well (the host cancels the in-memory turn after commit). */
    readonly force?: boolean;
    readonly at: string;
}
/** #1438: result of the single authoritative durable stale-assignment commit (`committed-pending-reconcile`). */
export type EndStaleAssignmentResult = {
    readonly ok: true;
    readonly ended: boolean;
    readonly idempotent: boolean;
    readonly releasedSlot: boolean;
    readonly record: SlotReleaseRecord;
} | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
};
/** #965: persisted scheduling priority state for an open ticket. */
export interface TicketPriorityState {
    readonly priority: TicketPriority;
    readonly reason: string;
    readonly by: string;
    readonly at: string;
    readonly approval?: string;
}
/** #965: persisted auditable record of a pre-dispatch priority or seat-designation change. */
export interface SchedulingAuditEntry {
    readonly id: string;
    readonly ticketId: string;
    readonly at: string;
    readonly actor: string;
    readonly reason: string;
    readonly approval?: string;
    readonly before: {
        readonly priority: TicketPriority;
        readonly member?: string;
    };
    readonly after: {
        readonly priority: TicketPriority;
        readonly member?: string;
    };
}
/** #965: input to an atomic, idempotent pre-dispatch scheduling update. */
export interface ApplySchedulingInput {
    readonly ticketId: string;
    readonly priority?: TicketPriority;
    /** `string`: designate that seat; `null`: clear seat designation; `undefined`: leave unchanged. */
    readonly member?: string | null;
    readonly reason: string;
    readonly actor: string;
    readonly approval?: string;
    readonly at: string;
}
/** #965: result of an atomic pre-dispatch scheduling update. */
export interface ApplySchedulingResult {
    readonly changed: boolean;
    readonly before: {
        readonly priority: TicketPriority;
        readonly member?: string;
    };
    readonly after: {
        readonly priority: TicketPriority;
        readonly member?: string;
    };
    readonly audit?: SchedulingAuditEntry;
}
/** #990: upper bound on per-member causal claim caches for inactive/removed members. */
export declare const EXECUTOR_MEMBER_CACHE_CAP = 512;
export declare class MemberExecutor implements Executor {
    private readonly d;
    private bindings;
    /** Assignments whose member handed off: still running for the engine, holding no slot until an Input brings them back. */
    private parked;
    /** Members stopped mid-turn, until the turn ends: a late report of the old turn must not meet a new ticket. */
    private readonly stopping;
    /** The ticket whose stop cancelled each stopping member's turn, for the tool guard's receipt. */
    private readonly stoppedOn;
    /** #1438 review: force-end holds bound to the cancelled (ticket, run); only that run's idle releases it. */
    private readonly staleStopping;
    /** A member whose ticket the owner stopped mid-turn: its tool calls are refused until that turn ends. */
    haltedBy(member: string): string | undefined;
    /** Members idle with shell jobs still running, since when: nothing is decided about their ticket until the jobs end. */
    private readonly background;
    /** Failed turns retried so far, by Assignment; while a retry waits, the idle that follows the failure ends nothing. */
    private readonly retries;
    private readonly resuming;
    /** The repository each open ticket was accepted for (`owner/name`); a ticket not here runs on any member. */
    private ticketRepos;
    /** #1125 S3: structured team decision card IDs bound to an open ticket at accept/attach/split time. */
    private ticketCards;
    /** #983: immutable Host workspace at dispatch, not the member's later cwd; absent old snapshots grant nothing. */
    private assignmentWorkspaces;
    /** The member a ticket stays with. `named`: the router chose it, so the ticket waits for it (design D5); otherwise it is where the ticket last ran (D7). */
    private ticketMembers;
    /** #965: explicit scheduling priority per open ticket (absent means `normal`). */
    private ticketPriorities;
    /** #965: persisted audit trail of scheduling priority and seat-designation changes. */
    private schedulingAudit;
    /** #965 T08: persisted authoritative delivery-release & supersede records. */
    private slotReleases;
    /** #1265: by ticket, the Assignments left without a seat until their person answers. */
    private unbound;
    /** #965 T08: consumed run generations (delivery-released or superseded) for stale-callback & replay isolation. */
    private consumedRuns;
    /** #1438: unloaded members whose stale assignment was ended; kept out of auto-launch until actually loaded again. */
    private readonly dormantUnloaded;
    /** #1268: pre-restart preferred member per open ticket whose running assignment was interrupted by `hostRestarted`. */
    private restartOrigin;
    /** #1268: pre-restart run ids from `hostRestarted` assignments so reports with old run ids land on the restarted assignment. */
    private restartedRuns;
    /** #965 T08: host-persisted formal report/PR delivery witnesses keyed by run id. */
    private runDeliveries;
    /** #965 T08 Rule A: host-observed PR/merge snapshots keyed by `${ticketId}\0${thread}` (never set by member report). */
    private hostPrObservations;
    /** #965: consecutive `priority` launches while a `normal` ticket was waiting; bounds priority burst to PRIORITY_QUOTA. */
    private priorityStreak;
    /**
     * market N1c: the member each ticket last ran on, kept after the ticket ends (ticketMembers is not), so the ending
     * receipt can name who did the work. Pruned to tickets the store still keeps, newest LAST_MEMBERS_CAP.
     */
    private lastMembers;
    /** Members leaving the team right now (design v5: removed from the canvas): their stop notice says why. */
    private readonly leaving;
    /** Assignments waiting for a free member, oldest first. */
    private waiting;
    /**
     * The last refused delivery of each waiting Assignment (#744 review R1): a free member whose delivery keeps being refused
     * leaves the Assignment waiting, which would otherwise read as `launching` for as long as it lasts. In memory only.
     */
    private readonly refused;
    /** One launch loop at a time, so two launches never bind one slot; a request during a run runs it again. */
    private launching;
    private launchAgain;
    /** One delivery at a time per Assignment: the retry never sends what a delivery in flight is sending. */
    private readonly delivering;
    /** #751: a member's card is in flight; claims/idle are kept under this exact binding until its answer arrives. */
    private readonly assigning;
    private closed;
    private readonly deliverAgain;
    /**
     * #1142: the causal number of the last Input card sent to each Assignment. While that card may still wait in the member's
     * queue, new Inputs stay undelivered and go out as one card once it is taken in, so a member's queue holds at most one
     * untaken Input card per ticket. #1565: a queue the host can read decides alone (nothing ahead of a new card: taken in;
     * an idle seat's counts as nothing, since the card wakes it, after any maintenance); one it cannot read, the member's
     * claim (its last claim is causally older: not taken). Memory only: after a restart the first Input goes out as before.
     */
    private readonly inputSentSeq;
    /**
     * #742: a quiet turn end that settle() set aside because an Input delivery to its Assignment was still in flight. Kept
     * with the exact binding and the member's last claim before that idle, and replayed once the delivery chain finishes
     * only when that claim took the delivered Input in; a later claim, idle, stop or rebinding drops it. In memory only.
     */
    private readonly deferredIdle;
    /**
     * #745 review R2: a causal order for claims and sends, never wall-clock milliseconds (two events in one millisecond are
     * not ordered by Date.now()). Each real claim and each Input send takes the next number. In memory only.
     */
    private causal;
    /** The causal number of each member's last real claim (memberRead from the host). */
    private readonly claimSeq;
    /**
     * #745 review R1: the latest real send (or a failure) across one Assignment's whole delivery chain, so an empty last pass
     * (a scan that found nothing new) never erases the send boundary an earlier pass of the same chain crossed.
     */
    private readonly chainSent;
    private lastRetry;
    /** When each member's session last took a message into its history (memberRead), for a claim that beats the delivery record. */
    private readonly claimedAt;
    constructor(d: MemberExecutorDeps);
    /** Tickets whose directory the prepare command has made (R1: once per ticket). */
    private prepared;
    /** #notes: when each note Input was handed to a member and when its session took it in; a note carries no such time upstream. */
    private noteRecords;
    /** Note Inputs folded into an assignment card still in flight, by assignment. */
    private readonly cardNotes;
    /** #1261: the other Inputs each assignment card carries, until it is accepted. */
    private readonly cardInputs;
    /** Assignments whose ticket is being prepared: their card is not out yet, and what arrives meanwhile goes in it. */
    private readonly beingPrepared;
    /** The host-side delivery and read times of a ticket's note Inputs. */
    noteTimes(ticketId: string): Readonly<Record<string, {
        deliveredAt: string;
        readAt?: string;
    }>>;
    /** Keep refused inputs in the ticket ledger, without letting them occupy a closed member's slot. */
    private deliverableInputs;
    /** Pending note Inputs of a ticket as card lines; their ids are remembered for the assignment so the card counts as their delivery. */
    private pendingNoteLines;
    /** The card carrying the notes was accepted: those notes are delivered now, and not sent again. */
    private notesCarded;
    /**
     * #1261: the other messages waiting on the ticket go in the assignment card too. A host queues each followup for its own
     * turn, so a second card would wait behind the turn that takes the assignment, and a ticket that ended in that turn would
     * hand the message back to be routed to it again.
     */
    private pendingInputLines;
    /**
     * The card was accepted: what it carried is delivered with it. `sent` is the card's causal number: a claim after it took
     * the card in, even one that arrived before the delivery was recorded.
     */
    private carded;
    private recordNotes;
    private load;
    private save;
    /**
     * #990: drop per-assignment in-memory entries once an assignment is no longer bound, parked, waiting, unbound,
     * assigning, delivering or preparing — normal completion (`ready`/`failed`/`dropped`) previously left `inputSentSeq`,
     * `chainSent`, `retries`, `cardInputs`, `deferredIdle`, `resuming` and `refused` growing without bound.
     */
    private pruneAssignmentCaches;
    /** #990: bound per-member claim maps once inactive/disposed members push them past EXECUTOR_MEMBER_CACHE_CAP. */
    private pruneMemberCaches;
    /** #990: whether `member` currently holds any bound, parked, or in-flight assigning work. */
    hasActiveWork(member: string): boolean;
    /** #990: reclaim per-member in-memory tracking once a session is disposed and holds no active/parked/assigning work. */
    forgetMember(member: string): void;
    /** #990: read-only sizes of member-scoped and note-card caches (diagnostics and memory-bound regressions). */
    memberCacheSizes(): {
        readonly cardNotes: number;
        readonly claimSeq: number;
        readonly claimedAt: number;
    };
    /** #990: read-only sizes of per-assignment in-memory caches (diagnostics and memory-bound regression tests). */
    inMemoryCacheSizes(): {
        readonly inputSentSeq: number;
        readonly chainSent: number;
        readonly retries: number;
        readonly cardInputs: number;
        readonly deferredIdle: number;
        readonly resuming: number;
        readonly refused: number;
    };
    /** A member is leaving the team (removed from the canvas): the stop its Assignment gets next says so. */
    removing(member: string): void;
    /** The ticket bound to a member, if any. */
    bindingOf(member: string): Binding | undefined;
    /** #1051: a member's sole parked binding, or undefined when it holds zero or more than one parked ticket. */
    soleParkedOf(member: string): Binding | undefined;
    /** A member's hold on one ticket, running or parked: a report names its ticket, so a late turn cannot report on the next one. */
    bindingFor(member: string, ticketId: string): Binding | undefined;
    /**
     * #1051: restore a missing executor binding for a persisted open `running` assignment during restart recovery.
     * Idempotent: if a binding already exists for `assignment.id` in `bindings` or `parked`, it is returned unchanged.
     */
    rebindRunning(ticket: Ticket, assignment: Assignment, member: string, mode: 'parked' | 'active'): Binding;
    /** #1051: drop any active or parked binding for an assignment that restart interruption just ended. */
    dropBinding(assignmentId: string): void;
    /** #1420: the distinct workspaces captured for the current assignments (read-only; the ticket-directory view scans them). */
    capturedWorkspaces(): string[];
    /** The original dispatched workspace; old bindings never acquire a scope from a later cwd. */
    workspaceFor(member: string, ticketId: string): string | undefined;
    private captureWorkspace;
    /**
     * #1420 A: the ticket directory a member is told to use, if any. A local member's is made in its workspace
     * before the card goes out and named only once made: where it cannot be (a link or a file in the way, no workspace),
     * the card names none rather than that path. A remote member, and any member where the host holds no directory open
     * (Windows), is told the path in its own workspace, to make itself under its own sandbox. An id that cannot stand as
     * a path segment gets none.
     */
    private ticketDirFor;
    /** Every binding (for the workbench). */
    list(): readonly Binding[];
    /** A holder or a dispatch in flight rules out an orphaned running ticket. */
    holdsOrLaunches(ticketId: string): boolean;
    /**
     * Every open ticket a member owns now: running, parked waiting on a person, or named for it and not yet launched
     * (#741 review R2: retiring a member checks all three; bindingOf keeps its active-only meaning).
     */
    ticketsOf(member: string): string[];
    /**
     * #1525: waiting tickets whose last card this member refused, a cold member's included: the team offers them to it again.
     * One kept for another member since (the router or the owner named it) goes to that member alone, as free() keeps it, so
     * it no longer counts for this one (review of #1569, N1).
     */
    offeredTo(member: string): string[];
    /** #1268: follow `move-seat` replacements only when `member` is absent from the active pool so live members are never hijacked. */
    private resolvePreferred;
    /**
     * #1268: true iff the ticket's latest assignment was reached from `fromAssignmentId` solely through consecutive
     * `hostRestarted` interruptions. Any non-restart retry/failure/reassignment breaks the chain so pre-restart
     * reports can never complete a later assignment.
     */
    private isContinuousHostRestartChain;
    /** #1268: drop restart-origin affinity and pre-restart run mappings for a ticket (e.g. after explicit reassignment or supersede). */
    private clearRestartOrigin;
    /** #1268: record in-memory pre-restart member affinity and old run mapping when a running assignment ends with `hostRestarted`. */
    private recordRestartInterrupted;
    /** #1268: persist pre-restart affinity & old run mapping after an orphaned running assignment is interrupted by `hostRestarted`. */
    noteRestartInterrupted(ticketId: string, member: string, fromAssignmentId: string, oldRun?: string): void;
    /** #1268: remap persisted member affinity/history when a seat moves from `from` to `to` via `move-seat`. */
    remapMember(from: string, to: string): void;
    /** #1268: whether `member` still owns the pre-restart affinity for open `ticketId` on a continuous `hostRestarted` chain. */
    private canUseRestartOrigin;
    /**
     * #1268: locate a post-restart `pending` assignment waiting for `member` (either by explicit `ticketId`, or when
     * `ticketId` is omitted and `member` has a unique eligible restart-pending ticket).
     */
    restartPendingFor(member: string, ticketId?: string): {
        readonly ticket: Ticket;
        readonly assignment: Assignment;
    } | undefined;
    /**
     * #1268: atomically bind a post-restart `pending` assignment to its original (or `move-seat` successor) member so a
     * pre-restart report can land on the current assignment. Uses an active slot when the member and team cap have room,
     * or a parked binding when the member is currently busy on another ticket (preserving concurrency invariants).
     */
    claimPendingForRestart(ticket: Ticket, assignment: Assignment, member: string): {
        readonly binding: Binding;
        readonly rollback: () => void;
    };
    /** #1268: members specifically preferred by another currently-waiting ticket (named or restarted), so un-designated tickets pick idle peers first. */
    private preferredWaitingMembers;
    /** Members with no ticket bound — for a ticket of a repository, only that repository's members. */
    private free;
    private available;
    /** The repository a ticket was accepted for. */
    repoOfTicket(ticketId: string): string | undefined;
    /** #1125 S3: structured team decision card IDs bound to an open ticket (defensive copy). */
    decisionCardsOfTicket(ticketId: string): readonly string[];
    /** #1125 S3: persist structured team decision card bindings on an open ticket (additive, deduplicated, capped at 16). */
    setDecisionCards(ticketId: string, cardIds: readonly string[]): readonly string[];
    /**
     * Record the repository the router accepted a ticket for, before its first Assignment launches (the engine queues it
     * through start; the launch runs on a microtask after the accept returns).
     */
    setRepo(ticketId: string, repo: string): void;
    /** The member the router named for a ticket (design D5). It waits for that member and goes to nobody else. */
    setMember(ticketId: string, member: string): void;
    /** Put back the member a ticket was named for before a refused reassignment (absent: none). */
    restoreMember(ticketId: string, before: {
        member: string;
        named: boolean;
        ownerNamed?: boolean;
    } | undefined): void;
    /** Named dispatch N4: the ticket is no longer kept for a member (the requester chose another one). */
    clearMember(ticketId: string): void;
    ownerDesignated(ticketId: string, member: string): boolean;
    /** An interrupted assignment continues on its previously bound seat, including after deferred preparation. */
    continuingAfterRestart(ticketId: string, member: string): boolean;
    memberOfTicket(ticketId: string): {
        member: string;
        named: boolean;
        ownerNamed?: boolean;
    } | undefined;
    /** #965: current scheduling priority of a ticket (`normal` when unset). */
    priorityOf(ticketId: string): TicketPriority;
    /** #965: persisted priority state (including reason, actor, timestamp and optional approval). */
    priorityStateOf(ticketId: string): TicketPriorityState | undefined;
    /** #965: all open ticket priority records, for host state projection. */
    priorities(): Readonly<Record<string, TicketPriorityState>>;
    /** #965: persisted scheduling audit trail (newest last), optionally filtered to one ticket. */
    schedulingAuditList(ticketId?: string): readonly SchedulingAuditEntry[];
    /**
     * #965: atomically and idempotently apply a pre-dispatch priority and/or named-seat decision, persisting both the new
     * state and an auditable before/after record before triggering launch. A no-op repeats nothing.
     */
    applyScheduling(input: ApplySchedulingInput): ApplySchedulingResult;
    /** #965 T08: whether a member currently holds background shell jobs that keep its slot busy. */
    hasBackgroundJobs(member: string): boolean;
    /** #965 T08: whether an assignment currently has an input delivery chain in flight. */
    isDelivering(assignmentId: string): boolean;
    /** #965 T08: whether an assignment is currently in transient-error retry backoff. */
    isResuming(assignmentId: string): boolean;
    /** #1438: whether a member currently has tracked background shell jobs. */
    hasBackground(member: string): boolean;
    /** #1438: locate the live active or parked binding for an open ticket, if any. */
    findBindingForTicket(ticketId: string): {
        readonly binding: Binding;
        readonly active: boolean;
    } | undefined;
    /** #965 T08: lookup whether a run generation has already been consumed by a delivery release or supersede. */
    isRunConsumed(run: string): ConsumedRun | undefined;
    /** #965 T08: persisted delivery-release and supersede records, optionally filtered by ticket id. */
    slotReleaseRecords(ticketId?: string): readonly SlotReleaseRecord[];
    /** #965 T08: look up a persisted slot-release or supersede record by idempotency operationId. */
    slotReleaseByOperation(operationId: string): SlotReleaseRecord | undefined;
    /** #965 T08 Rule A: persist host-verified formal report/PR delivery witness for a specific run generation. */
    recordRunDeliveryWitness(witness: RunDeliveryWitness): void;
    /** #965 T08 Rule A: look up host-persisted formal delivery witness for a run generation. */
    runDeliveryWitnessOf(run: string): RunDeliveryWitness | undefined;
    /** #965 T08 Rule A: persist host-observed PR/merge snapshot (never writable by member report). */
    recordHostPrObservation(obs: HostPrObservation): void;
    /** #965 T08 Rule A: look up host-observed PR/merge snapshot for a ticket and thread. */
    hostPrObservationOf(ticketId: string, thread: string): HostPrObservation | undefined;
    /** #965 T08 Rule A: check whether a host review task was already consumed by a prior delivery slot release on a different run. */
    isReviewTaskConsumed(task: string, forRun?: string): boolean;
    /** #965 T08 Rule B: all committed supersede records awaiting ticket-store alignment. */
    pendingSupersedes(): readonly SlotReleaseRecord[];
    /** #1438: all committed stale-assignment records awaiting ticket-store alignment. */
    pendingStaleAssignments(): readonly SlotReleaseRecord[];
    /** #965 T08 Rule B / #1438: true while any authoritative supersede or stale-assignment commit has not converged to `completed`. */
    hasPendingReconcile(): boolean;
    /**
     * #965 T08 Rule A/B: once a member or ticket has had a run generation consumed by T08, un-attributed (`run === undefined`)
     * reports or turn callbacks cannot safely disambiguate old vs. new generation and must reconcile-only.
     */
    requiresRunAttribution(member: string, ticketId?: string): boolean;
    /**
     * #965 T08: separate projection of active execution-slot occupancy vs. open parked business tickets for one member,
     * preserving backward-compatible `loadOf()` semantics for roster reporting.
     */
    slotStateOf(member: string): MemberSlotProjection;
    /** #1281: remember, on each of these tickets' bindings of this member, that a prompt outside the ticket reached the seat. */
    markProxied(member: string, ticketIds: readonly string[]): void;
    /** #965 T08: separate slot-occupancy projections across all configured members. */
    slotProjections(): readonly MemberSlotProjection[];
    /**
     * #965 T08 Rule A: verify whether a report/callback naming `run` still matches the live unconsumed binding.
     * #1268: a pre-restart `hostRestarted` run from the original (or `move-seat` successor) member resolves onto the
     * current live binding or reports `restart-pending` when the restarted assignment is still waiting for that member.
     * Any consumed or mismatched run is reported as `stale: true` so late callbacks reconcile without touching newer work.
     */
    checkRun(member: string, ticketId: string | undefined, run: string): {
        readonly ok: true;
        readonly binding: Binding;
    } | {
        readonly ok: false;
        readonly stale: false;
        readonly reason: 'restart-pending';
        readonly ticketId: string;
        readonly assignmentId: string;
    } | {
        readonly ok: false;
        readonly stale: true;
        readonly reason: 'run-consumed' | 'run-mismatch';
        readonly consumed?: ConsumedRun;
    };
    /**
     * #965 T08 Rule A: atomically release an active execution slot after verifiable formal technical delivery,
     * parking the assignment so business/PR/approval state stays open while the freed slot dispatches the next queued ticket.
     * Caller MUST name exact `assignmentId` and `run`.
     */
    releaseDeliveredSlot(input: ReleaseDeliveredSlotInput): ReleaseDeliveredSlotResult;
    /** #1265: whether this Assignment was left without a seat on purpose, so nothing may bind it back or call it lost. */
    isUnbound(assignmentId: string): boolean;
    /**
     * #1265: why a ticket cannot give its seat back and stay blocked, or the binding it would give back. Only a ticket whose
     * member reported `blocked` and that still waits for a person qualifies.
     */
    unbindable(ticketId: string): {
        readonly ok: true;
        readonly binding: Binding;
    } | {
        readonly ok: false;
        readonly code: string;
        readonly error: string;
    };
    /**
     * #1265: take a blocked ticket off its seat and leave it blocked. The binding is dropped (running or parked), its run is
     * consumed so a late callback changes nothing, and the Assignment is dispatched anew only after a person answers.
     */
    unbindBlocked(input: {
        readonly ticketId: string;
        readonly actor: string;
        readonly reason: string;
        readonly approval?: string;
        readonly at: string;
    }): {
        readonly ok: true;
        readonly unbound: boolean;
        readonly member: string;
        readonly record?: SlotReleaseRecord;
    } | {
        readonly ok: false;
        readonly code: string;
        readonly error: string;
    };
    /**
     * #965 T08 Rule B: single authoritative durable commit point for authorized supersede.
     * Pre-commit failures leave all state untouched; once `save()` succeeds, the record persists with
     * `status: 'committed-pending-reconcile'`, blocking all scheduling until host-side ticket alignment converges via
     * `markSupersedeCompleted()`.
     */
    applySupersede(input: SupersedeBindingInput): SupersedeBindingResult;
    /**
     * #965 T08 Rule B: transition a committed supersede record from `committed-pending-reconcile` to `completed` once
     * ticket-store alignment has persisted. Fails closed on save error so scheduling remains blocked until durable.
     */
    markSupersedeCompleted(operationId: string, at: string): {
        readonly ok: true;
        readonly record: SlotReleaseRecord;
    } | {
        readonly ok: false;
        readonly error: string;
    };
    /** #965 T08 Rule B: record latest alignment failure while keeping `status: 'committed-pending-reconcile'` and scheduling blocked. */
    recordSupersedeReconcileError(operationId: string, error: string): SlotReleaseRecord | undefined;
    /**
     * #1438: single authoritative durable commit point for ending a stale/dormant running assignment without waking its
     * member session. Pre-commit failures leave all state untouched; once `save()` succeeds, the record persists with
     * `status: 'committed-pending-reconcile'` until host-side assignment alignment converges via
     * `markStaleAssignmentCompleted()`.
     */
    applyEndStaleAssignment(input: EndStaleAssignmentInput): EndStaleAssignmentResult;
    /** #1438: mark a member as dormant/unloaded after recovery reconciliation so launch() does not wake it until loaded. */
    markDormantUnloaded(member: string): void;
    /** #1438: persist whether the active-turn cancellation was accepted before alignment completes. */
    recordStaleAssignmentCancel(operationId: string, cancelRequested: boolean): SlotReleaseRecord | undefined;
    /** #1438: hold a force-ended member out of the pool until its cancelled turn settles. */
    markStaleAssignmentStopping(member: string, ticketId: string, run?: string): void;
    /** #1438: mark a committed stale-assignment record `completed` once ticket-store alignment has persisted. */
    markStaleAssignmentCompleted(operationId: string, at: string): {
        readonly ok: true;
        readonly record: SlotReleaseRecord;
    } | {
        readonly ok: false;
        readonly error: string;
    };
    /** #1438: record latest ticket-store alignment failure while keeping `status: 'committed-pending-reconcile'`. */
    recordStaleAssignmentReconcileError(operationId: string, error: string): SlotReleaseRecord | undefined;
    /**
     * #965: effective launch order over waiting assignments.
     * Priority tickets precede normal tickets with stable FIFO within each tier; after PRIORITY_QUOTA consecutive priority
     * launches while normal tickets waited, the oldest waiting normal ticket is placed first to prevent starvation.
     */
    private orderedWaiting;
    /**
     * Why each waiting Assignment has not launched, in effective launch order (field report 2026-11-19: eleven tickets sat
     * queued for days beside four idle members, and nobody could see what they waited for). `launching` means a member is
     * free for it and no delivery to it has been refused yet; `delivery-refused` means one was (#744 review R1), with the
     * member last tried.
     */
    queued(): QueuedAssignment[];
    /**
     * A member's load for the roster report (superagent-market-progress-roster P3): the tickets it holds (running or
     * parked), the tickets queued for it, and when its latest hold began. Blocked and waiting count the current report
     * on each held assignment, so an earlier assignment's report cannot carry over to a new holder.
     */
    loadOf(member: string): {
        active: number;
        queued: number;
        blocked: number;
        waiting: number;
        since?: string;
    };
    /** How many tickets wait for a member ahead of this one; undefined when it is not waiting (superagent-market-progress-roster P1). */
    queueAhead(ticketId: string): number | undefined;
    /** The member a ticket last ran on, also after it ended (market N1c). */
    lastMemberOf(ticketId: string): string | undefined;
    /**
     * The team's members changed. A ticket that merely last ran on a member who left is free to go anywhere; one the router
     * named a departed member for waits, and is returned so the router can choose again (design D7a).
     */
    membersLeft(pool: ReadonlySet<string>): string[];
    /** #1438: record a pending assignment as waiting without scheduling an unguarded microtask launch. */
    enqueueWaiting(ticket: Ticket, assignment: Assignment): void;
    start(ticket: Ticket, assignment: Assignment): void;
    /** Launch waiting Assignments on free members, oldest first, while both exist. */
    launch(options?: {
        readonly skipMembers?: ReadonlySet<string>;
    }): void;
    /** The periodic retry (upstream retries launches and deliveries): an assignment or Input a failed delivery left behind goes out again. */
    tick(): void;
    /** Inputs still undelivered on the Assignments that run (held while paused or awaiting supersede reconciliation, or left by a failed delivery). */
    private redeliver;
    private tryDeliver;
    /** An assignment adapter's exception is not proof of non-delivery; only an explicit false permits another send. */
    private sendAssignment;
    /** Persist uncertainty without replacing a real report or authorizing automatic redelivery. */
    private holdUnknownCard;
    private launchLoop;
    /** What preparing a ticket for this member needs, or undefined when nothing is to be prepared (R1, R4). */
    private preparationFor;
    /**
     * #965 T08 Rule B: unified durable card delivery for prepared & deferred-after-reconcile assignments.
     * Transitions durably through `sending` before sending so:
     * - `accepted` (`true`): durably clears `card`/`deferredAssign` (confirmed);
     * - `refused` (`false`, confirmed not-sent): records `deliveryFailed` and restores `deferredAssign: true` (never dropped);
     * - `unknown` (thrown/non-boolean, or crash while `card === 'sending'`): holds `card: 'unknown'` for reconciliation and NEVER auto-replays.
     */
    private deliverPreparedAssignment;
    /** R1–R3: run the prepare command for a bound ticket, then hand the member its card; a failure frees the member. */
    private prepareThenAssign;
    deliver(ticket: Ticket, assignment: Assignment): void;
    /** Sends the Assignment's undelivered Inputs: the send's causal number, undefined when nothing was sent, or 'failed'. */
    private deliverNow;
    /**
     * #742: the delivery chain of an Assignment finished; a quiet idle settle() set aside meanwhile settles now when it still
     * applies — same binding, nothing left undelivered, and the turn that ended had taken the last sent Input in (its claim
     * came causally after the chain's last send). Otherwise the Input wakes a new turn whose own end decides, and the old
     * idle is dropped. `sent` is the whole chain's: undefined only when no pass of it sent anything.
     */
    private replayIdle;
    /** Drops the set-aside idle of a member's Assignments: a newer turn, stop or rebinding of it supersedes the old fact. */
    private dropDeferredIdle;
    stop(ticket: Ticket, assignment: Assignment, reason: string): void;
    /** The member's session took a message into its history: the Inputs delivered to its assignment so far count as read. */
    memberRead(member: string, expectedRun?: string): void;
    /** What arrived behind a member's last Input card goes out as one card, once `deliver` no longer holds it (#1142, #1565). */
    private sendHeldInput;
    private markRead;
    /** What was delivered to this binding's assignment so far counts as read. */
    private recordRead;
    /** The member's turn ended: Inputs delivered to it before now count as read, and the engine hears the turn end. */
    memberIdle(member: string, turn?: MemberTurn, expectedRun?: string): void;
    /** The turn ended with nothing left running: a handoff parks the Assignment; a turn that said nothing formal reports `waiting` (upstream). */
    private settle;
    /** The member's turn failed: a passing failure goes on after a backoff (upstream, three times); any other fails the ticket for a person. */
    memberError(member: string, error: unknown, expectedRun?: string): void;
    /** Stop this instance's pending card completions from mutating state after the host has stopped. */
    close(): void;
    /** Restore normal runs through upstream interruption handling; unknown card sends stay held for explicit reconciliation. */
    recover(): void;
}
/**
 * A waiting Assignment and what holds it: the member it is kept for (busy, or no longer in the pool), the repository
 * none of whose members is free or present, every member busy, or the team's concurrency cap.
 */
export interface QueuedAssignment {
    readonly ticketId: string;
    readonly assignmentId: string;
    /** #965: effective scheduling priority of this queued ticket (`normal` or `priority`). */
    readonly priority: TicketPriority;
    /** #965: persisted scheduling priority metadata when explicitly set or revoked. */
    readonly priorityReason?: string;
    readonly priorityBy?: string;
    readonly priorityAt?: string;
    readonly priorityApproval?: string;
    /** #965: the seat this ticket was named for. `member` below is whom the reason is about, which is not always that. */
    readonly designated?: string;
    /** `all-excluded` (ticket 877ca64f): every member who could take it is one the owner took this work off; `member` names one. */
    readonly reason: 'launching' | 'paused' | 'reconcile-blocked' | 'delivery-refused' | 'member-busy' | 'member-absent' | 'no-repo-member' | 'repo-busy' | 'all-busy' | 'at-cap' | 'all-excluded';
    readonly member?: string;
    readonly repo?: string;
    /** For `delivery-refused`: when the last delivery was refused. */
    readonly refusedAt?: string;
}
/** #1420 A: the folder in a member's workspace that holds each ticket's own directory, by the month the ticket was created. */
export declare const TICKET_DIR_FOLDER = "a2a-tickets";
export declare const TICKET_DIR_WRITER = "superagent host (#1420)";
/**
 * #1420 A: a ticket's own directory, relative to the member's workspace: a2a-tickets/<yyyy-mm it was created>/<ticket id>;
 * undefined for an id that cannot stand as one path segment. Every path to a ticket's directory is built here.
 */
export declare function ticketDirRelative(ticket: Pick<Ticket, 'id' | 'createdAt'>): string | undefined;
/**
 * #1420 A: make a local member's ticket directory, with a ticket.json that names the ticket, the team ('' is the primary
 * team, as the stock sweep writes it), the member and when it was created (never its title). Returns the absolute path,
 * or undefined when the workspace is unknown or not a directory, when a link or a file stands on the way under it, when
 * the host cannot hold a directory open here (held-dir.ts), or when the path no longer leads to what was made. Each
 * level is made in the one held before it and ticket.json in the last, so nothing is made or written outside the
 * workspace whatever a level is swapped for meanwhile; the path is handed out only after it is checked to lead there.
 * What is already there stays as it is.
 */
export declare function makeTicketDir(workspace: string | undefined, ticket: Pick<Ticket, 'id' | 'createdAt'>, member: string, team?: string): string | undefined;
/** The first message a member gets for a ticket: what it may do, bounded by its Mandate, and how to report. */
export declare function assignmentCard(ticket: Ticket, trigger: MemberExecutorDeps['trigger'], repo?: string, notes?: readonly string[], pending?: readonly string[], run?: string, decisionCards?: readonly string[], opts?: {
    readonly a2aRoot?: boolean;
    readonly ticketDir?: string;
}): string;
/** Inputs that reached the ticket after its assignment: later messages, policy changes, notes. */
/**
 * A team-settings change as the member reads it: what changed for the work this ticket was accepted on. It informs (as
 * upstream's policy-changed input does); it neither stops nor widens the ticket — a person stops a ticket.
 * @param effect - the ticket's PolicyEffect.
 * @param opts - structural rendering options (`a2aRoot` when the member holds guarded `a2a-tools/1`).
 * @returns card lines.
 */
export declare function policyChangedLines(effect: PolicyEffect | undefined, opts?: {
    readonly a2aRoot?: boolean;
}): string[];
export declare function inputsCard(ticket: Ticket, inputs: readonly TicketInput[], trigger: MemberExecutorDeps['trigger'], run?: string, opts?: {
    readonly a2aRoot?: boolean;
}): string;
export {};
