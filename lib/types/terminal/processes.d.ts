import type { ProcessInfo } from './protocol.ts';
export declare function processSnapshot(): Promise<string>;
/** Linux stat field 22 counts ticks since boot. A process name may itself contain spaces or ')'. */
export declare function linuxBirth(pid: number, parent: number): string | undefined;
export declare class ProcessFamily {
    private readonly root;
    private readonly birth?;
    private seen?;
    constructor(root: number, birth?: typeof linuxBirth | undefined);
    observe(snapshot: string): {
        bytes: number;
        alive: ProcessInfo[];
        uncertain?: boolean;
    };
}
