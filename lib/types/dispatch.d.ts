/**
 * The dispatch line a requester puts on a request's first line to name a seat or return a rework
 * (docs/design/superagent-named-dispatch.md). A pure leaf module — the host's named-dispatch keeps the
 * behaviour, the wire SDK re-exports the same parser — so there is exactly one implementation.
 * @module @nelsonlongxiang/dsh-open-a2a-net/dispatch
 */
export declare const DISPATCH_PREFIX = "[A2A dispatch] ";
/** How long a dispatch line's `for` or `rework.of` may be; a longer one is not a dispatch. */
export declare const ID_MAX = 128;
export interface DispatchLine {
    readonly for?: string;
    readonly rework?: {
        readonly of: string;
    };
}
/**
 * The network's own header on a delivered request — `[A2A direct] (task …) <verdict> from "…" (routed to …) sent:` and a
 * blank line — written by the receiving host above the caller's message. The dispatch line is the message's first line.
 */
export declare const DIRECT_HEADER: RegExp;
/** The request's dispatch line, if its message's first line is one; `body` is the message without it. */
export declare function parseDispatch(delivered: string): {
    line: DispatchLine;
    body: string;
} | undefined;
