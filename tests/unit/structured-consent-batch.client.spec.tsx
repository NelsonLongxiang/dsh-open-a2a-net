// @vitest-environment jsdom
/**
 * #852 plan D (D-1): grouped one-by-one approval in the browser owner UI. Same harmless fixture as
 * structured-consent-ui.client.spec.tsx — the real list, the real consent face, the real gate and the real issue
 * tools with a synthetic `gh` — so every approval still goes through the per-record, hash-bound route.
 *
 * Original fixture note (#967): harmless end-to-end UI fixture: wires the real `<StructuredConsentList />` React UI, the real
 * `registerConsentFace` HTTP handler (`/__dsh_a2a/superagent/consent`), the real `StructuredConsentGate`,
 * and `registerBuilderIssueTools` (with a synthetic `gh` transport) to verify that clicking the rendered
 * browser owner Approve / Reject buttons displays and binds the exact proposed content & contentHash.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StructuredConsentList, groupConsentRows, type StructuredConsentListProps, type StructuredConsentRow } from '../../src/client/StructuredConsentList.tsx'
import { en } from '../../src/client/locales.ts'
import { registerConsentFace } from '../../src/faces/consent.ts'
import { StructuredConsentGate } from '../../src/superagent/host/consent-gate.ts'
import { registerBuilderIssueTools } from '../../src/superagent/host/builder-tools.ts'

const t: StructuredConsentListProps['t'] = (key, params) => {
  let out = (en as Record<string, string>)[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replace(`{${k}}`, String(v))
  }
  return out
}

describe('StructuredConsentList grouped one-by-one approval (#852 D-1)', () => {
  type Handler = (req: unknown, res: unknown) => void
  let handler: Handler = () => {}
  let gate: StructuredConsentGate
  let enabled = true
  let ghCalls = 0
  let tools: Map<string, (args: Record<string, unknown>, exec: { agent: { id: string } }) => Promise<Record<string, unknown>>>

  const dispatchHttp = (url: string, init?: RequestInit): Promise<Response> =>
    new Promise((resolve) => {
      let status = 200
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
      handler(
        {
          method: init?.method ?? 'GET',
          url,
          headers: { 'x-browser-owner': '1', ...((init?.headers as Record<string, string> | undefined) ?? {}) },
          body: parsedBody,
          socket: { localPort: 3080 },
        },
        {
          writeHead: (s: number) => { status = s },
          end: (text: string) => {
            resolve({
              ok: status >= 200 && status < 300,
              status,
              json: async () => JSON.parse(text) as unknown,
            } as Response)
          },
        },
      )
    })

  beforeEach(() => {
    gate = new StructuredConsentGate()
    enabled = true
    ghCalls = 0
    tools = new Map()
    registerConsentFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
      ctx: {
        effect: (fn: () => unknown) => fn(),
        get: () => ({
          browserPeer: { id: 'owner' },
          admit: (req: { headers?: Record<string, string> }) => (req.headers?.['x-browser-owner'] === '1' ? { peer: { id: 'owner' } } : { rejection: 401 }),
        }),
      } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use((req as unknown as { body?: Record<string, unknown> }).body ?? {}) },
      enabled: () => enabled,
      gate,
    })
    const toolCtx = {
      tools: {
        register: (tool: { name: string; execute: (args: Record<string, unknown>, exec: { agent: { id: string } }) => Promise<Record<string, unknown>> }) => {
          tools.set(tool.name, tool.execute)
        },
      },
    } as never
    registerBuilderIssueTools(toolCtx, id => id === 'b1' || id === 'b2', {
      gh: async () => { ghCalls++; return JSON.stringify({ html_url: 'https://example.invalid/issues/7', number: 7 }) },
      repos: () => ['owner/repo'],
      personMessage: () => ({ id: 'msg-1', atMs: Date.now() + 10_000, text: '不要做' }),
      structuredConsent: true,
      consentGate: gate,
    })
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => dispatchHttp(input, init)))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
  })

  let posts: Array<Record<string, unknown>> = []
  const propose = async (title: string, agent = 'b1'): Promise<{ id: string; hash: string }> => {
    const d = await tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title, body: `Body of ${title}` }, { agent: { id: agent } })
    expect(d.ok).toBe(true)
    return { id: String(d.id), hash: String(d.consentHash) }
  }
  const watchPosts = (): void => {
    posts = []
    const inner = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn((u: string, i?: RequestInit) => {
      if (i?.method === 'POST' && typeof i.body === 'string') posts.push(JSON.parse(i.body) as Record<string, unknown>)
      return inner(u, i)
    }))
  }
  const groupButton = (n: number): HTMLElement => screen.getByRole('button', { name: `Approve these ${String(n)} one by one…` })

  it('Escape leaves the question whether to approve them all; once they are being approved it does not', async () => {
    await propose('One'); await propose('Two')
    render(<StructuredConsentList t={t} />)
    fireEvent.click(await waitFor(() => groupButton(2)))
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) }) // a read that fails leaves them
    fireEvent.keyDown(screen.getByRole('group'), { key: 'Enter' })
    expect(fireEvent.keyDown(screen.getByRole('group'), { key: 'Escape' })).toBe(false) // taken here: nothing else shuts on it
    expect(screen.queryByRole('group')).toBeNull()
    fireEvent.click(groupButton(2))
    fireEvent.click(screen.getByRole('button', { name: 'Approve these 2' }))
    fireEvent.keyDown(screen.getByRole('group'), { key: 'Escape' })
    expect(screen.getByRole('group')).toBeTruthy()
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('2 approved in this group, 0 not') })
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method !== 'POST').every(([, init]) => init?.cache === 'no-store')).toBe(true)
  })

  it('one session with three proposals: listing first posts nothing, then each is approved with its own hash and files exactly once', async () => {
    const a = await propose('First'); const b = await propose('Second'); const c = await propose('Third')
    watchPosts()
    render(<StructuredConsentList t={t} />)
    await waitFor(() => { expect(groupButton(3)).toBeTruthy() })
    fireEvent.click(groupButton(3))
    const list = screen.getByRole('group')
    for (const p of [a, b, c]) expect(list.textContent).toContain(`${p.id} · owner/repo: `)
    for (const p of [a, b, c]) expect(list.textContent).toContain(p.hash.slice(0, 12))
    expect(posts).toHaveLength(0)
    expect([a, b, c].map(p => gate.get('issue', p.id)?.status)).toEqual(['pending', 'pending', 'pending'])

    fireEvent.click(screen.getByRole('button', { name: 'Approve these 3' }))
    // While the batch runs, the confirm button (and so a second click) is disabled.
    expect((screen.getByRole('button', { name: 'Approve these 3' }) as HTMLButtonElement).disabled).toBe(true)
    await waitFor(() => { expect(screen.queryByText('owner/repo: First')).toBeNull() })
    // No pending card is left, yet the outcome is still on screen.
    expect(screen.getByRole('status').textContent).toBe('3 approved in this group, 0 not')
    expect(posts.map(p => [p.proposalId, p.contentHash, p.decision])).toEqual([[a.id, a.hash, 'approve'], [b.id, b.hash, 'approve'], [c.id, c.hash, 'approve']])
    for (const p of [a, b, c]) {
      expect(await tools.get('superagent_issue_file')!({ id: p.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: true })
      expect(await tools.get('superagent_issue_file')!({ id: p.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: true, already: true })
    }
    expect(ghCalls).toBe(3)
  })

  it('a refusal stays on its own card; the others still go', async () => {
    const a = await propose('Alpha'); const b = await propose('Beta'); const c = await propose('Gamma')
    render(<StructuredConsentList t={t} />)
    await waitFor(() => { expect(groupButton(3)).toBeTruthy() })
    fireEvent.click(groupButton(3))
    // Decided elsewhere after the list was shown: the server answers already-decided for this one only.
    expect(gate.decide({ kind: 'issue', proposalId: b.id, contentHash: b.hash, decision: 'reject', actor: { kind: 'owner-ui', by: 'other-tab' } }).ok).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Approve these 3' }))
    // Wait until the list has re-read and every card is gone (b is no longer pending either): the outcome,
    // with the refused proposal and its reason, must still be shown.
    await waitFor(() => { expect(screen.queryByText('owner/repo: Gamma')).toBeNull() })
    expect(screen.queryByText('owner/repo: Beta')).toBeNull()
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('2 approved in this group, 1 not')
    expect(status.textContent).toContain(`${b.id}: `)
    expect(gate.get('issue', a.id)?.status).toBe('approved')
    expect(gate.get('issue', b.id)?.status).toBe('rejected')
    expect(gate.get('issue', c.id)?.status).toBe('approved')
  })

  it('sends only the cards that were listed: one that arrives while confirming stays pending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const a = await propose('Listed one'); const b = await propose('Listed two')
      watchPosts()
      render(<StructuredConsentList t={t} />)
      await waitFor(() => { expect(groupButton(2)).toBeTruthy() })
      fireEvent.click(groupButton(2))
      const late = await propose('Arrived late')
      // Let the list's next poll pick the late card up, so the component really holds three rows while the
      // confirmation still lists two; only then confirm.
      await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
      await waitFor(() => { expect(screen.getByText('owner/repo: Arrived late')).toBeTruthy() })
      fireEvent.click(screen.getByRole('button', { name: 'Approve these 2' }))
      await waitFor(() => { expect(screen.getByRole('status')).toBeTruthy() })
      expect(posts.map(p => p.proposalId)).toEqual([a.id, b.id])
      expect(gate.get('issue', late.id)?.status).toBe('pending')
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancel posts nothing, a lone card has no group action, and sessions are grouped apart', async () => {
    await propose('Mine one'); await propose('Mine two'); await propose('Theirs', 'b2')
    watchPosts()
    render(<StructuredConsentList t={t} />)
    await waitFor(() => { expect(groupButton(2)).toBeTruthy() })
    expect(screen.queryByRole('button', { name: /one by one/ , hidden: false })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /one by one/ })).toHaveLength(1)
    expect(screen.getByText('Session b1: 2 pending')).toBeTruthy()
    expect(screen.queryByText(/Session b2/)).toBeNull()
    fireEvent.click(groupButton(2))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('group')).toBeNull()
    expect(posts).toHaveLength(0)
  })

  it('groups by session in first-seen order and keeps each group\'s order', () => {
    const row = (proposalId: string, session: string): StructuredConsentRow => ({ kind: 'issue', proposalId, contentHash: 'a'.repeat(64), session, status: 'pending', registeredAt: 't' })
    expect(groupConsentRows([row('1', 's2'), row('2', 's1'), row('3', 's2')]).map(g => [g.session, g.rows.map(r => r.proposalId)]))
      .toEqual([['s2', ['1', '3']], ['s1', ['2']]])
  })
})
