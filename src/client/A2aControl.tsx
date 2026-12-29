/**
 * A2A network control: a footer action opening this host's recent network
 * activity feed. The feed is the panel's whole content — in-flight routes,
 * owed receipts, and the routing activity ring. Session/team management
 * lives in the planning view (design: docs/design/panel-activity-feed.md):
 * the stage links row above the feed is the explicit navigation to it.
 * Probes the host's state route at registration time (the seat renders only
 * on a host that serves it). While open, the feed polls so it visibly
 * follows each turn; the closed trigger's unread badge rides a slow poll.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import { Button, IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './A2aControl.module.css'
import { usePoll } from './use-poll.ts'

/** One session as the host's state route reports it (jump-target lookup only). */
export interface A2aSessionRow {
  readonly id: string
  readonly team: string
}

/** One routing outcome as the state route reports it. */
export interface A2aActivityRow {
  readonly ts: number
  readonly dir: 'in' | 'out' | 'fwd'
  readonly team: string
  readonly peer: string
  readonly ok: boolean
}

/** One in-flight outbound route as the state route reports it. */
export interface A2aInFlightRow {
  readonly team: string
  readonly peer: string
  readonly startedAt: number
}

/** One outbound task owed a receipt, as the state route reports it. */
export interface A2aTaskRow {
  readonly taskId: string
  readonly team: string
  readonly peer: string
  readonly startedAt: number
  readonly status: string
  readonly direction?: 'outbound' | 'inbound'
  /** C-ruling: false rows are conversational noise (delivered, no formal receipt, past the stale hour). */
  readonly settleable?: boolean
}

/** The state the feed renders. */
export interface A2aState {
  /** Session rows exist only to resolve an activity row's jump target. */
  readonly sessions: readonly A2aSessionRow[]
  readonly activity: readonly A2aActivityRow[]
  readonly inFlight: readonly A2aInFlightRow[]
  readonly tasks: readonly A2aTaskRow[]
  /** The host plugin package version, when the state route reports it. */
  readonly version?: string
  /** C face: stale conversational tail count (delivered without formal receipt, past the stale hour). */
  readonly tasksStaleCount?: number
}

/** Wake face the registration injects: opens one session through the standard sessions flow. */
export interface A2aControlInjected {
  readonly openSession: (id: string) => void
}

/** Full component props: the footer-action owner share, the locale seat, and the wake face. */
export type A2aControlProps = PropsRuntime<'sidebar.footer.action'> & PropsLocale<'a2aNet'> & A2aControlInjected

/** Fetch the host's network state; undefined means the route is absent. */
async function fetchState(): Promise<A2aState | undefined> {
  const response = await fetch('/__dsh_a2a/state', { cache: 'no-store' })
  if (!response.ok) return undefined
  const body = await response.json() as { nodes?: boolean; version?: string; sessions?: A2aSessionRow[]; activity?: A2aActivityRow[]; inFlight?: A2aInFlightRow[]; tasks?: A2aTaskRow[]; canvas?: { teams?: unknown[] }; tasksStaleCount?: number }
  if (body.nodes !== true || !Array.isArray(body.sessions)) return undefined
  return {
    sessions: body.sessions,
    activity: Array.isArray(body.activity) ? body.activity : [],
    inFlight: Array.isArray(body.inFlight) ? body.inFlight : [],
    tasks: Array.isArray(body.tasks) ? body.tasks : [],
    ...(typeof body.tasksStaleCount === 'number' ? { tasksStaleCount: body.tasksStaleCount } : {}),
    ...(typeof body.version === 'string' ? { version: body.version } : {}),
  }
}

/** Cancel one unsettled outbound A2A task on this host; returns the host verdict or undefined on transport/HTTP error. */
interface TaskCancelReply {
  readonly outcome?: string
  readonly removed?: boolean
  readonly steered?: boolean
  readonly unreachable?: boolean
}

