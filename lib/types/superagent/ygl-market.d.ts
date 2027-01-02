/** Mount the host's MCP client with the market's ygl names mapped at tool registration. */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "superagent-ygl-market";
export declare const inject: string[];
type MarketConfig = {
    serverName: 'ygl';
    transport: 'streamable-http';
    url: string;
    headers: Record<string, string>;
    upstreamPrefix?: string;
};
/** The host's own MCP client, held to the host's plugin policy as any row is; undefined when the row was taken down meanwhile. */
export declare function hostMcpClient(ctx: Context): Promise<{
    Config?: (input: unknown) => unknown;
    apply?: (context: Context, input: unknown) => Promise<void>;
} | undefined>;
export declare function apply(ctx: Context, config: MarketConfig): Promise<void>;
export {};
