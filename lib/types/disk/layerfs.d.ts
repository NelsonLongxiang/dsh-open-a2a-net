export interface Pin {
    branch: string;
    commit: string;
}
export interface Volume extends Pin {
    workspace: string;
    path: string;
    readOnly: boolean;
}
type Reply = Record<string, unknown>;
export declare function volume(reply: Reply, pin: Pin, readOnly: boolean): Volume;
export declare class LayerFS {
    #private;
    constructor(exe: string, home: string);
    initialize(seed: string): Promise<Pin>;
    fork(from: Pin, branch: string): Promise<Pin>;
    mount(pin: Pin, readOnly: boolean): Promise<Volume>;
    check(drive: Volume): Promise<void>;
    commit(drive: Volume, attempt: string, message: string): Promise<string>;
    result(pin: Pin, attempt: string): Promise<string>;
    releaseStaging(workspace: string, pin: Pin): Promise<'unmounted' | 'not-observed'>;
    unmount(drive: Volume): Promise<void>;
}
export {};
