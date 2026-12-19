# Team Watch (`a2a-net user watch`)

`a2a-net user watch` is a read-only CLI stream that observes a superagent team's idle findings and seat occupancy changes using the owner delegate already saved for `--home`.

```bash
a2a-net user watch --team <team-id> [--focus <regex>] [--interval 60] [--max-retries 3] [--json]
```

- **Read-only transport**: sends only `GET /__dsh_a2a/superagent?teamId=<id>&only=settings,executor,tickets,health,memberTools` with the saved owner delegate (`~/.a2a/owner-delegates.json`). It never creates or imports credentials, never follows redirects, and never calls a write route.
- **`--team` is required**: pass `--team ""` to select the primary team explicitly.
- **`--interval SECONDS`**: polling cadence from `1` to `86400` (default `60`).
- **`--focus REGEX`**: filters `IDLE` events by ticket title only. `FREE` and `BACK` events remain visible, and a filtered held ticket is never misreported as `FREE`.
- **`--max-retries N`**: consecutive transient read failures allowed before exiting (`0..100`, default `3`).
- **`--json`**: emits one JSON object per line (JSONL) instead of single-line text.

## Prerequisite: `settings.idleSweep`

`IDLE` events come strictly from the host's published `health` findings produced by the host `idleSweep` check (`selfCheckIdle` in `src/superagent/idle-watch.ts`). The CLI never invents its own idle heuristic from `idleAt` or report labels, and never enables `idleSweep` on its own.

`settings.idleSweep` defaults to **off** (omitted in team settings) until the owner enables it for that team. When `settings.idleSweep !== true`:

- The host emits no `IDLE` health findings.
- `user watch` emits **one** `NOTE` event on startup (and whenever the setting flips off) so the watcher does not look silently healthy:
  - Text: `NOTE idle-sweep-off <detail>`; JSON: `{"type":"NOTE","reason":"idle-sweep-off","detail":"..."}`. The detail says that the host publishes no `IDLE` findings and gives the command below.
- The owner turns it on with the existing settings action, which needs owner proof (a full owner delegate or the browser owner):

  ```bash
  a2a-net user api POST /__dsh_a2a/superagent --data '{"action":"settings","teamId":"<team-id>","settings":{"idleSweep":true}}'
  ```
- If the owner later enables `idleSweep` while `user watch` is running, `user watch` emits one `NOTE idle-sweep-on` event. Unchanged polls do not repeat `NOTE` events.

### On but unreadable

The sweep reads the self-check log of the prompt-templates plugin. When `settings.idleSweep` is on but the host cannot read it (the plugin is absent, its self-check is off, or every read fails), no `IDLE` finding can appear. The host says so in `executor.idleSweepReader` (`false`; the field is present only while the setting is on), and `user watch` emits one `NOTE idle-sweep-unreadable`, then `NOTE idle-sweep-on` when reading works again. A host that does not send the field gets no such note.

## Events & Thresholds

`user watch` emits on the first valid snapshot (for current `IDLE`/`FREE` seats and `NOTE idle-sweep-off` if applicable) and thereafter only on state transitions:

| Event | Text format | JSON fields | Meaning |
|---|---|---|---|
| `IDLE` | `IDLE <who> <title> <minutes\|-> <report>` | `type`, `member`, `name?`, `ticket`, `title`, `reason`, `minutes?`, `report?{state,summary}` | Host `idleSweep` reported one of the three canonical idle codes on an open ticket held by this member. |
| `FREE` | `FREE <who>` | `type`, `member`, `name?` | Local non-observer, non-router member holds no open ticket binding in this snapshot (does not prove liveness or permission to take over). |
| `BACK` | `BACK <who>` | `type`, `member`, `name?` | Previously observed `IDLE` or `FREE` member now holds an open ticket with no active `IDLE` finding (not a dispatch receipt). |
| `NOTE` | `NOTE <reason> <detail>` | `type`, `reason` (`idle-sweep-off` \| `idle-sweep-on` \| `idle-sweep-unreadable`), `detail` | Visibility notice for `settings.idleSweep`: off, on, or on without readable self-check records. |

### Canonical `IDLE` reasons (host `idleSweep`)

The CLI consumes only these host-published `health[].code` values (`QUIET_MINUTES = 60` on the host):

1. `session-no-selfcheck`: the assignment has no self-check row after 60 minutes.
2. `session-orphan-stop`: the latest concluded/orphan self-check row for the assignment is `orphan`.
3. `session-wait-overdue`: the latest concluded self-check row is `waiting` and `now > deadline`.

### Deduplication rules

- Minutes increasing alone never repeats an `IDLE` event.
- A changed assignment report summary or state emits an updated `IDLE` event. A replacement assignment on the same ticket emits its own `IDLE` when the host reports it, even when the displayed fields match.
- Removed members disappear without emitting a fake `BACK`.

## Transient Failure Retry & Exit Codes

Transient read failures — HTTP `5xx`, `408`, `429`, network errors, per-request 30 s timeouts, or incomplete/malformed team snapshots — are retried with exponential backoff (`$A2A_RETRY_BASE_MS`, default `1000` ms: `1s, 2s, 4s, ...`, capped at `30s`) up to `--max-retries` consecutive failures:

- **State is preserved across failed polls**: failed reads never emit fake `BACK` or `FREE`, never trigger spurious `NOTE` events, and recovery never duplicates already-emitted `IDLE`/`FREE` events.
- **Exhausted retries**: once consecutive failures exceed `--max-retries`, `user watch` exits `1` with a sanitized reason on stderr (never printing private response bodies or credentials). Set `--max-retries 0` to exit on the first transient failure.
- **Non-retryable refusals**: HTTP `401`, `403`, other `4xx` client errors, and HTTP redirects fail immediately (exit `1`) without retrying.
- **Graceful shutdown**: `SIGINT` or `SIGTERM` cancels the polling timer, any retry backoff, and any in-flight request, exiting `0`.
- **Usage errors**: missing `--team`, bad `--interval`, bad `--max-retries`, or invalid `--focus` regex exit `2` before any network request.

## Monitor & `--hook` Integration

`user watch` is a **long-running line-oriented stream**, suited for a background supervisor or Monitor tool (for example, Claude Code's Monitor) rather than a short-lived turn hook:

```bash
# Stream JSON events into a Monitor / supervisor process
a2a-net user watch --team my-team --interval 60 --max-retries 5 --json
```

Compare with `a2a-net inbox --hook` (which is a short-lived per-turn hook that polls once and exits `0` immediately):

- Do **not** invoke `user watch` directly as a synchronous `UserPromptSubmit` or `PostToolUse` hook — it stays alive until signaled or until retries are exhausted.
- To bridge `user watch` into a session workflow, run it under a Monitor or background wrapper that consumes each stdout line as an event (and restarts only after inspecting non-zero exit reasons, avoiding blind restarts on `401`/`403` auth errors).
