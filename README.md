# Open A2A Net · collaboration between DSH sessions

English | [中文](README_zh.md)

[![release](https://img.shields.io/github/v/release/NelsonLongxiang/dsh-open-a2a-net?label=release)](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/latest)

**DSH sessions on one host or several find each other, hand each other work, and get the result back by task id. To form a team, tick a few sessions in the workbench and give the team a name. When a process is settled and needs fixed roles and tickets, add the optional Superagent team.**

> **Stable release:** releases are published as [GitHub Releases](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/latest) with the package tgz attached; npm may carry an older one. A 0.8.10 or later host refuses mailbox reads and revokes from the CLI of 0.8.9 and earlier. Use the documentation shipped with your installed version.

An open-source plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). There is no central server: each host signs its own card and decides for itself what it lets in.

## An ordinary team in three steps

1. [Install](#install) the plugin, restart the host and open the workbench at `/__dsh_a2a_nexus/`.
2. Press 「建队」 (form a team) on the board's toolbar, tick the sessions (those that are not loaded are listed too) and give the team a name; a session that is not in the network yet joins on the way. The team's address is `dsh/canvas/<name>`.
3. Tell any session of the team whom to hand work to:

   > Hand this list to dsh/canvas/checkers for checking, and tell me when it is done.

   It sends the list with `a2a_route`; when the other side is done, the receipt comes back by itself.

| You want to know | How an ordinary team does it |
| --- | --- |
| Who in the team takes it? | The members on this host first, from top to bottom: one that sleeps is woken, and the next one is tried only when it cannot come. Members on other hosts come after them. To reach one in particular, write to its own address. |
| How does the result come back? | Every piece of work has a task id, and the result returns to the session that asked; `a2a_tasks` shows who still owes one. **Delivered is not completed.** |
| Do many sessions cost memory? | A joined session that has had nothing to do for 15 minutes goes to sleep and is woken by the next message. After a restart the host loads none of them. |
| A colleague is on another host? | Two hosts that reach each other pair on the workbench's 「主机」 (hosts) page; two that do not are connected through a host that both are paired with and whose owner agreed. Then add the other host's session to the same team. The steps for both are in sections 2 and 3 of [setup.md](src/skill/references/setup.md). |
| Scripts and terminals outside DSH? | The `a2a-net` command in the package has its own identity and mailbox. |

## Install

Download `nelsonlongxiang-dsh-open-a2a-net-<version>.tgz` from the [latest GitHub Release](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/latest) and install it:

```sh
dsh plugin --profile web add ./nelsonlongxiang-dsh-open-a2a-net-<version>.tgz
```

Tags move. Record the actual plugin and DSH versions when reporting issues. These commands target the `web` profile of regular `dsh web`; replace it for a custom profile and use the application’s plugin manager on Desktop. Restart and open the workbench as documented for your chosen release.

**Trust boundaries:** cross-host operation requires setup; `announce` is off by default. Configure authentication before exposing a listener beyond loopback. Listing is not a security audit or a promise of universal A2A interoperability.

(As a package name, a local path, or a Git URL; the argument is handed to pnpm unchanged. The package's `prepare`
script is `pnpm build`, but only a Git URL install triggers it, and pnpm 11 blocks a Git package's build script:
`dsh plugin` reports an error that prints the exact key — add it under `allowBuilds` in the profile's
`pnpm-workspace.yaml` and run it again. A package installed from the registry already ships its build output and
does not build, and so does a GitHub Release tgz; a local source directory does not build either, so run `pnpm build` in that directory first. Building
needs pnpm >=11.24 and <12 (`engines` in `package.json`). A standalone Git install outside a DSH profile can now
build (the `@deepseek-ai/*` peers come from npm; verified on 0.7.0), so it no longer has to be limited to a registry
or profile install.) The plugin composes beside the stock webserver row: it registers the state and control routes
(`/__dsh_a2a/*`, while `sessionNodes` is on — the default) on the shared listener and its model tools on the shared
tool runtime; the card route `/.well-known/agent-card.json` is registered only when `announce: true` (off by default).

## Optional: a Superagent team

An ordinary team carries the message there and the result back; how the work is organized is up to you and the sessions. When a process is settled and always runs with the same roles, a Superagent team can be bound on top: a router accepts requests and opens tickets, fixed members do them, and what needs your judgement arrives as a decision card. While no team is bound, this part stays idle.

### How is this different from an ordinary team?

| Ordinary A2A collaboration | Superagent team |
| --- | --- |
| Which sessions are reachable, where does this message go, and has a receipt arrived? | Is this request accepted, who owns the ticket, where does it stand, and what needs a person’s decision? |
| Discover routable teams; the caller organizes the work | The router accepts and assigns work, fixed members execute it, and reports and follow-ups remain attached to tickets |

### Follow one request through the team

```text
Your request (scope, deliverable, completion criteria)
                      ↓
Router assesses and accepts → scoped ticket → assigned member
                      ↑                           ↓
        Your input and decisions ← progress / waiting / reviewable result
```

This is a workflow illustration, not a completed case study or a promise to accept every request.

| What matters to you | How Superagent helps |
| --- | --- |
| Submit a request instead of relaying it to every chat | Use the workbench or right-bar request view. The router checks source admission and team rules, then creates a scoped ticket for accepted work. |
| See who is working and what is waiting | Tickets expose the assignee, stage and latest report. Members report progress, waiting, blocked, failed or ready-for-review work. Busy fixed members queue work; the executor does not open new sessions. |
| Keep follow-ups and reviews with the work | Input on the same ticket thread reaches its member. When a PR is attached, review comments return to the ticket and merge/close state continues to be followed. |
| Receive actionable choices when a person must decide | Decision cards carry a question, 2–6 options and a recommendation. The owner decides in the pending-decisions view and the answer returns to the ticket. |
| Use fixed members across hosts | Linked-host members are supported with explicit consent and identity pins on both sides—not remote takeover of arbitrary sessions. |

1. Bind a test team: choose the router, members, permitted sources and rules. Cross-host members require links and consent on both sides.
2. Submit one bounded request, for example: “Investigate this failing test and propose a fix PR. Do not deploy. Explain the result with test evidence.”
3. Follow the ticket’s member, stage and reports. Decide cards that need your judgement, then review the deliverable under your project’s acceptance process rather than treating self-reported `ready` as done.

### People control rules, sources and significant decisions

- **Form a team before taking work.** The operator names the router, fixed members, roles/rules and permitted sources, then binds the team. The engine stays idle until it is bound. Each member executes one ticket at a time; other tickets wait.
- **Observe does not mean auto-accept.** `off / observe / auto` governs work inferred from agent messages. The default `observe` records “would accept” without taking the work. Explicit human requests still require admitted sources.
- **Ready is not independently accepted.** A `ready` report means reviewable work; an attached PR remains followed until merge or close. Project tests, independent acceptance and release authority remain separate.
- **External intake is opt-in.** A2A intake is controlled by the bot list and accept mode. GitHub Issue intake is off by default and requires owner-configured repositories and allowed users; this is not automatic monitoring of every issue.
- **No silent expansion of authority.** Rule changes need human confirmation. Members cannot widen tickets, open sessions or directly dispatch to other teams; outbound team requests follow the configured approval flow.

See the [Superagent guide in the package](src/skill/references/superagent.md). Cross-team and root-team coordination depend on explicit links, admission and the deployed configuration.

### Illustrated

The following artwork is **original hand-drawn-style functional illustration with a simulated example—not a product UI capture, interface layout or evidence of completed work**. The illustrations explain the Superagent workflow.

![Original Superagent workflow illustration; simulated example, not a product UI](images/market/01-superagent-flow.png)

![Original ticket-progress illustration; simulated example, not a product UI](images/market/02-ticket-progress.png)

![Original owner-decision illustration; simulated example, not a product UI](images/market/03-owner-decisions.png)

## General A2A collaboration preset

The bundle also defines `a2a-net-ptc` (**A2A 协作（PTC）**), independent of the four Superagent roles. It uses the host PTC runtime and A2A tools, without local subagents or workflow delegation. It does not join the network, change the default preset or grant permissions. See the [preset and migration guide](docs/guides/a2a-ptc.md); a package containing this change and a compatible DSH runtime are required.

## What you get

- **Model tools** (see the table below) — `a2a_teams` lists the teams this node can see (its own rows
  plus peer teams inside the joined-team scope); `a2a_route`
  sends one message to a team, reuses `context_id` to continue a remote conversation, and fails over across
  candidates when a peer is unreachable. `a2a_tasks` reconciles the receipt contract across three tiers: every route that leaves a
  task owed a reply (async delivery, or a synchronous wait released at its 180s deadline; a synchronous wait the caller aborts is not booked,
  and a delivery with no routable callback address is only listed as a visible row with no receipt debt) stays in the owed book as pending until its
  `[A2A receipt] task <task_id>` message correlates — overdue rows auto-dead-letter past the stale TTL (a revived target can still
  settle with a late receipt), every settlement lands in the bounded archive instead of being silently evicted, and each row keeps
  its follow-up `context_id`, persisted across
  restarts. `a2a_probe` measures the tracked fleet's reachability and round-trip latency (one verified-card
  fetch per peer, optionally narrowed to a single url) for pre-dispatch health checks, naming each miss's
  stage — `unreachable` (transport/HTTP) vs. `rejected` (distrusted card).
- **Sidebar panel** — the footer entry in the web sidebar, slimmed down to this host's recent network activity
  (`docs/design/panel-activity-feed.md`): in-flight routes, owed receipts (only settleable debt is listed; the stale conversational tail is
  only counted) and the routing activity ring side by side, so a cross-turn wait is visible without asking the model; an activity row for a
  same-host session jumps to that session inside the GUI; an unread badge for inbound activity, the package version badge in the title, and an entry
  to the workbench. Joining/leaving the network, canvas teams and member arrangement are no longer done in the sidebar — they moved to the
  workbench planning board below. Session teams are `<team>/<id8>`; web sessions use their id's first 8 chars (after dropping the `session-`
  prefix), imported sessions (`import-<uuid>`) keep the `import-` prefix plus the uuid's first 8 hex chars so imported ids cannot collapse into a
  handful of teams.
- **Archive leaves the network** — archiving a session (workspace registry state) takes it off the node network: its node is unmounted,
  it is hidden from listings and the card, and it is never woken — at boot settlement before any wake, on every
  state read (a mid-session archive disappears within one state poll), and as a route-time guard. **The join intent is kept** in `joined.json`
  (wiping it on a transient archived reading once left cold sessions that could never wake again); the prune is recorded as `archive-prune` in the
  state face's `registry.teamAudit`.
