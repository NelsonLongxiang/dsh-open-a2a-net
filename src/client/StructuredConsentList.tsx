/**
 * #967 G2/G3: Browser owner UI for content-hash-bound structured consent proposals
 * (`superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, `a2a_member_rules_apply`).
 *
 * Displays the exact proposed content and its SHA-256 contentHash, and posts explicit owner Approve / Reject
 * decisions to `/__dsh_a2a/superagent/consent`. Renders nothing when `superagentStructuredConsent` is disabled
 * or when no pending proposals wait. All records are rendered strictly as text nodes.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import styles from './TeamRequestTab.module.css'

export type StructuredConsentKind = 'blueprint' | 'issue' | 'router-rules' | 'member-rules'

export interface StructuredConsentRow {
  readonly kind: StructuredConsentKind
  readonly proposalId: string
  readonly contentHash: string
  readonly session: string
  readonly summary?: string
  readonly preview?: string
  readonly status: 'pending' | 'approved' | 'rejected' | 'executing' | 'executed' | 'uncertain' | 'cancelled'
  readonly registeredAt: string
}

export type StructuredConsentListProps = PropsLocale<'a2aNet'> & {
  readonly sessionId?: string
}

const ROUTE = '/__dsh_a2a/superagent/consent'
const POLL_MS = 8_000

async function readConsents(sessionId?: string): Promise<{ readonly enabled: boolean; readonly records: readonly StructuredConsentRow[] } | undefined> {
  try {
    const url = sessionId !== undefined && sessionId !== '' ? `${ROUTE}?session=${encodeURIComponent(sessionId)}` : ROUTE
    const response = await fetch(url)
    if (!response.ok) return undefined
    const out = await response.json() as { ok?: boolean; enabled?: boolean; records?: unknown }
    if (out.ok !== true || out.enabled !== true || !Array.isArray(out.records)) {
      return { enabled: false, records: [] }
    }
    return { enabled: true, records: out.records as readonly StructuredConsentRow[] }
  } catch {
    return undefined
  }
}

async function postConsentDecision(row: StructuredConsentRow, decision: 'approve' | 'reject'): Promise<string | undefined> {
  try {
    const response = await fetch(ROUTE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: row.kind,
        proposalId: row.proposalId,
        contentHash: row.contentHash,
        decision,
      }),
    })
    const out = await response.json() as { ok?: boolean; error?: string }
    return response.ok && out.ok === true ? undefined : out.error ?? `HTTP ${String(response.status)}`
  } catch (error) {
    return String(error)
  }
}

function kindKey(kind: StructuredConsentKind): 'team.consentKind.blueprint' | 'team.consentKind.issue' | 'team.consentKind.router-rules' | 'team.consentKind.member-rules' {
  if (kind === 'blueprint') return 'team.consentKind.blueprint'
  if (kind === 'issue') return 'team.consentKind.issue'
  if (kind === 'router-rules') return 'team.consentKind.router-rules'
  return 'team.consentKind.member-rules'
}

function ConsentCard({ row, t, done }: { readonly row: StructuredConsentRow; readonly done: () => void } & PropsLocale<'a2aNet'>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const decide = async (decision: 'approve' | 'reject'): Promise<void> => {
    setBusy(true)
    setError(undefined)
    const refused = await postConsentDecision(row, decision)
    setBusy(false)
    if (refused !== undefined) {
      setError(t('team.failed', { reason: refused }))
      return
    }
    done()
  }

  return (
    <article className={styles.card} data-proposal-id={row.proposalId} data-content-hash={row.contentHash}>
      <header className={styles.cardHead}>
        <span className={styles.level} data-level="P1">{t(kindKey(row.kind))}</span>
        <span className={styles.hint}>{row.proposalId}</span>
      </header>
      {row.summary !== undefined && <p className={styles.question}>{row.summary}</p>}
      {row.preview !== undefined && <pre className={styles.hint} style={{ whiteSpace: 'pre-wrap', margin: '4px 0', overflowWrap: 'anywhere' }}>{row.preview}</pre>}
      <p className={styles.hint}>{t('team.consentHash', { hash: row.contentHash })}</p>
      {error !== undefined && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.send} disabled={busy} onClick={() => { void decide('approve') }}>
          {t('team.consentApprove')}
        </button>
        <button type="button" className={styles.attach} disabled={busy} onClick={() => { void decide('reject') }}>
          {t('team.consentReject')}
        </button>
      </div>
    </article>
  )
}

export function StructuredConsentList({ t, sessionId }: StructuredConsentListProps) {
  const [enabled, setEnabled] = useState(false)
  const [rows, setRows] = useState<readonly StructuredConsentRow[]>([])
  const reading = useRef({ next: 0, applied: 0 })

  const load = useCallback(async (): Promise<void> => {
    const version = ++reading.current.next
    const read = await readConsents(sessionId)
    if (version < reading.current.applied || read === undefined) return
    reading.current.applied = version
    setEnabled(read.enabled)
    setRows(read.records.filter(r => r.status === 'pending'))
  }, [sessionId])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => { clearInterval(timer); reading.current.applied = ++reading.current.next }
  }, [load])

  if (!enabled || rows.length === 0) return null
  return (
    <section className={styles.decisions} aria-label={t('team.consentTitle', { count: String(rows.length) })}>
      <span className={styles.label}>{t('team.consentTitle', { count: String(rows.length) })}</span>
      {rows.map(row => (
        <ConsentCard key={`${row.kind}:${row.proposalId}:${row.contentHash}`} row={row} t={t} done={() => { void load() }} />
      ))}
    </section>
  )
}
