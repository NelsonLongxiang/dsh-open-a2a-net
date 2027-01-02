/**
 * docs/design/superagent-team-mcp.md M1–M3, as the owner settled it on 2026-11-13: a team's MCP servers are team settings, and
 * the host calls them for its members with a short-lived token per seat, exchanged with the market under the node key
 * (./seat-token.ts). Tokens live only in this process's memory; a member never holds one, and there is no long-lived token
 * to fall back to: when no seat token can be had, the call fails with that reason.
 *
 * Why memory only: team sessions run under the host's own system user (owner 2026-11-12), so a member can read every file,
 * log and environment that user can read. The host process's memory is the one place left; reading another process's
 * memory needs debugger rights, and the credential-access audit records attempts.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/team-mcp
 */
import { type SeatSigner, type SeatTokenFetch } from './seat-token.ts';
/** One MCP server of a team (M1). The token is never part of it. */
export interface TeamMcpServer {
    readonly name: string;
    readonly url: string;
    readonly transport: 'streamable-http';
    /** The tools members may call; absent: every tool permitted by the server's mode. */
    readonly tools?: readonly string[];
    /** Opt in to a dedicated market ygl upstream and a fixed scope for its compatibility tools. */
    readonly marketYgl?: {
        readonly prefix: string;
        readonly scope: string;
    };
}
export declare const MCP_SERVERS_MAX = 4;
export declare const MCP_TOOLS_MAX = 64;
/** A call's result as members get it, at most this many characters (M2: 64 KiB). */
export declare const MCP_RESULT_CAP: number;
/**
 * The owner's `mcp` write: `null` or `''` clears, an array replaces. A server's URL is http(s), carries no user or password
 * (the token is entered apart), and no query that looks like a credential.
 */
export declare function parseMcpServers(raw: unknown): {
    ok: true;
    servers: readonly TeamMcpServer[] | undefined;
} | {
    ok: false;
    error: string;
};
/** A server's state for the team page and health: tools read, no seat to read them as, or no token to be had. */
export type McpServerState = 'ready' | 'no-seat' | 'unavailable';
/** One call, as recorded on the team (M2): never the arguments or the result. */
export interface McpCallRecord {
    readonly at: string;
    readonly server: string;
    readonly tool: string;
    readonly by: string;
    readonly seatId?: string;
    readonly ticketId?: string;
    readonly size: number;
    readonly outcome: 'ok' | 'error' | 'token-refused' | 'token-unavailable' | 'refused';
}
/** A JSON-RPC exchange with one server; the default sends HTTP. Injected in tests. */
export type McpTransport = (url: string, headers: Record<string, string>, body: string, signal: AbortSignal) => Promise<{
    status: number;
    headers: {
        get(name: string): string | null;
    };
    text(): Promise<string>;
}>;
export declare class McpError extends Error {
    readonly code: 'token-unavailable' | 'token-refused' | 'no-seat' | 'unknown-server' | 'not-allowed' | 'changed' | 'authority' | 'market-ygl-arguments' | 'server';
    constructor(code: 'token-unavailable' | 'token-refused' | 'no-seat' | 'unknown-server' | 'not-allowed' | 'changed' | 'authority' | 'market-ygl-arguments' | 'server', message: string);
}
/** The text of a streamable-HTTP answer: plain JSON, or the `data:` lines of an event stream; the message with `id`. */
export declare function readRpc(text: string, contentType: string | null, id: number): Record<string, unknown>;
/** Clip a call result to the cap, as text: members get at most 64 KiB, and the size it really was. */
export declare function clipResult(result: unknown): {
    text: string;
    size: number;
    clipped: boolean;
};
export interface TeamMcpDeps {
    readonly servers: () => readonly TeamMcpServer[];
    readonly now: () => string;
    /** The node's identity at the market, to sign seat-token exchanges with the node key (absent: no token can be had). */
    readonly signer?: SeatSigner;
    /** A seat id of this team the server's tool list is read as (a member's); undefined while the team has none. */
    readonly catalogSeat: () => string | undefined;
    /** The tools members may call changed (a list read): the host re-registers them. */
    readonly toolsChanged?: () => void;
    readonly transport?: McpTransport;
    readonly tokenFetch?: SeatTokenFetch;
    readonly nowMs?: () => number;
}
/** One tool of a team MCP server, as its list gave it. */
export interface McpToolInfo {
    readonly name: string;
    readonly description?: string;
    readonly inputSchema?: unknown;
}
/**
 * The caller's authority for one call, checked live (#690 re-review R1): undefined while it holds, else the refusal. A
 * request already sent when it stops holding is not taken back (the server may have acted); one not yet sent never goes.
 */
