/**
 * What keeps a team from working, shown at the top of both right-bar views (docs/design/superagent-reliability.md, R6), so a
 * problem is seen from the conversation without opening the team page. Records are data: text nodes only.
 */
import { useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import styles from './TeamRequestTab.module.css'

export interface HealthRow { readonly code: string; readonly team: string; readonly session?: string; readonly name?: string; readonly title?: string; readonly ticketId?: string; readonly minutes?: number; readonly detail?: string; readonly reason?: string; readonly repo?: string; readonly count?: number; readonly archiveAt?: string }

const POLL_MS = 30_000

/** Same cut as the host's: a member name is shown without control characters and at most this long. */
const NAME_MAX = 120
/** The client has no way to import the host's cleaner, so this is its twin; tests/unit/team-health-banner.client.spec.tsx feeds both the same names and wants equal output. */
export const cleanName = (name: string | undefined): string | undefined => {
  if (name === undefined) return undefined
  // Line breaks and tabs become one space; other control characters, bidirectional controls and invisible marks are dropped.
  // The joiners U+200C and U+200D stay: composite emoji (a family) and several scripts (Persian) need them. Tag characters
  // (U+E0000..) stay too: subdivision-flag emoji are made of them, and a name comes from the session's own metadata.
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\n\r\t\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '').replace(/ {2,}/g, ' ').trim()
  if (clean === '') return undefined
  const chars = Array.from(clean)
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : clean
}

