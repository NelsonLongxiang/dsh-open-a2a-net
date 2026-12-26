/**
 * Open A2A network plugin, browser half: a sidebar footer action listing
 * this host's sessions as joinable network nodes. The entry probes the
 * host's session-node state route at registration time — the seat renders
 * only on a host that serves it (the a2a host half composed with session
 * nodes, which is its default) — and each row joins/leaves through the
 * guarded control routes. Opening a cold row (persisted join intent, agent
 * not back after a restart) goes through the standard sessions flow; the
 * host remounts the node when the session loads.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls ui-sidebar's SlotMap merge so PropsRuntime<
// 'sidebar.footer.action'> resolves (the owner props the shell injects).
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { backToWorkbench } from './back-to-workbench.ts'
import { registerSessionLink } from './session-link.tsx'
import { registerTeamRequest } from './team-request.ts'
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots'
import { A2aControl, type A2aControlInjected } from './A2aControl.tsx'
import { en, zh, type A2aNetKey } from './locales.ts'

export type { A2aControlInjected, A2aControlProps, A2aSessionRow } from './A2aControl.tsx'
export { TEAM_DECISIONS_KIND, TEAM_REQUEST_KIND } from './team-request.ts'
export type { A2aNetKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** A2A network sidebar control copy. */
    a2aNet: A2aNetKey
  }
}

/** Dictionary namespace owned by this plugin (network control copy). */
const NS = 'a2aNet'

/** Services required by the browser half: the slot system, the sessions
 * a page holds open, and the locale dictionaries. */
export const inject = ['slots', 'sessions', 'locale']

// The slot registry moved from client-runtime to ui-renderer. Keep this
// type at the operations injected by both host releases.
interface A2aBrowserServices {
  readonly slots: {
    inject(name: 'sidebar.footer.action', build: () => () => void): () => void
    register(options: {
      name: 'sidebar.footer.action'
      id: string
      order: number
      locale: typeof NS
      inject: () => A2aControlInjected
    }, component: typeof A2aControl): () => void
  }
  readonly sessions: {
    readonly list?: { getSnapshot(): { readonly ids: readonly SessionIdOf[] }; subscribe(listener: () => void): () => void }
    retainInfo?(id: SessionIdOf): { getSnapshot(): { readonly referenceCount: number; readonly retainedBy: { readonly recentViews?: number } } }
  }
}

/** How often a page says which sessions it holds open. */
const OPEN_IN_PAGE_EVERY_MS = 10_000

/**
 * #990: say which sessions this page holds open, so the host does not unload one for being idle meanwhile: on the hosts in
 * use, a page cannot write to a session again once its runtime was unloaded. A newer host also holds the sessions viewed
 * last, and brings those back by itself. A session just opened may be due for unloading, so it is said at once.
 * @returns what stops it.
 */
function sayOpenInPage(sessions: A2aBrowserServices['sessions']): () => void {
  let said: readonly SessionIdOf[] = []
  const held = (): readonly SessionIdOf[] => (sessions.list?.getSnapshot().ids ?? []).filter((id) => {
    const info = sessions.retainInfo?.(id).getSnapshot()
    return info !== undefined && info.referenceCount > (info.retainedBy.recentViews ?? 0)
  })
  const say = (): void => {
    said = held()
    if (said.length > 0) void fetch('/__dsh_a2a/open-in-page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessions: said }) }).catch(() => {})
  }
  say()
  const timer = setInterval(say, OPEN_IN_PAGE_EVERY_MS)
  const stop = sessions.list?.subscribe(() => { if (held().some(id => !said.includes(id))) say() })
  return () => { clearInterval(timer); stop?.() }
}

/** Registers the network control's dictionaries and its sidebar seat.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  backToWorkbench()
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'a2a-net: dictionaries')
  registerTeamRequest(ctx, NS)
  registerSessionLink(ctx, NS)

  // The network control renders only on a host that serves the session-node
  // state route (a2a host half + session nodes composed); the probe keeps
  // the seat quiet everywhere else.
  void fetch('/__dsh_a2a/state', { cache: 'no-store' })
    .then(response => (response.ok ? response.json() as Promise<{ nodes?: boolean }> : undefined))
    .then((info) => {
      if (info?.nodes !== true) return
      const client = ctx as Context & A2aBrowserServices
      client.slots.inject('sidebar.footer.action', () => client.slots.register({
        name: 'sidebar.footer.action',
        id: 'a2a',
        order: 10,
        locale: NS,
        // Wake = the standard session-open flow: the host materializes the
        // session's agent and the a2a host half's persisted intent remounts
        // the node, so the cold row flips live on the next poll.
        inject: () => ({
          openSession: (id: string) => { (ctx.get('uiWorkspace' as never) as { openSession(id: SessionIdOf): void } | undefined)?.openSession(id as SessionIdOf) },
        }),
      }, A2aControl))
      ctx.effect(() => sayOpenInPage(client.sessions), 'a2a-net: sessions open in this page')
    })
    .catch(() => {})
}
