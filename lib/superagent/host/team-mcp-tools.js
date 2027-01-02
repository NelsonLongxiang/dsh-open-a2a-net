/**
 * docs/design/superagent-team-mcp.md M2 (2026-11-13, the owner: 「直接 tool 不行吗？」): each tool of a team's MCP server that
 * the owner allowed is a tool of its own, `team__<server>__<tool>`, with the server's own description and parameters. A member
 * calls it like any tool; the host calls the server with the token it holds in memory, for the member's running ticket.
 *
 * Tools are registered once per name on this host, whichever teams have that server; a call is resolved to the caller's own
 * team, so a session of another team, or of no team, is refused at the call.
 *
 * Names never collide (#690 review F2): a raw tool name that is not already a clean tool name (punctuation, or longer than
 * fits) gets a short hash of itself, and when two teams' servers offer the same name with different descriptions or
 * parameters, each gets a hash of its own descriptor. A registered tool is bound to that exact descriptor: a call runs only
 * when the caller's own team offers it, and runs that team's raw tool name.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/team-mcp-tools
 */
import { createHash } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { McpError } from "./team-mcp.js";
const NAME_MAX = 64;
const hash8 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8);
const withSuffix = (name, suffix) => `${name.slice(0, NAME_MAX - suffix.length - 1)}_${suffix}`;
/**
 * The tool name a team MCP tool is offered under: letters, digits, _ and -, at most 64. A raw name that had to be changed to
 * fit carries a hash of the raw name, so `write.file` and `write_file` are two tools.
 */
