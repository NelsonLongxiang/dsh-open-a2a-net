# superagent: the router splits a request into parts when the request asks for it

Status: implemented, 2026-11-11.

- **Owner ruling (via the session, 2026-11-11):** the router may split a request **only when the request explicitly asks for parts**.
- **Recommendations the owner left to the review seat, adopted here:**
  - the parent ticket only coordinates;
  - the host writes the combined result;
  - a part that fails makes the whole a failure, part by part.
- **Asked for by** the workbench market: one item is one dispatch; the node decides how to split it. In the trial, a dispatch that asked for "two parts, one per member" ran as one ticket. The router followed its rule "never split a request".

## Context

- **The engine settles a request once.** `engine.decide` takes one decision per request, and an `accept` opens one ticket. The vendored engine must stay byte-identical to its pin.
- **So splitting is the host's.** The host must make the extra tickets itself and keep the parent–child link.
- **The requester sees one task.** It expects one formal result at the end, questions on `attention-<task>-<qid>`, and progress steps that list the tickets the request became (`tickets`, with each `seat` and `state`).

## Decisions

### S1. When and how the router splits

- **The persona changes.** "You never split a request" becomes: "You split a request only when it explicitly asks for separate parts. Then accept it, and split its ticket with `superagent_split`."
- **The new router tool** is `superagent_split {ticket_id, asked, parts: [{title, scope, member?}] (2–6), reason}`.
  - `asked` is the request's own words that ask for parts, copied exactly. The host refuses the split (`not-asked`) unless `asked` is in the text of the request the ticket was accepted from. This is how "only when asked" is checked rather than trusted.
  - The host also refuses a ticket that has started work (its member reported or took input), a child, and an ended ticket.
- **Members cannot split.** A member that sees the work needs parts reports a question; the router may then split if the request asks for it.

### S2. What a split does

