import { type Piece } from './address.ts';
import type { Pin, Volume } from './layerfs.ts';
export declare function nonce(): string;
export interface Lease extends Piece {
    drive: Volume;
    seen: string | null;
    saved: Pin;
}
export interface Intent extends Piece {
    work?: string;
    order: number;
    previous: string | null;
    attempt: string;
    message: string;
    branch: string;
    base: string;
    workspace: string;
}
export interface Saved extends Piece, Pin {
    work?: string;
    order: number;
    previous: string | null;
    attempt: string;
    message: string;
}
export declare class History {
    #private;
    constructor(root: string);
    initialize(): Promise<void>;
    remember(work: string, lease: Lease): Promise<void>;
    resume(member: string, work: string): Promise<Lease>;
    forget(work: string): Promise<void>;
    list(): Promise<Saved[]>;
    latest(ref: Piece): Promise<Saved | undefined>;
    at(ref: Piece, version?: string): Promise<Saved>;
    expect(ref: Piece, version: string | null): Promise<Saved | undefined>;
    begin(record: Intent): Promise<void>;
    pending(): Promise<Intent[]>;
    finish(record: Intent): Promise<void>;
    retain(intent: Intent, commit: string): Promise<void>;
    publish(intent: Intent, commit: string): Promise<Saved>;
}
