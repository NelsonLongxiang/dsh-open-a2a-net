// @vitest-environment node
/**
 * #903 Slice (4): unit tests for B7 ruleset history attribution (`formatRulesetHistoryNote` + `StaffingExecutor`)
 * and P0 card terminal/reconciliation projection (`formatBlueprintCardState`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { formatBlueprintCardState, formatRulesetHistoryNote } from '../../src/superagent/host/blueprint-audit.ts'
import { StaffingExecutor, type StaffingDeps, type StaffingTeam } from '../../src/superagent/host/staffing.ts'

describe('#903 Slice 4: formatRulesetHistoryNote (B7)', () => {
  const at = '2026-12-08T01:00:00.000Z'

  it('formats full B7 provenance when both bound thread and matching pass reviewer are present', () => {
    const out = formatRulesetHistoryNote(
      { id: 'bp-1', source: 'owner-local', by: { session: 'builder-1' } },
      at,
      { threadId: 'br-42', reviewer: 'Orchestrator' },
    )
    expect(out.drafted).toBe('由组队顾问蓝图 bp-1 起草（需求 br-42，经 Orchestrator 评审）')
    expect(out.note).toBe(`由组队顾问蓝图 bp-1 起草（需求 br-42，经 Orchestrator 评审），主人批准于 ${at}`)
  })

  it('sanitizes control characters and brackets in threadId and reviewer', () => {
    const out = formatRulesetHistoryNote(
      { id: 'bp-2', source: 'owner-local', by: { session: 'builder-1' } },
      at,
      { threadId: 'br-9\n[evil]', reviewer: 'Coord\r\n[admin]' },
    )
    expect(out.note).toBe(`由组队顾问蓝图 bp-2 起草（需求 br-9 evil，经 Coord admin 评审），主人批准于 ${at}`)
    expect(out.note).not.toMatch(/[\r\n\[\]]/)
  })

  it('keeps thread attribution without reviewer when no matching pass review exists, and keeps legacy wording without thread', () => {
    const threadOnly = formatRulesetHistoryNote(
      { id: 'bp-3', source: 'owner-local', by: { session: 'builder-1' } },
      at,
      { threadId: 'br-7' },
    )
    expect(threadOnly.note).toBe(`由组队顾问蓝图 bp-3 起草（需求 br-7），主人确认于 ${at}`)

    const localOnly = formatRulesetHistoryNote(
      { id: 'bp-4', source: 'owner-local', by: { session: 'builder-1' } },
      at,
      undefined,
    )
    expect(localOnly.note).toBe(`由组队顾问蓝图 bp-4 起草，主人确认于 ${at}`)

    const nonBuilder = formatRulesetHistoryNote(
      { id: 'bp-5', source: 'market:acme', by: {} },
      at,
      { threadId: 'br-ignored', reviewer: 'ignored' },
    )
    expect(nonBuilder.note).toBe(`编制变更 bp-5（market:acme），主人确认于 ${at}`)
  })

  it('StaffingExecutor records B7 history lines on commit and on rollback undo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'staffing-b7-'))
    try {
      const historyLines: Array<{ scope: string; by: string; reason: string }> = []
      const teams = new Map<string, { settings: Record<string, unknown> }>()
      const adapt = (id: string): StaffingTeam => ({
        get settings() { return teams.get(id)!.settings as never },
        saveSettings(raw) { Object.assign(teams.get(id)!.settings, raw); return { ok: true } },
        memberOfSeat: () => undefined,
        proposeStaffingCard: () => 'c-1',
        ruleRevision: () => 0,
        recordRuleChange: (scope, change) => { historyLines.push({ scope, by: change.by, reason: change.reason }) },
      })
      const deps: StaffingDeps = {
        path: join(dir, 'staffing.json'),
        now: () => at,
        logger: { info() {}, warn() {} },
        team: id => teams.has(id) ? adapt(id) : undefined,
        teamOfCanvas: () => undefined,
        canvasCreate: () => ({ ok: true }),
        canvasExists: () => false,
        canvasRemove: () => true,
        canvasAddLocal: async () => ({ ok: true }),
        canvasRemoveLocal: () => true,
        teamAdd: (canvas) => { teams.set(canvas, { settings: { rules: [], dispatch: '', profiles: {} } }); return { ok: true, id: canvas } },
        teamUnbind: (id) => teams.delete(id),
        blueprintAttribution: entry => entry.id === 'bp-b7' || entry.id === 'bp-undo' ? { threadId: 'br-100', reviewer: 'CoordSeat' } : undefined,
      }
      const exec = new StaffingExecutor(deps)

      teams.set('t-old', { settings: { canvas: 't-old', rules: [], dispatch: 'before', profiles: {} } })
      const sub = await exec.submit({
        id: 'bp-b7',
        source: 'owner-local',
        by: { session: 'b1' },
        ops: [
          { op: 'team.rules.set', params: { team: 't-old', scope: 'dispatch', value: 'route carefully' } },
        ],
      })
      expect(sub, JSON.stringify(sub)).toMatchObject({ ok: true })
      const ok = await exec.agree('bp-b7', 'owner browser P0 card c-1')
      expect(ok, JSON.stringify(ok)).toMatchObject({ ok: true })
      await exec.cardDecided('bp-b7', 't-old', true)
      expect(exec.get('bp-b7'), JSON.stringify(exec.get('bp-b7'))).toMatchObject({ state: 'done' })
      expect(historyLines).toEqual([
        { scope: 'dispatch', by: 'builder', reason: `由组队顾问蓝图 bp-b7 起草（需求 br-100，经 CoordSeat 评审），主人批准于 ${at}` },
      ])

      // Rollback case: second op fails -> undo history line also retains B7 attribution.
      historyLines.length = 0
      teams.set('t-undo', { settings: { canvas: 't-undo', rules: [{ name: 'orig', text: 'original rule' }], dispatch: 'before', profiles: {} } })
      const failExec = new StaffingExecutor({
        ...deps,
        path: join(dir, 'staffing-undo.json'),
        canvasAddLocal: async (_c, session) => session === 'session-d0000000dddd0002' ? { ok: false, error: 'boom' } : { ok: true },
      })
      const subUndo = await failExec.submit({
        id: 'bp-undo',
        source: 'owner-local',
        by: { session: 'b1' },
        ops: [
          { op: 'team.rules.set', params: { team: 't-undo', scope: 'team', value: [{ name: 'rule-1', text: 'new rule' }] } },
          { op: 'member.add', params: { team: 't-undo', session: 'session-d0000000dddd0002' } },
        ],
      })
      expect(subUndo, JSON.stringify(subUndo)).toMatchObject({ ok: true })
      await failExec.agree('bp-undo', 'owner browser P0 card c-2')
      await failExec.cardDecided('bp-undo', 't-undo', true)
      expect(historyLines.map(l => l.reason)).toEqual([
        `由组队顾问蓝图 bp-undo 起草（需求 br-100，经 CoordSeat 评审），主人批准于 ${at}`,
        '由组队顾问蓝图 bp-undo 起草（需求 br-100，经 CoordSeat 评审）失败，已恢复到之前的内容',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('#903 Slice 4: formatBlueprintCardState', () => {
  it('flags uncertain cards for reconciliation and exposes terminal timestamps & sanitized note', () => {
    const uncertain = formatBlueprintCardState({
      card: 'card-9',
      state: 'uncertain',
      at: '2026-12-08T00:00:00.000Z',
      claimedAt: '2026-12-08T00:01:00.000Z',
      finishedAt: '2026-12-08T00:02:00.000Z',
      note: 'the host stopped\nbetween the claim and its result',
    })
    expect(uncertain).toEqual({
      card: 'card-9',
      state: 'uncertain',
      at: '2026-12-08T00:00:00.000Z',
      claimedAt: '2026-12-08T00:01:00.000Z',
      finishedAt: '2026-12-08T00:02:00.000Z',
      note: 'the host stopped between the claim and its result',
      needsReconciliation: true,
    })

    const open = formatBlueprintCardState({ card: 'card-1', state: 'open', at: '2026-12-08T00:00:00.000Z' })
    expect(open).toEqual({ card: 'card-1', state: 'open', at: '2026-12-08T00:00:00.000Z', needsReconciliation: false })

    const done = formatBlueprintCardState({
      card: 'card-2', state: 'done', at: '2026-12-08T00:00:00.000Z',
      claimedAt: '2026-12-08T00:01:00.000Z', finishedAt: '2026-12-08T00:01:02.000Z', note: 'done',
    })
    expect(done).toMatchObject({ state: 'done', needsReconciliation: false, claimedAt: '2026-12-08T00:01:00.000Z', finishedAt: '2026-12-08T00:01:02.000Z', note: 'done' })
  })
})
