// @vitest-environment jsdom
/**
 * #967 harmless end-to-end UI fixture: wires the real `<StructuredConsentList />` React UI, the real
 * `registerConsentFace` HTTP handler (`/__dsh_a2a/superagent/consent`), the real `StructuredConsentGate`,
 * and `registerBuilderIssueTools` (with a synthetic `gh` transport) to verify that clicking the rendered
 * browser owner Approve / Reject buttons displays and binds the exact proposed content & contentHash.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StructuredConsentList, type StructuredConsentListProps } from '../../src/client/StructuredConsentList.tsx'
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

describe('StructuredConsentList end-to-end owner UI confirmation (#967)', () => {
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
    registerBuilderIssueTools(toolCtx, id => id === 'b1', {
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

  it('displays exact proposed content & contentHash; clicking Approve unlocks single-shot execution and clicking Reject blocks execution', async () => {
    // 1) Propose issue #1 -> before clicking Approve, filing is refused even with a newer chat message.
    const d1 = await tools.get('superagent_issue_propose')!({
      repo: 'owner/repo',
      title: 'Fix flaky gate',
      body: 'Exact synthetic issue body to confirm.',
    }, { agent: { id: 'b1' } })
    expect(d1.ok).toBe(true)
    const hash1 = String(d1.consentHash)

    expect(await tools.get('superagent_issue_file')!({ id: d1.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'not-confirmed' })
    expect(ghCalls).toBe(0)

    // Render real browser owner UI and assert the exact summary, preview body, and contentHash are shown.
    render(<StructuredConsentList t={t} />)
    await waitFor(() => {
      expect(screen.getByText('owner/repo: Fix flaky gate')).toBeTruthy()
      expect(screen.getByText('Exact synthetic issue body to confirm.')).toBeTruthy()
      expect(screen.getByText(`Content hash: ${hash1}`)).toBeTruthy()
    })

    // Click real Approve button -> HTTP POST -> unlocks superagent_issue_file once.
    fireEvent.click(screen.getByRole('button', { name: 'Approve execution' }))
    await waitFor(() => {
      expect(screen.queryByText('owner/repo: Fix flaky gate')).toBeNull()
    })
    expect(gate.get('issue', String(d1.id))?.status).toBe('approved')

    const filed = await tools.get('superagent_issue_file')!({ id: d1.id }, { agent: { id: 'b1' } })
    expect(filed).toMatchObject({ ok: true, filed: { url: 'https://example.invalid/issues/7', number: 7 } })
    expect(ghCalls).toBe(1)

    // 2) Propose issue #2 -> click real Reject button -> filing is permanently blocked.
    cleanup()
    const d2 = await tools.get('superagent_issue_propose')!({
      repo: 'owner/repo',
      title: 'Unwanted draft',
      body: 'Owner will reject this in UI.',
    }, { agent: { id: 'b1' } })
    render(<StructuredConsentList t={t} />)
    await waitFor(() => {
      expect(screen.getByText('owner/repo: Unwanted draft')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => {
      expect(screen.queryByText('owner/repo: Unwanted draft')).toBeNull()
    })
    expect(await tools.get('superagent_issue_file')!({ id: d2.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'rejected' })
    expect(ghCalls).toBe(1)
  })

  it('renders nothing when superagentStructuredConsent is disabled', async () => {
    enabled = false
    await tools.get('superagent_issue_propose')!({
      repo: 'owner/repo',
      title: 'Hidden when off',
      body: 'Body',
    }, { agent: { id: 'b1' } })
    const { container } = render(<StructuredConsentList t={t} />)
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalled()
    })
    expect(container.innerHTML).toBe('')
  })
})