export function teamToolName(server, tool) {
    const plain = `team__${server}__${tool}`;
    if (/^[A-Za-z0-9_-]+$/.test(plain) && plain.length <= NAME_MAX)
        return plain;
    return withSuffix(`team__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`, hash8(tool));
}
/** A tool's descriptor as a server offered it: its server, raw name, description and parameters. */
export function mcpToolFingerprint(server, tool) {
    return createHash('sha256').update(JSON.stringify([server, tool.name, tool.description ?? null, tool.inputSchema ?? null])).digest('hex').slice(0, 16);
}
/** One JSON-schema property as a tool parameter: scalars keep their type, description and enum; the rest is plain JSON. */
function valueSpec(raw) {
    const node = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const description = typeof node.description === 'string' ? { description: node.description.slice(0, 500) } : {};
    const type = node.type;
    if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean') {
        const values = Array.isArray(node.enum) && node.enum.length > 0 && node.enum.every(v => typeof v === (type === 'integer' ? 'number' : type)) ? { enum: node.enum } : {};
        return { type, ...description, ...values };
    }
    if (type === 'array')
        return { type: 'array', ...description, items: valueSpec(node.items) };
    return { type: 'json', ...description };
}
/** A server's input schema (JSON Schema, an object) as the tool's parameters. */
export function mcpParameters(inputSchema) {
    const schema = inputSchema !== null && typeof inputSchema === 'object' ? inputSchema : {};
    const props = schema.properties !== null && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === 'string') : [];
    return Object.fromEntries(Object.entries(props).slice(0, 64).map(([key, value]) => [key, { ...valueSpec(value), ...(required.includes(key) ? { required: true } : {}) }]));
}
const said = (title, value) => {
    const { ok, ...rest } = value;
    return [{ type: 'text', text: `${title}${ok === true ? ': ok' : ' refused:'} ${typeof rest.result === 'string' ? rest.result : JSON.stringify(rest)}` }];
};
/** The host's team MCP tools: registered and withdrawn as the teams' allowed tools change. */
export class TeamMcpTools {
    ctx;
    teamOf;
    teams;
    logger;
    registered = new Map();
    constructor(ctx, teamOf, teams, logger) {
        this.ctx = ctx;
        this.teamOf = teamOf;
        this.teams = teams;
        this.logger = logger;
    }
    /** Register what any team now offers; withdraw what none does. */
    refresh() {
        // Every distinct descriptor any team offers, by its base name.
        const byName = new Map();
        for (const team of this.teams())
            for (const server of team.mcp.status())
                for (const tool of team.mcp.offered(server.name)) {
                    const base = teamToolName(server.name, tool.name);
                    const same = byName.get(base) ?? new Map();
                    same.set(mcpToolFingerprint(server.name, tool), { server: server.name, tool });
                    byName.set(base, same);
                }
        // Each descriptor's preferred name: its base when it alone has that base, else the base with its own hash. Names are then
        // given out once each (#690 re-review F2): preferred names that are a tool's plain raw name go first, so a legitimate
        // `put_<hash>` keeps its name, and any later claimant of a taken name moves on to a further hash. Nothing is overwritten.
        const claims = [];
        for (const [base, same] of byName) {
            for (const [fingerprint, entry] of same)
                claims.push({ preferred: same.size === 1 ? base : withSuffix(base, fingerprint.slice(0, 8)), plain: same.size === 1 && base === `team__${entry.server}__${entry.tool.name}`, ...entry, fingerprint });
        }
        claims.sort((a, b) => Number(b.plain) - Number(a.plain) || (a.preferred < b.preferred ? -1 : a.preferred > b.preferred ? 1 : 0) || (a.fingerprint < b.fingerprint ? -1 : 1));
        const wanted = new Map();
        for (const { preferred, server, tool, fingerprint } of claims) {
            let name = preferred;
            for (let k = 0; wanted.has(name); k++)
                name = withSuffix(preferred, hash8(`${fingerprint}:${String(k)}`));
            wanted.set(name, { server, tool, fingerprint });
        }
        for (const [name, entry] of [...this.registered]) {
            const want = wanted.get(name);
            if (want !== undefined && want.fingerprint === entry.fingerprint)
                continue;
            try {
                entry.dispose();
            }
            catch { /* already gone */ }
            this.registered.delete(name);
        }
        for (const [name, { server, tool, fingerprint }] of wanted) {
            if (this.registered.has(name))
                continue;
            try {
                const dispose = this.ctx.tools.register(this.define(name, server, tool, fingerprint));
                this.registered.set(name, { server, tool: tool.name, fingerprint, dispose });
            }
            catch (error) {
                this.logger.warn('superagent: team MCP tool %s not registered: %s', name, String(error));
            }
        }
    }
    /** The names registered now (for tests and the team page). */
    names() { return [...this.registered.keys()]; }
    define(name, server, tool, fingerprint) {
        return defineTool({
            name,
            description: `Team MCP server ${server}, tool ${tool.name} — called by the host with the team's token (you never need a token), for the ticket you are working on. ${tool.description ?? ''}`.slice(0, 1_200),
            parameters: mcpParameters(tool.inputSchema),
            output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => said(`${server}/${tool.name}`, value) },
            presentCall: () => ({ card: 'generic', title: `team MCP: ${server}/${tool.name}`, kind: 'other', rawInput: {} }),
            execute: async (args, exec) => {
                const me = exec.agent === undefined ? undefined : String(exec.agent.id);
                const h = me === undefined ? undefined : this.teamOf(me);
                if (h === undefined || me === undefined)
                    return { ok: false, code: 'not-team', error: 'team MCP tools serve only a superagent team\'s members', next: 'Only a session joined to a superagent team can call team MCP tools; check `a2a_whoami` or ask the owner to add this session to the team.' };
                // #690 re-review R1: the calling authority is checked at the start and again, live, after every wait and right before
                // anything is sent (TeamMcp calls `authority` then): the caller still a local member of this team, still bound to the
                // same running ticket and assignment, the ticket still not named for another member, its seat unchanged, and its team
                // still offering this exact tool. Any change refuses the call with nothing sent.
                const binding = h.executor.bindingOf(me);
                const seat = h.mcpSeatOf(me);
                const pilot = h.settings.mcp?.find(s => s.name === server)?.marketYgl;
                const pilotRead = pilot !== undefined && tool.name === pilot.prefix + '__read';
                const router = pilotRead && h.roleOf(me) === 'router';
                const check = () => {
                    if (this.teamOf(me) !== h)
                        return { code: 'not-team', error: 'your session no longer belongs to this team', next: 'Stop calling this team\'s MCP tools and check `a2a_whoami` for your current team membership.' };
                    if (h.roleOf(me) !== (router ? 'router' : 'member'))
                        return { code: 'not-member', error: 'this tool needs a local team member or an authorized pilot router', next: 'Delegate the work to a local team member via `superagent_route` (or ask the owner to grant pilot read access to the router).' };
                    if (h.settings.serves?.members.includes(me) === true)
                        return { code: 'remote-member', error: 'a member serving another team host cannot call that team\'s MCP servers yet', next: 'Report this limitation via `a2a_ticket_report` or ask the router to assign the ticket to a member local to the team host.' };
                    if (router && !h.grantedTools(me).includes(name))
                        return { code: 'not-allowed', error: 'the router needs the owner’s grant for this market read tool', next: `Call \`a2a_tool_request\` to request the owner's grant for \`${name}\`, or ask a local member to run the query.` };
                    if (pilot !== undefined && !router && h.settings.blockedTools?.includes(name))
                        return { code: 'not-allowed', error: 'the owner blocked this market tool for members', next: 'Do not retry this blocked tool; report the constraint via `a2a_ticket_report` or ask the owner to unblock it.' };
                    if (pilot !== undefined && !pilotRead && h.toolRoleOf(me) !== 'member')
                        return { code: 'not-allowed', error: 'only a running member may write through the market pilot', next: 'Dispatch the write to a running local member instead of calling it from this role.' };
                    if (h.mcpSeatOf(me) !== seat)
                        return { code: 'seat-changed', error: 'your seat id changed while this call waited; nothing was sent', next: 'Confirm your current assignment via `a2a_ticket_read` and retry the MCP call under the new seat.' };
                    if (!h.mcp.offered(server).some(t => mcpToolFingerprint(server, t) === fingerprint))
                        return { code: 'not-offered', error: `your team's ${server} server does not offer this tool as registered; its tool list may have changed`, next: 'Refresh your available tools or ask the owner to verify the team MCP server configuration before retrying.' };
                    if (router)
                        return undefined;
                    const now = h.executor.bindingOf(me);
                    if (binding === undefined || now === undefined)
                        return { code: 'no-ticket', error: 'you have no running ticket: a member calls the team\'s MCP servers only for the ticket it works on', next: 'Wait for a ticket assignment from the router (or inspect your tickets via `a2a_ticket_read`) before calling team MCP tools.' };
                    if (now.ticketId !== binding.ticketId || now.assignmentId !== binding.assignmentId || now.at !== binding.at)
                        return { code: 'ticket-changed', error: 'the ticket you were running when you called this tool is no longer the one you run; nothing was sent', next: 'Call `a2a_ticket_read` to inspect your current active ticket and retry only if this call still applies to it.' };
                    // F1: the credential is the calling member's own seat, for the ticket bound to it now — never the seat another
                    // member is named for, nor the one a ticket's receipts show.
                    const named = h.executor.memberOfTicket(binding.ticketId)?.member;
                    if (named !== undefined && named !== me)
                        return { code: 'not-your-ticket', error: 'the ticket you run is now named for another member: the team MCP is not called for it', next: 'Stop operating on that ticket and wait for your next assignment from the router.' };
                    return undefined;
                };
                const refused = check();
                if (refused !== undefined)
                    return { ok: false, ...refused };
                const ticketId = router ? undefined : binding?.ticketId;
                const toolArgs = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
                const authority = () => { const r = check(); return r === undefined ? undefined : new McpError('authority', `${r.code}: ${r.error}`); };
                try {
                    const out = await h.mcp.callTool(server, tool.name, toolArgs, { by: me, ...(ticketId !== undefined ? { ticketId } : {}), ...(seat !== undefined ? { seat } : {}), authority });
                    return { ok: true, isError: out.isError, size: out.size, ...(out.clipped ? { clipped: true } : {}), result: out.text };
                }
                catch (error) {
                    return error instanceof McpError
                        ? { ok: false, code: error.code, error: error.message, next: error.code === 'authority' ? 'Re-check your active ticket via `a2a_ticket_read` before retrying.' : `Check the ${server} MCP server status or arguments and retry (or report the failure via \`a2a_ticket_report\`).` }
                        : { ok: false, code: 'server', error: String(error instanceof Error ? error.message : error).slice(0, 300), next: `Check the ${server} MCP server availability or arguments and retry, or report the outage via \`a2a_ticket_report\`.` };
                }
            },
        });
    }
}
