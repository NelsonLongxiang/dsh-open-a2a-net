# Team code-mode activation and compatibility

Status: implemented (#748, the split executor of DSH 0.2.2); the registry of DSH 0.3.0 came with #1475 (#1450), and the `member-code-mode-off` rows with #1531, #1532 and #1538. It ships in the package since #1551, because the seat rows' texts cite it.

## Context

The owner chose code mode by default for members and observers on 2026-11-19. The original preset row used `disabled: !ctx.get('ptcRuntime')`. A Loader evaluates that condition while it creates the row; it does not import a skipped row when a provider appears later. The real preset registry then sees an enabled row with no fiber. Older tools also publish the same runtime service name but lack the split executor package/API. Neither problem changes the owner's default-mode decision.

## Decision

Both worker presets mount this package's `superagent-ptc` entry without a runtime-dependent YAML condition. Router and builder compositions remain unchanged.

- Require the existing tools, prompt and Loader services, and select the provider by the host's scoped tool API (#1450): tools with `setRoot` (DSH 0.3.0) take `@deepseek-ai/dsh-tool-registry-ptc`, tools with `setExecutor` (DSH 0.2.2) take `@deepseek-ai/dsh-tool-executor-ptc`. On old tools (`presentAs`, DSH 0.1.7 to 0.2.1) leave native execution alone without resolving either package.
- Tools with no code-mode API at all (no `setRoot`, `setExecutor` or the old tools' `presentAs`) leave members on native tools against the owner's default. The entry then warns once per app (it runs once per preset mount, so the warning is keyed by the app's root, read by Cordis 4.2's `Symbol.for('cordis.root')` where `ctx.root` throws), and the team's health reports `member-code-mode-off` until the host or this plugin changes (#1529). On old tools (`presentAs`, DSH 0.1.7 to 0.2.1) this entry selects nothing either: members get the tools row's own `mode`, `native` unless the operator set `ptc`, and this check raises nothing for it. On DSH 0.2.1 the seat check below reports such seats; 0.1.7 has no preset inspection (`inspectCompositions`), so no seat is checked there.
- Without that gap, the team's health also checks each local seat of the team this host is bound to whose preset carries code mode (member, member-work, observer). If the model's latest request had `bash` or `pwsh` and no `run_code`, it reports `member-code-mode-off` for that seat with the reason `native-tools`, whose cause is in the host log's `superagent:` warnings, listed below; on DSH 0.2.2 a mount that waits for its runtime logs none. On old tools the tools row's `mode` decides for every session on the host, so the host gets one row, `tools-row-mode`, naming its seats and keyed on its own (`member-code-mode-off:tools-row-mode`), apart from the gap above, whose cause and remedy differ. Its text leads with the move to DSH 0.2.2 or 0.3.0, where this entry gives code mode to the team presets alone: the tools row's `mode: ptc` is the default of every session, the router and builder included, and needs a PTC runtime to build their requests. It reads the host's own fold of `request/header` events, the same evidence #1529 took from the nodes, and counts a header only from the session's current lifecycle (`firstLifecycleSeq`): a seat says nothing before its first request since it was loaded, so after a restart nothing a previous process saw is reported. What a seat showed is kept while it is idle-released and from a wake to its first request. The row is narrower than #1529's acceptance: a request with both `run_code` and `bash` passes it.
- In a DSH profile, first apply the host's existing `prepareProfileEntries` compatibility preflight to the selected provider's row (the registry or the executor) with the same resolution base. A denial keeps native tools without importing it; an unavailable/broken preflight is a visible error, not permission to bypass it.
- Import only the selected module, through the host Loader. An absent optional package is a compatibility fallback with a warning; a broken module, missing transitive dependency or other import error remains an activation failure. There is no installation or alternative module search.
- Register a Cordis dependency on `ptcRuntime` inside the mounted entry. This child activates when a provider becomes ready, including after the preset was registered. With the registry and no provider yet, each mount warns `PTC registry runtime unavailable; waiting for a compatible provider` and stays mounted; the registry also needs the runtime's `language` to be `typescript`. With the executor (DSH 0.2.2) a mount waits for its runtime without a warning. Compatibility requires the supported language and program form, retained-state flag, and `release`/`resolve`/`run` methods, not just a truthy service name.
- Mount the selected provider in the same preset scope. Its shared tool pipeline and the existing role guard still decide every nested call. This entry grants no tools, adds no runtime and changes no host configuration.
- Read what a session can call from what the host hands to root registries, through one this plugin sets up in a scope no session runs in (`toolSourceOf`, #1450). On DSH 0.3.0 `ctx.tools` answers with what the model sees, which for a seat in code mode is `run_code` alone; role lists, the `extraTools` rows and the team-memory lines of a card need the tools behind it. A host without `setRoot` is asked as before.
- If the entry is disposed while importing, do not start a child after the import finishes. Cordis owns child disposal on provider/scope removal and reactivation on replacement.

The entry's `superagent:` warnings, by cause (`<kind>` is `registry` on DSH 0.3.0 and `executor` on DSH 0.2.2); in each case members keep native tools:

| Warning | Cause |
| --- | --- |
| `host compatibility policy denied the PTC <kind>; optional PTC activation skipped` | In a DSH profile, the compatibility preflight denied the selected provider's row. |
| `this host has no split PTC <kind>; optional PTC activation skipped` | The host installation has no package for the selected provider. |
| `PTC registry runtime unavailable; waiting for a compatible provider` | DSH 0.3.0 has no PTC runtime yet. The entry stays mounted and takes one once it is ready; DSH 0.2.2 waits the same way without a warning. |
| `incompatible PTC runtime contract; optional PTC activation skipped` | A PTC runtime is there but is not compatible (below); the registry also needs its `language` to be `typescript`. |

## Consequences and limits

A provider is compatible when it has a supported language, a non-empty program format, `retainsState`, `release`, `resolve` and `run`; the program format is not a fixed list, because the plugin never interprets it and the host's executor ships with its runtime (DSH master added `scoped-repl` after 0.2.2-rc.5). Before the first compatible provider, a valid preset retains its inherited native executor. Old tools, an incompatible provider and an absent optional executor do not claim code mode. The host deliberately leaves an unavailable scoped executor after an active provider disappears; that state is fail-closed, not permission to fall back to native calls. A compatible replacement may restore the same scope through the ordinary lifecycle.

The optional package is resolved on entry activation. Installing it later requires the normal authorized plugin/preset reload; this code does not watch the filesystem or install dependencies. Unsupported or broken modules are not hidden by fallback. Host compatibility policy and the one-executor-per-scope rule remain in force.

## Checks

Project tests cover legacy tools with the real legacy runtime definition, ready/absent/late providers, incompatible runtime shape, missing/broken imports, replacement, scope removal and disposal during import. Preset tests pin both worker rows, unchanged router/builder compositions and the generated patch.

The existing smoke entry accepts an optional PTC check after building the candidate:

```bash
node scripts/verify-agent-presets-runtime.mjs <installed-dsh-package.json> --ptc
```

It uses that explicitly supplied installation's real Loader, preset registry, tools and executor with scripted in-memory runtime bindings; it does not open a session, call a model, run arbitrary code in a subprocess sandbox, connect A2A, or activate this candidate in a live host. Run it inside the project's existing test-lifecycle entry. The checks and author tests do not substitute for non-author exact-SHA review, clean-install/package gates, formal release verification or operational acceptance.
