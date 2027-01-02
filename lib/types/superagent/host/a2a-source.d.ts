import { type ReceiptSeat, type SendOptions } from '../a2a-watch.ts';
import type { Health, OutboundMessage, ReceiveResult, SourceContext, TicketView, Trigger } from '../source-types.ts';
/** The packaged CLI, from both src/superagent/host and lib/superagent/host. */
export declare const CLI_PATH: string;
/** The team identity's name; its handle is `<name>/<16 hex>`. */
export declare const TEAM_IDENTITY_NAME = "superagent-team";
export interface A2aSourceDeps {
    /** `<a2a home>/superagent`. */
    readonly dir: string;
    /** This host's own base URL, once the web server listens. */
    readonly homeUrl: () => string | undefined;
    /** The host's own API key (the CLI's control credential), if it has one. */
    readonly apiKey: () => string | undefined;
    /**
     * The origin this host publishes as its own (its card URL's). The team identity dials the host on loopback, which a host
     * whose originClaimUrl declares a tunnel or proxy does not accept as an audience; signing for the published origin binds
     * the claim to this very host either way.
     */
    readonly claimAudience?: () => string | undefined;
    /** superagent-root-team S5: the capabilities this team's identity declares on its card (a root: progress, seats, rework). */
    readonly declares?: () => readonly string[];
    readonly enabled: () => boolean;
    readonly receive: (trigger: Trigger) => ReceiveResult;
    readonly ticket: (id: string) => TicketView | undefined;
    /**
     * Whether `task` is the request a still-open ticket was accepted from, and no member report on it is ready: a reply on
     * that task then is a question or a notice, never the result the requester's formal receipt is kept for.
     */
    readonly resultPending?: (ticketId: string, task: string) => boolean;
    /** market N1c: the seat a ticket's receipts name as the one that took it up (its member, else the router). */
    readonly seatOf?: (ticketId: string) => ReceiptSeat | undefined;
    /** superagent-split S4: a split parent's parts and, once it ended, its outcome — every receipt for it carries them. */
    readonly splitOf?: (ticketId: string) => {
        tickets: readonly unknown[];
        outcome?: 'completed' | 'failed';
    } | undefined;
    /** market N1d: the answers a ticket's open question offers (from the member's question report) and the recommended one. */
    readonly choicesOf?: (ticketId: string) => SendOptions['choices'];
    readonly artifactsOf?: (ticketId: string, messageId: string) => SendOptions['artifacts'];
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
    /** Mailbox poll interval in seconds (a2a-watch default 15 here); tests shorten it. */
    readonly pollSeconds?: number;
    /** Tests point this at a stub. */
    readonly run?: (args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>;
    /**
     * Design v5 (D2): send a `receipt` or `route` on the canvas team's behalf from the host's own process face, when the
     * task came through the team's canvas address; stdout of the CLI contract, or undefined to run the CLI as before.
     */
    readonly teamSend?: (args: readonly string[], mailbox?: string) => Promise<string | undefined>;
}
/** One CLI run: stdout on exit 0, otherwise an Error carrying `exitCode` (a2a-watch reads it) and the stderr text. */
export declare function runCli(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string>;
/**
 * The refusal a `--json` run printed on stdout before exiting non-zero (its `error`, `next` and `task_id`): with `--json`
 * the CLI writes nothing to stderr, so this is the only reason there is.
 */
export declare function cliRefusal(stdout: unknown): {
    summary: string;
    error?: string;
    task?: string;
    delivery?: 'not-sent';
    refused?: true;
};
/** A route that did not go out: the reason the CLI gave and the task id it used, when it printed one. */
export declare class RouteRefused extends Error {
    readonly task?: string | undefined;
    readonly delivery?: "not-sent" | undefined;
    readonly refused?: true | undefined;
    constructor(message: string, task?: string | undefined, delivery?: "not-sent" | undefined, refused?: true | undefined);
}
export declare class A2aSource {
    private readonly d;
    private readonly identityDir;
    private readonly statePath;
    private stateValue;
    private readonly healthValue;
    private readonly kindValue;
    private controller;
    /** #1177 follow-up: every `init` run a caller started through ensureIdentity(), so stop() can end them all, not only the loop's. */
    private readonly identityRuns;
    private loop;
    readonly context: SourceContext;
    constructor(d: A2aSourceDeps);
    private loadState;
    private saveState;
    /** The environment of every CLI run: the team identity, this host, its key — and no operator A2A_* variable. */
    private env;
    private commands;
    /** The team's A2A address (the held identity's handle), once it exists. */
    get address(): string | undefined;
    get health(): Record<string, Health>;
    /**
     * Create the team identity on first use. `signal` is the Source's stop signal: aborting it kills the `init` child, so a
     * host that is disposed right after it started cannot have the child recreate the identity directory afterwards (the
     * full-verify temp-clean residue `team-cli`). A caller that passes none (the outbound sender, the review route) is
     * still ended by stop(): the run is registered here and stop() aborts it too.
     */
    ensureIdentity(signal?: AbortSignal): Promise<string>;
    /** Run a2a-watch's mailbox loop (deposit renewal + reads) until stopped. */
    start(): void;
    stop(): Promise<void>;
    /** Whether an Outbox message can go out on the a2a Channel at all (a reply mode and a real caller). */
    allowed(message: OutboundMessage): boolean;
    /**
     * superagent-market-progress-roster P1: one progress step to the requester of `address`'s task, on task
     * `progress-<task>-<n>`. Only through the team's host face, which sends it only to a caller that declares
     * progressReceipts: 'sent' (or already there), 'gone' (no face for this task, the caller declares nothing, or it is no
     * longer linked), or a thrown error (try again later).
     */
    progress(address: Record<string, string>, step: {
        n: number;
        state: string;
        summary: string;
        ahead?: number;
        tickets?: readonly unknown[];
        by?: ReceiptSeat;
    }): Promise<'sent' | 'gone'>;
    /**
     * superagent v4 (requester acknowledgement): tell an A2A requester its request became a ticket, with an `acknowledged`
     * receipt on task `ack-<task>`. The requester's row stays owed — the ticket's result receipt settles it — but leaves its
     * host's queue count and the 24-hour TTL. Not an Outbox message: the first Outbox message to a caller is its one formal
     * receipt (a2a-watch), which an acknowledgement must not take. Once per task: 'sent', 'already', 'gone' (never
     * deliverable: no reply mode, no real caller, an id no receipt can carry, a caller no longer linked), or a thrown
     * error (try again on a later pass).
     */
    acknowledge(address: Record<string, string>, text: string, by?: ReceiptSeat): Promise<'sent' | 'already' | 'gone'>;
    /**
     * Design D5: ask the owner's reviewer about a pull request. The address is the owner's and must still be linked. The task
     * id, or undefined when the reviewer is not linked; a thrown error is tried again on a later read.
     */
    askReview(address: string, text: string, context?: string): Promise<string | undefined>;
    /**
     * #877 (owner decision 2026-11-24): ask the reviewer with a task id recorded before the send, from the team identity, so
     * a retry after an unknown outcome reuses the same id and the send chain answers with the first result instead of a
     * second request. Refused before anything runs when the team identity changed since the id was recorded (as
     * askApproved). The reviewer must still be linked; undefined when not.
     */
    askReviewAs(address: string, text: string, task: string, sender: string): Promise<string | undefined>;
    /** Require the host's proof of an operator-established link and pinned home for a remote CLI target. */
    admitsOutboundCli(address: string): Promise<boolean>;
    /** Send one persisted approved outbound attempt; no automatic retry under another task id. */
    askApproved(address: string, text: string, task: string, sender: string): Promise<string | undefined>;
    /**
     * superagent-root-team S2: send to a child team from the team's identity. No admission precheck: that check asks
     * whether the address would be let into this identity's mailbox as a sender (right for a reviewer, who answers from
     * that address), while a child team answers from its host's face, never from its canvas address — the check said no
     * and nothing was sent (test host, 2026-11-12). The child's own admission of this identity still applies to the send.
     */
    routeAs(address: string, text: string, context?: string, task?: string, replayHeld?: boolean): Promise<string | undefined>;
    private refused;
    /**
     * superagent-root-team S5: when what this identity declares changed since it was last published (the team became a
     * root, or stopped being one), the next watch round publishes again instead of waiting for the renewal.
     */
    syncDeclarations(): void;
    /** Whether the A2A request `task` has had its one formal receipt (a2a-watch records it once it went out). */
    answered(task: string): boolean;
    /**
     * Send one Outbox message: 'sent', 'gone' (never deliverable), or a thrown error (retry later). The request a ticket was
     * accepted from keeps its one formal receipt for the result (acceptance run 3: a relayed question took it and settled
     * the acknowledged row): while the ticket is open with no ready report, a reply on that request — the member's question,
     * a notice — goes out as a follow-up in the same context, and the requester's row stays owed until the result settles
     * it. Whether or not the acknowledgement has gone out yet: it is sent asynchronously and may come second.
     */
    send(message: OutboundMessage, options?: Pick<SendOptions, 'outcome' | 'tickets' | 'artifacts' | 'resultArtifacts'>): Promise<'sent' | 'gone'>;
}
