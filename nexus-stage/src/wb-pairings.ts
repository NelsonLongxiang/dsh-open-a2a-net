/**
 * #933: who may act for the owner on this node; on the team tab, or on the hosts tab of a node without superagent. A program
 * that ran `a2a-net user pair` against it waits here: the owner checks the code it shows, reads what it asks for, and allows
 * or refuses it. Those that were allowed stand below, and the owner takes back what is not wanted any more.
 * All of it needs the owner's own browser login, which the host judges. Every text from the host is shown as text.
 * @module
 */
type Json = Record<string, unknown>

export interface PairingRow { readonly id: string; readonly code: string; readonly name: string; readonly days: number; readonly expiresAt: string; readonly state: string; readonly scope?: readonly string[] }
interface DelegateRow { readonly id: string; readonly name: string; readonly created: number; readonly expires: number; readonly revoked: boolean; readonly scope?: readonly string[] }

export interface PairingsDeps {
  /** GET /__dsh_a2a/owner-delegates (its `pairings` and `delegates`). */
  list(): Promise<Json>
  /** POST /__dsh_a2a/owner-delegates with pair-approve, pair-deny or revoke: the host's answer, with the HTTP status. */
  act(body: Json): Promise<{ status: number; body: Json }>
  /** What is shown changed: `waiting()` may say another number. */
  onChange?(): void
  /** Sign in at this host, and come back to that pairing. */
  signIn(id: string): void
}

export interface PairingsBanner {
  readonly root: HTMLElement
  refresh(): Promise<void>
  /** How many pairings wait for the owner. */
  waiting(): number
  /** Bring the pairing an address leads to into sight, or say that it does not wait any more. A read on its way may have begun before it was made: the next one tells. */
  focus(id: string): void
}

/** The pairing an address leads to (`clickLink` in src/owner-clicks.ts); `back` when a login has just sent the browser here. */
export function pairingLink(search: string): { readonly id: string; readonly back: boolean } | undefined {
  const params = new URLSearchParams(search), id = params.get('pairing') ?? ''
  return /^[\w-]{1,64}$/.test(id) ? { id, back: params.has('back') } : undefined
}

/** What an address led to: in the middle of its pane, and the next Tab goes on from there. Its buttons do not get the focus: a stray Enter must not allow anything. */
export function bringIntoSight(row: HTMLElement): void {
  row.classList.add('is-led-to')
  row.tabIndex = -1
  row.scrollIntoView?.({ block: 'center' })
  row.focus({ preventScroll: true })
}

const CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/

/** What each action lets a program do, in plain words. One that is not here is shown by its name. */
export const MAY: Readonly<Record<string, string>> = {
  'state.read': '看这台宿主的状态（会话、团队、来往的活、网络和版本），什么都改不了',
  'session.list': '看会话名单',
  'session.report': '报告它那台机器上的会话在做什么',
  'session.read': '看会话的记录，和它能用的提示词模板',
  'session.files': '看会话文件夹里的文件',
  'disk.read': '查看团队盘、已存文件和版本、冲突及待存状态，不能写入或取得私有工作区',
  'session.handed': '看会话在回话里亲手交给你的那个文件，放在哪儿都行',
  'terminal.read': '查看共享终端清单、当前屏幕和操作账本，不能打字、接手或关停',
  'session.prompt': '给会话发话，算代办的，不算你本人说的',
  'session.owner-voice': '它发的话、它答的提问，都算你本人的',
  'session.owner-deputy': '能替你向会话发话，话前面写明是谁代发的；也能暂停、恢复目标',
  'session.stop': '停下会话正在做的这一轮',
  'session.queue': '看和撤回会话排着的话',
  'session.reset': '把会话原地清空',
  'session.model': '换会话的模型和思考等级',
  'member.accept': '开关团队成员接不接活',
  'team.read': '看团队、成员、工单、决策卡和交付物',
  'decision.decide': '替你定决策卡、答工单里的提问',
  'deliverable.score': '给交付物打分',
  'lesson.read': '看会话的体会',
  'builder.read': '看各团队的成员和规则、本机会话的名字、组队顾问的对话和蓝图',
  'builder.request': '向组队顾问提需求、答它的提问',
  'builder.review': '给待批的蓝图写评审结论',
  'builder.withdraw': '撤回它自己要来的待批蓝图',
}
const OWN_VOICE = 'session.owner-voice'
/** What `session.prompt` adds for one that may speak as the owner. */
const AS_PROXY_TOO = '也能以代办的名义发话'

