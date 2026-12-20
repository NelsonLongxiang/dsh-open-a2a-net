/**
 * Optional code-mode entry for team presets. Host services, not a one-shot YAML condition, own activation.
 * This imports only the host's existing executor; it never supplies a runtime, installs a package or alters a role guard.
 */
import type { Context } from '@deepseek-ai/cordis'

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
 * Why this host's team presets get no code mode from this entry, or undefined when its tools offer a seam (#1529). Old
 * tools present each scope by their own `mode` setting through `presentAs`, which the host decides. Tools with none of the
 * three seams leave members on native tools: 0.8.10-hotfix.7 did that without a word on DSH 0.3.0-rc.3, which had moved
 * from `setExecutor` to `setRoot`.
 */
export function ptcGap(tools: unknown): 'no-scoped-api' | undefined {
  if (tools === null || typeof tools !== 'object') return undefined
  return ptcProvider(tools) === undefined && typeof (tools as { presentAs?: unknown }).presentAs !== 'function' ? 'no-scoped-api' : undefined
}

/** Apps already told their tools have no seam: once per app, not once per member session that mounts a preset (#1529). */
const toldNoSeam = new WeakSet<object>()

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
    if (ptcGap(tools) !== undefined && !toldNoSeam.has(ctx.root)) {
      toldNoSeam.add(ctx.root)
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
