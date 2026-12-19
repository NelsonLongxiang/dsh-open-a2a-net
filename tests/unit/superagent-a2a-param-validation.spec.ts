// @vitest-environment node
/**
 * #909 L3 — Unified `a2a` root action parameter validation (`validateActionParams` + `A2aToolDispatcher.dispatch`)
 * and 48/48 enrolled ActionHelpSpec schema parity checks.
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import { BLUEPRINT_ACTION_HELP } from '../../src/superagent/host/blueprint-dispatch.ts'
import { BUILDER_READ_ACTION_HELP } from '../../src/superagent/host/builder-read-dispatch.ts'
import { CORE_WRITE_ACTION_HELP } from '../../src/superagent/host/core-write-dispatch.ts'
import { DECISION_OUTBOUND_ACTION_HELP } from '../../src/superagent/host/decision-outbound-dispatch.ts'
import { enrollFilePilot, FILE_ACTION_HELP } from '../../src/superagent/host/file-dispatch.ts'
import { enrollHighRiskSendPilot, HIGH_RISK_SEND_ACTION_HELP } from '../../src/superagent/host/high-risk-send-dispatch.ts'
import { MEMBER_CARD_ACTION_HELP } from '../../src/superagent/host/member-card-dispatch.ts'
import { PEER_MESSAGE_ACTION_HELP } from '../../src/superagent/host/peer-message-dispatch.ts'
import { SELF_NETWORK_ACTION_HELP } from '../../src/superagent/host/self-network-dispatch.ts'
import { enrollTeamToolPilot, TEAM_TOOL_ACTION_HELP } from '../../src/superagent/host/team-tool-dispatch.ts'
import { enrollTicketPilot, TICKET_ACTION_HELP, type RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2aToolDispatcher, validateActionParams, type ActionHelpSpec, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST } from '../../src/superagent/host/tool-manifest.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

function makeTempDir(): string {
  const base = join(REPO_ROOT, 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'gh909-a2a-param-val-'))
}

const ALL_ACTION_HELP: Readonly<Record<string, ActionHelpSpec>> = {
  ...Object.fromEntries(Object.entries(BLUEPRINT_ACTION_HELP).map(([a, h]) => [`blueprint/${a}`, h])),
  ...Object.fromEntries(Object.entries(TICKET_ACTION_HELP).map(([a, h]) => [`ticket/${a}`, h])),
  ...SELF_NETWORK_ACTION_HELP,
  ...BUILDER_READ_ACTION_HELP,
  ...FILE_ACTION_HELP,
  ...CORE_WRITE_ACTION_HELP,
  ...MEMBER_CARD_ACTION_HELP,
  ...TEAM_TOOL_ACTION_HELP,
  ...PEER_MESSAGE_ACTION_HELP,
  ...HIGH_RISK_SEND_ACTION_HELP,
  ...DECISION_OUTBOUND_ACTION_HELP,
}

describe('#909 L3 validateActionParams', () => {
  it('enforces requiredParams, primitive types (including finite numbers), enums, array items, and strict vs open objects', () => {
    const spec: ActionHelpSpec = {
      summary: 'test',
      requiredParams: ['name'],
      paramsSchema: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          count: { type: 'number' },
          retries: { type: 'integer' },
          flag: { type: 'boolean' },
          mode: { type: 'string', enum: ['fast', 'safe'] },
          tags: { type: 'array', items: { type: 'string' } },
          strictObj: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
            additionalProperties: false,
          },
          openObj: { type: 'object', additionalProperties: true },
        },
      },
    }

    expect(validateActionParams({}, spec)).toBe('missing required parameter "name"')
    expect(validateActionParams({ name: 123 }, spec)).toBe('parameter "name" must be string')
    expect(validateActionParams({ name: 'a', count: Number.NaN }, spec)).toBe('parameter "count" must be number')
    expect(validateActionParams({ name: 'a', count: Number.POSITIVE_INFINITY }, spec)).toBe('parameter "count" must be number')
    expect(validateActionParams({ name: 'a', retries: 1.5 }, spec)).toBe('parameter "retries" must be integer')
    expect(validateActionParams({ name: 'a', flag: 'true' }, spec)).toBe('parameter "flag" must be boolean')
    expect(validateActionParams({ name: 'a', mode: 'turbo' }, spec)).toBe('parameter "mode" must be one of: fast, safe')
    expect(validateActionParams({ name: 'a', tags: ['ok', 9] }, spec)).toBe('parameter "tags[1]" must be string')
    expect(validateActionParams({ name: 'a', bogus: true }, spec)).toBe('unexpected parameter "bogus"')
    expect(validateActionParams({ name: 'a', strictObj: {} }, spec)).toBe('missing required parameter "strictObj.id"')
    expect(validateActionParams({ name: 'a', strictObj: { id: '1', extra: 'x' } }, spec)).toBe('unexpected parameter "strictObj.extra"')
    expect(validateActionParams({
      name: 'a',
      count: 3.5,
      retries: 2,
      flag: true,
      mode: 'safe',
      tags: ['x', 'y'],
      strictObj: { id: 'ok' },
      openObj: { anything: [1, 2, { deep: true }] },
    }, spec)).toBeUndefined()
  })

  it('validates nested strict deliverable and delivery_evidence on ticket/report while allowing open inputs/peer_channel', () => {
    const reportHelp = TICKET_ACTION_HELP.report
    expect(validateActionParams({ ticket_id: 't1', state: 'ready', summary: 'done', deliverable: { result: 'ok' } }, reportHelp))
      .toBe('missing required parameter "deliverable.to"')
    expect(validateActionParams({ ticket_id: 't1', state: 'ready', summary: 'done', deliverable: { result: 'ok', to: 'user', extra: 1 } }, reportHelp))
      .toBe('unexpected parameter "deliverable.extra"')
    expect(validateActionParams({ ticket_id: 't1', state: 'ready', summary: 'done', delivery_evidence: { head: 'a', base: 'b', tree: 'c' } }, reportHelp))
      .toBe('missing required parameter "delivery_evidence.verdict"')
    expect(validateActionParams({
      ticket_id: 't1',
      state: 'ready',
      summary: 'done',
      deliverable: { result: 'ok', to: 'user' },
      delivery_evidence: { head: 'a', base: 'b', tree: 'c', verdict: 'pass' },
      inputs: { customKey: { kind: 'text', prompt: 'why?' } },
      peer_channel: { anyField: 123 },
    }, reportHelp)).toBeUndefined()
  })
})

describe('#909 L3 A2aToolDispatcher.dispatch parameter validation invariants', () => {
  function setupDispatcher(journal?: ActionJournal) {
    const dispatcher = new A2aToolDispatcher({ ...(journal !== undefined ? { journal } : {}) })
    const executeSpy = vi.fn(async (args: Record<string, unknown>) => ({ ok: true, echo: args }))
    const lookup = (): RegisteredLegacyTool => ({ execute: executeSpy })
    enrollFilePilot(dispatcher, lookup)
    enrollTicketPilot(dispatcher, lookup)
    enrollTeamToolPilot(dispatcher, lookup)
    enrollHighRiskSendPilot(dispatcher, lookup)
    return { dispatcher, executeSpy }
  }

  it('runs authorization BEFORE parameter validation so unauthorized callers never get a schema oracle', async () => {
    const { dispatcher, executeSpy } = setupDispatcher()
    const memberCtx: DispatchCallerContext = { authenticated: true, role: 'member', executorSession: 'sess-m1' }
    // Member is NOT authorized for team/assign — empty params must still fail as unauthorized, not invalid-params.
    const denied = await dispatcher.dispatch(memberCtx, { domain: 'team', action: 'assign', params: {} })
    expect(denied).toMatchObject({ ok: false, kind: 'denied', code: 'unauthorized' })
    expect(executeSpy).not.toHaveBeenCalled()

    // Blocked blockable capability also fails as unauthorized before parameter validation.
    const blockedCtx: DispatchCallerContext = { authenticated: true, role: 'member', executorSession: 'sess-m1', blocked: ['a2a_file_revoke'] }
    const blocked = await dispatcher.dispatch(blockedCtx, { domain: 'file', action: 'revoke', params: { wrongKey: 123 } })
    expect(blocked).toMatchObject({ ok: false, kind: 'denied', code: 'unauthorized' })
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it('rejects invalid params fail-closed BEFORE ActionJournal.recordStart and handler execution, guiding caller to L3 help', async () => {
    const dir = makeTempDir()
    const journal = new ActionJournal({ dir })
    const { dispatcher, executeSpy } = setupDispatcher(journal)
    const ordinaryCtx: DispatchCallerContext = { authenticated: true, executorSession: 'sess-ord-1', callId: 'call-bad-1' }

    const missing = await dispatcher.dispatch(ordinaryCtx, { domain: 'file', action: 'fetch', params: {} })
    expect(missing).toMatchObject({ ok: false, kind: 'denied', code: 'invalid-params' })
    if (!missing.ok) {
      expect(missing.error).toContain('missing required parameter "ref"')
      expect(missing.error).toContain('domain="file", action="help", params={"action":"fetch"}')
    }

    const wrongType = await dispatcher.dispatch(ordinaryCtx, { domain: 'file', action: 'fetch', params: { ref: 42 } })
    expect(wrongType).toMatchObject({ ok: false, kind: 'denied', code: 'invalid-params' })
    if (!wrongType.ok) expect(wrongType.error).toContain('parameter "ref" must be string')

    const extraKey = await dispatcher.dispatch(ordinaryCtx, { domain: 'file', action: 'grants', params: { limit: 10 } })
    expect(extraKey).toMatchObject({ ok: false, kind: 'denied', code: 'invalid-params' })
    if (!extraKey.ok) expect(extraKey.error).toContain('unexpected parameter "limit"')

    // Zero handler invocations and zero ActionJournal writes (no uncertain taint).
    expect(executeSpy).not.toHaveBeenCalled()
    expect(existsSync(join(dir, 'sess-ord-1.jsonl'))).toBe(false)
  })

  it('accepts network/route with handoff_task_id and exposes balance/scorecard in observer ticket/read help within budget', async () => {
    const { dispatcher, executeSpy } = setupDispatcher()
    const ordinaryCtx: DispatchCallerContext = { authenticated: true, executorSession: 'sess-ord-2' }

    const routeRes = await dispatcher.dispatch(ordinaryCtx, {
      domain: 'network',
      action: 'route',
      params: { team: 'ops/canvas/build', message: 'take over', handoff_task_id: 'task-123', async: true },
    })
    expect(routeRes).toMatchObject({ ok: true, kind: 'action' })
    expect(executeSpy).toHaveBeenCalledOnce()

    const observerCtx: DispatchCallerContext = { authenticated: true, role: 'observer', executorSession: 'sess-obs-1' }
    const ticketReadHelp = await dispatcher.dispatch(observerCtx, { domain: 'ticket', action: 'help', params: { action: 'read' } })
    expect(ticketReadHelp.ok && ticketReadHelp.kind === 'help').toBe(true)
    if (ticketReadHelp.ok && ticketReadHelp.kind === 'help') {
      const note = String(ticketReadHelp.value.roleNote ?? '')
      expect(note).toContain('balance')
      expect(note).toContain('scorecard')
      expect(JSON.stringify(ticketReadHelp.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
    }
  })
})

describe('#909 48/48 ActionHelpSpec schema consistency', () => {
  it('covers all 48 manifest entries with matching requiredParams/schema.required and valid examples', () => {
    expect(Object.keys(ALL_ACTION_HELP).length).toBe(A2A_TOOL_MANIFEST.length)
    for (const entry of A2A_TOOL_MANIFEST) {
      const key = `${entry.domain}/${entry.action}`
      const help = ALL_ACTION_HELP[key]
      expect(help, `missing help for ${key}`).toBeDefined()
      const schemaReq = Array.isArray(help.paramsSchema.required) ? [...help.paramsSchema.required].sort() : []
      const helpReq = [...help.requiredParams].sort()
      expect(schemaReq, `requiredParams mismatch for ${key}`).toEqual(helpReq)
      const props = (help.paramsSchema.properties ?? {}) as Record<string, unknown>
      for (const req of helpReq) {
        expect(req in props, `required param ${req} missing from properties on ${key}`).toBe(true)
      }
      if (help.example !== undefined) {
        const sample = (typeof help.example.domain === 'string' && typeof help.example.action === 'string' && typeof help.example.params === 'object' && help.example.params !== null)
          ? help.example.params as Record<string, unknown>
          : help.example
        expect(validateActionParams(sample, help), `example failed validation for ${key}`).toBeUndefined()
      }
    }
  })
})
