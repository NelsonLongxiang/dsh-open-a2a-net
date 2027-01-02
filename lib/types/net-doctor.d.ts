/**
 * #838 A: the network doctor. A read-only, offline view of how this host's four hot network keys are set: the effective
 * value, which layer it came from, whether the home-layer file and the running value agree, and the checks the host can
 * make on its own (no network, no peer call).
 *
 * What it must not do: turn a peer's report about us into an action. The rejected-request rows (`claimRejectsRecent`)
 * are the caller's own, unverified declarations (caller and callerUrl are self-reported and the signature did not
 * verify), so they only become a hint about what the OTHER host might change. With `unknown-host` the signature did
 * verify, and the hint is for this host's owner. This module never drafts a change for either host from these rows.
 * Credentials never appear in the output (apiKey and linkKeys are not read here).
 * @module @nelsonlongxiang/dsh-open-a2a-net/net-doctor
 */
import { type NetworkKey, type Taken } from './owner-settings.ts';
import type { PairedPeer } from './paired-peers.ts';
import { type AddressShut } from './peer-door.ts';
import { type AdmissionRecords } from './task-auth.ts';
import type { VerifiedUnadmittedRow } from './verified-unadmitted.ts';
/** `unknown`: the home file could not be read. */
export type NetLayer = 'default' | 'profile' | 'home' | 'unknown';
/** The schema defaults of the hot network keys (src/config.ts), for the layer reading. */
export declare const NET_KEY_DEFAULTS: Readonly<Record<NetworkKey, unknown>>;
/** The a2a settings of the home patch file. */
export interface HomeBlock {
    readonly blockPresent: boolean;
    readonly values: Partial<Record<NetworkKey, unknown>>;
    /** Keys whose value cannot be told from the file: one the host works out when it starts (`!!js`), or all of them. */
    readonly unparsed: readonly NetworkKey[];
    /** Why nothing is known of the file. */
    readonly unread?: string;
}
/**
 * The network keys of the home patch file.
 * @param read - what the host takes from that file (src/home-layer.ts `takesFrom`).
 */
export declare function readHomeBlock(read: Taken | Error | undefined): HomeBlock;
export interface EffectiveRow {
    readonly key: NetworkKey;
    readonly running: unknown;
    readonly source: NetLayer;
    /** The value the home file holds for this key, when it holds one. */
    readonly file?: unknown;
    /** same: file and running agree; differs: the file was written but the running value is another (restart pending, or the reload ignored it); none: the file does not name the key; unparsed: present, shape not read. */
    readonly fileState: 'same' | 'differs' | 'none' | 'unparsed';
}
export declare function effectiveNetView(args: {
    readonly running: Readonly<Record<NetworkKey, unknown>>;
    readonly defaults: Readonly<Record<string, unknown>>;
    readonly home: HomeBlock;
}): {
    readonly rows: readonly EffectiveRow[];
    readonly notes: readonly string[];
};
export interface DoctorFinding {
    readonly code: string;
    readonly severity: 'warn' | 'info';
    /** Whose configuration the finding is about. */
    readonly about: 'this-host' | 'peer-declared-unverified';
    readonly message: string;
}
/** What a rejected inbound request usually means for the host that sent it. A hint only: the row it came from is unverified. */
export declare const REJECT_HINTS: Readonly<Record<string, string>>;
export interface DoctorRejectRow {
    readonly caller: string;
    readonly callerUrl: string;
    readonly reason: string;
    readonly count: number;
    readonly lastAt: number;
}
export interface DoctorMissRow {
    readonly caller: string;
    readonly audience: string;
    readonly count: number;
    readonly lastAt: number;
}
/** The checks this host can make about itself, offline. */
export declare function localFindings(args: {
    readonly running: Readonly<Record<NetworkKey, unknown>>;
    readonly announce: boolean;
    /** The address the web server is bound to, when known. */
    readonly boundHost?: string | undefined;
    /** The own port for other hosts, when one is set (src/peer-door.ts). */
    readonly peerDoor?: {
        readonly port: number;
        readonly host: string;
        readonly open: boolean;
        readonly why?: string;
    } | undefined;
    /** What other hosts got at this host's own address when it was last tried, if not its card. */
    readonly addressShut?: AddressShut | undefined;
    readonly claimRejects: readonly DoctorRejectRow[];
    readonly boundMisses: readonly DoctorMissRow[];
    /** #838 S2f: cryptographically verified callers refused for missing canvas/team admission on this host. */
    readonly verifiedUnadmitted?: readonly VerifiedUnadmittedRow[];
    /** #1477 C-min O4 A: paired requests refused because a cached card for the caller URL holds another key. */
    readonly pairedPinKeyConflict?: number;
}): DoctorFinding[];
/** The most audiences a host lists (the staffing executor refuses a 17th; a test pins the two together). */
export declare const SUGGEST_AUDIENCE_MAX = 16;
/** One step of a suggested blueprint fragment: the same `{ op, params }` shape a team builder's blueprint carries. */
export interface SuggestedOp {
    readonly op: 'network.audience.add' | 'network.peer.remove';
    readonly params: {
        readonly url: string;
    };
}
/**
 * #838 Slice 1 T1: a read-only blueprint fragment that would fix what this host found about ITSELF.
 *
 * Only findings whose fix is one unambiguous step become an op: an audience a verified caller signed for and this host does
 * not list (`audience-miss` → `network.audience.add`), and one peer written two ways (`peer-duplicate-spelling` → remove the
 * later spelling, unless an originClaimByPeer entry is keyed by it, which the remove would refuse). An empty originClaimUrl on
 * loopback, or a mapping for a host not in peers, has more than one right fix, so it stays a finding only.
 *
 * The peers' rejected-request rows are not an input here at all (`claimRejectsRecent` is the caller's own, unverified
 * declaration): no argument can carry them, so nothing a peer reports can turn into a change for this host.
 * The fragment is returned, never run: it names this host as its `targetHost` and goes through the owner's blueprint
 * confirmation like any other. Without a known host id there is no fragment (a fragment that cannot name its host could run
 * on the wrong one).
 */
