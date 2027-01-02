import type { Context } from '@deepseek-ai/cordis';
import { type McpToolInfo } from './team-mcp.ts';
import type { SuperagentHost } from './index.ts';
/**
 * The tool name a team MCP tool is offered under: letters, digits, _ and -, at most 64. A raw name that had to be changed to
 * fit carries a hash of the raw name, so `write.file` and `write_file` are two tools.
 */
export declare function teamToolName(server: string, tool: string): string;
/** A tool's descriptor as a server offered it: its server, raw name, description and parameters. */
export declare function mcpToolFingerprint(server: string, tool: McpToolInfo): string;
type Spec = Record<string, unknown>;
/** A server's input schema (JSON Schema, an object) as the tool's parameters. */
export declare function mcpParameters(inputSchema: unknown): Spec;
/** The host's team MCP tools: registered and withdrawn as the teams' allowed tools change. */
export declare class TeamMcpTools {
    private readonly ctx;
    private readonly teamOf;
    private readonly teams;
    private readonly logger;
    private readonly registered;
    constructor(ctx: Context, teamOf: (sessionId: string) => SuperagentHost | undefined, teams: () => readonly SuperagentHost[], logger: {
        warn(format: string, ...args: unknown[]): void;
    });
    /** Register what any team now offers; withdraw what none does. */
    refresh(): void;
    /** The names registered now (for tests and the team page). */
    names(): readonly string[];
    private define;
}
export {};
