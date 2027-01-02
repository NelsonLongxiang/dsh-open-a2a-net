/**
 * The team presets' ygl-trees server (`mcp__ygl__*`), running while a session of the preset is loaded. The host mounts every
 * preset at its start, and a plain MCP row starts its server along with it: four processes of about 56 MiB each on a host that
 * has no superagent session at all.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent-ygl
 */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "superagent-ygl";
export declare const inject: string[];
/** @param config - the MCP client's own configuration, passed on as it is. */
export declare function apply(ctx: Context, config: object): void;
