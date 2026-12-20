/**
 * Optional code-mode entry for team presets. Host services, not a one-shot YAML condition, own activation.
 * This imports only the host's existing executor; it never supplies a runtime, installs a package or alters a role guard.
 */
import type { Context } from '@deepseek-ai/cordis'
import { sessionEventsView } from '../session-events.ts'

export const name = 'superagent-ptc'
export const inject = ['tools', 'systemPrompt', 'loader']
const EXECUTOR = '@deepseek-ai/dsh-tool-executor-ptc'
const REGISTRY = '@deepseek-ai/dsh-tool-registry-ptc'

/** Select by the host's actual scoped tool API. */
export function ptcProvider(tools: unknown): typeof EXECUTOR | typeof REGISTRY | undefined {
  const api = tools as { setExecutor?: unknown; setRoot?: unknown } | undefined
  if (typeof api?.setRoot === 'function') return REGISTRY
  if (typeof api?.setExecutor === 'function') return EXECUTOR
  return undefined
}

/**
 * Why this host's team presets get no code mode from this entry, or undefined when its tools offer a seam (#1529). Tools
 * with none of the three seams leave members on native tools: 0.8.10-hotfix.7 did that without a word on DSH 0.3.0-rc.3,
 * which had moved from `setExecutor` to `setRoot`. On old tools (`presentAs`, DSH 0.1.7 to 0.2.1) this entry selects
 * nothing either: members get the tools row's own `mode`, `native` unless the operator set `ptc`, and this check does not
 * report it. On DSH 0.2.1 the seat check reports such seats in one host row, `tools-row-mode` (`presentsByMode`); 0.1.7
 * has no preset inspection (`inspectCompositions`), so no seat is checked there (second review of #1532, N1).
 */
export function ptcGap(tools: unknown): 'no-scoped-api' | undefined {
  if (tools === null || typeof tools !== 'object') return undefined
  return ptcProvider(tools) === undefined && typeof (tools as { presentAs?: unknown }).presentAs !== 'function' ? 'no-scoped-api' : undefined
}

/**
 * The tool names the session's model saw on its latest request, read from the host's own fold of `request/header` events,
 * or undefined before its first request or on a host without that fold (#1529). This is what the acceptance after a host
 * switch checks: code mode shows `run_code`, native tools show `bash` or `pwsh`.
 */
export function requestToolNames(agent: unknown): readonly string[] | undefined {
  const session = (agent as { session?: { requestHeader?: () => { tools?: ReadonlyArray<{ name?: unknown }> } | undefined } } | undefined)?.session
  if (typeof session?.requestHeader !== 'function') return undefined
  try {
    const header = session.requestHeader()
    return header === undefined ? undefined : (header.tools ?? []).flatMap(tool => typeof tool?.name === 'string' ? [tool.name] : [])
  } catch { return undefined }
}

/**
 * Whether the host's tools present each scope by the `mode` field on the tools row (old tools, DSH 0.1.7 to 0.2.1:
 * `presentAs` and no seam). This entry selects no executor there, so a seat on native tools has that row's `mode`,
 * `native` by default, rather than a missing seam (#1529; review of #1532, S2).
 */
export function presentsByMode(tools: unknown): boolean {
  return ptcProvider(tools) === undefined && typeof (tools as { presentAs?: unknown } | undefined)?.presentAs === 'function'
}

/** What a seat's model saw on its latest request: the preset the seat ran then, and the tool names (#1529). */
export interface SeatRequest { readonly preset: string | undefined; readonly tools: readonly string[] }

/**
 * Each seat's latest request that this process built (#1529; review of #1532, B1 and S3). A restored session folds the
 * headers of its whole stored log, which a previous process wrote, so a header counts only from the session's current
 * lifecycle (`firstLifecycleSeq`; a fork's lifecycle starts after its inherited cut): a seat says nothing before its first
 * request since it was loaded, and nothing on a host whose sessions have no such offset. What a seat last showed is kept
 * while it is idle-released and from a wake to its first request, and dropped once it is neither loaded nor idle-released.
 */
export class SeatRequests {
  private readonly shown = new Map<string, SeatRequest>()
  private readonly built = new WeakSet<object>()

  /** `agent` is the seat's loaded agent or undefined, `idle` whether it is idle-released, `preset` the preset it runs now. */
  read(id: string, agent: unknown, idle: boolean, preset: string | undefined): SeatRequest | undefined {
    const session = (agent as { session?: unknown } | undefined)?.session
    if (typeof session !== 'object' || session === null) {
      if (!idle) this.shown.delete(id)
      return this.shown.get(id)
    }
    if (!this.built.has(session) && requestedThisLifecycle(session)) this.built.add(session)
    const tools = this.built.has(session) ? requestToolNames(agent) : undefined
    if (tools !== undefined) this.shown.set(id, { preset, tools })
    return this.shown.get(id)
  }
}

/** Whether a session has a `request/header` at or after its lifecycle's first offset: a zero-copy scan of that suffix. */
function requestedThisLifecycle(session: object): boolean {
  try {
    const floor = (session as { firstLifecycleSeq?: unknown }).firstLifecycleSeq
    if (typeof floor !== 'number' || !Number.isSafeInteger(floor) || floor < 0) return false
    const events = sessionEventsView<{ readonly type?: unknown } | undefined>(session as never)
    for (let i = floor; i < events.length; i += 1) if (events.at(i)?.type === 'request/header') return true
  } catch { /* a session whose log cannot be read says nothing */ }
  return false
}