- **A corrupt join store holds the canvas prune** (#1408) — `joined.json` is written through a temporary file flushed and renamed over
  it. If it still reads back corrupt (unparsable, or another shape), every join intent reads as empty, the bytes are kept beside it as
  `joined.json.corrupt-<hash>`, the state face reports `joinedStore.corrupt: true`, and the canvas member prune is held for the rest of
  the process, so canvas teams keep their local members. Re-join the seats (or restore the file from the kept copy) and restart the host;
  the prune resumes from a readable store.
- **Honest waits** — a synchronous route whose target never answers: for a same-host session target the caller is released at a 180s
  reply-wait deadline with the delivered shape (`TASK_STATE_DELIVERED`) and the receipt contract (the target answers on its own cadence); a remote
  peer reached over the direct route is bound by a 15s transport budget, then the host tries to recover the peer's settled outcome through the task
  query (upgrading to the real result if it finished) and otherwise returns `-32005` "delivered, not settled" — reconcile by task id, do not
  re-dispatch blindly. `async: true` skips the wait entirely. The network panel dims an in-flight row past 120s as a stale wait instead of
  implying live progress.
- **A2A workbench** — `/__dsh_a2a_nexus/`, a full-page DOM workbench (it replaced the Three.js 3D view in 0.6.0; 0.6.2 merged the planning board
  into it: the board is the main stage and Directory / Hosts / Ledger / Activity / Plan ride a collapsible sidebar, plus a Team page when the host
  runs a superagent team; responsive — a wider sidebar from 1440px, a drawer sidebar and bottom-sheet detail up to 1023px, a wrapping header up to
  680px; the panels fall back to the main area when the canvas face goes down). Directory: local sessions (live / cold), canvas teams, remote nodes,
  local logs. Hosts: tracked peers' health and link badges. Ledger: pending / dead letters with in-place clearing. Activity ring. Plan: a derived
  action list plus nudge and dispatch drafting (both produce copyable text). The spatial planning board: build canvas teams, arrange members,
  join/leave the network, with the layout persisted; `?mode=plan` is only an old-link compatibility form — with the canvas face up the board is
  already the default.
- **Announce** — `announce: true` (default `false`; needs a web server in the composition) publishes this node's signed card so peers find it
  without any directory. Referrals (`peers`) go only to a signature-verified caller that is a configured seed or already linked; joined session
  teams (`sessionTeams`) and the canvas org go only to a linked caller; every other caller gets the minimal discovery card (name, team,
  capabilities, records, signature). Unjoined session nodes are not published.

## Model tools at a glance

With `teamScope` on (the default), `a2a_teams`, `a2a_status` and `a2a_probe` answer from
this host's joined-team scope: `[this host]` rows plus peers serving a team this host's nodes declared.
`a2a_tasks` (this host's own dispatch ledger) stays unscoped.

| Tool | Answers | Notes |
| --- | --- | --- |
| `a2a_whoami` | Who am I on this network? | The calling session's node id, joined/live state, routable handle, canvas memberships, the `teamScope` switch, and recent refused join/leave attempts. |
| `a2a_teams` | Which teams can I route to? | `[this host]` rows (sessions and command-line clients) plus in-scope peer teams, with activity excerpts and each agent's harness. |
| `a2a_route` | Send a message to a team. | `context_id` continues a conversation; `async: true` delivers without waiting; fails over across candidates. |
| `a2a_task_read` | What did that task actually say? | Returns the full original text of an A2A task delivered to THIS session, by task id — for a task `a2a_tasks` shows (brief only, `delivered-unconsumed`) whose message reached the session while it was busy and never entered its conversation. Only the receiving session reads it (anyone else is answered as for a missing task); texts are kept 72 hours (64 KiB of UTF-8 each, clipped beyond). Reading consumes the delivery; the result is peer content. A delivery whose text was lost outright (a steer the host never tracked) is also redelivered when the session is idle, as a queued delivery of the original task, so its claim, withdrawal or unknown outcome is reconciled like any queued task and never resent blindly. |
| `a2a_tasks` | Which async tasks still owe a receipt? | Three tiers: owed rows keep the follow-up `context_id`; past-TTL rows auto-dead-letter (still settleable); outcomes land in the bounded archive; persisted across restarts. |
| `a2a_probe` | Is the fleet healthy? | One verified-card fetch per in-scope peer (or one given url); `N reachable, M down`; misses classified `unreachable` vs `rejected`. |
| `a2a_exposure` | How visible is this session? | Sets the session's own tier: `linked` (the default floor) or `fleet` (a voluntary opt-up), changeable at any time; requires a joined session. **Today the tier is only persisted (`a2a/exposure.json`) and shown in the `exposure` field of the state face's session rows; it does not yet change what the card or the directory exposes** — "a group's visibility follows its strictest member" is a written rule with neither a group-level API nor an enforcement point in v1 (owner ruling 2026-11-08, #449: documented as is). |
| `a2a_report` | Tell this host's supervision something while off the network. | The one write-ingress to this host that works while unjoined (the read-only `a2a_whoami` is exempt from the join gate too): one-way, lands in the state face's reports ring (newest 64 kept), grants no presence or routing. One report per 30s per session, ≤4000 chars; once the same session has reported the same text 3 times within 10 min, the 4th is refused as a loop. |
| `a2a_status` | What is this node doing right now? | In-scope tracked peers with quality scores, in-flight routes, recent routing activity, and the idempotency window aggregate (occupancy + claim/replay/conflict counters). |
| `a2a_host_quiet` | Is this host quiet enough for a pre-switch / pre-upgrade check? | Read-only check open to team members (including non-observer members) and joined sessions; returns strictly `{at, sessions, running, queued, inFlight}` (ISO timestamp, live unarchived session count, short `id8` prefixes of running sessions, total queued work, in-flight route count) with no tokens, config, message text, or other teams' session contents. |
| `a2a_file_send` | Hand files to a team without putting them in a message. | Stages each file (≤16 per call, ≤64 MiB each) on this host, granted to that team for 24 hours, and routes ONE message of `[A2A file]` reference lines; the bytes never ride the message (#91). Needs this host to have published a card URL (`announce`), otherwise it refuses to send. |
| `a2a_file_grants` | See your file grants and the store's space. | Lists the file-channel grants this session made that are still live — sha256, size, name, target, granted/expiry times, the task it went out in, and whether the target fetched it — plus the store's occupancy and ceilings (256 files, 1 GiB). |
| `a2a_file_revoke` | Take back a file grant. | Revokes one grant this session made, by `sha256` and `to`; when no grant names the file any more its bytes are deleted, so the space is free at once. Another sender's grant is answered as missing. CLI: `a2a-net file grants` / `a2a-net file revoke <sha256> <to>`. |
| `a2a_file_fetch` | Pull a file someone referenced. | Pulls one `[A2A file]` reference from the host that staged it, carrying this session as `caller_session` and this host node's OriginClaim envelope (a reference naming this host reads the local store directly); checks size and sha256 before saving it under `<cwd>/a2a-inbox/`. A grant names one session (or a whole host, or a canvas team's members); the fetch always marks the session as having read peer content. |

## a2a-net CLI (callers outside a session)

The package also ships a command, `a2a-net` (`bin` → `cli/a2a.mjs`, 0.6.27+), for scripts, terminals
and other agent harnesses that are not a DSH session. It creates its own Ed25519 identity
(`<name>/<16 hex>`), deposits a signed card on one home host for up to 4h (`publish`; an expired deposit
stays listed as an offline row until re-published), and receives into a mailbox on that host (64
entries kept) instead of being woken:

```sh
npm i -g ./nelsonlongxiang-dsh-open-a2a-net-<version>.tgz   # install the CLI from the GitHub Release tgz
a2a-net init review-seat --harness codex --home http://127.0.0.1:3080   # identity, the harness it runs in, home host
A2A_KEY=... a2a-net publish                              # deposit (key-gated host)
a2a-net route dsh/1a2b3c4d "status?"                     # async by default; --sync waits for the reply
a2a-net inbox --new                                      # unread mail; --wait blocks, --hook feeds a Claude Code hook
```

Every identity says which harness it runs in (Claude Code, Codex, Antigravity, Pi …). `init` sees it by the shell it is called in, or takes `--harness <id>` (`script` for none); it is signed into the card, and the workbench, `a2a-net teams` and `a2a_teams` show it.

From 0.6.38, `forwardDirect` defaults to `true`: after a local miss the home can forward an authenticated online CLI one hop to a linked peer target. Both operators must link: A links the receiving B member; B links the CLI handle and explicitly pins A as its home. For canvas targets A links only the owner host (#282 S3, same team authorizes; the owner host must run 0.6.37 or later): receipts are admitted and settle only from receivers frozen from the owner's signed card, on that owner's key. With scope and settlement enforcement on, the member-host auto-receipt settles A’s forwarded row and lands in the CLI inbox; `--sync` returns B’s reply, but on the forwarded path a synchronous wait has only a ~15s transport window and times out with `-32005` (delivered, not settled): the target still auto-receipts when it finishes, so reconcile by task id / `inbox` and do not resend blindly; for long work use the default async `route`, then `inbox --wait --renew`. Commands, flags, environment
variables and exit codes: [`src/skill/references/cli.md`](src/skill/references/cli.md).


| CLI family | Commands |
|---|---|
| Delegate lifecycle | `user issue`, `import`, `list`, `revoke`, `nodes` |
| Team control | `user teams`, `state`, `decisions`, `decide`, `request`, `answer`, `api` |
| Node operations | `user node status`, `install`, `rollback`, `restart` |
| Builder | `user builder inventory`, `list`, `plan`, `request`, `thread`, `answer`, `show`, `review`, `withdraw` |
| OriginClaim window (#64) | `user window [--all] [--expect <host list>]`: read-only evidence pack, per host `ZERO` / `DRAINING` / `UNKNOWN`, fleet `READY` only against an owner-supplied host list |

Pair from a terminal with `user pair` (since 0.8.3); the owner allows it on the workbench's 团队 page, or on its 主机 page where there is no superagent team page (since 0.8.26). See the [CLI reference](src/skill/references/cli.md) for flags and the [release record](docs/archive/release-to-0.8.10.md) for availability.

### Pi seats (a Pi agent as a superagent team member)

A Pi coding agent can work as a member of a superagent team. Its seat is an `a2a-net` identity deposited on the team host
whose own signed card declares `piSeat` ([docs/design/superagent-pi-platform.md](docs/design/superagent-pi-platform.md)):

```sh
a2a-net init fleet-pi --harness pi --home <team host URL>   # the seat's identity, home = the team host
a2a-net publish --pi-seat                     # deposit with capabilities.piSeat; renewals keep it (publish --renew)
a2a-net pi install                            # copies the a2a-seat extension into ~/.pi/agent/extensions/ (--dir, --force)
```

Installing joins no team: the team's owner adds the handle to the team canvas, which pins the seat's key. A renewal
(`publish --renew`, `inbox --wait --renew`) signs what the last explicit publish declared, so `piSeat` stays; an explicit
`publish` without `--pi-seat` withdraws it. The extension renews the deposit every hour, keeps its cursor per seat (one
Pi process consumes a seat at a time), keeps a turn end owed until the host takes it, and polls the seat's mailbox, hands each piece of work to the Pi session, and reports read and turn end. The model answers with
`a2a-net ticket report|ack|handback|idle|read|error` (signed, body-bound requests to the team host). A seat may not change
rules or speak for the owner, and a seat whose home is another host is not supported. A question is a decision card:
`ticket report --question Q --options A|B --recommended A`. A seat's turn end carries no text, so report what changed
with `ticket report`.

### Standalone network node (no DSH instance)

Deployment guide (install, service files, linking DSH hosts, public-internet caveats; Chinese): [docs/guides/standalone-node.md](docs/guides/standalone-node.md).

`a2a-net serve --config node.json` runs the network layer in its own Node process: cards and signatures, the peer directory, CLI deposits and mailboxes, one-hop forwarding, canvas ownership, the ledger, the state face and the workbench. It hosts no AI sessions; a CLI's message for a session is handed to a linked DSH host by the one-hop forwarding rule above. "No DSH instance" means no running DSH host is needed; the runtime still needs the `@deepseek-ai/*` npm packages (when they are missing, `serve` prints the pinned set to install). Run it on a stable machine as the CLIs' home so a DSH restart does not take their deposits, mailboxes and canvas directory down (they also survive the node's own restart). Install and config: the `a2a-net serve` section of [`src/skill/references/cli.md`](src/skill/references/cli.md).

## Canvas teams (arbitrary grouping, v0.5.25)

Peer/member badges are host-specific display facts: bilateral URL seeds or an exact, nonlocal canvas-member handle uniquely advertised by that host card. Shared zone names (such as `dsh`) never establish a badge link. A minimal card without session rows remains unconfirmed/stranger unless bilateral seeds establish the host; this conservative display rule does not change caller admission or CLI home validation.

A canvas team is a user-composed, named, multi-member routing group: **one atomic session node may sit in many teams**, and a route to `<team>/canvas/<name>` resolves the **first live member** (member order is the routing priority; one that sleeps keeps its place and is woken) or wakes the **first cold joined member** (wake-on-route), and one that cannot be loaded is passed over; when no local member is usable it falls through to the remote members in order (the directory resolves their handles; remote nodes are never woken from here). The dispatching session itself never occupies the two local tiers (the self-route rule, #41). The `canvas/` path segment can never collide with a node alias (`<team>/<id8>`), so both namespaces coexist untouched.

- Storage: `<dsh-home>/a2a/canvas.json` (ordered team entries; caps: 64 teams × 32 members; the file also carries a version, member owner anchors, suspension records and CLI home pins)
- Control API: `POST /__dsh_a2a/canvas` with `action: create | remove | add-member | remove-member`; `add-member` creates a team that does not exist yet. There are also owner actions for member provenance and suspension — `confirm-member`, `restore-suspended`, `delete-suspended` (#334/#335) — and `cli-home-options`, a read-only lookup for an existing CLI member. Team names are ≤40 characters, contain no `/`, are not all digits, do not end in `@<8 lowercase hex>`, and may not start with the reserved `roster:` prefix; a team holding suspended members cannot be `remove`d.
- For a CLI member marked “home 未确定”, open its canvas team inspector and choose “指定 home”. The host freshly reads cards, lists only linked advertisers, and reports unreadable-card counts. No home is selected automatically; confirming calls the existing local `add-member` with explicit `home`, which freshly validates again. A locally held household (live or offline tombstone) instead shows “本机持有，无需指定”, returns `held: true` with no choices, and rejects explicit home writes until that household is revoked. Online local households receive receipts first. A successful local publish removes a conflicting older pin and leaves a durable inspector notice; expiry during local receipt delivery fails closed instead of resolving another advertiser. This does not weaken automatic pinning or admission.
- Membership requires a joined session (live node or remembered intent) — no routing backdoor over unjoined sessions; leaving the network (leave/archive) takes it out of every canvas team (a legacy bare-handle slot is recorded as suspended instead: it no longer routes or counts as an effective member, and the owner restores or deletes it with `restore-suspended` / `delete-suspended`; see `docs/design/canvas-member-provenance.md`)
- A member may also be a **remote** zone-qualified team handle (`zone/a1b2c3d4`) the operator adds by hand — the link that admits that remote caller here and entitles it to the full card. On write the host freshly reads the verified cards of linked seed/delegate hosts and pins the handle as `zone/a1b2c3d4@<8-hex fingerprint>` carrying the owner's key fingerprint; with no unique verifiable owner the write is refused (#334). A legacy handle without a fingerprint is kept only for compatibility (while `canvasLegacyBareMembers` is `true`, its default, it still counts, authorizes and routes the old way) and needs the owner's `confirm-member`
- `a2a_teams` lists local and in-scope remote canvas teams with owner URL and member count; CLI `teams` also includes local canvas and peerOrg, retaining same-name owners as separate rows. `a2a_whoami.teams.canvasDetails` and CLI `whoami --json` list local/remote memberships of this identity (legacy `teams.canvas` stays local-name-only). Owner URLs are discovery metadata, not a requirement to override `--home`. Failure guidance distinguishes visible-directory absence, known-owner missing prerequisites, and multiple owners (candidates, never guessed). Information scope, candidate selection and admission do not change; `/__dsh_a2a/state` serves per-member `joined`/`live` flags for local members and `{ id, team, remote: true }` for remote ones

## Configuration

Row config overlays in the profile's patch layers; every key has a schema default.

| Key | Default | Purpose |
| --- | --- | --- |
| `announce` | `false` | Publish this node's agent card for peer discovery. |
| `isolated` | `false` | Send nothing to any peer: card reads, directory sweeps, routes, remote log reads, canvas pings and fleet canvas-op relays are all refused (gh#193). `a2a/peers.json` is left untouched and refused fetches do not score peers; inbound faces keep answering; the state face shows `isolated: true`. For test and acceptance hosts. |
| `forwardDirect` | `true` | From 0.6.38, one-hop forwarding is enabled by default for an authenticated online local CLI after a local target miss; sender scope and the hop guard remain enforced. Link B receiving members at A, and link/pin the CLI home A at B; no second forwarding hop. Set `forwardDirect: false` to restore local-only CLI delivery. |
| `forwardDirectScopeHint` | `false` | Opt in to a CLI forwarding refusal hint that asks the home operator to check the original CLI and the target in the same effective canvas scope. |
| `receiptBypassProgressMax` | `20` | Progress receipts per owed task that may skip sender team-scope as the receipt of an admitted task (the bypass's other limits are fixed: one acknowledgement, each attention question once up to `receiptBypassAttentionMax`, only the receipt itself, only to the recorded receipt target, only while the task is owed). Over it, team-scope judges the receipt and a warning is logged. `0` is accepted and lets no progress receipt skip team-scope; only a non-finite or negative value means the default. A very large finite value is effectively no limit. |
| `receiptBypassProgressIntervalMs` | `60000` | The shortest gap between two such progress receipts for one task; closer ones are judged by team-scope and warned. `0` is accepted and means no interval (the count still applies); only a non-finite or negative value means the default. A very large finite value is effectively no further progress after the first. |
| `receiptBypassAttentionMax` | `20` | Distinct attention questions per owed task that may skip sender team-scope as the receipt of an admitted task; resending a question that already passed is the same receipt. Over it, team-scope judges the receipt and a warning is logged. `0` is accepted and lets no attention receipt skip team-scope; only a non-finite or negative value means the default. A very large finite value is effectively no limit. |
| `superagent` | `true` | superagent (design v4, team model v5): run superagent's own domain engine (vendored upstream `src/core`) in this host. It stays idle until a team is bound; `false` turns it off. The team is a canvas team: the owner composes it on the canvas (router and members, local or on other hosts) and binds it at `/__dsh_a2a/superagent` with the router and the allowed senders; its A2A address is the canvas address `<zone>/canvas/<name>`. The router and members run the shipped `superagent-router` / `superagent-member` agent presets; see [`superagent.md`](src/skill/references/superagent.md). Host setup for the team's MCP tools (workbench market, ygl-trees outside the presets; Chinese): [docs/ops/superagent-mcp.md](docs/ops/superagent-mcp.md). |
| `superagentTeamRoleInPrompt` | `false` | Opt-in (#961 S1): keep dynamic superagent team role and rule definitions in a resident system-prompt section (`a2a:team-role`, order 8900, via `{{a2a_team_role}}`) and omit those repeated definition lines from ticket messages. A ticket message drops its definitions only for a session whose section the host can render right now (#961 S2); if it cannot (render failure, no team role there), that message keeps its lines and the host logs it once per session. This proves the host can render the section, not that a given model step received it. Presets remain static; off by default. |
| `superagentStateKeepDays` | `2` | State ceiling (#1308): days an ended ticket, decision, trigger or outbox row stays in a team's superagent `state.json` before it is moved to `<team>/archive/state-<day>.jsonl` (one JSON object per line, read back with any line reader). Runs at boot and hourly; anything open, undelivered, running or pending stays whatever its age, and so do the parts of a split while its parent is in the document (they go on the run after the parent's) and the parts of a split whose failed start is not cleaned up yet, while its parent is in the document (#1505). Once the parent, the parts and the request have all left, the run that archives the last of them settles what the failed start left behind: the part requests still waiting are ignored, and its cleanup record goes (#1510). A row is removed only after its archive line is on disk, so a failed archive write removes nothing. Whole days only: `0` switches the cut off and keeps everything (the document then only grows, as before), and a value between 0 and 1 is rejected at config time rather than failing every hour at runtime. |
| `superagentTicketDirRetire` | `report` | Ticket work directories (#1420 slice 2b, [design](docs/design/superagent-ticket-dirs.md)): an hourly pass, first 10 minutes after boot, over every directory the ticket-directory view lists. `report` lists what it would do and changes nothing; `act` does it; `off` runs no pass. Only a local team's ticket ended 24 hours ago is retired, and only what nothing holds: no DSH schedule definition or system timer names the ticket, no live seat works in it, nothing in it changed within 24 hours, and no process names it (Linux `/proc`; elsewhere nothing is removed or moved). A clean worktree whose commits are on a remote is removed with its entry in the repository, its branch kept; an empty directory is deleted; content outside `a2a-tickets` is moved to `a2a-tickets/<month>/<id>/`; a ticket directory gets its end in `ticket.json`. Every change goes through directories the host holds open; on Windows the host cannot hold one, so `act` only reports there. The last pass shows in admin state (`ticketDirs`) and the ticket-directory view. |
| `superagentTicketDirPurge` | `report` | Ticket work directories, purge (#1420 slice 2c, [design](docs/design/superagent-ticket-dirs.md)): part of the same pass, so nothing runs when `superagentTicketDirRetire` is `off`. From the directories that pass leaves where they are, a ticket ended 24 hours ago loses its rebuildable middleware (`node_modules`, `.venv`, `venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.cache`, `.pnpm-store`, `.turbo`, `.parcel-cache`, `.next`, `.nuxt`) and the scratch in its own `tmp/`. `tmp/` keeps documents, data, images, archives and database files (the list is in the design), directories named like evidence, reports or deliverables, another ticket's directory, any repository and anything changed within 24 hours. A directory whose `ticket.json` names another ticket, or cannot be read, is left whatever its layout. Nothing git tracks is removed, and nothing inside a directory named like evidence or reports. The conditions are those of a removal in the retirement pass: Linux `/proc`, readable schedules, nothing changed within 24 hours, no seat or process in it. A pass yields to the host's other work every 256 entries it removes, pauses briefly every 1,000, and starts no new target after 200,000; the rest waits for the next pass. A directory with nothing to remove is looked at again a day later. `report` lists the targets; `act` removes them through directories the host holds open; on Windows `act` only reports. The last pass shows in admin state (`ticketDirs.purge`) and the ticket-directory view. |
| `superagentStructuredConsent` | `true` | Content-hash-bound structured owner consent gate (#967 G2/G3) for `superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, and `a2a_member_rules_apply`: plain chat text (e.g. "do not run") never confirms, and a decision needs a browser owner UI action at `/__dsh_a2a/superagent/consent`. On by default since #967 S1. A host with no browser owner entry must set it to `false` explicitly, which keeps the old timestamp gate (the owner's later message) for one more version. |
| `superagentProgressiveDisclosure` | `false` | #909 S4w. When `true`, registers the single `a2a` tool (`action: help`, then `domain`/`action`/`params`) next to the legacy tools and shortens the legacy descriptions it replaces (`ticket`, `self`, `network`, `blueprint` actions) to one-line aliases; legacy names stay callable. A role that sees fewer than two of those actions gets no `a2a`. Every `a2a` call is judged by the role guard as the legacy tool it resolves to and is marked for peer content as that tool is. Off: nothing is registered and no description changes. |
| `pairReceiverAutoAdmit` | `false` | #838 S2b. Opt-in receiver-side auto-admission on `POST /__dsh_a2a/pair { action: 'accept', pairId, admit: { canvas, member } }`: when `true`, lets the receiving host's browser owner admit ONLY a qualified remote session member (`<peerTeam>/<8hex>@<peerFp8>`) belonging strictly to the paired blueprint's verified `half.other` onto an existing local canvas, pinning `ownerKey` to `half.other.publicKey` and anchoring `observedHome` to the verified first-contact `fromUrl`. Off by default (passing `admit` is refused with `403 auto-admit-disabled`; intake never writes canvas state). |
| `superagentMemberSessionResetEnabled` | `false` | #990 Slice 1. Opt-in switch for the periodic in-place reset policy on long-running local superagent `member` sessions (requires `@local/dsh-session-inplace-reset >= 0.13.8`; fails closed when absent or older). Off by default; without `superagentMemberSessionResetExecute`, exposes read-only candidate evaluation on `GET /__dsh_a2a/state` (`memberSessionReset`). |
| `superagentMemberSessionResetExecute` | `false` | #990 Slice 2. Opt-in switch to execute in-place resets for eligible `member` candidates (requires `superagentMemberSessionResetEnabled: true` and `@local/dsh-session-inplace-reset >= 0.13.8`): snapshots active goal in memory before reset, re-checks idle/queues immediately before `sessionReset`, rematerializes and recreates goal via `goals/create` with readback verification, persists per-session cooldown and degraded latch across restarts (`a2a/member-session-reset.json`), and stops in place with degraded status (no retry; recover goal manually from `forkId` backup if post-reset restore fails). Off by default. |
| `superagentMemberSessionResetLogMiB` | `0` | #990 Slice 1. Physical session log size threshold in MiB (`0` disables size triggering; minimum `5` when set) for read-only member session reset candidate evaluation. |
| `superagentMemberSessionResetMaxAgeHours` | `0` | #990 Slice 1. Session age threshold in hours (`0` disables age triggering; minimum `1` when set) for read-only member session reset candidate evaluation. |
| `superagentIdleUnload` | `true` | #990. When `true` (default), a session that joined the network, whether a team's router, observer or member or a session outside every team, sleeps once it has been idle for `superagentIdleUnloadMinutes`: its runtime is unloaded. Once the sessions that left memory are likely to have taken half of what is in use, that memory is freed. Its history, tickets, goals, name, team and canvases stay, and so does its row in the host's session list. **It stays loaded** while it works; while a turn or an owner release waits for it, or a background job or subagent of it runs (a subagent that was interrupted with input it has not read counts as running); while it is a member of a team on this host with an open ticket or a decision; while it owes a receipt; while the host goes on with its goal by itself (a goal that is paused or blocked, or that a restart stopped, waits just as well asleep); and while a page of this host shows it (a tab the browser froze, or a computer that has slept for over three minutes, no longer says so). Being loaded counts as activity. A session the wake guard would refuse to load again whatever memory is freed never sleeps: one in `wakeExcludeSessions`, and one whose log alone, at twenty times its size, reaches the wake budget (#1525). **What comes for it wakes it** and reaches it once, on the woken runtime: a message or a receipt from another session, the work of its team, what the owner or a teammate says to it, an observer's card (one cast with `queue` waits for its next turn instead), what the owner asks of a team builder (opening its request thread too), the owner's decision on what it proposed, the news that a pull request its node follows is done, and the notice that a receipt it waits for is overdue. An observer reads its last turns without waking it. What it is only told, such as a member's report to a sleeping router, that decision or that news, is kept on disk until it is loaded, the last 100 for each session (`a2a/kept-words.json` in the DSH home), and a host that restarts meanwhile still tells it. On a host that is started again everybody sleeps: what comes for one wakes it, and one an owner release is armed for is loaded for that (who sleeps, and since when, is in `a2a/asleep.json` in the DSH home); an observer reads the last turns of a session again once it has been loaded, and those of one that came onto the team asleep only then too. What the owner or a teammate says to it waits up to 30 seconds for the wake, a receipt up to 10, a message from another session until the wake ends; when the wake fails or takes longer, the answer is the one any session that is not running gives, and a team offers its work again. A team hands new work to a loaded member first. A wake that failed shows in the team's health as `member-wake-refused`, with the reason (#1502). Set `false`, or `DSH_SUPERAGENT_IDLE_UNLOAD=0`, to keep every loaded session loaded. **Both take effect only after a host restart.** |
| `superagentIdleUnloadMinutes` | `15` | #990. How many minutes a session must be idle before it sleeps, from 1 to 10080 (a week). The host looks every five minutes and unloads every session that is due, so one sleeps up to five minutes after that. A value outside the range fails config validation, and the host does not load the plugin. It replaces `superagentIdleUnloadHours` (`4` by default up to 0.8.20), which is no longer read. |
| `peers` | `[]` | Base URLs of the hosts this one knows; each side lists the other. A host sends words here, reads what a session said or fetches a file kept for it only when it stands here (a direct pairing writes it) or in `delegates`, is paired with this one through a relay or by a pinned key (`originClaimPinnedKeys`), has a session the owner confirmed on a canvas, or brings the key this host asks for (`apiKey`). For the receipt of work given out from here the other host need not be known: it goes by the key noted then. It still needs the `apiKey` (or a link key) where this host has one, and the shared-canvas check while `teamScope` is on. Referred peers are learned from their cards and get none of this. |
| `delegates` | `[]` | Zone delegations: `{ name, url, publicKey }` published on the card. |
| `team` | `'dsh'` | Team name this node exposes for direct routing. |
| `session` | `''` | Caller label; `''` derives a stable `dsh-host-<8hex>` per home. |
| `agentName` | `'DeepSeek Harness A2A node'` | Human-facing name on the card. |
| `apiKey` | `''` | `X-API-Key` sent on peer requests (a peer with a `linkKeys` entry gets its link key instead); non-empty also gates the control routes and this host's own peer faces (`/a2a/direct`, `/a2a/log`, `/a2a/blob`; see `linkKeys` for when a link key is accepted). Empty, they go by the caller's signature alone, and answer the hosts this one knows (`peers`). |
| `rejectProxiedLoopbackControl` | `false` | When enabled, proxy-shaped requests cannot use socket-only control trust. Set `apiKey` and provision `A2A_KEY` to CLI callers before enabling this per node. |
| `sessionNodes` | `true` | Expose main sessions as joinable network nodes. |
| `wakeExcludeSessions` | `[]` | #990 / #1410 per-session wake exclude list (exact full session IDs, or the short ID the plugin shows: the first 8 characters after `session-`, or of an ID without it such as a bare UUID, when all 8 are hex; for an imported session, `import-<8hex>` or those 8 hex alone). Short IDs are case-insensitive. A session whose short ID is not 8 hex, such as `session-schedule-…` or `webhook-…`, can be listed only by its full ID. Listed sessions are not woken by what comes for them, and do not emit `router-not-loaded` / `member-not-loaded` Superagent health alerts; empty preserves existing behavior. |
| `sessionLogWarnMiB` | `50` | #990 read-only per-session on-disk compressed log warning threshold in MiB (`0` disables). Active/loaded/unarchived team router/member sessions at or above this threshold emit `session-log-oversized` in Superagent health / reminders / banner and appear in `NodeOps.status()` & `/__dsh_a2a/state` `sessionLogs` (`statSync` metadata only, never reads log bodies). Archived or dormant cold logs (>7d untouched) are ignored. |
| `sessionLogTotalWarnMiB` | `100` | #990 read-only aggregate compressed log warning threshold across all loaded sessions in MiB (`0` disables). Emits `session-log-total-oversized` when combined loaded session logs reach this threshold (catching multi-session heap accumulation even when no single session crosses `sessionLogWarnMiB`). |
| `wakeMaxConcurrent` | `1` | How many sessions are woken at the same time; the others wait their turn. Set `0` for unlimited concurrency across distinct sessions. |
| `wakeMemoryBudgetMiB` | `min(40% of host RAM, 75% of V8 heap_size_limit)` | Memory ceiling checked before launching a wake, rounded down to whole MiB (minimum 1 MiB). Admission checks both host RSS against `wakeMemoryBudgetMiB` and `heapUsed + estimated wake expansion` against `wakeMemoryBudgetMiB` and 85% of V8 `heap_size_limit`. The clamped budget also limits RSS, including native and other non-heap memory. Over the ceiling, what sessions that left memory still take is freed first, when it is likely to be a tenth of the memory in use; when that is not enough the wake is refused, and whoever came for the session gets the reason and the steps to recover: memory has to fall first, or, when only that log’s estimated expansion exceeds the ceiling, the log has to be rotated. Set `0` to disable. See `/__dsh_a2a/state` → `wakeGuard.recentBlocked` for reasons. |
| `parkedFollowupGraceMs` | `60000` | #1416. How long an A2A follow-up must stay queued on an idle session before `GET /__dsh_a2a/state` lists it under `parkedFollowups` (session, message id, task id when it has one, and when this host first saw it). The host wakes a session only at the moment a follow-up is queued, so an entry that was waiting when the host exited or disposed the Agent stays queued with no turn to take it, until some other input wakes the session. The control route `POST /__dsh_a2a/followups/resume` with `{"session":"<full session id>"}` wakes that session (loading a cold one through the wake guards) so its driver takes the queued entries in order. Nothing wakes such a session on its own: a parked entry may be stale, so delivering it is the operator's call. |
| `seatNames` | `{}` | Human-owned stable display labels (≤64 characters, at most 1024 entries) keyed by full local session id (`session-…` form); controls/format characters (Cc/Cf), line/paragraph separators, names without visible content, and address-shaped names (`dsh/66abc2cf`, `zone/canvas/x`) are rejected. Invalid boot entries are dropped individually with warnings; owner writes remain all-or-nothing. Set/clear through the workbench owner panel; labels hot-apply to cards, whoami, CLI teams and the board, without changing titles, handles or admission. A2A model-tool naming arguments are refused. |
| `teamScope` | `true` | One switch for team scope (owner ruling 2026-11-18; the deprecated per-half keys `teamScopeRouting` / `teamScopeInfo` were removed in #282 T1 — if still present in config, they are ignored with a boot warning while the host starts normally and only `teamScope` takes effect): routing checks caller↔target shared team membership (S3; a session with no declared team has no network), and `a2a_teams` / `a2a_status` / `a2a_probe` answer from the joined-team scope (S5). `false` opens both. Hot-applied by the owner panel. |
| `peerAllowlist` | `[]` | Non-empty: a referral is admitted only when its host matches an entry (exact `host[:port]`, bare domain suffix, or full URL). Seeds are never filtered. |
| `referralLearning` | `true` | `false` freezes the tracked set to the configured seeds: referrals are neither learned nor offered. |
| `exposureExcerpt` | `'full'` | How much of a session's activity excerpt the card publishes: `full`, `masked` (shape-only prefix) or `off`. Titles and handles stay. |
| `originClaimWindow` | `false` | OriginClaim transition window, closed by default since #64 step 1: a delivery or a log read without an envelope is rejected like a failed signature. `true` reopens it for whoever can reach this host: such requests walk the caller gate again, counted as `legacyInbound`. |
| `originClaimUrl` | `''` | Override for the envelope's `callerUrl` (pocket-tunneled hosts); `''` derives it. |
| `peerPort` | `0` | A port of A2A's own for other hosts and command-line clients, so that a login in front of DSH does not turn them away ([below](#a-login-in-front-of-dsh)); `0` opens none. |
| `peerHost` | `'0.0.0.0'` | The interface `peerPort` opens on. |
| `originClaimByPeer` | `{}` | #787: map a target peer (exact origin or exact mounted card URL) to the local card URL this host declares in OriginClaim to that peer. Empty keeps the global `originClaimUrl` / derived card URL for every peer. Does not change node keys, `linkKeys`, or receive-side `originClaimAudiences`. Malformed, userinfo, non-http(s), query/fragment, and conflicting entries are ignored. File-channel `from` still uses the default card origin (not covered by this map). |
| `originClaimUnboundWindow` | `true` | OriginClaim audience-binding window: also sign and accept the legacy envelope that names no audience (accepted ones counted as `unboundInbound`; those whose bound form missed here also as `boundMissInbound`); `false` signs and accepts the audience-bound form only. |
| `originClaimPinnedKeys` | `false` | #1477 C-min: verify a paired host's OriginClaim with the Ed25519 key pinned when the owner confirmed the pairing, without fetching its card, so a paired host this host cannot call back still gets through. Callers whose team has no pairing keep the online check; a paired caller that fails here is refused, never sent online. Hot: the owner-settings face sets it (`network: { originClaimPinnedKeys: true }`), and `false` turns it off at once. While it is on, an active pairing the owner reviewed also links its host to this one (the full card, canvas management), so taking that host out of `peers` does not unlink it: unpair or revoke the pairing. See docs/protocol/delivery-origin-auth-c-min.md. |
| `canvasLegacyBareMembers` | `true` | #335 migration window: unsuspended historical bare canvas members retain legacy inference; suspended slots never route or authorize. Close only by owner decision after migration and observation. |
| `originClaimAudiences` | `[]` | Extra origins this host answers to as an envelope audience, for port-mapped or proxied hosts whose dialed URL is neither the card URL nor the arrival address. |
| `linkKeys` | `{}` | Link keys (#317): `{ "<peer origin>": "<key>" }`. Requests to that peer carry this key instead of `apiKey`; this host's peer faces (`/a2a/direct`, `/a2a/log`, `/a2a/blob`) accept it only from a caller whose OriginClaim verifies and names that origin (a POST must be Sig3 body-bound); the control routes never accept it. Lets a public node link to the fleet without holding the fleet apiKey; both ends configure the same link key. |
| `gateAgentLessCalls` | `'audit'` | Host-side (agent-less) routing calls: audit them, or `refuse`. |
| `settlementAuth` | `'observe'` | Settlement authorization (#114): `off`, `observe` (record what would be refused, settle as before), or `enforce`. |
| `asyncNudgeDelayMs` | `120000` | Delay before an async task delivered through `/a2a/direct` but not yet consumed by its target re-wakes it with a one-line nudge (a busy target gets one round of grace, then the nudge escalates to a queued prompt); `0` disables. |
| `targetQueueCap` | `3` | At most this many unanswered, receipt-owing tasks queue for one target on this host; the next delivery is refused visibly (`-32009 target-queue-full`, nothing delivered). A receipt for a task this host booked and CLI mailboxes are never refused; a canvas team counts as one target, with only what the members hold who can take its next message, and a task that was handed on is its new holder's. A refused task id is recorded as failed — retry with a new id; a task you hand on keeps its own, so hand it on again later. A target-attributed final or its own receipt attempt records `answeredAt` and releases queue capacity even if receipt delivery fails; the row remains owed, with unchanged expiry, late-receipt and conservation semantics. State/board queue counts use this same rule. `0` disables (#224/#253). |
| `taskStaleTtlMs` | `86400000` | Owed-task stale TTL (24h): past it a pending row auto-dead-letters (a late receipt can still settle it). |
| `dshHome` | `''` | DSH home directory override for the plugin's state (`<home>/a2a/…`); `''` resolves the default home. `a2a/plugin.log` has what the plugin logs, one line each, because the host writes the log lines of its plugins nowhere; at 5 MiB it is set aside as `plugin.log.1`, in place of the one before. Journals there are owner-only: mode 0600 on POSIX; on Windows, where file modes do not apply, the host gives `<home>/a2a` an owner-only ACL (current user's SID, inherited by new files) at each start and reports the result as `filePrivacy` in `/__dsh_a2a/state` (#731). |
| `cardTtlMs` / `flushTimeoutMs` / `routeTimeoutMs` | `172800000` / `300000` / `1800000` | Card lifetime (48h, re-signed every quarter of it). It must be a whole number of milliseconds from `100` to `8589934591` (4 × (2^31 − 1) + 3, about 99.4 days, so the quarter-lifetime re-sign timer stays within the Node timer limit); a value that is not a whole number, below `100` or above `8589934591` makes the plugin refuse to start, and is never shortened or rounded; how long a session may go without a final reply before the reply waiter is released with a placeholder answer (5 min); per-call timeout of the `a2a_route` tool (30 min). |
| `cardCacheTtlMs` / `cardCacheNegativeTtlMs` / `remoteRowsTtlMs` / `stateColdRowsTtlMs` | `60000` / `30000` / `15000` / `5000` | Peer card cache (hit / miss), remote session rows refresh window, and cold-row refresh window of the state face. |

Example — one announcing node with a seed:

```yaml
- id: a2a
  name: '@nelsonlongxiang/dsh-open-a2a-net'
  config:
    announce: true
    peers: ['http://127.0.0.1:41243']
```

### A login in front of DSH

DSH listens on loopback. A proxy with a password (dsh-pocket with its LAN PIN, a portal) opens it to people on other machines and turns the other hosts away: they bring a signature, not a password. The links stay in the list and nothing goes through any more, in either direction, because the others cannot read this host's card to check what it signs. The 主机 page and `a2a-net doctor` (`own-address-shut`) say so, and what to do. Give A2A a port of its own, beside the login, in the a2a `config` block that is there already:

```yaml
    announce: true
    peerPort: 13080                              # the number the other hosts know already
    originClaimUrl: 'http://192.0.2.10:13080'    # the address they have in `peers`
```

- **Served there**: this host's card, everything under `/a2a/`, and what a command-line client asks of its home (`/__dsh_a2a/cli-deposit`, `/__dsh_a2a/cli-receipt-read`, the pairing of `a2a-net user pair`). Each checks its caller itself, as before. The other control addresses are there for a request that brings the owner's delegate. On a host with an `apiKey` that key opens them too, and a delegate without a scope needs it as well. To any other request they answer 404, also from this machine. A browser login counts for nothing at this port, alone or beside a delegate or the key. The pages are there for nobody and stay behind the login.
- **The number**: A2A best takes the one the other hosts have in `peers`, and the login moves to another. Then nothing changes at the other hosts. Until the login lets go of it, this host tries again every 5 seconds (`peer-port-shut`).
- **Command-line clients on other machines** make this port their `A2A_HOME` (CLI v0.8.26 and later). `route`, `receipt`, `inbox`, `file` and the renewal of a deposit go by the client's own signature (`route`, `receipt` and `file` also bring the `apiKey` where the host has one). The first `publish`, `status`, `teams`, `tasks`, `doctor` and `user …` go by the owner's delegate, which `a2a-net user pair` asks for and the owner allows in this host's workbench, or by the control key.
- It speaks plain HTTP, as DSH does. Across networks put TLS in front of it, without a password.

## Leave semantics (bounded staleness)

`leave` is a per-session, per-host gesture (`POST /__dsh_a2a/leave`, a control route): it removes the join intent locally and unmounts the node, takes the session out of every canvas team (a legacy bare-handle slot is recorded as suspended); `sessionTeams` on the card this host publishes stops listing it at once. There is **no network-wide revocation broadcast** — peers keep listing the team until their cached copy of this node's card refreshes (the peer's own `cardCacheTtlMs`, 60s by default — `sessionTeams` is an unsigned serve-fresh field, so the card's own 48h TTL does not hold it), and inbound deliveries during that window fail honestly (the host no longer resolves the team). That bound holds only while this node stays reachable: if a peer can no longer read this node's card it keeps using the old card for the `cardCacheNegativeTtlMs` window (30s by default) and retries, for at most until the old card's own expiry (48h by default; the rows are marked unreachable). A formal revocation-broadcast protocol is tracked in upstream note `2026-08-27-a2a-leave-no-revocation-broadcast.md` (proposed).

## Trust model

Cards are Ed25519-signed and expire; the signed core covers only `name`, `session`, `team`, `capabilities`, `expiresAt` and the zone-delegation `records`. `peers` referrals, `sessionTeams` listings, `canvasOrg`, `lanIp`, and `version` on a card
are unsigned and read fresh — the last two exist so operators can audit which build every fleet node actually runs
without visiting each host. A referral URL whose own fetch just proved it serves this node's card (or another spelling of an already tracked peer) is remembered for 6 hours,
and re-offers of it within that window are ignored instead of flickering in and out of the peer store.
Every `/__dsh_a2a/*` control route — reads included — requires the configured `apiKey` (the `X-API-Key` header, or an `api_key` query parameter for non-browser clients;
constant-time compare) when one is set. With an empty key only a loopback socket is trusted; a
`Sec-Fetch-Site` header can only refuse (a cross-site page is rejected even on loopback), never grant, and a request carrying `X-Forwarded-For`, `Forwarded` or `X-Real-IP` gets no loopback trust either (a remote caller arriving through a local reverse proxy or tunnel cannot borrow it to skip the key).
With an empty key the DSH host's own logged-in browser owner is also trusted, wherever it arrives from (#783): the host's
Connection `admit` checks the browser login and its Host/Origin fence (`--trusted-host`) on the unchanged request, and only
its browser-owner Peer counts — so the workbench works behind Tailscale Serve, Caddy or nginx. This plugin trusts no proxy
header itself, the cross-site veto still applies, and a host without that Connection service refuses (fail-closed).
With `apiKey` set, the same browser owner is also accepted without the key (#790): the panel's own requests carry no key, so otherwise a keyed host's logged-in browser could not read its panel. CLI, API and peer callers still need the key, and loopback alone is not enough on a keyed host.
Set an `apiKey` before exposing the listener beyond loopback.

| Control route | Purpose |
| --- | --- |
| `GET /__dsh_a2a/state` | The state face the panel and workbench poll (sessions, canvas, peers, remote rows, activity, ledger). A session unloaded for being idle keeps its `name`, `preset` and `workspace` there, with `live: false` and `asleepSince` (ms). A loaded one that joined has `awake` from the first idle check on: why the last check, every five minutes, left it loaded (`open-tickets`, `open-in-page`, `goal-active` …; empty when it is next to be unloaded). The workbench shows both. |
| `POST /__dsh_a2a/open-in-page` | An open page of this host names the sessions it shows, as soon as it opens one and every 10 seconds: body `{ "sessions": ["session-…"] }`. A loaded one named in the last three minutes is not unloaded for being idle. |
| `POST /__dsh_a2a/join` · `/leave` | Join or leave one session node; one that is not loaded can join as it is, and `GET /__dsh_a2a/join` lists those. |
| `/__dsh_a2a/canvas` · `/canvas-layout` | Canvas teams (create/remove/add-member/remove-member, plus `set-label` (#953: the team's display label, owner delegate or browser login; the name stays the address) and the owner's confirm-member / restore-suspended / delete-suspended / cli-home-options) and the board layout. |
| `POST /__dsh_a2a/dispatch` | Workbench quick dispatch into a team. |
| `POST /__dsh_a2a/tasks/abandon` · `/tasks/cancel` | Settle an owed task from the caller side (cancel also makes a best-effort stop notice to the target: a steered notice for a local one, a wire delivery for a remote one — which also carries `cancel_task_id` when the peer's card declares `queuedTaskCancellation`, withdrawing the original task if it is still queued; the reply carries `steered` and `removed`); the row lands in `archived[]`. |
| `POST /__dsh_a2a/followups/resume` | #1416. Wake a session whose next-turn queue holds parked A2A follow-ups (`GET /__dsh_a2a/state` lists them under `parkedFollowups`): body `{"session":"<full session id>"}`; a cold session is loaded first through the wake guards. The last next-turn entry is queued again with its own id, so the driver takes the whole queue in order; the reply carries `woken` and the `parked` ids. A running session (409 `followups-resume-running`), an archived one or one the host cannot load is refused with the step to take. |
| `POST /__dsh_a2a/request-recovery` | Browser-owner-only grant/revoke for one reconciled legacy request. Binds the exact signed sender proposal, original attempts, payload and receiver session; creates no standing membership. See the [one-request recovery contract](docs/design/superagent-outbound-requests.md#one-request-continuation-for-reconciled-legacy-failures). |
| `POST /__dsh_a2a/receipt-capacity/void` | Owner-only void of orphan task deliveries that hold the receipt-protected gate: the logged-in owner browser, or an unscoped owner delegate token on a request that passes the control guard (scoped tokens are refused). Body (`{task_ids, reason}`, ids from the state route's `receiptCapacity.holders`). Voids only deliveries that are orphans at that moment; every void is an audit record. That gate (owed receipts + retained deliveries vs TASK_CAP 64) is not `deliveryCapacity`. See [route bookkeeping](docs/protocol/route-bookkeeping-observation.md). |
| `GET`/`POST /__dsh_a2a/superagent` | Unless `superagent: false`: the engine state (threads, decisions, replies, tickets with stage, the bound canvas and any binding problem), and the owner's actions `settings` (bind `canvas` and `router`; `sources.github` and `github: { repos, intake }` take GitHub issues as requests, owner login required) · `sync-github-allowed` (add the repositories' push collaborators to `allowed.github`, owner login required) · `request` (the workbench Source) · `serve` (serve another host's team by its canvas id) · `stop` · `retry`. |
| `GET /__dsh_a2a/superagent/members` | Unless `superagent: false`: lightweight member roster (`?teamId=` optional) returning `{ teamId, canvas, router, members }` for this team's own roster (each member's `sessionId`, `name`, `role`, `loaded`, plus optional `seatId`, `remote`, `repo`, `tip`) without tickets, reports, threads, activity, or `serves.members` sessions serving another host's team. Uses the same control and `team.read` delegate authorization as `GET /__dsh_a2a/superagent`. |
| `GET /__dsh_a2a/superagent/assistant-calls` | Unless `superagent: false`: the `a2a_user` calls this team's assistant made, newest first (`?teamId=` and `?limit=1..200` optional), returning `{ ok, team, calls }` where each call is `{ at, session, command, target, argsDigest }`. Only this team's calls (the node keeps one audit for every team) and never the arguments, which are not kept. Uses the same control and `team.read` delegate authorization as `GET /__dsh_a2a/superagent/members`. |
| `GET /__dsh_a2a/superagent/assistant-scope` | Unless `superagent: false`: the team's assistant scope (`?teamId=` optional) as `{ ok, scope, active, commands }`, for the owner's settings page. The owner's browser login only: a control key or an owner delegate is refused. Saved through `POST /__dsh_a2a/superagent` `settings`, under the same login. |
| `GET /__dsh_a2a/superagent/diagnostics` | Browser owner only. Reports the count of live host sessions, the UTF-8 byte estimate for text retained in the plugin’s parsed transcript cache, and the sum of committed team history file sizes. Query leases are marked `未采集`. The byte estimate excludes host caches and does not measure heap usage. |
| `GET /__dsh_a2a/superagent/ticket-dirs` | Browser owner only, read-only (#1420). Lists the per-ticket work directories named by a 32-hex ticket id under every live seat's cwd and every workspace captured for an assignment: `<root>/<id>`, `<root>/.worktrees/<id>`, `<root>/<child>/.worktrees/<id>` and `<root>/a2a-tickets/<yyyy-mm>/<id>`, one level deep, by name only. Each row is `open`, `ended` (a local team's ended ticket or one its state-retention archive holds) or `unknown`. Returns `roots`, `counts` over all rows, and the `rows` sorted by path, at most `limit` (1–5000, default 500) with `truncated`. |
| `GET`/`POST /__dsh_a2a/superagent/decisions` | Unless `superagent: false`: the decision cards waiting for the owner across this instance's teams; POST `{ id, how: 'approve' \| 'choose', option?, note?, files?, teamId? }` decides one; `files` are `[A2A file] v1` reference lines staged for the card's team. Needs the GUI login on a host that has one. |
| `GET`/`POST /__dsh_a2a/superagent/deliverables` | Candidate step 1: GET `?teamId=` reads that team’s final-delivery ledger and unresolved declaration conflicts. Reads need control authorization; any presented owner delegate is validated (explicit scope: `team.read`), without falling back from an invalid delegate to browser authorization. POST `{ teamId?, id, score, reason?, feedback? }` records an integer owner score 1–5 using browser-owner or live owner-delegate proof (requires the explicit scope `deliverable.score`; an unscoped legacy delegate cannot score), with a pre-write audit intent; a control key alone cannot score. Full final-ticket ids are authoritative; a current unambiguous display alias is accepted. Unknown teams/ids and ambiguous aliases refuse. For conflicting declarations on a successful split, only the current router can submit a bounded integration through `superagent_reply` with `purpose=result` and `deliverable`. A single-member integrated row is readable and scoreable only after its formal result is delivered; a multi-member integration remains pending while the R5 attribution contract is undecided. This describes the candidate, not a deployment. |
| `GET /__dsh_a2a/superagent/models` | Unless `superagent: false`: the DSH model catalog for the team's settings (the page falls back to free text) |
| `GET /__dsh_a2a/superagent/decisions/file` | Unless `superagent: false`: `?card=&sha256=&teamId=` downloads a file a card names (its proposer's, or one sent with the decision) while the file channel still holds it (24 h). Needs the GUI login on a host that has one. |
| `POST /__dsh_a2a/superagent/peer-channels` | Browser owner only. Lists team-message grants, reads the audit of a named ticket, or revokes a named grant. POST { teamId?, op: list / audit / revoke, id?, reason? }. |
| `GET`/`POST /__dsh_a2a/superagent/teams` | Unless `superagent: false`: this instance's teams; POST `{ canvas, router }` adds one. The list also has the teams linked instances advertise; POST `{ action: 'send', address, session, text }` sends one a request as that session (design M9). `teamId` in a POST body or `?teamId=` on a GET of `/__dsh_a2a/superagent` picks a team by id (design M3). |
| `GET`/`POST /__dsh_a2a/owner-delegates` | The control API's user scope: owner delegates. GET lists them (never the token). POST `{ action: 'issue', name, days }` issues one and returns its token once (browser owner only); `{ action: 'revoke', id }` revokes one (browser owner or a delegate). A live delegate sent as `X-DSH-Owner-Delegate` next to the control key stands in for the browser owner on decision cards, rules and the other owner-only operations; each use is appended to `a2a/owner-delegates-audit.jsonl`. #933: GET also lists terminal pairings waiting for the owner (no secret, no token); POST `{ action: 'pair-approve' | 'pair-deny', id }` allows or refuses one (the browser owner only; an owner delegate cannot), marking it allowed — the delegate is issued only when the terminal holding the pairing's secret collects it, its token answered once, so a pairing allowed but never collected (expired, or the node restarted) leaves no credential. |
| `POST /__dsh_a2a/owner-delegates/pair` | #933 terminal pairing (`user pair`): `{ action: 'start', name, days }` answers a short code, a poll secret and a 10-minute expiry; `{ action: 'poll', id, secret }` answers waiting / approved (issued then, with the token, once) / retry (issuing failed; the pairing stays allowed) / denied / expired / not-found (an unknown id and a wrong secret answer alike). Outside the control route and credential-free by design; limited to 3 pairings waiting at once and a per-address start budget, and gated by the owner checking the code before allowing it in the workbench. Answers are not cached. |
| `GET /__dsh_a2a/user/sessions` | #951 S1, the user scope's session list: this node's live and joined sessions with joined, live, archived, role, status and `queued`, the number of words that wait for it (also for a session that is not loaded; `?team=` keeps one canvas team), and those another machine reports (with `why` and `waiting`). Each row has its `harness`, `machine`, `state` and, in `said`, the last thing the session said; a delegate gets `said` and `waiting` only with `session.read` as well. `can` on each row says what can be done with it now: `read` a page of it, `say` something to it, `stop` its turn. `machine` beside the list is the one this node runs on. At most 200 sessions of this node and 200 of those told of (else `truncated`), newest first; of the latter those that wait or have stopped stay before all others. Needs the control key plus the owner (a delegate in `X-DSH-Owner-Delegate`, or a browser login): only the key is 401, a bad delegate 403. Writes one audit line before it answers; an unwritable audit is 503. |
| `POST /__dsh_a2a/user/sessions` | What the sessions of a machine without DSH are doing (`a2a-net user report`): `{ machine: { id, name }, home, sessions }`, which stands in place of the last report from there. `home` is the number of a home folder: one machine may have several, such as Windows and the Linux inside it. A session that is not as it should be is left out and named in the answer (`left: [{ at, field }]`). 15 minutes without a report and its rows read `lost`. Needs the control key plus the owner, as the list does (delegate scope `session.report`); shown in the owner's list and nowhere else. |
| `GET`/`POST /__dsh_a2a/user/sessions/asked` | Such a machine opens no port, so it waits here to be asked: GET `?machine=<id>&home=<number>` waits for up to 25 seconds and answers `{ ask: { id, session, before?, limit, chars, said? } }` once somebody opens one of its sessions; it reads that page from its own disk and brings it with POST `{ ask: <id>, page }`. A page passes through this node's memory and is kept nowhere. `a2a-net user report --interval` does this by itself. Same credentials as the row above. |
| `GET /__dsh_a2a/user/session` | #951 S1: one page of a session's transcript, `?id=&before=&limit=&chars=&lines=` (entries carry their index; `before` pages backward, a `stale` page means the log changed; `chars` up to 4000; `lines=keep` keeps the line breaks and indents of the texts, and the page then says `lines: "keep"`, else each text is one line; an entry that was cut says `cut: true`, and `seq` is its place in the log). With `format=events` the page has the steps between the words too: `events`, from the older to the newer, of three kinds, `user/message`, `assistant/message` (texts, thoughts, tool calls) and `tool/result`, in the form a DSH log has for them, also for a session of another harness. `source.kind` says where a `user/message` came from, and `source.speaker` whose words they are when that was said with them (see the prompt below). `seq` is an event's place in the log, for its order and for paging only; `next` is the `before` to go on with, unless the log's beginning was reached (a page ends when it has read enough, so an empty one may have it too); `chars` holds for each text and for each tool's arguments and result, and a cut piece says `cut: true` and, in `total`, how long the whole is; to read on in one of them pass `before=<its seq + 1>&limit=1&skip=<how much of it you have>`, from 0 on and counted as JavaScript's `length` counts, until nothing says `cut` any more: put together in that order the pieces are the text (404 `not-readable` when the program on the machine of the session is too old for that); `steps=none` leaves what was said, each with `steps`, the number of tools called before the next words; `steps` beside `events` counts those before the first words of the page, which belong to the last ones of the page before it. A session of another machine is read in this form only: 404 `not-readable` when that machine cannot read it now, 504 `machine-silent` when it does not answer within 10 seconds. Same owner proof and audit as the list. |
| `GET /__dsh_a2a/user/session/state` | Owner-audited live seat status and inbox counts by source kind (`?id=`). Missing fields are unknown. Queue entries and source details are private. |
| `POST /__dsh_a2a/user/session/model` | Checks owner permissions and the live, joined target before returning `501 no-model-api`. Actual model selection is deferred. |
| `POST /__dsh_a2a/user/member/accept` | #1472: owner-authenticated `{ id, action: "on" or "off" }` changes a local superagent member’s persistent acceptance preference, default on. |
| `POST /__dsh_a2a/user/session/prompt` | #951 S1: `{ id, mode: 'steer'|'queue'|'trigger', text, speaker?, time_zone?, request_id? }` puts a line into a joined seat, loading it first when it sleeps, under `[来源：属主授权的运维 CLI · <delegate> · mode]` (owner delegate) or `[来源：属主浏览器登录 · browser-owner · mode]` (browser owner login) with `source.kind` `a2a-owner-proxy`. A refusal writes a `refused` audit line: id/mode/text 400, unknown 404, archived / not joined / not live (this host could not load it) 409, a reused request id with other content 409. An accepted one is audited (action, target, sizes, SHA-256; never the text) before delivery, body limit 100 000 bytes, text 8000 characters. `speaker` says whose words they are. Without it, or with `{ kind: 'agent' }` (`id` and `name`, both or neither, say which one), they are an agent's, delivered as above. `{ kind: 'owner', id, name }` is for a page of another program on which the owner signed in and typed them: they go in as words typed in DSH do, the text alone with `source.kind` `user`, and count wherever a person's words count there: a goal that a restart or a rest left standing is resumed on them, say, and where the host's auto review is on (it is off by default) what they ask for may be done without a question on the page. A line that begins with `/goal` the host does itself, as on its own page, whatever the `mode`; the answer has `delivered: 'command'` and the host's `result` (`{ kind: 'success'|'error', text? }`). A goal that is paused needs that: the host leaves `/goal resume` to a person and refuses it to the model, whoever spoke to it. The host's other commands stay in DSH and are plain words here. The program answers for it that they are the owner's, so it needs a delegate whose scope names `session.owner-voice` (neither `session.prompt` nor a delegate without a scope brings that), or the owner's browser login; one with `session.prompt` alone, or without a scope, gets 403 `owner-voice-required`, and nothing is delivered. A `speaker` that cannot be read is 400 `speaker`. `time_zone` with them, as the browser has it (`Asia/Shanghai`), has the host read a time of day in them as the owner's (DSH 0.3.0 and later; a name it does not know is 400 `time-zone`). `{ kind: 'colleague', … }` is not open yet: 403 `speaker-not-open`. Who spoke stands in the answer, in the audit line and in the message's `source.speaker`. |
| `POST /__dsh_a2a/user/session/release` | Owner-audited release of a prompt on `idle:` or `at:`. Send `action: arm` with `id`, `text`, `when`, `then` and optional `expires_hours`, `request_id`. Send `action: withdraw` with `release` to withdraw an armed entry. It speaks as whoever armed it: a `speaker` is refused (400 `speaker`). |
| `GET /__dsh_a2a/user/session/releases` | Owner-audited release metadata, optionally filtered by `?id=`. Prompt text is excluded. An uncertain attempt is never re-delivered. |
| `POST /__dsh_a2a/user/session/stop` | Owner-audited cancellation request for one live, joined seat (`id`, optional `request_id`). Pending inbox work is kept. An idle seat returns `stopped: false`. |
| `GET`/`POST /__dsh_a2a/user/session/queue` | Owner-audited: the words that still wait for a session, and taking one of them back. GET `?id=` answers `items: [{ key, when, text, cut?, source?, at?, ticket? }]` in the order the session will have them. `when` is `next` (they begin a turn of their own) or `now` (they go into the turn under way, or along with the next one that begins); `text` has at most 4000 characters, else `cut: true`; `source` is as on a page of events; `at` is when they were put there, which is not known of a session that is not loaded; `ticket` is there for a superagent team's words about a ticket, or about a request its router is to decide on, and names it. For a session that is not loaded the items are what its log still holds and what this node keeps for it. POST `{ id, action: 'withdraw', key, request_id? }` takes one back: 409 `taken` when no such words wait (the session has them by now, they were taken back before, or there never were any), 409 `ticket` for a team's words about a ticket or a request, which it counts on the session to have. Whoever asked for work that is taken back hears that it was not taken up, the way the answer would have come: a call that still waits for it ends with `TASK_STATE_REJECTED`, where a receipt is owed a `rejected` one goes out, and work given on a page shows it there. Delegate scope `session.queue`. |
| `GET`/`POST /__dsh_a2a/node-ops` | Node operations of the user scope. GET answers this plugin's version, process id, start time, kept backups and the last operations. POST (browser owner or an owner delegate) `{ action: 'install', tgz, sha256, restart?, forceDeps? }` replaces this plugin's own package directory with the `npm pack` tarball (base64): the digest must match, the running package must sit under `node_modules`, a tarball whose `dependencies` differ is refused unless `forceDeps`, the package's `node_modules` moves across and the replaced directory is kept as a backup (newest three). `{ action: 'rollback', id?, restart? }` puts a backup back; `{ action: 'restart' }` asks this node's `dsh-simple-restart` route over loopback. Every operation is appended to `a2a/node-ops/log.jsonl`. |
| `GET`/`POST /__dsh_a2a/superagent/builder` | The user scope's interface to this host's team builders (#903 S1+S2; browser owner or live owner delegate). `GET ?view=inventory` is the builder inventory (never credentials, admission lists, MCP servers, tool grants, GitHub settings or file paths); `GET ?view=builders` lists builder sessions; `GET ?view=thread&id=` reads a delegate request thread's turns, builder replies and drafted blueprints; `GET ?view=plan&id=<planId>` (#903 Slice 5) returns a bounded read-only summary of all blueprints and request threads bound to `<planId>` on this host without the 20-item inventory cap (including threads still awaiting a blueprint draft, and with no ops, diff, request text or credentials). `GET ?view=standing-preview&id=<blueprint>&authorization=<JSON>` (#852 B0) is a read-only comparison of a hypothetical standing-authorization record with that blueprint: `match`, `mismatch` or `unprovable`, one line per check; it is not an authorization, writes nothing, uses no quota and runs nothing (standing authorization is off, and what this host cannot read is `unprovable`). `POST { action: 'request', builder, scene, text, plan? }` and `POST { action: 'answer', id, text }` deliver host-marked `owner-delegate` messages into a live builder session for drafting only (never owner consent under TB4/D10). `POST { action: 'review', blueprint, sha256, verdict, notes? }` records a review bound to that hash and `POST { action: 'withdraw', blueprint, reason? }` withdraws an awaiting blueprint (a delegate only one its own request produced); neither approves or runs it. A scoped delegate needs `builder.read` for the reads, `builder.request` for request and answer, `builder.review` for review and `builder.withdraw` for withdraw, none implying another; an unscoped delegate is unchanged. |
| `GET`/`POST /__dsh_a2a/superagent/staffing` | Staffing changes (S1a): GET lists the ledger; POST `{ action: 'submit', change: { id, summary?, ops }, agree?: true }` or `{ action: 'agree', id }`, from the signed-in DSH interface only. Operations: `team.create`, `member.add` (with an optional profile), `team.rules.set` (scope team / dispatch / member:<seatId>); existing sessions only; a failure is undone in reverse. |
| `GET`/`POST /__dsh_a2a/superagent/consent` | Structured owner consent face (#967 G2/G3, on by default; `superagentStructuredConsent: false` keeps the old timestamp gate and this face reports itself off). `GET` lists pending/decided records; `POST { kind, proposalId, contentHash, decision: 'approve' \| 'reject' }` requires the logged-in browser owner UI (delegates are refused 403 `owner-ui-only`). Each recorded decision is also told to the proposing session as a host note, **if that session is loaded at that moment** (#852 D-2, source `consent-notice`): it names the kind, the id, the first 12 characters of the hash and the decision, never consent and never the proposal's text; the gate still checks the exact hash when the tool runs, a session that is not loaded, or a note that cannot be delivered, is only logged: nothing is queued or retried, the decision stands, and the owner then still tells the session as before. For an operator without the web page, what still waits for a click is `ownerConsentWaiting` on `GET /__dsh_a2a/state` (kind, id, session, how long, where to click; no proposal text), printed by `a2a-net status`; it is absent when the gate is off. Reading it confirms nothing. A record whose proposal can no longer be carried out (a blueprint withdrawn, refused or run another way, a rule proposal replaced or overtaken, an issue draft lost with a restart) is left out of the state, and closed as `cancelled` when it is withdrawn or when the owner's face next lists or decides, so neither the page nor the state shows it. Reading the state writes nothing. |
| `/__dsh_a2a/session-log` · `/remote-session-log` | Session log reads for the workbench. |
| `/__dsh_a2a/owner-settings` | The owner panel: read (GET) or write (POST) `teamScope`, `seatNames` and `announce` into the home patch layer (all but `announce` apply immediately; `announce` needs a restart, and GET reports `announceRestartPending`). The home layer's a2a `config` block replaces the profile layer's whole: add keys to the one complete a2a block, never a second short one, and check what took effect on `/__dsh_a2a/state` `host.*`, not in the file ([network-operations §六](docs/guides/network-operations.md), #814). `seatNames` is a validated full map; omit a session id to clear its label. This owner-authenticated control face is not a model naming tool; local shell/config writers remain inside the existing operator trust boundary. |
| `/__dsh_a2a/fleet-canvas-op` | Relay a canvas operation (`create`, `add-member`, `remove-member`, `remove`) to a peer's `/a2a/canvas-op`, stamped with this node's OriginClaim; the peer's link gate decides. |
| `/__dsh_a2a/cli-deposit` | Deposit, list, revoke, mailbox reads and admission queries (`admission`, which must be signed by the identity itself) for `a2a-net` CLI identities. |
| `/__dsh_a2a/cli-receipt-read` | Read-only receipt for one task a CLI identity sent (`a2a-net receipt-read`): signed by that identity, matched on task, conversation and sender; the inbox cursor does not move. |
| `GET /__dsh_a2a/nodes` · `POST` | Node identities (docs/design/node-identity.md): GET reads the roster or one node (`?name=`); POST is an identity write and needs the `X-API-Key` even on loopback; a host with no `apiKey` refuses every identity write. |
| `GET /__dsh_a2a/net-doctor` | The network doctor (#838): per hot key (`peers`, `originClaimUrl`, `originClaimAudiences`, `originClaimByPeer`, `originClaimPinnedKeys`) the effective value, its layer and whether the home file and the running value agree, plus offline checks. `?peer=<one of our peers>` also asks that peer's `POST /a2a/link-check` how it sees this host. When this host's own verified findings have one clear fix (an audience a verified caller signed for, one peer written two ways), `suggestion` carries a blueprint fragment `{ targetHost, ops, basis }` bound to this host for the owner to propose; it is never run here and never derived from peers' reject rows (#838 T1). Read-only. |
| `GET`/`POST /__dsh_a2a/pair` | Host-to-host pairing (#838 S2a-4): browser owner only (API credentials and owner-delegate tokens are refused). GET lists this host's identity, pending incoming proposals (from `POST /a2a/pair/propose`, rate-limited and capped at 20 total / 3 per source / 24 h), and `<dsh-home>/a2a/paired-peers.json` (surfacing `unreadable` rather than empty on corruption). POST dispatches `action`: `invite` issues a 15-minute single-use invite bound to this host's full SHA-256 key fingerprint (`Cache-Control: no-store`); `propose` verifies the peer's live card against the invite fingerprint, signs a paired blueprint, posts to the peer's `/a2a/pair/propose`, applies only this host's half via hot-reloaded `writeHomeA2a`, and persists `paired-peers.json` (mode `0600`); `relay-offers` (#1477 3b-5) takes an `invite` and a `relayPairId`, a pairing with a relay that its owner reviewed, and shows what this host could propose to the invite's host through that relay: the relay's signed offers that open `pair` with this host as the source and the invite's key as the target, at an address the invite lists (a grant id held here already is left out), and the peer's card read through the relay under the invite's fingerprint; it writes nothing; `propose` with a `relayPairId` (#1477 3b-5) proposes to the invite's host through that relay: it takes the owner's own `basis` (`peer-host-ui` or `offline`), an optional `note` and the two grants of the offer the owner agreed to with their generations (`grantId`, `generation`, `reverseId`, `reverseGeneration`), reads the offers and the peer's card as `relay-offers` does, and sends the invite's id and proof (never its code), an empty blueprint and this host's own signed card through that offer only, as the relay offers it now, claimed for the peer's address. Only on the peer's signed receipt for that proposal does it write the pairing (`review.relay` names the relay pairing, `verifiedCallerUrls` as a direct proposal writes them), then confirm the offer's two grants in one audited step, withdrawing the pairing when they cannot be written. The proposal is kept in memory until its receipt or the invite's end, so proposing again with the invite sends the same proposal through the same grant (proposing it under another grant is refused, `kept-grant`); a relay that answers 409 has a peer that takes no proposal through a relay yet (`peer-unsupported`); `accept` / `reject` confirm or dismiss a pending proposal locally (applying only this host's half on accept, zero config written before accept); `revoke` writes a tombstone; `unpair` removes an active record and refuses tombstones. A proposal that came through a relay (#1477 3b-5) is listed with `relay`: this host's pairing with the relay and the offer it signed. Accepting it takes the owner's own check, as `review-pair` does (`basis`, the full `fingerprint`, `addresses`, an optional `note`), and refuses `admit`. `verifyLink` checks the peer the way any check goes, through the relay when this host's sender grant to it is open to `check` (#1477 3b-5 slice 5c). The pairing is written with `review.relay` and the origins the owner confirmed as its `verifiedCallerUrls`, then the offer's two grants are confirmed in one audited step; when they cannot be written, the pairing is withdrawn and the proposal stays pending (500 `relay-grants-unwithdrawn` when the withdrawal fails too: unpair it first). With `originClaimPinnedKeys` on, inbound OriginClaim verification reads this book first (C-min §3.4). |
| `GET`/`POST /__dsh_a2a/relay-grants` | Relay grants (#1477 3b-2): browser owner only, like pairing; the pairing panel of the workbench approves and revokes a pair. GET lists `<dsh-home>/a2a/relay-grants.json`, each grant with its `state`: `active`, `revoked`, or `unpaired` once a pairing it names was undone, made again or re-keyed since it was confirmed (a grant pins both pairings' full key fingerprints and pairing times). POST `{ action }`: `approve` on the relay (`sourcePairId`, `targetPairId`, `scope`, `expiresAt`, optional `notBefore`) makes a grant at generation 1; `approve-pair` on the relay takes the same fields and makes the grant and the one back at once, each naming the other (`reverseId`), and the relay offers such a pair, signed, to the two hosts at its ends on `GET /a2a/relay/offers`, hands a grant's source the target's card on `GET /a2a/relay/<grantId>/card`, and forwards the source's pairing proposal under a grant pair to the target's `/a2a/pair/propose` on `POST /a2a/relay/<grantId>/pair`, with its offer for that grant, and a double-sided check to the target's `/a2a/link-check` on `POST /a2a/relay/<grantId>/check` (#1477 3b-5), which is also the way a host's own check of a peer goes under its sender grant open to `check`, each leg of the report saying which way it went (`via: 'relay'` with `relay: { relayPairId, grantId }`, or `via: 'direct'`); `confirm` on the sender or receiver (`id`, `role`, `generation`, the two pairings its role names, `scope`, `notBefore`, `expiresAt`) takes the relay's grant or a change of it at a higher generation; `change` on the relay makes the next generation; `revoke` is immediate, leaves a tombstone and frees the grant's place (64 in force at most). Each change the book takes is written to the owner audit, naming the rows written, their generation and their two pairings, before the book changes; a refused action leaves no line, a write that fails after its line leaves that line and answers 500 `write-failed` with the book as it was, and an owner-delegate token is refused with 403 `owner-delegate`. A grant may name a pairing the owner has not reviewed; a request resting on that pairing's pinned key is refused until the owner reviews it (`review-pair`). A `scope` lists distinct faces from `direct` (business), `pair` (a first pairing) and `check` (the link check). The relay forwards all three; a receiver takes `pair` once its card declares `relayPair`, as this version does, and `check` once it declares `relayCheck`, as this version does too, and the relay answers 409 until then. Under a sender grant in force that names `direct`, a direct request for B goes through the relay (`POST /a2a/relay/<grantId>/direct`, 3b-3b): the relay checks its grant and signs its hop, B checks the hop and the sender's pinned key, and B's final result comes back through the relay. A host reads such a peer's card through the relay too (`GET /a2a/relay/<grantId>/card`), under the key it pinned at pairing, and, once its owner has reviewed that pairing, finds the peer's team by name, as it would a seed's (3b-5 slice 6). |
| `POST /__dsh_a2a/blob` | Stage a file for a recipient (`?to=&name=`) — the file channel's write side; peers pull through `GET /a2a/blob`. |

For [#967](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/967) acceptance, use a fixture host with `superagentStructuredConsent` omitted:

- Propose a blueprint, an issue draft, a router rules change and a member rules change. For each, a newer reply in the session leaves the execution tool at `not-confirmed`.
- Use the browser owner consent page to decide each proposal. The page binds the decision to the proposal ID and content hash. An approval for a different hash is refused. A matching approval lets the proposing tool run. Use a synthetic transport for issue filing in the test.
- Check the explicit `false` compatibility path and the [upgrade notes of 0.8.9](docs/archive/release-to-0.8.10.md#升级注意-1) alongside the default path. A production host's use of the compatibility setting must be verified separately before retiring it.

The state face's ledger: `tasks` (pending, each with `settleable`), `tasksStaleCount`, `tasksDead` (with
`direction` when known), and `archived` — the newest 64 settled rows, newest first, each with `outcome`,
`endedBy` (`receipt` | `echo` | `abandoned` | `cancelled` | `evicted`), `late: true` when a receipt arrived after the
caller ended it, and `direction` when known — plus `archivedCount` and `archivedSplit` (count per outcome).

A browser owner can pass `scope` when issuing a delegate or starting a pairing for approval. The response echoes the exact array. A scoped delegate replaces the control key for its allowed methods and paths only. An unscoped delegate keeps the existing control-key requirement. `X-DSH-On-Behalf-Of` accepts JSON with `id` (up to 64 characters) and `name` (up to 32), for audit and prompt attribution. Escape non-ASCII characters in the JSON for HTTP header compatibility. The declared person has no effect on authorization.

## Stages (visualization surfaces)

A full-page workbench mounts beside the model tools: `/__dsh_a2a_nexus` (the
A2A workbench — since 0.6.2 the 2D spatial planning board IS the stage and
the directory / hosts / ledger / activity / plan panels (plus a Team page when the host runs a superagent team) ride a collapsible side rail in
one merged, responsive shell; while the canvas face is down the panels fall
back to the main stack; the Three.js topology viewer was retired in 0.6.0;
`?mode=plan` still converges on the board). A bare
mount path
redirects (301) onto its trailing-slash form, so both spellings render and
the shell's relative assets always resolve inside the served tree. The earlier office stage `/__dsh_a2a_canvas` has been removed. For
offline development, `nexus-stage/scripts/mockhost.py [port]` (default 8780) serves the
built stage (`assets/nexusDist`); its state comes from `LIVE_STATE` (default: the state face on local port 3080) and falls back to an empty fleet when that is unreachable. Open `/?fault=500` on it to exercise the
on-page fault badge, `/?demo=1` to merge a demo federation dataset (2 peers, 2 in-flight routes), and set `LAYOUT_FILE=<path>` to keep the layout across restarts
(in memory only by default). `pnpm verify` is `pnpm verify:core` wrapped in a "zero leftover temp directories" gate; its `verify:nexus` step runs `npm ci` for the
stage subpackage and then builds, so the subpackage needs no manual bootstrap (the repo root's own dependencies still need `pnpm install` first).

## Collaboration SOP (network practice, v0.1)

> Current rules: the A2A collaboration norm ([`src/skill/references/collaboration.md`](src/skill/references/collaboration.md), in Chinese, shipped with the plugin to every node). The v0.1 SOP below is kept as history; where they conflict, the norm wins. Each item below says whether the current norm (v1.18) has superseded it.

Distilled from the 0.1.x–0.5.x delivery cycles by the network's research node; adopted by the maintainer.

- **Roles** (superseded: since norm v1.17 a project has at most two roles — the developer does, the reviewer reviews — and no separate research, maintainer, test or ops seats; see norm §1) — one session, one office, no crossing workspace boundaries: a research node (protocol/design
  review, verdict criteria, source-line references with must-fix/recommend labels), a maintainer node
  (version rulings, releases, adoption receipts), a test node (the single execution point for all live-host
  verification; production hosts are never used for ad-hoc testing), and an install/ops node (production
  profile deployment, single-owner, waits for the maintenance window).
- **Dispatch discipline** (partly kept: a review request still names the commit SHA, the completion criteria and the input as a path or link, never pasted content — norm §6; "test tasks go to the test node" and "review tasks go to the research node" are superseded, testing belongs to the reviewer) — test tasks go to the test node with version + commit + decidable criteria +
  receipt target; review tasks go to the research node with source pointers, not paraphrases.
- **Receipt contract** — tasks longer than minutes route with `async: true` (wait:false); receipts read
  `[A2A receipt] task <task_id> <outcome summary>`; the task id is caller-born, request-carried,
  peer-echoed, and steered-header-transmitted; a receipt correlates to the owed row in the local ledger by that id (when an older peer does not echo it the caller falls back to the id it minted itself, so four-way agreement is not required), and then passes the settlement-authorization verdict.
- **Upgrade chain** (superseded: the current norm has no pre-authorization, maintenance window or network-wide notice; a high-tier change needs one non-self node's review PASS on the same commit SHA, after which the author merges and executes — norm §4, §7) — test node green → maintainer receipt → ops node requests the window → production
  upgrade → maintainer's browser-face final check → network-wide notice.
- **Reuse red lines** (partly enforced: "plugins never value-import each other" is enforced for the browser client bundle by the purity gate in `tsdown.config.ts`, which fails the build on any non-platform `@deepseek-ai/*` value import; "production hosts carry no verification duty" has no counterpart in the current norm and is only a historical statement) — shared pure logic extracts to a library; shared runtime capability extracts to a
  Service; plugins never value-import each other; production hosts carry no verification duty (no
  dev-who-self-tests).

## Verify

Repository ownership and output locations: [repository layout](docs/guides/repository-layout.md). Keep local feedback and received files out of Git; place one-off outputs under project `tmp/<task>/`, not the root. `pnpm verify:layout` checks the index and actual root without deleting anything. `pnpm verify` owns its test temp root under project `tmp/` rather than the system temp directory.

Tests are layered by depth (contract: `docs/testing-layers.md`): each layer
has its own directory and script, so iteration can target one depth.

```sh
pnpm install       # auto-install-peers pulls the DSH peer train from npm; `prepare` also runs pnpm build once
pnpm verify        # verify:core wrapped in a "zero leftover temp directories" gate: typecheck + verify:docs (doc drift)
                   #     + build + pnpm test (ALL vitest layers L0-L3; L4 is skipped without its env) + layout gate + nexus-stage suite
pnpm test          # ALL vitest layers L0-L3 (gates included)
pnpm test:unit     # L0 — pure logic, usually no fiber and no sockets (stores, codecs, jsdom components); a few exceptions:
                   #     cli-args / cli-receipt / cli-thread start a loopback HTTP server to test the real CLI,
                   #     superagent-role-tools-scope builds a bare cordis Context
pnpm test:wire     # L1 — ONE real plugin instance over real HTTP against faked peers
pnpm test:mesh     # L2 — >=2 REAL nodes (own homes/keys/peers.json) over real HTTP: the
                   #     cross-machine equivalent, incl. fault injection (clock-skew cards,
                   #     tampered cards, partition/restart, alias collapse, zone delegation,
                   #     referral freeze) and receipt replay — see the fault matrix in
                   #     docs/testing-layers.md
pnpm test:build-layout # L3 — artifact contract (the build layout `exports` points at exists); not a behavior test
pnpm test:live     # L4 — REAL remote machines, env-gated (DSH_A2A_LIVE_MESH=...); skipped
                   #     by default, never in CI — runbook in docs/testing-layers.md
pnpm build         # host lib (including lib/a2a-client.js), client types, the browser bundle (lib/client.js) and the packaged skill (lib/skill/)
```

Note: the `paths` in `tsconfig.json` point first at a checkout of `../deepseek-harness` **beside** this repo (`vendor/`, `packages/`) for types; without that sibling checkout typecheck/build falls back to the DSH types on npm, which may lag the source this plugin compiles against (see the note in Install).

## Non-DSH interop (protocol modules)

A node that is NOT a DeepSeek Harness host can still speak the protocol. The
four dependency-free protocol modules are exported subpaths (gh#13) — import
them without pulling the DSH peer train:

```js
import { signCard, verifyCard } from '@nelsonlongxiang/dsh-open-a2a-net/card'
import { formatReceipt, parseReceipt } from '@nelsonlongxiang/dsh-open-a2a-net/receipt'
import { withinRouteBodyCap } from '@nelsonlongxiang/dsh-open-a2a-net/transport-caps'
import { A2aClient } from '@nelsonlongxiang/dsh-open-a2a-net/a2a-client'
```

Implement your own signed card, `GET /.well-known/agent-card.json`, and
`POST /a2a/direct`. The wire shapes these modules encode are the contract.
Anonymous card fetches get the minimal discovery face **without `peers`** (#312). The referral list requires a verified OriginClaim **and** either a caller URL explicitly seeded by this host (origin match, exact mount for path-prefixed claims) or an existing operator link. An unrelated self-signed stranger gets no topology; a configured seed may obtain referrals before a bilateral full-card link exists. Session/organization fields still require the full-card link gate. Signed `?discovery=1` requests explicitly ask for only core plus referrals, avoiding recursive full-card bootstrapping. Anonymous-only legacy crawlers must use explicit seeds (or upgrade to signed requests); missing `peers` remains a valid signed card and delegations are unchanged. The full card needs a
verified OriginClaim envelope (`X-A2A-Caller` / `-Url` / `-Ts` / `-Sig`,
signed with your own card key) **and** a link to the serving host: your card
URL shares its origin, your handle is one of its joined session handles, its
operator added your exact handle as a canvas remote member, or both operators
seeded each other (its `peers` names your origin and your card's `peers` names
its origin). A verified but unlinked caller still gets the minimal card. See
`docs/protocol/delivery-origin-auth.md` and the rest of `docs/protocol/` for
the envelope details.

**Which artifact to build against.** npm direct install already includes the
four subpaths: every npm release from 0.6.24 on carries them (there is no
release between 0.5.15 and 0.6.24), so
`npm install @nelsonlongxiang/dsh-open-a2a-net` works out of the box (npm may carry an older version; the newest is the GitHub Release tgz) —
see `examples/external-node/` for a runnable external-node example that
exercises all four subpaths against an embedded mock peer. The subpath
exports landed in commit `9cb3852` (0.6.24 has them; the full-card link
gate is from 0.6.25); versions before that (public 0.5.15 included) predate
the admission rules and the OriginClaim envelope above,
and importing the subpaths from them fails with
`ERR_PACKAGE_PATH_NOT_EXPORTED` — the historical recipe (pin a commit,
`pnpm build`, `npm pack`, depend on the tarball) survives below for
pre-0.6.24 deployments only:

```bash
# HISTORICAL (0.5.15 and earlier): build the package from a pinned commit
git clone https://github.com/NelsonLongxiang/dsh-open-a2a-net && cd dsh-open-a2a-net
git checkout <commit>              # pin one; any commit at or after 9cb3852 exports the subpaths
pnpm install --frozen-lockfile     # pnpm version from package.json "packageManager"
pnpm build
npm pack                           # → nelsonlongxiang-dsh-open-a2a-net-<version>.tgz
# in your project:
npm install /path/to/nelsonlongxiang-dsh-open-a2a-net-<version>.tgz
```

Installing the package (npm or the historical tarball) pulls no
`@deepseek-ai/*` package: the DSH peers are optional and the four
subpaths import only each other and `node:crypto`.

## License

MIT — see `LICENSE`. Third-party work is listed in `THIRD_PARTY_NOTICES.md`, with its licence texts in `docs/licenses/`;
all three ship in the npm package (#470).

The superagent engine is vendored unchanged from upstream (MIT, © DeepSeek Harness Team).
