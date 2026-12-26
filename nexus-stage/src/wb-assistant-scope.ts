/**
 * #931 5f: the team settings' 团队助理能做什么 — the owner's `assistantScope`: one switch, and one box per command the
 * assistant may be given, grouped and said in plain words. Everything is off until the owner turns it on; a box that lets the
 * assistant write asks once more before it is ticked.
 *
 * Only the owner's own browser sees it: the section reads a route that refuses everyone else, and stays out of the page until
 * that read succeeds. The host checks the write again.
 * @module nexus-stage/wb-assistant-scope
 */
type Json = Record<string, unknown>

export interface ScopeItem { readonly command: string; readonly label: string; readonly says: string; /** Set: ticking it asks first, with these words. */ readonly confirm?: string }
export interface ScopeGroup { readonly title: string; readonly items: readonly ScopeItem[] }

export const ASSISTANT_SCOPE_GROUPS: readonly ScopeGroup[] = [
  { title: '看团队情况', items: [
    { command: 'teams', label: '团队概况', says: '看本队的总工是谁、有几个席位、几张在办工单和待决卡。' },
    { command: 'state', label: '在办的事', says: '看在办工单、对话和健康提醒的摘要。' },
    { command: 'decisions', label: '待决的卡', says: '看正在等你拍板的卡。' },
    { command: 'sessions', label: '席位名单', says: '看本队有哪些席位、哪些在线。' },
    { command: 'request status', label: '需求进度', says: '查一条需求办到哪了。' },
  ] },
  { title: '读会话', items: [
    { command: 'context', label: '队友近况', says: '看总工或成员的近况和最近几轮对话。你说的话和凭据会遮掉。' },
    { command: 'session read', label: '读队友会话', says: '读总工或成员最近几轮对话。你说的话和凭据会遮掉。' },
  ] },
  { title: '提需求和留言', items: [
    { command: 'request', label: '提需求', says: '以助理自己的名义提需求，总工会收到，可能派单。', confirm: '打开后，团队助理可以自己提需求，总工收到后可能派单、让成员开始干活。需求署助理的名，不算你提的。' },
    { command: 'answer', label: '给工单留言', says: '在工单上留言。同时打开「决卡」时，还能用选项回答工单上的问题。', confirm: '打开后，团队助理可以在在办工单上留言，做这张单的成员会读到。留言署助理的名。同时打开了「决卡」时，它还能替你回答工单上带选项的问题。' },
  ] },
  { title: '决卡', items: [
    { command: 'decide', label: '替你决卡', says: '按观察者现有的代决规则决一部分决策卡，超出规则的仍归你。', confirm: '打开后，团队助理可以按观察者现有的代决规则替你决定一部分决策卡（超出级别或每小时上限的仍归你）。决定会立即生效，记录署助理的名。' },
  ] },
  { title: '往会话发话', items: [
    { command: 'session prompt', label: '给队友发话', says: '往总工或成员的会话里插一句话。对方看得到是助理说的，不是你；它不能停止会话。', confirm: '打开后，团队助理可以直接往总工或成员的会话里发话：插进正在进行的回合，或排到下一回合，对方会照着继续干。话里写明是助理说的，不算你的指示；它不能停止会话。' },
  ] },
  { title: '调用本队接口', items: [
    { command: 'api', label: '本队只读接口', says: '通过白名单接口读本队概况、工单、待决卡、席位和助理调用记录；读队友会话仍需同时打开「读队友会话」。写接口须代码登记并列入 apiWriteAllow，当前为空。', confirm: '打开后，团队助理可以通过窄白名单接口读取本队的概况、工单、待决卡、席位和助理调用记录（不可触及属主委托、节点运维、画布、交付物、建队器或跨队数据）。' },
  ] },
]

/** A command the host offers that this page has no words for: shown under its own name, and ticking it asks first. */
const unknownItem = (command: string): ScopeItem => ({ command, label: command, says: '这一版页面还没有它的说明。', confirm: `打开后，团队助理可以使用「${command}」。这一版页面还没有它的说明，请先确认它会做什么。` })

