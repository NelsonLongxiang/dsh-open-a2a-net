/**
 * #852 B0: the read-only preview of a standing authorization for a team builder's blueprint (design
 * docs/design/superagent-builder-standing-authorization.md §0.3, §1, §5).
 *
 * It compares a HYPOTHETICAL authorization record with a blueprint entry, the host's identity and what the host can show of
 * its own state, and answers `match`, `mismatch` or `unprovable` with one line per check. It is not an authorization and runs
 * nothing: it writes no record, uses no quota, consumes no challenge, and calls no confirmation or execution entry point. The
 * standing path itself is off: there is no issuing path, no store and no effect adapter in this host, so a `match` only says
 * "the hypothetical record would cover this blueprint if it existed". Anything the host cannot read is `unprovable`, never
 * guessed, and an unprovable check keeps the verdict from being `match`.
 *
 * Only the first candidate of the design is previewed: a blueprint of exactly one `session.seatName.set`. Everything the page
 * keeps with the owner's own confirmation (keys, admission lists, network and trust, canvas and team members, rules, tools,
 * cross-host effects, issuing or revoking an authorization) is a mismatch here, by category.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/standing-preview
 */
export declare const STANDING_PREVIEW_NOTICE = "This is a preview, not an authorization: nothing is written, no quota is used and nothing will run. Standing authorization is off on this host.";
export declare const PREVIEWED_ACTION = "session.seatName.set";
/** What a record the owner might one day issue would hold (design §2). Here it is only ever supplied by the caller. */
export interface HypotheticalAuthorization {
    readonly version?: unknown;
    readonly id?: unknown;
    /** The digest of the exact proposal (the blueprint's content hash). */
    readonly proposalDigest?: unknown;
    readonly host?: {
        readonly id?: unknown;
        readonly generation?: unknown;
    };
    readonly builder?: {
        readonly session?: unknown;
        readonly generation?: unknown;
    };
    readonly action?: unknown;
    readonly target?: {
        readonly session?: unknown;
        readonly sessionGeneration?: unknown;
        readonly resourceRevision?: unknown;
    };
    readonly params?: {
        readonly name?: unknown;
    };
    readonly notBefore?: unknown;
    readonly expiresAt?: unknown;
    readonly maxUses?: unknown;
    readonly rate?: {
        readonly max?: unknown;
        readonly windowMs?: unknown;
    };
    readonly confirmation?: {
        readonly by?: unknown;
        readonly challenge?: unknown;
        readonly digest?: unknown;
    };
}
export interface PreviewBlueprint {
    readonly id: string;
    readonly hash: string;
    readonly state: string;
    readonly by: {
        readonly session?: string;
    };
    readonly ops: ReadonlyArray<{
        readonly op: string;
        readonly params: Readonly<Record<string, unknown>>;
    }>;
}
/** What the host can read about itself. Every field is optional: a missing one makes its checks `unprovable`. */
export interface PreviewHost {
    readonly id?: string;
    readonly generation?: string;
    /** The builder session the host currently binds, and that binding's generation. */
    readonly builderBinding?: {
        readonly session: string;
        readonly generation: string;
    };
    /** The target session's identity generation and the current revision of the resource a write would change. */
    readonly target?: {
        readonly session: string;
        readonly generation?: string;
        readonly resourceRevision?: string;
    };
}
/** The authoritative state of the record. No such store exists yet, so callers other than tests leave it out. */
export interface PreviewRecordState {
    readonly revoked: boolean;
    readonly uses: number;
    readonly usesInWindow: number;
    readonly consumedChallenges: readonly string[];
}
export type CheckStatus = 'pass' | 'fail' | 'unprovable';
export interface PreviewCheck {
    readonly id: string;
    readonly status: CheckStatus;
    readonly detail: string;
}
export interface StandingPreview {
    readonly preview: true;
    readonly notice: string;
    readonly standingAuthorization: 'off';
    readonly wouldExecute: false;
    readonly verdict: 'match' | 'mismatch' | 'unprovable';
    readonly blueprint: string;
    readonly checks: readonly PreviewCheck[];
    /** One line per check that did not pass, for the owner to read. */
    readonly reasons: readonly string[];
}
export declare function previewStandingAuthorization(args: {
    readonly authorization: HypotheticalAuthorization | undefined;
    readonly blueprint: PreviewBlueprint;
    readonly host: PreviewHost;
    readonly nowMs: number;
    readonly state?: PreviewRecordState;
}): StandingPreview;
/** Parse the hypothetical record a caller passes (JSON text, at most 4000 characters); anything else is no record. */
export declare function parseHypotheticalAuthorization(raw: string | null | undefined): HypotheticalAuthorization | undefined;
