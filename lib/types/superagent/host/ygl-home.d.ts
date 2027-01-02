/** The command ygl-trees installs. `ygl` is only the name the presets give its MCP server (tools `mcp__ygl__*`). */
export declare const YGL_CLI = "ygl-trees";
/** The database file `ygl-trees db init` creates in a workspace. */
export declare const YGL_DB_FILE = "ygl-trees.db";
/** The team's workspace: the same expression as the presets' mount (cordis.patch.yml). */
export declare const teamYglHome: (env?: NodeJS.ProcessEnv) => string;
/** Runs the ygl-trees CLI and resolves its stdout; rejects with the error when it cannot be started or exits non-zero. */
export type YglRun = (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string | void>;
/** The environment variable that carries the resolved entry script of ygl-trees (#900); the Windows preset reads it. */
export declare const YGL_BIN_ENV = "SUPERAGENT_YGL_BIN";
/**
 * wm#474: the optional market route of the presets' ygl MCP server. Set `SUPERAGENT_YGL_MCP_URL` to the workbench market's MCP
 * endpoint and every team preset connects to it over Streamable HTTP, under the same server name `ygl` (so `mcp__ygl__*` keeps
 * the host's per-role narrowing), instead of starting `ygl-trees mcp` on this host. Unset or blank: the local rows, as before.
 * `SUPERAGENT_YGL_MCP_TOKEN`, when set, is sent as the bearer; team seats should use the host-signed seat tokens (docs/ops/
 * superagent-mcp.md 1.2) rather than a long-lived one.
 */
export declare const YGL_MCP_URL_ENV = "SUPERAGENT_YGL_MCP_URL";
/** Optional bearer for the market route; absent sends no Authorization header. */
export declare const YGL_MCP_TOKEN_ENV = "SUPERAGENT_YGL_MCP_TOKEN";
/** Name of the selected ygl-trees upstream in the market. */
export declare const YGL_MCP_PREFIX_ENV = "SUPERAGENT_YGL_MCP_PREFIX";
export declare const MARKET_YGL_PREFIX: RegExp;
/**
 * What is wrong with a configured market endpoint, or undefined when it is none (local mode) or a usable absolute http(s) URL
 * without credentials, query or fragment: those would misroute or leak in diagnostics.
 */
export declare function marketYglProblem(url: string | undefined): string | undefined;
/**
 * The host's start-time check of the market route (fail-closed): a malformed endpoint is an error, not a silent return to the
 * local rows, and a configured one is trimmed in place so the presets read exactly what was checked.
 * @returns the normalized endpoint, or undefined in local mode.
 */
export declare function ensureMarketYglRoute(env?: NodeJS.ProcessEnv): string | undefined;
/**
 * #900: the absolute path of the installed ygl-trees entry script, so Windows can run it with this node directly. The npm
 * install on Windows is a `.cmd` shim that only `cmd` starts; `windowsHide` covers only the process spawned directly, so the
 * node.exe under `cmd` → `.cmd` opened a visible console for every team session. Looked up where npm puts a global package:
 * beside each `ygl-trees(.cmd)` on PATH, beside this node, and npm's default Windows prefix; a `ygl-trees` on PATH that is a
 * link straight to the script counts too.
 * @param env - the environment (PATH, APPDATA).
 * @param execPath - this node.
 * @param fs - file access (tests).
 * @param fs.exists - whether a path exists.
 * @param fs.read - a file's text.
 * @param fs.real - a path with its links resolved.
 * @returns the entry script, or undefined when none is found.
 */
export declare function resolveYglBin(env?: NodeJS.ProcessEnv, execPath?: string, fs?: {
    exists: (path: string) => boolean;
    read: (path: string) => string;
    real?: (path: string) => string;
}): string | undefined;
/**
 * #900: on Windows, publish the resolved entry script for the presets (unless the owner set one); elsewhere nothing changes.
 * @returns the entry script the presets will use, if any.
 */
export declare function exportYglBin(env?: NodeJS.ProcessEnv): string | undefined;
export declare const defaultYglRun: YglRun;
export type YglHomeOutcome = 'present' | 'created' | 'unavailable' | 'failed';
/**
 * What the installed ygl-trees can do, from its version (owner 2026-11-18, design Y1d/Y1e). Unknown (not installed, or the
 * version could not be read) counts as the oldest: the cards keep the steps that work on every version.
 */
export interface YglCapabilities {
    /** `ygl-trees --version`, when it could be read. */
    readonly version?: string;
    /** 0.123.0+: MCP `read agent brief` honours an explicit project (ygl-trees#260), so no `project use` step is needed. */
    readonly briefHonorsProject: boolean;
    /** 0.126.0+: kb notes carry a scope, and `kb add`/`kb search` take one (ygl-trees#276). */
    readonly kbScope: boolean;
}
export declare const YGL_UNKNOWN: YglCapabilities;
/** The capabilities a `ygl-trees --version` answer stands for. */
export declare function yglCapabilitiesOf(version: string | undefined): YglCapabilities;
/** Reads `ygl-trees --version`; undefined when it cannot be started or answers nothing usable. */
export type YglVersionRead = () => Promise<string | undefined>;
export declare const defaultYglVersionRead: YglVersionRead;
/** Whether the start-up version read has settled (#739 review R1): until then no card that depends on it goes out. */
export declare const yglSettled: () => boolean;
/** What the host last learned about the installed ygl-trees (YGL_UNKNOWN until the start-up read finishes). */
export declare const yglCapabilities: () => YglCapabilities;
/**
 * Read the installed version once at start. Below 0.123.0 (or unreadable while the workspace exists) the host says so: the
 * cards then keep the `project use` step, and kb notes are not scoped by team.
 */
export declare function refreshYglCapabilities(d: {
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
    readonly read?: YglVersionRead;
}): Promise<YglCapabilities>;
/**
 * Run `start` once the version read has settled (#739 review R1): every card the team engines send depends on it, so they
 * must not start on the unknown default. The read is bounded (15 s), and a failed read settles as unknown. The returned
 * function cancels a start that has not happened yet.
 */
export declare function startWhenYglKnown(start: () => void, d: {
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
    readonly read?: YglVersionRead;
}): () => void;
/** For tests: set what the host knows about ygl-trees. */
export declare const setYglCapabilitiesForTest: (next: YglCapabilities, isSettled?: boolean) => void;
/**
 * A team's kb scope (design Y1e): `bench:team-<canvas>`. ygl-trees takes ids of [A-Za-z0-9._-]{1,64}; a canvas name outside
 * that becomes `bench:teamh-<hash>`, so the same canvas always gets the same scope. The two forms never meet (#739 review R2):
 * a literal id always has `-` right after `team`, a hashed one `h`, so no canvas name can take another canvas's hashed scope.
 */
export declare function teamYglScope(canvas: string): string;
/**
 * Create the team's workspace when it has no database.
 * @returns what happened; a failure is logged, never thrown.
 */
export declare function ensureTeamYglHome(d: {
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
    readonly home?: string;
    readonly run?: YglRun;
}): Promise<YglHomeOutcome>;
/** One ygl-trees project per team, named after its canvas (design Y1c): members record into it, the router reads it. */
export declare const teamYglProject: (canvas: string) => string;
/**
 * Create the team's project once in the team workspace (after the workspace itself). `project new` is idempotent; it runs
 * under its own YGL_SESSION, so the selection it makes touches no team session.
 * @returns what happened; a failure is logged, never thrown.
 */
export declare function ensureTeamYglProject(name: string, d: {
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
    readonly home?: string;
    readonly run?: YglRun;
}): Promise<YglHomeOutcome>;
