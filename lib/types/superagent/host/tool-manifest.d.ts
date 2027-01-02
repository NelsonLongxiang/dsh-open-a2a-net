/**
 * #909 Slice 0 (S0) foundation: closed canonical manifest (`a2a-tools/1`), L1 root envelope definition,
 * legacy-alias description template, and capability-level block/grant normalization.
 *
 * This module decouples canonical capability identity from model-visible display names without
 * registering the `a2a` root tool or changing any currently exposed tool surface (S1/S2 enroll
 * concrete pilot handlers onto this manifest).
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/tool-manifest
 */
import { type Role } from './role-tools.ts';
/** Fixed dispatch contract exposed in `help` responses and internal action records (never a caller-chosen field). */
export declare const A2A_DISPATCH_CONTRACT: "a2a-tools/1";
/** Candidate single-entry tool name (#909 §2.1). */
export declare const A2A_ROOT_TOOL_NAME: "a2a";
/** Local manifest revision of the 47 tools; it began with the 48 of docs/design/909-a2a-tool-progressive-disclosure.md. */
export declare const A2A_MANIFEST_REVISION: "2027-01-03-47";
/** Hard payload budgets from #909 §2.1 & §4.3. */
export declare const A2A_BUDGETS: Readonly<{
    rootDescriptionChars: 160;
    rootDefinitionBytes: 700;
    legacyAliasChars: 58;
    helpRootChars: 1500;
    helpDomainChars: 2500;
    helpActionChars: 6000;
    helpOpChars: 4000;
}>;
/** Candidate L1 root tool definition (145 Unicode code points / 530 compact UTF-8 bytes; #909 §2.1). */
export declare const A2A_ROOT_TOOL_DEFINITION: Readonly<{
    name: "a2a";
    description: "A2A actions for this session. Start with action=help; ask for a domain or action. The host checks role and existing approval gates on every call.";
    parameters: Readonly<{
        type: "object";
        properties: Readonly<{
            domain: Readonly<{
                type: "string";
                description: "Domain from this session help.";
            }>;
            action: Readonly<{
                type: "string";
                description: "help or an action this session may use.";
            }>;
            params: Readonly<{
                type: "object";
                description: "Parameters from action help.";
                additionalProperties: true;
            }>;
        }>;
        required: readonly ["action"];
        additionalProperties: false;
    }>;
}>;
/** Compact legacy-alias description used during release R compatibility window (#909 §3). */
export declare function legacyAliasDescription(domain: string, action: string): string;
/** Rewrites a legacy tool's full description to its alias when progressive disclosure is on (identity when off). */
export type DescriptionAlias = (capabilityId: string, full: string) => string;
/** Root/transport names that `tool/request` must refuse BEFORE `already-yours` (#909 §2.3 B2). */
export declare const ROOT_GRANT_REFUSED_NAMES: ReadonlySet<string>;
/** Whether `name` is a blanket root/transport tool name refused for grant or blanket block. */
export declare function isRootGrantRefusedName(name: string): boolean;
/** Taint/provenance classification matching `src/node-self.ts` A2A_READ_TOOLS + outbound-body carriers (#909 §2.3 B1). */
export type PeerContentClass = 'local' | 'remote-capable' | 'outbound-body';
export type PilotWave = 's1-blueprint' | 's2-ticket' | 's3-core' | 's4-team' | 's5-high-risk';
export interface CanonicalActionEntry {
    /** Stable internal capability ID (retains the original legacy tool name even after legacy alias retirement). */
    readonly capabilityId: string;
    readonly domain: string;
    readonly action: string;
    /** Original legacy tool name (1:1 tombstone mapping after retirement). */
    readonly legacyName: string;
    /** Short 1-line summary shown in L2 domain help. */
    readonly summary: string;
    /** Whether the capability is team-only (`TEAM_TOOLS`) vs available to ordinary non-team sessions. */
    readonly teamScoped: boolean;
    /** Provenance/taint behavior for B1 immediate & historical classification. */
    readonly peerContent: PeerContentClass;
    /** Planned progressive rollout wave (#909 §2.2). */
    readonly wave: PilotWave;
}
/**
 * Closed 47-entry canonical manifest: Appendix A of docs/design/909-a2a-tool-progressive-disclosure.md without `a2a_exposure`.
 * No dynamic reflection, no fuzzy/prefix/case-insensitive fallback.
 */
export declare const A2A_TOOL_MANIFEST: readonly CanonicalActionEntry[];
/** Exact closed-map resolution from `(domain, action)`. Never uses prefix, case-folding, or fuzzy lookup. */
export declare function resolveCanonicalAction(domain: unknown, action: unknown): CanonicalActionEntry | undefined;
/** Exact 1:1 resolution from legacy tool name (remains stable as a tombstone even after legacy alias retirement). */
export declare function resolveLegacyCapability(legacyName: unknown): CanonicalActionEntry | undefined;
/** Exact closed check for whether `domain` exists in the manifest. */
export declare function isKnownDomain(domain: unknown): domain is string;
/**
 * Lossless canonical capability ID normalization for owner `blockedTools` / `blockedCapabilities` (#909 §2.3 B2).
 * Accepts either legacy tool names (`a2a_probe`) or canonical `domain/action` strings (`network/probe`),
 * preserves unknown non-A2A native tool names untouched, and never admits the blanket root `a2a` or `run_code`.
 */
export declare function normalizeBlockedCapabilities(entries: readonly string[]): readonly string[];
/**
 * Evaluate canonical capability authorization using existing `role-tools.ts` policy rules (#909 §2.3).
 * Never authorizes on the outer root name `a2a`; evaluates the resolved `canonical.capabilityId`.
 */
export declare function canonicalCapabilityRefusal(opts: {
    readonly role: Role | undefined;
    readonly entry: CanonicalActionEntry;
    readonly args?: unknown;
    readonly granted?: readonly string[];
    readonly blocked?: readonly string[];
    readonly allowedMcpServers?: readonly string[];
    readonly authenticatedSession?: boolean;
    /** #909 S3g: per-session peer-channel grant (`RoleTools.peerMessageOf`), never inherited by subagents. */
    readonly peerMessage?: boolean;
    /** #909 S3g: false when a subagent calls under a parent session's authority (`executorSession !== authoritySession`). */
    readonly ownSession?: boolean;
}): string | undefined;
/** Whether a canonical capability may be blocked by the owner for `role` (preserves report/ack/transport protection). */
export declare function isCanonicalBlockable(role: Role, capabilityId: string): boolean;
