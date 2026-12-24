/**
 * #931 R2c: the team page's 助理调用 — the `a2a_user` calls this team's assistant made, newest first: when, which seat, which
 * command, what it named, and a short digest of its arguments (the arguments themselves are not kept anywhere). The host lists
 * only this team's calls; this view shows only the fixed fields it checks, as text.
 * @module
 */
type Json = Record<string, unknown>

export interface AssistantCallsDeps {
  /** GET /__dsh_a2a/superagent/assistant-calls for the team on view. */
  read(): Promise<Json>
}

export interface AssistantCallRow { readonly at: string; readonly session: string; readonly command: string; readonly target: string; readonly argsDigest: string }

export interface AssistantCallsGroup {
  readonly root: HTMLElement
  /** Reads again, at most once in `REFRESH_MS` and never two at once; an answer for a team no longer on view is dropped. */
  refresh(): Promise<void>
  /** The team on view changed: what was shown belongs to the other team. */
  reset(): void
  /** How many calls are shown. */
  count(): number
}

/** How long a read is good for. */
export const ASSISTANT_CALLS_REFRESH_MS = 30_000
/** The most rows drawn. */
export const ASSISTANT_CALLS_SHOWN = 50

const SESSION = /^[A-Za-z0-9._-]{1,100}$/
/** A command name: words with one space between them (`request status`, `session prompt`), at most 32 characters. */
const COMMAND = /^(?=.{1,32}$)[a-z][a-z_]*(?: [a-z][a-z_]*)*$/
const DIGEST = /^[0-9a-f]{32}$/
const TARGET = /^[A-Za-z0-9_.:-]{0,120}$/

/** A call as the host listed it, or undefined when a field is missing or odd (it is then not shown). */
export function callOf(raw: unknown): AssistantCallRow | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Json
  if (typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at)) || r.at.length > 40) return undefined
  if (typeof r.session !== 'string' || !SESSION.test(r.session)) return undefined
  if (typeof r.command !== 'string' || !COMMAND.test(r.command)) return undefined
  if (typeof r.target !== 'string' || !TARGET.test(r.target)) return undefined
  if (typeof r.argsDigest !== 'string' || !DIGEST.test(r.argsDigest)) return undefined
  return { at: r.at, session: r.session, command: r.command, target: r.target, argsDigest: r.argsDigest }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * @param deps - the read.
 * @param words - how a time and a seat are written (the pane's own: "5m 前", "名字（短码）").
 */
export function createAssistantCallsGroup(deps: AssistantCallsDeps, words: { readonly ago: (iso: string) => string; readonly seat: (session: string) => string }): AssistantCallsGroup {
  const root = el('div', 'wb-led-group wb-sa-calls')
  root.dataset.group = 'assistant-calls'
  root.hidden = true
  let rows: readonly AssistantCallRow[] = []
  let readAt = 0
  let generation = 0
  let reading: Promise<void> | undefined

  function draw(): void {
    root.replaceChildren()
    const head = el('div', 'wb-led-group-head')
    head.append(el('span', undefined, '助理调用'), el('span', 'wb-led-group-hint', String(rows.length)))
    root.appendChild(head)
    root.appendChild(el('div', 'wb-sa-hint', '观察者通过 a2a_user 做过的事，最新的在前。只记谁、什么时候、哪个子命令、指向谁，以及参数的摘要；参数本身不保存。'))
    if (rows.length === 0) root.appendChild(el('div', 'wb-sa-hint', '还没有调用'))
    for (const row of rows.slice(0, ASSISTANT_CALLS_SHOWN)) {
      const card = el('div', 'wb-led-card wb-sa-call')
      card.dataset.command = row.command
      const when = el('span', 'wb-sa-call-when', words.ago(row.at))
      when.title = row.at
      const digest = el('span', 'wb-sa-call-digest', `参数摘要 ${row.argsDigest.slice(0, 8)}`)
      digest.title = row.argsDigest
      card.append(when, document.createTextNode(' · '), el('span', 'wb-sa-call-seat', words.seat(row.session)), document.createTextNode(' · '), el('span', 'wb-sa-call-command', row.command))
      if (row.target !== '') card.append(document.createTextNode(' → '), el('span', 'wb-sa-call-target', row.target))
      card.append(document.createTextNode(' · '), digest)
      root.appendChild(card)
    }
  }

  async function load(asked: number): Promise<void> {
    let out: Json
    try { out = await deps.read() } catch { return }
    if (asked !== generation) return
    // A host that does not serve it (an older one), or one that cannot read the audit, leaves the group out.
    if (out.ok !== true || !Array.isArray(out.calls)) { rows = []; root.hidden = true; return }
    rows = out.calls.flatMap(raw => { const row = callOf(raw); return row === undefined ? [] : [row] })
    root.hidden = false
    draw()
  }

  return {
    root,
    refresh(): Promise<void> {
      if (reading !== undefined) return reading
      if (Date.now() - readAt < ASSISTANT_CALLS_REFRESH_MS) return Promise.resolve()
      readAt = Date.now()
      const asked = generation
      reading = load(asked).finally(() => { reading = undefined })
      return reading
    },
    reset(): void { generation++; rows = []; readAt = 0; reading = undefined; root.hidden = true; root.replaceChildren() },
    count: () => rows.length,
  }
}
