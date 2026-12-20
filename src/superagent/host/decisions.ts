/**
 * superagent: decision cards (docs/design/superagent-decision-cards.md).
 *
 * A decision the owner has to make is a card: a question, its options, the proposer's recommended option and a level. The
 * router and an observer raise cards of their own; a member's question on a ticket is a card too. A card's level decides how
 * it may be answered: P0 and P1 need the owner to pick an option, P2 and P3 can be approved with one click.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/decisions
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseFileRef } from '../../blob-store.ts'
import { validObserverCardState, type ObserverCardBinding, type ObserverDecision } from './observer-decisions.ts'
import type { CredentialCardBinding } from './tool-dispatch.ts'

export type DecisionLevel = 'P0' | 'P1' | 'P2' | 'P3'
const LEVELS: readonly string[] = ['P0', 'P1', 'P2', 'P3']
// #923: options up to 1,000 characters (13080 hit 300); the market push cuts them to its own v1 limit.
const OPTIONS_MIN = 2, OPTIONS_MAX = 6, OPTION_MAX = 1_000, QUESTION_MAX = 2_000
/** How many cards one proposer may have open at once: it acts on its own judgement, and a loop must not bury the owner. */
export const OPEN_CARDS_MAX = 10
/** How long a decided card is kept, and how many at most: the record of what was decided, not an archive. */
export const DECIDED_KEEP_MS = 30 * 24 * 3_600_000, DECIDED_KEEP_MAX = 500
/** #929 / #951 S1b: un-routable pending audience for decision attachments staged before submission commits. */
export const DECISION_PENDING_BY = 'decision-stage'
export function decisionPendingAudience(teamId: string, cardId: string, questionVersion?: string): string {
  return `decision-pending:${teamId || 'primary'}:${cardId}:${questionVersion ?? 'none'}`
}

/** #1265: the option of a router or observer card about a ticket that takes the ticket off its seat, leaving it blocked. */
export const UNBIND_OPTION = '摘绑定保持 blocked'
/** #1265: whether choosing one of this card's options acts on its ticket; only the owner may decide such a card. */
export const offersUnbind = (card: Pick<StoredCard, 'source' | 'options' | 'relatedTicketId'>): boolean =>
  (card.source === 'router' || card.source === 'observer') && card.relatedTicketId !== undefined && card.options.includes(UNBIND_OPTION)

/** #888 D1: what the owner must fill in when choosing one option: words, files, or both, and what to write. */
export interface DecisionInput { readonly kind: 'text' | 'file' | 'text+file'; readonly prompt: string }
export const INPUT_KINDS: readonly string[] = ['text', 'file', 'text+file']
export const INPUT_PROMPT_MAX = 300
export interface DecisionSpec {
  readonly level: DecisionLevel
  readonly options: readonly string[]
  readonly recommended: string
  /** #888 D1: per option, what the owner must fill in to choose it. Absent when no option needs input. */
  readonly inputs?: Readonly<Record<string, DecisionInput>>
}

/** #888 D1: whether any option needs the owner to fill something in (derived, never stored). */
export const needsInput = (card: Pick<DecisionSpec, 'inputs'>): boolean => card.inputs !== undefined && Object.keys(card.inputs).length > 0
/** #888 D1: whether the recommended option needs input (derived, never stored); such a card has no one-click approval. */
export const recommendedNeedsInput = (card: Pick<DecisionSpec, 'inputs' | 'recommended'>): boolean => card.recommended !== '' && card.inputs !== undefined && Object.prototype.hasOwnProperty.call(card.inputs, card.recommended)
/** #888 D1: what choosing `option` requires, if anything. */
export const inputFor = (card: Pick<DecisionSpec, 'inputs'>, option: string): DecisionInput | undefined => card.inputs !== undefined && Object.prototype.hasOwnProperty.call(card.inputs, option) ? card.inputs[option] : undefined

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
/** Control characters other than a tab. */
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/

/**
 * #888 D1: read the `inputs` of a card against its options. A missing or empty object means none; anything malformed is a
 * reason to refuse the whole card.
 */