const scopeOf = (raw: unknown): readonly string[] | undefined => Array.isArray(raw) && raw.every((entry): entry is string => typeof entry === 'string') ? raw : undefined

/** A pairing as the host listed it, or undefined when a field is missing or odd (it is then not shown). */
export function pairingOf(raw: unknown): PairingRow | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Json
  if (typeof r.id !== 'string' || r.id === '' || r.id.length > 64 || typeof r.code !== 'string' || !CODE.test(r.code)) return undefined
  if (typeof r.name !== 'string' || typeof r.days !== 'number' || typeof r.expiresAt !== 'string' || Number.isNaN(Date.parse(r.expiresAt)) || typeof r.state !== 'string') return undefined
  const scope = scopeOf(r.scope)
  return { id: r.id, code: r.code, name: r.name, days: r.days, expiresAt: r.expiresAt, state: r.state, ...(scope === undefined ? {} : { scope }) }
}

/** One that was allowed; `expires` is Infinity for one without an end. What it may do is not guessed: one with a scope that cannot be read is not shown. */
function delegateOf(raw: unknown): DelegateRow[] {
  const r = (raw ?? {}) as Json, scope = scopeOf(r.scope)
  if (typeof r.id !== 'string' || typeof r.name !== 'string' || (r.scope !== undefined && scope === undefined)) return []
  return [{ id: r.id, name: r.name, created: Date.parse(String(r.createdAt)), expires: r.expiresAt === null ? Infinity : Date.parse(String(r.expiresAt)), revoked: typeof r.revokedAt === 'string', ...(scope === undefined ? {} : { scope }) }]
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...inside: Array<string | Node>): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  node.append(...inside)
  return node
}
/** The second press of a double click does nothing: another button may stand there by then. */
const button = (text: string, className: string, press: () => void): HTMLButtonElement => { const made = el('button', `wb-btn ${className}`, text); made.type = 'button'; made.addEventListener('click', event => { if (event.detail < 2) press() }); return made }
/** What happens on which day, where the reader is; empty for a time the host did not give. */
const day = (what: string, ms: number): string => { const at = new Date(ms); return Number.isNaN(ms) ? '' : `${what} ${[at.getFullYear(), at.getMonth() + 1, at.getDate()].map(n => String(n).padStart(2, '0')).join('-')}` }

/** Plain Chinese wording for a single scope action, including parameterized `desk.ask:<name>` scopes. */
function actionWord(action: string, voice: boolean): string {
  if (voice && action === 'session.prompt') return AS_PROXY_TOO
  if (action.startsWith('desk.ask:') && /^[a-z0-9-]{1,32}$/.test(action.slice('desk.ask:'.length))) {
    return `替同事问接待台「${action.slice('desk.ask:'.length)}」，只看同事发来的那一页和使用说明`
  }
  return MAY[action] ?? action
}

/** What a program may do, one line; that its words count as the owner's stands by itself. */
function may(scope: readonly string[] | undefined, lead: string): HTMLElement[] {
  if (scope === undefined) return [el('div', 'wb-sa-hint', `${lead}没有限定，大多数事都能替你做；这台设了控制密钥的话，它还要带上密钥`)]
  const voice = scope.includes(OWN_VOICE), rest = scope.filter(action => action !== OWN_VOICE).map(action => actionWord(action, voice))
  return [...(voice ? [el('div', 'wb-sa-own-voice', MAY[OWN_VOICE]!)] : []), ...(rest.length > 0 || !voice ? [el('div', 'wb-sa-hint', lead + (rest.join(' · ') || '什么也不能做'))] : [])]
}

/** What came of a press; it begins with 没 when it was not done, or when nobody knows. */
function noteLine(text: string): HTMLElement {
  const line = el('div', `wb-sa-hint${text.startsWith('没') ? ' is-danger' : ''}`, text)
  line.setAttribute('role', 'status')
  line.setAttribute('aria-live', 'polite')
  return line
}

interface Row { readonly id: string; readonly says: unknown; make(): HTMLElement }
/** A list whose rows stay in the page as long as they say the same: a press that spans a poll counts, and marked text and the focus stay. */
function rowsIn(list: HTMLElement): (rows: readonly Row[]) => void {
  let drawn = new Map<string, { readonly says: string; readonly node: HTMLElement }>()
  return rows => {
    drawn = new Map(rows.map(({ id, says, make }) => {
      const was = drawn.get(id), now = JSON.stringify(says)
      if (was?.says === now) return [id, was]
      const node = make(); node.dataset.row = id
      return [id, { says: now, node }]
    }))
    const nodes = [...drawn.values()].map(({ node }) => node)
    // What goes is taken out first, so that nothing that stays is moved.
    for (const child of Array.from(list.children)) if (!nodes.includes(child as HTMLElement)) child.remove()
    nodes.forEach((node, at) => { if (list.children[at] !== node) list.insertBefore(node, list.children[at] ?? null) })
  }
}

