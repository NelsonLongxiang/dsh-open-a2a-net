# Membership: join, leave, teaming

## Joining

- GUI: the workbench board (`/__dsh_a2a_nexus/`): 建队 lists this host's
  sessions, those that are not loaded too, and lets in the ones that are ticked;
  the 节点 list has 入网 for those the board knows. 退网 is in the 节点 list, for a
  session that has a team in its card's right-click menu. The join writes the
  session into `a2a/joined.json` (node home) —
  this is the discovery + admission membership layer.
- API-created sessions do NOT materialize a consumable agent; open the
  session in the GUI once (a queued prompt is then consumed) or create the
  session through the GUI.

## Three session lists

They answer different questions; none stands in for another.

- `a2a/joined.json` (node home) — the **join intents** kept across restarts. Only leave removes one. It says nothing of
  whether a session is running or archived, and an archived session's intent stays.
- `GET /__dsh_a2a/state`, field `sessions` — the **board's join surface**: every running top-level session (`joined` says
  whether its node is mounted), and the joined sessions that are not running. Archived sessions are left out, and reading
  the state takes their nodes down. Canvas teams and their members are in `canvas`, not here.
- `GET /__dsh_a2a/user/sessions` (`a2a-net user sessions`) — the **owner's list**: every running or joined session with
  `joined`, `live` and `archived`, and the sessions of machines that run no DSH, as `a2a-net user report` there tells of them. Archived sessions are listed, so this is where to look when a session seems to be gone.

## Archived sessions

An archived session takes no turns, so nothing is handed to it (#1291). A route to it is refused with the remedy, a team
card or teammate message to it is not delivered, and `user session prompt` answers `409 archived`. Restore the session
from the workspace archive and send again: a running session is back on the network at the next delivery or state read.
A canvas membership the archive suspended stays suspended until the owner restores it on the planning board.

The host's own `session/prompt` is not this plugin's. For an archived session it answers `accepted`, writes the message
to the log, and the host then refuses the turn. Check `archived` in `user/sessions` first, or send with
`user session prompt`.

## Teaming

- A team is a canvas team (owner ruling 2026-11-18). There is no tool that
  joins or leaves one: the owner composes it on the workbench board, or the
  team builder (组队顾问) drafts a blueprint the owner agrees to.
- Roster teams are removed. `a2a/teams.json` and the `teamJoinAllowlist`
  config key are ignored; a host that still carries one gets a warning at
  boot. Put those sessions in one canvas team instead.
- Canvas teams (`<zone>/canvas/<name>`) are user-composed groups created in
  the planning view (建队) — any joined node can be a member; a node may sit
  in multiple teams.

## Admission (S3, default on)

- Outbound: a session with no declared team has no network
  (`teamScope`, default true; explicit false opens routing and information together).
- Inbound, same-zone caller (`<this zone>/<id8>`): `/a2a/direct` requires a
  SHARED team, judged at the TARGET level (F5, gh#26) — the caller's declared
  set (canvas memberships) must intersect the target session's own
  link set (its canvas teams); a host-level link alone does not
  open every session team. The process face (target = the bare zone) keeps
  the host-level exemption. Refusal text names declared vs target links.
- Inbound, foreign-zone caller: admitted only through a canvas remote member
  ref this host's operator added by hand (N3/N4); the caller's own card
  claims are self-description, not links.
- Inbound, free-form caller label: only this host's own node facts — a joined
  session id, a live node label, or a deposited CLI handle (see
  [cli.md](cli.md)).
- Anonymous deliveries (no `caller_session`) are refused outright.

## Information-plane scoping (S5, default on)

- The read-only fleet tools answer from the joined-team scope only
  (`teamScope`, default true; what this host's canvas teams name):
  `a2a_teams` lists `[this host]` rows plus peer rows in that scope (the
  `note` field explains it), `a2a_status` narrows peers/routes/activity
  to that scope (local traffic stays), `a2a_probe` sweeps serving peers
  and refuses a single URL whose card cannot prove service.
- `a2a_tasks` (this host's own dispatch ledger) stays unscoped — it is
  the receipt-reconciliation surface for this host's own dispatches.
- A host whose nodes declare no teams keeps host-internal facts only;
  explicit `teamScope: false` restores the open plane (routing too).

## Exposure tiers (#19)

- `a2a_exposure` sets a session's own tier: `linked` (the default floor) or
  `fleet` (a voluntary opt-up). There is no tier below linked in v1. **As it
  stands today the tier is only persisted (`a2a/exposure.json`) and shown in
  the state face — no card or directory code reads it** (owner ruling on
  #449, 2026-11-08: document it as it is), and "a group's visibility derives
  from its strictest member" is a written rule with no group-level API or
  enforcement point in v1.
- On the card face, member listings go to LINKED callers only (see
  [discovery.md](discovery.md)); the fleet tier is recorded but does not
  widen the card face.

## Leaving

- A canvas team member leaves when the owner removes it on the board (or
  through a builder blueprint); the network-level leave (退网) removes the
  session from discovery and the join gate grants. Rejoining later is cheap —
  there is no penalty for cycling membership around task boundaries.
