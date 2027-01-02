import type { TeamSettings } from './policy.ts';
/** Host MCP declarations belong to one assistant, never to the team's member MCP connections. */
export declare function assistantMcpServersOf(teams: {
    ofSession(id: string): {
        readonly settings: TeamSettings;
    } | undefined;
} | undefined, session: string): readonly string[];