async function cancelTask(taskId: string): Promise<TaskCancelReply | undefined> {
  try {
    const response = await fetch('/__dsh_a2a/tasks/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: taskId }),
    })
    if (!response.ok) return undefined
    return await response.json() as TaskCancelReply
  } catch {
    return undefined
  }
}

/** Compact relative time for an activity row. */
function relativeTime(ts: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (seconds < 60) return `${String(seconds)}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${String(minutes)}m`
  return `${String(Math.round(minutes / 60))}h`
}

/** One feed row: direction glyph (aria-labelled), team, peer host, age, fail mark. */
function FeedRow({ dir, team, peer, ts, ok, target, openSession, t }: {
  readonly dir: 'in' | 'out' | 'fwd'
  readonly team: string
  readonly peer: string
  readonly ts: number
  readonly ok?: boolean
  readonly target?: A2aSessionRow
  readonly openSession: (id: string) => void
  readonly t: A2aControlProps['t']
}) {
  const fresh = Date.now() - ts < 5_000
  return (
    <div
      className={clsx(css.activityRow, fresh && css.fresh)}
      data-jump={target !== undefined}
      title={target !== undefined ? t('a2a.jump') : undefined}
      onClick={() => { if (target !== undefined) openSession(target.id) }}
      onKeyDown={target !== undefined ? (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openSession(target.id)
        }
      } : undefined}
      tabIndex={target !== undefined ? 0 : undefined}
      role={target !== undefined ? 'button' : undefined}
    >
      <span className={clsx(css.activityDir, dir)} aria-label={dir === 'fwd' ? 'forwarded' : dir === 'in' ? 'inbound' : 'outbound'}>{dir === 'fwd' ? '⇢' : dir === 'in' ? '←' : '→'}</span>
      <span className={css.activityTeam} title={team}>{team}</span>
      <span className={css.activityPeer} title={peer}>{peer === '' || peer === 'local' ? '' : peer.replace(/^https?:\/\//, '').replace(/\/.*$/, '')}</span>
      {ok === false ? <span className={css.failMark} aria-label="failed">✕</span> : null}
      <span className={css.activityTime}>{relativeTime(ts)}</span>
    </div>
  )
}

/**
 * Render the network toggle and its activity feed.
 * @param props - composed slot props.
 * @returns the control element tree.
 */
export function A2aControl({ wide, t, openSession }: A2aControlProps) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<A2aState>({ sessions: [], activity: [], inFlight: [], tasks: [] })
  const [seen, setSeen] = useState(0)
  const [cancelling, setCancelling] = useState<Readonly<Record<string, true>>>({})
  const [cancelNotes, setCancelNotes] = useState<Readonly<Record<string, { readonly task: A2aTaskRow; readonly note: string }>>>({})
  const wrap = useRef<HTMLDivElement>(null)
  // The popover anchors to the trigger's viewport rect: the sidebar column
  // clips its descendants (the collapse slide), so an in-column absolute
  // popover is cut at the column edge whenever the column is narrower than
  // the popover; fixed positioning escapes the clip at rest (the ui-settings
  // panel precedent). The left edge clamps so a narrow viewport never hides
  // the popover's right side.
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null)
  const updateAnchor = useCallback((): void => {
    const rect = wrap.current?.getBoundingClientRect()
    if (rect === undefined) return
    setAnchor({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 336)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
    })
  }, [])
  // The unread badge counts inbound activity newer than what the open panel showed last. The host keeps the last 20 lines, so
  // their number says nothing.
  const newest = Math.max(0, ...state.activity.map(entry => entry.ts))
  useEffect(() => { if (open) setSeen(newest); else setCancelNotes({}) }, [open, newest])
  const handleCancelTask = useCallback((task: A2aTaskRow): void => {
    setCancelling(prev => ({ ...prev, [task.taskId]: true }))
    void cancelTask(task.taskId).then(async reply => {
      const note = reply === undefined
        ? t('a2a.taskCancelledUnreachable')
        : reply.outcome === 'already-terminal' || reply.outcome === 'unknown'
          ? t('a2a.taskCancelledSettled')
          : reply.removed === true
            ? t('a2a.taskCancelledRemoved')
            : reply.steered === true
              ? t('a2a.taskCancelledSteered')
              : t('a2a.taskCancelledUnreachable')
      setCancelNotes(prev => ({ ...prev, [task.taskId]: { task, note } }))
      const next = await fetchState()
      if (next !== undefined) setState(next)
    }).finally(() => {
      setCancelling(prev => {
        if (!(task.taskId in prev)) return prev
        const rest = { ...prev }
        delete rest[task.taskId]
        return rest
      })
    })
  }, [t])
  const unread = open ? 0 : state.activity.filter(entry => entry.dir === 'in' && entry.ts > seen).length
  const toggleOpen = (): void => {
    if (open) { setOpen(false); return }
    updateAnchor()
    setOpen(true)
  }

  // Every 2 s while the panel is open, so that the feed follows turns; every 10 s while it is closed, for the unread badge.
  usePoll(fetchState, useCallback((next) => { if (next !== undefined) setState(next) }, []), open ? 2_000 : 10_000)

  useEffect(() => {
    if (open) updateAnchor()
  }, [open, wide, updateAnchor])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      if ((event.target as HTMLElement).closest(`.${css.wrap}`) === null) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('resize', updateAnchor)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', updateAnchor)
    }
  }, [open, updateAnchor])
  /** Heard on the panel and its button alone. Elsewhere Escape is the host's: it drops a word being typed, or stops a reply. */
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!open || event.key !== 'Escape') return
    event.preventDefault()
    setOpen(false)
    wrap.current?.querySelector<HTMLButtonElement>('button')?.focus()
  }

  // 0.6.10: the receive face of click-to-reach (0.6.7 BroadcastChannel,
  // 0.6.8 ?dsh-a2a-open deep link) is removed by ruling — 禁止任何跳转，
  // 全部使用响应式布局. The workbench's 快派 form is the only cross-surface
  // reach primitive and it stays on the workbench page; this panel's
  // FeedRow openSession remains (it switches a conversation in place inside
  // the GUI — no navigation).

  const { sessions, activity, inFlight, tasks } = state

  return (
    <div ref={wrap} className={clsx(css.wrap, wide ? css.wide : css.rail)} onKeyDown={onKeyDown}>
      <Button
        variant="ghost"
        size="sm"
        title={t('a2a.label')}
        aria-label={t('a2a.label')}
        aria-expanded={open}
        onClick={() => { toggleOpen() }}
      >
        <span className={css.trigger}>
          <IconGlobeOutlineRegular />
          {wide ? <span>{t('a2a.label')}</span> : null}
          {unread > 0 ? <span className={css.unreadBadge} aria-label={String(unread)}>{unread > 9 ? '9+' : String(unread)}</span> : null}
        </span>
      </Button>
      {open
        ? (
          <div
            className={css.popover}
            role="dialog"
            aria-label={t('a2a.title')}
            style={anchor === null ? undefined : { left: `${String(anchor.left)}px`, bottom: `${String(anchor.bottom)}px` }}
          >
            <div className={css.title}>
              {t('a2a.title')}
              {state.version !== undefined ? <span className={css.versionTag} title={state.version}>v{state.version}</span> : null}
            </div>
            <div className={css.stageRow}>
              <span className={css.stageTitle}>{t('a2a.stageTitle')}</span>
              <span className={css.stageLinks}>
                <a className={css.stageLink} href="/__dsh_a2a_nexus/" target="_blank" rel="noreferrer" title={t('a2a.stageWorkbench')}>
                  {t('a2a.stageWorkbench')}
                </a>
              </span>
            </div>
            <div aria-live="polite">
              {inFlight.length > 0 && (
                <div className={css.inFlightList} aria-label={t('a2a.inFlight')}>
                  {inFlight.map((route) => (
                    <div
                      key={`${route.team}-${String(route.startedAt)}`}
                      className={clsx(css.inFlightRow, Date.now() - route.startedAt > 120_000 && css.inFlightStale)}
                      title={Date.now() - route.startedAt > 120_000 ? t('a2a.inFlightStale') : undefined}
                    >
                      <span className={css.inFlightPulse} aria-hidden />
                      <FeedRow dir="out" team={route.team} peer={route.peer} ts={route.startedAt} openSession={openSession} t={t} />
                    </div>
                  ))}
                </div>
              )}
              {(() => {
                // C-ruling: render only settleable debt; the stale tail is a
                // count line, never a row-per-noise listing.
                const settleableTasks = tasks.filter(task => task.settleable !== false)
                const staleCount = state.tasksStaleCount ?? (tasks.length - settleableTasks.length)
                const recentCancelled = Object.values(cancelNotes).filter(entry => !settleableTasks.some(task => task.taskId === entry.task.taskId))
                if (settleableTasks.length === 0 && recentCancelled.length === 0 && staleCount === 0) return null
                return (
                  <>
                    {(settleableTasks.length > 0 || recentCancelled.length > 0) && (
                      <>
                        <div className={css.sectionTitle}>{t('a2a.tasks')}</div>
                        <div className={css.inFlightList} aria-label={t('a2a.tasks')}>
                          {settleableTasks.map((task) => {
                            const busy = cancelling[task.taskId] === true
                            const outcome = cancelNotes[task.taskId]?.note
                            const canCancel = task.direction !== 'inbound' && outcome === undefined
                            return (
                              <div key={task.taskId} className={css.inFlightRow} title={t('a2a.tasksNote')}>
                                <FeedRow dir="out" team={task.team} peer={task.peer} ts={task.startedAt} openSession={openSession} t={t} />
                                {outcome !== undefined
                                  ? <span className={css.cancelNote}>{outcome}</span>
                                  : canCancel
                                    ? (
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className={css.cancelBtn}
                                        disabled={busy}
                                        aria-label={`${t('a2a.taskCancel')} ${task.team}`}
                                        onClick={() => { handleCancelTask(task) }}
                                      >
                                        {busy ? t('a2a.taskCancelling') : t('a2a.taskCancel')}
                                      </Button>
                                    )
                                    : null}
                              </div>
                            )
                          })}
                          {recentCancelled.map(({ task, note }) => (
                            <div key={task.taskId} className={clsx(css.inFlightRow, css.cancelledRow)}>
                              <FeedRow dir="out" team={task.team} peer={task.peer} ts={task.startedAt} openSession={openSession} t={t} />
                              <span className={css.cancelNote}>{note}</span>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                    {staleCount > 0 && (
                      <div className={css.staleNote} title={t('a2a.tasksNote')}>
                        {t('a2a.tasksStale')} · {String(staleCount)}
                      </div>
                    )}
                  </>
                )
              })()}
              <div className={css.sectionTitle}>{t('a2a.activity')}</div>
              {activity.length === 0
                ? <div className={css.empty}>{t('a2a.activityEmpty')}</div>
                : (
                  <div className={css.activityList}>
                    {[...activity].reverse().slice(0, 10).map((entry, index) => {
                      // A same-host session team resolves to its session row;
                      // clicking the activity line jumps there (the linkage
                      // into an ongoing collaboration).
                      const target = sessions.find(row => row.team === entry.team)
                      return (
                        <FeedRow
                          key={`${String(entry.ts)}-${String(index)}`}
                          dir={entry.dir}
                          team={entry.team}
                          peer={entry.peer}
                          ts={entry.ts}
                          ok={entry.ok}
                          {...(target !== undefined ? { target } : {})}
                          openSession={openSession}
                          t={t}
                        />
                      )
                    })}
                  </div>
                )}
            </div>
          </div>
        )
        : null}
    </div>
  )
}
