/**
 * A2A node extension (decentralized topology): registers the `a2a_teams` and
 * `a2a_route` model tools over verified peer agent cards and direct peer
 * routes, publishes this node's card and joined session teams, and dispatches
 * inbound direct routes into live agent sessions.
 * @module @nelsonlongxiang/dsh-open-a2a-net
 */
/**
 * Fix 1 (能发即能收): resolve the caller's routable label for one routed
 * dispatch. Priority: the joined session's node team > the exempt initiator
 * face (the NODE team — bare, team-name routable) > the session label (not
 * routable; the dispatch registers receiptless per fix 2).
 */
export declare function resolveCallerLabel(input: {
    joined: boolean;
    initiatorFace: boolean;
    nodeTeam: string;
    joinedTeam?: string;
    sessionLabel?: string;
}): string | undefined;
import { type ReceiptResolvedInfo } from './task-ledger.ts';
import { type AffectedEntry } from './auth-observer.ts';
import type { Context } from '@deepseek-ai/cordis';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        'a2a-relay': {
            kind: 'a2a-relay';
        } & import('@deepseek-ai/dsh-llm').ContextFormed & {
            /** The sending peer's routable label (team or session), when known.
             * ui-chat's relay context body renders "来自 X" + the full text from
             * this field; without it the row falls back to an opaque body. */
            senderSessionId?: string;
            /** Audited A2A task identity and clean same-host lineage, never a human principal. */
            taskId?: string;
            localSender?: string;
            /** Host-built node reminder only; never copied from an inbound peer source. */
            nodeReminder?: true;
        };
    }
}
export type * from './types.ts';
export { A2aClient } from './a2a-client.ts';
export type { A2aClientOptions, A2aFetch, A2aSchedule } from './a2a-client.ts';
export type { ReceiptResolvedInfo } from './task-ledger.ts';
declare module '@deepseek-ai/cordis' {
    interface Events {
        'a2a/receipt-resolved'(payload: ReceiptResolvedInfo): void;
        /** #114 S6: an allowlist change left unsettled tasks on another footing (observe mode — nothing is cancelled). */
        'a2a/authorization-affected'(payload: AffectedEntry): void;
    }
}
export declare const name = "a2a";
export declare const inject: string[];
import { Config } from './config.ts';
export { Config };
export type { DelegateConfig } from './config.ts';
/**
 * Register the outbound peer tools, the direct-route endpoint, and (when
 * composed) the announced card and session-node control surface.
 * @param ctx - registrant context carrying the tool registry and timer.
 * @param config - deployment's A2A node facts.
 */
/**
 * gh#9 control-face leniency audit (docs/protocol/delivery-origin-auth.md
 * §10): a keyless host that runs session nodes rides loopback leniency for
 * every control write — on a host that grants sessions a shell that is a
 * speed bump, not authentication. Pure logic so the boot warning is
 * testable without a mount.
 * @param apiKey - the configured API key ('' disables header auth).
 * @param sessionNodes - whether session nodes are enabled.
 * @returns the warning to log, or undefined.
 */
export declare function controlFaceLeniencyWarning(apiKey: string, sessionNodes: boolean): string | undefined;
/** The shortest node-card lifetime `apply()` accepts: the card is re-signed every TTL/4, so this keeps that at 25ms or more. */
export declare const CARD_TTL_MIN_MS = 100;
/** The longest delay a Node timer keeps: 2^31 - 1 ms. A longer one is cut to 1 ms (TimeoutOverflowWarning). */
export declare const TIMER_MAX_DELAY_MS = 2147483647;
/**
 * The longest node-card lifetime `apply()` accepts. The card is re-signed every Math.floor(TTL / 4) ms, which must stay
 * within TIMER_MAX_DELAY_MS: floor(TTL / 4) <= 2^31 - 1 exactly when TTL <= 4 * (2^31 - 1) + 3 = 8_589_934_591 ms
 * (about 99.4 days). One millisecond more and the re-sign timer runs every millisecond.
 */
export declare const CARD_TTL_MAX_MS: number;
export declare function apply(ctx: Context, bootConfig: Config): void;
