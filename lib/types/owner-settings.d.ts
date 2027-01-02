/**
 * Owner-settings persistence (gh#34): the three unlock knobs a remote
 * build-out needs — teamScope / announce / seatNames — written
 * into the HOME patch layer (DSH_HOME/cordis.patch.yml), the authoritative
 * config surface (the 3081 lesson: the home-level patch wins over the
 * profile layer). It sets exactly the keys it is given and leaves the rest of
 * the file as it stands; where that cannot be done line by line, a new a2a row
 * comes at the end. The host's own reader has read every text that is written.
 * @module @nelsonlongxiang/dsh-open-a2a-net/owner-settings
 */
export { parseDisplayLabel } from './display-label.ts';
export interface OwnerSettings {
    /** One switch for routing and information scope (owner ruling 2026-11-18); legacy per-half keys are gone (#282 T1). */
    teamScope?: boolean;
    announce?: boolean;
    seatNames?: Record<string, string>;
    /** #808 P2: network keys the home-layer writer sets, hot since #838 H: peers, originClaimUrl, originClaimAudiences, originClaimByPeer, originClaimPinnedKeys. */
    network?: Partial<Record<NetworkKey, unknown>>;
}
/** #808 P2: the network keys the home-layer writer may set besides the owner keys. Never credentials. */
export declare const NETWORK_KEYS: readonly ["peers", "originClaimUrl", "originClaimAudiences", "originClaimByPeer", "originClaimPinnedKeys"];
export type NetworkKey = typeof NETWORK_KEYS[number];
/** Validated single-item `network.peers` change for `/__dsh_a2a/owner-settings` (#951 S4). */
export interface OwnerNetworkPeersOp {
    readonly action: 'network.peer.add' | 'network.peer.remove';
    readonly url: string;
    readonly nextPeers: string[];
}
export type ParseOwnerNetworkPeersResult = {
    readonly ok: true;
    readonly op: OwnerNetworkPeersOp;
} | {
    readonly ok: false;
    readonly status: 400 | 409;
    readonly code: 'network-peers' | 'peer-exists' | 'peer-missing' | 'peer-in-use';
    readonly error: string;
};
/**
 * #951 S4: parse and validate a single-item `network.peers` add/remove request for `/__dsh_a2a/owner-settings`.
 * Never accepts whole-list replacement, embedded URL credentials, or extra keys under `network`.
 */
export declare function parseOwnerNetworkPeersOp(rawNetwork: unknown, currentPeers: readonly string[], currentOriginClaimByPeer?: Readonly<Record<string, unknown>>): ParseOwnerNetworkPeersResult;
/**
 * #1477 C-min (O5 A): `network: { originClaimPinnedKeys: true | false }` turns pinned-key verification on or off.
 * @param rawNetwork - the request's `network` value.
 * @returns the requested value; undefined for any other network change, which parseOwnerNetworkPeersOp then answers.
 */
export declare function pinnedKeysSwitchOf(rawNetwork: unknown): boolean | undefined;
export type OwnerSettingsRefusalCode = 'method' | 'owner-proof' | 'owner-auth-unavailable' | 'owner-delegate' | 'owner-delegate-scope' | 'on-behalf-of' | 'seat-names' | 'network-peers' | 'peer-exists' | 'peer-missing' | 'peer-in-use' | 'no-recognized-keys' | 'credentials' | 'layout' | 'no-reader' | 'audit' | 'write-failed';
/**
 * #282 S1 R2e: one next step for each refusal `/__dsh_a2a/owner-settings` writes after the shared control gate.
 * Fixed text: names no token, path or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export declare function ownerSettingsRefusalNext(code: OwnerSettingsRefusalCode): string;
/** Shared validation for boot config and owner POST; labels are plain text, never handles or authority. */
export declare function parseSeatNames(value: unknown): Record<string, string> | undefined;
/** Boot config degrades entry-by-entry; owner POST remains all-or-nothing. Never echo label contents in warnings. */
export declare function loadSeatNames(value: unknown, warn: (reason: string) => void): Record<string, string>;
/** #812: credentials never copied from one patch layer into another. */
export declare const SECRET_KEYS: readonly ["apiKey", "linkKeys"];
/** A row of a host's settings file, as the host's own reader has it. */
export type PatchRow = Readonly<Record<string, unknown>>;
/**
 * What a host takes from its settings file: the rows, and the settings of ours they come to. It passes over some rows:
 * one that names another plugin, one that stands before the entry it is about.
 */
export interface Taken {
    readonly rows: readonly PatchRow[];
    readonly config: unknown;
}
/** The disk as the home-layer writer uses it (src/home-layer.ts). */
export interface HomeFiles {
    exists(p: string): boolean;
    read(p: string): string;
    write(p: string, s: string): void;
    /** What the host would take from this text at that place (src/home-layer.ts `takesFrom`). */
    takes(p: string, yaml: string): Taken | Error | undefined;
}
/**
 * #812: the a2a keys in effect, to carry into a new home row, which hides the config of the layers and rows before it.
 * Keys equal to the schema default are left out so the home layer does not pin defaults. A credential refuses the write
 * (`blocked`): copying it would spread a secret, dropping it would silently turn auth off.
 */
export declare function lowerLayerSeed(effective: Readonly<Record<string, unknown>>, defaults: Readonly<Record<string, unknown>>): {
    ok: true;
    seed: Record<string, unknown>;
} | {
    ok: false;
    blocked: string[];
};
/**
 * #808 P2 / #812: the one home-layer a2a write, for the owner-settings route and the team builder's network ops alike.
 * Only our keys change: in their place, or else in a new row at the end, which carries what is in effect as well, as it hides
 * it (credentials refuse). The host's own functions decide: nothing is written from which it would not take all that was
 * there and the change, so that no write leaves a file the host does not start with.
 * @param home - the DSH home (the patch file is <home>/cordis.patch.yml).
 * @param effective - the running a2a config.
 * @param defaults - the schema defaults (left out of a seed).
 */
export declare function writeHomeA2a(home: string, changes: OwnerSettings, effective: Readonly<Record<string, unknown>>, defaults: Readonly<Record<string, unknown>>, fs: HomeFiles, options?: {
    readonly beforeWrite?: () => boolean;
}): {
    ok: true;
    restartNeeded: boolean;
    path: string;
} | {
    ok: false;
    code: 'credentials' | 'layout' | 'no-reader' | 'audit';
    error: string;
    path: string;
};
/** #838 H: subscribe to successful home-layer a2a writes of one home; returns the unsubscribe. */
export declare function onHomeA2aWritten(home: string, listener: (overlay: Readonly<Record<string, unknown>>) => void): () => void;
/** The host brought the configuration as its files have it now: this takes the place of what was written before. */
export declare function homeA2aBrought(home: string, settings: Readonly<Record<string, unknown>>): void;
/** #817 R2: the a2a keys written to this home layer since the host last brought the configuration, whoever wrote them. */
export declare function homeA2aWrittenSinceBoot(home: string): Readonly<Record<string, unknown>>;
