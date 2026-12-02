# a2a final deliveries and owner scoring — step 1

Candidate implementation contract, not a deployment or verification receipt. Vendored Ticket / WorkerReport types stay unchanged. No RSI aggregation, token accounting, template cards or historical score import.

## Identity and declaration

A member reports ready with optional deliverable: {result, to} only for a usable final result handed to the owner or business recipient. Pickup, transfer and review reports omit it. A declaration on another state refuses before ticket changes. Remote reports retain the declaration through the signed serving-host path; that host owns the ledger.

The stable deliverableId is the complete final ticket number. The display alias uses the canvas label (whitespace removed), a hyphen and the first eight characters. It is computed, never authoritative. Full numbers and unique current aliases are accepted for scoring; ambiguous prefixes refuse. Each team has a separate ledger.

Approved mapping: a split family and a host-accepted rework chain each count as one delivery. A split uses its parent/root number; child declarations stay pending until the parent completes/merges. The last rework ticket supplies the new final number; prior numbers remain in ticketIds. Title prefixes alone never establish lineage. The host stores the accepted return trigger and predecessor. Legacy title-only reworks cannot be safely reconstructed and are not inferred.

## Durable acceptance and replay

The team state directory contains deliverables.json with version:1, rows, events (consumed explicit return/review identifiers) and pending (host-generated intents). Pending intents are not delivery rows.

An intent is flushed before accepting a report. The engine report and an ordinary TicketInput note identifying that intent commit in one outer ticket repository transaction. Only that witness permits recovery into a row. Engine refusal discards the intent; uncertain completion returns deliveryUnconfirmed. A pending split returns deliveryPending. No recovery replays a report into the engine. Malformed state refuses writes rather than replacing it with an empty table. Receipts with unresolved delivery intents wait for reconciliation rather than silently omitting artifacts.

Rework counts explicit host-accepted returns, or a verified FAIL verdict after the previous delivery on a still-followed PR and then a new accepted ready. Each event is consumed once. Repeated ready without an event leaves the row unchanged. Replaying an old ticket cannot move the final number backwards. Scores survive rework; a score older than window.end is marked for review.

Correction to earlier reconnaissance: upstream supports human-message resumption of ended tickets (resumed input, historical reopen input). Resumption alone does not prove a revision request, so the approved E1/E2 count does not increment on it.

## Read and score surfaces

- GET /__dsh_a2a/superagent/deliverables?teamId=…: control gate; explicitly scoped delegates also use existing team.read proof/audit behavior.
- POST same route: {teamId,id,score,reason?,feedback?}, integer 1–5. Control proof does not replace owner proof. Invalid or cross-team ids never write.
- CLI: a2a user score <number> <1-5> "<reason>" [--feedback TEXT] [--team ID].
- In-process a2aDeliverables: list(teamId?), forSession(sessionId), score(proof,teamId,id,score,reason?,feedback?).

The score proof is a private WeakMap capability minted from the actual authenticated request. It binds team, id, score, reason and feedback, expires in 30 seconds and is consumed once. Consumption rechecks current authority, including delegate revocation. Caller-supplied {ok:true} objects refuse. Templates use the HTTP route. Omitted legacy delegate scope retains authority; explicit scope needs deliverable.score.

Before changing a score, the existing owner audit must record score-intent with actor, team, target and score, without reason/feedback text. Audit failure prevents writing. Intent is not success: a ledger save failure returns unconfirmed; the ledger is authoritative. Duplicate scores do not move timestamps, but attempts remain audited. Only the latest row-local score is stored.

Ending result receipts, from either router or host fallback, attach artifacts:[{kind:"deliverable",id:<full-final-ticket-number>}]. Attention/progress/held replies do not claim artifacts. Nexus controls POST on the same origin with the captured team and full id. All result/recipient/label content uses text, not markup. Observer KB notes associate deliverable:<full-number>; ygl is not a score database.

## Verification and production boundary

Candidate tests cover storage recovery, repeated ready, returns and verified FAIL, owner capability forgery/replay/revocation/scope, registered route gates, receipt artifacts and nexus controls. Presence of tests is not PASS. Directed/full gates and independent review are scheduled by the coordinator.

Only the owner/coordinator merges and authorizes deployment to a named target host. A genuine ready-created ledger row is read back there after authorization; no production row is fabricated for acceptance. No real team ledger is used in development.
