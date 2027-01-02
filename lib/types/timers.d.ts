/**
 * Timers that end with the plugin, on the context's own `effect`. DSH has a service for this, under another name from 0.4.0 on
 * (`timer`, then `std:timer`): a plugin that asks for the one never starts on a host with the other.
 */
interface Owner {
    effect(execute: () => () => void, label?: string): () => unknown;
}
/** Call `callback` once after `ms`. What comes back calls it off. */
export declare function onceAfter(ctx: Owner, callback: () => void, ms: number): () => void;
/** Call `callback` every `ms`, until what comes back is called. */
export declare function repeatEvery(ctx: Owner, callback: () => void, ms: number): () => void;
export {};
