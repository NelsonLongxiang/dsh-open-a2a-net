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
import { isDeepStrictEqual } from 'node:util';
import { NETWORK_KEYS } from "./owner-settings.js";
const isStringArray = (value) => Array.isArray(value) && value.every(item => typeof item === 'string');
const isStringRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'string');
/** The schema's shape for each hot key (src/config.ts): peers/originClaimAudiences string[], originClaimUrl string, originClaimByPeer string map, originClaimPinnedKeys boolean. */
export function sanitizeLiveNetValue(key, value) {
    if (key === 'originClaimUrl')
        return typeof value === 'string' ? { ok: true, value } : { ok: false };
    if (key === 'originClaimPinnedKeys')
        return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
    if (key === 'originClaimByPeer')
        return isStringRecord(value) ? { ok: true, value: Object.freeze({ ...value }) } : { ok: false };
    return isStringArray(value) ? { ok: true, value: Object.freeze([...value]) } : { ok: false };
}
/** The settings a running host takes as they are written: the network keys, and the two the owner panel applies at once. */
const LIVE_KEYS = [...NETWORK_KEYS, 'teamScope', 'seatNames'];
/** Those settings as `after` has them; undefined when `after` differs from the running configuration in any other setting. */
export function liveChange(running, after) {
    const part = (config, live) => Object.fromEntries(Object.entries(config).filter(([key]) => LIVE_KEYS.includes(key) === live));
    return isDeepStrictEqual(part(running, false), part(after, false)) ? part(after, true) : undefined;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const removed = (before, after) => before.filter(item => !after.includes(item));
/** The same peer: same origin and same path, trailing slashes and a bare root ignored. */
export function sameHostUrl(a, b) {
    try {
        const x = new URL(a);
        const y = new URL(b);
        return x.origin === y.origin && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '');
    }
    catch {
        return a === b;
    }
}
/** Drop every entry keyed by a removed peer from each map (card cache, signed discovery set, ...). Returns how many went. */
export function forgetPeerEntries(removedPeers, ...maps) {
    let dropped = 0;
    for (const map of maps)
        for (const key of [...map.keys()])
            if (removedPeers.some(url => sameHostUrl(key, url))) {
                map.delete(key);
                dropped += 1;
            }
    return dropped;
}
export function createLiveNetConfig(boot) {
    let state = {
        peers: boot.peers,
        originClaimUrl: boot.originClaimUrl,
        originClaimAudiences: boot.originClaimAudiences,
        originClaimByPeer: boot.originClaimByPeer,
        originClaimPinnedKeys: boot.originClaimPinnedKeys,
    };
    const config = Object.defineProperties({ ...boot }, Object.fromEntries(NETWORK_KEYS.map(key => [key, { enumerable: true, configurable: false, get: () => state[key] }])));
    return {
        config,
        reload(overlay, warn) {
            const next = { ...state };
            const changed = [];
            const ignored = [];
            for (const key of NETWORK_KEYS) {
                if (!Object.hasOwn(overlay, key))
                    continue;
                const checked = sanitizeLiveNetValue(key, overlay[key]);
                if (!checked.ok) {
                    ignored.push(key);
                    warn?.(`a2a: hot reload ignored ${key}: the written value has the wrong shape; the previous value stays`);
                    continue;
                }
                if (!same(state[key], checked.value)) {
                    next[key] = checked.value;
                    changed.push(key);
                }
            }
            const before = state;
            state = next; // one atomic swap: a request in flight keeps the object it already read
            const list = (key, source) => (key === 'originClaimByPeer' ? Object.keys((source[key] ?? {})) : Array.isArray(source[key]) ? source[key] : []);
            return {
                changed, ignored,
                removedPeers: removed(list('peers', before), list('peers', next)),
                removedAudiences: removed(list('originClaimAudiences', before), list('originClaimAudiences', next)),
                removedByPeer: removed(list('originClaimByPeer', before), list('originClaimByPeer', next)),
            };
        },
    };
}
