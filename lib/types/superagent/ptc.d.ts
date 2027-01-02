/**
 * Optional code-mode entry for team presets. Host services, not a one-shot YAML condition, own activation.
 * This imports only the host's existing executor; it never supplies a runtime, installs a package or alters a role guard.
 */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "superagent-ptc";
export declare const inject: string[];
declare const EXECUTOR = "@deepseek-ai/dsh-tool-executor-ptc";
declare const REGISTRY = "@deepseek-ai/dsh-tool-registry-ptc";
/** Select by the host's actual scoped tool API. */
export declare function ptcProvider(tools: unknown): typeof EXECUTOR | typeof REGISTRY | undefined;
/**
 * Why this host's team presets get no code mode from this entry, or undefined when its tools offer a seam (#1529). Tools
 * with none of the three seams leave members on native tools: 0.8.10-hotfix.7 did that without a word on DSH 0.3.0-rc.3,
 * which had moved from `setExecutor` to `setRoot`. On old tools (`presentAs`, DSH 0.1.7 to 0.2.1) this entry selects
 * nothing either: members get the tools row's own `mode`, `native` unless the operator set `ptc`, and this check does not
 * report it. On DSH 0.2.1 the seat check reports such seats in one host row, `tools-row-mode` (`presentsByMode`); 0.1.7
 * has no preset inspection (`inspectCompositions`), so no seat is checked there (second review of #1532, N1).
 */
export declare function ptcGap(tools: unknown): 'no-scoped-api' | undefined;
/**
 * The tool names the session's model saw on its latest request, read from the host's own fold of `request/header` events,
 * or undefined before its first request or on a host without that fold (#1529). This is what the acceptance after a host
 * switch checks: code mode shows `run_code`, native tools show `bash` or `pwsh`.
 */
export declare function requestToolNames(agent: unknown): readonly string[] | undefined;
/**
 * Whether the host's tools present each scope by the `mode` field on the tools row (old tools, DSH 0.1.7 to 0.2.1:
 * `presentAs` and no seam). This entry selects no executor there, so a seat on native tools has that row's `mode`,
 * `native` by default, rather than a missing seam (#1529; review of #1532, S2).
 */
export declare function presentsByMode(tools: unknown): boolean;
/** What a seat's model saw on its latest request: the preset the seat ran then, and the tool names (#1529). */
export interface SeatRequest {
    readonly preset: string | undefined;
    readonly tools: readonly string[];
}
/**
 * Each seat's latest request that this process built (#1529; review of #1532, B1 and S3). A restored session folds the
 * headers of its whole stored log, which a previous process wrote, so a header counts only from the session's current
 * lifecycle (`firstLifecycleSeq`; a fork's lifecycle starts after its inherited cut): a seat says nothing before its first
 * request since it was loaded, and nothing on a host whose sessions have no such offset. What a seat last showed is kept
 * while it is idle-released and from a wake to its first request, and dropped once it is neither loaded nor idle-released.
 */
export declare class SeatRequests {
    private readonly shown;
    private readonly built;
    /** `agent` is the seat's loaded agent or undefined, `idle` whether it is idle-released, `preset` the preset it runs now. */
    read(id: string, agent: unknown, idle: boolean, preset: string | undefined): SeatRequest | undefined;
}
/**
 * The earlier service used the same name but has no retained-state/program-form contract. The program format is only
 * that contract's marker here: this plugin never interprets it, and the host's own PTC executor, which ships with the
 * runtime, renders instructions for it. So any non-empty format is accepted, not a fixed list that would silently send
 * members back to native tools whenever DSH adds one (DSH master added `scoped-repl` after 0.2.2-rc.5).
 */
export declare function compatiblePtcRuntime(value: unknown): boolean;
/** Load in the preset scope; Cordis tears the selected executor down with its runtime and the preset. */
export declare function apply(ctx: Context): Promise<void>;
export {};
