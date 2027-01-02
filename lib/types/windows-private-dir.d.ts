/** What this host does to keep its a2a journals private. */
export type DirPrivacy = {
    readonly mode: 'posix-0600';
} | {
    readonly mode: 'windows-acl';
    readonly ok: true;
} | {
    readonly mode: 'windows-acl';
    readonly ok: false;
    readonly error: string;
};
/** Runs one executable with arguments (no shell) and returns its stdout. Tests inject a fake. */
export type Exec = (file: string, args: readonly string[]) => string;
/** The SID of the user this process runs as, from `whoami /user /fo csv /nh` (`"domain\user","S-1-5-21-…"`). */
export declare function currentUserSid(exec: Exec, env?: NodeJS.ProcessEnv): string;
/**
 * Restrict `dir` to the current user on Windows; elsewhere report the per-file 0600 mode already in force.
 * @param dir - the a2a state directory (created if missing).
 * @param options - platform, command runner and environment overrides (tests only).
 * @returns the privacy posture, never throws.
 */
export declare function restrictDirToCurrentUser(dir: string, options?: {
    platform?: NodeJS.Platform;
    exec?: Exec;
    env?: NodeJS.ProcessEnv;
}): DirPrivacy;
