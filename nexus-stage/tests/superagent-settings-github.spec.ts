// @vitest-environment jsdom
/** docs/design/superagent-github-issues.md G1, G7: the team page's GitHub section sends only what changed. */
import { describe, expect, it, vi } from 'vitest'
import { buildTeamFields } from '../src/wb-superagent-settings.ts'

const base = { members: [], remoteMembers: [], allowed: { github: ['Owner'] }, sources: { workbench: true, a2a: false, github: false } }
const mount = (s: Record<string, unknown>, sync?: () => void) => {
  const fields = buildTeamFields(s as never, id => id, () => {}, sync)
  const root = document.createElement('div'); root.append(...fields.nodes); document.body.replaceChildren(root)
  return { fields, root, q: <T extends Element>(label: string) => root.querySelector(`[aria-label="${label}"]`) as T }
}

describe('the settings of the team', () => {
  it('every box has its name in sight, one of several lines over it', () => {
    const { root } = mount({ ...base, members: ['a'], observers: ['b'] })
    const boxes = [...root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')]
    expect(boxes.length).toBeGreaterThan(20)
    // Its label says it (what stands in the box itself does not count), or it is the only box under the title of its section.
    const named = (box: Element): boolean => { const label = box.closest('label')?.cloneNode(true) as Element | undefined; label?.querySelectorAll('input, select, textarea').forEach(part => { part.remove() }); return Boolean(label?.textContent?.trim()) }
    const bare = boxes.filter(box => !named(box) && box.closest('.wb-sa-section')!.querySelectorAll('input, select, textarea').length !== 1)
    expect(bare.map(box => box.getAttribute('aria-label'))).toEqual([])
    const lines = boxes.filter(box => box instanceof HTMLTextAreaElement && box.closest('label') !== null)
    expect(lines.length).toBeGreaterThan(3)
    expect(lines.every(box => box.closest('label')!.className === 'wb-sa-stack')).toBe(true)
  })
  it('a rule that is added is written at once', () => {
    const { root } = mount(base)
    ;[...root.querySelectorAll('button')].find(b => b.textContent === '添加规则')!.click()
    expect(document.activeElement).toBe(root.querySelector('[aria-label="规则名称"]'))
  })
})

describe('the GitHub section', () => {
  it('sends nothing of GitHub when it is untouched, so a save needs no owner login', () => {
    const { fields } = mount(base)
    const out = fields.patch()
    expect(out).toEqual({ patch: {} })
  })
  it('turning issues on sends the switch, the repositories and the intake', () => {
    const { fields, q } = mount(base)
    q<HTMLInputElement>('接收 GitHub Issue 作为需求').checked = true
    q<HTMLTextAreaElement>('接收 Issue 的仓库').value = 'o/net\no/web'
    q<HTMLSelectElement>('哪些 Issue 算需求').value = 'all'
    expect(fields.patch()).toEqual({ patch: { sources: { github: true }, github: { repos: ['o/net', 'o/web'], intake: 'all' } } })
  })
  it('refuses a repository that is not owner/name', () => {
    const { fields, q } = mount(base)
    q<HTMLTextAreaElement>('接收 Issue 的仓库').value = 'not-a-repo'
    expect(fields.patch()).toMatchObject({ error: expect.stringContaining('owner/name') })
  })
  it('offers the collaborator sync only when the page can send it', () => {
    const sync = vi.fn()
    const { root } = mount(base, sync)
    const button = [...root.querySelectorAll('button')].find(b => b.textContent === '从仓库协作者同步账号')!
    button.click()
    expect(sync).toHaveBeenCalledOnce()
    expect([...mount(base).root.querySelectorAll('button')].some(b => b.textContent === '从仓库协作者同步账号')).toBe(false)
  })
})

describe('granted tools (design tool-requests T5)', () => {
  const granted = { ...base, extraTools: { router: ['webcam'], member: ['gitbash'] } }
  it('an untouched list sends nothing, so an ordinary save needs no owner login', () => {
    expect(mount(granted).fields.patch()).toEqual({ patch: {} })
  })
  it('taking a router tool back sends only the router\'s list', () => {
    const { fields, q } = mount(granted)
    q<HTMLTextAreaElement>('总工额外放行的工具').value = ''
    expect(fields.patch()).toEqual({ patch: { extraTools: { router: [] } } })
  })
})

describe('blocked tools (tool-requests T6)', () => {
  it('members have every tool by default; a changed block list goes out; a wrong name is refused', () => {
    const { fields, q } = mount({ ...base, blockedTools: ['gitbash'] })
    expect(fields.patch()).toEqual({ patch: {} })
    q<HTMLTextAreaElement>('成员和观察者禁用的工具').value = 'gitbash\nmcp__market__publish'
    expect(fields.patch()).toEqual({ patch: { blockedTools: ['gitbash', 'mcp__market__publish'] } })
    q<HTMLTextAreaElement>('成员和观察者禁用的工具').value = 'bad/name'
    expect(fields.patch()).toMatchObject({ error: expect.stringContaining('禁用的工具') })
  })
})

describe('approvers (outbound-requests O3)', () => {
  it('sends nothing when untouched; a changed list goes out; a wrong id is refused', () => {
    const { fields, q } = mount({ ...base, approvers: ['session-0123abcd'] })
    expect(fields.patch()).toEqual({ patch: {} })
    q<HTMLTextAreaElement>('审批人').value = 'session-0123abcd\nsession-4567ef01'
    expect(fields.patch()).toEqual({ patch: { approvers: ['session-0123abcd', 'session-4567ef01'] } })
    q<HTMLTextAreaElement>('审批人').value = ''
    expect(fields.patch()).toEqual({ patch: { approvers: [] } })
    q<HTMLTextAreaElement>('审批人').value = 'dsh/0123abcd'
    expect(fields.patch()).toMatchObject({ error: expect.stringContaining('会话 id') })
  })
})
