// @vitest-environment node
/**
 * #1512: under `skip` and `defer` the wake guard holds a routed wake in its queue while the host is over its memory budget,
 * where `queue` refuses it (#1502). A member the host unloaded for being idle counts as loaded and as waking then, so its
 * work waits for that wake: the team's health says it is held, with the reason, until it starts. The wake coordinator and
 * the handover wake are the real ones, wired into the host the way the plugin wires them (src/index.ts).
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WakeCoordinator, type WakeOverLimitPolicy } from '../../src/wake-guard.ts'
import { createHandoverWake } from '../../src/handover-wake.ts'

const MIB = 1024 * 1024
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }

async function seats(policy: WakeOverLimitPolicy) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const memory = { rss: 50 * MIB }
  const finish = new Map<string, () => void>()
  // One wake loads at a time, and the budget is 100 MiB.
  const coordinator = new WakeCoordinator<string>({
    config: () => ({ memoryBudgetMiB: 100, maxConcurrent: 1, overLimitPolicy: policy }), readRssBytes: () => memory.rss, readLogSizeBytes: () => 0,
    startMaterialize: id => new Promise<string>(resolve => { finish.set(id, () => { resolve(id) }) }),
  })
  // session-a was unloaded for being idle.
  const idleReleased = new Set(['session-a'])
  const wake = createHandoverWake({ enabled: id => idleReleased.has(id), joined: () => true, archived: () => false, live: () => false,
    materialize: id => coordinator.enqueue(id, 'route', 'foreground'), woken: id => { idleReleased.delete(id) }, warn: () => {} })
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-wake-held-')),
    logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
    sessionLoaded: () => true, bootSettled: () => true,
    waking: (id: string) => coordinator.hasInFlight(id),
    wakeRefused: (id: string) => idleReleased.has(id) ? wake.refused(id)?.reason : undefined,
    wakeHeld: (id: string) => idleReleased.has(id) ? coordinator.heldReason(id) : undefined,
  } as never)
  cleanupBeforeTempDirs(async () => { coordinator.dispose(); await h.stop() })
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  h.start()
  // Another seat's wake is loading when the host goes over its memory budget, and work comes for session-a.
  void coordinator.enqueue('session-x', 'route', 'foreground')
  memory.rss = 150 * MIB
  expect(wake('session-a')).toBe('started')
  expect(h.health()).toEqual([])
  finish.get('session-x')!()
  await settle()
  return { h, coordinator, wake, memory, finish }
}

describe('#1512 a held wake in the team\'s health', () => {
  it.each(['skip', 'defer'] as const)('under %s, says the wake is held, with the reason, until it starts', async policy => {
    const { h, coordinator, wake, memory, finish } = await seats(policy)
    expect(coordinator.hasInFlight('session-a')).toBe(true)
    expect(wake.refused('session-a')).toBeUndefined()
    expect(h.health()).toEqual([{ code: 'member-wake-held', session: 'session-a', detail: 'memory-budget' }])
    // A later handover finds the wake under way and waits for it.
    expect(wake('session-a')).toBe('waking')
    memory.rss = 50 * MIB
    coordinator.poke()
    expect(h.health()).toEqual([])
    finish.get('session-a')!()
    await settle()
    expect(coordinator.hasInFlight('session-a')).toBe(false)
    expect(h.health()).toEqual([])
  })

  it('under queue, the wake is refused instead and said as before (#1502)', async () => {
    const { h, coordinator } = await seats('queue')
    expect(coordinator.hasInFlight('session-a')).toBe(false)
    expect(h.health()).toEqual([{ code: 'member-wake-refused', session: 'session-a', detail: 'memory-budget' }])
  })
})
