/**
 * #909 Slice 0 (S0) foundation — Closed progressive-disclosure dispatcher, 3-level role-filtered `help` engine,
 * empty-shell visibility predicate, and B2 immutable credential-card binding primitives.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/tool-dispatch
 */
import { ACTION_IDENTITY_FORMAT_VERSION, ActionIdentityRegistry, ActionJournal, type ActionIdentity } from './action-identity.ts';
import { type CanonicalActionEntry } from './tool-manifest.ts';
import type { Role } from './role-tools.ts';
export interface ActionOpHelp {
    readonly op: string;
    readonly summary: string;
    readonly paramsSchema: Record<string, unknown>;
    readonly preconditions?: readonly string[];
    readonly example?: Record<string, unknown>;
}
/**
 * Validate `a2a` action `params` against the enrolled action's declared `requiredParams` and `paramsSchema` (#909 L3).
 * Runs after authorization (never leaks parameter shapes to unauthorized callers) and before `ActionJournal.recordStart`
 * (never taints the journal or crashes a legacy handler on missing/mistyped arguments).
 */
export declare function validateActionParams(params: Record<string, unknown>, help: ActionHelpSpec): string | undefined;
export interface ActionHelpSpec {
    readonly summary: string;
    readonly requiredParams: readonly string[];
    readonly paramsSchema: Record<string, unknown>;
    readonly preconditions?: readonly string[];
    readonly sideEffects?: string;
    readonly example?: Record<string, unknown>;
    /** Optional role-specific guidance (e.g. `ticket/read` hides observer-only kinds from members). */
    readonly roleNotes?: Partial<Record<Role | 'ordinary', string>>;
    /** Optional per-op drilldown index (`blueprint/propose` ops). */
    readonly ops?: readonly ActionOpHelp[];
}
export interface DispatchCallerContext {
    readonly authenticated: boolean;
    readonly executorSession?: string;
    readonly authoritySession?: string;
    readonly role?: Role;
    readonly teamRef?: string;
    readonly granted?: readonly string[];
    readonly blocked?: readonly string[];
    readonly allowedMcpServers?: readonly string[];
    /** #909 S3g: whether this exact session holds an active peer-channel grant (`peerMessageOf`; default false). */
    readonly peerMessage?: boolean;
    /** Real agent object forwarded untouched to the canonical handler (never replaced by parent session). */
    readonly agent?: unknown;
    /** Optional abort signal from the tool runtime, forwarded untouched to handlers that honor cancellation (e.g. `builder/issue-file`, `file/fetch`). */
    readonly signal?: AbortSignal;
    readonly transportName?: string;
    readonly callId?: string;
    readonly rootCallId?: string;
    readonly parentCallId?: string;
    readonly subCallId?: string;
}
export interface EnrolledHandlerResult {
    readonly ok: boolean;
    readonly value: unknown;
    readonly presentationMeta?: Record<string, unknown>;
    readonly peerContent?: boolean;
    readonly outboundBody?: boolean;
    readonly errorCode?: string;
}
export interface EnrolledCanonicalAction {
    readonly capabilityId: string;
    readonly help: ActionHelpSpec;
    /** Optional host-availability predicate (e.g. peer-channel enabled, feature flag on). */
    readonly available?: (ctx: DispatchCallerContext) => boolean;
    /** Execute the real business handler with inner params and original caller context/agent. */
    readonly execute: (params: Record<string, unknown>, ctx: DispatchCallerContext, identity: ActionIdentity) => Promise<EnrolledHandlerResult> | EnrolledHandlerResult;
}
export type DispatchOutcome = {
    readonly ok: true;
    readonly kind: 'help';
    readonly identity: ActionIdentity;
    readonly value: Record<string, unknown>;
    readonly presentationMeta?: Record<string, unknown>;
} | {
    readonly ok: true;
    readonly kind: 'action';
    readonly identity: ActionIdentity;
    readonly value: unknown;
    readonly presentationMeta: Record<string, unknown>;
} | {
    readonly ok: false;
    readonly kind: 'denied' | 'error';
    readonly code: string;
    readonly error: string;
    /** Structured failure payload returned by an executed legacy action (preserved verbatim by the root tool). */
    readonly value?: Record<string, unknown>;
    readonly presentationMeta?: Record<string, unknown>;
    readonly identity: ActionIdentity;
};
export interface A2aToolDispatcherDeps {
    readonly journal?: ActionJournal;
    readonly identityRegistry?: ActionIdentityRegistry;
    /** Optional custom authorization override; defaults to `canonicalCapabilityRefusal`. */
    readonly authorize?: (ctx: DispatchCallerContext, entry: CanonicalActionEntry, params?: unknown) => string | undefined;
    /** Optional host provenance resolver (`peerContentOf` / `outboundBodyMeta`) so journal & meta match legacy tools exactly. */
    readonly resolveProvenance?: (legacyName: string, params: unknown, value: unknown, ok: boolean) => {
        readonly peerContent: boolean;
        readonly outboundBody: boolean;
    };
}
/**
 * Closed progressive-disclosure dispatcher for `a2a-tools/1` (#909 S0).
 * Only explicitly enrolled canonical actions are callable; unenrolled capabilities never fall into reflection.
 */
