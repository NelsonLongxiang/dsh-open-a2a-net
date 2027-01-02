/**
 * #838 H: hot-loadable network keys. `peers`, `originClaimUrl`, `originClaimAudiences`, `originClaimByPeer` and the #1477
 * C-min switch `originClaimPinnedKeys` are read
 * through one process-wide snapshot that the home-layer writer (owner-settings.ts writeHomeA2a) replaces atomically after
 * a successful write, so a change shows up in `host.*` and in the next request without a restart. `teamScope` is already
 * hot-applied by its own holder; `announce` starts and stops a discovery announcer, so it keeps its restart-pending contract.
 *
 * The snapshot is not a second source of truth: values come from the boot config and from what the single home-layer writer
 * wrote, are checked with the same shape rules the schema applies at boot, and an invalid value is ignored with a warning
 * (the previous value stays), exactly as an invalid boot entry is. Nothing here opens an endpoint: only the local writer
 * and the host's own watcher of its settings files (`liveChange`) lead to `reload`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/live-net-config
 */
import { type NetworkKey } from './owner-settings.ts';
export type LiveNetKey = NetworkKey;
/** What one reload changed; the host uses it to drop caches that a removed entry would otherwise keep alive. */
export interface LiveNetDiff {
    readonly changed: readonly LiveNetKey[];
    /** Keys whose written value was invalid: ignored, the previous value stays. */
    readonly ignored: readonly LiveNetKey[];
    readonly removedPeers: readonly string[];
    readonly removedAudiences: readonly string[];
    readonly removedByPeer: readonly string[];
}
/** The schema's shape for each hot key (src/config.ts): peers/originClaimAudiences string[], originClaimUrl string, originClaimByPeer string map, originClaimPinnedKeys boolean. */
export declare function sanitizeLiveNetValue(key: LiveNetKey, value: unknown): {
    readonly ok: true;
    readonly value: unknown;
} | {
    readonly ok: false;
};
export interface LiveNet<C extends object> {
    /** The boot config with the hot network keys served from the snapshot; hand this to everything that reads them. */
    readonly config: C;
    /** Replace the snapshot from the keys the home-layer writer wrote (unknown keys are skipped). */
    reload(overlay: Readonly<Record<string, unknown>>, warn?: (message: string) => void): LiveNetDiff;
}
/** Those settings as `after` has them; undefined when `after` differs from the running configuration in any other setting. */
export declare function liveChange(running: object, after: object): Record<string, unknown> | undefined;
/** The same peer: same origin and same path, trailing slashes and a bare root ignored. */
export declare function sameHostUrl(a: string, b: string): boolean;
/** Drop every entry keyed by a removed peer from each map (card cache, signed discovery set, ...). Returns how many went. */
export declare function forgetPeerEntries(removedPeers: readonly string[], ...maps: ReadonlyArray<Map<string, unknown>>): number;
export declare function createLiveNetConfig<C extends object>(boot: C): LiveNet<C>;
