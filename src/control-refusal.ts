/**
 * #282 S1 R5: the refusals of the shared control gate (`controlRoute` and `readJsonBody` in src/index.ts), each with one
 * next step. Names no key value, file or host.
 * @module @nelsonlongxiang/dsh-open-a2a-net/control-refusal
 */

/** How many levels the body of a control request may have. Ours have fewer than ten. */
export const BODY_LEVELS_MAX = 64

export type ControlRefusalCode = 'unauthorized' | 'untrusted-origin' | 'owner-delegate-scope' | 'owner-delegate' | 'on-behalf-of' | 'too-large' | 'malformed-body' | 'text-corrupted' | 'internal-error'

/**
 * The one next step of a control-gate refusal.
 * @param code - which refusal.
 * @param maxBytes - the route's body cap, said by `too-large`.
 * @returns the step to take.
 */
export function controlRefusalNext(code: ControlRefusalCode, maxBytes?: number): string {
  switch (code) {
    case 'unauthorized': return 'send this node\'s apiKey in the X-API-Key header, or use the page from the owner\'s logged-in browser'
    case 'untrusted-origin': return 'do not call from another site\'s page; a node without an apiKey takes only direct loopback calls (no proxy) or its owner\'s logged-in browser, so set an apiKey to call from elsewhere'
    case 'owner-delegate-scope': return 'use a delegate whose scope covers this action, or send the request without a delegate from the owner\'s logged-in browser'
    case 'owner-delegate': return 'the owner delegate presented here is unknown, revoked or expired: have the owner allow a new one (`a2a-net user pair`), then retry with it'
    case 'on-behalf-of': return 'send the on-behalf-of header with a valid id and name, or drop it, then retry'
    case 'too-large': return `send a JSON body of at most ${maxBytes === undefined ? 'the route\'s' : String(maxBytes)} bytes; this one was not read`
    case 'malformed-body': return `send one JSON object as the body, not an array, a string or null, and at most ${String(BODY_LEVELS_MAX)} levels deep`
    case 'text-corrupted': return 'send the text as intact UTF-8 (fix the sender\'s encoding), then send the request again; nothing was stored'
    case 'internal-error': return 'the host that answered has the cause in its log line "control route failed"; check what the request already changed before sending it again'
  }
}

/**
 * #282 S1: refusal codes for the inline host control routes registered in src/index.ts
 * (`/__dsh_a2a/dispatch`, `/__dsh_a2a/tasks/cancel`, `/__dsh_a2a/followups/resume`) and agent-less host routing
 * (`gateAgentLessCalls=refuse`).
 */
export type HostControlRouteRefusalCode =
  | 'dispatch-input'
  | 'dispatch-message-too-long'
  | 'dispatch-rate-limited'
  | 'dispatch-failed'
  | 'agent-less-refused'
  | 'cancel-failed'
  | 'followups-resume-input'
  | 'followups-resume-archived'
  | 'followups-resume-not-loaded'
  | 'followups-resume-running'
  | 'followups-resume-failed'

/**
 * The one next step of an inline host control-route refusal.
 * Names no key value, file path, or host address.
 * @param code - which refusal.
 * @returns the step to take.
 */
export function hostControlRouteRefusalNext(code: HostControlRouteRefusalCode): string {
  switch (code) {
    case 'dispatch-input':
      return 'pass both a non-empty team and a non-empty message in the POST /__dsh_a2a/dispatch JSON body'
    case 'dispatch-message-too-long':
      return 'shorten message to at most 4000 characters and resend POST /__dsh_a2a/dispatch'
    case 'dispatch-rate-limited':
      return 'wait 5 seconds before sending the next quick dispatch from this client'
    case 'dispatch-failed':
      return 'inspect the error above and check GET /__dsh_a2a/state to verify whether anything was queued before retrying'
    case 'agent-less-refused':
      return 'send from a joined session via a2a_route, or change gateAgentLessCalls away from "refuse" to allow host-side dispatch'
    case 'cancel-failed':
      return 'check GET /__dsh_a2a/state to see whether the task is still owed, then retry POST /__dsh_a2a/tasks/cancel'
    case 'followups-resume-input':
      return 'pass the full local session id as session in the POST /__dsh_a2a/followups/resume JSON body, as GET /__dsh_a2a/state lists it under parkedFollowups'
    case 'followups-resume-archived':
      return 'restore the session from the archive first if its queued follow-ups should still be delivered'
    case 'followups-resume-not-loaded':
      return 'read the reason above (a wake guard, or no wake face on this host), clear it, then send POST /__dsh_a2a/followups/resume again'
    case 'followups-resume-running':
      return 'nothing to do: the running session takes its queued follow-ups itself; check GET /__dsh_a2a/state after its turn ends'
    case 'followups-resume-failed':
      return 'read the error above and GET /__dsh_a2a/state for the session\'s queued follow-ups before sending POST /__dsh_a2a/followups/resume again'
  }
}