export declare class A2aToolDispatcher {
    private readonly enrolled;
    readonly identityRegistry: ActionIdentityRegistry;
    private readonly journal?;
    private readonly authorizeFn;
    private readonly resolveProvenance?;
    constructor(deps?: A2aToolDispatcherDeps);
    /** Enroll a canonical capability handler onto the closed manifest. Rejects unknown or duplicate capability IDs. */
    enroll(handler: EnrolledCanonicalAction): void;
    enrolledCapabilityIds(): readonly string[];
    private visibleEnrolledFor;
    /**
     * Empty-shell avoidance predicate (#909 §2.2):
     * expose `a2a` to a session ONLY when it currently has at least one enrolled, available, authorized action.
     */
    shouldExposeRoot(ctx: DispatchCallerContext): boolean;
    /** How many enrolled, available, authorized actions this caller may use now (S4w: the root is registered for it only above a floor). */
    visibleActionCount(ctx: DispatchCallerContext): number;
    private buildHelpResponse;
    /**
     * Dispatch a single `a2a` root-envelope call through identity resolution, live authorization,
     * durable before/after `ActionJournal` barriers, and canonical execution.
     */
    dispatch(ctx: DispatchCallerContext, rawInput: unknown, token?: object): Promise<DispatchOutcome>;
}
/** Host-owned immutable credential-card binding persisted at audit time (#909 §2.3 B2). */
export interface CredentialCardBinding {
    readonly formatVersion: typeof ACTION_IDENTITY_FORMAT_VERSION;
    readonly manifestRevision: string;
    readonly teamRef: string;
    readonly authoritySession: string;
    readonly executorSession: string;
    readonly traceRef: string;
    readonly targetKind: 'canonical-a2a' | 'native-tool' | 'unresolved';
    /** Exact canonical capability ID (or exact non-A2A native tool name); undefined when unresolved. */
    readonly targetId: string | undefined;
    readonly policyScope: 'member';
}
/** Create an immutable host-owned credential-card binding directly from an audited `ActionIdentity` (or non-A2A tool name). */
export declare function credentialBindingFromIdentity(opts: {
    readonly identity?: ActionIdentity;
    readonly nativeToolName?: string;
    readonly teamRef: string;
    readonly authoritySession: string;
    readonly executorSession: string;
    readonly traceRef: string;
}): CredentialCardBinding;
export type CredentialBlockResolution = {
    readonly ok: true;
    readonly capabilityId: string;
    readonly targetKind: 'canonical-a2a' | 'native-tool';
} | {
    readonly ok: false;
    readonly blocked: false;
    readonly code: 'ambiguous-target' | 'unblockable' | 'team-mismatch';
    readonly error: string;
};
/**
 * Resolve the exact canonical block target for a credential card BLOCK action (#909 §2.3 B2).
 * Never falls back to root `a2a`, never guesses across ambiguous legacy names, and preserves `blockableTool` protection.
 */
export declare function resolveCredentialBlockTarget(opts: {
    readonly expectedTeamRef: string;
    readonly binding?: CredentialCardBinding;
    readonly legacyToolName?: string;
    readonly role?: Role;
}): CredentialBlockResolution;
