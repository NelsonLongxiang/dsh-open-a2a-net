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
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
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

  const OWNER = { kind: 'owner-ui', by: 'owner' } as const
  const approved = () => {
    const gate = new StructuredConsentGate(() => new Date('2026-12-04T00:00:00Z'))
    const hash = consentPayloadHash('blueprint', 'bp-g', { summary: 'g' })
    gate.register({ kind: 'blueprint', proposalId: 'bp-g', contentHash: hash, session: 'b1' })
    expect(gate.decide({ kind: 'blueprint', proposalId: 'bp-g', contentHash: hash, decision: 'approve', actor: OWNER })).toMatchObject({ ok: true })
    return { gate, hash }
  }

  it('C3: deciding an already-decided consent is refused and changes nothing (approve then reject, reject then approve)', () => {
    const { gate, hash } = approved()
    const before = gate.get('blueprint', 'bp-g')
    expect(gate.decide({ kind: 'blueprint', proposalId: 'bp-g', contentHash: hash, decision: 'reject', actor: OWNER })).toMatchObject({ ok: false, code: 'already-decided' })
    expect(gate.get('blueprint', 'bp-g')).toEqual(before)
    expect(gate.get('blueprint', 'bp-g')?.status).toBe('approved')

    const h2 = consentPayloadHash('issue', 'is-g', { t: 1 })
    gate.register({ kind: 'issue', proposalId: 'is-g', contentHash: h2, session: 'b1' })
    gate.decide({ kind: 'issue', proposalId: 'is-g', contentHash: h2, decision: 'reject', actor: OWNER })
    expect(gate.decide({ kind: 'issue', proposalId: 'is-g', contentHash: h2, decision: 'approve', actor: OWNER })).toMatchObject({ ok: false, code: 'already-decided' })
    expect(gate.get('issue', 'is-g')?.status).toBe('rejected')
  })

  it('C6: while a claimed execution is in flight a second verify and a second claim are refused with in-flight', () => {
    const { gate, hash } = approved()
    expect(gate.claim('blueprint', 'bp-g', hash)).toMatchObject({ ok: true })
    expect(gate.get('blueprint', 'bp-g')?.status).toBe('executing')
    expect(gate.verify('blueprint', 'bp-g', hash)).toMatchObject({ ok: false, code: 'in-flight' })
    expect(gate.claim('blueprint', 'bp-g', hash)).toMatchObject({ ok: false, code: 'in-flight' })
    expect(gate.get('blueprint', 'bp-g')?.status).toBe('executing')
  })

  it('C7: an executed consent can be neither verified nor claimed again, and its record stays executed', () => {
    const { gate, hash } = approved()
    gate.claim('blueprint', 'bp-g', hash)
    gate.complete('blueprint', 'bp-g')
    expect(gate.verify('blueprint', 'bp-g', hash)).toMatchObject({ ok: false, code: 'already-executed' })
    expect(gate.claim('blueprint', 'bp-g', hash)).toMatchObject({ ok: false, code: 'already-executed' })
    expect(gate.get('blueprint', 'bp-g')?.status).toBe('executed')
  })

  it('C8: an uncertain consent is never re-applied (verify and claim refuse), and the record keeps its note', () => {
    const { gate, hash } = approved()
    gate.claim('blueprint', 'bp-g', hash)
    gate.markUncertain('blueprint', 'bp-g', 'transport dropped')
    expect(gate.verify('blueprint', 'bp-g', hash)).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(gate.claim('blueprint', 'bp-g', hash)).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(gate.get('blueprint', 'bp-g')).toMatchObject({ status: 'uncertain', outcomeNote: 'transport dropped' })
  })
})

