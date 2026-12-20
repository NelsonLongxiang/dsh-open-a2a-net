// @vitest-environment node
/**
 * Review of #1553 (B1): the team label shows a member's short id as `id8` does, `import-<8hex>` for an imported session
 * (#1552), so the team's resolver answers to that form too: a router names a member by what its card shows, and the owner
 * moves a seat to it. Its first eight characters still answer, as before, and name no one when two members share them.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const IMP = 'import-b2222222-bbbb-4222-8222-222222222222'
const IMP2 = 'import-b3333333-bbbb-4333-8333-333333333333'
const NORMAL = 'session-c2222222cccc2222'
const NAMES: Record<string, string> = { [IMP]: 'Member Second', [IMP2]: 'Member Fourth', [NORMAL]: 'Member Third' }
/** The label's short id, as `id8` in src/index.ts gives it. */
const id8 = (id: string): string => {
  const bare = id.replace(/^session-/, '')
  const imported = /^import-([0-9a-fA-F]+)/.exec(bare)
  return imported !== null ? `import-${imported[1]!.slice(0, 8)}` : bare.slice(0, 8)
}

function team(members: string[]): SuperagentHost {
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', ...members], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'import-short-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => NAMES[id] === undefined ? undefined : `${NAMES[id]} (${id8(id)})`,
    sessionLoaded: () => true, bootSettled: () => true, now: () => '2026-12-20T00:00:00.000Z',
  } as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  return h
}

describe('an imported member answers to the short id its label shows (review of #1553, B1)', () => {
  it('resolves it by that short id in either case, by its first eight characters and by its label, and a request accepted for it goes to it', async () => {
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const h = team([IMP, NORMAL])
    expect(id8(IMP)).toBe('import-b2222222')
    for (const name of ['import-b2222222', 'IMPORT-B2222222', 'import-b', IMP, 'Member Second (import-b2222222)']) expect(h.resolveMember(name), name).toBe(IMP)
    expect(h.resolveMember('c2222222')).toBe(NORMAL)
    const asked = h.request('做事') as { triggerId: string }
    h.pass()
    expect(routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r', member: 'import-b2222222' } as never)).toMatchObject({ ok: true })
  })

  it('tells two imported members apart by their own short ids; the first eight characters they share name neither', () => {
    const h = team([IMP, IMP2])
    expect(h.resolveMember('import-b2222222')).toBe(IMP)
    expect(h.resolveMember('import-b3333333')).toBe(IMP2)
    expect(h.resolveMember('import-b')).toBeUndefined()
  })
})
