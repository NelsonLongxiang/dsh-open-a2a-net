// @vitest-environment node
/**
 * #967 G2/G3: opt-in content-hash-bound structured owner consent gate across all four apply/file entrypoints
 * (`superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, `a2a_member_rules_apply`)
 * and the browser-owner-only `/__dsh_a2a/superagent/consent` face.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerConsentFace } from '../../src/faces/consent.ts'
import { registerBuilderIssueTools, registerBuilderTools } from '../../src/superagent/host/builder-tools.ts'
import { StructuredConsentGate, consentPayloadHash } from '../../src/superagent/host/consent-gate.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import type { StaffingChange, StaffingEntry, StaffingExecutor } from '../../src/superagent/host/staffing.ts'

describe('StructuredConsentGate core invariants (#967)', () => {
  it('binds decisions to canonical content hash, refuses non-owner-ui actors, and prevents replay after consume', () => {
    const gate = new StructuredConsentGate(() => new Date('2026-12-04T00:00:00Z'))
    const h1 = consentPayloadHash('blueprint', 'bp-1', { ops: [{ op: 'session.join', params: { session: 's1' } }], summary: 'Join' })
    const hSame = consentPayloadHash('blueprint', 'bp-1', { summary: 'Join', ops: [{ params: { session: 's1' }, op: 'session.join' }] })
    const hMutated = consentPayloadHash('blueprint', 'bp-1', { summary: 'Join 2', ops: [{ op: 'session.join', params: { session: 's1' } }] })
    expect(h1).toBe(hSame)
    expect(h1).not.toBe(hMutated)

    gate.register({ kind: 'blueprint', proposalId: 'bp-1', contentHash: h1, session: 'b1' })
    expect(gate.verify('blueprint', 'bp-1', h1).ok).toBe(false)

    // Model, RPC, a2a-owner-proxy, delegate, and plain text actors are all refused.
    for (const kind of ['model', 'rpc', 'a2a-owner-proxy', 'text', 'delegate'] as const) {
      const denied = gate.decide({ kind: 'blueprint', proposalId: 'bp-1', contentHash: h1, decision: 'approve', actor: { kind, by: 'caller' } })
      expect(denied).toMatchObject({ ok: false, code: 'forbidden-actor' })
    }

    // Wrong hash is refused.
    expect(gate.decide({ kind: 'blueprint', proposalId: 'bp-1', contentHash: hMutated, decision: 'approve', actor: { kind: 'owner-ui', by: 'browser-owner' } })).toMatchObject({ ok: false, code: 'content-changed' })

    // Genuine owner UI approve passes for h1, fails for mutated hash, and fails after consume.
    expect(gate.decide({ kind: 'blueprint', proposalId: 'bp-1', contentHash: h1, decision: 'approve', actor: { kind: 'owner-ui', by: 'browser-owner' } })).toMatchObject({ ok: true })
    expect(gate.verify('blueprint', 'bp-1', hMutated)).toMatchObject({ ok: false, code: 'content-changed' })
    expect(gate.verify('blueprint', 'bp-1', h1)).toMatchObject({ ok: true })
    gate.consume('blueprint', 'bp-1')
    expect(gate.verify('blueprint', 'bp-1', h1)).toMatchObject({ ok: false, code: 'not-confirmed' })
  })
})

describe('/__dsh_a2a/superagent/consent face (#967)', () => {
  type Handler = (req: unknown, res: unknown) => void
  let dir = ''
  let handler: Handler = () => {}
  let delegateToken = ''
  let gate: StructuredConsentGate
  const at = new Date('2026-12-04T00:00:00Z')

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'consent-face-'))
    gate = new StructuredConsentGate(() => at)
    const store = join(dir, 'delegates.json')
    configureOwnerDelegates(new OwnerDelegates(store, join(dir, 'audit.jsonl'), () => at))
    delegateToken = issueOwnerDelegate(store, 'coordinator', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'c'.repeat(40)}`, id: 'dc' }),
      now: () => at,
    }).token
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
      enabled: () => true,
      gate,
    })
  })
  afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

  const call = (method: string, url: string, headers: Record<string, string> = {}, body?: Record<string, unknown>) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      let status = 0
      handler({ method, url, headers, body, socket: { localPort: 3080 } }, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
      })
    })

  it('refuses unauthenticated callers (401) and refuses delegates on POST (403 owner-ui-only); browser owner confirms', async () => {
    const hash = consentPayloadHash('issue', 'is-1', { repo: 'o/r', title: 't', body: 'b' })
    gate.register({ kind: 'issue', proposalId: 'is-1', contentHash: hash, session: 'b1' })

    expect((await call('GET', '/__dsh_a2a/superagent/consent')).status).toBe(401)

    // Delegate can inspect GET, but POST decision is strictly 403 owner-ui-only.
    const listOut = await call('GET', '/__dsh_a2a/superagent/consent?session=b1', { [OWNER_DELEGATE_HEADER]: delegateToken })
    expect(listOut.status).toBe(200)
    expect((listOut.body.records as unknown[]).length).toBe(1)

    const delegatePost = await call('POST', '/__dsh_a2a/superagent/consent', { [OWNER_DELEGATE_HEADER]: delegateToken }, {
      kind: 'issue', proposalId: 'is-1', contentHash: hash, decision: 'approve',
    })
    expect(delegatePost.status).toBe(403)
    expect(delegatePost.body.code).toBe('owner-ui-only')

    // Browser owner confirms via UI.
    const ownerPost = await call('POST', '/__dsh_a2a/superagent/consent', { 'x-browser-owner': '1' }, {
      kind: 'issue', proposalId: 'is-1', contentHash: hash, decision: 'approve',
    })
    expect(ownerPost.status).toBe(200)
    expect(gate.verify('issue', 'is-1', hash).ok).toBe(true)
  })
})

describe('All four apply/file entrypoints under structuredConsent OFF vs ON (#967)', () => {
  let dir = ''
  const mkTools = (structuredConsent: boolean, gate: StructuredConsentGate) => {
    const tools = new Map<string, (args: Record<string, unknown>, exec: { agent: { id: string } }) => Promise<Record<string, unknown>>>()
    const ctx = {
      tools: {
        register: (t: { name: string; execute: (args: Record<string, unknown>, exec: { agent: { id: string } }) => Promise<Record<string, unknown>> }) => {
          tools.set(t.name, t.execute)
        },
      },
    } as never
    const entries = new Map<string, StaffingEntry>()
    let agreedCount = 0
    const staffing: Partial<StaffingExecutor> = {
      submit: async (change: StaffingChange) => {
        const entry: StaffingEntry = {
          id: change.id, source: change.source, by: change.by, summary: change.summary,
          ops: change.ops, hash: 'a'.repeat(64), at: '2026-12-04T00:00:00.000Z', state: 'awaiting', cards: {}, steps: [],
        }
        entries.set(entry.id, entry)
        return { ok: true, entry }
      },
      get: id => entries.get(id),
      agree: async (id, via) => {
        const entry = entries.get(id)!
        agreedCount++
        entry.agreed = { at: '2026-12-04T00:01:00.000Z', via }
        entry.state = 'done'
        return { ok: true, entry }
      },
      withdraw: (id) => {
        const entry = entries.get(id)!
        entry.state = 'withdrawn'
        return { ok: true }
      },
    }
    let personReply: { id: string; atMs: number; text: string } | undefined = {
      id: 'msg-no', atMs: Date.parse('2026-12-04T00:00:10.000Z'), text: '不要做',
    }
    let filedCalls = 0
    registerBuilderTools(
      ctx,
      id => id === 'b1',
      () => ({ teams: [], sessions: [], nameOf: id => id, presetOf: () => undefined, staffing: [] }),
      {
        staffing: () => staffing as StaffingExecutor,
        personMessage: () => personReply,
        teamRules: () => undefined,
        structuredConsent,
        consentGate: gate,
      },
    )
    registerBuilderIssueTools(ctx, id => id === 'b1', {
      gh: async () => { filedCalls++; return JSON.stringify({ html_url: 'https://example.invalid/1', number: 1 }) },
      repos: () => ['owner/repo'],
      personMessage: () => personReply,
      now: () => Date.parse('2026-12-04T00:00:00.000Z'),
      structuredConsent,
      consentGate: gate,
    })
    return {
      tools,
      entries,
      getAgreedCount: () => agreedCount,
      getFiledCalls: () => filedCalls,
      setPerson: (p: typeof personReply) => { personReply = p },
    }
  }

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'consent-host-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('flag OFF keeps legacy timestamp-gate behavior on blueprint and issue entrypoints', async () => {
    const gate = new StructuredConsentGate()
    const env = mkTools(false, gate)
    const bp = await env.tools.get('superagent_blueprint_propose')!({ summary: 'Join s1', ops: [{ op: 'session.join', params: { session: 's1' } }] }, { agent: { id: 'b1' } })
    expect(bp.ok).toBe(true)
    expect(bp.consentHash).toBeUndefined()
    const applied = await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })
    expect(applied.ok).toBe(true)
    expect(env.getAgreedCount()).toBe(1)

    const draft = await env.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Bug', body: 'Details' }, { agent: { id: 'b1' } })
    expect(draft.ok).toBe(true)
    const filed = await env.tools.get('superagent_issue_file')!({ id: draft.id }, { agent: { id: 'b1' } })
    expect(filed.ok).toBe(true)
    expect(env.getFiledCalls()).toBe(1)
  })

  it('flag ON blocks text-only replies ("不要做"), honors UI reject, invalidates on mutation, and allows UI approve on blueprint & issue', async () => {
    const gate = new StructuredConsentGate()
    const env = mkTools(true, gate)

    // 1) Blueprint: text reply "不要做" is refused (not-confirmed)
    const bp = await env.tools.get('superagent_blueprint_propose')!({ summary: 'Join s1', ops: [{ op: 'session.join', params: { session: 's1' } }] }, { agent: { id: 'b1' } })
    expect(bp.ok).toBe(true)
    expect(typeof bp.consentHash).toBe('string')
    const deniedText = await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })
    expect(deniedText).toMatchObject({ ok: false, code: 'not-confirmed' })
    expect(env.getAgreedCount()).toBe(0)

    // UI reject marks blueprint withdrawn and refuses apply
    gate.decide({ kind: 'blueprint', proposalId: String(bp.id), contentHash: String(bp.consentHash), decision: 'reject', actor: { kind: 'owner-ui', by: 'owner' } })
    const deniedReject = await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })
    expect(deniedReject).toMatchObject({ ok: false, code: 'rejected' })
    expect(env.entries.get(String(bp.id))?.state).toBe('withdrawn')

    // New blueprint: UI approve -> mutate summary -> invalidated (content-changed)!
    const bp2 = await env.tools.get('superagent_blueprint_propose')!({ summary: 'Join s2', ops: [{ op: 'session.join', params: { session: 's2' } }] }, { agent: { id: 'b1' } })
    gate.decide({ kind: 'blueprint', proposalId: String(bp2.id), contentHash: String(bp2.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    ;(env.entries.get(String(bp2.id)) as { summary?: string }).summary = 'Tampered summary'
    const mutated = await env.tools.get('superagent_blueprint_apply')!({ id: bp2.id }, { agent: { id: 'b1' } })
    expect(mutated).toMatchObject({ ok: false, code: 'content-changed' })

    // Restore original summary -> succeeds!
    ;(env.entries.get(String(bp2.id)) as { summary?: string }).summary = 'Join s2'
    const okBp = await env.tools.get('superagent_blueprint_apply')!({ id: bp2.id }, { agent: { id: 'b1' } })
    expect(okBp.ok).toBe(true)
    expect(env.getAgreedCount()).toBe(1)

    // 2) Issue draft: text reply "不要做" refused; UI approve succeeds; reject marks rejected
    const d1 = await env.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Issue 1', body: 'Body 1' }, { agent: { id: 'b1' } })
    expect(await env.tools.get('superagent_issue_file')!({ id: d1.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'not-confirmed' })
    expect(env.getFiledCalls()).toBe(0)
    gate.decide({ kind: 'issue', proposalId: String(d1.id), contentHash: String(d1.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(await env.tools.get('superagent_issue_file')!({ id: d1.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: true })
    expect(env.getFiledCalls()).toBe(1)

    const d2 = await env.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Issue 2', body: 'Body 2' }, { agent: { id: 'b1' } })
    gate.decide({ kind: 'issue', proposalId: String(d2.id), contentHash: String(d2.consentHash), decision: 'reject', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(await env.tools.get('superagent_issue_file')!({ id: d2.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'rejected' })
    expect(env.getFiledCalls()).toBe(1)
  })

  it('flag ON protects both router-rules (superagent_rules_apply) and member-rules (a2a_member_rules_apply) against text bypass', () => {
    const gate = new StructuredConsentGate()
    let nowIso = '2026-12-04T00:00:00.000Z'
    const host = new SuperagentHost({
      canvasTeam: (name: string) => (name === 'ops' ? { local: ['r1', 'm1'], remote: [] } : undefined),
      home: dir,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      now: () => nowIso,
      structuredConsent: true,
      consentGate: gate,
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'r1', rules: [], dispatch: 'old' }, () => true)).toMatchObject({ ok: true })

    const textNo = { id: 'msg-no', atMs: Date.parse('2026-12-04T00:01:00.000Z'), text: '不要做' }

    // 3) Router rules (`dispatch`)
    const rp = host.proposeRules('dispatch', 'r1', 'new dispatch', 'test')
    expect(rp.ok).toBe(true)
    expect(typeof rp.consentHash).toBe('string')
    expect(host.applyRules('dispatch', 'r1', textNo)).toMatchObject({ ok: false, code: 'not-confirmed' })
    gate.decide({ kind: 'router-rules', proposalId: String(rp.proposal_id), contentHash: String(rp.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(host.applyRules('dispatch', 'r1', undefined)).toMatchObject({ ok: true, scope: 'dispatch' })
    expect(host.settings.dispatch).toBe('new dispatch')

    // 4) Member rules (`member:m1`)
    nowIso = '2026-12-04T00:02:00.000Z'
    const mp = host.proposeRules('member:m1', 'm1', { role: 'QA', rules: [{ name: 'check', text: 'verify' }] }, 'update member')
    expect(mp.ok).toBe(true)
    expect(host.applyRules('member:m1', 'm1', { id: 'msg-no-2', atMs: Date.parse('2026-12-04T00:03:00.000Z'), text: '先等等' })).toMatchObject({ ok: false, code: 'not-confirmed' })
    // Reject blocks apply
    gate.decide({ kind: 'member-rules', proposalId: String(mp.proposal_id), contentHash: String(mp.consentHash), decision: 'reject', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(host.applyRules('member:m1', 'm1', textNo)).toMatchObject({ ok: false, code: 'rejected' })

    // Re-propose resets to pending -> UI approve -> applies!
    nowIso = '2026-12-04T00:04:00.000Z'
    const mp2 = host.proposeRules('member:m1', 'm1', { role: 'QA v2', rules: [{ name: 'check', text: 'verify v2' }] }, 'update member v2')
    gate.decide({ kind: 'member-rules', proposalId: String(mp2.proposal_id), contentHash: String(mp2.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(host.applyRules('member:m1', 'm1', undefined)).toMatchObject({ ok: true, scope: 'member:m1' })
    expect(host.settings.profiles.m1?.role).toBe('QA v2')
  })
})
