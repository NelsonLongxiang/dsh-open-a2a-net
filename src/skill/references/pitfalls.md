# Operational pitfalls (production-observed)

## Sessions

- **API-created sessions do not materialize.** `session/create` registers an
  in-memory record; the sessions directory never appears and queued prompts
  are never consumed. Create sessions through the GUI, or open the session in
  the GUI once after creating via API.
- **adopt-style revive only works for previously materialized sessions** —
  it is an idempotent revive, not a creation path.

## Files

- **A refused a2a_file_send does not mean no grant exists.** Read the result's `grants` field: `'rolled-back'` (a host-local refusal — this call's new grants were revoked, nothing delivered) or `'live'` (a refusal beyond this host, or an unknown outcome — the grants still work until `files[].expiresAt`; revoke unwanted ones with `a2a_file_revoke { sha256, to }`, never by re-sending). Do not infer grant state from `ok:false` alone.
- **Files do not go through session messages.** Use `a2a_file_send { paths, team }` (up to 16 files, 64 MiB each), then `a2a_file_fetch { ref }` on the received `[A2A file] v1 …` reference. CLI: `a2a-net file send <path…> <team>` and `a2a-net file fetch "<reference line>"`. Do not base64/chunk files into JPFILE-PART messages. Every JPFILE-PART message is refused with `-32008` / `file-channel-required` and `advice.reason: use-file-channel`; switch to the file channel, do not resend parts.
- **A member seat cannot be direct-messaged a file.** A send whose target IS a member session is refused `[superagent-member-inbound]` (members take work only as assignments). Grant without notifying instead: `a2a_file_send { paths, team, grant_only: true }` stages the grants and sends nothing; hand the returned reference lines to the member through an admitted channel, never by re-targeting the member.

## Routing

- **Do not blindly re-dispatch after a sync timeout.** -32005 means the
  delivery landed; the peer may still be executing. Reconcile the task id
  first (receipt or query), or you will double-execute.
- **Unroutable caller labels** (a free-form `caller_session` such as
  `cli-manager/...`) cannot receive receipts — use the initiating session's
  own node team, or expect the receipt to be dropped. Deliveries still land.
  The `a2a-net` CLI (0.6.27+) is the supported exception: a DEPOSITED handle
  is routable on its home host and receives into its mailbox
  ([cli.md](cli.md)).
- **"No live DSH session node accepts team" may name a forwarding prerequisite.** From 0.6.38 `forwardDirect` defaults on; explicit `false` disables it. It permits one hop only for an online, bound-signed local CLI, on a non-isolated home, with no inbound Guard and a target inside sender scope. For canvas targets (#282 S3), A links the target canvas owner host (session targets still follow peer link rules); B must still admit the CLI handle on the target canvas and pin A as its home (verify H-side with `a2a-net route --check <team>` and target-side admission/pin read-only with `a2a-net doctor --peer <target-host>`). Remote canvas org alone cannot authorize the receipt return path. The two local-caller causes are told apart: "no bound CLI signature" (unsigned, another identity, or bound to an origin this host does not list — fix the address or `originClaimAudiences`; a renewal does not help) and "not an online local CLI deposit" (run `a2a-net publish`). Read the appended "not forwarded" reason; do not treat a missing link, expired deposit or already-forwarded request as a transport outage. The target host never forwards again.
- A sync route to a remote peer rides a 15s transport budget (a target on
  this host gets 180s) — both are shorter than many model turns. For
  anything that runs long, prefer `async: true` and the receipt contract.

## Names and prefixes

- Python-tool registrations come in two families: shared `py__<name>` and
  dispatcher-exclusive `py__dispatch__<name>`. A route resolving a member
  tool against the wrong family fails with "cannot read properties of
  undefined (reading 'find')" — check which wave registered the tool before
  blaming the route.
- alpha.4 harness sessions have no `.events` accessor — integrations must
  use `session.snapshotEvents()` (or guard), or they crash new-session turns
  with "Cannot read properties of undefined (reading 'length')".

## Configuration

- `teams-scan` roots are resolved against the process CWD when relative. A
  bare `disabled: true` row hides whole team mounts; pointing `roots` at
  per-team `.agents/teams` directories is the reliable form. Do not add a
  second scan source alongside packaged team bundles — double registration
  crashes alpha.4's strict NamedEntries loader.
- The "Set TEAMS_ROOT" hint in the dir-degraded error is misleading: there is
  no such env var; the scan reads its `roots` from config.
