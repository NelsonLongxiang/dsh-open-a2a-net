export type MachineSystem = 'windows' | 'mac' | 'linux' | 'wsl';
export interface Machine {
    /** The first 12 hex digits of the SHA-256 of the board's number in capitals. */
    readonly id: string;
    readonly name: string;
}
/** Which operating system this process runs on; WSL is distinguished from native Linux via `/proc/version`. */
export declare function detectSystem(platform?: NodeJS.Platform, readProcVersion?: () => Promise<string>): Promise<MachineSystem>;
/**
 * The number of a home folder on it, for a host that is told of the sessions kept there: one machine may have several. The
 * Windows of a machine and each Linux inside it have their own, perhaps with the same path.
 */
export declare function homeNumber(path: string): Promise<string>;
/** @returns the machine, or undefined where no number can be read. */
export declare function thisMachine(): Promise<Machine | undefined>;