/** The words for one problem. */
export function healthLine(row: HealthRow, t: PropsLocale<'a2aNet'>['t']): string {
  const team = row.team === '' ? '' : `${row.team}：`
  // The member's seat name or title first; the short id only when the host has no name for it.
  const who = cleanName(row.name) ?? (row.session ?? '').slice(8, 16)
  if (row.code === 'router-not-loaded') return team + t('team.healthRouter', { session: who })
  if (row.code === 'router-turn-failed') return team + t('team.healthRouterFailed', { session: who, detail: (row.detail ?? '').slice(0, 120) })
  if (row.code === 'host-package-version-mismatch') return team + t('team.healthHostPackageMismatch', { pkg: row.title ?? '@deepseek-ai/dsh', detail: (row.detail ?? '').slice(0, 240) })
  if (row.code === 'member-code-mode-off') return team + (row.reason === 'native-tools'
    ? t('team.healthCodeModeOffSeat', { session: who, detail: (row.detail ?? '').slice(0, 120) })
    // Old tools: one row for the host, naming its seats (second review of #1532, S2).
    : row.reason === 'tools-row-mode'
    ? t('team.healthCodeModeOffSeatMode', { count: String(row.count ?? 1), detail: (row.detail ?? '').slice(0, 240) })
    : t('team.healthCodeModeOff', { detail: (row.detail ?? '').slice(0, 120) }))
  if (row.code === 'session-log-oversized') return team + t('team.healthSessionLogOversized', { session: who, detail: (row.detail ?? `${String(row.count ?? 0)} MiB`).slice(0, 240) })
  if (row.code === 'session-log-total-oversized') return team + t('team.healthSessionLogTotalOversized', { detail: (row.detail ?? `${String(row.count ?? 0)} MiB`).slice(0, 240) })
  // #1447: read-only finding; the banner says it will not clean up by itself.
  if (row.code === 'orphan-subprocess-scopes') return team + t('team.healthOrphanSubprocess', { hosts: row.title ?? '', count: String(row.count ?? 0), detail: (row.detail ?? '').slice(0, 240) })
  if (row.code === 'mcp-no-seat') return team + t('team.healthMcpNoSeat', { server: row.title ?? '' })
  if (row.code === 'mcp-token-unavailable') return team + t('team.healthMcpUnavailable', { server: row.title ?? '' })
  if (row.code === 'extra-tool-unresolved') {
    if (row.reason === 'tool-registry-unavailable') return team + t('team.healthExtraToolRegistryUnavailable', { tool: row.title ?? '', detail: row.detail ?? '' })
    if (row.reason === 'mcp-server-unregistered') return team + t('team.healthExtraToolMissingServer', { server: row.title ?? '', detail: row.detail ?? '' })
    if (row.reason === 'team-mcp-server-missing') return team + t('team.healthExtraToolMissingTeamServer', { server: (row.title ?? '').replace(/^team:/, ''), detail: row.detail ?? '' })
    if (row.reason === 'not-in-session-scope') return team + t('team.healthExtraToolScope', { tool: row.title ?? '', detail: row.detail ?? '' })
    if (row.reason === 'session-scope-unknown') return team + t('team.healthExtraToolUnknownScope', { tool: row.title ?? '', detail: row.detail ?? '' })
    if (row.reason === 'not-grantable' || row.reason === 'blocked-by-policy') return team + t('team.healthExtraToolPolicy', { tool: row.title ?? '', detail: row.detail ?? '' })
    return team + t('team.healthExtraToolNotRegistered', { tool: row.title ?? '', detail: row.detail ?? '' })
  }
  if (row.code === 'member-not-loaded') return team + t('team.healthMember', { session: who })
  if (row.code === 'member-wake-refused') return team + t('team.healthWakeRefused', { session: who, detail: (row.detail ?? '').slice(0, 120) })
  if (row.code === 'member-wake-held') return team + t('team.healthWakeHeld', { session: who, detail: (row.detail ?? '').slice(0, 120) })
  if (row.code === 'reply-undelivered') return team + t('team.healthReplyUndelivered', { session: cleanName(row.name) ?? (row.session?.startsWith('session-') ? row.session.slice(8, 16) : row.session ?? ''), count: String(row.count ?? 1) })
  if (row.code === 'ticket-quiet') return team + t('team.healthQuiet', { title: row.title ?? row.ticketId ?? '', minutes: String(row.minutes ?? 0) })
  if (row.code === 'deliverable-conflict') {
    const archive = row.archiveAt === undefined ? '' : t('team.healthDeliverableConflictArchive', { at: `${row.archiveAt.slice(0, 16).replace('T', ' ')} UTC` })
    // The banner shows whole items, up to 240 characters, and marks the rest; the card carries them all (review of #1534).
    const items = (row.detail ?? '').split('; ')
    let detail = items[0]!.slice(0, 240)
    for (const item of items.slice(1)) {
      if (detail.length + 2 + item.length > 240) { detail += '; …'; break }
      detail += `; ${item}`
    }
    return team + t('team.healthDeliverableConflict', { title: row.title ?? row.ticketId ?? '', detail, archive })
  }
  if (row.code === 'tickets-queued') {
    const session = who, repo = row.repo ?? ''
    const why = row.reason === 'member-busy' ? t('team.healthQueuedBusy', { session })
      : row.reason === 'member-absent' ? t('team.healthQueuedAbsent', { session })
      : row.reason === 'no-repo-member' ? t('team.healthQueuedNoRepo', { repo })
      : row.reason === 'repo-busy' ? t('team.healthQueuedRepoBusy', { repo })
      : row.reason === 'delivery-refused' ? t('team.healthQueuedRefused', { session })
      : row.reason === 'launch-stalled' ? t('team.healthQueuedStalled')
      : row.reason === 'all-excluded' ? t('team.healthQueuedExcluded', { session })
      : row.reason === 'at-cap' ? t('team.healthQueuedCap')
      : t('team.healthQueuedAllBusy')
    return team + t('team.healthQueued', { count: String(row.count ?? 1), minutes: String(row.minutes ?? 0), title: row.title ?? row.ticketId ?? '', why })
  }
  return team + row.code
}

export function TeamHealthBanner({ t }: PropsLocale<'a2aNet'>) {
  const [rows, setRows] = useState<readonly HealthRow[]>([])
  useEffect(() => {
    let live = true
    const load = async (): Promise<void> => {
      try {
        const response = await fetch('/__dsh_a2a/superagent/decisions', { cache: 'no-store' })
        if (!response.ok) return
        const out = await response.json() as { health?: HealthRow[] }
        if (live) setRows(out.health ?? [])
      } catch { /* the next poll tries again */ }
    }
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [])
  if (rows.length === 0) return null
  return (
    <div role="alert" className={styles.health}>
      <strong>{t('team.healthTitle', { count: String(rows.length) })}</strong>
      {rows.slice(0, 5).map(row => <span key={`${row.code}:${row.reason ?? ''}:${row.session ?? row.ticketId ?? row.title ?? ''}:${row.team}`}>{healthLine(row, t)}</span>)}
      <a className={styles.link} href="/__dsh_a2a_nexus/" target="_blank" rel="noreferrer">{t('team.open')}</a>
    </div>
  )
}