export function createPairingsBanner(deps: PairingsDeps): PairingsBanner {
  const head = el('div', 'wb-led-group-head', el('span', undefined, '终端配对请求'))
  const hint = el('div', 'wb-sa-hint', '只在你自己的终端里运行了 a2a-net user pair、且终端上显示的短码与这里一致时才允许；允许后该终端获得这台节点的属主代理凭据。')
  const list = el('div', 'wb-sa-pairings-list'), summary = el('summary'), allowed = el('div', 'wb-sa-pairings-list')
  const delegatesPane = el('details', 'wb-sa-pairings', summary, allowed)
  const root = el('div', 'wb-led-group is-warn wb-sa-pairings', head, hint, list, delegatesPane)
  const login = el('div', 'wb-sa-pairing-actions', el('div', 'wb-sa-hint', '这个浏览器还没登录这台节点，登录后才能点「允许」。'), button('去登录', 'wb-btn-primary', () => { const waits = waiting(); deps.signIn((waits.find(r => r.id === led) ?? waits[0]!).id) }))
  hint.after(login)
  root.dataset.group = 'pairings'
  root.hidden = true
  const drawPairings = rowsIn(list), drawDelegates = rowsIn(allowed)
  let rows: PairingRow[] = [], delegates: DelegateRow[] = [], reading: Promise<void> | undefined
  /** Whether the host takes this browser for its owner. */
  let owner = true
  /** The pairing an address leads to, and whether it still has to be brought into sight. */
  let led = '', arriving = false
  /** What came of a press, and which ones the host is still asked about; by the id of the pairing or the delegate. */
  const said = new Map<string, string>(), busy = new Set<string>()
  /** The delegate the owner is asked about once more. */
  let asking = ''
  const waiting = (): PairingRow[] => rows.filter(r => r.state === 'waiting')
  const rowOf = (id: string | undefined): HTMLElement | undefined => Array.from(root.querySelectorAll<HTMLElement>('[data-row]')).find(each => each.dataset.row === id)
  /** A row that grew under a press may end below the edge of the pane. */
  const show = (id: string): void => { rowOf(id)?.scrollIntoView?.({ block: 'nearest' }) }

  function draw(): void {
    const waits = waiting(), at = document.activeElement, within = root.contains(at)
    const asks: Row[] = [
      ...waits.map(r => ({ id: r.id, says: [r, said.get(r.id)], make: () => pairing(r, said.get(r.id)) })),
      ...[...said].filter(([id]) => !waits.some(r => r.id === id) && !delegates.some(d => d.id === id)).map(([id, note]) => ({ id, says: note, make: () => noteLine(note) })),
    ]
    head.hidden = hint.hidden = asks.length === 0
    login.hidden = owner || waits.length === 0
    delegatesPane.hidden = delegates.length === 0
    root.hidden = head.hidden && delegatesPane.hidden
    drawPairings(asks)
    const states = delegates.map(d => ({ d, over: d.revoked ? '已吊销' : d.expires <= Date.now() ? '已过期' : '' }))
    summary.textContent = `已签发的属主委托（${String(states.filter(({ over }) => over === '').length)} 个有效）`
    drawDelegates([...states].sort((a, b) => Number(a.over !== '') - Number(b.over !== '')).map(({ d, over }) => {
      const asked = over === '' && asking === d.id, note = over === '' ? said.get(d.id) : undefined
      return { id: d.id, says: [d, over, asked, note], make: () => delegate(d, over, asked, note) }
    }))
    for (const each of Array.from(root.querySelectorAll<HTMLElement>('[data-row]'))) for (const press of Array.from(each.querySelectorAll('button'))) press.setAttribute('aria-busy', String(busy.has(each.dataset.row!)))
    // A row that was made anew takes its focus along: to itself where that had it, else to the same button, else to its first one.
    if (within && !root.contains(at)) {
      const row = at!.closest<HTMLElement>('[data-row]'), again = rowOf(row?.dataset.row)
      const presses = Array.from(again?.querySelectorAll('button') ?? [])
      if (at === row && again !== undefined) bringIntoSight(again)
      else (presses.find(press => press.textContent === at!.textContent) ?? presses[0] ?? summary).focus({ preventScroll: true })
    }
    deps.onChange?.()
  }

  function pairing(r: PairingRow, note: string | undefined): HTMLElement {
    const which = `「${r.name}」（短码 ${r.code}）`
    return el('div', 'wb-led-card wb-sa-pairing',
      el('div', 'wb-sa-pairing-title', `终端配对请求：${r.name}`), el('div', 'wb-sa-pairing-code', `短码 ${r.code}`), el('div', 'wb-sa-hint', `有效 ${String(r.days)} 天的凭据 · 请求在 ${new Date(r.expiresAt).toTimeString().slice(0, 5)} 前有效`), ...may(r.scope, '它要能：'),
      el('div', 'wb-sa-pairing-actions', button('允许', 'wb-btn-primary', () => { void ask(r.id, 'pair-approve', `允许${which}`, `已允许${which}：终端会自行取走凭据。`) }), button('拒绝', 'is-ghost', () => { void ask(r.id, 'pair-deny', `拒绝${which}`, `已拒绝${which}。`) })), ...(note === undefined ? [] : [noteLine(note)]))
  }

  function delegate(d: DelegateRow, over: string, asked: boolean, note: string | undefined): HTMLElement {
    const id = el('code', 'wb-sa-delegate-id', d.id.slice(0, 8)), dates = [day('签发', d.created), d.expires === Infinity ? '不会到期' : day('到期', d.expires)].filter(each => each !== '').join(' · ')
    id.title = d.id
    const row = el('div', 'wb-led-card wb-sa-pairing', el('div', 'wb-sa-pairing-title', d.name, ' ', id, over === '' ? '' : ` · ${over}`), ...(dates === '' ? [] : [el('div', 'wb-sa-hint', dates)]))
    if (over !== '') return row
    row.append(...may(d.scope, '能：'))
    if (asked) row.append(el('div', 'wb-sa-hint is-danger', '吊销后，用它的程序马上不能再用；还要用就得重新配对。'))
    row.append(asked
      ? el('div', 'wb-sa-pairing-actions', button('取消', 'is-ghost', () => { if (busy.has(d.id)) return; asking = ''; said.delete(d.id); draw() }), button('确认吊销', 'is-danger', () => { void ask(d.id, 'revoke', '吊销') }))
      : el('div', 'wb-sa-pairing-actions', button('吊销', 'is-ghost', () => { asking = d.id; said.delete(d.id); draw(); show(d.id) })), ...(note === undefined ? [] : [noteLine(note)]))
    return row
  }

  /** Have the host do one thing: `what`, in the words for it. Say `done` when it did, else why not, or that no answer came. */
  async function ask(id: string, action: string, what: string, done?: string): Promise<void> {
    if (busy.has(id)) return
    busy.add(id); said.delete(id); draw()
    let why: string | undefined
    try {
      const { status, body } = await deps.act({ action, id })
      if (status !== 200 || body.ok !== true) why = `没能${what}：${status === 401 || status === 403 ? '需要你在这台节点的浏览器里登录后再试' : String(body.error ?? `HTTP ${String(status)}`)}`
    } catch (error) { why = `没等到答复，不知道有没有${what}：${String((error as Error).message ?? error)}` }
    const note = why ?? done
    if (note !== undefined) said.set(id, note)
    // What came of it is what the host's list says from now on; a reading under way may have begun before.
    await reading; await refresh()
    busy.delete(id); if (why === undefined && asking === id) asking = ''
    draw(); if (why !== undefined) show(id)
  }

  async function refresh(): Promise<void> {
    reading ??= (async () => {
      try {
        const body = await deps.list()
        delegates = Array.isArray(body.delegates) ? body.delegates.flatMap(delegateOf) : []
        rows = Array.isArray(body.pairings) ? body.pairings.map(pairingOf).filter((p): p is PairingRow => p !== undefined) : []
        owner = body.owner !== false
      } catch { draw(); return /* keep what is shown; the next tick reads again */ }
      if (arriving && !waiting().some(r => r.id === led) && !said.has(led)) said.set(led, '没有这个配对请求了：已经点过，或者过了 10 分钟。还要的话，在那边重新发起一次。')
      draw()
      const row = arriving ? rowOf(led) : undefined
      if (row !== undefined) { arriving = false; bringIntoSight(row) }
    })().finally(() => { reading = undefined })
    return reading
  }

  return { root, refresh, waiting: () => waiting().length, focus: id => { void Promise.resolve(reading).then(() => { led = id; arriving = true; return refresh() }) } }
}
