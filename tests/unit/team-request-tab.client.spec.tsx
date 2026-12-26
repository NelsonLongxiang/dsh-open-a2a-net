// @vitest-environment jsdom
/** The right bar's request view (docs/design/superagent-multi-team.md, M7). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TeamRequestTab } from '../../src/client/TeamRequestTab.tsx'
import { TEAM_REQUEST_KIND, registerTeamRequest } from '../../src/client/team-request.ts'
import { en } from '../../src/client/locales.ts'

const t = ((key: string, values?: Record<string, string>) => Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{${name}}`, value), (en as Record<string, string>)[key] ?? key)) as never
const row = (id: string, canvas: string, open = true) => ({ id, canvas, address: `dsh/canvas/${canvas}`, open })
const bound = { teams: [row('', 'ops')] }

const REF = (name: string) => `[A2A file] v1 sha256=${'a'.repeat(64)} size=1 name=${name} from=http://h`
function serve(state: unknown, status = 200, post: () => { status: number; body: unknown } = () => ({ status: 200, body: { ok: true, triggerId: 'wb-1' } }), blob: (url: string) => { status: number; body: unknown } = url => ({ status: 200, body: { ok: true, ref: REF(new URL(url, 'http://x').searchParams.get('name')!) } })) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const reply = url.startsWith('/__dsh_a2a/blob') ? blob(url) : init?.method === 'POST' ? post() : { status, body: state }
    return { ok: reply.status < 300, status: reply.status, json: async () => reply.body } as Response
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}
const posts = (f: ReturnType<typeof serve>) => f.mock.calls.filter(([url, init]) => init?.method === 'POST' && !url.startsWith('/__dsh_a2a/blob')).map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>)
const box = () => screen.getByPlaceholderText(en['team.placeholder']) as HTMLTextAreaElement

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the request view', () => {
  it('lists the team, sends the text as a request, clears the box and says so', async () => {
    const f = serve(bound)
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '  把文档补上  ' } })
    expect(screen.getByRole('option', { name: 'ops' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('ops') })
    expect(posts(f)).toEqual([{ action: 'request', text: '  把文档补上  ' }])
    expect(box().value).toBe('')
  })

  it('sends with Ctrl+Enter, not with Enter, and never an empty box', async () => {
    const f = serve(bound)
    render(<TeamRequestTab t={t} />)
    const input = await waitFor(box)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    fireEvent.change(input, { target: { value: '做' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(posts(f)).toHaveLength(0)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    await waitFor(() => { expect(posts(f)).toHaveLength(1) })
  })

  it('keeps the text and shows why when the host refuses; a key still held down does not ask again', async () => {
    const f = serve(bound, 200, () => ({ status: 200, body: { ok: false, error: 'text is required' } }))
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '做' } })
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('text is required') })
    expect(box().value).toBe('做')
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true, repeat: true })
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(posts(f)).toHaveLength(1)
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true })
    await waitFor(() => { expect(posts(f)).toHaveLength(2) })
  })

  it.each([
    ['no team', { teams: [] }],
    ['a team that cannot take requests', { teams: [row('', 'ops', false)] }],
  ])('offers no box with %s', async (_name, state) => {
    serve(state)
    render(<TeamRequestTab t={t} />)
    await screen.findByText(en['team.none'])
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('says when the page lacks the key, and when the host cannot be read', async () => {
    serve({}, 401)
    render(<TeamRequestTab t={t} />)
    await screen.findByText(en['team.denied'])
    cleanup()
    serve({}, 500)
    render(<TeamRequestTab t={t} />)
    await screen.findByText(en['team.unreadable'])
  })

  it('asks again by itself: a list that could not be read comes later, a failed read leaves what is there, a refusal takes it away', async () => {
    let teams = { status: 500, body: {} as unknown }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { const { status, body } = url.startsWith('/__dsh_a2a/superagent/teams') ? teams : { status: 200, body: {} }; return { ok: status < 300, status, json: async () => body } as Response }))
    const next = (status: number, body: unknown = {}): void => { teams = { status, body }; fireEvent(document, new Event('visibilitychange')) }
    render(<TeamRequestTab t={t} />)
    await screen.findByText(en['team.unreadable'])
    next(200, bound)
    fireEvent.change(await waitFor(box), { target: { value: '做' } })
    next(500)
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(box().value).toBe('做')
    next(401)
    await screen.findByText(en['team.denied'])
  })

  it('what is on its way cannot be changed until the answer is there; the Enter that ends a word in an input method sends nothing', async () => {
    const f = serve(bound), answered = f.getMockImplementation()!
    let answer = (): void => {}
    const held = new Promise<void>(resolve => { answer = resolve })
    f.mockImplementation(async (url, init) => { if (init?.method === 'POST') await held; return await answered(url, init) })
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '做' } })
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(box().readOnly).toBe(false)
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true })
    const locked = (): boolean[] => [box().readOnly, (screen.getByRole('combobox') as HTMLSelectElement).disabled, (screen.getByRole('button', { name: en['team.addFiles'] }) as HTMLButtonElement).disabled]
    await waitFor(() => { expect(locked()).toEqual([true, true, true]) })
    answer()
    await waitFor(() => { expect(locked()).toEqual([false, false, false]) })
    expect(posts(f)).toHaveLength(1)
  })
})

describe('one view for requests and decisions', () => {
  it('shows the waiting decisions above the request box, and nothing of them when none waits', async () => {
    const decisions = [{ id: 'd-1', teamId: '', team: 'ops', question: '要不要升级？', level: 'P2', options: ['升级', '不升'], recommended: '升级', source: 'router' }]
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => url.startsWith('/__dsh_a2a/superagent/decisions') ? { decisions, health: [] } : bound }) as Response))
    render(<TeamRequestTab t={t} />)
    expect(await screen.findByText('要不要升级？')).toBeTruthy()
    expect(screen.getByText('Waiting for your decision (1)')).toBeTruthy()
    expect(screen.getByRole('button', { name: en['team.approve'] })).toBeTruthy()
    expect(box()).toBeTruthy()
    cleanup()
    serve(bound)
    render(<TeamRequestTab t={t} />)
    await waitFor(box)
    expect(screen.queryByText(/Waiting for your decision/)).toBeNull()
  })
})

describe('decisions are never hidden by the request box (feedback 2026-11-12)', () => {
  const decisions = [{ id: 'd-1', teamId: '', team: 'ops', question: '要不要升级？', level: 'P2', options: ['升级', '不升'], recommended: '升级', source: 'router' }]
  const split = (teams: { status: number; body: unknown }, cards: () => { status: number; body: unknown }) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const reply = url.startsWith('/__dsh_a2a/superagent/decisions') ? cards() : url.startsWith('/__dsh_a2a/superagent/teams') ? teams : { status: 200, body: { health: [] } }
    return { ok: reply.status < 300, status: reply.status, json: async () => reply.body } as Response
  }))

  it.each([
    ['the team list is refused', { status: 401, body: {} }, en['team.denied']],
    ['the team list fails', { status: 500, body: {} }, en['team.unreadable']],
    ['no team can take a request', { status: 200, body: { teams: [] } }, en['team.none']],
  ])('shows the waiting card when %s', async (_name, teams, hint) => {
    split(teams, () => ({ status: 200, body: { decisions } }))
    render(<TeamRequestTab t={t} />)
    expect(await screen.findByText('要不要升级？')).toBeTruthy()
    expect(screen.getByText(hint)).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: en['team.request'] })).toBeNull()
  })

  it.each([
    ['refused', 403, en['team.decisionsDenied']],
    ['failing', 500, en['team.decisionsUnreadable']],
  ])('says a %s read of the decisions failed instead of showing nothing', async (_name, status, text) => {
    split({ status: 200, body: bound }, () => ({ status, body: {} }))
    render(<TeamRequestTab t={t} />)
    expect((await screen.findByRole('alert')).textContent).toBe(text)
    expect(screen.queryByText(/Waiting for your decision/)).toBeNull()
  })

  it('a reply without a decisions array is a failure, not an empty list', async () => {
    split({ status: 200, body: bound }, () => ({ status: 200, body: { error: 'x' } }))
    render(<TeamRequestTab t={t} />)
    expect((await screen.findByRole('alert')).textContent).toBe(en['team.decisionsUnreadable'])
  })

  it('a failed poll keeps the last cards, marked as possibly out of date, and the next good read clears the mark', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let reply: { status: number; body: unknown } = { status: 200, body: { decisions } }
      split({ status: 200, body: bound }, () => reply)
      render(<TeamRequestTab t={t} />)
      expect(await screen.findByText('要不要升级？')).toBeTruthy()
      reply = { status: 500, body: {} }
      await vi.advanceTimersByTimeAsync(8_000)
      expect((await screen.findByRole('alert')).textContent).toBe(`${en['team.decisionsUnreadable']} ${en['team.decisionsStale']}`)
      expect(screen.getByText('要不要升级？')).toBeTruthy()
      reply = { status: 200, body: { decisions: [] } }
      await vi.advanceTimersByTimeAsync(8_000)
      await waitFor(() => { expect(screen.queryByText('要不要升级？')).toBeNull() })
      expect(screen.queryByRole('alert')).toBeNull()
    } finally { vi.useRealTimers() }
  })
})

describe('several teams', () => {
  it('lists those that can take a request, and sends to the one chosen', async () => {
    const f = serve({ teams: [row('', 'ops'), row('aaaaaaaa', 'docs'), row('bbbbbbbb', 'idle', false)] })
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '写文档' } })
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['ops', 'docs'])
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'aaaaaaaa' } })
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(posts(f)).toHaveLength(1) })
    expect(posts(f)[0]).toEqual({ action: 'request', text: '写文档', teamId: 'aaaaaaaa' })
    expect(screen.getByRole('status').textContent).toContain('docs')
  })

  it('what is written stays for the team it was written to, whatever a later list says', async () => {
    let teams = [row('aaaaaaaa', 'docs'), row('bbbbbbbb', 'finance')]
    const f = serve({ get teams() { return teams } }, 200, () => ({ status: 409, body: { ok: false, error: 'the team is not bound' } }))
    const next = async (...rows: typeof teams): Promise<void> => { teams = rows; fireEvent(document, new Event('visibilitychange')); await new Promise(resolve => { setTimeout(resolve, 20) }) }
    const chosen = (): string | null => (screen.getByRole('combobox') as HTMLSelectElement).selectedOptions[0]!.textContent
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '写文档' } })
    await next(row('', 'ops'), row('aaaaaaaa', 'docs'))
    expect(chosen()).toBe('docs')
    await next(row('', 'ops'))
    expect(chosen()).toBe('docs')
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('the team is not bound') })
    expect(posts(f)).toEqual([{ action: 'request', text: '写文档', teamId: 'aaaaaaaa' }])
    // Nothing written: the choice is the list's.
    fireEvent.change(box(), { target: { value: '' } })
    expect(chosen()).toBe('ops')
  })
  it('grants files to the team chosen', async () => {
    const f = serve({ teams: [row('', 'ops'), row('aaaaaaaa', 'docs')] })
    render(<TeamRequestTab t={t} />)
    await waitFor(box)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'aaaaaaaa' } })
    fireEvent.change(screen.getByLabelText(en['team.addFiles'], { selector: 'input' }), { target: { files: [new File(['x'], 'a.txt')] } })
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(posts(f)).toHaveLength(1) })
    expect(f.mock.calls.map(([url]) => url).find(url => url.startsWith('/__dsh_a2a/blob'))).toContain(encodeURIComponent('dsh/canvas/docs'))
  })
})

describe('a team on another instance', () => {
  const remote = { id: 'remote:z/canvas/far@abcd1234', canvas: 'far', address: 'z/canvas/far@abcd1234', open: true, remote: true, host: 'node-b' }
  it('says whose message it is, sends it as this session, and names the sender', async () => {
    const f = serve({ teams: [row('', 'ops'), remote] }, 200, () => ({ status: 200, body: { delivered: true, sender: 'dsh/aaaaaaaa' } }))
    render(<TeamRequestTab t={t} sessionId="session-aaaaaaaa" />)
    fireEvent.change(await waitFor(box), { target: { value: '远端的活' } })
    expect(screen.queryByText(en['team.remoteHint'])).toBeNull()
    expect(screen.getByRole('option', { name: 'far（node-b）' })).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: remote.id } })
    expect(screen.getByText(en['team.remoteHint'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('dsh/aaaaaaaa') })
    expect(posts(f)).toEqual([{ action: 'send', address: remote.address, session: 'session-aaaaaaaa', text: '远端的活' }])
    expect(f.mock.calls.find(([, init]) => init?.method === 'POST')![0]).toBe('/__dsh_a2a/superagent/teams')
  })
  it('shows what came back for its own sends, in the tab: waiting, the result, an unverified receipt, a question', async () => {
    const sent = [
      { taskId: 't-1', address: 'z/canvas/far@abcd1234', brief: '第一件', at: '2026-11-13T00:00:00Z', returns: [] },
      { taskId: 't-2', address: 'z/canvas/far@abcd1234', brief: '第二件', at: '2026-11-13T00:00:00Z', ended: true, returns: [{ at: '', disposition: 'result', summary: '做完了', settled: true }] },
      { taskId: 't-3', address: 'z/canvas/far@abcd1234', brief: '第三件', at: '2026-11-13T00:00:00Z', returns: [{ at: '', disposition: 'result', summary: '冒充的', settled: false }] },
      { taskId: 't-4', address: 'z/canvas/far@abcd1234', brief: '第四件', at: '2026-11-13T00:00:00Z', returns: [{ at: '', disposition: 'attention', summary: '要你选', question: 'A 还是 B', settled: true }] },
      { taskId: 't-5', address: 'z/canvas/far@abcd1234', brief: '第五件', at: '2026-11-13T00:00:00Z', ended: true, returns: [{ at: '', disposition: 'result', summary: '真做完了', settled: true }, { at: '', disposition: 'result', summary: '也说做完了', settled: false }] },
    ]
    const f = serve({ teams: [remote], sent })
    render(<TeamRequestTab t={t} sessionId="session-aaaaaaaa" />)
    await waitFor(() => { expect(screen.getByText(en['team.sentList'], { selector: 'span' })).toBeTruthy() })
    expect(screen.getByText('far · 第一件')).toBeTruthy()
    expect(screen.getByText(en['team.sentWaiting'])).toBeTruthy()
    expect(screen.getByText('做完了')).toBeTruthy()
    expect([...screen.getByText('far · 第五件').parentElement!.children].slice(1).map(back => back.textContent)).toEqual(['真做完了', `也说做完了 (${en['team.sentUnverified']})`])
    expect(screen.getByText(/冒充的/).textContent).toContain(en['team.sentUnverified'])
    expect(screen.getByText(/要你选/).textContent).toContain('A 还是 B')
    expect(f.mock.calls.some(([url]) => url === '/__dsh_a2a/superagent/teams?session=session-aaaaaaaa')).toBe(true)
  })
  it('what another session sent is not shown for this one, also when its own cannot be read', async () => {
    const body = { teams: [remote], sent: [{ taskId: 't-1', address: remote.address, brief: '第一件', at: '2026-11-13T00:00:00Z', returns: [] }] }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { const status = url.endsWith('=session-bbbbbbbb') ? 500 : 200; return { ok: status < 300, status, json: async () => body } as Response }))
    const view = render(<TeamRequestTab t={t} sessionId="session-aaaaaaaa" />)
    await screen.findByText('far · 第一件')
    view.rerender(<TeamRequestTab t={t} sessionId="session-bbbbbbbb" />)
    await screen.findByText(en['team.unreadable'])
    expect(screen.queryByText('far · 第一件')).toBeNull()
  })
  it('keeps the text and shows why when the route is refused', async () => {
    serve({ teams: [remote] }, 200, () => ({ status: 200, body: { ok: false, error: 'join this session first' } }))
    render(<TeamRequestTab t={t} sessionId="session-aaaaaaaa" />)
    fireEvent.change(await waitFor(box), { target: { value: '做' } })
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('join this session first') })
    expect(box().value).toBe('做')
  })
})

describe('files', () => {
  const stagedUrls = (f: ReturnType<typeof serve>) => f.mock.calls.map(([url]) => url).filter(url => url.startsWith('/__dsh_a2a/blob'))
  const add = async (...files: File[]) => { const input = await waitFor(() => screen.getByLabelText(en['team.addFiles'], { selector: 'input' })); fireEvent.change(input, { target: { files } }) }
  // A fixed modification time: picking the same file from disk again gives the same one (#771 review: the dedupe key).
  const file = (name: string, size = 3) => new File(['x'.repeat(size)], name, { lastModified: 1 })

  it('stages each file for the team and sends one reference line each, after the text', async () => {
    const f = serve(bound)
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '看这个' } })
    await add(file('a.txt'), file('b.txt'))
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(posts(f)).toHaveLength(1) })
    expect(stagedUrls(f)).toEqual(['a.txt', 'b.txt'].map(name => `/__dsh_a2a/blob?to=${encodeURIComponent('dsh/canvas/ops')}&name=${name}`))
    expect(posts(f)[0]).toEqual({ action: 'request', text: ['看这个', REF('a.txt'), REF('b.txt')].join('\n') })
    await waitFor(() => { expect(screen.queryByText('a.txt')).toBeNull() })
  })

  it('can send files with no text', async () => {
    const f = serve(bound)
    render(<TeamRequestTab t={t} />)
    await add(file('a.txt'))
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(posts(f)[0]).toEqual({ action: 'request', text: REF('a.txt') }) })
  })

  it('sends no request when a file is refused, and keeps the text and the files', async () => {
    const f = serve(bound, 200, undefined, () => ({ status: 507, body: { ok: false, error: 'store is full' } }))
    render(<TeamRequestTab t={t} />)
    fireEvent.change(await waitFor(box), { target: { value: '看这个' } })
    await add(file('a.txt'))
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('store is full') })
    expect(posts(f)).toHaveLength(0)
    expect(box().value).toBe('看这个')
    expect(screen.getByText('a.txt')).toBeTruthy()
  })

  it('removes a file, ignores the same file twice, and refuses what the channel cannot take', async () => {
    serve(bound)
    render(<TeamRequestTab t={t} />)
    await add(file('a.txt'))
    await add(file('a.txt'))
    expect(screen.getAllByText('a.txt')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Remove {name}'.replace('{name}', 'a.txt') }))
    expect(screen.queryByText('a.txt')).toBeNull()
    const big = file('big.bin'); Object.defineProperty(big, 'size', { value: 64 * 1024 * 1024 + 1 })
    await add(big)
    expect(screen.getByRole('status').textContent).toContain('big.bin')
    await add(...Array.from({ length: 17 }, (_, i) => file(`f${String(i)}.txt`)))
    expect(screen.getByRole('status').textContent).toContain('16')
    expect(screen.queryByText('f0.txt')).toBeNull()
  })
})

describe('dragging files in', () => {
  const file = (name: string) => new File(['x'], name)
  const transfer = (files: File[], over: Record<string, unknown> = {}) => ({ types: ['Files'], files, items: files.map(() => ({ webkitGetAsEntry: () => ({ isDirectory: false }) })), ...over })
  const view = async () => { await waitFor(box); return box().closest('label')!.parentElement! }

  it('takes several files dropped anywhere on the view, and they are all sent', async () => {
    const f = serve(bound)
    render(<TeamRequestTab t={t} />)
    await waitFor(box)
    fireEvent.drop(screen.getByText(en['team.pick']), { dataTransfer: transfer([file('a.txt'), file('b.txt'), file('c.txt')]) })
    for (const name of ['a.txt', 'b.txt', 'c.txt']) expect(screen.getByText(name)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['team.send'] }))
    await waitFor(() => { expect(posts(f)).toHaveLength(1) })
    expect(String(posts(f)[0]!.text).split('\n')).toEqual([REF('a.txt'), REF('b.txt'), REF('c.txt')])
  })

  it('takes a drop on the text box too, and adds to what is already there', async () => {
    serve(bound)
    render(<TeamRequestTab t={t} />)
    fireEvent.drop(await waitFor(box), { dataTransfer: transfer([file('a.txt')]) })
    fireEvent.drop(box(), { dataTransfer: transfer([file('b.txt'), file('c.txt')]) })
    for (const name of ['a.txt', 'b.txt', 'c.txt']) expect(screen.getByText(name)).toBeTruthy()
  })

  it('marks the view while files are over it', async () => {
    serve(bound)
    render(<TeamRequestTab t={t} />)
    const root = await view()
    fireEvent.dragOver(root, { dataTransfer: transfer([]) })
    expect(root.className).toContain('dragging')
    fireEvent.dragLeave(root, { dataTransfer: transfer([]), relatedTarget: document.body })
    expect(root.className).not.toContain('dragging')
  })

  it('refuses a folder and adds nothing from that drop', async () => {
    serve(bound)
    render(<TeamRequestTab t={t} />)
    fireEvent.drop(await view(), { dataTransfer: transfer([file('a.txt'), file('dir')], { items: [{ webkitGetAsEntry: () => ({ isDirectory: false }) }, { webkitGetAsEntry: () => ({ isDirectory: true }) }] }) })
    expect(screen.getByRole('status').textContent).toBe(en['team.noFolders'])
    expect(screen.queryByText('a.txt')).toBeNull()
  })

  it('leaves a drag of text to the browser', async () => {
    serve(bound)
    render(<TeamRequestTab t={t} />)
    const notPrevented = fireEvent.drop(await waitFor(box), { dataTransfer: { types: ['text/plain'], files: [], items: [] } })
    expect(notPrevented).toBe(true)
  })
})

describe('registration', () => {
  function client() {
    const types: Array<Record<string, any>> = [], slots: Array<Record<string, unknown>> = []
    const scope = {
      sidebarRightTabs: { register: (definition: Record<string, any>) => { types.push(definition); return () => {} } },
      slots: { inject: (_name: string, build: () => () => void) => build(), register: (options: Record<string, unknown>) => { slots.push(options); return () => {} } },
      locale: { bind: () => t },
      effect: (run: () => () => void) => { run() },
    }
    const inject = vi.fn((_services: string[], run: (s: typeof scope) => void) => { run(scope) })
    return { ctx: { inject } as never, inject, types, slots }
  }
  it('adds a tab type with a guide card and its body, under the same id, probing the lightweight members endpoint', async () => {
    const f = serve(bound)
    const c = client()
    registerTeamRequest(c.ctx, 'a2aNet')
    await waitFor(() => { expect(c.types).toHaveLength(2) })
    expect(f.mock.calls.map(([url]) => url)).toEqual(['/__dsh_a2a/superagent/members'])
    expect(c.types[1]).toMatchObject({ kind: 'a2a-team-decisions' })
    // One view: only the team view has a guide card; an old decisions tab shows the same view.
    expect(c.types[1]).not.toHaveProperty('guide')
    expect(c.slots[1]).toMatchObject({ name: 'sidebar.right.pane.tab', key: c.types[1]!.id })
    expect(c.types[0]).toMatchObject({ kind: TEAM_REQUEST_KIND, guide: [{ id: 'new' }] })
    expect(c.slots[0]).toMatchObject({ name: 'sidebar.right.pane.tab', key: c.types[0]!.id })
  })
  it('adds nothing on a host without superagent', async () => {
    const f = serve({}, 404)
    const c = client()
    registerTeamRequest(c.ctx, 'a2aNet')
    await waitFor(() => { expect(f).toHaveBeenCalled() })
    expect(f.mock.calls.map(([url]) => url)).toEqual(['/__dsh_a2a/superagent/members'])
    await Promise.resolve()
    expect(c.inject).not.toHaveBeenCalled()
  })
})

describe('a team of another instance, and a long request', () => {
  const remote = { id: 'remote:z/canvas/far@abcd1234', canvas: 'far', address: 'z/canvas/far@abcd1234', open: true, remote: true, host: 'node-b' }

  it('marks the team that is elsewhere, and counts the characters from 16,000 on', async () => {
    serve({ teams: [row('', 'ops'), remote] })
    render(<TeamRequestTab t={t} />)
    const input = await waitFor(box)
    expect(screen.queryByText(en['team.remoteBadge'])).toBeNull()
    expect(screen.queryByText(/\/ 20000/)).toBeNull()

    fireEvent.change(screen.getByRole('combobox'), { target: { value: remote.id } })
    expect(screen.getByText(en['team.remoteBadge'])).toBeTruthy()

    fireEvent.change(input, { target: { value: 'a'.repeat(16_000) } })
    expect(screen.getByText('16000 / 20000')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'a'.repeat(19_500) } })
    const counter = screen.getByText('19500 / 20000')
    expect(counter.className).toMatch(/charCountWarn/)
  })
})
