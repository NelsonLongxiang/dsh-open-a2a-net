/**
 * #931 R2b-a (design docs/design/931-team-assistant-remaining-design.md §2.2): what the owner lets a team's observer do
 * through the `a2a_user` tool. This file is the setting only: how it is parsed, stamped and restored. No tool reads it yet.
 *
 * Fail-closed throughout: it is off unless the browser owner turns it on; a command is allowed only if the manifest
 * (src/user-commands-manifest.ts) lists it as something a team scope may ever allow; the stamp is the host's own.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-scope
 */
export interface AssistantScopeRule {
    readonly enabled: boolean;
    /** Commands the assistant may use, in the manifest's order. */
    readonly allow: readonly string[];
    /** With `api` allowed: the registered write paths it may call besides the read-only GETs. */
    readonly apiWriteAllow?: readonly string[];
    /** The host's own stamp of when the current scope took effect; never taken from a request. */
    readonly armedAt?: string;
}
export declare const ASSISTANT_SCOPE_API_WRITES_MAX = 16;
export declare const ASSISTANT_API_PATH_MAX = 200;
/**
 * The write paths an assistant may ever be given: a closed list that code review adds to, one path at a time. A call through
 * `a2a_user api` lands on the owner's route with the owner's authority, so no path is on it until someone has shown that what
 * it does is within what a team assistant may do. None is yet: until one is, `apiWriteAllow` takes nothing.
 */
export declare const ASSISTANT_API_WRITE_ROUTES: readonly string[];
/**
 * Whatever the list says, a path that begins with one of these is refused: the owner's own hand (delegates, settings, the
 * canvas, the host's administration, the team's own settings, decisions, staffing, members and consent, and so every route
 * under `superagent`) and a seat's stop or release. A prefix, not a path segment: `canvas-layout` and `admin-x` begin with one.
 */
export declare const ASSISTANT_API_NEVER_WRITE_ROUTES: readonly ["/__dsh_a2a/owner-delegates", "/__dsh_a2a/owner-settings", "/__dsh_a2a/node-ops", "/__dsh_a2a/admin", "/__dsh_a2a/canvas", "/__dsh_a2a/fleet-canvas-op", "/__dsh_a2a/superagent", "/__dsh_a2a/user/session/stop", "/__dsh_a2a/user/session/release", "/__dsh_a2a/user/session/answer", "/__dsh_a2a/desk"];
/** A path in its plain form: under the host's own routes, with nothing to resolve, decode or escape. */
export declare function plainApiPathFault(path: unknown): string | undefined;
/** Whether a path begins with a write-forbidden route prefix (case-insensitive, prefix match). */
export declare function isNeverWriteRoute(path: string): boolean;
/**
 * @param raw - the settings value; null clears the scope.
 * @param registered - the write paths that may be named; only tests give another list.
 * @returns the rule (without a stamp), undefined for off, or the reason it is refused.
 */
export declare function parseAssistantScope(raw: unknown, registered?: readonly string[]): AssistantScopeRule | undefined | string;
/**
 * The stamp the new scope takes effect from. Turning it on, or widening it (a command or a write path it did not allow before),
 * restamps it now; tightening keeps the stamp. A scope that is off carries none.
 */
export declare function armAssistantScope(previous: AssistantScopeRule | undefined, next: AssistantScopeRule | undefined, now: string): AssistantScopeRule | undefined;
/**
 * The scope as it was stored: a stamp that is missing or not a time loads a scope that is on as off.
 * @param raw - the stored value.
 */
export declare function restoreAssistantScope(raw: unknown): AssistantScopeRule | undefined;
