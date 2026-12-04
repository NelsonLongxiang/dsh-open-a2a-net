// @vitest-environment node
/**
 * #856: the team builder's blueprint registers or removes external remote CLI requesters on a superagent team's canvas
 * (`canvas.requester.add` / `canvas.requester.remove`). Add/remove one handle at a time, superagent team canvas only,
 * CLI handles only, owner-local confirm only (no extra team card), shared home-pinning gate (`linkCanvasRequester`),
 * never touching members, bots, or team rules, with immediate revocation on removal (T4).
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CanvasStore, CANVAS_MEMBER_CAP } from '../../src/canvas-store.ts'
import { signCard } from '../../src/card.ts'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import { linkCanvasRequester } from '../../src/canvas-root.ts'
import { DEFAULT_POLICY, StaffingExecutor, type PolicyMode, type StaffingChange, type StaffingDeps, type StaffingOp } from '../../src/superagent/host/staffing.ts'
import { createStaffing } from '../../src/superagent/host/staffing-wiring.ts'
import { blueprintDiff, registerBuilderTools } from '../../src/superagent/host/builder-tools.ts'
import { callerAdmission, recheckCallerAdmission, recheckRemoteCliAuthorization, type AdmissionRecords } from '../../src/task-auth.ts'

const ROUTER = 'session-11111111-aaaa'
const LOCAL = 'session-22222222-bbbb'
const REMOTE_SESSION = 'zone-a/446ce672'
const CLI_A = 'partner-cli/a1b2c3d4e5f60718'
const CLI_B = 'other-cli/0123456789abcdef'
const HOME_A = 'https://peer-a.example'
const HOME_B = 'https://peer-b.example'

function world(options: {
  deposited?: ReadonlySet<string>
  pinHome?: (handle: string, requested?: unknown) => Promise<{ ok: true; home?: string } | { ok: false; error: string }>
  policy?: () => Partial<Record<'owner-local' | 'market', Partial<Record<StaffingOp, PolicyMode>>>>
  omitRequesterDeps?: boolean
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'staffing-req-'))
  const store = new CanvasStore(join(dir, 'canvas.json'))
  store.create('ops-team')
  store.create('plain-link')
  const teamCanvases = new Map<string, string>([['ops-team', 'primary']])
  const saveSettings = vi.fn(() => ({ ok: true as const }))
  const proposeStaffingCard = vi.fn(() => 'card-1')
  const pinHome = options.pinHome ?? (async (_handle: string, requested?: unknown) => {
    if (requested === undefined) return { ok: true as const, home: HOME_A }
    if (requested === HOME_A || requested === HOME_B) return { ok: true as const, home: requested }
    return { ok: false as const, error: 'home must be a linked host that currently lists this CLI handle' }
  })
  const deposited = (h: string) => options.deposited?.has(h) ?? false
  const deps: StaffingDeps = {
    path: join(dir, 'staffing.json'),
    now: () => new Date().toISOString(),
    logger: { info: () => {}, warn: () => {} },
    team: id => id === 'primary' ? {
      settings: { canvas: 'ops-team', router: ROUTER, members: [ROUTER], rules: [], dispatch: '', profiles: {} },
      saveSettings,
      memberOfSeat: () => undefined,
      proposeStaffingCard,
    } : undefined,
    teamOfCanvas: canvas => teamCanvases.get(canvas),
    canvasExists: name => store.hasTeam(name),
    canvasCreate: name => store.create(name) === undefined ? { ok: false, error: 'create failed' } : { ok: true },
    canvasRemove: name => store.remove(name),
    canvasAddLocal: async (name, session) => store.addMember(name, session) ? { ok: true } : { ok: false, error: 'add failed' },
    canvasRemoveLocal: (name, session) => store.removeMember(name, session),
    teamAdd: (canvas) => { const id = `t-${canvas}`; teamCanvases.set(canvas, id); return { ok: true, id } },
    teamUnbind: ref => {
      for (const [c, id] of teamCanvases) if (id === ref) teamCanvases.delete(c)
      return true
    },
    ...(options.omitRequesterDeps ? {} : {
      canvasAddRequester: (name, handle, home, beforeWrite) => linkCanvasRequester({ store, deposited, pinHome }, name, handle, home, beforeWrite),
      canvasRemoveRequester: (name, handle) => store.removeRequester(name, handle),
      canvasRequesters: name => store.requestersOf(name),
    }),
    canvasCliHome: handle => store.cliHomeOf(handle),
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
  }
  return { x: new StaffingExecutor(deps), store, teamCanvases, saveSettings, proposeStaffingCard }
}

const sub = (x: StaffingExecutor, id: string, ops: StaffingChange['ops'], source: StaffingChange['source'] = 'owner-local') =>
  x.submit({ id, source, by: { session: 'session-builder-0000' }, summary: 'register external requester', ops })

describe('#856 canvas.requester.add and canvas.requester.remove', () => {
  it('waits for owner agreement (no extra team card), adds requester pinned to home, and never touches members, bots, or team rules', async () => {
    const w = world()
    const submitted = await sub(w.x, 'req-1', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_A } }])
    expect(submitted).toMatchObject({ ok: true, entry: { state: 'awaiting', cards: {} } })
    expect(w.proposeStaffingCard).not.toHaveBeenCalled()
    expect(w.store.requestersOf('ops-team')).toEqual([])

    const agreed = await w.x.agree('req-1', 'owner-reply')
    expect(agreed).toMatchObject({ ok: true, entry: { state: 'done' } })
    expect(w.store.requestersOf('ops-team')).toEqual([CLI_A])
    expect(w.store.cliHomeOf(CLI_A)).toBe(HOME_A)
    expect(w.store.membersOf('ops-team')).toEqual([])
    expect(w.saveSettings).not.toHaveBeenCalled()
    expect(w.x.get('req-1')!.steps[0]!.result).toEqual({ canvas: 'ops-team', handle: CLI_A, home: HOME_A, by: 'builder-blueprint req-1' })
  })

  it('allows adding a requester to a team canvas created earlier in the same blueprint', async () => {
    const w = world()
    const submitted = await sub(w.x, 'req-new-team', [
      { op: 'team.create', params: { canvas: 'new-team', router: ROUTER } },
      { op: 'canvas.requester.add', params: { canvas: 'new-team', handle: CLI_A } },
    ])
    expect(submitted).toMatchObject({ ok: true, entry: { state: 'awaiting', cards: {} } })
    expect(await w.x.agree('req-new-team', 'owner-reply')).toMatchObject({ ok: true, entry: { state: 'done' } })
    expect(w.store.requestersOf('new-team')).toEqual([CLI_A])
    expect(w.store.cliHomeOf(CLI_A)).toBe(HOME_A)
  })

  it('enforces superagent team canvas boundary, CLI handle shape, valid home, and single-item add/remove params', async () => {
    const w = world()
    const cases: Array<{ name: string; ops: StaffingChange['ops']; code: string }> = [
      { name: 'plain canvas add', ops: [{ op: 'canvas.requester.add', params: { canvas: 'plain-link', handle: CLI_A } }], code: 'invalid' },
      { name: 'plain canvas remove', ops: [{ op: 'canvas.requester.remove', params: { canvas: 'plain-link', handle: CLI_A } }], code: 'invalid' },
      { name: 'missing canvas', ops: [{ op: 'canvas.requester.add', params: { canvas: 'no-such-canvas', handle: CLI_A } }], code: 'invalid' },
      { name: 'plain canvas created earlier in same blueprint', ops: [{ op: 'canvas.create', params: { canvas: 'fresh-plain' } }, { op: 'canvas.requester.add', params: { canvas: 'fresh-plain', handle: CLI_A } }], code: 'invalid' },
      { name: 'local session handle', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: LOCAL } }], code: 'invalid' },
      { name: 'remote session handle (8 hex)', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: REMOTE_SESSION } }], code: 'invalid' },
      { name: 'qualified remote session handle', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: `${REMOTE_SESSION}@deadbeef` } }], code: 'invalid' },
      { name: 'malformed handle', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: 'not a cli handle' } }], code: 'invalid' },
      { name: 'credential-bearing home URL', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: 'https://user:pass@peer-a.example' } }], code: 'invalid' },
      { name: 'non-http home URL', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: 'ftp://peer-a.example' } }], code: 'invalid' },
      { name: 'empty home string', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: '' } }], code: 'invalid' },
      { name: 'whole-list replace param rejected', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, requesters: [CLI_A] } }], code: 'not-allowed' },
      { name: 'bots param rejected', ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, bots: [CLI_A] } }], code: 'not-allowed' },
      { name: 'home param rejected on remove', ops: [{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_A } }], code: 'not-allowed' },
    ]
    for (const [i, c] of cases.entries()) {
      expect(await sub(w.x, `bad-${String(i)}`, c.ops), c.name).toMatchObject({ ok: false, code: c.code })
    }
    expect(w.x.list()).toHaveLength(0)
  })

  it('refuses when host has no canvas requester write deps wired', async () => {
    const w = world({ omitRequesterDeps: true })
    expect(await sub(w.x, 'no-deps', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A } }])).toMatchObject({ ok: false, code: 'not-yet' })
  })

  it('policy: default policy is owner-local confirm / market off, and overrides never turn owner-local auto or enable market', async () => {
    expect(DEFAULT_POLICY['owner-local']['canvas.requester.add']).toBe('confirm')
    expect(DEFAULT_POLICY['owner-local']['canvas.requester.remove']).toBe('confirm')
    expect(DEFAULT_POLICY.market['canvas.requester.add']).toBe('off')
    expect(DEFAULT_POLICY.market['canvas.requester.remove']).toBe('off')

    const wDefault = world()
    wDefault.store.addRequester('ops-team', CLI_A, HOME_A)
    expect(await sub(wDefault.x, 'def-add', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_B } }])).toMatchObject({ ok: true, entry: { state: 'awaiting' } })
    expect(await sub(wDefault.x, 'def-rem', [{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } }])).toMatchObject({ ok: true, entry: { state: 'awaiting' } })
    expect(wDefault.store.requestersOf('ops-team')).toEqual([CLI_A])

    const w = world({
      policy: () => ({
        'owner-local': { 'canvas.requester.add': 'auto', 'canvas.requester.remove': 'auto' },
        market: { 'canvas.requester.add': 'auto', 'canvas.requester.remove': 'confirm' },
      }),
    })
    const local = await sub(w.x, 'pol-local', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A } }])
    expect(local).toMatchObject({ ok: true, entry: { state: 'awaiting' } })
    expect(w.store.requestersOf('ops-team')).toEqual([])

    const mAdd = await sub(w.x, 'pol-m-add', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A } }], 'market:market/0123456789abcdef')
    const mRem = await sub(w.x, 'pol-m-rem', [{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } }], 'market:market/0123456789abcdef')
    expect(mAdd).toMatchObject({ ok: false, code: 'off' })
    expect(mRem).toMatchObject({ ok: false, code: 'off' })
  })

  it('TOCTOU: refuses at run time when canvas is unbound from its superagent team between submit and agree', async () => {
    const w = world()
    await sub(w.x, 'toctou-1', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A } }])
    w.teamCanvases.delete('ops-team')
    await w.x.agree('toctou-1', 'owner-reply')
    expect(w.x.get('toctou-1')!.state).toBe('failed')
    expect(w.store.requestersOf('ops-team')).toEqual([])
  })

  it('refuses local deposits, conflicting pinned home, existing canvas member, and cap overflow', async () => {
    const wDep = world({ deposited: new Set([CLI_A]) })
    await sub(wDep.x, 'dep-1', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A } }])
    await wDep.x.agree('dep-1', 'owner-reply')
    expect(wDep.x.get('dep-1')!.state).toBe('failed')
    expect(wDep.x.get('dep-1')!.reason).toContain('deposited on this host')
    expect(wDep.store.requestersOf('ops-team')).toEqual([])

    const w = world()
    w.store.addRequester('plain-link', CLI_A, HOME_A)
    await sub(w.x, 'home-conflict', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_B } }])
    await w.x.agree('home-conflict', 'owner-reply')
    expect(w.x.get('home-conflict')!.state).toBe('failed')
    expect(w.store.requestersOf('ops-team')).toEqual([])

    w.store.addMember('ops-team', CLI_B, HOME_A)
    await sub(w.x, 'already-member', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_B, home: HOME_A } }])
    await w.x.agree('already-member', 'owner-reply')
    expect(w.x.get('already-member')!.state).toBe('failed')
    expect(w.store.requestersOf('ops-team')).toEqual([])

    const wCap = world()
    for (let i = 0; i < CANVAS_MEMBER_CAP; i++) {
      expect(wCap.store.addRequester('ops-team', `cli-${String(i)}/${i.toString(16).padStart(16, '0')}`, HOME_A)).toBe(true)
    }
    await sub(wCap.x, 'cap-over', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_A } }])
    await wCap.x.agree('cap-over', 'owner-reply')
    expect(wCap.x.get('cap-over')!.state).toBe('failed')
    expect(wCap.store.requestersOf('ops-team')).toHaveLength(CANVAS_MEMBER_CAP)
  })

  it('idempotency & undo: re-adding an existing requester survives a later step failure; removing restores its exact pinned home on undo; removing an absent handle errors', async () => {
    const w = world()
    // Pin CLI_A to HOME_B (distinct from default pinHome(handle, undefined) -> HOME_A) so undo MUST pass the captured home explicitly (kills Q8).
    w.store.addRequester('ops-team', CLI_A, HOME_B)

    // Re-add existing CLI_A + add unlinked home for CLI_B (fails) -> CLI_A MUST stay.
    await sub(w.x, 'idem-undo', [
      { op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_B } },
      { op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_B, home: 'https://unlinked.example' } },
    ])
    await w.x.agree('idem-undo', 'owner-reply')
    expect(w.x.get('idem-undo')!.state).toBe('failed')
    expect(w.store.requestersOf('ops-team')).toEqual([CLI_A])
    expect(w.store.cliHomeOf(CLI_A)).toBe(HOME_B)

    // Remove CLI_A (its last link, so cliHome clears) + failing step -> undo MUST restore CLI_A and its exact prior HOME_B (not undefined -> HOME_A).
    await sub(w.x, 'rem-undo', [
      { op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } },
      { op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_B, home: 'https://unlinked.example' } },
    ])
    await w.x.agree('rem-undo', 'owner-reply')
    expect(w.x.get('rem-undo')!.steps.map(s => s.state)).toEqual(['undone', 'failed'])
    expect(w.store.requestersOf('ops-team')).toEqual([CLI_A])
    expect(w.store.cliHomeOf(CLI_A)).toBe(HOME_B)

    // Standalone remove of an absent handle fails explicitly rather than succeeding as a no-op (kills Q9).
    await sub(w.x, 'rem-missing', [{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_B } }])
    await w.x.agree('rem-missing', 'owner-reply')
    expect(w.x.get('rem-missing')!.state).toBe('failed')
    expect(w.x.get('rem-missing')!.reason).toContain(`${CLI_B} is not a requester of canvas ops-team`)

    // Add fresh CLI_B + failing step -> undo MUST remove CLI_B and clean up its pinned home.
    await sub(w.x, 'add-undo', [
      { op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_B, home: HOME_B } },
      { op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: 'missing-cli/fedcba9876543210' } },
    ])
    await w.x.agree('add-undo', 'owner-reply')
    expect(w.x.get('add-undo')!.steps.map(s => s.state)).toEqual(['undone', 'failed'])
    expect(w.store.requestersOf('ops-team')).toEqual([CLI_A])
    expect(w.store.cliHomeOf(CLI_B)).toBeUndefined()
  })

  it('T4 revocation: removing the last link immediately revokes admission and settlement recheck, while another valid canvas link stays intact and keeps its basis/home', async () => {
    const w = world()
    const records = (): AdmissionRecords => ({
      zone: 'dsh', teamScopeRouting: true, id8: id => id.slice(0, 8), canvasTeamOf: name => `dsh/canvas/${name}`,
      memberships: () => [], joined: () => [], canvasNames: () => w.store.list(), canvasTeamsOf: () => [],
      canvasMembersOf: name => w.store.membersOf(name), canvasRemoteMembersOf: name => w.store.remoteMembersOf(name),
      canvasRequestersOf: name => w.store.requestersOf(name), peerOrgs: () => [], liveNodeIds: () => [],
      cliDeposited: () => false, cliHomeOf: handle => w.store.cliHomeOf(handle),
    })
    const proof = { origin: HOME_A, viaUrl: HOME_A, bound: true, online: true }

    // Case A: sole/last link on ops-team.
    expect(callerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', proof)).toMatchObject({ ok: false })
    expect(recheckCallerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', false)).toMatchObject({ ok: false })

    await sub(w.x, 't4-add', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_A } }])
    await w.x.agree('t4-add', 'owner-reply')
    expect(callerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', proof)).toMatchObject({ ok: true, rule: 'remote-ref-cli', basis: ['dsh/canvas/ops-team'] })
    expect(recheckCallerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', false)).toMatchObject({ ok: true, rule: 'remote-ref-cli' })
    expect(recheckRemoteCliAuthorization(records(), { caller: CLI_A, carrier_url: HOME_A } as never)).toMatchObject({ ok: true, basis: ['dsh/canvas/ops-team'] })

    await sub(w.x, 't4-rem-last', [{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } }])
    await w.x.agree('t4-rem-last', 'owner-reply')
    expect(w.x.get('t4-rem-last')!.state).toBe('done')
    expect(w.store.cliHomeOf(CLI_A)).toBeUndefined()
    expect(callerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', proof)).toMatchObject({ ok: false })
    expect(recheckCallerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', false)).toMatchObject({ ok: false })
    expect(recheckRemoteCliAuthorization(records(), { caller: CLI_A, carrier_url: HOME_A } as never)).toMatchObject({ ok: false })

    // Case B: CLI_A also has another valid link on plain-link (remote member). Removing ops-team's link drops ONLY ops-team's basis;
    // plain-link's link and pinned home remain intact and continue authorizing admission/settlement until plain-link is removed too.
    expect(w.store.addMember('plain-link', CLI_A, HOME_A)).toBe(true)
    await sub(w.x, 't4-add-multi', [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_A } }])
    await w.x.agree('t4-add-multi', 'owner-reply')
    expect(callerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', proof)).toMatchObject({ ok: true, rule: 'remote-ref-cli', basis: ['dsh/canvas/ops-team', 'dsh/canvas/plain-link'] })

    await sub(w.x, 't4-rem-one', [{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } }])
    await w.x.agree('t4-rem-one', 'owner-reply')
    expect(w.x.get('t4-rem-one')!.state).toBe('done')
    expect(w.store.requestersOf('ops-team')).toEqual([])
    expect(w.store.remoteMembersOf('plain-link')).toEqual([CLI_A])
    expect(w.store.cliHomeOf(CLI_A)).toBe(HOME_A)
    expect(callerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', proof)).toMatchObject({ ok: true, rule: 'remote-ref-cli', basis: ['dsh/canvas/plain-link'] })
    expect(recheckCallerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', false)).toMatchObject({ ok: true, rule: 'remote-ref-cli', basis: ['dsh/canvas/plain-link'] })
    expect(recheckRemoteCliAuthorization(records(), { caller: CLI_A, carrier_url: HOME_A } as never)).toMatchObject({ ok: true, basis: ['dsh/canvas/plain-link'] })

    // Removing the remaining link on plain-link now clears pinned home and revokes admission/settlement immediately.
    expect(w.store.removeMember('plain-link', CLI_A)).toBe(true)
    expect(w.store.cliHomeOf(CLI_A)).toBeUndefined()
    expect(callerAdmission(records(), CLI_A, 'dsh/canvas/ops-team', proof)).toMatchObject({ ok: false })
    expect(recheckRemoteCliAuthorization(records(), { caller: CLI_A, carrier_url: HOME_A } as never)).toMatchObject({ ok: false })
  })

  it('blueprintDiff shows host id, canvas/team, +/- requester, home, other canvases (F3), single-link vs last-link removal notice, before/after, and unchanged bots/rules', () => {
    const lines = blueprintDiff(
      [
        { op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A, home: HOME_A } },
        { op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_B } },
        { op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } },
      ],
      () => undefined,
      {
        hostId: 'dsh@a1b2c3d4',
        teamOfCanvas: c => c === 'ops-team' ? 'primary' : undefined,
        canvasRequesters: c => c === 'ops-team' ? [CLI_B] : [],
        canvasesOfHandle: h => h === CLI_A ? ['ops-team', 'plain-link'] : ['ops-team'],
        cliHomeOf: h => h === CLI_B ? HOME_B : HOME_A,
      },
    )
    expect(lines[0]).toContain('主机 dsh@a1b2c3d4')
    expect(lines[0]).toContain('团队画布 ops-team（团队 primary）')
    expect(lines[0]).toContain(`+ requester ${CLI_A}`)
    expect(lines[0]).toContain(HOME_A)
    expect(lines[0]).toContain(`之前：${CLI_B}`)
    expect(lines[0]).toContain(`之后：${CLI_B}、${CLI_A}`)
    expect(lines[0]).toContain('该 handle 已登记在其他画布：plain-link')
    expect(lines[0]).toContain('bot 名单与规则不变（仅线上准入，不是团队成员）')

    // Last-link removal for CLI_B (no other canvas link).
    expect(lines[1]).toContain(`- requester ${CLI_B}`)
    expect(lines[1]).toContain(`原 home：${HOME_B}`)
    expect(lines[1]).toContain(`之前：${CLI_B}、${CLI_A}`)
    expect(lines[1]).toContain(`之后：${CLI_A}`)
    expect(lines[1]).toContain('仅移除 ops-team 的这一条链接（当前无其他已登记画布链接，移除后将清理 home 且线上准入/结算重检即刻失效）')
    expect(lines[1]).toContain('bot 名单与规则不变（仅线上准入，不是团队成员）')

    // Multi-link removal for CLI_A (still linked on plain-link).
    expect(lines[2]).toContain(`- requester ${CLI_A}`)
    expect(lines[2]).toContain('该 handle 仍登记在其他画布：plain-link（本次仅移除 ops-team 的这一条链接；其他画布的有效链接与 home 会继续保留，仍可能提供线上准入/结算资格）')
    expect(lines[2]).toContain('bot 名单与规则不变（仅线上准入，不是团队成员）')

    // Without canvasesOfHandle context: qualified notice without overclaiming global revocation.
    const noCtx = blueprintDiff([{ op: 'canvas.requester.remove', params: { canvas: 'ops-team', handle: CLI_A } }], () => undefined)
    expect(noCtx[0]).toContain('若其他画布无剩余有效链接，线上准入/结算重检即刻失效；否则其他有效链接继续保留其资格')
  })

  it('end-to-end via createStaffing and registerBuilderTools: propose returns rich diff and apply requires owner message after proposal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'staffing-req-e2e-'))
    const canvasPath = join(dir, 'canvas.json')
    const store = new CanvasStore(canvasPath)
    store.create('ops-team')
    store.create('plain-link')
    store.addRequester('plain-link', CLI_A, HOME_A)
    const fakeTeam = { settings: { canvas: 'ops-team', router: ROUTER, members: [ROUTER], rules: [], dispatch: '', profiles: {} } }
    const teams = {
      get: (id: string) => id === '' ? fakeTeam : undefined,
      ofCanvas: (c: string) => c === 'ops-team' ? fakeTeam : undefined,
      idOf: (t: unknown) => t === fakeTeam ? '' : undefined,
      add: () => ({ ok: false as const, error: 'not used' }),
    }
    const deposits = new CliDepositStore(join(dir, 'cli-deposits.json'))
    const LOCAL_CLI = 'local-dep/a1b2c3d4e5f60718'
    const depCard = signCard(
      { name: 'local-dep', session: 'local-dep', team: LOCAL_CLI, capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 },
      generateKeyPairSync('ed25519').privateKey,
    )
    expect(deposits.deposit(JSON.stringify(depCard))).toMatchObject({ ok: true })
    const executor = createStaffing({
      path: join(dir, 'staffing.json'),
      teams: teams as never,
      canvasStore: store,
      canvasNameReserved: () => false,
      sessionValid: () => false,
      presetOf: () => undefined,
      memberForWrite: async ref => ({ ok: true, member: ref }),
      cliHomeForAdd: async (_h, req) => ({ ok: true, home: typeof req === 'string' ? req : HOME_A }),
      cliDeposited: h => deposits.directoryRows().some(row => row.team === h),
      teamCanvasRefusal: () => undefined,
      revokeCanvasMember: () => false,
      logger: { info: () => {}, warn: () => {} },
    })
    const B = 'session-builder-0000'
    const registered = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }>()
    const ctx = { tools: { register: (def: { name: string }) => { registered.set(def.name, def as never); return () => {} } } }
    let person: { id: string; atMs: number; text: string } | undefined
    registerBuilderTools(ctx as never, id => id === B, () => ({ teams: [], sessions: [], nameOf: id => id, presetOf: () => undefined, staffing: [] }), {
      staffing: () => executor,
      personMessage: () => person,
      teamRules: () => undefined,
      diffContext: () => ({
        hostId: 'dsh@feedcafe',
        teamOfCanvas: c => c === 'ops-team' ? 'primary' : undefined,
        canvasRequesters: c => store.requestersOf(c),
        canvasesOfHandle: h => store.list().filter(n => store.requestersOf(n).includes(h) || store.membersOf(n).includes(h)),
        cliHomeOf: h => store.cliHomeOf(h),
      }),
    })
    const call = (name: string, args: unknown) => registered.get(name)!.execute(args, { agent: { id: B } })

    const proposed = await call('superagent_blueprint_propose', {
      summary: '登记外部请求方',
      ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: CLI_A } }],
    })
    expect(proposed).toMatchObject({ ok: true, state: 'awaiting', cards: {} })
    expect(String(proposed.diff)).toContain('主机 dsh@feedcafe')
    expect(String(proposed.diff)).toContain('该 handle 已登记在其他画布：plain-link')
    expect(String(proposed.diff)).toContain('bot 名单与规则不变（仅线上准入，不是团队成员）')
    expect(store.requestersOf('ops-team')).toEqual([])

    // Without owner's own reply after proposal: refused (D10).
    expect(await call('superagent_blueprint_apply', { id: proposed.id })).toMatchObject({ ok: false, code: 'not-the-owner' })

    // Owner replies after proposal: applies cleanly and persists to disk.
    person = { id: 'msg-1', atMs: Date.now() + 5_000, text: '同意执行' }
    expect(await call('superagent_blueprint_apply', { id: proposed.id })).toMatchObject({ ok: true, state: 'done' })
    expect(new CanvasStore(canvasPath).requestersOf('ops-team')).toEqual([CLI_A])
    expect(new CanvasStore(canvasPath).cliHomeOf(CLI_A)).toBe(HOME_A)

    // Locally deposited CLI handle MUST be rejected through createStaffing's cliDeposited wiring (kills Q12).
    const depProposed = await call('superagent_blueprint_propose', {
      summary: '尝试把本机寄存 CLI 登记为外部请求方',
      ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: LOCAL_CLI, home: HOME_A } }],
    })
    expect(depProposed).toMatchObject({ ok: true, state: 'awaiting' })
    person = { id: 'msg-2', atMs: Date.now() + 10_000, text: '同意执行' }
    const depApplied = await call('superagent_blueprint_apply', { id: depProposed.id })
    expect(depApplied).toMatchObject({ ok: true, state: 'failed' })
    expect(String(depApplied.reason)).toContain('deposited on this host')
    expect(new CanvasStore(canvasPath).requestersOf('ops-team')).toEqual([CLI_A])
  })
})