export function parseInputs(raw: unknown, options: readonly string[]): { ok: true; inputs?: Record<string, DecisionInput> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'inputs must be an object keyed by option' }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) return { ok: false, error: 'inputs must be a plain object keyed by option' }
  const keys = Object.keys(raw)
  if (keys.length === 0) return { ok: true }
  const inputs: Record<string, DecisionInput> = {}
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: `inputs cannot use the key ${key}` }
    if (!options.includes(key)) return { ok: false, error: `each inputs key must be one of the options, copied exactly (${key.slice(0, 60)})` }
    const entry = (raw as Record<string, unknown>)[key]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { ok: false, error: `inputs for ${key.slice(0, 60)} must be { kind, prompt }` }
    const { kind, prompt } = entry as { kind?: unknown; prompt?: unknown }
    if (typeof kind !== 'string' || !INPUT_KINDS.includes(kind)) return { ok: false, error: 'an input kind must be text, file or text+file' }
    const text = typeof prompt === 'string' ? prompt.trim() : ''
    if (text === '' || text.length > INPUT_PROMPT_MAX) return { ok: false, error: `an input prompt is required, at most ${String(INPUT_PROMPT_MAX)} characters` }
    if (CONTROL.test(text)) return { ok: false, error: 'an input prompt cannot hold control characters' }
    inputs[key] = { kind: kind as DecisionInput['kind'], prompt: text }
  }
  return { ok: true, inputs }
}
/** A file on a card (C8): staged on this host's file channel, granted to the team; `ref` is its "[A2A file] v1 …" line. */
export interface DecisionFile { readonly sha256: string; readonly size: number; readonly name: string; readonly ref: string }
/** How many files a card, or a decision on it, carries at most (the file channel's per-send limit). */
export const DECISION_FILES_MAX = 16
/** #888 D3: an owner's words on a decision, at most (the same limit as answering a ticket's question). */
export const DECISION_NOTE_MAX = 20_000
/** #929 / #951 S1b: an owner's withdrawal reason on a decision card, at most. */
export const DECISION_WITHDRAW_REASON_MAX = 500
export interface StoredCard extends DecisionSpec {
  readonly id: string
  readonly question: string
  readonly reason?: string
  readonly source: 'router' | 'observer' | 'assistant' | 'ticket' | 'health' | 'tool' | 'outbound' | 'staffing' | 'sender' | 'peer-channel' | 'blueprint'
  readonly by: string
  readonly ticketId?: string
  /** #1125: optional open ticket a router/observer card relates to (kept separate from `ticketId`, which is exclusively for `source: 'ticket'` question cards). */
  readonly relatedTicketId?: string
  /** Host-owned target of a #1330 health decision. */
  readonly orphanStop?: { readonly ticketId: string; readonly assignmentId: string; readonly reason: string }
  /** #1125: when a newer card supersedes this card, persisted durably so seats never act on stale cards. */
  readonly supersededBy?: { readonly cardId: string; readonly at: string; readonly by: string; readonly reason?: string }
  /** #1125: optional back-pointer naming the card this replacement card superseded. */
  readonly supersedes?: string
  /** Server-owned immutable payload of an outbound approval, never supplied by the recovery caller. */
  readonly outbound?: { readonly ticketId: string; readonly address: string; readonly text: string; readonly team: string; readonly title: string; readonly files?: readonly DecisionFile[] }
  readonly at: string
  /** Files the proposer put on the card (C8). */
  readonly files?: readonly DecisionFile[]
  readonly observerBinding?: ObserverCardBinding
  /** #909 §2.3 B2: immutable host-owned canonical capability/tool binding persisted on credential-audit cards (never inside DecisionSpec). */
  readonly credentialBinding?: CredentialCardBinding
  /** A credential card's record of accesses (see {@link withAccess}), and how many there were. */
  readonly accesses?: readonly CardAccess[]
  readonly accessCount?: number
  readonly observerDecision?: ObserverDecision
  readonly ownerDecisionAttempt?: { readonly at: string; readonly generation: string; readonly option?: number; readonly kind?: 'decide' | 'withdraw'; readonly reason?: string }
  /** `by` is absent only on the owner's own decision: `host` is the automatic one (#888 D5), `delegate` (#1248, with its name) one taken by an owner delegate. */
  readonly decided?: { readonly at: string; readonly text: string; readonly triggerId?: string; readonly files?: readonly DecisionFile[]; readonly by?: 'host' | 'observer' | 'delegate'; readonly delegate?: string; readonly orphanStopReason?: string; /** #935 review: the chosen option's position in `options`, recorded when an option was chosen (absent for words only, and on older records). */ readonly option?: number }
  /** #929 / #951 S1b: this waiting card was withdrawn with an explicit reason (never treated as decided). */
  readonly withdrawn?: CardWithdrawal
  /** The host closed this card as 「知道了」 on a timeout (owner 2026-11-23): the audit record; it stays when the owner decides again. */
  readonly autoAck?: { readonly at: string; readonly by: 'host'; readonly rule: 'credential-ack-timeout'; readonly minutes: number }
  /**
   * #888 D5: the host took the recommendation on the owner's setting (written before `decided`, which carries the same at).
   * It is not the owner's decision: the owner may decide again, and the same question may be asked again.
   */
  readonly autoApproved?: { readonly at: string; readonly by: 'host'; readonly rule: 'auto-approve'; readonly minutes: number; readonly deliveryId: string; readonly deliveredAt?: string }
}

/** Who withdrew a card: the owner, or (#1248, with its name) an owner delegate acting for them. */
export type CardWithdrawer = { readonly by: 'owner' } | { readonly by: 'delegate'; readonly delegate: string }
export type CardWithdrawal = (CardWithdrawer | { readonly by: 'host' }) & { readonly at: string; readonly reason: string; /** The ticket question generation (attention id) that was withdrawn; absent on older records and outbound cards. */ readonly questionVersion?: string }
export const withdrawerOf = (delegate: string | undefined): CardWithdrawer => delegate === undefined ? { by: 'owner' } : { by: 'delegate', delegate }

/** One access a summary card stands for. */
export interface CardAccess {
  readonly at: string; readonly tool: string; readonly kinds: readonly string[]; readonly preview: string
  /** #1474: the call id of the `run_code` program this access was made inside, when it was counted with that program's card. */
  readonly root?: string
}
/** How long an access kept on a summary card may wait to be written, so a burst of them is one write. */
export const ACCESS_WRITE_MS = 1_000
/** How many of the accesses it stands for a summary card keeps, the newest. */
export const ACCESSES_KEPT = 50

/**
 * #1474: a card's accesses with one more: the newest {@link ACCESSES_KEPT} of those no program dispatched, and every one a
 * program did. Those are the calls a program's card lists, one access each and at most a handful; the block option reads
 * them, so a run of repeats on the card never pushes them out.
 */
const withAccess = (accesses: readonly CardAccess[] | undefined, access: CardAccess): CardAccess[] => {
  const all = [...(accesses ?? []), access]
  const plain = all.filter(a => a.root === undefined)
  const dropped = new Set(plain.slice(0, Math.max(0, plain.length - ACCESSES_KEPT)))
  return all.filter(a => !dropped.has(a))
}
/** The proposer name of the card that stands for a session's accesses while its credential cards are at the limit. */
export const CREDENTIAL_FULL_BY = 'credential-full:'
export const isCredentialSummary = (card: Pick<StoredCard, 'source' | 'by'>): boolean => card.source === 'health' && card.by.startsWith(CREDENTIAL_FULL_BY)

