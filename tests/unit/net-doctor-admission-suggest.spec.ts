// @vitest-environment node
/**
 * #838 S2g (§2.4): read-only admission blueprint suggestion derived strictly from cryptographically verified
 * unadmitted inbound callers (`verifiedUnadmitted`), never from unverified `claimRejectsRecent`, and never auto-applied.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { suggestAdmissionFixes } from '../../src/net-doctor.ts'
import { registerBuilderTools, type InventoryInput } from '../../src/superagent/host/builder-tools.ts'
import { builderReadCapabilityId, enrollBuilderReadPilot } from '../../src/superagent/host/builder-read-dispatch.ts'
import { A2aToolDispatcher } from '../../src/superagent/host/tool-dispatch.ts'
import { BLUEPRINT_OPS_MAX, StaffingExecutor, type StaffingDeps } from '../../src/superagent/host/staffing.ts'
import type { VerifiedUnadmittedRow } from '../../src/verified-unadmitted.ts'

const HOST_A = 'alpha@a1b2c3d4'
const HOST_B = 'beta@ffff0000'
const PEER_ORIGIN = 'http://peer.lan:3081'
const CLI_HANDLE = 'agent-cli/0123456789abcdef'
const REMOTE_SESSION = 'beta/deadbeef'
const REMOTE_FP8 = '11223344'

function row(over: Partial<VerifiedUnadmittedRow> = {}): VerifiedUnadmittedRow {
  return {
    caller: CLI_HANDLE,
    callerOrigin: PEER_ORIGIN,
    signerFp8: REMOTE_FP8,
    targetTeam: 'alpha/canvas/team-a',
    isCli: true,
    count: 1,
    lastAt: 1000,
    ...over,
  }
}

function makeExecutor(hostId: string | null, state: {
  readonly teamCanvases: Set<string>
  readonly plainCanvases: Set<string>
}) {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-s2g-'))
  const addedRequesters: Array<{ canvas: string; handle: string; home?: string }> = []
  const addedMembers: Array<{ canvas: string; member: string; home?: string }> = []
  const deps: StaffingDeps = {
    path: join(dir, 'staffing.json'),
    now: () => '2026-12-14T19:30:00.000Z',
    hostId: () => hostId ?? undefined,
    team: id => (id === 'primary' ? { canvas: 'team-a', router: 'session-11111111' } : undefined),
    teamOfCanvas: canvas => (state.teamCanvases.has(canvas) ? 'primary' : undefined),
    canvasExists: canvas => state.teamCanvases.has(canvas) || state.plainCanvases.has(canvas),
    canvasCreate: () => ({ ok: true }),
    canvasRemove: () => true,
    canvasMembers: () => [],
    canvasAddMember: async (canvas, member, home) => {
      addedMembers.push({ canvas, member, ...(home !== undefined ? { home } : {}) })
      return { ok: true, member }
    },
    canvasRemoveMember: () => true,
    canvasAddRequester: async (canvas, handle, home, verifyTarget) => {
      const check = verifyTarget?.()
      if (check && !check.ok) return check
      addedRequesters.push({ canvas, handle, ...(home !== undefined ? { home } : {}) })
      return { ok: true, home: home ?? PEER_ORIGIN }
    },
    canvasRemoveRequester: () => true,
    sessionValid: () => true,
    teamCreate: async () => ({ ok: false, error: 'unused' }),
    memberAdd: async () => ({ ok: false, error: 'unused' }),
    memberRetire: async () => ({ ok: false, error: 'unused' }),
    rulesSet: () => ({ ok: false, error: 'unused' }),
    githubSet: () => ({ ok: false, error: 'unused' }),
    proposeCard: () => undefined,
    withdrawCard: () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { x: new StaffingExecutor(deps), addedRequesters, addedMembers }
}

describe('#838 S2g suggestAdmissionFixes: pure read-only admission suggestions', () => {
  it('maps verified CLI on team canvas -> canvas.requester.add, and CLI or remote session on plain canvas -> canvas.member.add', () => {
    const out = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(['team-a']),
      plainCanvases: new Set(['ops']),
      verifiedUnadmitted: [
        row({ targetTeam: 'alpha/canvas/team-a', caller: CLI_HANDLE, isCli: true, callerOrigin: `${PEER_ORIGIN}/ignored?x=1#h` }),
        row({ targetTeam: 'alpha/canvas/ops', caller: CLI_HANDLE, isCli: true, callerOrigin: 'https://cli.example:443' }),
        row({ targetTeam: 'alpha/canvas/ops', caller: REMOTE_SESSION, isCli: false, signerFp8: REMOTE_FP8, callerOrigin: PEER_ORIGIN }),
      ],
    })
    expect(out).toEqual({
      targetHost: HOST_A,
      ops: [
        { op: 'canvas.requester.add', params: { canvas: 'team-a', handle: CLI_HANDLE, home: PEER_ORIGIN } },
        { op: 'canvas.member.add', params: { canvas: 'ops', member: CLI_HANDLE, home: 'https://cli.example' } },
        { op: 'canvas.member.add', params: { canvas: 'ops', member: `${REMOTE_SESSION}@${REMOTE_FP8}` } },
      ],
      basis: [
        `verified-unadmitted:team-a:${CLI_HANDLE}`,
        `verified-unadmitted:ops:${CLI_HANDLE}`,
        `verified-unadmitted:ops:${REMOTE_SESSION}@${REMOTE_FP8}`,
      ],
    })
    // Non-CLI canvas.member.add MUST NOT carry a `home` key (decideCliHome rejects `home` on non-CLI members).
    expect('home' in out!.ops[2]!.params).toBe(false)
  })

  it('handles owner-qualified targetTeam suffixes (@ownFp8 accepted, other @fp8 rejected) and already-qualified remote sessions', () => {
    const out = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(['team-a']),
      plainCanvases: new Set(['ops']),
      verifiedUnadmitted: [
        row({ targetTeam: 'alpha/canvas/team-a@a1b2c3d4', caller: CLI_HANDLE, isCli: true }),
        row({ targetTeam: 'alpha/canvas/team-a@deadbeef', caller: 'other-cli/0123456789abcdef', isCli: true }),
        row({ targetTeam: 'alpha/canvas/ops@a1b2c3d4', caller: `${REMOTE_SESSION}@${REMOTE_FP8}`, isCli: false, signerFp8: REMOTE_FP8 }),
        row({ targetTeam: 'alpha/canvas/ops', caller: `${REMOTE_SESSION}@ffffffff`, isCli: false, signerFp8: REMOTE_FP8 }),
      ],
    })
    expect(out?.ops).toEqual([
      { op: 'canvas.requester.add', params: { canvas: 'team-a', handle: CLI_HANDLE, home: PEER_ORIGIN } },
      { op: 'canvas.member.add', params: { canvas: 'ops', member: `${REMOTE_SESSION}@${REMOTE_FP8}` } },
    ])
  })

  it('never emits canvas.member.add for team canvases or non-CLI sessions on team canvases (even if canvas appears in both sets)', () => {
    const out = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(['team-a']),
      plainCanvases: new Set(['team-a']),
      verifiedUnadmitted: [
        row({ targetTeam: 'alpha/canvas/team-a', caller: REMOTE_SESSION, isCli: false }),
      ],
    })
    expect(out).toBeUndefined()
  })

  it('rejects missing/malformed hostId, wrong zone, unknown canvas, credentialed/non-http(s)/overlong origins, invalid handles, and local sessions', () => {
    const base = { teamCanvases: new Set(['team-a']), plainCanvases: new Set(['ops']) }
    for (const badHostId of [undefined, '', 'alpha', 'alpha@short', 'alpha/sub@a1b2c3d4', 'alpha@extra@a1b2c3d4', 'alpha @a1b2c3d4', '@a1b2c3d4', `${'a'.repeat(115)}@a1b2c3d4`]) {
      expect(suggestAdmissionFixes({ ...base, hostId: badHostId, verifiedUnadmitted: [row()] })).toBeUndefined()
    }
    const overlong = `http://${'a'.repeat(200)}.example:3081`
    const rejectedRows: VerifiedUnadmittedRow[] = [
      row({ targetTeam: 'beta/canvas/team-a' }),
      row({ targetTeam: 'alpha/session-11111111' }),
      row({ targetTeam: 'alpha/canvas/team-a/extra' }),
      row({ targetTeam: 'alpha/canvas/unknown' }),
      row({ callerOrigin: 'http://user:pass@peer.lan:3081' }),
      row({ callerOrigin: 'ftp://peer.lan:3081' }),
      row({ callerOrigin: 'not-a-url' }),
      row({ callerOrigin: overlong }),
      row({ signerFp8: 'not-hex!' }),
      row({ isCli: true, caller: 'bad handle' }),
      row({ isCli: true, caller: REMOTE_SESSION }),
      row({ targetTeam: 'alpha/canvas/ops', isCli: false, caller: CLI_HANDLE }),
      row({ targetTeam: 'alpha/canvas/ops', isCli: false, caller: 'beta' }),
      row({ targetTeam: 'alpha/canvas/ops', isCli: false, caller: 'session-11223344' }),
    ]
    expect(suggestAdmissionFixes({ ...base, hostId: HOST_A, verifiedUnadmitted: rejectedRows })).toBeUndefined()
  })

  it('deduplicates repeated targets/origins (newest-first wins) and suppresses already-admitted requesters/members', () => {
    const out = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(['team-a']),
      plainCanvases: new Set(['ops']),
      existingRequesters: new Map([['team-a', new Set(['already-cli/0000000000000001'])]]),
      existingMembers: new Map([['ops', new Set(['beta/00000001@11223344', 'beta/00000002', 'plain-cli/0000000000000001'])]]),
      verifiedUnadmitted: [
        row({ targetTeam: 'alpha/canvas/team-a', caller: 'already-cli/0000000000000001', isCli: true }),
        row({ targetTeam: 'alpha/canvas/team-a', caller: CLI_HANDLE, callerOrigin: 'http://newest.lan:3081', isCli: true }),
        row({ targetTeam: 'alpha/canvas/team-a@a1b2c3d4', caller: CLI_HANDLE, callerOrigin: 'http://older.lan:3081', isCli: true }),
        row({ targetTeam: 'alpha/canvas/ops', caller: 'plain-cli/0000000000000001', isCli: true }),
        row({ targetTeam: 'alpha/canvas/ops', caller: 'beta/00000001', signerFp8: '11223344', isCli: false }),
        row({ targetTeam: 'alpha/canvas/ops', caller: 'beta/00000002', signerFp8: '11223344', isCli: false }),
        row({ targetTeam: 'alpha/canvas/ops', caller: 'beta/00000003', signerFp8: '11223344', isCli: false }),
        row({ targetTeam: 'alpha/canvas/ops@a1b2c3d4', caller: 'beta/00000003', signerFp8: '11223344', isCli: false }),
      ],
    })
    expect(out?.ops).toEqual([
      { op: 'canvas.requester.add', params: { canvas: 'team-a', handle: CLI_HANDLE, home: 'http://newest.lan:3081' } },
      { op: 'canvas.member.add', params: { canvas: 'ops', member: 'beta/00000003@11223344' } },
    ])
  })

  it('enforces BLUEPRINT_OPS_MAX (32) and ignores any unverified claimRejectsRecent passed in', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      row({ targetTeam: 'alpha/canvas/ops', caller: `beta/${i.toString(16).padStart(8, '0')}`, isCli: false }),
    )
    const capped = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(),
      plainCanvases: new Set(['ops']),
      verifiedUnadmitted: many,
    })
    expect(capped?.ops).toHaveLength(BLUEPRINT_OPS_MAX)
    expect(capped?.basis).toHaveLength(BLUEPRINT_OPS_MAX)

    const withRejects = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(['team-a']),
      plainCanvases: new Set(['ops']),
      verifiedUnadmitted: [],
      ...({ claimRejectsRecent: [row()] } as Record<string, unknown>),
    })
    expect(withRejects).toBeUndefined()
  })

  it('executes cleanly through StaffingExecutor on matching host and refuses wrong-host or blind host with zero writes', async () => {
    const fix = suggestAdmissionFixes({
      hostId: HOST_A,
      teamCanvases: new Set(['team-a']),
      plainCanvases: new Set(['ops']),
      verifiedUnadmitted: [
        row({ targetTeam: 'alpha/canvas/team-a', caller: CLI_HANDLE, isCli: true }),
        row({ targetTeam: 'alpha/canvas/ops', caller: CLI_HANDLE, isCli: true }),
        row({ targetTeam: 'alpha/canvas/ops', caller: REMOTE_SESSION, isCli: false, signerFp8: REMOTE_FP8 }),
      ],
    })!

    const hostA = makeExecutor(HOST_A, { teamCanvases: new Set(['team-a']), plainCanvases: new Set(['ops']) })
    const submitted = await hostA.x.submit({ id: 'admit-1', source: 'owner-local', by: { session: 'builder-1' }, targetHost: fix.targetHost, ops: [...fix.ops] })
    expect(submitted).toMatchObject({ ok: true })
    expect(hostA.addedRequesters).toEqual([])
    expect(hostA.addedMembers).toEqual([])
    await hostA.x.agree('admit-1', 'owner test')
    expect(hostA.x.get('admit-1')?.state).toBe('done')
    expect(hostA.addedRequesters).toEqual([{ canvas: 'team-a', handle: CLI_HANDLE, home: PEER_ORIGIN }])
    expect(hostA.addedMembers).toEqual([
      { canvas: 'ops', member: CLI_HANDLE, home: PEER_ORIGIN },
      { canvas: 'ops', member: `${REMOTE_SESSION}@${REMOTE_FP8}` },
    ])

    const hostB = makeExecutor(HOST_B, { teamCanvases: new Set(['team-a']), plainCanvases: new Set(['ops']) })
    expect(await hostB.x.submit({ id: 'admit-wrong', source: 'owner-local', by: { session: 'builder-1' }, targetHost: fix.targetHost, ops: [...fix.ops] }))
      .toMatchObject({ ok: false, code: 'wrong-host' })
    expect(hostB.addedRequesters).toEqual([])
    expect(hostB.addedMembers).toEqual([])

    const blind = makeExecutor(null, { teamCanvases: new Set(['team-a']), plainCanvases: new Set(['ops']) })
    expect(await blind.x.submit({ id: 'admit-blind', source: 'owner-local', by: { session: 'builder-1' }, targetHost: fix.targetHost, ops: [...fix.ops] }))
      .toMatchObject({ ok: false, code: 'not-yet' })
    expect(blind.addedRequesters).toEqual([])
    expect(blind.addedMembers).toEqual([])
  })
})

describe('#838 S2g superagent_net_doctor & builder/net-doctor read-only admissionSuggestion', () => {
  function sampleInventory(): InventoryInput {
    return {
      teams: [{
        ref: 'primary',
        settings: { canvas: 'team-a', members: [], observers: [], rules: [], dispatch: '', profiles: {}, repos: {}, acceptMode: 'all' },
        revisions: {},
        seatOf: () => undefined,
        children: [],
      }],
      canvases: [{ name: 'ops', members: [{ ref: 'beta/00000001@11223344', kind: 'remote' }] }],
      sessions: [],
      nameOf: id => id,
      presetOf: () => undefined,
      staffing: [],
    }
  }

  function bootTool(args: {
    readonly netDoctor: (peer?: string) => Promise<Record<string, unknown>>
    readonly inventory?: () => InventoryInput
    readonly diffContext?: () => {
      readonly hostId?: string
      readonly teamOfCanvas?: (canvas: string) => string | undefined
      readonly canvasRequesters?: (canvas: string) => readonly string[]
      readonly canvases?: Readonly<Record<string, readonly string[]>>
    }
  }) {
    const tools = new Map<string, { name: string; execute: (a: unknown, exec: unknown) => Promise<Record<string, unknown>> }>()
    const ctx = { tools: { register: (tool: { name: string; execute: (a: unknown, exec: unknown) => Promise<Record<string, unknown>> }) => { tools.set(tool.name, tool) } } }
    registerBuilderTools(
      ctx as never,
      id => id === 'builder-1',
      args.inventory ?? sampleInventory,
      {
        netDoctor: args.netDoctor,
        staffing: () => undefined,
        personMessage: () => undefined,
        teamRules: () => undefined,
        ...(args.diffContext !== undefined ? { diffContext: args.diffContext } : {}),
      },
    )
    return { tools, tool: tools.get('superagent_net_doctor')! }
  }

  it('attaches read-only admissionSuggestion for builder on verifiedUnadmitted and shares behavior with builder/net-doctor', async () => {
    const report = {
      rows: [],
      verifiedUnadmitted: [
        row({ targetTeam: 'alpha/canvas/team-a', caller: 'existing-cli/0000000000000001', isCli: true }),
        row({ targetTeam: 'alpha/canvas/team-a', caller: CLI_HANDLE, isCli: true }),
        row({ targetTeam: 'alpha/canvas/ops', caller: 'beta/00000001', signerFp8: '11223344', isCli: false }),
        row({ targetTeam: 'alpha/canvas/ops', caller: REMOTE_SESSION, signerFp8: REMOTE_FP8, isCli: false }),
      ],
    }
    const { tools, tool } = bootTool({
      netDoctor: async () => report,
      diffContext: () => ({
        hostId: HOST_A,
        teamOfCanvas: canvas => (canvas === 'team-a' ? 'primary' : undefined),
        canvasRequesters: canvas => (canvas === 'team-a' ? ['existing-cli/0000000000000001'] : []),
      }),
    })

    const out = await tool.execute({}, { agent: { id: 'builder-1' } })
    expect(out.ok).toBe(true)
    expect(out.admissionSuggestion).toEqual({
      targetHost: HOST_A,
      ops: [
        { op: 'canvas.requester.add', params: { canvas: 'team-a', handle: CLI_HANDLE, home: PEER_ORIGIN } },
        { op: 'canvas.member.add', params: { canvas: 'ops', member: `${REMOTE_SESSION}@${REMOTE_FP8}` } },
      ],
      basis: [
        `verified-unadmitted:team-a:${CLI_HANDLE}`,
        `verified-unadmitted:ops:${REMOTE_SESSION}@${REMOTE_FP8}`,
      ],
    })

    // Progressive-disclosure builder/net-doctor delegates to the exact same execute handler.
    const dispatcher = new A2aToolDispatcher()
    const netDoctorCap = builderReadCapabilityId('builder', 'net-doctor')
    enrollBuilderReadPilot(dispatcher, capId => (capId === netDoctorCap ? tools.get('superagent_net_doctor') : undefined))
    const dispatched = await dispatcher.dispatch(
      { authenticated: true, role: 'builder', executorSession: 'builder-1', authoritySession: 'builder-1', agent: { id: 'builder-1' } },
      { domain: 'builder', action: 'net-doctor', params: {} },
    )
    expect(dispatched.ok).toBe(true)
    expect((dispatched as { value: Record<string, unknown> }).value.admissionSuggestion).toEqual(out.admissionSuggestion)

    // Non-builder caller is still refused.
    expect(await tool.execute({}, { agent: { id: 'member-1' } })).toMatchObject({ ok: false, code: 'not-builder' })
  })

  it('omits admissionSuggestion when verifiedUnadmitted is empty, falls back to report.suggestion.targetHost, and degrades gracefully if inventory throws', async () => {
    const emptyInv = vi.fn(sampleInventory)
    const emptyTool = bootTool({ netDoctor: async () => ({ rows: [], verifiedUnadmitted: [] }), inventory: emptyInv }).tool
    const emptyOut = await emptyTool.execute({}, { agent: { id: 'builder-1' } })
    expect(emptyOut).toEqual({ ok: true, rows: [], verifiedUnadmitted: [] })
    expect('admissionSuggestion' in emptyOut).toBe(false)
    expect(emptyInv).not.toHaveBeenCalled()

    const fallbackTool = bootTool({
      netDoctor: async () => ({
        rows: [],
        suggestion: { targetHost: HOST_A, ops: [], basis: [] },
        verifiedUnadmitted: [row({ targetTeam: 'alpha/canvas/ops', caller: REMOTE_SESSION, isCli: false })],
      }),
    }).tool
    const fallbackOut = await fallbackTool.execute({}, { agent: { id: 'builder-1' } })
    expect(fallbackOut.admissionSuggestion).toEqual({
      targetHost: HOST_A,
      ops: [{ op: 'canvas.member.add', params: { canvas: 'ops', member: `${REMOTE_SESSION}@${REMOTE_FP8}` } }],
      basis: [`verified-unadmitted:ops:${REMOTE_SESSION}@${REMOTE_FP8}`],
    })

    const throwingTool = bootTool({
      netDoctor: async () => ({ rows: [], verifiedUnadmitted: [row()] }),
      inventory: () => { throw new Error('inventory offline') },
      diffContext: () => ({ hostId: HOST_A }),
    }).tool
    const degradedOut = await throwingTool.execute({}, { agent: { id: 'builder-1' } })
    expect(degradedOut.ok).toBe(true)
    expect('admissionSuggestion' in degradedOut).toBe(false)
  })

  it('respects diffContext teamOfCanvas override, diffContext canvases member suppression, and ignores malformed rows', async () => {
    const tool = bootTool({
      netDoctor: async () => ({
        rows: [],
        verifiedUnadmitted: [
          null,
          { caller: 123, callerOrigin: PEER_ORIGIN },
          // `ops` is listed as plain in inventory, but diffContext.teamOfCanvas overrides it as a team canvas:
          // non-CLI must be skipped and CLI must become canvas.requester.add (never canvas.member.add).
          row({ targetTeam: 'alpha/canvas/ops', caller: REMOTE_SESSION, isCli: false }),
          row({ targetTeam: 'alpha/canvas/ops', caller: CLI_HANDLE, isCli: true }),
          // `team-b` only known via diffContext.teamOfCanvas:
          row({ targetTeam: 'alpha/canvas/team-b', caller: 'cli-b/0123456789abcdef', isCli: true }),
          // `plain-2` member already listed in diffContext.canvases must be suppressed:
          row({ targetTeam: 'alpha/canvas/plain-2', caller: 'beta/12345678', signerFp8: REMOTE_FP8, isCli: false }),
          row({ targetTeam: 'alpha/canvas/plain-2', caller: 'beta/87654321', signerFp8: REMOTE_FP8, isCli: false }),
        ],
      }),
      inventory: () => ({
        ...sampleInventory(),
        canvases: [
          { name: 'ops', members: [] },
          { name: 'plain-2', members: [] },
        ],
      }),
      diffContext: () => ({
        hostId: HOST_A,
        teamOfCanvas: canvas => (canvas === 'ops' || canvas === 'team-b' ? 'team-id' : undefined),
        canvases: { 'plain-2': ['beta/12345678@11223344'] },
      }),
    }).tool

    const out = await tool.execute({}, { agent: { id: 'builder-1' } })
    expect(out.ok).toBe(true)
    expect(out.admissionSuggestion).toEqual({
      targetHost: HOST_A,
      ops: [
        { op: 'canvas.requester.add', params: { canvas: 'ops', handle: CLI_HANDLE, home: PEER_ORIGIN } },
        { op: 'canvas.requester.add', params: { canvas: 'team-b', handle: 'cli-b/0123456789abcdef', home: PEER_ORIGIN } },
        { op: 'canvas.member.add', params: { canvas: 'plain-2', member: `beta/87654321@${REMOTE_FP8}` } },
      ],
      basis: [
        `verified-unadmitted:ops:${CLI_HANDLE}`,
        'verified-unadmitted:team-b:cli-b/0123456789abcdef',
        `verified-unadmitted:plain-2:beta/87654321@${REMOTE_FP8}`,
      ],
    })
  })
})
