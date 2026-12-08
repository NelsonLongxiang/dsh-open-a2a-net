// @vitest-environment node
/** #903 P0 card on a real SuperagentHost: only the browser owner decides it, and an approval takes the one execution or nothing runs. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { BLUEPRINT_APPROVE, BLUEPRINT_DECLINE } from '../../src/superagent/host/blueprint-card.ts'

type Claim = { ok: true; entry: { hash: string } } | { ok: false; code: string; error: string }

async function team(opts: { claim?: Claim; approvers?: string[] } = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const claim = vi.fn((_blueprint: string, _card: string): Claim => opts.claim ?? { ok: true, entry: { hash: 'ab'.repeat(32) } })
  const release = vi.fn(), run = vi.fn(async () => {}), declined = vi.fn()
  const presets: Record<string, string> = { 'session-o': 'superagent-observer' }
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-o'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-bp-card-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf: (id: string) => presets[id], handleOf: (id: string) => `dsh/${id}`, homeUrl: () => 'http://127.0.0.1:1',
    runCli: async (args: string[], env: NodeJS.ProcessEnv) => { if (args[0] === 'init') { mkdirSync(env.A2A_CLI_HOME!, { recursive: true }); writeFileSync(join(env.A2A_CLI_HOME!, 'cli.json'), JSON.stringify({ handle: 'superagent-team/0123456789abcdef' })) } return '{}' },
    blueprintCards: { claim, release, run, declined },
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, ...(opts.approvers !== undefined ? { approvers: opts.approvers } : {}) }, () => true)).toMatchObject({ ok: true })
  h.start()
  const id = h.proposeBlueprintCard('bp-1111', '批准执行编制蓝图 bp-1111？', '差异……')!
  return { h, id, claim, release, run, declined }
}

describe('#903 P0 blueprint card on the host', () => {
  it('is a P0 card of its own source with the two options and no recommendation, and the host knows it as a blueprint card', async () => {
    const t = await team()
    expect(t.id).toBeTruthy()
    expect(t.h.decisionCards().find(c => c.id === t.id)).toMatchObject({ source: 'blueprint', by: 'bp-1111', level: 'P0', options: [BLUEPRINT_APPROVE, BLUEPRINT_DECLINE], recommended: '' })
    expect(t.h.isBlueprintCard(t.id)).toBe(true)
    expect(t.h.isBlueprintCard('d-nope')).toBe(false)
    await t.h.stop()
  })

  it('withdrawBlueprintCard takes back that one undecided blueprint card and no other: not a second card of the same blueprint, not another blueprint\'s, not a card of another source (#903 gap 2)', async () => {
    const t = await team()
    const second = t.h.proposeBlueprintCard('bp-1111', '批准执行编制蓝图 bp-1111（新评审）？', '差异……')!
    const other = t.h.proposeBlueprintCard('bp-2222', '批准执行编制蓝图 bp-2222？', '差异……')!
    const health = (t.h as unknown as { decisions: { propose: (c: Record<string, unknown>) => { ok: boolean; id: string } } }).decisions.propose({ source: 'health', by: 'check:x', question: '自检', reason: 'r', at: (t.h as unknown as { now: () => string }).now(), spec: { level: 'P2', options: ['知道了'], recommended: '知道了' } })
    expect(health.ok).toBe(true)
    const open = () => t.h.decisionCards().map(c => c.id)
    expect(open()).toEqual(expect.arrayContaining([t.id, second, other, health.id]))
    expect(t.h.withdrawBlueprintCard(t.id)).toBe(true)
    expect(open()).not.toContain(t.id)
    expect(open()).toEqual(expect.arrayContaining([second, other, health.id]))
    // already taken back, unknown, and a card of another source: nothing happens
    expect(t.h.withdrawBlueprintCard(t.id)).toBe(false)
    expect(t.h.withdrawBlueprintCard('d-nope')).toBe(false)
    expect(t.h.withdrawBlueprintCard(health.id)).toBe(false)
    expect(open()).toEqual(expect.arrayContaining([second, other, health.id]))
    await t.h.stop()
  })

  it('only the decision the browser owner\'s proof carries approves: the plain call, which any other route makes, is refused and nothing is claimed', async () => {
    const t = await team()
    expect(t.h.decide(t.id, 'choose', BLUEPRINT_APPROVE, '我批')).toMatchObject({ ok: false, code: 'not-owner' })
    expect(t.claim).not.toHaveBeenCalled()
    expect(t.run).not.toHaveBeenCalled()
    expect(t.h.decisionCards().find(c => c.id === t.id)?.decided).toBeUndefined()
    await t.h.stop()
  })

  it('a one-click approval is refused for a P0 card, and a decision with no option or with words in place of one stays open', async () => {
    const t = await team()
    expect(t.h.decide(t.id, 'approve', undefined, undefined, undefined, true)).toMatchObject({ ok: false, code: 'needs-choice' })
    expect(t.h.decide(t.id, 'choose', undefined, '同意', undefined, true)).toMatchObject({ ok: false, code: 'choice' })
    expect(t.claim).not.toHaveBeenCalled()
    expect(t.h.decisionCards().find(c => c.id === t.id)?.decided).toBeUndefined()
    await t.h.stop()
  })

  it('an approval by the browser owner takes the claim once, saves the decision, runs the blueprint once with the card and a short hash named, and a replay changes nothing', async () => {
    const t = await team()
    expect(t.h.decide(t.id, 'choose', BLUEPRINT_APPROVE, '批准', undefined, true)).toEqual({ ok: true, approved: true, claimed: true })
    expect(t.claim).toHaveBeenCalledWith('bp-1111', t.id)
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run).toHaveBeenCalledWith('bp-1111', t.id, `owner browser P0 card ${t.id} hash ${'ab'.repeat(6)}`)
    expect(t.h.decisionCards().find(c => c.id === t.id)).toBeUndefined()
    expect(t.h.decide(t.id, 'choose', BLUEPRINT_APPROVE, '再批', undefined, true)).toMatchObject({ ok: false })
    expect(t.claim).toHaveBeenCalledTimes(1)
    expect(t.run).toHaveBeenCalledTimes(1)
    await t.h.stop()
  })

  it('a claim that is refused (the blueprint changed, the card was void) runs nothing and records no decision', async () => {
    const t = await team({ claim: { ok: false, code: 'stale', error: 'the blueprint changed' } })
    expect(t.h.decide(t.id, 'choose', BLUEPRINT_APPROVE, undefined, undefined, true)).toMatchObject({ ok: false, code: 'stale', error: 'the blueprint changed' })
    expect(t.run).not.toHaveBeenCalled()
    expect(t.h.decisionCards().find(c => c.id === t.id)?.decided).toBeUndefined()
    await t.h.stop()
  })

  it('a decision that cannot be saved gives the claim back and runs nothing', async () => {
    const t = await team()
    ;(t.h as unknown as { decisions: { decide: () => never } }).decisions.decide = () => { throw new Error('disk full') }
    expect(t.h.decide(t.id, 'choose', BLUEPRINT_APPROVE, undefined, undefined, true)).toMatchObject({ ok: false, code: 'storage' })
    expect(t.release).toHaveBeenCalledWith('bp-1111', t.id)
    expect(t.run).not.toHaveBeenCalled()
    await t.h.stop()
  })

  it('declining records the decision, tells the cards so, and runs nothing', async () => {
    const t = await team()
    expect(t.h.decide(t.id, 'choose', BLUEPRINT_DECLINE, '不要', undefined, true)).toEqual({ ok: true, approved: false })
    expect(t.declined).toHaveBeenCalledWith('bp-1111', t.id)
    expect(t.claim).not.toHaveBeenCalled()
    expect(t.run).not.toHaveBeenCalled()
    await t.h.stop()
  })

  it('a host with no blueprint cards refuses an approval', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const h = new SuperagentHost({ canvasTeam: () => undefined, home: mkdtempSync(join(tmpdir(), 'sa-bp-card-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf: () => undefined, handleOf: (id: string) => id, homeUrl: () => 'http://127.0.0.1:1', runCli: async () => '{}' } as never)
    h.start()
    const id = h.proposeBlueprintCard('bp-2222', 'q？', 'r')!
    expect(h.decide(id, 'choose', BLUEPRINT_APPROVE, undefined, undefined, true)).toMatchObject({ ok: false, code: 'unavailable' })
    await h.stop()
  })

  it('no team approver, observer or router can decide it, even when named in approvers', async () => {
    const t = await team({ approvers: ['session-o', 'session-r'] })
    for (const who of ['session-o', 'session-r', 'session-m']) expect(t.h.approverDecide(who, t.id, BLUEPRINT_APPROVE, '我来批'), who).toMatchObject({ ok: false })
    expect(t.claim).not.toHaveBeenCalled()
    expect(t.run).not.toHaveBeenCalled()
    expect(t.h.decisionCards().find(c => c.id === t.id)?.decided).toBeUndefined()
    await t.h.stop()
  })
})

describe('#903 (3): taking a confirmation card back', () => {
  it('removes an undecided staffing card and leaves a card of any other source', async () => {
    const t = await team()
    const staffing = t.h.proposeStaffingCard('bp-1111', '确认？', '改动', 'P1')!
    t.h.withdrawStaffingCard(t.id)
    expect(t.h.decisionCards().map(c => c.id)).toEqual(expect.arrayContaining([t.id, staffing]))
    t.h.withdrawStaffingCard(staffing)
    expect(t.h.decisionCards().map(c => c.id)).not.toContain(staffing)
    expect(t.h.decisionCards().map(c => c.id)).toContain(t.id)
    await t.h.stop()
  })
})
