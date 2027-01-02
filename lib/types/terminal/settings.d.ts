import type { MachineTerminals } from './rules.ts';
export interface Binding {
    agent: string;
    root: string;
    /** Absolute, operator-provided paths. The host's already installed terminal-bash is also auto-resolved. */
    backend?: string;
    python?: string;
    gitBash?: string;
    memoryMiB: number;
    lifetimeMs: number;
}
export interface Policy extends MachineTerminals {
    owner?: string;
    binding?: Binding;
    handIdleMs?: number;
}
export declare const DEFAULT_HAND_IDLE_MS: number;
export declare function localPolicy(path: string, team: string, invalid?: () => void): Policy;
/** Resolve links on both sides. This restricts the starting directory, not the shell's subsequent activity. */
export declare function initialFolder(root: string, folder: string): string | undefined;
