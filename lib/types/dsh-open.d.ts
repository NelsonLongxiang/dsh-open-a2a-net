import type { NotWoken } from './wake-guard.ts';
export interface DshWorkspace {
    readonly id: string;
    readonly title: string;
    readonly path: string;
    readonly preset?: string;
}
export interface DshPreset {
    readonly id: string;
    readonly name: string;
}
export interface DshOpenInfo {
    readonly workspaces: readonly DshWorkspace[];
    readonly presets: readonly DshPreset[];
}
export type DshOpenResult = {
    readonly ok: true;
    readonly id: string;
    readonly preset?: string;
    readonly joined: boolean;
} | {
    readonly ok: false;
    readonly status: number;
    readonly code: string;
    readonly why?: string;
    readonly error: string;
};
interface HostWorkspace {
    readonly id: string;
    readonly title: string;
    readonly path?: string;
    readonly defaultEnvironmentId?: string;
    readonly sessionIds: readonly string[];
}
export interface HostWorkspaces {
    list(): readonly HostWorkspace[];
    readonly archivedSessionIds: readonly string[];
    readonly environments?: {
        get(id: string): {
            readonly resources: readonly {
                readonly kind: string;
                readonly path?: string;
            }[];
        } | undefined;
    };
}
export interface DshOpenDeps {
    readonly service: (name: string) => unknown;
    /** The preset a session runs, as far as it is known without reading its log. */
    readonly presetOf: (sessionId: string) => string | undefined;
    /** When each session last wrote something. */
    readonly mtimes: () => ReadonlyMap<string, number>;
    /** Whether this host has the session, loaded or stored. */
    readonly has: (sessionId: string) => boolean;
    readonly checkMemory: () => NotWoken | undefined;
    readonly joined: (sessionId: string) => boolean;
    readonly join: (sessionId: string) => {
        readonly ok: boolean;
        readonly error?: string;
    };
    readonly warn: (message: string) => void;
}
/** The folders of a workspace, first the one a new session starts in: its `path` up to DSH 0.3, from 0.4.0 on the directories of its environment. */
export declare function workspaceFolders(registry: HostWorkspaces, { path, defaultEnvironmentId }: HostWorkspace): readonly string[];
/**
 * The host's workspaces, in the order it keeps them, and its presets. A workspace names the preset its latest session
 * ran, or the host's own choice; one whose folder is not known is left out. @returns undefined when this version of the host offers no way to open a session.
 */
export declare function dshOpenInfo(d: DshOpenDeps): Promise<DshOpenInfo | undefined>;
/** Open a session in a workspace and take it into the network. One that could not join was opened all the same. */
export declare function openDshSession(d: DshOpenDeps, workspaceId: string, preset: string | undefined, request: string): Promise<DshOpenResult>;
export {};