/** The decision text of a credential-access card the host closed on its timeout. */
export const AUTO_ACK_TEXT = '决定：知道了（超时自动）'

/**
 * The host closed this card as「知道了」on the timeout and that is still its decision: the autoAck record stays when the
 * owner decides again, so a later owner decision, even in the same millisecond, is the owner's (#938 review B1).
 */
export function hostAcknowledged(card: StoredCard): boolean {
  return card.autoAck !== undefined && card.decided !== undefined && card.decided.at === card.autoAck.at && card.decided.text === AUTO_ACK_TEXT
}

/** #888 D5: the decided text of a card the host took on the owner's setting (its first line stays 决定：<option>). */
export const autoApprovedText = (option: string): string => `决定：${option}\n说明：宿主按属主设置自动采纳推荐项（非属主本人）`
/** #888 D5: whether a card's decision is still the host's automatic one (not the owner's own). */
// #894 review B2: told apart by who decided, not by time (the owner may decide in the same millisecond).
export const autoDecided = (card: StoredCard): boolean => card.autoApproved !== undefined && card.decided?.by === 'host'

/** Whether a level may be approved with one click. Absent a level the card is treated as P1, which may not. */
export const oneClick = (level: DecisionLevel): boolean => level === 'P2' || level === 'P3'

/**
 * Read a card's options, recommendation and level.
 * @param raw - `{ options, recommended, level? }`.
 * @returns the card's spec, or what is wrong with it.
 */
export function parseDecision(raw: { options?: unknown; recommended?: unknown; level?: unknown; inputs?: unknown }): DecisionSpec | string {
  const options = Array.isArray(raw.options) ? raw.options.filter((o): o is string => typeof o === 'string').map(o => o.trim()).filter(o => o !== '') : []
  if (options.length < OPTIONS_MIN || options.length > OPTIONS_MAX || options.some(o => o.length > OPTION_MAX)) return `a decision needs ${String(OPTIONS_MIN)} to ${String(OPTIONS_MAX)} options of at most ${String(OPTION_MAX)} characters`
  if (new Set(options).size !== options.length) return 'the options must differ from each other'
  const recommended = typeof raw.recommended === 'string' ? raw.recommended.trim() : ''
  if (!options.includes(recommended)) return 'recommended must be one of the options, copied exactly'
  if (raw.level !== undefined && raw.level !== null && raw.level !== '' && !LEVELS.includes(String(raw.level))) return 'level must be P0, P1, P2 or P3'
  const inputs = parseInputs(raw.inputs, options)
  if (!inputs.ok) return inputs.error
  return { level: (LEVELS.includes(String(raw.level)) ? raw.level : 'P1') as DecisionLevel, options, recommended, ...(inputs.inputs !== undefined ? { inputs: inputs.inputs } : {}) }
}

/** #923: an option's stable id on its card: its position, o1..o6 (a card's options never change once it is raised). */
export const optionId = (index: number): string => `o${String(index + 1)}`

/**
 * #923: the option a decider means: the option's exact text first, then its id (`o2`), then its 1-based number (`2`).
 * @param options - the card's options.
 * @param value - what the decider sent.
 * @returns the option's text, or undefined when it names none.
 */
export function resolveOption(options: readonly string[], value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 ? options[value - 1] : undefined
  if (typeof value !== 'string') return undefined
  if (options.includes(value)) return value
  const text = value.trim()
  if (options.includes(text)) return text
  const m = /^o?(\d{1,2})$/i.exec(text)
  if (m === null) return undefined
  const n = Number(m[1])
  return n >= 1 ? options[n - 1] : undefined
}

/** #923: what a listing adds to a card so a decider can name an option by id: the ids, and the recommendation's. */
export function optionIds(card: { readonly options?: readonly string[]; readonly recommended?: string }): { optionIds: string[]; recommendedId?: string } {
  const options = card.options ?? []
  const at = card.recommended !== undefined && card.recommended !== '' ? options.indexOf(card.recommended) : -1
  return { optionIds: options.map((_, index) => optionId(index)), ...(at >= 0 ? { recommendedId: optionId(at) } : {}) }
}

/** The stable id of a member's question on a ticket: a new question is a new card. */
export const ticketCardId = (ticketId: string, question: string): string => `t-${createHash('sha256').update(`${ticketId}\n${question}`).digest('hex').slice(0, 12)}`

/** The owner's files on a decision (C8): `[A2A file] v1 …` reference lines, at most DECISION_FILES_MAX. */
export function decisionFiles(files: unknown): { ok: true; files: DecisionFile[] } | { ok: false; code: string; error: string } {
  const lines = files === undefined || files === null ? [] : Array.isArray(files) ? files.map(f => String(f).trim()) : [String(files)]
  if (lines.length > DECISION_FILES_MAX) return { ok: false, code: 'files', error: `a decision carries at most ${String(DECISION_FILES_MAX)} files` }
  const attached: DecisionFile[] = []
  for (const line of lines) {
    const ref = parseFileRef(line)
    if (ref === undefined) return { ok: false, code: 'files', error: 'each file must be an "[A2A file] v1 …" reference line' }
    attached.push({ sha256: ref.sha256, size: ref.size, name: ref.name, ref: line })
  }
  return { ok: true, files: attached }
}

