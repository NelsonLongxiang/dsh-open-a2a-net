/**
 * #967 G2/G3: Browser owner UI for content-hash-bound structured consent proposals
 * (`superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, `a2a_member_rules_apply`).
 *
 * Displays the exact proposed content and its SHA-256 contentHash, and posts explicit owner Approve / Reject
 * decisions to `/__dsh_a2a/superagent/consent`. Renders nothing when `superagentStructuredConsent` is disabled
 * or when no pending proposals wait. All records are rendered strictly as text nodes.
 *
 * #852 plan D (D-1): pending cards are grouped by proposing session. A group of two or more offers one
 * "approve these one by one" action that first lists exactly the cards shown (kind, id, summary, hash prefix)
 * and, on a second click, posts the existing per-record decision for each of them with its own contentHash.
 * Nothing new is authorised: the server face, owner-ui-only rule and hash binding are unchanged, a refusal
 * stays on its own card, cards not shown are never sent, and Reject stays per card.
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
/** How long the last group result stays on screen after the batch, even when no pending card is left. */
const RESULT_MS = 15_000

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

/** A stable key for one record: the same proposal with new content is a different card. */
export function consentRowKey(row: StructuredConsentRow): string {
  return `${row.kind}:${row.proposalId}:${row.contentHash}`
}

/** Pending rows grouped by proposing session, in first-seen order, keeping each group's row order. */
export function groupConsentRows(rows: readonly StructuredConsentRow[]): ReadonlyArray<{ readonly session: string; readonly rows: readonly StructuredConsentRow[] }> {
  const groups = new Map<string, StructuredConsentRow[]>()
  for (const row of rows) {
    const list = groups.get(row.session)
    if (list === undefined) groups.set(row.session, [row])
    else list.push(row)
  }
  return [...groups.entries()].map(([session, list]) => ({ session, rows: list }))
}

/**
 * Approve each listed row in turn with its own contentHash through the existing per-record route. A refusal is
 * kept against that row only; the rest still go. Returns the refusals by row key.
 */
export async function approveConsentRows(rows: readonly StructuredConsentRow[]): Promise<ReadonlyMap<string, string>> {
  const failed = new Map<string, string>()
  for (const row of rows) {
    const refused = await postConsentDecision(row, 'approve')
    if (refused !== undefined) failed.set(consentRowKey(row), refused)
  }
  return failed
}