- **Parent.** The ticket stays as the parent. The executor takes it back from its member: an assignment not started is never launched, and one that started is stopped with a note. It assigns the parent to nobody after that: the parent only coordinates.
- **Children.**
  - For each part, the host files a copy of the parent's request: the same source, actor, channel and A2A task, with `meta.splitOf` naming the parent, text `[part <i>/<n> of «<parent title>»] <scope>`, on a thread of its own (`<thread>#part<i>`, so a part's start fans into nothing). It decides that request `accept` at once, with the part's title and scope and the parent's rules. The router's split is the decision, so no router turn is spent per part.
  - A part request is the host's copy of the request: the owner's take of the request on its `sender` card covers its parts (#1519). A part request is not judged on its own: `reevaluate` refuses one (`splitPart`), naming the ticket where the part's work is: its own once the split went through, else the parent. S2a says what a refused or unjudged part request gets (#1515, #1518).
  - The child is assigned like any ticket (to `member` when named). A part named to a member the owner took the request's work off on a credential-access card is the exception, as for accept: that part records no member, goes to a member that is not excluded, and the split result lists it under `member_refused` with code `excluded` (ticket eabe1586).
  - The host records `parent → children`, persisted next to the executor's state.
- **Progress.** The parent's progress steps list the children in `tickets`: each child's title, seat and state, then `ended` with its outcome. While children run, the parent's own state is `working`.

### S2a. Failure while preparing parts (#1008)

- A preparation failure is not a running part's failed result. Before falling back to the parent's original single ticket, the host must confirm all created part tickets ended and every received but unaccepted part trigger was settled with an ignore decision. A receive or accept may commit before throwing; cleanup checks stored decisions as well as locally returned ticket ids.
- The failed attempt is journaled separately from a successful parent–children split. An unknown or failed stop/trigger settlement returns `split-cleanup`, holds the parent and parts from dispatch, and keeps internal part candidates from going to the router. Ordinary passes and restart do not release the hold or recreate the parts; only the retention step below releases it on its own. Cleanup failure is not reported as single-ticket fallback success. A released cleanup's `split-cleanup` (#1519) holds nothing: its parent runs as one ticket already, and the answer says a part request queued again is not decided yet, which the host decides later, without the router (review of #1547, S3).
- Recovery is explicit: after repairing the underlying stop/storage fault, the router repeats the same split call with its original trigger. The host retries cleanup against the same journal and parent, not a new accept or new children. Only confirmed cleanup plus a saved release marker permits single-ticket fallback. A failed release-marker write restores the in-memory hold; restarting from the last journal stays held. Repeat calls after recovery remain idempotent.
- Queued again after its ignore (#1519): a host before #1526 could queue a part request for a fresh judgement after the cleanup or the engine had ignored it, when a person re-evaluated it or the owner took its `sender` card. It then waits in an Eval that the cleanup keeps from the router, so the Eval never ends. The repeat call decides it again (`ignore`) and the cleanup goes on. When the Eval holding it started under an older Policy, the first call records `unavailable` for the part request alone and queues it again; the next call, after a pass, ignores it. A part request queued again after the cleanup was released is decided again on each pass once an Eval holds it, and by a repeat call; one only queued waits for its Eval's start, where the gate may decide it (review of #1547, S1, S2); the retention step keeps the journal while one still waits, so its Eval never reaches the router. Each ignore of a part request decides it alone: an Eval it shares with another message (one whose conversation the sender named as the part's thread, or another split's part request on the same thread) keeps only the part request, and the others go back on the thread in order to wait for an Eval of their own, as an accept of one request in a shared Eval does. So the other message is neither ignored nor answered with this split's reason.
- Settled by retention (#1510): once the parent, the parts and the request have all left the team state, no repeat call can reach the cleanup. The retention run that archives the last of them, hourly or at boot, ignores the part requests still waiting, releases the journal and removes it. If that fails, the cleanup stays held until a later run archives something. A late repeat call counts a part that left the state after its parent as stopped, since retention archives only ended tickets. A part that cannot be stopped keeps the cleanup held while it is open. Once the owner stops it, the cleanup settles as above: by the router's repeat call while the request is still in the team state, else by the retention run that archives the last of the parent, the parts and the request.
- Original part tickets/trigger decisions remain auditable; aborted children keep their parent mapping so they do not send independent formal receipts. An aborted preparation is not entered into successful-split aggregation. An ignored or unjudged part request is not receipted to the requester either, and it raises no sender card: a part request is the host's copy of the request, and the parent's end is the request's one answer (#1515, #1518). A sender card a host before #1522 raised for a part request is taken back on the next pass: it held its sender's one waiting card, and taking it queued the part request again (#1519).
- The journal is not a distributed transaction or a guarantee against arbitrary storage corruption/process loss before the failure journal was saved. If the journal cannot be saved, the current process stays held; durable recovery must first inspect/repair that storage state. No operator should force-release, erase state or accept the internal part trigger as a substitute for cleanup.

### S3. Questions, follow-ups and receipts

- **A child's question** reaches the requester the way a ticket's question does: an attention receipt on the requester's task (`attention-<task>-<qid>`), with the part named in the text and its options.
- **The answer** comes as a new task in the same context, as any answer does. The host attaches it to the child that asked: the open question's ticket on that context. The light path applies.
- **A child never sends the formal receipt.** Its replies are held like an open ticket's (follow-ups), and only the parent's end sends `receipt-<task>`.

### S4. How the parent ends

- **When.** When every child has ended, the host ends the parent with a combined report: it marks the parent's assignment started and reports on it, as a member would.
  - **Every child completed:** a `ready` report whose summary lists each part (title, the seat that did it, its result line).
  - **Any child failed, was dropped or was stopped:** a `failed` report that lists every part with its outcome ("部分完成").
- **The requester's receipt.** `receipt-<task>` carries that summary, the outcome (`completed` or `failed`), `by` (the router, role `router`, since the parent coordinated) and `tickets` (each child with its seat and outcome).
- **A redo** is a new dispatch from the requester. The host does not retry a failed part on its own.

## Consequences

- **The requester sees one task throughout:** its children in progress, their questions, and one result. Nothing changes in the market's fields.
- **The router's boundary moves only as far as the owner ruled.** It splits, it does not plan or do the work, and the host checks that the request asked for parts.
- **Not in this design:**
  - splitting at a member's initiative;
  - nested splits (a child cannot be split);
  - moving work between parts;
  - per-part results sent separately (a part's result is in the combined one).
- **Order.** One PR, high tier (the router's boundary and the receipt path): persona + `superagent_split` + executor hold + children + combined end. Then the trial runs an item that asks for two parts.
