import type { Context } from '@deepseek-ai/cordis';
import type { SuperagentHost } from './index.ts';
import { type DescriptionAlias } from './tool-manifest.ts';
type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
interface RouteItem {
    trigger_id?: unknown;
    kind?: unknown;
    title?: unknown;
    scope?: unknown;
    reason?: unknown;
    acknowledgement?: unknown;
    ticket_id?: unknown;
    name?: unknown;
    note?: unknown;
    rules?: unknown;
    repo?: unknown;
    member?: unknown;
    delivery_from?: unknown;
    decision_cards?: unknown;
}
/** One routing item, decided on its own: a refused item never stops the others (upstream docs/002). */
export declare function routeItem(host: SuperagentHost, item: RouteItem): Record<string, JsonValue>;
/**
 * docs/design/superagent-split.md S1/S2: the router splits a request into parts, only when the request asks for them. The
 * request is accepted as the parent (held from members, it only coordinates); each part becomes a child ticket. \`asked\`
 * must be the request's own words that ask for parts, copied exactly.
 */
export declare function splitRequest(host: SuperagentHost, input: {
    trigger_id?: unknown;
    title?: unknown;
    scope?: unknown;
    reason?: unknown;
    rules?: unknown;
    asked?: unknown;
    parts?: unknown;
}): Record<string, JsonValue>;
/**
 * The text an attention reply sends: the router's words, led by the member's question verbatim when they do not already
 * contain it — the engine checks the question against the ticket's open one, but only the text reaches the person.
 * @param text - what the router wrote.
 * @param question - the ticket's open question, copied exactly.
 * @returns the text to send.
 */
export declare function attentionText(text: string, question: string): string;
/** The most a superagent tool result shows the model, in characters of its JSON. */
export declare const SAID_CAP = 12000;
export declare const outboundBodyMeta: (args: unknown, value: unknown) => {
    a2aOutboundBody: boolean;
};
export declare function registerSuperagentTools(ctx: Context, teamOf: (sessionId: string) => SuperagentHost | undefined, alias?: DescriptionAlias): void;
export {};