export type Guard = () => McpError | undefined;
/** The team's MCP side: seat tokens in memory, one session per server and seat, calls and their records. */
export declare class TeamMcp {
    private readonly d;
    /** Each server's seat tokens, bound to the market origin they were exchanged with (a changed URL starts afresh). */
    private readonly tokens;
    private readonly sessions;
    /** Each server's tool list as last read (names, descriptions, input schemas). */
    private readonly catalog;
    private readonly problems;
    /** The full URL each server's sessions and tool list belong to: a changed endpoint, even on the same origin, starts them afresh. */
    private readonly endpoints;
    /** Per server, the seats whose token was refused or could not be had at a call, and why (cleared when that seat works again). */
    private readonly faults;
    private readonly records;
    private nextId;
    constructor(d: TeamMcpDeps);
    private server;
    private seatTokens;
    /** Each server's state, for the team page and health (never a token). */
    status(): Array<{
        name: string;
        url: string;
        state: McpServerState;
        problem?: string;
        tools?: readonly string[];
        offered: number;
        seats: Array<{
            seatId: string;
            expiresAt: string;
        }>;
        faults?: Array<{
            seatId: string;
            problem: string;
        }>;
    }>;
    /** The server's tools members may call, as last listed (empty until the list was read with a seat token). */
    offered(name: string): readonly McpToolInfo[];
    /** Read every server's tool list again (the team's servers or seats changed). */
    refreshAll(): Promise<void>;
    /** Exchange again for each seat whose calls failed on its token; a seat that gets one is no longer faulted. */
    private recoverSeats;
    private setFault;
    private clearFault;
    /** Read a server's tool list again, as one of the team's seats; the host then registers them as tools. */
    refreshTools(name: string): Promise<void>;
    /** The last calls, newest last: who, which tool, size and outcome. */
    calls(): readonly McpCallRecord[];
    /** Forget the tokens, sessions and lists of servers the owner removed, or whose URL changed (a token is never sent elsewhere). */
    prune(): void;
    private record;
    private token;
    /** A server's whole configuration as the owner saved it: name, endpoint and allowed tools. */
    private configOf;
    /**
     * #690 re-review F4: the server a request is about to go to is still the one this call started with — same endpoint, same
     * allowed tools, still configured. Checked after every wait and before anything is sent or written back, so a removed or
     * changed server gets nothing more from a call that began under the old configuration.
     */
    private stillCurrent;
    /** The caller's live authority (#690 re-review R1): refused with nothing sent when it no longer holds. */
    private stillAuthorized;
    private rpc;
    private ensureSession;
    /** One request as a seat: a forgotten session starts again once; a refused token is exchanged again once. */
    private call;
    private allowed;
    /** The old kb tools have workspace-wide defaults. Send only a recognized operation with the saved scope. */
    private marketYglArgs;
    /** M2: one tool call as the caller's seat; recorded without arguments or result. */
    callTool(name: string, tool: string, args: Record<string, unknown>, who: {
        by: string;
        seat?: string;
        ticketId?: string;
        authority?: Guard;
    }): Promise<{
        text: string;
        size: number;
        clipped: boolean;
        isError: boolean;
    }>;
}
