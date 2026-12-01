# Named approval of observer cards (#821, option B)

The owner chooses approvers on the team page. Enter each local member or observer's complete session ID, one per line; copy node.id from a2a_whoami. Display names, handles, remote members and the router do not grant this role. The self-only approval object on whoami reports approver, observer and delegationEnabled from current settings.

Approvers continue to decide outbound cards under the existing outbound rule. In addition, observerDecides now explicitly authorizes the current approvers list to decide another observer's own card. An observer outside that list keeps its other existing observer card scopes, but cannot decide observer-proposed cards through this new path. Staffing, tool, sender and other owner-only cards remain outside it.

## Explicit, shared authorization

The rule is off unless the browser owner enables it. It requires an explicit maxLevel of P1, P2 or P3; missing maxLevel is invalid. T2's recommendation to choose P2 is guidance for the owner, not an existing parser default. perHour defaults to 10 (1–60), with one team-wide quota shared by both delegate roles. It remains separate from autoApprove's quota. Enabling or widening the rule stamps armedAt; older cards stay ineligible.

The host creates observer-receipt bindings only through a current observer's proposal. The binding records the generation, proposer, target session and stable local seat ID. View, submission and pending recovery recheck the same rule, current local approver membership, pause state, generation, age, level, inputs, proposer/seat, target and quota. P0 and input-bearing cards are refused on this local delegation path. Outbound approval retains its separate existing semantics.

Identity seats now include observers without putting them in the worker pool. A moved proposer seat cannot approve its old card; a target whose seat or observer role changed is unavailable. Unknown local identity is refused. Distinct trusted seat IDs do not prove distinct human operators: this host has no operator-to-session attestation. That cross-session human-identity boundary remains outside this patch and must not be reported as closed by comparing display names.

kind=cards returns eligible question/options plus the exact generation. Ineligible cards expose only bounded metadata and a refusal code. A named non-observer can use this read, but does not thereby acquire observer-only team/history/template reads or router/ticket/credential/peer-channel decision powers.

## Receipt and recovery

A delegated decision uses the existing durable commit, human:false, and role:approver for this binding. The proposing observer reads its own applied receipt with a2a_ticket_read kind=decision-receipts. Other observers cannot read that receipt. The host wakes only that target with a fact granting no additional authority. It never creates an owner request on the delegate's behalf. Existing owner correction remains available.

The new target and role are validated when loading the book; forged source/target/seat combinations fail closed. Pending recovery rechecks current authorization; a revoked approver fails. An interrupted attempt becomes unknown and is not resent. An already applied decision replays only for the same actor and option with current new-path authorization and a reason.

Automatic approval and a delegate compete for the same undecided row. A recorded automatic result prevents delegation; a committed delegate prevents automatic approval. Owner reservations also block automatic record/commit. A subsequent owner decision on an automatically decided card remains available; it is not mistaken for a fresh delegate reservation. These cases use real commits and controlled callback interleaving in isolated tests.

## Attempt audit

The decision book's sibling decisions.json.observer-attempts.jsonl is append-only, mode 0600, and independent of card pruning. Each non-outbound delegated call writes one validation result before commit: a refusal code, replayed, or eligible-intent. It records actor/role, time, card ID, generation and hashes of card text/options, requested generation/option and reason; it copies no question or reason text.

eligible-intent is not an execution receipt. A later competing commit or storage failure can still prevent the effect; the durable decision book and structured receipt remain the source of final state. If the audit cannot be written, no delegate commit is attempted. Audit retention is manual; this patch adds no pruning or configuration switch.

The relevant checks use synthetic local identities/cards and existing host/tool entry points. They cover success, required refusals, exact seat moves, revocation, loading/recovery, already decided states and controlled automatic/owner races. Design PASS alone is not implementation acceptance. Real cards, live credentials, production toggles and remote approval are not part of these checks.