function ConsentCard({ row, t, done, groupError, groupBusy = false }: { readonly row: StructuredConsentRow; readonly done: () => void; readonly groupError?: string; readonly groupBusy?: boolean } & PropsLocale<'a2aNet'>) {
  const [ownBusy, setBusy] = useState(false)
  const [ownError, setError] = useState<string | undefined>(undefined)
  const busy = ownBusy || groupBusy
  const error = ownError ?? (groupError !== undefined ? t('team.failed', { reason: groupError }) : undefined)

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

/** The outcome of the last grouped approval. Kept by the list, not the group, so it outlives the cards it reports on. */
export interface ConsentGroupResult {
  readonly approved: number
  readonly refused: ReadonlyArray<{ readonly proposalId: string; readonly reason: string }>
}

function ConsentGroup({ session, rows, t, done, onStart, onResult }: { readonly session: string; readonly rows: readonly StructuredConsentRow[]; readonly done: () => void; readonly onStart: () => void; readonly onResult: (result: ConsentGroupResult) => void } & PropsLocale<'a2aNet'>) {
  const [confirming, setConfirming] = useState<readonly StructuredConsentRow[] | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<ReadonlyMap<string, string>>(new Map())

  const approveListed = async (listed: readonly StructuredConsentRow[]): Promise<void> => {
    setBusy(true)
    setFailed(new Map())
    onStart()
    const refused = await approveConsentRows(listed)
    setBusy(false)
    setConfirming(undefined)
    setFailed(refused)
    onResult({
      approved: listed.length - refused.size,
      refused: listed.flatMap(row => {
        const reason = refused.get(consentRowKey(row))
        return reason === undefined ? [] : [{ proposalId: row.proposalId, reason }]
      }),
    })
    done()
  }

  const cards = rows.map(row => (
    <ConsentCard key={consentRowKey(row)} row={row} t={t} done={done} groupBusy={busy} groupError={failed.get(consentRowKey(row))} />
  ))
  if (rows.length < 2 && confirming === undefined) return <>{cards}</>
  return (
    <div data-consent-session={session}>
      <span className={styles.hint}>{t('team.consentGroup', { session, count: String(rows.length) })}</span>
      {confirming === undefined
        ? (
          <div className={styles.actions}>
            <button type="button" className={styles.send} disabled={busy} onClick={() => { setConfirming(rows) }}>
              {t('team.consentApproveGroup', { count: String(rows.length) })}
            </button>
          </div>
        )
        : (
          <div role="group" aria-label={t('team.consentGroupConfirm', { count: String(confirming.length) })}>
            <p className={styles.question}>{t('team.consentGroupConfirm', { count: String(confirming.length) })}</p>
            <ul>
              {confirming.map(row => (
                <li key={consentRowKey(row)} className={styles.hint}>
                  {`${t(kindKey(row.kind))} · ${row.proposalId}${row.summary !== undefined ? ' · ' + row.summary : ''} · ${row.contentHash.slice(0, 12)}`}
                </li>
              ))}
            </ul>
            <div className={styles.actions}>
              <button type="button" className={styles.send} disabled={busy} onClick={() => { void approveListed(confirming) }}>
                {t('team.consentGroupGo', { count: String(confirming.length) })}
              </button>
              <button type="button" className={styles.attach} disabled={busy} onClick={() => { setConfirming(undefined) }}>
                {t('team.consentGroupCancel')}
              </button>
            </div>
          </div>
        )}
      {cards}
    </div>
  )
}

export function StructuredConsentList({ t, sessionId }: StructuredConsentListProps) {
  const [enabled, setEnabled] = useState(false)
  const [rows, setRows] = useState<readonly StructuredConsentRow[]>([])
  const reading = useRef({ next: 0, applied: 0 })
  const [result, setResult] = useState<ConsentGroupResult | undefined>(undefined)
  const resultTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clearResult = useCallback((): void => {
    if (resultTimer.current !== undefined) clearTimeout(resultTimer.current)
    resultTimer.current = undefined
    setResult(undefined)
  }, [])
  const showResult = useCallback((next: ConsentGroupResult): void => {
    if (resultTimer.current !== undefined) clearTimeout(resultTimer.current)
    setResult(next)
    resultTimer.current = setTimeout(() => { resultTimer.current = undefined; setResult(undefined) }, RESULT_MS)
  }, [])
  useEffect(() => () => { if (resultTimer.current !== undefined) clearTimeout(resultTimer.current) }, [])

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

  if (!enabled || (rows.length === 0 && result === undefined)) return null
  const outcome = result !== undefined && (
    <div role="status" className={styles.hint}>
      <p>{t('team.consentGroupDone', { ok: String(result.approved), failed: String(result.refused.length) })}</p>
      {result.refused.length > 0 && (
        <ul>
          {result.refused.map(r => <li key={r.proposalId}>{`${r.proposalId}: ${r.reason}`}</li>)}
        </ul>
      )}
    </div>
  )
  return (
    <section className={styles.decisions} aria-label={t('team.consentTitle', { count: String(rows.length) })}>
      <span className={styles.label}>{t('team.consentTitle', { count: String(rows.length) })}</span>
      {outcome}
      {groupConsentRows(rows).map(group => (
        <ConsentGroup key={group.session} session={group.session} rows={group.rows} t={t} done={() => { void load() }} onStart={clearResult} onResult={showResult} />
      ))}
    </section>
  )
}