describe('/__dsh_a2a/superagent/consent face (#967)', () => {
  type Handler = (req: unknown, res: unknown) => void
  let dir = ''
  let handler: Handler = () => {}
  let delegateToken = ''
  let gate: StructuredConsentGate
  let faceEnabled = true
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
      enabled: () => faceEnabled,
      gate,
    })
    faceEnabled = true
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

  it('refuses POST when superagentStructuredConsent is disabled (409) without writing any decision record, and GET reports enabled=false with empty records', async () => {
    faceEnabled = false
    const hash = consentPayloadHash('issue', 'is-off', { repo: 'o/r', title: 't', body: 'b' })
    gate.register({ kind: 'issue', proposalId: 'is-off', contentHash: hash, session: 'b1' })

    const getOff = await call('GET', '/__dsh_a2a/superagent/consent', { 'x-browser-owner': '1' })
    expect(getOff.status).toBe(200)
    expect(getOff.body).toEqual({ ok: true, enabled: false, records: [] })

    const postOff = await call('POST', '/__dsh_a2a/superagent/consent', { 'x-browser-owner': '1' }, {
      kind: 'issue', proposalId: 'is-off', contentHash: hash, decision: 'approve',
    })
    expect(postOff.status).toBe(409)
    expect(postOff.body.code).toBe('structured-consent-disabled')
    // Zero mutation written to the gate when disabled.
    expect(gate.get('issue', 'is-off')?.status).toBe('pending')
    expect(gate.get('issue', 'is-off')?.decidedAt).toBeUndefined()
  })
})

