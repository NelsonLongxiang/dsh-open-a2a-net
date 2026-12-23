// @vitest-environment jsdom
/** #931 R2c: the team page's 助理调用: the team's a2a_user calls as text, fixed fields only, left out when the host cannot list them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ASSISTANT_CALLS_REFRESH_MS, ASSISTANT_CALLS_SHOWN, callOf, createAssistantCallsGroup } from '../src/wb-assistant-calls.ts'
import { createSuperagentPane, type SaState, type SuperagentPaneDeps } from '../src/wb-superagent.ts'

const XSS = '<img src=x onerror="window.__pwned=1">'
const DIGEST = '0123456789abcdef0123456789abcdef'
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const call = (over: Record<string, unknown> = {}) => ({ at: '2026-12-10T10:00:00.000Z', session: 'session-aaaa1111', command: 'state', target: 'tk-1', argsDigest: DIGEST, ...over })
const words = { ago: (iso: string) => `at ${iso.slice(11, 16)}`, seat: (id: string) => `seat:${id}` }

beforeEach(() => { window.localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-10T10:05:00.000Z')) })
afterEach(() => { vi.useRealTimers() })

describe('a call as the host listed it', () => {
  it('is the fixed fields, and nothing else', () => {
    expect(callOf({ ...call(), secret: 'MARKER', args: { text: 'MARKER' } })).toEqual(call())
    expect(callOf(call({ target: '' }))?.target).toBe('')
  })
  it('takes a command of several words', () => {
    for (const command of ['request status', 'session read', 'session prompt']) expect(callOf(call({ command }))?.command).toBe(command)
  })
  it.each([
    ['no row', null], ['text', 'x'], ['no time', { at: undefined }], ['a time that is not one', { at: 'soon' }], ['a time that is too long', { at: `2026-12-10T10:00:00.000Z${' '.repeat(30)}` }],
    ['no seat', { session: undefined }], ['a seat with markup', { session: XSS }], ['a seat that is too long', { session: 'a'.repeat(101) }],
    ['a command with markup', { command: XSS }], ['an upper-case command', { command: 'State' }], ['no command', { command: undefined }], ['a command with two spaces', { command: 'a  b' }], ['a command that ends in a space', { command: 'state ' }], ['a command too long', { command: 'a'.repeat(33) }],
    ['a target with markup', { target: XSS }], ['a target that is not text', { target: 7 }], ['a target that is too long', { target: 'a'.repeat(121) }],
    ['a digest that is not hex', { argsDigest: 'zz'.repeat(16) }], ['a digest of the wrong length', { argsDigest: 'ab' }], ['no digest', { argsDigest: undefined }],
  ])('leaves out a row with %s', (_name, over) => { expect(callOf(over === null || typeof over === 'string' ? over : call(over))).toBeUndefined() })
})

describe('the group', () => {
  function mount(read: () => Promise<Record<string, unknown>>) {
    const group = createAssistantCallsGroup({ read }, words)
    document.body.replaceChildren(group.root)
    return group
  }

  it('is hidden until the host has answered, then lists the calls newest first as text', async () => {
    const group = mount(async () => ({ ok: true, calls: [call({ command: 'decisions', at: '2026-12-10T10:02:00.000Z' }), call({ command: 'teams', target: '', at: '2026-12-10T10:01:00.000Z' })] }))
    expect(group.root.hidden).toBe(true)
    await group.refresh(); await flush()
    expect(group.root.hidden).toBe(false)
    const cards = [...group.root.querySelectorAll('.wb-sa-call')]
    expect(cards.map(card => (card as HTMLElement).dataset.command)).toEqual(['decisions', 'teams'])
    expect(cards[0]!.textContent).toBe(`at 10:02 · seat:session-aaaa1111 · decisions → tk-1 · 参数摘要 01234567`)
    expect(cards[1]!.textContent).toBe(`at 10:01 · seat:session-aaaa1111 · teams · 参数摘要 01234567`)
    expect([...cards[0]!.querySelectorAll<HTMLElement>('[title]')].map(part => part.title)).toEqual(['2026-12-10T10:02:00.000Z', DIGEST])
    expect(group.count()).toBe(2)
    expect(group.root.textContent).toContain('参数本身不保存')
  })

  it('says so when there is none', async () => {
    const group = mount(async () => ({ ok: true, calls: [] }))
    await group.refresh(); await flush()
    expect(group.root.hidden).toBe(false)
    expect(group.root.textContent).toContain('还没有调用')
  })

  it('shows a row it cannot vouch for as nothing, and no markup becomes an element', async () => {
    const group = mount(async () => ({ ok: true, calls: [call({ session: XSS }), call({ command: XSS }), call(), 7, null] }))
    await group.refresh(); await flush()
    expect(group.root.querySelectorAll('.wb-sa-call')).toHaveLength(1)
    expect(group.root.querySelector('img')).toBeNull()
    expect(group.root.textContent).not.toContain('onerror')
  })

  it('shows the digest, not the arguments: nothing but the eight leading characters of it', async () => {
    const group = mount(async () => ({ ok: true, calls: [call({ args: { text: 'MARKER-BODY' }, text: 'MARKER-BODY' })] }))
    await group.refresh(); await flush()
    expect(group.root.textContent).not.toContain('MARKER-BODY')
    expect(group.root.textContent).toContain('参数摘要 01234567')
    expect(group.root.textContent).not.toContain(DIGEST)
  })

  it('draws at most the most it shows', async () => {
    const group = mount(async () => ({ ok: true, calls: Array.from({ length: ASSISTANT_CALLS_SHOWN + 20 }, (_, i) => call({ target: `tk-${String(i)}` })) }))
    await group.refresh(); await flush()
    expect(group.root.querySelectorAll('.wb-sa-call')).toHaveLength(ASSISTANT_CALLS_SHOWN)
  })

  it.each([
    ['a host that cannot list them', { ok: false, code: 'not-available' }], ['a refusal that carries calls', { ok: false, calls: [call()] }], ['an answer without calls', { ok: true }], ['calls that are not a list', { ok: true, calls: 'x' }], ['a refusal', { error: 'no' }],
  ])('is left out for %s', async (_name, answer) => {
    const group = mount(async () => answer)
    await group.refresh(); await flush()
    expect(group.root.hidden).toBe(true)
    expect(group.count()).toBe(0)
  })

  it('is left out when the read fails, and keeps what it had on a later failure', async () => {
    let n = 0
    const group = mount(async () => { n++; if (n === 2) throw new Error('down'); return { ok: true, calls: [call()] } })
    await group.refresh(); await flush()
    expect(group.count()).toBe(1)
    vi.advanceTimersByTime(ASSISTANT_CALLS_REFRESH_MS + 1)
    await group.refresh(); await flush()
    expect(group.count()).toBe(1)
    expect(group.root.hidden).toBe(false)
  })

  it('reads at most once in the time it allows, and never two at once', async () => {
    let release: (() => void) | undefined
    const read = vi.fn(() => new Promise<Record<string, unknown>>(resolve => { release = () => { resolve({ ok: true, calls: [call()] }) } }))
    const group = mount(read)
    const first = group.refresh(), second = group.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    release?.(); await first; await second
    await group.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(ASSISTANT_CALLS_REFRESH_MS - 1)
    await group.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2)
    const third = group.refresh(); release?.(); await third
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not start a second read while one is still out, however long it takes', async () => {
    let release: (() => void) | undefined
    const read = vi.fn(() => new Promise<Record<string, unknown>>(resolve => { release = () => { resolve({ ok: true, calls: [call()] }) } }))
    const group = mount(read)
    const first = group.refresh()
    vi.advanceTimersByTime(ASSISTANT_CALLS_REFRESH_MS * 3)
    const second = group.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    release?.(); await first; await second
    expect(group.count()).toBe(1)
  })

  it('drops an answer that arrives after the team on view changed, and reads again for the new team', async () => {
    const resolvers: Array<(value: Record<string, unknown>) => void> = []
    const read = vi.fn(() => new Promise<Record<string, unknown>>(resolve => { resolvers.push(resolve) }))
    const group = mount(read)
    const stale = group.refresh()
    group.reset()
    expect(group.root.hidden).toBe(true)
    const fresh = group.refresh()
    expect(read).toHaveBeenCalledTimes(2)
    resolvers[0]!({ ok: true, calls: [call({ command: 'old' })] }); await stale
    expect(group.count()).toBe(0)
    expect(group.root.hidden).toBe(true)
    resolvers[1]!({ ok: true, calls: [call({ command: 'teams' })] }); await fresh
    expect(group.root.querySelectorAll('.wb-sa-call')).toHaveLength(1)
    expect((group.root.querySelector('.wb-sa-call') as HTMLElement).dataset.command).toBe('teams')
  })
})

describe('on the pane', () => {
  const state = (team = ''): SaState => ({
    settings: { canvas: 'team', router: 'session-r', members: ['session-a'], observers: [], acceptMode: 'observe', paused: false, sources: { workbench: true, a2a: false }, remoteMembers: [] },
    policyVersion: 'v1', canvases: ['team'], a2a: { enabled: false, address: null, health: {} }, executor: { bindings: [] }, threads: [], tickets: [], selectedTeam: team,
  } as unknown as SaState)
  function pane(read: () => Promise<Record<string, unknown>>, withDep = true) {
    const deps: SuperagentPaneDeps = { async act() { return { ok: true } }, refresh: () => {}, ...(withDep ? { assistantCalls: { read } } : {}) }
    const p = createSuperagentPane(deps)
    const now = Date.parse('2026-12-10T10:05:00.000Z')
    p.update(state(), [{ id: 'session-aaaa1111', name: '观察者' }] as never, now)
    return { p, now }
  }
  const open = (p: ReturnType<typeof createSuperagentPane>, label: string): void => { [...p.root.querySelectorAll<HTMLButtonElement>('.wb-filter')].find(b => b.textContent === label)!.click() }

  it('is on the 团队 view only, and is read only while that view is on', async () => {
    const read = vi.fn(async () => ({ ok: true, calls: [call()] }))
    const { p, now } = pane(read)
    p.update(state(), [], now); await flush()
    expect(read).not.toHaveBeenCalled()
    open(p, '团队')
    p.update(state(), [{ id: 'session-aaaa1111', name: '观察者' }] as never, now + 1000); await flush()
    expect(read).toHaveBeenCalledTimes(1)
    expect(p.root.textContent).toContain('助理调用')
    expect(p.root.textContent).toContain('观察者（aaaa1111） ')
    expect(p.root.querySelectorAll('.wb-sa-call')).toHaveLength(1)
    open(p, '工单')
    expect(p.root.textContent).not.toContain('助理调用')
  })

  it('is absent on a host that does not offer it', async () => {
    const { p, now } = pane(async () => ({ ok: true, calls: [call()] }), false)
    open(p, '团队')
    p.update(state(), [], now + 1000); await flush()
    expect(p.root.textContent).not.toContain('助理调用')
  })

  it('forgets what it showed when the team on view changes', async () => {
    let team = 'one'
    const read = vi.fn(async () => ({ ok: true, calls: [call({ command: team })] }))
    const { p, now } = pane(read)
    open(p, '团队')
    p.update(state('one'), [], now + 1000); await flush()
    expect(p.root.querySelector<HTMLElement>('.wb-sa-call')?.dataset.command).toBe('one')
    team = 'two'
    p.update(state('two'), [], now + 2000)
    await flush()
    expect(p.root.querySelector('.wb-sa-call')?.getAttribute('data-command')).toBe('two')
    expect(read).toHaveBeenCalledTimes(2)
  })
})
