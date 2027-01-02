/**
 * `/__dsh_a2a/superagent/builder` (#903 S1 + S2): the owner's user scope reaches this host's team builders.
 * - S1 (read-only): `GET ?view=inventory` is the builder's own inventory (`orgInventory`: named fields only, never
 *   credentials, admission lists, MCP servers, tool grants, GitHub settings or file paths); `GET ?view=builders` lists
 *   the builder sessions.
 * - S2 (drafting requests, no execution): `POST { action: 'request', builder, scene, text, plan? }` delivers a host-marked
 *   `owner-delegate` message into a live builder session to draft a blueprint; `POST { action: 'answer', id, text }`
 *   follows up on the same thread; `GET ?view=thread&id=<id>` reads the thread's messages, builder replies, and drafted
 *   blueprints synchronously. None of these ever count as owner consent under TB4/D10.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/builder
 */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IndexedEvents } from '../session-events.ts';
import { type DiffContext, type DiffTeamState, type InventoryInput } from '../superagent/host/builder-tools.ts';
import { type BuilderRequestStore } from '../superagent/host/builder-requests.ts';
import type { StaffingEntry } from '../superagent/host/staffing.ts';
import type { BuilderBlueprintCardState } from '../superagent/host/blueprint-audit.ts';
/**
 * #282 S1: map a builder-face refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export declare function builderRefusalNext(code: string): string;
export interface BuilderRequestFaceDeps {
    readonly store: BuilderRequestStore;
    /** Whether the session is a team builder that is loaded, or sleeps. */
    readonly isBuilder: (sessionId: string) => boolean;
    /** Load a builder that sleeps, and wait for it: what is delivered to it and read from it needs it loaded. */
    readonly awaken?: (sessionId: string) => Promise<void>;
    readonly deliver: (sessionId: string, message: UserMessage) => {
        ok: true;
    } | {
        ok: false;
        status: number;
        code: string;
        error: string;
    };
    readonly eventsOf: (sessionId: string) => IndexedEvents;
    readonly statusOf: (sessionId: string) => 'running' | 'idle' | 'offline';
}
export interface BuilderBlueprintFaceDeps {
    readonly getEntry: (id: string) => StaffingEntry | undefined;
    /** #903 Slice (5): every blueprint held by this node, so `view=plan` never truncates at the 20-item inventory cap. */
    readonly listEntries?: () => readonly StaffingEntry[];
    readonly teamRules: (team: string) => DiffTeamState | undefined;
    /** #968 I2: the host's current canvases and session state, so the page shows the same "现在" lines as the builder's tool. */
    readonly diffContext?: () => DiffContext;
    readonly ruleRevision: (teamId: string, scope: string) => number | undefined;
    readonly withdraw: (id: string, reason?: string) => {
        ok: true;
        entry: StaffingEntry;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** #903 P0 card: raise (or find) the node-local card of a blueprint that now holds a pass review. */
    readonly raiseCard?: (id: string) => {
        ok: true;
        card: string;
        reused?: true;
        superseded?: string;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** #903 P0 card / Slice 4: the card a blueprint has, with terminal & reconciliation state. */
    readonly cardOf?: (id: string) => BuilderBlueprintCardState | {
        readonly card: string;
        readonly state: string;
    } | undefined;
    readonly now?: () => number;
    /** #852 B0: this host's id (`<team>@<fingerprint>`) and, when it has one, a generation, for the read-only standing-authorization preview. Absent: the host binding is unprovable. */
    readonly hostIdentity?: () => {
        readonly id: string;
        readonly generation?: string;
    };
}
interface BuilderFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody?: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void;
    readonly inventory: () => InventoryInput;
    /**
     * #906 review B2: the builder sessions — loaded ones running the builder preset, and the ones the host noted earlier
     * that are not loaded now (`live: false`); a session holding a team role is never one.
     */
    readonly roster: () => ReadonlyArray<{
        readonly id: string;
        readonly live: boolean;
        readonly joined: boolean;
        readonly seenAt?: string;
    }>;
    readonly requests?: BuilderRequestFaceDeps;
    readonly blueprints?: BuilderBlueprintFaceDeps;
}
/**
 * Register the builder face.
 * @param server - the host's web server.
 * @param d - what the face needs.
 */
export declare function registerBuilderFace(server: WebServer, d: BuilderFaceDeps): void;
export {};
