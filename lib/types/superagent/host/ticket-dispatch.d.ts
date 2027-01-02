/**
 * #909 Slice 2 (S2) — `ticket` pilot domain progressive-disclosure adapter.
 *
 * Enrolls the six `s2-ticket` canonical actions (`ticket/read`, `report`, `ack`, `handback`, `request`, `note`) onto
 * `A2aToolDispatcher`. Each canonical action runs the very `execute` of the legacy tool that is already registered under the
 * same capability id, so the ticket ownership, trigger, approver and observer checks live in one place and the two entries
 * cannot drift apart. Who sees what comes from the dispatcher's role policy (the same `roleToolRefusal` the legacy tools
 * obey): a member sees the first five, `note` stays the observer's, and the router — whose ticket reads and notes are the
 * separate `team/read` and `team/note` — sees none, so it gets no empty `a2a` entry (ADR §2.2).
 *
 * Nothing calls `enrollTicketPilot` by default; like S1 it is opt-in until the owner picks the switch-over version.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ticket-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
export declare const TICKET_PILOT_ACTIONS: readonly ["read", "report", "ack", "handback", "request", "note"];
export type TicketPilotAction = typeof TICKET_PILOT_ACTIONS[number];
/** A legacy tool as the tool registry holds it: only its execute is used. */
export interface RegisteredLegacyTool {
    readonly execute: (args: Record<string, unknown>, exec: {
        readonly agent?: {
            readonly id: unknown;
        };
    }) => Promise<unknown> | unknown;
}
/** L2/L3 help per action: params mirror the legacy tools' parameters; no business text is copied into help. */
export declare const TICKET_ACTION_HELP: Readonly<Record<TicketPilotAction, ActionHelpSpec>>;
/** The capability id each pilot action resolves to on the closed manifest (never a hand-written tool name). */
export declare function ticketCapabilityId(action: TicketPilotAction): string;
/**
 * Enroll the six `ticket` actions. `lookup` returns the registered legacy tool for a capability id; an action whose
 * legacy tool is not registered on this host is not enrolled at all (no empty action, no fallback).
 */
export declare function enrollTicketPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly TicketPilotAction[];
