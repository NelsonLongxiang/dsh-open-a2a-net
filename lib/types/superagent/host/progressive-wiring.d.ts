import type { Context } from '@deepseek-ai/cordis';
import { ActionJournal } from './action-identity.ts';
import { A2aToolDispatcher } from './tool-dispatch.ts';
import { type DescriptionAlias } from './tool-manifest.ts';
import type { RoleTools, RoleToolsProgressive } from './role-tools.ts';
/** A role that sees fewer enrolled actions than this gets no root tool: one action does not earn a second door (#909 §2.2, open for the owner). */
export declare const MIN_ROOT_ACTIONS = 2;
/** The legacy tools carrying an alias while the switch is on, with the alias each carries. */
export declare const PILOT_ALIASES: ReadonlyMap<string, string>;
/** Enrolled but keeping their full text: a session that gets no root may still call them (router, assistant: `a2a_whoami`). */
export declare const KEEPS_FULL_TEXT: ReadonlySet<string>;
/**
 * What a root call resolves to, by the dispatcher's own parser: the legacy tool and params of an action, 'help', or nothing
 * (which the dispatcher refuses).
 */
export declare function rootTargetOf(args: unknown): {
    readonly legacy: string;
    readonly params: unknown;
} | 'help' | undefined;
/** The name the session taint and the log read for a call: a root call is the legacy tool it resolves to. */
export declare function effectiveToolName(name: string, args: unknown): string;
export interface ProgressiveDisclosureOptions {
    /** #909 S4a (B1): durable session-segmented ActionJournal shared with log backstop (`sessionSource`). */
    readonly journal?: ActionJournal;
    /** Convenience path when caller does not construct an `ActionJournal` externally. */
    readonly journalDir?: string;
}
export interface ProgressiveDisclosure {
    readonly dispatcher: A2aToolDispatcher;
    /** #909 S4a (B1): durable ActionJournal attached to the dispatcher when configured. */
    readonly journal?: ActionJournal;
    /** For `registerSuperagentTools` and `createInfoTools`. */
    readonly alias: DescriptionAlias;
    /** For `registerBuilderTools`: enrolls `blueprint/*` and shortens its legacy descriptions. */
    readonly builderOptions: {
        readonly progressiveDisclosure: true;
        readonly dispatcher: A2aToolDispatcher;
    };
    /** For `RoleTools`. */
    readonly roleHooks: RoleToolsProgressive;
    /**
     * Once every legacy tool is registered: enroll `ticket` and `self`/`network` from them, register the root tool when some role would
     * see it, and have the role rules look again.
     * @returns the capability ids enrolled and whether the root tool was registered.
     */
    finish(ctx: Context, roleTools: RoleTools, resync: () => void): {
        readonly enrolled: readonly string[];
        readonly rootRegistered: boolean;
    };
}
export declare function createProgressiveDisclosure(options?: ProgressiveDisclosureOptions): ProgressiveDisclosure;
