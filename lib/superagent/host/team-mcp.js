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
import { SeatTokenError, SeatTokens } from "./seat-token.js";
export const MCP_SERVERS_MAX = 4;
export const MCP_TOOLS_MAX = 64;
/** A call's result as members get it, at most this many characters (M2: 64 KiB). */
export const MCP_RESULT_CAP = 64 * 1024;
const NAME = /^[a-z0-9-]{1,16}$/;
const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/;
/**
 * The owner's `mcp` write: `null` or `''` clears, an array replaces. A server's URL is http(s), carries no user or password
 * (the token is entered apart), and no query that looks like a credential.
 */
export function parseMcpServers(raw) {
    if (raw === null || raw === '')
        return { ok: true, servers: undefined };
    if (!Array.isArray(raw))
        return { ok: false, error: 'mcp is a list of servers: { name, url, transport: "streamable-http", tools? }' };
    if (raw.length > MCP_SERVERS_MAX)
        return { ok: false, error: `mcp holds at most ${String(MCP_SERVERS_MAX)} servers` };
    const out = [];
    for (const [index, entry] of raw.entries()) {
        const where = `mcp[${String(index)}]`;
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
            return { ok: false, error: `${where} is an object` };
        const e = entry;
        if (typeof e.name !== 'string' || !NAME.test(e.name))
            return { ok: false, error: `${where}.name is 1–16 of a-z, 0-9 and -` };
        if (e.name === 'ygl')
            return { ok: false, error: `${where}.name: ygl is the team's memory, mounted by the presets` };
        if (out.some(s => s.name === e.name))
            return { ok: false, error: `${where}.name ${e.name} is used twice` };
        let url;
        try {
            url = new URL(String(e.url));
        }
        catch {
            return { ok: false, error: `${where}.url is not a URL` };
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return { ok: false, error: `${where}.url is http or https` };
        if (url.username !== '' || url.password !== '')
            return { ok: false, error: `${where}.url carries no user or password: the host exchanges a seat token for each call` };
        if ([...url.searchParams.keys()].some(key => /token|key|secret|auth|password/i.test(key)))
            return { ok: false, error: `${where}.url carries no credential in its query: the host exchanges a seat token for each call` };
        if (e.transport !== undefined && e.transport !== 'streamable-http')
            return { ok: false, error: `${where}.transport is streamable-http` };
        const list = (value, key) => {
            if (value === undefined)
                return undefined;
            if (!Array.isArray(value) || value.length > MCP_TOOLS_MAX || value.some(t => typeof t !== 'string' || !TOOL.test(t)))
                return `${where}.${key} is a list of at most ${String(MCP_TOOLS_MAX)} tool names`;
            return [...new Set(value)];
        };
        if (e.routerTools !== undefined)
            return { ok: false, error: `${where}.routerTools: the router gets no team MCP tools yet (members only in this version)` };
        const tools = list(e.tools, 'tools');
        if (typeof tools === 'string')
            return { ok: false, error: tools };
        let marketYgl;
        if (e.marketYgl !== undefined) {
            const pilot = e.marketYgl;
            if (pilot === null || typeof pilot !== 'object' || Array.isArray(pilot) || Object.keys(pilot).some(key => key !== 'prefix' && key !== 'scope') ||
                typeof pilot.prefix !== 'string' || !/^[a-z][a-z0-9]{0,15}$/.test(pilot.prefix) ||
                typeof pilot.scope !== 'string' || !/^(bench|dept):[A-Za-z0-9._-]{1,64}$/.test(pilot.scope)) {
                return { ok: false, error: `${where}.marketYgl needs a market prefix and an explicit bench: or dept: scope` };
            }
            if (out.some(server => server.marketYgl !== undefined))
                return { ok: false, error: 'only one market ygl pilot per team' };
            marketYgl = { prefix: pilot.prefix, scope: pilot.scope };
        }
        out.push({ name: e.name, url: url.toString(), transport: 'streamable-http', ...(tools !== undefined ? { tools } : {}), ...(marketYgl !== undefined ? { marketYgl } : {}) });
    }
    return { ok: true, servers: out.length > 0 ? out : undefined };
}
const PROTOCOL = '2025-06-18';
const TIMEOUT_MS = 30_000;
const RECORDS_KEPT = 200;
export class McpError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
/** The text of a streamable-HTTP answer: plain JSON, or the `data:` lines of an event stream; the message with `id`. */
export function readRpc(text, contentType, id) {
    const messages = [];
    if ((contentType ?? '').includes('text/event-stream')) {
        for (const block of text.split(/\r?\n\r?\n/)) {
            const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (data !== '')
                try {
                    messages.push(JSON.parse(data));
                }
                catch { /* a non-JSON event is not an answer */ }
        }
    }
    else
        messages.push(JSON.parse(text));
    const flat = messages.flatMap(m => Array.isArray(m) ? m : [m]);
    const answer = flat.find(m => m !== null && typeof m === 'object' && m.id === id);
    if (answer === undefined)
        throw new McpError('server', 'the server sent no answer to the request');
    return answer;
}
/** Clip a call result to the cap, as text: members get at most 64 KiB, and the size it really was. */
export function clipResult(result) {
    const text = JSON.stringify(result) ?? 'null';
    return text.length > MCP_RESULT_CAP ? { text: text.slice(0, MCP_RESULT_CAP), size: text.length, clipped: true } : { text, size: text.length, clipped: false };
}
const SEP = '\u0000';
/** The team's MCP side: seat tokens in memory, one session per server and seat, calls and their records. */
export class TeamMcp {
    d;
    /** Each server's seat tokens, bound to the market origin they were exchanged with (a changed URL starts afresh). */
    tokens = new Map();
    sessions = new Map();
    /** Each server's tool list as last read (names, descriptions, input schemas). */
    catalog = new Map();
    problems = new Map();
    /** The full URL each server's sessions and tool list belong to: a changed endpoint, even on the same origin, starts them afresh. */
    endpoints = new Map();
    /** Per server, the seats whose token was refused or could not be had at a call, and why (cleared when that seat works again). */
    faults = new Map();
    records = [];
    nextId = 1;
    constructor(d) {
        this.d = d;
    }
    server(name) {
        const server = this.d.servers().find(s => s.name === name);
        if (server === undefined)
            throw new McpError('unknown-server', `the team has no MCP server ${name}`);
        return server;
    }
    seatTokens(server) {
        const origin = new URL(server.url).origin;
        const held = this.tokens.get(server.name);
        if (held !== undefined && held.origin === origin)
            return held.seats;
        if (this.d.signer === undefined)
            throw new McpError('token-unavailable', 'this host has no node key to exchange seat tokens with');
        const seats = new SeatTokens(origin, { signer: this.d.signer, ...(this.d.tokenFetch !== undefined ? { fetch: this.d.tokenFetch } : {}), ...(this.d.nowMs !== undefined ? { now: this.d.nowMs } : {}) });
        this.tokens.set(server.name, { origin, seats });
        return seats;
    }
    /** Each server's state, for the team page and health (never a token). */
    status() {
        this.prune();
        return this.d.servers().map(s => {
            const faults = [...(this.faults.get(s.name) ?? new Map())].map(([seatId, problem]) => ({ seatId, problem }));
            const listed = this.catalog.has(s.name);
            // A list read once is not enough: a seat whose calls are refused makes the server not ready, so health shows it and the
            // pass keeps trying to recover it.
            const state = listed && faults.length === 0 ? 'ready' : !listed && this.d.catalogSeat() === undefined ? 'no-seat' : 'unavailable';
            const problem = listed ? (faults[0] !== undefined ? `seat ${faults[0].seatId}: ${faults[0].problem}` : undefined) : this.problems.get(s.name);
            return { name: s.name, url: s.url, state, ...(problem !== undefined && state !== 'ready' ? { problem } : {}), ...(s.tools !== undefined ? { tools: s.tools } : {}), offered: this.offered(s.name).length, seats: this.tokens.get(s.name)?.seats.status() ?? [], ...(faults.length > 0 ? { faults } : {}) };
        });
    }
    /** The server's tools members may call, as last listed (empty until the list was read with a seat token). */
    offered(name) {
        const server = this.d.servers().find(s => s.name === name);
        if (server === undefined)
            return [];
        const tools = this.catalog.get(name) ?? [];
        const pilot = server.marketYgl;
        if (pilot !== undefined && !tools.some(tool => tool.name === pilot.prefix + '__read'))
            return [];
        const allowed = tools.filter(tool => this.allowed(server, tool.name));
        if (pilot === undefined)
            return allowed;
        return allowed.map(tool => {
            const read = tool.name === pilot.prefix + '__read';
            const action = read ? 'search' : 'add';
            const fields = read ? ['query'] : ['name', 'body'];
            return {
                name: tool.name,
                description: read ? 'Search notes in the team’s market ygl workspace.' : 'Add an inline note to the team’s market ygl workspace.',
                inputSchema: { type: 'object', properties: {
                        domain: { type: 'string', enum: ['kb'] }, action: { type: 'string', enum: [action] },
                        ...Object.fromEntries(fields.map(field => [field, { type: 'string' }])),
                    }, required: ['domain', 'action', ...fields] },
            };
        });
    }
    /** Read every server's tool list again (the team's servers or seats changed). */
    async refreshAll() {
        for (const s of this.d.servers()) {
            await this.refreshTools(s.name);
            await this.recoverSeats(s.name);
        }
    }
    /** Exchange again for each seat whose calls failed on its token; a seat that gets one is no longer faulted. */
    async recoverSeats(name) {
        const faulted = this.faults.get(name);
        if (faulted === undefined)
            return;
        const server = this.d.servers().find(s => s.name === name);
        if (server === undefined)
            return;
        for (const seat of [...faulted.keys()]) {
            try {
                await this.token(server, seat);
                this.clearFault(name, seat);
            }
            catch (error) {
                faulted.set(seat, String(error instanceof Error ? error.message : error).slice(0, 300));
            }
        }
        this.d.toolsChanged?.();
    }
    setFault(name, seat, problem) {
        const held = this.faults.get(name) ?? new Map();
        held.set(seat, problem.slice(0, 300));
        this.faults.set(name, held);
    }
    clearFault(name, seat) {
        const held = this.faults.get(name);
        if (held === undefined)
            return;
        held.delete(seat);
        if (held.size === 0)
            this.faults.delete(name);
    }
    /** Read a server's tool list again, as one of the team's seats; the host then registers them as tools. */
    async refreshTools(name) {
        const seat = this.d.catalogSeat();
        try {
            const server = this.server(name);
            if (seat === undefined)
                throw new McpError('no-seat', "the team has no member with a seat id yet: the market issues tokens to seats in this host's roster");
            const result = await this.call(server, 'tools/list', {}, seat);
            this.stillCurrent(server);
            const tools = Array.isArray(result.tools) ? result.tools : [];
            const pilot = server.marketYgl;
            if (pilot !== undefined && !tools.some(tool => tool?.name === pilot.prefix + '__read')) {
                throw new Error('market ygl pilot requires the upstream compatibility read tool');
            }
            this.endpoints.set(name, server.url);
            this.catalog.set(name, tools.filter(t => typeof t.name === 'string' && TOOL.test(t.name)).map(t => ({ name: t.name, ...(typeof t.description === 'string' ? { description: t.description.slice(0, 1_000) } : {}), ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}) })));
            this.problems.delete(name);
            this.clearFault(name, seat);
        }
        catch (error) {
            this.catalog.delete(name);
            this.problems.set(name, String(error instanceof Error ? error.message : error).slice(0, 300));
        }
        this.d.toolsChanged?.();
    }
    /** The last calls, newest last: who, which tool, size and outcome. */
    calls() { return this.records; }
    /** Forget the tokens, sessions and lists of servers the owner removed, or whose URL changed (a token is never sent elsewhere). */
    prune() {
        const servers = this.d.servers();
        const names = new Set(servers.map(s => s.name));
        const forget = (name) => {
            this.catalog.delete(name);
            this.problems.delete(name);
            this.faults.delete(name);
            this.endpoints.delete(name);
            for (const key of [...this.sessions.keys()])
                if (key.startsWith(`${name}${SEP}`))
                    this.sessions.delete(key);
        };
        for (const [name, held] of [...this.tokens.entries()]) {
            const server = servers.find(s => s.name === name);
            if (server === undefined || new URL(server.url).origin !== held.origin) {
                this.tokens.delete(name);
                forget(name);
            }
        }
        // Sessions and the tool list belong to one endpoint: a new path or port on the same origin keeps the tokens (they are the
        // market's, by origin) but nothing the old endpoint said.
        for (const [name, url] of [...this.endpoints.entries()]) {
            const server = servers.find(s => s.name === name);
            if (server === undefined || server.url !== url)
                forget(name);
        }
        for (const name of [...this.faults.keys()])
            if (!names.has(name))
                this.faults.delete(name);
        for (const name of [...this.catalog.keys()])
            if (!names.has(name))
                this.catalog.delete(name);
        for (const key of [...this.sessions.keys()])
            if (!names.has(key.split(SEP)[0] ?? ''))
                this.sessions.delete(key);
    }
    record(row) {
        this.records.push(row);
        if (this.records.length > RECORDS_KEPT)
            this.records.splice(0, this.records.length - RECORDS_KEPT);
    }
    async token(server, seat) {
        try {
            return await this.seatTokens(server).tokenFor(seat);
        }
        catch (error) {
            if (error instanceof SeatTokenError)
                throw new McpError(error.code === 'no-seat' ? 'no-seat' : 'token-unavailable', `no ${server.name} token for seat ${seat}: ${error.message}`);
            throw error;
        }
    }
    /** A server's whole configuration as the owner saved it: name, endpoint and allowed tools. */
    configOf(server) { return JSON.stringify([server.name, server.url, server.transport, server.tools ?? null, server.marketYgl ?? null]); }
    /**
     * #690 re-review F4: the server a request is about to go to is still the one this call started with — same endpoint, same
     * allowed tools, still configured. Checked after every wait and before anything is sent or written back, so a removed or
     * changed server gets nothing more from a call that began under the old configuration.
     */
    stillCurrent(server) {
        const live = this.d.servers().find(s => s.name === server.name);
        if (live === undefined || this.configOf(live) !== this.configOf(server))
            throw new McpError('changed', `the team's MCP server ${server.name} was changed or removed while this call waited; nothing more was sent to it`);
    }
    /** The caller's live authority (#690 re-review R1): refused with nothing sent when it no longer holds. */
    stillAuthorized(guard) {
        const refused = guard?.();
        if (refused !== undefined)
            throw refused;
    }
    async rpc(server, method, params, seat, notify = false, guard) {
        this.prune();
        this.stillCurrent(server);
        this.stillAuthorized(guard);
        const token = await this.token(server, seat);
        // After the credential wait, immediately before sending: the server and the caller's authority are both still current.
        this.stillCurrent(server);
        this.stillAuthorized(guard);
        const key = `${server.name}${SEP}${seat}`;
        if (!this.endpoints.has(server.name))
            this.endpoints.set(server.name, server.url);
        const id = this.nextId++;
        const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': PROTOCOL };
        const session = this.sessions.get(key);
        if (session !== undefined)
            headers['mcp-session-id'] = session;
        // M4: the seat as the host states it; the market records it for reconciliation only (the token names the seat).
        headers['x-team-seat'] = seat;
        const body = JSON.stringify(notify ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) } : { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
        const send = this.d.transport ?? (async (url, h, b, signal) => await fetch(url, { method: 'POST', headers: h, body: b, signal, redirect: 'error' }));
        const response = await send(server.url, headers, body, AbortSignal.timeout(TIMEOUT_MS));
        // The answer of a server changed meanwhile is not written back (no session, no result).
        this.stillCurrent(server);
        if (response.status === 401 || response.status === 403) {
            // The market checks every call (host active, key pinned, seat in the roster, not revoked): this token is done.
            this.seatTokens(server).drop(seat);
            this.sessions.delete(key);
            throw new McpError('token-refused', `${server.name} refused seat ${seat}'s token (${String(response.status)})`);
        }
        if (response.status === 404 && session !== undefined) {
            // The server forgot the session: start a new one once.
            this.sessions.delete(key);
            throw new McpError('server', 'session-expired');
        }
        const fresh = response.headers.get('mcp-session-id');
        if (fresh !== null && fresh !== '')
            this.sessions.set(key, fresh);
        if (notify)
            return {};
        if (response.status < 200 || response.status >= 300)
            throw new McpError('server', `${server.name} answered HTTP ${String(response.status)}`);
        const answer = readRpc(await response.text(), response.headers.get('content-type'), id);
        if (answer.error !== undefined) {
            const err = answer.error;
            throw new McpError('server', `${server.name}: ${typeof err.message === 'string' ? err.message.slice(0, 300) : 'error'}`);
        }
        return (answer.result ?? {});
    }
    async ensureSession(server, seat, guard) {
        // Prune before deciding: a session of an endpoint the owner since changed is gone first, so a new endpoint is initialized.
        this.prune();
        if (this.sessions.has(`${server.name}${SEP}${seat}`))
            return;
        await this.rpc(server, 'initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'dsh-open-a2a-net-team-host', version: '1' } }, seat, false, guard);
        await this.rpc(server, 'notifications/initialized', undefined, seat, true, guard);
    }
    /** One request as a seat: a forgotten session starts again once; a refused token is exchanged again once. */
    async call(server, method, params, seat, guard) {
        for (let attempt = 0;; attempt++) {
            try {
                await this.ensureSession(server, seat, guard);
                return await this.rpc(server, method, params, seat, false, guard);
            }
            catch (error) {
                const again = error instanceof McpError && (error.message === 'session-expired' || error.code === 'token-refused');
                if (!again || attempt >= 1)
                    throw error;
            }
        }
    }
    allowed(server, name) {
        const pilot = server.marketYgl;
        return (server.tools === undefined || server.tools.includes(name)) &&
            (pilot === undefined || name === pilot.prefix + '__read' || name === pilot.prefix + '__write');
    }
    /** The old kb tools have workspace-wide defaults. Send only a recognized operation with the saved scope. */
    marketYglArgs(pilot, tool, args) {
        const read = tool === pilot.prefix + '__read';
        const keys = read ? ['domain', 'action', 'query'] : ['domain', 'action', 'name', 'body'];
        if (args.domain !== 'kb' || args.action !== (read ? 'search' : 'add') ||
            Object.keys(args).some(key => !keys.includes(key)) ||
            keys.some(key => typeof args[key] !== 'string' || args[key].trim() === '' || args[key].includes('\0')) ||
            String(read ? args.query : args.name).trimStart().startsWith('-')) {
            throw new McpError('market-ygl-arguments', 'market ygl accepts kb/search with query or kb/add with name and body; the team sets the scope');
        }
        return { ...args, scope: pilot.scope };
    }
    /** M2: one tool call as the caller's seat; recorded without arguments or result. */
    async callTool(name, tool, args, who) {
        const at = this.d.now();
        const base = { at, server: name, tool, by: who.by, ...(who.seat !== undefined ? { seatId: who.seat } : {}), ...(who.ticketId !== undefined ? { ticketId: who.ticketId } : {}) };
        let server;
        try {
            server = this.server(name);
        }
        catch (error) {
            this.record({ ...base, size: 0, outcome: 'refused' });
            throw error;
        }
        if (!this.allowed(server, tool)) {
            this.record({ ...base, size: 0, outcome: 'refused' });
            throw new McpError('not-allowed', `${tool} is not among ${name}'s tools the owner allowed`);
        }
        if (who.seat === undefined) {
            this.record({ ...base, size: 0, outcome: 'refused' });
            throw new McpError('no-seat', "you have no seat id yet: the market issues tokens to seats in this host's roster");
        }
        try {
            const parameters = server.marketYgl === undefined ? args : this.marketYglArgs(server.marketYgl, tool, args);
            const result = await this.call(server, 'tools/call', { name: tool, arguments: parameters }, who.seat, who.authority);
            const clipped = clipResult(result);
            const isError = result.isError === true;
            this.clearFault(name, who.seat);
            this.record({ ...base, size: clipped.size, outcome: isError ? 'error' : 'ok' });
            return { ...clipped, isError };
        }
        catch (error) {
            const tokenFault = error instanceof McpError && (error.code === 'token-refused' || error.code === 'token-unavailable');
            if (tokenFault) {
                this.setFault(name, who.seat, error.message);
                this.d.toolsChanged?.();
            }
            this.record({ ...base, size: 0, outcome: tokenFault ? error.code : error instanceof McpError && (error.code === 'authority' || error.code === 'changed' || error.code === 'market-ygl-arguments') ? 'refused' : 'error' });
            throw error;
        }
    }
}