export declare function suggestFixes(args: {
    readonly running: Readonly<Record<NetworkKey, unknown>>;
    readonly boundMisses: readonly DoctorMissRow[];
    /** This host's id as a blueprint's `targetHost` names it (`<team>@<fp8>`). */
    readonly hostId: string | undefined;
}): {
    readonly targetHost: string;
    readonly ops: readonly SuggestedOp[];
    readonly basis: readonly string[];
} | undefined;
/** #838 S2f: read-only summary of persisted `paired-peers.json` for `net-doctor` and `superagent_net_doctor` (no raw keys). */
export interface PairedHostDoctorRow {
    readonly id: string;
    readonly name: string;
    readonly team: string;
    readonly baseUrl: string;
    readonly fingerprint: string;
    readonly pairedAt: string;
    readonly revokedAt: string | null;
}
export type PairedHostsSummary = {
    readonly ok: false;
    readonly code: 'unreadable';
} | {
    readonly ok: true;
    readonly activeCount: number;
    readonly revokedCount: number;
    readonly peers: readonly PairedHostDoctorRow[];
};
export declare function pairedHostsSummary(rows: readonly PairedPeer[] | undefined): PairedHostsSummary;
/** #838 S2g: one read-only admission step derived strictly from cryptographically verified unadmitted attempts. */
export type SuggestedAdmissionOp = {
    readonly op: 'canvas.requester.add';
    readonly params: {
        readonly canvas: string;
        readonly handle: string;
        readonly home: string;
    };
} | {
    readonly op: 'canvas.member.add';
    readonly params: {
        readonly canvas: string;
        readonly member: string;
        readonly home?: string;
    };
};
export interface AdmissionSuggestion {
    readonly targetHost: string;
    readonly ops: readonly SuggestedAdmissionOp[];
    readonly basis: readonly string[];
}
/**
 * #838 S2g (§2.4): derive a read-only admission blueprint fragment for the team builder from cryptographically
 * VERIFIED inbound callers that lacked canvas admission (`verifiedUnadmitted`).
 *
 * Security boundary:
 * - Takes ONLY `verifiedUnadmitted` (already Ed25519-verified on wire). No parameter accepts `claimRejectsRecent`.
 * - Returned as a read-only fragment bound to `targetHost` (`<team>@<fp8>`); NEVER executed here.
 * - Superagent team canvases receive `canvas.requester.add` only for verified remote CLI handles (`CLI_HANDLE_RE`)
 *   with a credential-free http(s) `home` origin. Plain canvases receive `canvas.member.add` for verified remote CLI
 *   handles (with `home`) or verified remote sessions owner-qualified with `@<signerFp8>` (without `home`).
 */
