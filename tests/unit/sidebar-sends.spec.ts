// @vitest-environment node
/** What a person sent from a page, the team tab or the workbench: its receipts are kept for the page (owner ruling 2026-11-13). */
import { readFileSync } from 'node:fs'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SidebarSends, TO_SEVERAL } from '../../src/sidebar-sends.ts'
import { formatReceipt } from '../../src/receipt.ts'

const send = { taskId: 'direct-0a1b2c3d', session: 'session-aaaaaaaa-1', sender: 'dsh/aaaaaaaa', address: 'dsh/canvas/far@abcd1234', text: '把文档补上' }

describe('the team tab\'s sends', () => {
  it('takes a receipt for its own send, addressed to the team it went out as, and nothing else', () => {
    const s = new SidebarSends(undefined)
    s.register(send)
    expect(s.take('dsh/aaaaaaaa', 'ordinary follow-up text', 'peer', true)).toBe(false)
    expect(s.take('dsh/bbbbbbbb', formatReceipt(send.taskId, 'done', { outcome: 'completed' }), 'peer', true)).toBe(false)
    expect(s.take('dsh/aaaaaaaa', formatReceipt('direct-ffffffff', 'done', { outcome: 'completed' }), 'peer', true)).toBe(false)
    expect(s.take('dsh/aaaaaaaa', formatReceipt(send.taskId, '团队未接这条消息', { outcome: 'rejected', disposition: 'result' }), 'dsh-host-1', true)).toBe(true)
    const [row] = s.of(send.session)
    expect(row).toMatchObject({ taskId: send.taskId, brief: '把文档补上', ended: true, returns: [{ disposition: 'result', outcome: 'rejected', summary: '团队未接这条消息', from: 'dsh-host-1', settled: true }] })
    expect(s.of('session-other')).toEqual([])
  })

  it('a word gives way only to its like and to what weighs more: the answer, then what is asked or said after it, then what does not count; without an answer that counts it stays open', () => {
    const s = new SidebarSends(undefined), row = () => s.of(send.session)[0]!
    const says = (words: string, counts: boolean, kept: string[]): void => {
      expect(s.take('dsh/aaaaaaaa', formatReceipt(send.taskId, words, { outcome: 'completed' }), 'x', counts)).toBe(true)
      expect(row().returns.map(r => `${r.summary}${r.settled ? '' : '?'}`)).toEqual(kept)
    }
    s.register(send)
    says('冒充', false, ['冒充?']); says('还是冒充', false, ['还是冒充?'])
    expect(s.take('dsh/aaaaaaaa', formatReceipt(`progress-${send.taskId}-1`, '进度', { disposition: 'progress', progress: { n: 1, state: 'working', summary: '在做', at: '2026-11-13T00:00:00Z' } }), 'p', true)).toBe(true)
    expect(row().returns.map(r => [r.disposition, r.summary, r.settled])).toEqual([['progress', '在做', true]])
    says('做完了', false, ['在做', '做完了?']); says('又一句', false, ['在做', '又一句?'])
    expect(row().ended).toBeUndefined()
    says('都做完了', true, ['都做完了']); says('晚来的', false, ['都做完了', '晚来的?'])
    expect(row().ended).toBe(true)
    // What the one who has the work asks or reports after its answer stands beside it, whoever speaks next.
    const after = (words: string, disposition: 'acknowledged' | 'attention' | 'progress', kept: string[], counts = true): void => {
      expect(s.take('dsh/aaaaaaaa', formatReceipt(send.taskId, words, { disposition, ...(disposition === 'attention' ? { question: { id: words, text: words } } : {}) }), 'p', counts)).toBe(true)
      expect(row().returns.map(r => `${r.summary}${r.settled ? '' : '?'}`)).toEqual(kept)
    }
    after('含税吗', 'attention', ['都做完了', '含税吗']); says('插一句', false, ['都做完了', '含税吗', '插一句?'])
    after('在改了', 'progress', ['都做完了', '在改了']); after('收到', 'acknowledged', ['都做完了', '收到'])
    says('改好了', true, ['改好了'])
    // What a team says beside its one receipt has a place of its own: an answer does not take it, and it does not take the place of a question.
    const note = (words: string, kept: string[]): void => { s.note(row(), words); expect(row().returns.map(r => r.summary)).toEqual(kept) }
    note('更正：差三单', ['改好了', '更正：差三单']); after('还有一问', 'attention', ['改好了', '更正：差三单', '还有一问'])
    after('冒名问一句', 'attention', ['改好了', '更正：差三单', '还有一问', '冒名问一句?'], false)
    note('再更正：差四单', ['改好了', '再更正：差四单', '还有一问']); says('都改好了', true, ['都改好了', '再更正：差四单'])
    expect(row().returns).toMatchObject([{ from: 'x', disposition: 'result' }, { disposition: 'note' }])
    // A step gives way to it: only a question stays.
    after('在看了', 'progress', ['都改好了', '再更正：差四单', '在看了']); note('最后更正：差五单', ['都改好了', '最后更正：差五单'])
  })


  it('a text that is too long ends where it was cut', () => {
    const s = new SidebarSends(undefined)
    s.register({ ...send, text: '单'.repeat(201) })
    const kept = (message: string): string | undefined => { s.take('dsh/aaaaaaaa', message, 'p', true); const [back] = s.of(send.session)[0]!.returns; return back!.question ?? back!.summary }
    expect(kept(formatReceipt(send.taskId, '有个问题', { disposition: 'attention', question: { id: 'q1', text: '问'.repeat(501) } }))).toBe(`${'问'.repeat(499)}…`)
    expect([1000, 1001].map(n => kept(formatReceipt(send.taskId, '对'.repeat(n), { outcome: 'completed' })))).toEqual(['对'.repeat(1000), `${'对'.repeat(999)}…`])
    expect(s.of(send.session)[0]!.brief).toBe(`${'单'.repeat(199)}…`)
  })

  it('survives a restart through its file', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sidebar-sends-')), 'a2a', 'sidebar-sends.json')
    new SidebarSends(file).register(send)
    expect(JSON.parse(readFileSync(file, 'utf8')).sends).toHaveLength(1)
    const again = new SidebarSends(file)
    expect(again.take('dsh/aaaaaaaa', formatReceipt(send.taskId, 'ok', { outcome: 'completed' }), 'p', true)).toBe(true)
  })

  it('forgets a send after a week', () => {
    let now = Date.parse('2026-11-01T00:00:00Z')
    const s = new SidebarSends(undefined, () => now)
    s.register(send)
    now += 8 * 24 * 3600_000
    s.register({ ...send, taskId: 'direct-11111111' })
    expect(s.of(send.session).map(r => r.taskId)).toEqual(['direct-11111111'])
  })

  it('keeps fifty: the oldest that were answered go first, then the oldest', () => {
    const s = new SidebarSends(undefined), kept = (): string[] => s.of(send.session).map(r => r.taskId).reverse()
    for (let i = 0; i < 50; i++) s.register({ ...send, taskId: `direct-${String(i)}` })
    s.take(send.sender, formatReceipt('direct-7', 'ok', { outcome: 'completed' }), 'p', true)
    s.register({ ...send, taskId: 'direct-50' })
    expect([kept().length, kept()[0], kept().includes('direct-7')]).toEqual([50, 'direct-0', false])
    s.register({ ...send, taskId: 'direct-51' })
    expect([kept().length, kept()[0], kept().at(-1)]).toEqual([50, 'direct-1', 'direct-51'])
    // What was said to several of a team takes no place from these, and the other way round.
    for (let i = 0; i < 513; i++) s.register({ ...send, session: TO_SEVERAL, taskId: `said-${String(i)}` })
    expect([kept().length, s.of(TO_SEVERAL).length, s.of(TO_SEVERAL).at(-1)!.taskId]).toEqual([50, 512, 'said-1'])
  })
  it('takes the answer to what was said to several, and keeps none of its words, for three days', () => {
    let now = 1_000; const s = new SidebarSends(undefined, () => now); s.register({ ...send, session: TO_SEVERAL, taskId: 'said-1' }); expect(s.take(send.sender, '[A2A receipt] task said-1 forty', 'x', true)).toBe(true); expect(s.of(TO_SEVERAL)).toMatchObject([{ ended: true, returns: [] }])
    now += 73 * 3_600_000; s.register({ ...send, taskId: 'direct-1' }); expect(s.of(TO_SEVERAL)).toEqual([])
  })
})