/** A bound card must retain its authorization fields exactly as saved. Older ticket questions may lack a recommendation. */
function validRestoredObserverCard(card: StoredCard): boolean {
  if (!validObserverCardState(card)) return false
  if (card.observerBinding === undefined) return true
  const { options, level, recommended, inputs } = card
  const minimum = card.source === 'ticket' ? 1 : OPTIONS_MIN
  return typeof card.question === 'string' && card.question.trim() !== '' && LEVELS.includes(level)
    && options.length >= minimum && options.length <= OPTIONS_MAX && new Set(options).size === options.length
    && options.every(option => typeof option === 'string' && option !== '' && option === option.trim() && option.length <= OPTION_MAX)
    && (options.includes(recommended) || card.source === 'ticket' && recommended === '')
    && inputs !== null && parseInputs(inputs, options).ok
}

export class DecisionBook {
  private cards: StoredCard[]
  private readonly observerStorageReadable: boolean
  /**
   * @param path - the file the cards live in.
   * @param ticketOpen - whether a ticket is still open: a member's card waits only as long as its ticket.
   * @param now - the clock, in milliseconds.
   * @param observerArmed - whether the team's saved policy already requires a decision book.
   */
  constructor(private readonly path: string, private readonly ticketOpen: (ticketId: string) => boolean = () => true, private readonly now: () => number = () => Date.now(), observerArmed = false) {
    let loaded: StoredCard[] = []
    let readable = true
    try {
      loaded = JSON.parse(readFileSync(path, 'utf8')) as StoredCard[]
    } catch (error) {
      // An armed policy or the permanent initialization marker means a missing book is lost history.
      readable = (error as NodeJS.ErrnoException).code === 'ENOENT' && !observerArmed && !existsSync(this.observerMarker)
    }
    this.cards = Array.isArray(loaded) ? loaded.filter(card => card !== null && typeof card === 'object' && typeof card.id === 'string' && validRestoredObserverCard(card)) : []
    this.observerStorageReadable = readable && Array.isArray(loaded) && this.cards.length === loaded.length
      && new Set(this.cards.map(card => card.id)).size === this.cards.length
    if (observerArmed && this.observerStorageReady) {
      try { this.initializeObserverHistory() } catch { this.observerStorageReadable = false }
    }
  }

  private get observerMarker(): string { return this.path + '.observer-initialized' }

  get observerStorageReady(): boolean {
    return this.observerStorageReadable && (!existsSync(this.observerMarker) || existsSync(this.path))
  }

  /** Establish a durable empty book on first enable. Keep the marker across disable and re-enable. */
  initializeObserverHistory(): void {
    if (!this.observerStorageReady) throw new Error('decision book unreadable')
    if (existsSync(this.observerMarker)) return
    if (!existsSync(this.path)) this.save()
    writeFileSync(this.observerMarker, 'observer-history-v1', { mode: 0o600, flag: 'wx', flush: true })
  }

  /**
   * Drop what no longer matters: a decided card past {@link DECIDED_KEEP_MS} or beyond the newest {@link DECIDED_KEEP_MAX},
   * and a member's undecided card whose ticket has ended. A card still waiting for the owner is never dropped.
   * @returns how many cards were dropped.
   */
  /** T8: told after a card is raised, decided or withdrawn (the host pushes the router's and observer's to the market). */
  onChange?: (event: 'created' | 'decided' | 'dropped', card: StoredCard) => void
  private changed(event: 'created' | 'decided' | 'dropped', card: StoredCard | undefined): void {
    if (card === undefined || this.onChange === undefined) return
    try { this.onChange(event, card) } catch { /* the book never fails on a listener */ }
  }

  prune(): number {
    const cutoff = this.now() - DECIDED_KEEP_MS
    const closedAt = (card: StoredCard): string | undefined => card.decided?.at ?? card.withdrawn?.at ?? card.supersededBy?.at
    const closed = this.cards.filter(card => closedAt(card) !== undefined).sort((a, b) => closedAt(b)!.localeCompare(closedAt(a)!))
    const keepClosed = new Set(closed.filter(card => Date.parse(closedAt(card)!) >= cutoff).slice(0, DECIDED_KEEP_MAX).map(card => card.id))
    const before = this.cards.length
    const keepObserverSince = this.now() - 24 * 3_600_000
    this.cards = this.cards.filter(card => (card.orphanStop !== undefined && this.ticketOpen(card.orphanStop.ticketId)) || card.observerDecision !== undefined && (card.observerDecision.state === 'pending' || card.observerDecision.state === 'attempting' || Date.parse(card.observerDecision.at) > keepObserverSince) || (closedAt(card) !== undefined ? keepClosed.has(card.id) : card.source !== 'ticket' || card.ticketId === undefined || this.ticketOpen(card.ticketId)))
    return before - this.cards.length
  }

  /** Accesses kept on a card that are not on disk yet. Cleared only by a write that happened. */
  private unwritten = false
  private writeTimer: ReturnType<typeof setTimeout> | undefined
  private writeFailures = 0
  private writeFailed: ((error: unknown) => void) | undefined
  private closed = false

  /** Write what is waiting to be written, now. */
  flush(): void {
    if (this.unwritten) this.save()
  }

  /** The host starts again after {@link close}: what is waiting is tried again. */
  resume(): void {
    this.closed = false
    if (this.unwritten) this.saveSoon()
  }

  /** The host stops: write what is waiting, and try no more after it, whether or not that write happens. */
  close(): void {
    this.closed = true
    clearTimeout(this.writeTimer)
    this.writeTimer = undefined
    this.flush()
  }

