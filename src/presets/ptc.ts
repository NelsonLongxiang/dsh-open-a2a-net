/** Required PTC for the general preset; reuse the optional team adapter behind a fail-closed selection. */
import type { Context } from '@deepseek-ai/cordis'
import { apply as activatePtc, ptcProvider } from '../superagent/ptc.ts'

export const name = 'a2a-net-ptc'
export const inject = ['tools', 'systemPrompt', 'loader']

/** Missing/denied/late PTC must never expose an inherited native executor. */
export async function apply(ctx: Context): Promise<void> {
  const tools = ctx.get('tools') as unknown as {
    setExecutor?: (executor: { describe(): never; execute(): Promise<never> }) => () => void
    setRoot?: (registry: { register(): never; include(): () => void; get(): undefined; getAll(): readonly never[] }) => () => void
  } | undefined
  if (ptcProvider(tools) === undefined) throw Error('a2a-net-ptc requires the scoped tool executor API or root registry API')
  const unavailable = () => Error('a2a-net-ptc: compatible PTC executor/runtime unavailable; native fallback is disabled')
  const release = typeof tools?.setRoot === 'function'
    ? tools.setRoot({
        register() { throw unavailable() },
        include() { return () => {} },
        get() { return undefined },
        getAll() { return [] },
      })
    : tools!.setExecutor!({
        describe() { throw unavailable() },
        async execute() { throw unavailable() },
      })
  // Both public selection APIs retain an unavailable scoped selection after unloading.
  // The root API probes getAll() when selecting, so its blocker offers an empty list.
  // The public disposer retains an unavailable selection in this scope. It masks native without
  // occupying the one active-provider slot, which the real executor may subsequently fill.
  release()
  // This established adapter owns profile preflight and compatible provider activation/replacement.
  // Its optional fallbacks leave our blocking selection in place, not the parent native provider.
  await activatePtc(ctx)
}
