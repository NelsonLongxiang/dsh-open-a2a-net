// @vitest-environment node
/**
 * #909 S4a (B1 production wiring):
 * End-to-end verification of `ActionJournal` wired through `createProgressiveDisclosure` -> root `a2a`
 * `output.presentationMeta` (`a2aActionRef` + `a2aPeerContent` + `a2aOutboundBody`) -> `sessionSource` / `selfUpdate`
 * across native calls, PTC sub-dispatches, fork ancestor chains, and fault-injected barrier failures (B1-1..B1-6).
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { mkdtempSync } from '../temp-dirs.ts'
import { sessionSource } from '../../src/node-self.ts'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import { createProgressiveDisclosure } from '../../src/superagent/host/progressive-wiring.ts'
import { RoleTools } from '../../src/superagent/host/role-tools.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
function makeJournalDir(): string {
  const base = join(REPO_ROOT, 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'gh909-s4a-b1-'))
}

const USER_EVENT = { type: 'user/message', data: { source: { kind: 'user' } } }

async function makeRootWorld(opts: {
  readonly journal?: ActionJournal
  readonly handlers?: Readonly<Record<string, (args: unknown) => Promise<Record<string, unknown>>>>
} = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const journal = opts.journal ?? new ActionJournal({ dir: makeJournalDir() })
  const progressive = createProgressiveDisclosure({ journal })

  const defaultHandlers: Record<string, (args: unknown) => Promise<Record<string, unknown>>> = {
    a2a_whoami: async () => ({ ok: true, session: 'sess-m1' }),
    a2a_teams: async () => ({ ok: true, teams: [{ name: 'local-team', local: true }] }),
    a2a_probe: async () => ({ ok: true, results: [{ peer: 'remote-1', ok: true }] }),
    a2a_ticket_read: async (args) => {
      const kind = (args as { kind?: unknown } | undefined)?.kind
      return kind === 'outbound_result' ? { ok: true, body: 'secret remote outbound body' } : { ok: true, ticket: { id: 'T1' } }
    },
    ...opts.handlers,
  }
  for (const [name, fn] of Object.entries(defaultHandlers)) {
    ctx.tools.register(defineTool({
      name,
      description: `legacy ${name}`,
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: name }] },
      execute: fn,
    } as never))
  }
  const roleTools = new RoleTools({
    progressive: progressive.roleHooks,
    roleOf: id => (id.startsWith('sess-') ? 'member' : undefined),
    agentOf: () => undefined,
  })
  progressive.finish(ctx, roleTools, () => {})
  const rootTool = ctx.tools.get('a2a') as unknown as {
    execute: (args: unknown, exec: Record<string, unknown>) => Promise<Record<string, unknown>>
    output: { presentationMeta: (args: unknown, value: unknown) => Record<string, unknown> }
  }
  return { ctx, journal, progressive, rootTool }
}

describe('#909 S4a (B1 production wiring): ActionJournal, a2aActionRef, and sessionSource reconciliation', () => {
  it('B1-1 & B1-2: native root `a2a` attaches a2aActionRef + exact a2aPeerContent and matches legacy sessionSource on remote vs local rows', async () => {
    let remote = true
    const w = await makeRootWorld({
      handlers: {
        a2a_teams: async () => ({ ok: true, teams: [{ name: 't1', local: !remote }] }),
      },
    })

    // Remote row -> a2aPeerContent=true + ActionJournal peerContent=true -> remote evidence.
    const remoteArgs = { domain: 'network', action: 'teams', params: {} }
    const remoteOut = await w.rootTool.execute(remoteArgs, { agent: { id: 'sess-remote' }, callId: 'c-rem' })
    const remoteMeta = w.rootTool.output.presentationMeta(remoteArgs, remoteOut)
    expect(remoteMeta).toMatchObject({
      a2aPeerContent: true,
      a2aOutboundBody: false,
      a2aActionRef: { formatVersion: 1, dispatchContract: 'a2a-tools/1', capabilityId: 'a2a_teams' },
    })
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-rem' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-rem', isError: false }, meta: remoteMeta } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-remote'] },
    )).toEqual({ local: false, via: 'tool:a2a_teams', evidence: true })

    // Local-only row -> a2aPeerContent=false + ActionJournal peerContent=false -> stays local!
    remote = false
    const localOut = await w.rootTool.execute(remoteArgs, { agent: { id: 'sess-local' }, callId: 'c-loc' })
    const localMeta = w.rootTool.output.presentationMeta(remoteArgs, localOut)
    expect(localMeta).toMatchObject({
      a2aPeerContent: false,
      a2aOutboundBody: false,
      a2aActionRef: { formatVersion: 1, dispatchContract: 'a2a-tools/1', capabilityId: 'a2a_teams' },
    })
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-loc' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-loc', isError: false }, meta: localMeta } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-local'] },
    )).toEqual({ local: true })
  })

  it('B1-3 & B1-4: pure local `help` and `self/whoami` stay local in native & PTC; parallel `help` never whitewashes remote PTC sub-calls; missing journal fails closed', async () => {
    const w = await makeRootWorld()

    // Native help + self/whoami stay local.
    const helpArgs = { action: 'help' }
    const helpOut = await w.rootTool.execute(helpArgs, { agent: { id: 'sess-clean' }, callId: 'c-help' })
    const helpMeta = w.rootTool.output.presentationMeta(helpArgs, helpOut)
    expect(helpMeta).toMatchObject({ a2aPeerContent: false, a2aOutboundBody: false, a2aActionRef: { kind: 'help' } })

    const whoArgs = { domain: 'self', action: 'whoami', params: {} }
    const whoOut = await w.rootTool.execute(whoArgs, { agent: { id: 'sess-clean' }, callId: 'c-who' })
    const whoMeta = w.rootTool.output.presentationMeta(whoArgs, whoOut)
    expect(whoMeta).toMatchObject({ a2aPeerContent: false, a2aActionRef: { capabilityId: 'a2a_whoami' } })

    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-help' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-help', isError: false }, meta: helpMeta } },
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-who' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-who', isError: false }, meta: whoMeta } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-clean'] },
    )).toEqual({ local: true })

    // Missing journal identity for a call carrying a2aActionRef fails closed (B1-4).
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-who' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-who', isError: false }, meta: whoMeta } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-unrelated'] },
    )).toEqual({ local: false, via: 'tool:a2a:missing', evidence: true })

    // PTC pure-local help + whoami stay local.
    await w.rootTool.execute(helpArgs, { agent: { id: 'sess-ptc-clean' }, rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-1' })
    await w.rootTool.execute(whoArgs, { agent: { id: 'sess-ptc-clean' }, rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-2' })
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/ptc-dispatch', data: { name: 'a2a', rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-1' } },
        { type: 'tool/ptc-dispatch', data: { name: 'a2a', rootCallId: 'rc-1', parentCallId: 'pc-1', subCallId: 'sub-2' } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-ptc-clean'] },
    )).toEqual({ local: true })

    // PTC parallel `help` + remote-capable `network/teams` (even local-only): keeps old PTC conservative remote evidence!
    await w.rootTool.execute(helpArgs, { agent: { id: 'sess-ptc-mix' }, rootCallId: 'rc-2', parentCallId: 'pc-2', subCallId: 'sub-help' })
    await w.rootTool.execute({ domain: 'network', action: 'teams', params: {} }, { agent: { id: 'sess-ptc-mix' }, rootCallId: 'rc-2', parentCallId: 'pc-2', subCallId: 'sub-teams' })
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/ptc-dispatch', data: { name: 'a2a', rootCallId: 'rc-2', parentCallId: 'pc-2', subCallId: 'sub-help' } },
        { type: 'tool/ptc-dispatch', data: { name: 'a2a', rootCallId: 'rc-2', parentCallId: 'pc-2', subCallId: 'sub-teams' } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-ptc-mix'] },
    )).toEqual({ local: false, via: 'tool:a2a_teams', evidence: true })
  })

  it('B1-5 & B1-6: fork ancestor inheritance, corrupt/unsettled barriers, and outbound_result journal backstop all fail closed', async () => {
    const dir = makeJournalDir()
    const w = await makeRootWorld({ journal: new ActionJournal({ dir }) })

    // Parent ran pure-local whoami -> forked child inherits local verdict via sessionChain `[fork, parent]`.
    const whoArgs = { domain: 'self', action: 'whoami', params: {} }
    const whoOut = await w.rootTool.execute(whoArgs, { agent: { id: 'sess-parent' }, callId: 'c-parent-who' })
    const whoMeta = w.rootTool.output.presentationMeta(whoArgs, whoOut)
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-parent-who' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-parent-who', isError: false }, meta: whoMeta } },
      ],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-fork-child', 'sess-parent'] },
    )).toEqual({ local: true })

    // B1-6: outbound_result via `a2a ticket/read` sets a2aOutboundBody in BOTH meta and ActionJournal (even if meta is stripped).
    const outArgs = { domain: 'ticket', action: 'read', params: { kind: 'outbound_result' } }
    const outRes = await w.rootTool.execute(outArgs, { agent: { id: 'sess-outbound' }, callId: 'c-out' })
    const outMeta = w.rootTool.output.presentationMeta(outArgs, outRes)
    expect(outMeta).toMatchObject({ a2aOutboundBody: true })
    expect(sessionSource(
      [USER_EVENT, { type: 'tool/call', data: { name: 'a2a', callId: 'c-out' } }],
      { tainted: () => false, local: () => true, journal: w.journal, sessionChain: ['sess-outbound'] },
    )).toEqual({ local: false, via: 'outbound-result', evidence: true })

    // B1-5 fault injection: outcome barrier fails -> handler ran once, body withheld, sessionSource sees unsettled record and fails closed!
    const probeSpy = vi.fn(async () => ({ ok: true, results: [{ peer: 'p1', ok: true }] }))
    const failOutcomeJournal = new ActionJournal({
      dir: makeJournalDir(),
      persistLine: (file, line, phase) => {
        if (phase === 'settled') throw new Error('EIO outcome barrier')
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, line, 'utf8')
      },
    })
    const wFail = await makeRootWorld({ journal: failOutcomeJournal, handlers: { a2a_probe: probeSpy } })
    const failOut = await wFail.rootTool.execute({ domain: 'network', action: 'probe', params: {} }, { agent: { id: 'sess-fault' }, callId: 'c-fault' })
    expect(failOut).toMatchObject({ ok: false, code: 'journal-outcome-failed' })
    expect(probeSpy).toHaveBeenCalledTimes(1)
    expect(wFail.rootTool.output.presentationMeta({ domain: 'network', action: 'probe', params: {} }, failOut)).toMatchObject({ a2aPeerContent: true })
    expect(sessionSource(
      [USER_EVENT, { type: 'tool/call', data: { name: 'a2a', callId: 'c-fault' } }],
      { tainted: () => false, local: () => true, journal: failOutcomeJournal, sessionChain: ['sess-fault'] },
    )).toEqual({ local: false, via: 'tool:a2a:unsettled', evidence: true })

    // Corrupt ActionJournal segment fails closed (never guesses local).
    const corruptDir = makeJournalDir()
    const corruptJournal = new ActionJournal({ dir: corruptDir })
    writeFileSync(corruptJournal.segmentPath('sess-corrupt'), '{bad json\n', 'utf8')
    expect(sessionSource(
      [
        USER_EVENT,
        { type: 'tool/call', data: { name: 'a2a', callId: 'c-corrupt' } },
        { type: 'tool/result', data: { message: { toolCallId: 'c-corrupt', isError: false }, meta: { a2aPeerContent: false } } },
      ],
      { tainted: () => false, local: () => true, journal: corruptJournal, sessionChain: ['sess-corrupt'] },
    )).toEqual({ local: false, via: 'tool:a2a:corrupt', evidence: true })
  })

  it('wires ActionJournal into both createProgressiveDisclosure and nodeBinder selfUpdate in src/index.ts', () => {
    const indexSrc = readFileSync(join(REPO_ROOT, 'src/index.ts'), 'utf8')
    expect(indexSrc).toContain("new ActionJournal({ dir: join(home, 'a2a', 'action-journal') })")
    expect(indexSrc).toContain('createProgressiveDisclosure({ journal: actionJournal })')
    expect(indexSrc).toContain('journal: actionJournal, sessionChain:')
  })
})