export interface AssistantScopeDeps {
  /** GET /__dsh_a2a/superagent/assistant-scope for the team on view: 200 only for the owner's browser. */
  read(): Promise<{ status: number; body: Json }>
  /** Saves the team's settings (the owner's login is checked by the host). */
  save(scope: Json): Promise<Json>
  /** Asks the owner before a write permission is given; the browser's confirm unless a test says otherwise. */
  confirm?(text: string): boolean
}

export interface AssistantScopeSection {
  readonly root: HTMLElement
  /** Reads again, unless the owner has unsaved changes or a read is out. */
  refresh(): Promise<void>
  /** The team on view changed. */
  reset(): void
}

interface Saved { readonly enabled: boolean; readonly allow: readonly string[]; readonly apiWriteAllow?: readonly string[]; readonly armedAt?: string }

export const ASSISTANT_SCOPE_REFRESH_MS = 30_000

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function savedOf(raw: unknown): Saved {
  if (raw === null || typeof raw !== 'object') return { enabled: false, allow: [] }
  const r = raw as Json
  const writes = strings(r.apiWriteAllow)
  return { enabled: r.enabled === true, allow: strings(r.allow), ...(writes.length > 0 ? { apiWriteAllow: writes } : {}), ...(typeof r.armedAt === 'string' ? { armedAt: r.armedAt } : {}) }
}