export declare function suggestAdmissionFixes(args: {
    readonly verifiedUnadmitted: readonly VerifiedUnadmittedRow[];
    /** This host's id as a blueprint's `targetHost` names it (`<team>@<fp8>`). */
    readonly hostId: string | undefined;
    /** Superagent team canvas names currently on this host. */
    readonly teamCanvases: ReadonlySet<string>;
    /** Plain (non-team) canvas names currently on this host. */
    readonly plainCanvases: ReadonlySet<string>;
    /** Already-admitted external CLI requesters per superagent team canvas, to suppress stale suggestions. */
    readonly existingRequesters?: ReadonlyMap<string, ReadonlySet<string>>;
    /** Already-admitted members per plain canvas, to suppress stale suggestions. */
    readonly existingMembers?: ReadonlyMap<string, ReadonlySet<string>>;
}): AdmissionSuggestion | undefined;
/** #57 S3: maximum CLI handles checked in one signed `POST /a2a/link-check` request (bounded read amplification). */
export declare const LINK_CHECK_CLI_MAX = 16;
export type TargetCliCheckStatus = 'ready' | 'missing-admission' | 'missing-pin' | 'pin-mismatch' | 'local-conflict' | 'unknown';
export type TargetCliPinState = 'matched' | 'missing' | 'mismatch' | 'unknown';
/** One read-only target-host CLI admission & home-pin configuration verdict (`#57` S3). Never leaks another peer's pinned URL. */
export interface TargetCliCheckRow {
    readonly handle: string;
    readonly status: TargetCliCheckStatus;
    readonly online: 'online' | 'unknown';
    readonly admitted: boolean | 'unknown';
    readonly pin: TargetCliPinState;
    readonly rule?: 'remote-ref-cli' | 'scope-off';
    readonly basis?: readonly string[];
    readonly next?: string;
}
export interface TargetCliProbe {
    readonly handle: string;
    /** Confirmed online on the verified caller host's fresh card + CLI card, or `'unknown'` when unconfirmed/unowned. */
    readonly online: 'online' | 'unknown';
}
/** Parse, validate, deduplicate, and bound `checkCli` handles from a signed `POST /a2a/link-check` payload. */
export declare function parseCheckCliHandles(raw: unknown): readonly string[];
/**
 * #57 S3: pure read-only target-host CLI admission and home-pin evaluation.
 *
 * Security & honesty invariants:
 * - Reuses `remoteCliBasis` (src/task-auth.ts) and `cliHomeOrigin` (src/cli-home.ts) so configuration verdicts stay
 *   aligned with live `remote-ref-cli` admission.
 * - When `online !== 'online'` or `callerUrl` has no valid origin, refuses to guess and never discloses this host's
 *   admission or pin records for an unverified/unowned handle (returns `status: 'unknown'`, `admitted: 'unknown'`, `pin: 'unknown'`).
 * - When a handle is pinned to another host (`pin: 'mismatch'`), NEVER reveals the other host's pinned URL.
 */
export declare function evaluateTargetCliChecks(args: {
    readonly probes: readonly TargetCliProbe[];
    readonly callerUrl: string;
    readonly records: AdmissionRecords;
}): readonly TargetCliCheckRow[];
/**
 * Validate and allowlist peer-returned `cliChecks` against the exact handles this host asked about.
 * Any missing requested handle becomes `unknown` so an empty or partial peer reply never reports false `ready`.
 */
export declare function sanitizeTargetCliChecksFromPeer(raw: unknown, requestedHandles: readonly string[]): readonly TargetCliCheckRow[];
