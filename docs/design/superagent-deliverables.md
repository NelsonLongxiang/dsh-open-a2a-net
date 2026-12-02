# a2a final deliveries and owner scoring — step 1

Candidate implementation contract, not a deployment or verification receipt. Vendored Ticket / WorkerReport types stay unchanged. No RSI aggregation, token accounting, template cards or historical score import.

## Identity and declaration

A member reports ready with optional deliverable: {result, to} only for a usable final result handed to the owner or business recipient. Pickup, transfer and review reports omit it. A declaration on another state refuses before ticket changes. Remote reports retain the declaration through the signed serving-host path; that host owns the ledger.

The stable deliverableId is the complete final ticket number. The display alias uses the canvas label (whitespace removed), a hyphen and the first eight characters. It is computed, never authoritative. Full numbers and unique current aliases are accepted for scoring; ambiguous prefixes refuse. Each team has a separate ledger.

Approved mapping: a split family and a host-accepted rework chain each count as one delivery. A split uses its parent/root number; child declarations stay pending until the parent completes/merges. The last rework ticket supplies the new final number; prior numbers remain in ticketIds. Authoritative predecessor edges are retained independently of the bounded 500-title display cache; missing ancestry is explicit and fails closed. Edges are used only when the current ticket origin, trusted return trigger and predecessor origin agree, so a seats-file write preceding a rolled-back ticket transaction is not enough. Title prefixes alone never establish lineage. The host stores the accepted return trigger and predecessor. Legacy title-only reworks cannot be safely reconstructed and are not inferred.

## Durable acceptance and replay

The team state directory contains deliverables.json with version:1, rows, events (consumed explicit return/review identifiers), declarations (the reporting ticket/member that supplied a row) and pending (host-generated intents). Pending intents are not delivery rows. A split group is reconciled before publication: only identical result/recipient/member declarations collapse. Conflicting declarations remain pending, appear in deliverableConflicts, and are excluded from row lookup/scoring and result receipts until the current router resolves them through the existing `superagent_reply` result entry with an explicit `deliverable` on a successful completed split root whose formal result is not settled. The action requires a current accepted conflicting declaration group; members, observers, other teams, failed or non-split roots, child ids, and settled results refuse. A root-shaped ordinary report or direct book intent is not an integration.

The host writes a first-integration intent bound to the root, complete ordered child set, exact accepted declarations and a completed split snapshot. The result reply and an ordinary integration note are queued in one outer ticket-repository transaction; recovery accepts only that exact note, reply and unchanged snapshot/group, and discards unmatched intents without replaying any report. The first integration is locked: an identical retry is idempotent, a different declaration cannot replace it, and stale groups never publish or carry artifacts. The router is only the submitting/auditing role, never the executing member. A queued integration is not yet a delivery: projection requires its formal result reply to be recorded `sent` in the same outer ticket-repository commit, or the A2A task to be answered/settled. Before that, lists, lookup and scoring stay closed and `deliverableConflicts` names the unsent reason; a failed send or a 24h `gone` drop leaves nothing public and scoreable. The result-send path reconciles in that same commit, so the first formal receipt can carry the root artifact without making the row visible earlier. A single-member group projects to the root delivery; a multi-member group keeps its witnessed intent pending and returns `member-attribution-pending` because R5's attribution contract is not approved — no placeholder or router attribution is invented. Failed parents discard their ordinary intents and cannot integrate.

An intent is flushed before accepting a report. The engine report and an ordinary TicketInput note identifying that intent commit in one outer ticket repository transaction. Only that witness permits recovery into a row. Engine refusal discards the intent; uncertain completion returns deliveryUnconfirmed. A pending split returns deliveryPending. No recovery replays a report into the engine. Malformed state refuses writes rather than replacing it with an empty table. Receipts with unresolved delivery intents wait for reconciliation rather than silently omitting artifacts.

Rework counts explicit host-accepted returns, or a verified FAIL verdict after the previous delivery on a still-followed PR and then a new accepted ready. Each event is consumed once. Repeated ready without an event leaves the row unchanged. Replaying an old ticket cannot move the final number backwards. Scores survive rework; a score older than window.end is marked for review.

Correction to earlier reconnaissance: upstream supports human-message resumption of ended tickets (resumed input, historical reopen input). Resumption alone does not prove a revision request, so the approved E1/E2 count does not increment on it.

## Metadata provenance

team is the host-provided canvas address, never the local registry id; unavailable address/seat metadata is null with metadata.unknown, not a handle masquerading as a stable seat. The existing window is explicitly delivery-lifecycle and starts at the earliest root assignment across the return lineage (ticket-created-at fallback is labeled). memberWindow separately describes only the reporting member current assignment; unsupported/multi-declaration attribution is null. Consumers must never multiply memberSession by the lifecycle window to attribute tokens. New members do not inherit old members contribution starts. This additive provenance/interval clarification is submitted for original design-owner confirmation as part of R5, not a silent change to the approved contract.

## Read and score surfaces

- GET /__dsh_a2a/superagent/deliverables?teamId=…: control gate with no token; any presented delegate header must additionally pass owner proof, including malformed/unknown/expired/revoked headers. It never falls back to browser/key authorization after token refusal. Explicit scopes need team.read; valid legacy unscoped tokens retain authority. Accepted delegate reads are audited.
- POST same route: {teamId,id,score,reason?,feedback?}, integer 1–5. Control proof does not replace owner proof. Invalid or cross-team ids never write.
- CLI: a2a user score <number> <1-5> "<reason>" [--feedback TEXT] [--team ID].
- In-process a2aDeliverables: list(teamId?), forSession(sessionId), score(proof,teamId,id,score,reason?,feedback?).

The score proof is a private WeakMap capability minted from the actual authenticated request. It binds team, id, score, reason and feedback, expires in 30 seconds and is consumed once. Consumption rechecks current authority, including delegate revocation. Caller-supplied {ok:true} objects refuse. Templates use the HTTP route. Omitted legacy delegate scope retains authority; explicit scope needs deliverable.score.

Before changing a score, the existing owner audit must record score-intent with actor, team, target and score, without reason/feedback text. Audit failure prevents writing. Intent is not success: a ledger save failure returns unconfirmed; the ledger is authoritative. Duplicate scores do not move timestamps, but attempts remain audited. Only the latest row-local score is stored.

Ending result receipts, from either router or host fallback, attach artifacts:[{kind:"deliverable",id:<full-final-ticket-number>}]. Artifact lookup happens lazily in sendReply, only after admission and classification as a new formal non-attention result; held progress, questions and post-receipt follow-ups never read or block on this ledger. Nexus controls POST on the same origin with the captured team and full id. A pane-level team+full-delivery-id pending map disables every related card, including polling redraws. Team/render generations prevent old responses from confirming a departed view. All result/recipient/label content uses text, not markup. Observer KB notes associate deliverable:<full-number>; ygl is not a score database.

## Verification and production boundary

Candidate tests cover storage recovery, repeated ready, returns and verified FAIL, owner capability forgery/replay/revocation/scope, registered route gates, receipt artifacts and nexus controls. Presence of tests is not PASS. Directed/full gates and independent review are scheduled by the coordinator.

Only the owner/coordinator merges and authorizes deployment to a named target host. A genuine ready-created ledger row is read back there after authorization; no production row is fabricated for acceptance. No real team ledger is used in development.