export function createAssistantScopeSection(deps: AssistantScopeDeps): AssistantScopeSection {
  const root = el('div', 'wb-sa-section wb-sa-scope')
  root.dataset.group = 'assistant-scope'
  root.hidden = true
  const ask = deps.confirm ?? ((text: string): boolean => window.confirm(text))
  let generation = 0
  let reading: Promise<void> | undefined
  let readAt = 0
  let dirty = false
  let saving = false
  let note: { text: string; bad: boolean } | undefined

  function hide(): void { root.hidden = true; root.replaceChildren() }

  function draw(saved: Saved, offered: readonly string[], active: boolean): void {
    root.replaceChildren()
    root.hidden = false
    root.append(el('div', 'wb-kv-k', '团队助理能做什么'), el('div', 'wb-sa-hint', '观察者（团队助理）能用哪些属主命令。默认全部关闭；只有登录了浏览器的属主能看到和修改这一项。'))
    const checkbox = (label: string, checked: boolean): { row: HTMLLabelElement; box: HTMLInputElement } => {
      const row = el('label', 'wb-sa-check')
      const box = el('input')
      box.type = 'checkbox'
      box.checked = checked
      box.setAttribute('aria-label', label)
      row.append(box, document.createTextNode(` ${label}`))
      return { row, box }
    }
    const known = new Set(ASSISTANT_SCOPE_GROUPS.flatMap(group => group.items.map(item => item.command)))
    const extra = offered.filter(command => !known.has(command))
    const groups = [...ASSISTANT_SCOPE_GROUPS.map(group => ({ title: group.title, items: group.items.filter(item => offered.includes(item.command)) })), ...(extra.length > 0 ? [{ title: '其他', items: extra.map(unknownItem) }] : [])]
    const boxes = new Map<string, { box: HTMLInputElement; item: ScopeItem }>()
    /** The write permissions the owner has said yes to while on this form: the switch does not ask for them a second time. */
    const agreed = new Set<string>()
    const master = checkbox('让团队助理使用下面勾选的命令', saved.enabled)
    master.row.dataset.master = 'true'
    master.box.addEventListener('change', () => {
      // Turning the whole thing on gives every ticked write permission at once, those saved earlier too: say which.
      const writes = [...boxes.values()].filter(({ box, item }) => box.checked && item.confirm !== undefined && !agreed.has(item.command)).map(({ item }) => item)
      if (master.box.checked && writes.length > 0) {
        if (!ask(`打开后，团队助理马上拥有这些会改动东西的权限：${writes.map(item => item.label).join('、')}。确定打开吗？`)) { master.box.checked = false; return }
        for (const item of writes) agreed.add(item.command)
      }
      dirty = true
    })
    root.appendChild(master.row)
    for (const group of groups) {
      if (group.items.length === 0) continue
      const box = el('div', 'wb-sa-scope-group')
      box.appendChild(el('div', 'wb-kv-k', group.title))
      for (const item of group.items) {
        const line = checkbox(item.label, saved.allow.includes(item.command))
        line.row.dataset.command = item.command
        line.box.addEventListener('change', () => {
          if (line.box.checked && item.confirm !== undefined) {
            if (!ask(`${item.confirm}\n\n确定打开「${item.label}」吗？`)) { line.box.checked = false; return }
            agreed.add(item.command)
          }
          dirty = true
        })
        boxes.set(item.command, { box: line.box, item })
        box.append(line.row, el('div', 'wb-sa-hint', item.says))
      }
      root.appendChild(box)
    }
    const on = groups.flatMap(group => group.items).filter(item => saved.allow.includes(item.command)).map(item => item.label)
    const since = saved.armedAt !== undefined && !Number.isNaN(Date.parse(saved.armedAt)) ? `（自 ${new Date(saved.armedAt).toLocaleString()}）` : ''
    root.appendChild(el('div', 'wb-sa-hint wb-sa-scope-now', active ? `当前生效：开启${since}，可以：${on.length > 0 ? on.join('、') : '只能查看命令清单'}` : '当前生效：关闭，团队助理用不到任何一项'))
    const save = el('button', 'wb-btn wb-btn-primary', '保存助理权限')
    save.type = 'button'
    save.disabled = saving
    save.addEventListener('click', () => {
      // What this page does not show (a command set by other means, and its write paths) is kept as it was.
      const shown = new Set(boxes.keys())
      const allow = [...saved.allow.filter(command => !shown.has(command)), ...[...boxes].filter(([, { box }]) => box.checked).map(([command]) => command)]
      const scope = { enabled: master.box.checked, allow, ...(saved.apiWriteAllow !== undefined && allow.includes('api') ? { apiWriteAllow: [...saved.apiWriteAllow] } : {}) }
      saving = true
      save.disabled = true
      note = { text: '正在保存…', bad: false }; showNote()
      const asked = generation
      void deps.save(scope).then(
        async out => {
          saving = false
          if (asked !== generation) return
          if (out.ok !== true) { note = { text: `没有保存：${typeof out.error === 'string' ? out.error : '宿主拒绝了这次修改'}`, bad: true }; save.disabled = false; showNote(); return }
          dirty = false
          note = { text: '已保存，上面是宿主现在生效的值', bad: false }
          // Read back what the host holds now, rather than trusting what was ticked.
          await load(asked)
        },
        () => { saving = false; if (asked !== generation) return; note = { text: '没有保存：请求没有发出去', bad: true }; save.disabled = false; showNote() },
      )
    })
    root.appendChild(save)
    showNote()
  }

  function showNote(): void {
    root.querySelector('.wb-sa-scope-note')?.remove()
    if (note === undefined) return
    const line = el('div', `wb-sa-hint wb-sa-scope-note${note.bad ? ' is-danger' : ''}`, note.text)
    line.setAttribute('role', 'status')
    line.setAttribute('aria-live', 'polite')
    root.appendChild(line)
  }

  async function load(asked: number): Promise<void> {
    let answer: { status: number; body: Json }
    try { answer = await deps.read() } catch { return }
    if (asked !== generation) return
    // Anyone but the owner's browser, and a host too old to have the route: the setting is not on the page at all.
    if (answer.status !== 200 || answer.body.ok !== true || !Array.isArray(answer.body.commands)) { hide(); return }
    // Boxes the owner is in the middle of ticking are not drawn over.
    if (dirty) return
    const offered = (answer.body.commands as unknown[]).flatMap(row => row !== null && typeof row === 'object' && typeof (row as Json).command === 'string' ? [(row as Json).command as string] : [])
    draw(savedOf(answer.body.scope), offered, answer.body.active === true)
  }

  return {
    root,
    refresh(): Promise<void> {
      if (reading !== undefined) return reading
      if (dirty || saving || Date.now() - readAt < ASSISTANT_SCOPE_REFRESH_MS) return Promise.resolve()
      readAt = Date.now()
      reading = load(generation).finally(() => { reading = undefined })
      return reading
    },
    reset(): void { generation++; dirty = false; saving = false; note = undefined; readAt = 0; reading = undefined; hide() },
  }
}
