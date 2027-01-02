export declare const PI_EVENTS_KEPT = 512;
export type PiEventState = 'pending' | 'applied';
export declare class PiEvents {
    private readonly path;
    private readonly seen;
    constructor(path: string);
    /** The state the seat's fact was recorded in, if any. */
    state(seat: string, run: string, event: string): PiEventState | undefined;
    /** Record the seat's fact in `state`: written to disk first, then kept; a failed write throws and changes nothing. */
    record(seat: string, run: string, event: string, state: PiEventState): void;
}
