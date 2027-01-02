export declare const MAX_BODY: number;
export declare const MAX_TEXT: number;
export declare const uuid: RegExp;
interface Request {
    readonly requestId: string;
}
interface Target extends Request {
    readonly address: string;
}
export type Start = Request & {
    act: 'start';
    team: string;
    folder: string;
    text?: string;
    next?: string;
};
export type Keys = Target & {
    act: 'type';
    epoch: number;
    seq: number;
    text?: string;
    submit?: boolean;
    interrupt?: boolean;
    next?: string;
};
export type Read = Target & {
    act: 'read';
    offset?: number;
    count?: number;
};
export type Ledger = Target & {
    act: 'ledger';
    before?: number;
    limit?: number;
    member?: string;
};
export type Action = Start | Keys | Read | Ledger | (Target & {
    act: 'take';
    epoch: number;
}) | (Target & {
    act: 'stop';
});
export type Reply = {
    ok: true;
    [key: string]: unknown;
} | {
    ok: false;
    code: string;
    next: string;
    leftovers?: ProcessInfo[];
    hand?: string;
    takenAt?: number;
};
export interface ProcessInfo {
    pid: number;
    name: string;
}
/** Never distinguish a missing address from a team or membership the caller cannot see. */
export declare function terminalRefusalNext(code: string): string;
export declare const refused: (code: string) => Reply;
export declare function addressOf(team: string, id: string): string;
export declare function teamOf(address: string): string | undefined;
/** Strictly separate read actions from writes. Never spread a caller's object into a tool call. */
export declare function parseAction(value: unknown): Action | undefined;
export {};
