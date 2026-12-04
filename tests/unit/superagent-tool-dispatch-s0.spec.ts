// @vitest-environment node
/**
 * #909 Slice 0 (S0) foundation acceptance & B1/B2 invariant tests:
 * - Closed 48-entry canonical manifest (`a2a-tools/1`), L1 root definition & legacy alias budgets.
 * - Strict fail-closed envelope parsing (no prototype pollution, no caller `contract`, no fuzzy match).
 * - Empty-shell avoidance (`shouldExposeRoot`) and 3-level role-filtered `help` (+ `blueprint/propose` op drilldown).
 * - B1: immutable `ActionIdentity` bound via `WeakMap`, durable `ActionJournal` before/after flush barriers,
 *   native + PTC + fork ancestor lookup, and fail-closed on corruption/duplicates/barrier failures.
 * - B2: immutable credential-card binding, canonical block normalization, `report`/`ack` unblockable guard,
 *   ambiguous/root legacy-card refusal, and root `a2a`/`run_code` refusal before `already-yours`.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  A2A_BUDGETS,
  A2A_DISPATCH_CONTRACT,
  A2A_MANIFEST_REVISION,
  A2A_ROOT_TOOL_DEFINITION,
  A2A_ROOT_TOOL_NAME,
  A2A_TOOL_MANIFEST,
  canonicalCapabilityRefusal,
  isCanonicalBlockable,
  isRootGrantRefusedName,
  legacyAliasDescription,
  normalizeBlockedCapabilities,
  resolveCanonicalAction,
  resolveLegacyCapability,
} from '../../src/superagent/host/tool-manifest.ts'
import {
  ActionJournal,
  parseEnvelopeInput,
  resolveActionIdentity,
} from '../../src/superagent/host/action-identity.ts'
import {
  A2aToolDispatcher,
  credentialBindingFromIdentity,
  resolveCredentialBlockTarget,
  rootToolRequestRefusal,
  type DispatchCallerContext,
} from '../../src/superagent/host/tool-dispatch.ts'

function pilotDispatcher(journal?: ActionJournal) {
  const calls: Array<{ capability: string; params: Record<string, unknown>; agent: unknown }> = []
  const dispatcher = new A2aToolDispatcher({ journal })

  // S1 pilot: blueprint/*
  dispatcher.enroll({
    capabilityId: 'superagent_blueprint_propose',
    help: {
      summary: 'Propose a staffing or topology blueprint batch for owner approval.',
      requiredParams: ['ops'],
      paramsSchema: { type: 'object', properties: { ops: { type: 'array' } }, required: ['ops'] },
      preconditions: ['Caller must be the team builder.'],
      sideEffects: 'Records a pending blueprint proposal; does not mutate host state.',
      example: { ops: [{ op: 'network.peer.add', alias: 'peer-a' }] },
      ops: [
        {
          op: 'network.peer.add',
          summary: 'Propose adding a peer link to the host config.',
          paramsSchema: { type: 'object', properties: { alias: { type: 'string' }, url: { type: 'string' } }, required: ['alias', 'url'] },
          preconditions: ['Owner must approve the proposal before apply.'],
          example: { op: 'network.peer.add', alias: 'peer-a', url: 'https://peer.example' },
        },
      ],
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'superagent_blueprint_propose', params, agent: ctx.agent })
      return { ok: true, value: { proposalId: 'bp-1' } }
    },
  })
  dispatcher.enroll({
    capabilityId: 'superagent_blueprint_apply',
    help: {
      summary: 'Apply your own pending blueprint after a fresh owner approval message.',
      requiredParams: ['proposal_id'],
      paramsSchema: { type: 'object', properties: { proposal_id: { type: 'string' } }, required: ['proposal_id'] },
      preconditions: ['Must be your own proposal and follow a fresh owner message (D10/D11).'],
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'superagent_blueprint_apply', params, agent: ctx.agent })
      return { ok: true, value: { applied: true } }
    },
  })

  // S2 pilot: ticket/read, ticket/report, ticket/note (observer-only)
  dispatcher.enroll({
    capabilityId: 'a2a_ticket_read',
    help: {
      summary: 'Read ticket details, history, or outbound results.',
      requiredParams: ['ticket_id'],
      paramsSchema: { type: 'object', properties: { ticket_id: { type: 'string' }, kind: { type: 'string' } }, required: ['ticket_id'] },
      roleNotes: {
        member: 'Allowed kinds for members: summary, inputs, outbound_result.',
        observer: 'Allowed kinds for observers: summary, inputs, history, outbound_result.',
      },
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'a2a_ticket_read', params, agent: ctx.agent })
      const outbound = params.kind === 'outbound_result'
      return {
        ok: true,
        value: { ticketId: params.ticket_id, body: outbound ? 'remote-outbound-body' : 'local-summary' },
        peerContent: outbound,
        outboundBody: outbound,
        presentationMeta: outbound ? { a2aOutboundBody: true } : {},
      }
    },
  })
  dispatcher.enroll({
    capabilityId: 'a2a_ticket_report',
    help: {
      summary: 'Report ticket progress, question, blocked, failed, or ready outcome.',
      requiredParams: ['ticket_id', 'state', 'summary'],
      paramsSchema: { type: 'object', properties: { ticket_id: { type: 'string' }, state: { type: 'string' }, summary: { type: 'string' } }, required: ['ticket_id', 'state', 'summary'] },
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'a2a_ticket_report', params, agent: ctx.agent })
      return { ok: true, value: { reported: true } }
    },
  })
  dispatcher.enroll({
    capabilityId: 'a2a_ticket_note',
    help: {
      summary: 'Observer-only: leave a factual note on an open team ticket.',
      requiredParams: ['ticket_id', 'text'],
      paramsSchema: { type: 'object', properties: { ticket_id: { type: 'string' }, text: { type: 'string' } }, required: ['ticket_id', 'text'] },
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'a2a_ticket_note', params, agent: ctx.agent })
      return { ok: true, value: { noted: true } }
    },
  })

  // S3 sample: network/probe (remote-capable, blockable) & self/whoami (local-only)
  dispatcher.enroll({
    capabilityId: 'a2a_probe',
    help: {
      summary: 'Probe a peer or team reachability and live card state.',
      requiredParams: ['target'],
      paramsSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'a2a_probe', params, agent: ctx.agent })
      return { ok: true, value: { reachable: true, peer: params.target }, peerContent: true }
    },
  })
  dispatcher.enroll({
    capabilityId: 'a2a_whoami',
    help: {
      summary: 'Read this session identity, team binding, and approval status.',
      requiredParams: [],
      paramsSchema: { type: 'object', properties: {} },
    },
    execute: (params, ctx) => {
      calls.push({ capability: 'a2a_whoami', params, agent: ctx.agent })
      return { ok: true, value: { session: ctx.executorSession }, peerContent: false }
    },
  })

  return { dispatcher, calls }
}

describe('#909 S0 manifest completeness and payload budgets', () => {
  it('matches the 48-action closed manifest and stays strictly under L1 & alias budgets', () => {
    expect(A2A_TOOL_MANIFEST).toHaveLength(48)
    expect([...A2A_ROOT_TOOL_DEFINITION.description].length).toBeLessThanOrEqual(A2A_BUDGETS.rootDescriptionChars)
    const compactBytes = Buffer.byteLength(JSON.stringify(A2A_ROOT_TOOL_DEFINITION), 'utf8')
    expect(compactBytes).toBeLessThanOrEqual(A2A_BUDGETS.rootDefinitionBytes)
    expect(A2A_ROOT_TOOL_DEFINITION.parameters.additionalProperties).toBe(false)
    expect(A2A_ROOT_TOOL_DEFINITION.parameters.required).toEqual(['action'])

    const seenKeys = new Set<string>()
    const seenLegacy = new Set<string>()
    for (const item of A2A_TOOL_MANIFEST) {
      const k = `${item.domain}/${item.action}`
      expect(seenKeys.has(k)).toBe(false)
      expect(seenLegacy.has(item.legacyName)).toBe(false)
      seenKeys.add(k)
      seenLegacy.add(item.legacyName)
      expect(resolveCanonicalAction(item.domain, item.action)).toBe(item)
      expect(resolveLegacyCapability(item.legacyName)).toBe(item)
      const alias = legacyAliasDescription(item.domain, item.action)
      expect([...alias].length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }

    // No case-folding, prefix, fuzzy, or prototype-pollution resolution.
    expect(resolveCanonicalAction('Ticket', 'report')).toBeUndefined()
    expect(resolveCanonicalAction('ticket', 'rep')).toBeUndefined()
    expect(resolveCanonicalAction('__proto__', 'toString')).toBeUndefined()
    expect(resolveCanonicalAction('constructor', 'prototype')).toBeUndefined()
    expect(resolveLegacyCapability('toString')).toBeUndefined()
  })
})

describe('#909 S0 strict envelope parsing, role-filtered help, and empty-shell avoidance', () => {
  it('fails closed on invalid envelopes, caller-supplied contract, prototype-pollution keys, and invalid help params', () => {
    expect(parseEnvelopeInput(null)).toMatchObject({ ok: false, code: 'invalid-envelope' })
    expect(parseEnvelopeInput([])).toMatchObject({ ok: false, code: 'invalid-envelope' })
    expect(parseEnvelopeInput({ action: 'help', contract: 'a2a-tools/1' })).toMatchObject({ ok: false, code: 'invalid-envelope' })
    expect(parseEnvelopeInput({ domain: 'ticket', action: 'report', extra: 1 })).toMatchObject({ ok: false, code: 'invalid-envelope' })
    expect(parseEnvelopeInput({ action: 'report' })).toMatchObject({ ok: false, code: 'invalid-envelope' })
    expect(parseEnvelopeInput(JSON.parse('{"domain":"ticket","action":"report","params":{"__proto__":{"role":"owner"}}}'))).toMatchObject({ ok: false, code: 'pollution-key' })
    expect(parseEnvelopeInput({ action: 'help', params: { action: 'report' } })).toMatchObject({ ok: false, code: 'invalid-help-params' })
    expect(parseEnvelopeInput({ domain: 'ticket', action: 'help', params: { action: 'report', op: 'x' } })).toMatchObject({ ok: false, code: 'invalid-help-params' })
    expect(parseEnvelopeInput({ domain: 'blueprint', action: 'help', params: { action: 'apply', proposal_id: 'bp-1' } })).toMatchObject({ ok: false, code: 'invalid-help-params' })
  })

  it('avoids empty-shell exposure when a role has zero enrolled authorized actions', () => {
    const d = new A2aToolDispatcher()
    d.enroll({
      capabilityId: 'superagent_blueprint_propose',
      help: { summary: 'propose', requiredParams: ['ops'], paramsSchema: { type: 'object' } },
      execute: () => ({ ok: true, value: {} }),
    })
    d.enroll({
      capabilityId: 'a2a_ticket_report',
      help: { summary: 'report', requiredParams: ['ticket_id'], paramsSchema: { type: 'object' } },
      execute: () => ({ ok: true, value: {} }),
    })

    // Router has neither blueprint nor ticket actions → do not expose empty `a2a` shell.
    expect(d.shouldExposeRoot({ authenticated: true, role: 'router', executorSession: 's-r' })).toBe(false)
    expect(d.shouldExposeRoot({ authenticated: true, role: 'builder', executorSession: 's-b' })).toBe(true)
    expect(d.shouldExposeRoot({ authenticated: true, role: 'member', executorSession: 's-m' })).toBe(true)
    expect(d.shouldExposeRoot({ authenticated: true, role: 'observer', executorSession: 's-o' })).toBe(true)
    expect(d.shouldExposeRoot({ authenticated: true, role: undefined, executorSession: 's-ord' })).toBe(false)
    expect(d.shouldExposeRoot({ authenticated: false, role: 'builder' })).toBe(false)
  })

  it('filters 3-level help strictly by role and executes zero business handlers on help', async () => {
    const { dispatcher, calls } = pilotDispatcher()
    const memberCtx: DispatchCallerContext = { authenticated: true, role: 'member', executorSession: 's-m' }
    const observerCtx: DispatchCallerContext = { authenticated: true, role: 'observer', executorSession: 's-o' }
    const builderCtx: DispatchCallerContext = { authenticated: true, role: 'builder', executorSession: 's-b' }
    const ordinaryCtx: DispatchCallerContext = { authenticated: true, role: undefined, executorSession: 's-ord' }

    // Member root help: ticket, network, self — NEVER blueprint!
    const mRoot = await dispatcher.dispatch(memberCtx, { action: 'help' })
    expect(mRoot.ok && mRoot.kind === 'help').toBe(true)
    if (mRoot.ok && mRoot.kind === 'help') {
      expect(mRoot.value.contract).toBe(A2A_DISPATCH_CONTRACT)
      expect(mRoot.value.manifestRevision).toBe(A2A_MANIFEST_REVISION)
      expect(JSON.stringify(mRoot.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpRootChars)
      const names = (mRoot.value.domains as Array<{ domain: string }>).map(d => d.domain)
      expect(names).toEqual(['network', 'self', 'ticket'])
    }

    // Member domain help for ticket: sees read & report, NEVER observer-only note!
    const mTicket = await dispatcher.dispatch(memberCtx, { domain: 'ticket', action: 'help' })
    expect(mTicket.ok && mTicket.kind === 'help').toBe(true)
    if (mTicket.ok && mTicket.kind === 'help') {
      expect(JSON.stringify(mTicket.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpDomainChars)
      const actions = (mTicket.value.actions as Array<{ action: string }>).map(a => a.action)
      expect(actions).toEqual(['read', 'report'])
    }
    // Observer domain help for ticket: includes note.
    const oTicket = await dispatcher.dispatch(observerCtx, { domain: 'ticket', action: 'help' })
    expect(oTicket.ok && oTicket.kind === 'help').toBe(true)
    if (oTicket.ok && oTicket.kind === 'help') {
      const actions = (oTicket.value.actions as Array<{ action: string }>).map(a => a.action)
      expect(actions).toEqual(['note', 'read', 'report'])
    }
    // Member action help for ticket/read gets member roleNote, not observer's.
    const mReadHelp = await dispatcher.dispatch(memberCtx, { domain: 'ticket', action: 'help', params: { action: 'read' } })
    expect(mReadHelp.ok && mReadHelp.kind === 'help').toBe(true)
    if (mReadHelp.ok && mReadHelp.kind === 'help') {
      expect(JSON.stringify(mReadHelp.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
      expect(mReadHelp.value.roleNote).toContain('members')
      expect(mReadHelp.value.roleNote).not.toContain('history')
    }
    // Member cannot inspect blueprint domain help or ticket/note action help.
    expect(await dispatcher.dispatch(memberCtx, { domain: 'blueprint', action: 'help' })).toMatchObject({ ok: false, code: 'denied' })
    expect(await dispatcher.dispatch(memberCtx, { domain: 'ticket', action: 'help', params: { action: 'note' } })).toMatchObject({ ok: false, code: 'denied' })

    // Builder blueprint/propose help exposes op index + per-op drilldown under budgets.
    const bPropose = await dispatcher.dispatch(builderCtx, { domain: 'blueprint', action: 'help', params: { action: 'propose' } })
    expect(bPropose.ok && bPropose.kind === 'help').toBe(true)
    const bOp = await dispatcher.dispatch(builderCtx, { domain: 'blueprint', action: 'help', params: { action: 'propose', op: 'network.peer.add' } })
    expect(bOp.ok && bOp.kind === 'help').toBe(true)
    if (bOp.ok && bOp.kind === 'help') {
      expect(JSON.stringify(bOp.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpOpChars)
      expect(bOp.value.op).toBe('network.peer.add')
    }

    // Ordinary non-team session sees network/self, never team/ticket/blueprint.
    const ordRoot = await dispatcher.dispatch(ordinaryCtx, { action: 'help' })
    expect(ordRoot.ok && ordRoot.kind === 'help').toBe(true)
    if (ordRoot.ok && ordRoot.kind === 'help') {
      const names = (ordRoot.value.domains as Array<{ domain: string }>).map(d => d.domain)
      expect(names).toEqual(['network', 'self'])
    }

    // Zero business handlers executed across all help calls.
    expect(calls).toHaveLength(0)
  })
})

describe('#909 S0 B1 trusted ActionIdentity, WeakMap binding, and durable ActionJournal barriers', () => {
  it('binds immutable ActionIdentity to exec.token, preserves real agent/outboundBody meta, and rejects cross-role calls', async () => {
    const journalDir = mkdtempSync(join(tmpdir(), 'a2a-journal-b1-'))
    const journal = new ActionJournal({ dir: journalDir, now: () => '2026-12-04T23:00:00.000Z' })
    const { dispatcher, calls } = pilotDispatcher(journal)
    const realAgent = { id: 'subagent-child-1', marker: Symbol('real') }
    const token = Object.freeze({ tokenId: 't-1' })

    // Cross-role: member cannot call ticket/note (0 handler calls); builder cannot call team/route (not-enrolled/denied).
    const denied = await dispatcher.dispatch(
      { authenticated: true, role: 'member', executorSession: 's-m', authoritySession: 's-m', agent: realAgent },
      { domain: 'ticket', action: 'note', params: { ticket_id: 'tk-1', text: 'sneak' } },
    )
    expect(denied).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(calls).toHaveLength(0)

    // Authorized subagent call: authoritySession is parent, executorSession & exec.agent remain real child.
    const ok = await dispatcher.dispatch(
      {
        authenticated: true,
        role: 'member',
        executorSession: 'subagent-child-1',
        authoritySession: 'member-parent-1',
        teamRef: 'team-alpha',
        agent: realAgent,
        callId: 'call-101',
      },
      { domain: 'ticket', action: 'read', params: { ticket_id: 'tk-1', kind: 'outbound_result' } },
      token,
    )
    expect(ok.ok && ok.kind === 'action').toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.agent).toBe(realAgent)

    const bound = dispatcher.identityRegistry.get(token)
    expect(bound).toBeDefined()
    expect(Object.isFrozen(bound)).toBe(true)
    expect(bound?.capabilityId).toBe('a2a_ticket_read')
    expect(bound?.executorSession).toBe('subagent-child-1')
    expect(bound?.authoritySession).toBe('member-parent-1')

    if (ok.ok && ok.kind === 'action') {
      expect(ok.presentationMeta.a2aOutboundBody).toBe(true)
      expect(ok.presentationMeta.a2aPeerContent).toBe(true)
      expect(ok.presentationMeta.a2aActionRef).toMatchObject({
        dispatchContract: A2A_DISPATCH_CONTRACT,
        executionId: bound!.executionId,
        capabilityId: 'a2a_ticket_read',
      })
    }

    // Native lookup finds both started + settled with outboundBody=true.
    const looked = journal.lookup(['subagent-child-1'], { callId: 'call-101' })
    expect(looked.status).toBe('found')
    if (looked.status === 'found') {
      expect(looked.started.capabilityId).toBe('a2a_ticket_read')
      expect(looked.final?.outboundBody).toBe(true)
      expect(looked.final?.peerContent).toBe(true)
    }

    // Journal never stores raw sensitive body text.
    const raw = readFileSync(journal.segmentPath('subagent-child-1'), 'utf8')
    expect(raw).not.toContain('remote-outbound-body')
  })

  it('enforces fail-closed start & outcome durable barriers without side-effect replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-journal-fault-'))

    // 1. Start barrier failure -> handler MUST NOT execute (0 calls).
    const failStartJournal = new ActionJournal({
      dir,
      persistLine: (_file, _line, phase) => {
        if (phase === 'started') throw new Error('ENOSPC start')
      },
    })
    const { dispatcher: d1, calls: c1 } = pilotDispatcher(failStartJournal)
    const r1 = await d1.dispatch(
      { authenticated: true, role: 'member', executorSession: 's-m', callId: 'c-start-fail' },
      { domain: 'ticket', action: 'report', params: { ticket_id: 'tk-1', state: 'progress', summary: 'hi' } },
    )
    expect(r1).toMatchObject({ ok: false, code: 'journal-start-failed' })
    expect(c1).toHaveLength(0)

    // 2. Outcome barrier failure -> handler executed once, body withheld, never auto-replayed.
    const failOutcomeJournal = new ActionJournal({
      dir,
      persistLine: (file, line, phase) => {
        if (phase === 'settled') throw new Error('EIO outcome')
        appendFileSync(file, line, 'utf8')
      },
    })
    const { dispatcher: d2, calls: c2 } = pilotDispatcher(failOutcomeJournal)
    const r2 = await d2.dispatch(
      { authenticated: true, role: 'member', executorSession: 's-m-2', callId: 'c-out-fail' },
      { domain: 'network', action: 'probe', params: { target: 'peer/1' } },
    )
    expect(r2).toMatchObject({ ok: false, code: 'journal-outcome-failed' })
    expect(c2).toHaveLength(1)
    // Started record exists with no final record (uncertain state preserved for conservative recovery).
    const state = failOutcomeJournal.lookup(['s-m-2'], { callId: 'c-out-fail' })
    expect(state.status).toBe('found')
    if (state.status === 'found') expect(state.final).toBeUndefined()
  })

  it('correlates PTC sub-calls and fork ancestor chains, and fails closed on duplicates or corruption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-journal-ptc-'))
    const journal = new ActionJournal({ dir })
    const { dispatcher } = pilotDispatcher(journal)

    // Parallel PTC sub-calls inside one run_code: one is local whoami, one is remote-capable probe.
    await dispatcher.dispatch(
      { authenticated: true, role: 'member', executorSession: 'sess-root', rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-a' },
      { domain: 'self', action: 'whoami', params: {} },
    )
    await dispatcher.dispatch(
      { authenticated: true, role: 'member', executorSession: 'sess-root', rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-b' },
      { domain: 'network', action: 'probe', params: { target: 'peer/z' } },
    )

    // Forked session looks up inherited ancestor prefix without cross-contaminating unrelated sessions.
    const hitA = journal.lookup(['sess-fork-1', 'sess-root'], { rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-a' })
    const hitB = journal.lookup(['sess-fork-1', 'sess-root'], { rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-b' })
    const unrelated = journal.lookup(['sess-other'], { rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-b' })
    expect(hitA.status).toBe('found')
    expect(hitB.status).toBe('found')
    expect(unrelated.status).toBe('missing')
    if (hitA.status === 'found' && hitB.status === 'found') {
      expect(hitA.started.capabilityId).toBe('a2a_whoami')
      expect(hitA.final?.peerContent).toBe(false)
      expect(hitB.started.capabilityId).toBe('a2a_probe')
      expect(hitB.final?.peerContent).toBe(true)
      expect(hitB.sourceSession).toBe('sess-root')
    }

    // Corrupt line fails closed instead of guessing local.
    appendFileSync(journal.segmentPath('sess-root'), '{broken-json\n', 'utf8')
    expect(journal.lookup(['sess-fork-1', 'sess-root'], { rootCallId: 'rc-1', subCallId: 'sub-a' })).toMatchObject({ status: 'corrupt' })
  })
})

describe('#909 S0 B2 immutable credential binding, canonical blocking, and root-grant refusal', () => {
  it('binds canonical capability on audit, blocks both legacy & a2a calls + hides help, and protects report/ack', async () => {
    const { identity } = resolveActionIdentity({
      transportName: A2A_ROOT_TOOL_NAME,
      rawInput: { domain: 'network', action: 'probe', params: { target: 'peer/x' } },
      executorSession: 's-m',
      authoritySession: 's-m',
      teamRef: 'team-1',
    })
    const binding = credentialBindingFromIdentity({
      identity,
      teamRef: 'team-1',
      authoritySession: 's-m',
      executorSession: 's-m',
      traceRef: 'trace-1',
    })
    expect(Object.isFrozen(binding)).toBe(true)
    expect(binding).toMatchObject({ targetKind: 'canonical-a2a', targetId: 'a2a_probe', teamRef: 'team-1' })

    const resolved = resolveCredentialBlockTarget({ expectedTeamRef: 'team-1', binding, role: 'member' })
    expect(resolved).toEqual({ ok: true, capabilityId: 'a2a_probe', targetKind: 'canonical-a2a' })

    // Team mismatch refused.
    expect(resolveCredentialBlockTarget({ expectedTeamRef: 'team-2', binding, role: 'member' })).toMatchObject({
      ok: false, blocked: false, code: 'team-mismatch',
    })

    // Blocking via either legacy name (`a2a_probe`) or canonical name (`network/probe`) blocks `a2a` AND hides it from `help`.
    for (const blocked of [['a2a_probe'], ['network/probe']]) {
      const { dispatcher, calls } = pilotDispatcher()
      const ctx: DispatchCallerContext = { authenticated: true, role: 'member', executorSession: 's-m', blocked }
      expect(await dispatcher.dispatch(ctx, { domain: 'network', action: 'probe', params: { target: 'peer/x' } })).toMatchObject({
        ok: false, code: 'unauthorized',
      })
      expect(calls).toHaveLength(0)
      expect(await dispatcher.dispatch(ctx, { domain: 'network', action: 'help' })).toMatchObject({ ok: false, code: 'denied' })
      // report remains usable even if mistakenly included in blockedTools.
      const reportOk = await dispatcher.dispatch(
        { ...ctx, blocked: [...blocked, 'a2a_ticket_report', 'ticket/report'] },
        { domain: 'ticket', action: 'report', params: { ticket_id: 'tk-1', state: 'progress', summary: 'ok' } },
      )
      expect(reportOk.ok).toBe(true)
    }

    // Report / ack and root `a2a` / `run_code` are never blockable.
    expect(isCanonicalBlockable('member', 'a2a_ticket_report')).toBe(false)
    expect(isCanonicalBlockable('member', 'a2a_ticket_ack')).toBe(false)
    expect(isCanonicalBlockable('member', 'a2a')).toBe(false)
    expect(isCanonicalBlockable('member', 'run_code')).toBe(false)
    expect(normalizeBlockedCapabilities(['a2a', 'run_code', 'network/probe', 'bash'])).toEqual(['a2a_probe', 'bash'])

    // Ambiguous / root-only legacy card fails closed without mutating policy.
    expect(resolveCredentialBlockTarget({ expectedTeamRef: 'team-1', legacyToolName: 'a2a' })).toMatchObject({
      ok: false, blocked: false, code: 'ambiguous-target',
    })
    expect(resolveCredentialBlockTarget({ expectedTeamRef: 'team-1', legacyToolName: '' })).toMatchObject({
      ok: false, blocked: false, code: 'ambiguous-target',
    })

    // Root `a2a` and `run_code` refused BEFORE `already-yours` in `tool/request`.
    expect(isRootGrantRefusedName('a2a')).toBe(true)
    expect(isRootGrantRefusedName('run_code')).toBe(true)
    expect(rootToolRequestRefusal('a2a')).toBeDefined()
    expect(rootToolRequestRefusal('run_code')).toBeDefined()
    expect(rootToolRequestRefusal('bash')).toBeUndefined()

    // Unauthenticated identity never falls back to ordinary unroled session.
    const whoamiEntry = resolveLegacyCapability('a2a_whoami')!
    expect(canonicalCapabilityRefusal({ role: undefined, entry: whoamiEntry, authenticatedSession: false })).toBeDefined()
    expect(canonicalCapabilityRefusal({ role: undefined, entry: whoamiEntry, authenticatedSession: true })).toBeUndefined()
  })
})