/**
 * Apps already told their tools have no seam (#1529). The entry runs once per preset mount (member, member-work and
 * observer, and again when a preset registers anew), so the warning is keyed by the app: one line per app.
 */
const toldNoSeam = new WeakSet<object>()

/**
 * The app's root context. Cordis keys it by `Symbol.for('cordis.root')` from 4.2 (DSH after 0.2.2), where reading
 * `ctx.root` in a plugin's context throws `cannot get property "root" without inject`; older Cordis has only `ctx.root`.
 */
function appRoot(ctx: Context): object {
  const root = (ctx as unknown as Record<symbol, unknown>)[Symbol.for('cordis.root')]
  if (typeof root === 'object' && root !== null) return root
  try { return (ctx as unknown as { root: object }).root } catch { return ctx }
}

/**
 * The earlier service used the same name but has no retained-state/program-form contract. The program format is only
 * that contract's marker here: this plugin never interprets it, and the host's own PTC executor, which ships with the
 * runtime, renders instructions for it. So any non-empty format is accepted, not a fixed list that would silently send
 * members back to native tools whenever DSH adds one (DSH master added `scoped-repl` after 0.2.2-rc.5).
 */
export function compatiblePtcRuntime(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const runtime = value as Record<string, unknown>
  return ['typescript', 'python'].includes(String(runtime.language))
    && typeof runtime.programFormat === 'string' && runtime.programFormat !== ''
    && typeof runtime.retainsState === 'boolean'
    && typeof runtime.release === 'function'
    && typeof runtime.resolve === 'function'
    && typeof runtime.run === 'function'
}

/** Only the optional package itself being absent is compatibility fallback, not a broken dependency or import. */
function absentExecutor(error: unknown, provider: string): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND')
    && (error.message.startsWith(`Cannot find package '${provider}'`) || error.message.startsWith(`Cannot find module '${provider}'`))
}

/** Load in the preset scope; Cordis tears the selected executor down with its runtime and the preset. */
export async function apply(ctx: Context): Promise<void> {
  const tools = ctx.get('tools')
  const provider = ptcProvider(tools)
  // Old DSH tools have an integrated PTC seam, not the split executor API. Do not even import the new package there.
  if (provider === undefined) {
    // Tools with no seam at all drop the owner's code-mode default (2026-11-19); the team's health shows it too (#1529).
    const app = ptcGap(tools) === undefined ? undefined : appRoot(ctx)
    if (app !== undefined && !toldNoSeam.has(app)) {
      toldNoSeam.add(app)
      ctx.logger.warn('superagent: host tools offer no code-mode API (no setRoot, setExecutor or presentAs); team members use native tools, code mode is off')
    }
    return
  }
  const kind = provider === REGISTRY ? 'registry' : 'executor'
  let active = true
  ctx.effect(() => () => { active = false }, 'superagent: optional PTC lifetime')
  const loader = ctx.get('loader')!
  if (ctx.get('profileContext') !== undefined) {
    // Dynamically mounted plugins must pass the same DSH compatibility policy as ordinary preset rows.
    const boot = await loader.import('@deepseek-ai/dsh-app-boot') as {
      prepareProfileEntries?: (context: Context, rows: { name: string }[], base?: string) => { disabled?: unknown }[]
    }
    if (!active || ctx.fiber.uid === null) return
    if (typeof boot.prepareProfileEntries !== 'function') throw Error('superagent: host has no plugin compatibility preflight')
    const admitted = boot.prepareProfileEntries(ctx, [{ name: provider }], ctx.baseUrl ?? loader.ctx.baseUrl)
    if (admitted.length !== 1 || admitted[0]?.disabled === true) {
      ctx.logger.warn(`superagent: host compatibility policy denied the PTC ${kind}; optional PTC activation skipped`)
      return
    }
  }
  let executor: { apply?: unknown; inject?: unknown }
  try {
    executor = await loader.import(provider)
  } catch (error) {
    if (!absentExecutor(error, provider)) throw error
    ctx.logger.warn(`superagent: this host has no split PTC ${kind}; optional PTC activation skipped`)
    return
  }
  if (!active || ctx.fiber.uid === null) return
  if (typeof executor.apply !== 'function') throw Error(`superagent: incompatible split PTC ${kind} module`)
  if (provider === REGISTRY && ctx.get('ptcRuntime') === undefined) {
    ctx.logger.warn('superagent: PTC registry runtime unavailable; waiting for a compatible provider')
  }
  // Keep this row mounted even with no runtime. The child activates on a late provider without refreshing a preset row.
  await ctx.inject(['ptcRuntime'], async child => {
    const runtime = child.get('ptcRuntime')
    if (!compatiblePtcRuntime(runtime) || (provider === REGISTRY && (runtime as { language?: unknown }).language !== 'typescript')) {
      child.logger.warn('superagent: incompatible PTC runtime contract; optional PTC activation skipped')
      return
    }
    await child.plugin(executor as Parameters<Context['plugin']>[0])
  })
}
