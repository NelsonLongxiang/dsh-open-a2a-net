/**
 * `http://<node>/#a2a-session=<id>` opens that session in the host's page: a list of sessions kept elsewhere leads to one here.
 * The id stands behind the `#`, which no browser sends to a server.
 */
import type { Context } from '@deepseek-ai/cordis'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots'
import type { A2aNetKey } from './locales.ts'

const LINK = /^#a2a-session=([\w-]{1,128})$/

interface List<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
/** The services of the host's page that it takes. */
interface Page {
  readonly uiWorkspace: { openSession(id: SessionIdOf): void }
  readonly sessions: { readonly list: List<{ readonly phase: string; readonly ids: readonly string[] }> }
  readonly workspaces: { readonly list: List<{ readonly phase: string; readonly state?: string; readonly archivedSessionIds: readonly string[] }> }
  readonly slots: { inject(name: string, build: () => () => void): () => void; register(options: Record<string, unknown>, component: unknown): () => void }
  effect(run: () => () => void, label?: string): void
}

/** Open the session the address names, now and whenever another one is put there; say why when it cannot be opened. */
export function registerSessionLink(ctx: Context, locale: string): void {
  (ctx as unknown as { inject(services: string[], run: (page: Page) => void): void }).inject(['uiWorkspace', 'sessions', 'workspaces', 'slots', 'locale'], page => {
    page.effect(() => {
      let notice: (() => void) | undefined
      const close = (): void => { notice?.(); notice = undefined }
      const say = (words: A2aNetKey): void => {
        notice = page.slots.inject('shell.overlay', () => page.slots.register(
          { name: 'shell.overlay', id: 'a2a-session-link', order: 50, locale },
          ({ t }: { readonly t: (key: A2aNetKey) => string }) => <Toast text={t(words)} icon={<IconWarningOutlineRegular />} onDone={close} />,
        ))
      }
      const look = (): void => {
        const id = LINK.exec(window.location.hash)?.[1], sessions = page.sessions.list.getSnapshot(), workspaces = page.workspaces.list.getSnapshot()
        // Whether it can be opened is known only once the page has both lists.
        if (id === undefined || sessions.phase === 'pending' || workspaces.phase === 'pending' || workspaces.state === 'error') return
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
        close()
        if (workspaces.archivedSessionIds.includes(id)) say('link.archived')
        else if (sessions.ids.includes(id)) {
          // Not at once: the page may just be putting back the session it was left on, and what it shows last stays.
          const { uiWorkspace } = page
          queueMicrotask(() => { uiWorkspace.openSession(id as SessionIdOf) })
        } else say('link.missing')
      }
      const stops = [page.sessions.list.subscribe(look), page.workspaces.list.subscribe(look), close]
      window.addEventListener('hashchange', look)
      look()
      return () => { window.removeEventListener('hashchange', look); for (const stop of stops) stop() }
    }, 'a2a-net: a session opened by its address')
  })
}
