import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Config } from '../index.ts';
import type { A2aPeerCard } from '../types.ts';
import type { CardCacheEntry } from '../runtime.ts';
import { type OriginClaimVerdict } from '../origin-claim.ts';
import type { PeerStore } from '../peer-store.ts';
import type { JoinedSessions } from '../joined-store.ts';
import { type BlobStore } from '../blob-store.ts';
import type { SuperagentHost } from '../superagent/host/index.ts';
import type { SuperagentTeams } from '../superagent/host/teams.ts';
import { type TicketDirTeam } from '../superagent/host/ticket-dirs.ts';
import type { TicketDirRetireReport } from '../superagent/host/ticket-dir-retire.ts';
import { type OwnerClicks } from '../owner-clicks.ts';
import type { StaffingExecutor } from '../superagent/host/staffing.ts';
import type { SidebarSends } from '../sidebar-sends.ts';
import type { TranscriptCache } from '../session-log-page.ts';
import { type PeerStatusQuery } from '../superagent/host/peer-channel.ts';
/** What the superagent faces need from the host's closure. */
export interface SuperagentFaceDeps {
    readonly ctx: Context;
    readonly signPeerStatus?: (team: string, member: string, query: PeerStatusQuery, status: string) => string;
    readonly config: Config;
    readonly superagentHost: SuperagentHost;
    readonly superagentTeams: SuperagentTeams;
    readonly transcriptCache: TranscriptCache;
    /** #953: a canvas team's display label, when the owner set one. */
    readonly canvasLabel?: (canvas: string) => string | undefined;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: {
        readonly id?: unknown;
        readonly name?: unknown;
        readonly action?: unknown;
    }) => void, maxBytes?: number) => void;
    readonly recordActivity: (dir: 'in' | 'out' | 'fwd', team: string, peer: string, ok: boolean) => void;
    readonly routeTrunk: (args: {
        team: string;
        message: string;
        context_id?: string;
        async?: boolean;
    }, agent: Agent | undefined, signal: AbortSignal) => Promise<Record<string, unknown>>;
    readonly sessionNodes: ReadonlyMap<string, Agent>;
    /** Load a joined session that is not running, before something goes out in its name. */
    readonly awaken?: (id: string) => Promise<void>;
    readonly sessionPresetOf: (id: string) => string | undefined;
    readonly sessionTeamOf: (agent: Agent) => string;
    readonly joinedSessions: Pick<JoinedSessions, 'has'>;
    readonly archivedSessionFilter: () => ((id: string) => boolean) | undefined;
    readonly verifyOriginClaim: (req: IncomingMessage, options?: {
        readonly cli?: boolean;
        readonly rawBody?: Uint8Array;
    }) => Promise<OriginClaimVerdict>;
    readonly fetchPeerCard: (peer: string) => Promise<A2aPeerCard | undefined>;
    readonly peerStore: Pick<PeerStore, 'list'>;
    /** Written too: a remote team found while adding one is cached like any peer card. */
    readonly cardCache: Map<string, CardCacheEntry>;
    readonly ownCanvasFingerprint: string;
    readonly peerAdmissionLinkState: (peerUrl: string) => {
        link: 'linked' | 'stranger';
        verified: boolean;
    };
    /** #1477: this host reaches that one through a relay only, which carries no work for a team's members. */
    readonly relayedOnly: (peerUrl: string) => boolean;
    readonly blobStore: BlobStore;
    /** This host's own origin (for formatting file references staged via `/__dsh_a2a/superagent/decisions/file`). */
    readonly ownOrigin?: () => string;
    /** Staffing changes (S1a): the host's executor. */
    readonly staffing?: StaffingExecutor;
    /** The team tab's own sends to other instances and what came back for them. */
    readonly sidebarSends?: Pick<SidebarSends, 'register' | 'of'>;
    /**
     * superagent-root-team S5: link a root team's identity to the team's canvas as a requester pinned to its home host, so
     * the wire admits its deliveries from that host. A requested home must be a linked host listing the identity; without
     * one, the only linked host that lists it. A locally deposited identity needs no link.
     */
    readonly linkRequester?: (canvas: string, handle: string, home: unknown) => Promise<{
        ok: true;
        home?: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** #1420 slice 2b: the last pass over the ticket directories, shown beside the ticket-dirs view (absent when off). */
    readonly ticketDirRetire?: () => TicketDirRetireReport | undefined;
    /** The working directory of every seat that is loaded or sleeps. */
    readonly seatCwds: () => string[];
}
/**
 * The registry's teams as the ticket-dirs view and the retirer read them (#1420).
 * @param teams - the registry.
 * @returns each team's ledger visit, archive and captured workspaces.
 */
export declare function ticketDirTeams(teams: SuperagentTeams): TicketDirTeam[];
/**
 * Each live seat's working directory, as its session header has it.
 * @param sessionNodes - the live seats.
 * @returns their cwds.
 */
export declare function liveSeatCwds(sessionNodes: ReadonlyMap<string, Agent>): string[];
/**
 * #282 S1: map a superagent-face refusal code to one concrete next step the caller can take.
 * Every refusal carries exactly one `next`; none leaks tokens, delegate credentials or internal paths.
 */
export declare function superagentFaceRefusalNext(code: string, reason?: string): string;
/**
 * #282 S1: give one superagent-face refusal its `code` and its single `next`. Successful payloads pass through
 * untouched, so this is safe to wrap around every `send` of the face.
 */
export declare function superagentRefusal(status: number, value: unknown): unknown;
/**
 * Register every superagent face on the settled web server.
 * @param webServer - the host's web server.
 * @param d - what the faces need from the host.
 */
export declare function registerSuperagentFaces(webServer: WebServer, d: SuperagentFaceDeps): void;
/**
 * The owner-delegate faces, on every host, with superagent on or off: list, issue and revoke on the control route, and
 * (#933) terminal pairing — the owner allows or refuses a pairing there, while the terminal starts and polls on its own
 * open route.
 * @param webServer - the host's web server.
 * @param d - the context, the control-route guard, the body reader and the delegate store.
 */
export declare function registerOwnerDelegateFaces(webServer: WebServer, d: Pick<SuperagentFaceDeps, 'ctx' | 'controlRoute' | 'readJsonBody'> & {
    readonly ownerDelegatesPath: string;
    readonly ownerDelegatesAuditPath?: string;
    readonly clicks?: OwnerClicks;
}): void;
