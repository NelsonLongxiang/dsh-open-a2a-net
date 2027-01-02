import { A2A_DISPATCH_CONTRACT, type CanonicalActionEntry, type PeerContentClass } from './tool-manifest.ts';
export declare const ACTION_IDENTITY_FORMAT_VERSION: 1;
/** Recursively detects prototype-pollution own keys (`__proto__`, `constructor`, `prototype`) in user input. */
export declare function hasPrototypePollutionKey(value: unknown, depth?: number): boolean;
export type ParsedEnvelope = {
    readonly ok: true;
    readonly kind: 'help';
    readonly domain?: string;
    readonly targetAction?: string;
    readonly targetOp?: string;
} | {
    readonly ok: true;
    readonly kind: 'action';
    readonly domain: string;
    readonly action: string;
    readonly params: Record<string, unknown>;
} | {
    readonly ok: false;
    readonly code: 'invalid-envelope' | 'pollution-key' | 'invalid-help-params';
    readonly error: string;
};
/**
 * Strict fail-closed parser for the `a2a` root envelope (`domain`, `action`, `params`).
 * Rejects extra fields (including caller-supplied `contract`), non-plain objects, non-string selectors,
 * prototype-pollution keys, and invalid `help` parameter combinations.
 */
export declare function parseEnvelopeInput(raw: unknown): ParsedEnvelope;
export type ActionIdentityKind = 'help' | 'action' | 'unresolved';
export interface ActionIdentity {
    readonly formatVersion: typeof ACTION_IDENTITY_FORMAT_VERSION;
    readonly dispatchContract: typeof A2A_DISPATCH_CONTRACT;
    readonly manifestRevision: string;
    readonly executionId: string;
    readonly kind: ActionIdentityKind;
    /** Resolved canonical capability ID (`a2a_help` for local help, `undefined` when unresolved). */
    readonly capabilityId: string | undefined;
    readonly domain: string | undefined;
    readonly action: string | undefined;
    readonly legacyName: string | undefined;
    readonly peerContent: PeerContentClass | 'unknown';
    /** Transport surface that carried the call (`a2a`, legacy tool name, or `run_code`). */
    readonly transportName: string;
    readonly callId: string | undefined;
    readonly rootCallId: string | undefined;
    readonly parentCallId: string | undefined;
    readonly subCallId: string | undefined;
    readonly executorSession: string | undefined;
    readonly authoritySession: string | undefined;
    readonly teamRef: string | undefined;
}
export interface ResolveIdentityInput {
    readonly transportName: string;
    readonly rawInput: unknown;
    readonly callId?: string;
    readonly rootCallId?: string;
    readonly parentCallId?: string;
    readonly subCallId?: string;
    readonly executorSession?: string;
    readonly authoritySession?: string;
    readonly teamRef?: string;
    readonly executionId?: string;
}
/**
 * Pure, side-effect-free host-side resolution producing an immutable `ActionIdentity`.
 * Works identically for the new `a2a` root envelope and for legacy tool names.
 */
export declare function resolveActionIdentity(input: ResolveIdentityInput): {
    readonly identity: ActionIdentity;
    readonly parsed?: ParsedEnvelope;
    readonly entry?: CanonicalActionEntry;
};
/**
 * Private side-table binding registry-issued `exec.token` objects to immutable `ActionIdentity` records.
 * Never mutates frozen `exec` objects and never accepts caller-supplied token strings.
 */
export declare class ActionIdentityRegistry {
    private readonly table;
    bind(token: object, identity: ActionIdentity): void;
    get(token: object | null | undefined): ActionIdentity | undefined;
}
export type JournalPhase = 'started' | 'denied' | 'settled' | 'uncertain';
export interface ActionOutcomeFacts {
    readonly phase: Exclude<JournalPhase, 'started'>;
    readonly ok: boolean;
    readonly peerContent?: boolean;
    readonly outboundBody?: boolean;
    readonly errorCode?: string;
}
export interface ActionJournalRecord {
    readonly formatVersion: typeof ACTION_IDENTITY_FORMAT_VERSION;
    readonly dispatchContract: typeof A2A_DISPATCH_CONTRACT;
    readonly manifestRevision: string;
    readonly at: string;
    readonly executionId: string;
    readonly phase: JournalPhase;
    readonly kind: ActionIdentityKind;
    readonly capabilityId: string | undefined;
    readonly domain: string | undefined;
    readonly action: string | undefined;
    readonly legacyName: string | undefined;
    readonly transportName: string;
    readonly callId: string | undefined;
    readonly rootCallId: string | undefined;
    readonly parentCallId: string | undefined;
    readonly subCallId: string | undefined;
    readonly executorSession: string | undefined;
    readonly authoritySession: string | undefined;
    readonly teamRef: string | undefined;
    readonly ok?: boolean;
    readonly peerContent?: boolean;
    readonly outboundBody?: boolean;
    readonly errorCode?: string;
}
export type JournalLookupResult = {
    readonly status: 'found';
    readonly started: ActionJournalRecord;
    readonly final?: ActionJournalRecord;
    readonly sourceSession: string;
} | {
    readonly status: 'missing';
} | {
    readonly status: 'ambiguous';
    readonly reason: string;
} | {
    readonly status: 'corrupt';
    readonly reason: string;
};
export interface ActionJournalDeps {
    /** Host-controlled runtime directory where session-segmented journal files are stored. */
    readonly dir: string;
    readonly now?: () => string;
    /** Optional fault-injection hook for verifying fail-closed barriers on start/outcome writes. */
    readonly persistLine?: (filePath: string, line: string, phase: JournalPhase) => void;
}
/**
 * Single-writer, session-segmented durable ActionJournal (#909 §2.3 B1).
 * Stores ONLY identity, correlation IDs, lifecycle phase, and boolean/enum provenance facts
 * (never credentials, raw sensitive parameters, or remote body text).
 */
export declare class ActionJournal {
    private readonly d;
    private readonly now;
    private readonly persistLine;
    constructor(d: ActionJournalDeps);
    segmentPath(sessionId: string): string;
    private write;
    private buildRecord;
    /** Must succeed with durable barrier BEFORE any business handler runs. */
    recordStart(sessionId: string, identity: ActionIdentity): ActionJournalRecord;
    /** Must succeed with durable barrier BEFORE delivering results to model/SDK. */
    recordOutcome(sessionId: string, identity: ActionIdentity, outcome: ActionOutcomeFacts): ActionJournalRecord;
    /**
     * Look up a native (`executionId` / `callId`) or PTC (`rootCallId` + `parentCallId` + `subCallId`) action
     * across the current session and its ordered `fork` ancestor chain.
     * Never guesses `'local'` on missing, duplicate, conflicting, unknown-version, or corrupt records.
     */
    lookup(sessionChain: readonly string[], query: {
        readonly executionId?: string;
        readonly callId?: string;
        readonly rootCallId?: string;
        readonly parentCallId?: string;
        readonly subCallId?: string;
    }): JournalLookupResult;
}
