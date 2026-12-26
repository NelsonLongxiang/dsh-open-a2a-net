// @vitest-environment jsdom
/** #931 5f: the owner's 团队助理能做什么: shown to the owner only, everything off at first, a write permission asks first, and what is shown after a save is what the host holds. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ASSISTANT_SCOPE_GROUPS, ASSISTANT_SCOPE_REFRESH_MS, createAssistantScopeSection } from '../src/wb-assistant-scope.ts'
import { createSuperagentPane, type SaState, type SuperagentPaneDeps } from '../src/wb-superagent.ts'

type Json = Record<string, unknown>
const COMMANDS = ASSISTANT_SCOPE_GROUPS.flatMap(group => group.items.map(item => item.command))
const WRITES = ['request', 'answer', 'decide', 'session prompt', 'api']
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const view = (scope: Json | null, over: Json = {}) => ({ status: 200, body: { ok: true, scope, active: scope?.enabled === true, commands: COMMANDS.map(command => ({ command, category: 'x' })), ...over } })

beforeEach(() => { window.localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z')) })
afterEach(() => { vi.useRealTimers() })

function mount(initial: Json | null = null, over: { agree?: boolean; saveAnswer?: Json; read?: () => Promise<{ status: number; body: Json }> } = {}) {
  const held: { scope: Json | null } = { scope: initial }
  const asked: string[] = []
  const saved: Json[] = []
  const world = { agree: over.agree ?? true }
  const read = vi.fn(over.read ?? (async () => view(held.scope)))
  const section = createAssistantScopeSection({
    read,
    save: async scope => { saved.push(scope); const answer = over.saveAnswer ?? { ok: true }; if (answer.ok === true) held.scope = { ...scope, armedAt: '2026-12-10T10:00:00.000Z' }; return answer },
    confirm: text => { asked.push(text); return world.agree },
  })
  document.body.replaceChildren(section.root)
  return { section, asked, saved, read, held, world }
}
const box = (root: Element, command: string): HTMLInputElement => root.querySelector<HTMLInputElement>(`[data-command="${command}"] input`)!
const master = (root: Element): HTMLInputElement => root.querySelector<HTMLInputElement>('[data-master] input')!
const click = (input: HTMLInputElement): void => { input.click() }
const saveButton = (root: Element): HTMLButtonElement => [...root.querySelectorAll('button')].find(b => b.textContent === '保存助理权限')!
const now = (root: Element): string => root.querySelector('.wb-sa-scope-now')?.textContent ?? ''
const open = async (m: ReturnType<typeof mount>) => { await m.section.refresh(); await flush() }

describe('who sees it', () => {
  it('is not on the page until the host has answered the owner', async () => {
    const m = mount()
    expect(m.section.root.hidden).toBe(true)
    await open(m)
    expect(m.section.root.hidden).toBe(false)
    expect(m.section.root.textContent).toContain('团队助理能做什么')
  })
  it.each([
    ['no browser login', { status: 401, body: { ok: false, code: 'owner-proof' } }], ['someone who is not the owner', { status: 403, body: { ok: false } }], ['a host without the route', { status: 404, body: {} }],
    ['an answer that is not ok', { status: 200, body: { ok: false, commands: [{ command: 'decide' }] } }], ['an answer without commands', { status: 200, body: { ok: true } }], ['a refusal that carries commands', { status: 403, body: { ok: true, commands: [{ command: 'decide' }] } }],
  ])('leaves nothing on the page for %s', async (_name, answer) => {
    const m = mount(null, { read: async () => answer })
    await open(m)
    expect(m.section.root.hidden).toBe(true)
    expect(m.section.root.textContent).toBe('')
    expect(m.section.root.querySelectorAll('input')).toHaveLength(0)
  })
  it('takes it off the page when the owner is no longer logged in', async () => {
    let ok = true
    const m = mount(null, { read: async () => ok ? view(null) : { status: 401, body: {} } })
    await open(m)
    ok = false
    vi.advanceTimersByTime(ASSISTANT_SCOPE_REFRESH_MS + 1)
    await open(m)
    expect(m.section.root.hidden).toBe(true)
    expect(m.section.root.textContent).toBe('')
  })
})

describe('what it shows', () => {
  it('has everything off when the owner never set it, and says so', async () => {
    const m = mount()
    await open(m)
    const inputs = [...m.section.root.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
    expect(inputs).toHaveLength(COMMANDS.length + 1)
    expect(inputs.some(input => input.checked)).toBe(false)
    expect(now(m.section.root)).toContain('当前生效：关闭')
  })
  it('groups the commands, each with a sentence on what it lets the assistant do', async () => {
    const m = mount()
    await open(m)
    for (const group of ASSISTANT_SCOPE_GROUPS) {
      expect(m.section.root.textContent).toContain(group.title)
      for (const item of group.items) expect(m.section.root.textContent).toContain(item.says)
    }
    expect(ASSISTANT_SCOPE_GROUPS.map(group => group.title)).toEqual(['看团队情况', '读会话', '提需求和留言', '决卡', '往会话发话', '调用本队接口'])
  })
  it('asks before giving exactly the permissions that write', () => {
    expect(ASSISTANT_SCOPE_GROUPS.flatMap(group => group.items).filter(item => item.confirm !== undefined).map(item => item.command)).toEqual(WRITES)
  })
  it('shows what is in force: the ticked commands by name', async () => {
    const m = mount({ enabled: true, allow: ['state', 'decide'], armedAt: '2026-12-10T09:00:00.000Z' })
    await open(m)
    expect(master(m.section.root).checked).toBe(true)
    expect(box(m.section.root, 'state').checked).toBe(true)
    expect(box(m.section.root, 'decide').checked).toBe(true)
    expect(box(m.section.root, 'session prompt').checked).toBe(false)
    expect(now(m.section.root)).toContain('当前生效：开启')
    expect(now(m.section.root)).toContain('在办的事、替你决卡')
  })
  it('goes by what the host says is in force, not by what is saved', async () => {
    const m = mount(null, { read: async () => view({ enabled: true, allow: ['state'] }, { active: false }) })
    await open(m)
    expect(now(m.section.root)).toContain('当前生效：关闭')
  })
  it('shows only what the host offers, and a command it has no words for under its own name, which asks first', async () => {
    const m = mount(null, { read: async () => view(null, { commands: [{ command: 'state' }, { command: 'brand new' }, 7, null] }) })
    await open(m)
    expect([...m.section.root.querySelectorAll<HTMLElement>('[data-command]')].map(row => row.dataset.command)).toEqual(['state', 'brand new'])
    expect(m.section.root.textContent).toContain('其他')
    click(box(m.section.root, 'brand new'))
    expect(m.asked).toHaveLength(1)
    expect(m.asked[0]).toContain('brand new')
  })
})

describe('asking before a write permission', () => {
  it('ticks a read without asking', async () => {
    const m = mount()
    await open(m)
    for (const command of COMMANDS.filter(c => !WRITES.includes(c))) { click(box(m.section.root, command)); expect(box(m.section.root, command).checked).toBe(true) }
    expect(m.asked).toEqual([])
  })
  it.each(WRITES)('asks when %s is ticked, saying what it will let the assistant do', async command => {
    const m = mount()
    await open(m)
    click(box(m.section.root, command))
    expect(m.asked).toHaveLength(1)
    expect(m.asked[0]).toContain('打开后，团队助理')
    expect(box(m.section.root, command).checked).toBe(true)
    click(box(m.section.root, command))
    expect(m.asked).toHaveLength(1)
  })
  it.each(WRITES)('leaves %s unticked when the owner says no', async command => {
    const m = mount(null, { agree: false })
    await open(m)
    click(box(m.section.root, command))
    expect(box(m.section.root, command).checked).toBe(false)
    click(saveButton(m.section.root)); await flush()
    expect(m.saved[0]).toEqual({ enabled: false, allow: [] })
  })
  it('asks again after a permission was taken back and given once more', async () => {
    const m = mount()
    await open(m)
    click(box(m.section.root, 'decide')); click(box(m.section.root, 'decide')); click(box(m.section.root, 'decide'))
    expect(m.asked).toHaveLength(2)
  })
  it('asks when the switch is turned on over write permissions saved earlier, and stays off on no', async () => {
    const m = mount({ enabled: false, allow: ['state', 'decide', 'session prompt'] }, { agree: false })
    await open(m)
    click(master(m.section.root))
    expect(m.asked).toHaveLength(1)
    expect(m.asked[0]).toContain('替你决卡、给队友发话')
    expect(master(m.section.root).checked).toBe(false)
    m.world.agree = true
    click(master(m.section.root))
    expect(master(m.section.root).checked).toBe(true)
  })
  it('does not ask twice for what was just agreed, nor for turning it off, nor when only reads are ticked', async () => {
    const m = mount()
    await open(m)
    click(box(m.section.root, 'decide'))
    click(master(m.section.root))
    click(master(m.section.root))
    expect(m.asked).toHaveLength(1)
    const reads = mount({ enabled: false, allow: ['state'] })
    await open(reads)
    click(master(reads.section.root))
    expect(reads.asked).toEqual([])
  })
})

describe('saving', () => {
  it('sends the switch and the ticked commands, then shows what the host holds', async () => {
    const m = mount()
    await open(m)
    click(box(m.section.root, 'state')); click(box(m.section.root, 'session prompt')); click(master(m.section.root))
    click(saveButton(m.section.root)); await flush()
    expect(m.saved).toEqual([{ enabled: true, allow: ['state', 'session prompt'] }])
    expect(m.read).toHaveBeenCalledTimes(2)
    expect(now(m.section.root)).toContain('当前生效：开启')
    expect(now(m.section.root)).toContain('在办的事、给队友发话')
    expect(m.section.root.textContent).toContain('已保存')
  })
  it('shows what the host holds even when it differs from what was ticked', async () => {
    const m = mount()
    await open(m)
    click(box(m.section.root, 'state')); click(master(m.section.root))
    m.read.mockImplementation(async () => view({ enabled: true, allow: ['teams'] }))
    click(saveButton(m.section.root)); await flush()
    expect(box(m.section.root, 'state').checked).toBe(false)
    expect(box(m.section.root, 'teams').checked).toBe(true)
  })
  it('keeps what this page does not show: a command set by other means and api write paths', async () => {
    const m = mount({ enabled: true, allow: ['future_cmd', 'api', 'state'], apiWriteAllow: ['/__dsh_a2a/x'] })
    await open(m)
    click(box(m.section.root, 'teams'))
    click(saveButton(m.section.root)); await flush()
    expect(m.saved[0]).toEqual({ enabled: true, allow: ['future_cmd', 'teams', 'state', 'api'], apiWriteAllow: ['/__dsh_a2a/x'] })
    // Unticking api drops apiWriteAllow so the host never rejects a stale write list without api.
    click(box(m.section.root, 'api'))
    click(saveButton(m.section.root)); await flush()
    expect(m.saved[1]).toEqual({ enabled: true, allow: ['future_cmd', 'teams', 'state'] })
  })
  it('turns it all off with the switch, keeping the ticks for next time', async () => {
    const m = mount({ enabled: true, allow: ['state'] })
    await open(m)
    click(master(m.section.root))
    click(saveButton(m.section.root)); await flush()
    expect(m.saved[0]).toEqual({ enabled: false, allow: ['state'] })
    expect(now(m.section.root)).toContain('当前生效：关闭')
  })
  it('says why when the host refuses, and keeps the ticks', async () => {
    const m = mount(null, { saveAnswer: { ok: false, error: '请先登录' } })
    await open(m)
    click(box(m.section.root, 'state'))
    click(saveButton(m.section.root)); await flush()
    expect(m.section.root.textContent).toContain('没有保存：请先登录')
    expect(box(m.section.root, 'state').checked).toBe(true)
    expect(saveButton(m.section.root).disabled).toBe(false)
    expect(m.read).toHaveBeenCalledTimes(1)
  })
  it('sends one save however many times the button is pressed while it is out', async () => {
    const m = mount()
    await open(m)
    const button = saveButton(m.section.root)
    const said = (): (string | null | undefined)[] => [...m.section.root.querySelectorAll('.wb-sa-scope-note')].map(note => note.textContent)
    button.click(); button.click()
    expect(said()).toEqual(['正在保存…'])
    await flush()
    expect(m.saved).toHaveLength(1)
    expect(said()).toEqual(['已保存，上面是宿主现在生效的值'])
  })
})

describe('reading again', () => {
  it('does not draw over boxes the owner is ticking', async () => {
    const m = mount()
    await open(m)
    click(box(m.section.root, 'state'))
    vi.advanceTimersByTime(ASSISTANT_SCOPE_REFRESH_MS + 1)
    await open(m)
    expect(box(m.section.root, 'state').checked).toBe(true)
    expect(m.read).toHaveBeenCalledTimes(1)
  })
  it('does not draw over a box ticked while a read was out', async () => {
    let release: (() => void) | undefined
    let first = true
    const m = mount(null, { read: () => { if (first) { first = false; return Promise.resolve(view(null)) } return new Promise(resolve => { release = () => { resolve(view(null)) } }) } })
    await open(m)
    vi.advanceTimersByTime(ASSISTANT_SCOPE_REFRESH_MS + 1)
    const pending = m.section.refresh()
    click(box(m.section.root, 'state'))
    release?.(); await pending; await flush()
    expect(box(m.section.root, 'state').checked).toBe(true)
  })
  it('reads at most once in the time it allows', async () => {
    const m = mount()
    await open(m); await open(m)
    expect(m.read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(ASSISTANT_SCOPE_REFRESH_MS + 1)
    await open(m)
    expect(m.read).toHaveBeenCalledTimes(2)
  })
  it('drops the old team\'s answer when the team on view changes', async () => {
    const resolvers: Array<(value: { status: number; body: Json }) => void> = []
    const m = mount(null, { read: () => new Promise(resolve => { resolvers.push(resolve) }) })
    const stale = m.section.refresh()
    m.section.reset()
    const fresh = m.section.refresh()
    resolvers[0]!(view({ enabled: true, allow: ['decide'] })); await stale; await flush()
    expect(m.section.root.hidden).toBe(true)
    resolvers[1]!(view({ enabled: true, allow: ['teams'] })); await fresh; await flush()
    expect(box(m.section.root, 'teams').checked).toBe(true)
    expect(box(m.section.root, 'decide').checked).toBe(false)
  })
})

describe('on the settings view', () => {
  const state = (team = ''): SaState => ({
    settings: { canvas: 'team', router: 'session-r', members: ['session-a'], observers: [], acceptMode: 'observe', paused: false, sources: { workbench: true, a2a: false }, remoteMembers: [] },
    policyVersion: 'v1', canvases: ['team'], a2a: { enabled: false, address: null, health: {} }, executor: { bindings: [] }, threads: [], tickets: [], selectedTeam: team,
  } as unknown as SaState)
  function pane(read: () => Promise<{ status: number; body: Json }>, withDep = true) {
    const acts: Json[] = []
    const refresh = vi.fn()
    const deps: SuperagentPaneDeps = { async act(body) { acts.push(body); return { ok: true } }, refresh, ...(withDep ? { assistantScope: { read, confirm: () => true } } : {}) }
    const p = createSuperagentPane(deps)
    const at = Date.parse('2026-12-10T10:00:00.000Z')
    p.update(state(), [], at)
    const to = (label: string): void => { [...p.root.querySelectorAll<HTMLButtonElement>('.wb-filter')].find(b => b.textContent === label)!.click() }
    return { p, acts, refresh, at, to }
  }

  it('is read only on the 设置 view, and saves through the team settings', async () => {
    const read = vi.fn(async () => view(null))
    const h = pane(read)
    h.p.update(state(), [], h.at + 1000); await flush()
    expect(read).not.toHaveBeenCalled()
    h.to('设置')
    h.p.update(state(), [], h.at + 2000); await flush()
    expect(read).toHaveBeenCalledTimes(1)
    const section = h.p.root.querySelector<HTMLElement>('[data-group="assistant-scope"]')!
    expect(section.hidden).toBe(false)
    click(box(section, 'state'))
    saveButton(section).click(); await flush()
    expect(h.acts).toEqual([{ action: 'settings', settings: { assistantScope: { enabled: false, allow: ['state'] } } }])
    expect(h.refresh).toHaveBeenCalled()
  })
  it('shows nothing to someone who is not the owner', async () => {
    const h = pane(async () => ({ status: 401, body: {} }))
    h.to('设置')
    h.p.update(state(), [], h.at + 1000); await flush()
    expect(h.p.root.textContent).not.toContain('团队助理能做什么')
  })
  it('is absent on a page that does not offer it', async () => {
    const h = pane(async () => view(null), false)
    h.to('设置')
    h.p.update(state(), [], h.at + 1000); await flush()
    expect(h.p.root.textContent).not.toContain('团队助理能做什么')
  })
  it('reads the new team\'s when the team on view changes', async () => {
    const read = vi.fn(async () => view(null))
    const h = pane(read)
    h.to('设置')
    h.p.update(state('one'), [], h.at + 1000); await flush()
    h.p.update(state('two'), [], h.at + 2000); await flush()
    expect(read).toHaveBeenCalledTimes(2)
  })
})