describe('All four apply/file entrypoints under structuredConsent OFF vs ON (#967)', () => {
  let dir = ''
  const mkTools = (
    structuredConsent: boolean,
    gate: StructuredConsentGate,
    ghImpl?: (args: string[]) => Promise<string>,
    agreeImpl?: (id: string, via: string) => Promise<{ ok: false; code: string; error: string } | undefined>,
  ) => {
    const tools = new Map<string, (args: Record<string, unknown>, exec: { agent: { id: string }; signal?: AbortSignal }) => Promise<Record<string, unknown>>>()
    const ctx = {
      tools: {
        register: (t: { name: string; execute: (args: Record<string, unknown>, exec: { agent: { id: string }; signal?: AbortSignal }) => Promise<Record<string, unknown>> }) => {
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
        const injected = agreeImpl === undefined ? undefined : await agreeImpl(id, via)
        if (injected !== undefined) return injected as never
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
      gh: async (args) => {
        filedCalls++
        if (ghImpl !== undefined) return await ghImpl(args)
        return JSON.stringify({ html_url: 'https://example.invalid/1', number: 1 })
      },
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

  // #967: the two rules entrances called as the tools a session calls, with a person's reply newer than the proposal —
  // what the old timestamp gate would let through. Under structured consent only the owner's click does.
  it.each([
    { kind: 'router-rules', caller: 'r1', propose: 'superagent_rules_propose', apply: 'superagent_rules_apply', applyArgs: { scope: 'dispatch' }, proposeArgs: { scope: 'dispatch', text: 'new dispatch', reason: 'why' }, read: (h: SuperagentHost) => h.settings.dispatch, before: 'old', after: 'new dispatch' },
    { kind: 'member-rules', caller: 'm1', propose: 'a2a_member_rules_propose', apply: 'a2a_member_rules_apply', applyArgs: {}, proposeArgs: { role: 'QA', rules: [{ name: 'check', text: 'verify', enabled: true }], reason: 'why' }, read: (h: SuperagentHost) => h.settings.profiles.m1?.role, before: undefined, after: 'QA' },
  ] as const)('the tool $apply is not carried by a reply in the session, only by the owner\'s click', async entry => {
    const gate = new StructuredConsentGate()
    let reply = { id: 'msg-no', atMs: Date.parse('2026-12-04T00:01:00.000Z'), text: '不要做' }
    const host = new SuperagentHost({
      canvasTeam: (name: string) => (name === 'ops' ? { local: ['r1', 'm1'], remote: [] } : undefined),
      home: dir, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
      now: () => '2026-12-04T00:00:00.000Z', personMessage: () => reply, structuredConsent: true, consentGate: gate,
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'r1', rules: [], dispatch: 'old' }, () => true)).toMatchObject({ ok: true })
    const registered = new Map<string, (args: unknown, exec: unknown) => Promise<Record<string, unknown>>>()
    registerSuperagentTools({ tools: { register: (tool: { name: string; execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }) => { registered.set(tool.name, tool.execute) } } } as never, () => host)
    const call = (name: string, args: unknown) => registered.get(name)!(args, { agent: { id: entry.caller }, signal: new AbortController().signal })

    const proposed = await call(entry.propose, entry.proposeArgs)
    expect(proposed).toMatchObject({ ok: true })
    for (const text of ['不要做', '先等等', '为什么要改', '同意', 'yes, apply it']) {
      reply = { ...reply, text }
      expect(await call(entry.apply, entry.applyArgs), text).toMatchObject({ ok: false, code: 'not-confirmed' })
    }
    expect(entry.read(host)).toBe(entry.before)

    expect(gate.decide({ kind: entry.kind, proposalId: String(proposed.proposal_id), contentHash: String(proposed.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })).toMatchObject({ ok: true })
    expect(await call(entry.apply, entry.applyArgs)).toMatchObject({ ok: true })
    expect(entry.read(host)).toBe(entry.after)
  })

  it.each(['dispatch', 'member:m1'] as const)('#1139 review: a %s proposal whose consent record was never made (gate off, or record lost) is registered on apply, listed for the owner, and runs once confirmed', scope => {
    const by = scope === 'dispatch' ? 'r1' : 'm1'
    const kind = scope === 'dispatch' ? 'router-rules' : 'member-rules'
    const make = (structuredConsent: boolean, gate?: StructuredConsentGate) => {
      const host = new SuperagentHost({
        canvasTeam: (name: string) => (name === 'ops' ? { local: ['r1', 'm1'], remote: [] } : undefined),
        home: dir, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
        now: () => '2026-12-04T00:00:00.000Z', structuredConsent, ...(gate !== undefined ? { consentGate: gate } : {}),
      } as never)
      return host
    }
    // Proposed under the old gate: no consent record exists anywhere.
    const before = make(false)
    expect(before.saveSettings({ canvas: 'ops', router: 'r1', rules: [], dispatch: 'old' }, () => true)).toMatchObject({ ok: true })
    const proposal = scope === 'dispatch'
      ? before.proposeRules('dispatch', by, 'new dispatch', 'test')
      : before.proposeRules('member:m1', by, { role: 'QA', rules: [{ name: 'check', text: 'verify' }] }, 'update member')
    expect(proposal.ok).toBe(true)
    // Restart with the structured gate on and an empty record store.
    const gate = new StructuredConsentGate()
    const after = make(true, gate)
    expect(gate.list().filter(r => r.proposalId === String(proposal.proposal_id))).toEqual([])
    expect(after.applyRules(scope, by, { id: 'msg', atMs: Date.parse('2026-12-04T00:05:00.000Z'), text: 'go' })).toMatchObject({ ok: false, code: 'not-confirmed' })
    const record = gate.list().find(r => r.proposalId === String(proposal.proposal_id))
    expect(record, JSON.stringify(gate.list())).toMatchObject({ kind, status: 'pending' })
    gate.decide({ kind, proposalId: record!.proposalId, contentHash: record!.contentHash, decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(after.applyRules(scope, by, undefined)).toMatchObject({ ok: true, scope })
    expect(after.applyRules(scope, by, undefined)).toMatchObject({ ok: false })
  })

  it('atomically claims issue consent before async transport: enforces single execution under concurrency and never auto-rearms on cancellation or indeterminate failure', async () => {
    // 1) Concurrent calls against a deferred synthetic transport execute gh EXACTLY ONCE.
    const gate = new StructuredConsentGate()
    let releaseGh!: (value: string) => void
    const deferredGh = new Promise<string>((resolve) => { releaseGh = resolve })
    const envConcurrent = mkTools(true, gate, () => deferredGh)

    const d = await envConcurrent.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Concurrent test', body: 'Single shot' }, { agent: { id: 'b1' } })
    gate.decide({ kind: 'issue', proposalId: String(d.id), contentHash: String(d.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })

    const p1 = envConcurrent.tools.get('superagent_issue_file')!({ id: d.id }, { agent: { id: 'b1' } })
    // Consent is already synchronously claimed (`executing`) BEFORE the transport resolves.
    expect(gate.get('issue', String(d.id))?.status).toBe('executing')
    const p2 = envConcurrent.tools.get('superagent_issue_file')!({ id: d.id }, { agent: { id: 'b1' } })

    releaseGh(JSON.stringify({ html_url: 'https://example.invalid/42', number: 42 }))
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toMatchObject({ ok: true, filed: { url: 'https://example.invalid/42', number: 42 } })
    expect(r2).toMatchObject({ ok: false, code: 'in-flight' })
    expect(envConcurrent.getFiledCalls()).toBe(1)
    expect(gate.get('issue', String(d.id))?.status).toBe('executed')

    // 2) Indeterminate transport failure marks consent `uncertain` and blocks silent retry (no double-file).
    const gateErr = new StructuredConsentGate()
    const envErr = mkTools(true, gateErr, async () => { throw new Error('ECONNRESET synthetic timeout') })
    const dErr = await envErr.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Uncertain test', body: 'Network drop' }, { agent: { id: 'b1' } })
    gateErr.decide({ kind: 'issue', proposalId: String(dErr.id), contentHash: String(dErr.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })

    const firstTry = await envErr.tools.get('superagent_issue_file')!({ id: dErr.id }, { agent: { id: 'b1' } })
    expect(firstTry).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(gateErr.get('issue', String(dErr.id))?.status).toBe('uncertain')
    expect(envErr.getFiledCalls()).toBe(1)

    const retryAfterUncertain = await envErr.tools.get('superagent_issue_file')!({ id: dErr.id }, { agent: { id: 'b1' } })
    expect(retryAfterUncertain).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(envErr.getFiledCalls()).toBe(1)

    // 3) Pre-flight cancellation marks `cancelled` with zero external calls; in-flight abort marks `cancelled` and refuses replay.
    const gateCancel = new StructuredConsentGate()
    let hangResolve!: (value: string) => void
    const envCancel = mkTools(true, gateCancel, () => new Promise<string>(resolve => { hangResolve = resolve }))
    const dPre = await envCancel.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Pre-cancel', body: 'Abort before call' }, { agent: { id: 'b1' } })
    gateCancel.decide({ kind: 'issue', proposalId: String(dPre.id), contentHash: String(dPre.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    const preAc = new AbortController()
    preAc.abort()
    const preOut = await envCancel.tools.get('superagent_issue_file')!({ id: dPre.id }, { agent: { id: 'b1' }, signal: preAc.signal })
    expect(preOut).toMatchObject({ ok: false, code: 'cancelled' })
    expect(envCancel.getFiledCalls()).toBe(0)
    expect(gateCancel.get('issue', String(dPre.id))?.status).toBe('cancelled')
    expect(await envCancel.tools.get('superagent_issue_file')!({ id: dPre.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'cancelled' })
    expect(envCancel.getFiledCalls()).toBe(0)

    const dMid = await envCancel.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'Mid-cancel', body: 'Abort in flight' }, { agent: { id: 'b1' } })
    gateCancel.decide({ kind: 'issue', proposalId: String(dMid.id), contentHash: String(dMid.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    const midAc = new AbortController()
    const midPromise = envCancel.tools.get('superagent_issue_file')!({ id: dMid.id }, { agent: { id: 'b1' }, signal: midAc.signal })
    midAc.abort()
    const midOut = await midPromise
    hangResolve(JSON.stringify({ html_url: 'https://example.invalid/99', number: 99 }))
    expect(midOut).toMatchObject({ ok: false, code: 'cancelled' })
    expect(envCancel.getFiledCalls()).toBe(1)
    expect(gateCancel.get('issue', String(dMid.id))?.status).toBe('cancelled')
    expect(await envCancel.tools.get('superagent_issue_file')!({ id: dMid.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'cancelled' })
    expect(envCancel.getFiledCalls()).toBe(1)
  })

  const applyBlueprint = async (env: ReturnType<typeof mkTools>, gate: StructuredConsentGate, summary: string) => {
    const bp = await env.tools.get('superagent_blueprint_propose')!({ summary, ops: [{ op: 'session.join', params: { session: 's1' } }] }, { agent: { id: 'b1' } })
    gate.decide({ kind: 'blueprint', proposalId: String(bp.id), contentHash: String(bp.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    return bp
  }

  it('C13: a successful blueprint apply marks the consent executed, and a replay is refused with already-executed and no second agree', async () => {
    const gate = new StructuredConsentGate()
    const env = mkTools(true, gate)
    const bp = await applyBlueprint(env, gate, 'Join once')
    expect(await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: true })
    expect(gate.get('blueprint', String(bp.id))?.status).toBe('executed')
    expect(env.getAgreedCount()).toBe(1)
    // the executed entry is no longer awaiting, and the gate refuses it too
    expect(gate.verify('blueprint', String(bp.id), String(bp.consentHash))).toMatchObject({ ok: false, code: 'already-executed' })
    expect(await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false })
    expect(env.getAgreedCount()).toBe(1)
  })

  it('C12: when staffing.agree fails (thrown or refused) the consent becomes uncertain, not executed, and the apply is not re-run', async () => {
    for (const mode of ['throws', 'refuses'] as const) {
      const gate = new StructuredConsentGate()
      const env = mkTools(true, gate, undefined, async () => {
        if (mode === 'throws') throw new Error('agree transport dropped')
        return { ok: false, code: 'conflict', error: 'agree refused by host' }
      })
      const bp = await applyBlueprint(env, gate, 'Join ' + mode)
      const out = await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })
      expect(out).toMatchObject({ ok: false, code: mode === 'throws' ? 'uncertain-outcome' : 'conflict' })
      const rec = gate.get('blueprint', String(bp.id))
      expect(rec?.status, mode).toBe('uncertain')
      expect(rec?.outcomeNote, mode).toContain(mode === 'throws' ? 'agree transport dropped' : 'agree refused by host')
      // a retry never reaches agree again: the gate refuses an uncertain consent
      expect(await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'uncertain-outcome' })
      expect(env.getAgreedCount()).toBe(0)
    }
  })

  it('C6 (blueprint): a second apply while the first agree is in flight is refused with in-flight and agree runs once', async () => {
    const gate = new StructuredConsentGate()
    let release!: () => void
    let agreeCalls = 0
    const env = mkTools(true, gate, undefined, async () => {
      agreeCalls++
      if (agreeCalls === 1) await new Promise<void>(resolve => { release = resolve })
      return undefined
    })
    const bp = await applyBlueprint(env, gate, 'Join concurrently')
    const first = env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })
    await Promise.resolve()
    expect(gate.get('blueprint', String(bp.id))?.status).toBe('executing')
    const second = await env.tools.get('superagent_blueprint_apply')!({ id: bp.id }, { agent: { id: 'b1' } })
    expect(second).toMatchObject({ ok: false, code: 'in-flight' })
    expect(agreeCalls).toBe(1)
    release()
    expect(await first).toMatchObject({ ok: true })
    expect(gate.get('blueprint', String(bp.id))?.status).toBe('executed')
    expect(agreeCalls).toBe(1)
  })

  const rulesHost = (gate: StructuredConsentGate) => {
    const host = new SuperagentHost({
      canvasTeam: (name: string) => (name === 'ops' ? { local: ['r1', 'm1'], remote: [] } : undefined),
      home: dir,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      now: () => '2026-12-04T00:00:00.000Z',
      structuredConsent: true,
      consentGate: gate,
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'r1', rules: [], dispatch: 'old' }, () => true)).toMatchObject({ ok: true })
    return host
  }
  const approvedRules = (host: SuperagentHost, gate: StructuredConsentGate, scope: 'dispatch' | 'member:m1') => {
    const by = scope === 'dispatch' ? 'r1' : 'm1'
    const proposal = scope === 'dispatch'
      ? host.proposeRules('dispatch', by, 'new dispatch', 'test')
      : host.proposeRules('member:m1', by, { role: 'QA', rules: [{ name: 'check', text: 'verify' }] }, 'update member')
    expect(proposal.ok).toBe(true)
    const kind = scope === 'dispatch' ? 'router-rules' : 'member-rules'
    gate.decide({ kind, proposalId: String(proposal.proposal_id), contentHash: String(proposal.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    return { by, kind, id: String(proposal.proposal_id) } as const
  }
  const writes = (host: SuperagentHost) => host as unknown as { writeSettings: (next: unknown) => void }

  it.each(['dispatch', 'member:m1'] as const)('R1 (%s): applyRules takes exclusive ownership (executing) before writing, and a second apply during the write is refused with in-flight', scope => {
    const gate = new StructuredConsentGate()
    const host = rulesHost(gate)
    const { by, kind, id } = approvedRules(host, gate, scope)
    const original = writes(host).writeSettings.bind(host)
    let statusDuringWrite: string | undefined
    let nested: Record<string, unknown> | undefined
    let writeCalls = 0
    writes(host).writeSettings = next => {
      writeCalls++
      if (writeCalls === 1) {
        statusDuringWrite = gate.get(kind, id)?.status
        nested = host.applyRules(scope, by, undefined)
      }
      original(next)
    }
    expect(host.applyRules(scope, by, undefined)).toMatchObject({ ok: true, scope })
    expect(statusDuringWrite).toBe('executing')
    expect(nested).toMatchObject({ ok: false, code: 'in-flight' })
    expect(writeCalls).toBe(1)
  })

  it.each(['dispatch', 'member:m1'] as const)('R2 (%s): a successful rules apply marks the consent executed, and neither verify nor claim can take it again', scope => {
    const gate = new StructuredConsentGate()
    const host = rulesHost(gate)
    const { by, kind, id } = approvedRules(host, gate, scope)
    expect(host.applyRules(scope, by, undefined)).toMatchObject({ ok: true, scope })
    const hash = String(gate.get(kind, id)?.contentHash)
    expect(gate.get(kind, id)?.status).toBe('executed')
    expect(gate.verify(kind, id, hash)).toMatchObject({ ok: false, code: 'already-executed' })
    expect(gate.claim(kind, id, hash)).toMatchObject({ ok: false, code: 'already-executed' })
    // a replay of the applied proposal changes nothing and the record stays executed
    expect(host.applyRules(scope, by, undefined)).toMatchObject({ ok: false })
    expect(gate.get(kind, id)?.status).toBe('executed')
  })

  it.each(['dispatch', 'member:m1'] as const)('R3 (%s): a failing writeSettings makes the consent uncertain with its note, and a retry never writes again', scope => {
    const gate = new StructuredConsentGate()
    const host = rulesHost(gate)
    const { by, kind, id } = approvedRules(host, gate, scope)
    let writeCalls = 0
    writes(host).writeSettings = () => { writeCalls++; throw new Error('disk full synthetic') }
    expect(() => host.applyRules(scope, by, undefined)).toThrow('disk full synthetic')
    expect(gate.get(kind, id)).toMatchObject({ status: 'uncertain', outcomeNote: expect.stringContaining('disk full synthetic') })
    expect(host.applyRules(scope, by, undefined)).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(writeCalls).toBe(1)
    expect(gate.get(kind, id)?.status).toBe('uncertain')
  })

  it('B5: when gh answers without an issue url/number the issue consent becomes uncertain and is never filed again', async () => {
    const gate = new StructuredConsentGate()
    const env = mkTools(true, gate, async () => JSON.stringify({ message: 'accepted' }))
    const draft = await env.tools.get('superagent_issue_propose')!({ repo: 'owner/repo', title: 'No url', body: 'gh answers oddly' }, { agent: { id: 'b1' } })
    gate.decide({ kind: 'issue', proposalId: String(draft.id), contentHash: String(draft.consentHash), decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } })
    expect(await env.tools.get('superagent_issue_file')!({ id: draft.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(gate.get('issue', String(draft.id))).toMatchObject({ status: 'uncertain', outcomeNote: expect.stringContaining('without an issue url/number') })
    expect(env.getFiledCalls()).toBe(1)
    expect(await env.tools.get('superagent_issue_file')!({ id: draft.id }, { agent: { id: 'b1' } })).toMatchObject({ ok: false, code: 'uncertain-outcome' })
    expect(env.getFiledCalls()).toBe(1)
  })


  it('L1: with structured consent OFF applyRules keeps its original refusal order: not-yet before stale', () => {
    const host = new SuperagentHost({
      canvasTeam: (name: string) => (name === 'ops' ? { local: ['r1', 'm1'], remote: [] } : undefined),
      home: dir,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      now: () => '2026-12-04T00:00:00.000Z',
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'r1', rules: [], dispatch: 'old' }, () => true)).toMatchObject({ ok: true })
    const proposal = host.proposeRules('dispatch', 'r1', 'new dispatch', 'test')
    expect(proposal.ok).toBe(true)
    // the rule set changes after the proposal, so it is stale; the owner has not replied since it, so it is also not-yet
    expect(host.saveSettings({ canvas: 'ops', router: 'r1', rules: [], dispatch: 'changed meanwhile' }, () => true)).toMatchObject({ ok: true })
    const before = { id: 'msg-early', atMs: Date.parse('2026-12-03T23:00:00.000Z'), text: 'earlier' }
    const early = host.applyRules('dispatch', 'r1', before)
    const after = host.applyRules('dispatch', 'r1', { id: 'msg-late', atMs: Date.parse('2026-12-04T01:00:00.000Z'), text: 'go' })
    expect(early).toMatchObject({ ok: false, code: 'not-yet' })
    expect(after).toMatchObject({ ok: false, code: 'stale' })
  })

})
