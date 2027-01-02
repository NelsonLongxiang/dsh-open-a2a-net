/** What `SuperagentHost.state()` can be asked to leave out (#1088); a leaf module, so the route can use it without the host. */
/** The top-level sections `SuperagentHost.state()` returns, in its order; `state({ only })` names these (#1088). `storeMeter` (#1164) and `originClaim` (#64) are returned only when named. */
export declare const STATE_SECTIONS: readonly ["health", "ygl", "settings", "canvasProblem", "servesProblem", "canvases", "policyVersion", "ruleChanges", "a2a", "refusals", "credentialAudit", "mcp", "memberTools", "settingsHistory", "casts", "modelResults", "pullRequestProblem", "githubIssuesProblem", "replyRetries", "deliverables", "deliverablesReady", "deliverableConflicts", "reviews", "outbound", "executor", "serves", "error", "storeMeter", "originClaim", "originClaimUnboundWindow", "hostPackage", "sessionLogs", "orphanSubprocess", "threads", "tickets"];
/** `summaryMax` accepts whole numbers in this range. */
export declare const STATE_SUMMARY_MAX: {
    readonly min: 20;
    readonly max: 20000;
};
/**
 * What `SuperagentHost.state()` is asked for (#1088); no field means as before. `only`: just these sections, and the rest are not
 * built (`error`, set when the team history cannot be read, is returned whatever is named). `openOnly`: tickets that have not ended, and the threads somebody still waits on or those tickets follow.
 * `summaryMax`: each report's summary cut to this many characters, marked `summaryTruncated`.
 * `summary`: compact ticket summaries (omits bulky `mandate`, `inputs`, and full `assignments` history; keeps operational fields, counts, and `latestAssignment`).
 */
export interface StateQuery {
    only?: readonly string[];
    openOnly?: boolean;
    summaryMax?: number;
    summary?: boolean;
}
/** The `only`, `open`, `summaryMax` and `summary` parameters of `GET /__dsh_a2a/superagent` as a `StateQuery`, or why they are refused (#1088). */
export declare function parseStateQuery(params: URLSearchParams): StateQuery | {
    error: string;
};