  /** Try the waiting write later; after a failure, less often, down to once a minute. */
  private saveSoon(): void {
    if (this.writeTimer !== undefined || this.closed) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      try { this.flush() } catch (error) {
        // Only the first failure of a run is reported.
        if (this.writeFailures++ === 0) this.writeFailed?.(error)
        this.saveSoon()
      }
    }, Math.min(ACCESS_WRITE_MS * 2 ** this.writeFailures, 60_000))
    this.writeTimer.unref?.()
  }

  private save(): void {
    if (!this.observerStorageReady) throw new Error('decision book unreadable')
    this.prune()
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp-${randomUUID()}`
    try { writeFileSync(temporary, JSON.stringify(this.cards), { mode: 0o600, flag: 'wx', flush: true }); renameSync(temporary, this.path) } catch (error) {
      try { rmSync(temporary, { force: true }) } catch { /* The original write failure determines the result. */ }
      throw error
    }
    // This write carried whatever was waiting.
    this.unwritten = false
    this.writeFailures = 0
    clearTimeout(this.writeTimer)
    this.writeTimer = undefined
  }

  get(id: string): StoredCard | undefined { return this.cards.find(card => card.id === id) }
  /** Recovery reads the actual retained decision, never a stale process copy or a host note. */
  retainedForRecovery(id:string):StoredCard|undefined {
    try{const raw=readFileSync(this.path,'utf8');if(Buffer.byteLength(raw)>4*1024*1024)return undefined;const cards:unknown=JSON.parse(raw);if(!Array.isArray(cards))return undefined;const matches=cards.filter(c=>c&&typeof c==='object'&&c.id===id);return matches.length===1?structuredClone(matches[0] as StoredCard):undefined}catch{return undefined}
  }

  /** A file on a card, put there by its proposer or with the owner's decision: what the owner may download (C8). */
  fileOf(id: string, sha256: string): DecisionFile | undefined {
    const card = this.get(id)
    return [...(card?.files ?? []), ...(card?.decided?.files ?? [])].find(file => file.sha256 === sha256)
  }
  open(): StoredCard[] { return this.cards.filter(card => card.decided === undefined && card.withdrawn === undefined && card.supersededBy === undefined && card.ownerDecisionAttempt === undefined) }
  /** #1125 S2: read-only copy of all retained decision cards (open, decided, withdrawn, superseded) for team search. */
  list(): readonly StoredCard[] { return this.cards.slice() }

  /** Cards the host closed on a timeout since \`sinceMs\` that the owner has not decided since (they may still decide). */
  autoAcked(sinceMs: number): StoredCard[] {
    return this.cards.filter(card => card.autoAck !== undefined && card.withdrawn === undefined && card.supersededBy === undefined && card.decided?.text === AUTO_ACK_TEXT && Date.parse(card.autoAck.at) >= sinceMs)
  }

  /** #888 D5: cards the host took automatically since `sinceMs` that the owner has not decided since (they may still decide). */
  autoApprovedSince(sinceMs: number): StoredCard[] {
    return this.cards.filter(card => card.withdrawn === undefined && card.supersededBy === undefined && autoDecided(card) && Date.parse(card.autoApproved!.at) >= sinceMs)
  }
  /** #888 D5: how many cards the host took automatically since `sinceMs` (the hourly cap). */
  autoApprovedCount(sinceMs: number): number {
    return this.cards.filter(card => card.autoApproved !== undefined && Date.parse(card.autoApproved.at) >= sinceMs).length
  }
  /** #888 D5: cards whose automatic decision is recorded but not yet decided or not yet told to the proposer (restart). */
  autoUnfinished(): StoredCard[] {
    return this.cards.filter(card => card.autoApproved !== undefined && card.withdrawn === undefined && card.supersededBy === undefined && card.autoApproved.deliveredAt === undefined && (card.decided === undefined || autoDecided(card)))
  }
  /** #888 D5 step 1: record the automatic decision (durable) before the card is decided. */
  autoApproveRecord(id: string, at: string, minutes: number, deliveryId: string): boolean {
    const card = this.cards.find(c => c.id === id && c.decided === undefined && c.withdrawn === undefined && c.supersededBy === undefined && c.ownerDecisionAttempt === undefined && c.autoApproved === undefined)
    if (card === undefined) return false
    this.cards = this.cards.map(c => c.id === id ? { ...c, autoApproved: { at, by: 'host', rule: 'auto-approve', minutes, deliveryId } } : c)
    this.save()
    return true
  }
  /** #888 D5 step 2: decide it with the recommendation, at the recorded time. */
  autoApproveDecide(id: string): boolean {
    const card = this.cards.find(c => c.id === id && c.decided === undefined && c.withdrawn === undefined && c.supersededBy === undefined && c.ownerDecisionAttempt === undefined && c.autoApproved !== undefined)
    if (card === undefined) return false
    this.cards = this.cards.map(c => c.id === id ? { ...c, decided: { at: card.autoApproved!.at, text: autoApprovedText(card.recommended), by: 'host', ...(card.options.indexOf(card.recommended) >= 0 ? { option: card.options.indexOf(card.recommended) } : {}) } } : c)
    this.save()
    this.changed('decided', this.get(id))
    return true
  }
  /** #888 D5 step 3: the proposer was told. */
  autoApproveDelivered(id: string, at: string): void {
    this.cards = this.cards.map(c => c.id === id && c.autoApproved !== undefined ? { ...c, autoApproved: { ...c.autoApproved, deliveredAt: at } } : c)
    this.save()
  }

  /** Close an undecided card as 「知道了」 on a timeout, with the audit record (who, which rule, when, after how long). */
  autoAcknowledge(id: string, at: string, minutes: number): boolean {
    const card = this.cards.find(c => c.id === id && c.decided === undefined && c.withdrawn === undefined && c.supersededBy === undefined)
    if (card === undefined) return false
    this.cards = this.cards.map(c => c.id === id ? { ...c, decided: { at, text: AUTO_ACK_TEXT }, autoAck: { at, by: 'host', rule: 'credential-ack-timeout', minutes } } : c)
    this.save()
    this.changed('decided', this.get(id))
    return true
  }

  /**
   * Keeps one more access on an open summary card; `reason` rewrites the card's words for the new count. The write waits
   * up to {@link ACCESS_WRITE_MS} (or goes with the next one); `failed` hears a write that did not happen.
   */
  recordAccess(id: string, access: CardAccess, reason: (count: number) => string, failed?: (error: unknown) => void): boolean {
    const card = this.open().find(c => c.id === id)
    if (card === undefined) return false
    const accessCount = (card.accessCount ?? 0) + 1
    this.cards = this.cards.map(c => c.id === id ? { ...c, accesses: [...(c.accesses ?? []), access].slice(-ACCESSES_KEPT), accessCount, reason: reason(accessCount) } : c)
    this.unwritten = true
    this.writeFailed = failed
    this.saveSoon()
    return true
  }

  /**
   * #1296: fold one more access into an already-decided card (a credential card decided「知道了」keeps tallying the same
   * key). The words callback reads the old reason plus the tally, and the card carries the repeat count and the last time;
   * the new count is returned, 0 when the card is gone (the caller then raises a fresh one). With `failed`, the write waits
   * like {@link recordAccess}'s, so a burst of repeats is one write, and `failed` hears a write that did not happen (#1474).
   */
  noteRepeat(id: string, access: CardAccess, words: (old: { reason?: string; count: number; lastAt: string }) => string, failed?: (error: unknown) => void): number {
    const card = this.cards.find(c => c.id === id)
    if (card === undefined) return 0
    // The raise itself was the first access: a card that never carried a tally is already at 1, not 0.
    const count = (card.accessCount ?? 1) + 1
    this.cards = this.cards.map(c => c.id === id
      ? { ...c, accesses: withAccess(c.accesses, access), accessCount: count, reason: words({ reason: c.reason, count, lastAt: access.at }) }
      : c)
    if (failed === undefined) this.save()
    else { this.unwritten = true; this.writeFailed = failed; this.saveSoon() }
    return count
  }

  /**
   * #1474: keep a call a program dispatched on the program's card, decided or not: the access is kept with the others (see
   * {@link withAccess}) and `words` rewrites the card's words to show it. The card's tally of repeats is left as it is.
   * False, with nothing kept, when the card is gone or `words` has no room for the call. A call the words already show
   * (they come back unchanged) adds no access, so the card's accesses that carry a root are the calls it lists. The write waits like
   * {@link recordAccess}'s, so a program's burst of calls is one write; `failed` hears a write that did not happen.
   */
  noteInside(id: string, access: CardAccess, words: (reason: string | undefined) => string | undefined, failed?: (error: unknown) => void): boolean {
    const card = this.cards.find(c => c.id === id)
    if (card === undefined) return false
    const reason = words(card.reason)
    if (reason === undefined) return false
    if (reason === card.reason) return true
    this.cards = this.cards.map(c => c.id === id ? { ...c, accesses: withAccess(c.accesses, access), reason } : c)
    this.unwritten = true
    this.writeFailed = failed
    this.saveSoon()
    return true
  }

  /** The newest decided card of one proposer, if any (a declined tool request is not raised again for a while). */
  lastDecided(source: StoredCard['source'], by: string): StoredCard | undefined {
    return this.cards.filter(card => card.source === source && card.by === by && card.decided !== undefined).sort((a, b) => b.decided!.at.localeCompare(a.decided!.at))[0]
  }

  orphanStopCards(): StoredCard[] { return this.cards.filter(card => card.source === 'health' && card.orphanStop !== undefined) }

  /** A card of the router's or an observer's own. An identical open question returns the existing card. */
  propose(input: { source: 'router' | 'observer' | 'assistant' | 'health' | 'tool' | 'outbound' | 'staffing' | 'sender' | 'peer-channel' | 'blueprint'; by: string; question: string; reason?: string; spec: DecisionSpec; at: string; files?: readonly DecisionFile[]; outbound?: StoredCard['outbound']; observerTarget?: ObserverCardBinding['target']; credentialBinding?: CredentialCardBinding; supersedes?: string; relatedTicketId?: string; orphanStop?: StoredCard['orphanStop'] }): { ok: true; id: string; reused?: true; superseded?: string } | { ok: false; code: string; error: string } {
    const question = input.question.trim()
    if (question === '' || question.length > QUESTION_MAX) return { ok: false, code: 'question', error: `question is required, at most ${String(QUESTION_MAX)} characters` }
    // #888 D2: only the router's and an observer's own cards may ask the owner to fill something in; host-fixed cards never.
    if (input.spec.inputs !== undefined && input.source !== 'router' && input.source !== 'observer') return { ok: false, code: 'inputs', error: 'this kind of card takes no inputs' }
    const supersedeId = typeof input.supersedes === 'string' && input.supersedes.trim() !== '' ? input.supersedes.trim() : undefined
    let oldCard: StoredCard | undefined
    if (supersedeId !== undefined) {
      if (input.source !== 'router' && input.source !== 'observer') return { ok: false, code: 'cannot-supersede', error: 'only router or observer proposals may supersede a decision card' }
      oldCard = this.get(supersedeId)
      if (oldCard === undefined) return { ok: false, code: 'unknown-card', error: 'no decision card has that id to supersede' }
      if (oldCard.source !== 'router' && oldCard.source !== 'observer') return { ok: false, code: 'cannot-supersede', error: 'only router or observer decision cards may be superseded' }
      if (oldCard.supersededBy !== undefined) return { ok: false, code: 'already-superseded', error: `card ${oldCard.id} was already superseded by ${oldCard.supersededBy.cardId}` }
      if (oldCard.ownerDecisionAttempt !== undefined) return { ok: false, code: 'stale', error: `card ${oldCard.id} has an owner decision in progress` }
    }
    // Design owner-reporting R5: a choice the owner decided is final; the same question gets that decision back.
    // Only recommendations (router, observer): a health reminder may come back with its problem, a tool or outbound card has its own rule.
    const final = (source: StoredCard['source']): boolean => source === 'router' || source === 'observer'
    // #888 D5: a decision the host took automatically is not the owner's; only the owner's own is final.
    const decided = !final(input.source) ? undefined : this.cards.filter(card => card.decided !== undefined && !autoDecided(card) && card.supersededBy === undefined && final(card.source) && card.question === question).sort((a, b) => b.decided!.at.localeCompare(a.decided!.at))[0]
    if (decided !== undefined && decided.id !== oldCard?.id) return { ok: false, code: 'decided', error: `the owner already decided this (${decided.decided!.at.slice(0, 10)}): ${decided.decided!.text}. A decision is final: act on it, do not ask again.` }
    const mine = this.open().filter(card => card.source === input.source && card.by === input.by)
    const repeated = mine.find(card => card.id !== oldCard?.id && card.question === question && (input.source !== 'peer-channel' ||
      JSON.stringify(card.observerBinding?.target) === JSON.stringify(input.observerTarget)))
    if (repeated !== undefined) return { ok: true, id: repeated.id, reused: true }
    const openCountAfterSupersede = oldCard !== undefined && mine.some(card => card.id === oldCard!.id) ? mine.length - 1 : mine.length
    if (openCountAfterSupersede >= OPEN_CARDS_MAX) return { ok: false, code: 'too-many-open', error: `you already have ${String(mine.length)} decisions waiting for the owner` }
    const id = `d-${randomUUID()}`
    const relatedTicketId = typeof input.relatedTicketId === 'string' && input.relatedTicketId.trim() !== ''
      ? input.relatedTicketId.trim()
      : oldCard?.relatedTicketId
    const created: StoredCard = {
      id, question,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      source: input.source, by: input.by, at: input.at, ...input.spec,
      ...(relatedTicketId !== undefined ? { relatedTicketId } : {}),
      ...(input.orphanStop !== undefined ? { orphanStop: input.orphanStop } : {}),
      ...(oldCard !== undefined ? { supersedes: oldCard.id } : {}),
      ...(input.observerTarget === undefined ? {} : { observerBinding: { generation: randomUUID(), createdAt: input.at, proposer: input.by, target: input.observerTarget } }),
      ...(input.credentialBinding !== undefined ? { credentialBinding: { ...input.credentialBinding } } : {}),
      ...(input.outbound !== undefined ? { outbound: { ...input.outbound } } : {}),
      ...(input.files !== undefined && input.files.length > 0 ? { files: input.files } : {}),
    }
    if (oldCard !== undefined) {
      const wasOldOpen = oldCard.decided === undefined && oldCard.withdrawn === undefined
      const supersededMeta: NonNullable<StoredCard['supersededBy']> = {
        cardId: id, at: input.at, by: input.by,
        ...(input.reason !== undefined && input.reason.trim() !== '' ? { reason: input.reason.trim() } : {}),
      }
      this.replaceCards([...this.cards.map(card => card.id === oldCard!.id ? { ...card, supersededBy: supersededMeta } : card), created])
      if (wasOldOpen) this.changed('dropped', this.get(oldCard.id))
      this.changed('created', this.get(id))
      return { ok: true, id, superseded: oldCard.id }
    }
    this.replaceCards([...this.cards, created])
    this.changed('created', this.get(id))
    return { ok: true, id }
  }

  /** The card of a member's question on a ticket. */
  forTicket(input: { ticketId: string; by: string; question: string; spec: DecisionSpec; at: string; files?: readonly DecisionFile[]; questionVersion?: string; newQuestion?: boolean; archivePreviousWithdrawn?: CardWithdrawal & { readonly questionVersion: string } }): void {
    const id = ticketCardId(input.ticketId, input.question)
    const previous = this.get(id)
    if (previous !== undefined && (input.questionVersion === undefined || !input.newQuestion && previous.observerBinding?.target.kind === 'ticket-answer' && previous.observerBinding.target.questionVersion === input.questionVersion
      && JSON.stringify([previous.level, previous.options, previous.recommended, previous.inputs, previous.by]) === JSON.stringify([input.spec.level, input.spec.options, input.spec.recommended, input.spec.inputs, input.by]))) return
    // Keep a previous observer decision (or durably persisted prior-generation withdrawal) for history while the legacy card ID points to the newly opened question.
    const next = this.cards.flatMap(card => {
      if (card.id !== id) return [card]
      if (card.observerDecision !== undefined) return [{ ...card, id: card.observerDecision.id }]
      if (input.archivePreviousWithdrawn !== undefined) {
        const { ownerDecisionAttempt: _claim, ...rest } = card
        const archiveId = `${card.id}@${input.archivePreviousWithdrawn.questionVersion}`
        return [{ ...rest, id: archiveId, withdrawn: { ...input.archivePreviousWithdrawn } }]
      }
      return []
    })
    const binding: ObserverCardBinding | undefined = input.questionVersion === undefined ? undefined : {
      generation: randomUUID(), createdAt: input.at, proposer: input.by,
      target: { kind: 'ticket-answer', ticketId: input.ticketId, questionVersion: input.questionVersion, member: input.by },
    }
    this.replaceCards([...next, { id, question: input.question, source: 'ticket', by: input.by, ticketId: input.ticketId, at: input.at, ...input.spec,
      ...(binding === undefined ? {} : { observerBinding: binding }), ...(input.files !== undefined && input.files.length > 0 ? { files: input.files } : {}) }])
  }

  private replaceCards(next: StoredCard[]): void {
    const previous = this.cards
    this.cards = next
    try { this.save() } catch (error) { this.cards = previous; throw error }
  }

  /** One append-only validation intent per delegated attempt; final effects stay in the decision book.
   * Written before commit. Refused attempts survive card pruning; no card text or reason is copied.
   */
  auditObserverAttempt(card: StoredCard | undefined, input: { id: string; session: string; role: string; at: string; generation: unknown; option: unknown; reason: unknown; verdict: string }): void {
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    const text = (value: unknown) => typeof value === 'string' ? value : ''
    const row = { at: input.at, session: input.session, role: input.role, verdict: input.verdict,
      cardId: card?.id ?? null, requestedIdHash: hash(input.id), generation: card?.observerBinding?.generation ?? null,
      generationHash: hash(text(input.generation)), optionHash: hash(text(input.option)), reasonHash: hash(text(input.reason)),
      cardHash: card === undefined ? null : hash(JSON.stringify({ source: card.source, by: card.by, question: card.question, options: card.options, level: card.level, binding: card.observerBinding })),
    }
    mkdirSync(dirname(this.path), { recursive: true })
    appendFileSync(this.path + '.observer-attempts.jsonl', JSON.stringify(row) + '\n', { mode: 0o600, flush: true })
  }

  observerHistory(): StoredCard[] { return this.cards.filter(card => card.observerDecision !== undefined) }

  reserveOwnerDecision(card: StoredCard, at: string, option?: number, kind?: 'decide' | 'withdraw', reason?: string): boolean {
    const current = this.get(card.id)
    if (current?.observerBinding === undefined || current.observerBinding.generation !== card.observerBinding?.generation
      || current.decided !== undefined || current.withdrawn !== undefined || current.supersededBy !== undefined || current.ownerDecisionAttempt !== undefined) return false
    const attempt = { at, generation: current.observerBinding.generation, ...(option !== undefined ? { option } : {}), ...(kind !== undefined ? { kind } : {}), ...(reason !== undefined ? { reason } : {}) }
    this.replaceCards(this.cards.map(row => row === current ? { ...row, ownerDecisionAttempt: attempt } : row))
    return true
  }

  /** #929 / #951 S1b: release a withdraw-only owner reservation when the ticket update fails before committing. */
  releaseOwnerWithdrawReservation(id: string, generation: string): boolean {
    const current = this.get(id)
    if (current?.ownerDecisionAttempt === undefined || current.ownerDecisionAttempt.kind !== 'withdraw'
      || current.ownerDecisionAttempt.generation !== generation
      || current.decided !== undefined || current.withdrawn !== undefined) return false
    this.replaceCards(this.cards.map(row => {
      if (row !== current) return row
      const { ownerDecisionAttempt: _claim, ...rest } = row
      return rest
    }))
    return true
  }

  commitObserverDecision(card: StoredCard, decision: ObserverDecision): boolean {
    if (!this.observerStorageReady || card.decided !== undefined || card.withdrawn !== undefined || card.supersededBy !== undefined || card.ownerDecisionAttempt !== undefined || card.autoApproved !== undefined || this.get(card.id) !== card || card.observerBinding?.generation !== decision.generation) return false
    const decided = { at: decision.at, by: 'observer' as const, option: decision.option, text: '决定：' + card.options[decision.option] }
    const recorded = { ...card, decided, observerDecision: decision }
    this.replaceCards(this.cards.map(row => row === card ? recorded : row))
    this.changed('decided', recorded)
    return true
  }

  updateObserverDecision(card: StoredCard, decision: ObserverDecision): boolean {
    if (!this.observerStorageReady || this.get(card.id) !== card || card.observerDecision?.id !== decision.id) return false
    // Updating delivery or the local correction does not produce another market event.
    this.replaceCards(this.cards.map(row => row === card ? { ...row, observerDecision: decision } : row))
    return true
  }

  /** Take an undecided card back (reliability R7: a problem that went away recalls its reminder). */
  withdraw(id: string): void {
    const card = this.cards.find(c => c.id === id && c.decided === undefined && c.withdrawn === undefined && c.supersededBy === undefined)
    if (card !== undefined) {
      this.cards = this.cards.filter(c => c.id !== id)
      this.save()
      this.changed('dropped', card)
    }
  }

  /** #929 / #951 S1b: the owner withdraws a waiting card with an explicit reason; persists state `withdrawn` and notifies listeners as `dropped`. */
  ownerWithdraw(id: string, withdrawn: NonNullable<StoredCard['withdrawn']>, fallback?: Omit<StoredCard, 'decided' | 'withdrawn'>): void {
    const known = this.cards.some(card => card.id === id)
    this.replaceCards(known ? this.cards.map(card => {
      if (card.id !== id) return card
      const { ownerDecisionAttempt: _claim, ...previous } = card
      return { ...previous, withdrawn }
    }) : [...this.cards, ...(fallback !== undefined ? [{ ...fallback, withdrawn }] : [])])
    this.changed('dropped', this.get(id))
  }

  /** Record what was decided; a question that had no card gets one, so it cannot be answered twice. */
  decide(id: string, decided: NonNullable<StoredCard['decided']>, fallback?: Omit<StoredCard, 'decided'>): void {
    const known = this.cards.some(card => card.id === id)
    this.replaceCards(known ? this.cards.map(card => {
      if (card.id !== id) return card
      const { ownerDecisionAttempt: _claim, ...previous } = card
      return { ...previous, decided }
    }) : [...this.cards, ...(fallback !== undefined ? [{ ...fallback, decided }] : [])])
    this.changed('decided', this.get(id))
  }
}
