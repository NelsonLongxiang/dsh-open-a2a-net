import { type DeclareAs } from './node-declaration.ts';
import { type HostPackageDriftReading } from './host-package-drift.ts';
import type { SessionLogHealthReading } from './session-log-health.ts';
import { type OrphanSubprocessReading } from './orphan-subprocess.ts';
/** This package's name: the only package node operations replace. */
export declare const OWN_PACKAGE = "@nelsonlongxiang/dsh-open-a2a-net";
/** How many previous package directories stay as backups. */
export declare const KEEP_BACKUPS = 3;
/** One kept backup. */
export interface NodeOpsBackup {
    readonly id: string;
    readonly version: string;
    readonly at: string;
}
/** What an operation answered. */
export type NodeOpsResult = {
    readonly ok: true;
    readonly from: string;
    readonly to: string;
    readonly backup?: string;
    readonly declaration?: Record<string, unknown>;
} | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
};
/** Everything node operations touch, so the tests can point them at a scratch tree. */
export interface NodeOpsPaths {
    /** The running package's root directory. */
    readonly root: string;
    /** `<dsh-home>/a2a/node-ops`: stage, backups and the log. */
    readonly dir: string;
    /** #936: the profile whose package.json and lockfile declare the package; by default the directory above node_modules. */
    readonly profile?: string;
    /** #1442: read-only check comparing the running `@deepseek-ai/dsh` host against the package on disk at its launch path. */
    readonly hostPackageDrift?: () => HostPackageDriftReading;
    /** #990: read-only session log size & RSS summary (`statSync` only) reported by `NodeOps.status()`. */
    readonly sessionLogHealth?: () => SessionLogHealthReading;
    /** #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone. */
    readonly orphanSubprocess?: () => OrphanSubprocessReading;
}
/**
 * The package root that holds a file of this package: the nearest directory upward whose package.json names it.
 * @param from - a file inside the package.
 * @returns the root, or undefined when none is found.
 */
export declare function ownPackageRoot(from: string): string | undefined;
/** #898 review: a version is one safe path segment (it names a backup directory). */
export declare const SAFE_VERSION: RegExp;
/**
 * #898 review: why a tarball's listing is refused, or undefined when every entry is a plain file or directory under
 * `package/` with a relative path. Reads the verbose listing (`tar -tvzf`), whose first column is the entry type on GNU
 * tar, bsdtar and Windows tar.exe alike.
 */
export declare function tarballListingRefusal(names: readonly string[], verbose: readonly string[]): string | undefined;
/** #898 review: why an unpacked tree is refused (a link, a special file, a hard-linked file), or undefined. */
export declare function unpackedTreeRefusal(root: string): string | undefined;
/** The host's node operations: one at a time, each logged. */
export declare class NodeOps {
    private readonly paths;
    private readonly now;
    private busy;
    private readonly readHostPackageDrift;
    private readonly readOrphanSubprocess;
    /**
     * @param paths - the running package root and the node-ops directory.
     * @param now - the clock.
     */
    constructor(paths: NodeOpsPaths, now?: () => Date);
    private get backups();
    /** #936: the profile declaration saved with each backup, by backup id. */
    private get declarations();
    private get profile();
    /** #936: keep the profile's package.json and lockfile as they are now, with the backup `id`. */
    private saveDeclaration;
    /** #936: write files into the profile, each through a temporary file and a rename. */
    private writeProfile;
    /** #937 review 4: a declaration left as it was because the dependencies changed, for status to report. */
    private get staleMarker();
    /** #936: put a saved declaration back; a file the snapshot lacks is left as it is. */
    private restoreDeclaration;
    /**
     * The kept backups, newest first.
     * @returns the backups.
     */
    listBackups(): NodeOpsBackup[];
    /**
     * What the node runs and what it keeps.
     * @returns the status.
     */
    status(): Record<string, unknown>;
    /** #937 review 4: the declaration's status, plus the drift an install left on purpose (changed dependencies). */
    private declarationWithMarker;
    /** Why this node's package may not be replaced, or undefined when it may. */
    private refusal;
    private log;
    private exclusive;
    /** Move the running root aside as a new backup, carrying its node_modules into `next`; undo on failure. */
    private swap;
    /**
     * Replace this plugin with the package in a tarball.
     * @param tgz - the `npm pack` tarball.
     * @param sha256 - its expected digest (hex); a mismatch refuses.
     * @param who - the caller, for the log.
     * @param forceDeps - accept a tarball whose dependencies differ.
     * @param declare - #936: declare it in the profile as its npm version or as `file:` the kept tarball.
     * @returns what happened.
     */
    install(tgz: Buffer, sha256: string, who: string, forceDeps?: boolean, declare?: DeclareAs): NodeOpsResult;
    /**
     * #936: after an install, make the profile declare what was installed. The old declaration is saved with the backup
     * first; the new one is worked out in full and only then written. Changed dependencies (forceDeps) leave the lockfile's
     * view of them stale, so the declaration is left alone then, and status shows the drift.
     */
    private declareInstalled;
    /**
     * Install the package of a release, which the node fetches itself: over a slow line the caller sends a few words then, not the package.
     * @param version - the release's version.
     * @param sha256 - what the package has to hash to, as the caller knows it.
     * @param who - the caller.
     * @param forceDeps - as for `install`.
     * @param declare - as for `install`.
     * @returns what happened.
     */
    installRelease(version: string, sha256: string, who: string, forceDeps?: boolean, declare?: DeclareAs): Promise<NodeOpsResult>;
    /**
     * Put a backup back in place (the newest when no id is given); the replaced directory becomes a backup itself.
     * @param who - the caller, for the log.
     * @param id - the backup.
     * @returns what happened.
     */
    rollback(who: string, id?: string): NodeOpsResult;
    /**
     * Log a restart request and its answer.
     * @param who - the caller.
     * @param answer - what the restart route said.
     */
    logRestart(who: string, answer: Record<string, unknown>): void;
}
