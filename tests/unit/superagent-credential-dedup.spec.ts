// @vitest-environment node
/**
 * #1296: the credential audit merged same-key repeats onto the decided card. The key is session + tool + kinds + target
 * digest (never a token value). While the original card was decided 「知道了」, the same key inside 24 h tallies on the
 * original card (count and last time in its words) and raises no new card; a different target or a new kind raises; past
 * 24 h it raises again; and a card decided 「停掉」 never suppresses.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SECRET = 'fakeTrialValueZZZZYYYYXXXXWWWWVVVV'
const call = (host: string): { command: string } => ({ command: `curl -H "Authorization: Bearer ${SECRET}" http://${host}/mcp` })

async function host(): Promise<{ h: any; C: any }> {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  let clock = Date.parse('2026-12-09T00:00:00.000Z')
  const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-m'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-cred-dedup-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
    now: () => new Date(clock).toISOString(), sessionName: (id: string) => id } as never)
  h.saveSettings({ canvas: 'team', router: 'session-m' }, () => true)
  return { h, C: { advance: (ms: number): void => { clock += ms } } }
}

const credCards = (h: any): any[] => h.decisionCards().filter((c: any) => c.by === 'credential:session-m')

describe('#1296 same-key repeats tally on the decided card', () => {
  it('「知道了」: the same key inside 24 h tallies on the original card and raises nothing', async () => {
    const { h, C } = await host()
    expect(h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))).toEqual(['authorization-header'])
    expect(credCards(h)).toHaveLength(1)
    const first = credCards(h)[0]
    expect(h.decide(first.id, 'choose', '知道了')).toMatchObject({ ok: true })
    expect(credCards(h)).toHaveLength(0)
    C.advance(10 * 60_000)
    expect(h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))).toEqual(['authorization-header'])
    expect(credCards(h)).toHaveLength(0)
    const audit = (h.state() as { credentialAudit: any[] }).credentialAudit
    const last = audit[audit.length - 1]
    expect(last.dedupedCard).toBe(first.id)
    expect(last.count).toBe(2)
    expect(last.lastAt).toBeDefined()
    await h.stop()
  })

  it('a different target raises a new card even inside 24 h of a 「知道了」', async () => {
    const { h, C } = await host()
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    h.decide(credCards(h)[0].id, 'choose', '知道了')
    C.advance(10 * 60_000)
    h.auditCall('session-m', 'member', 'bash', call('example.org'))
    expect(credCards(h)).toHaveLength(1)
    await h.stop()
  })

  it('「停掉」suppresses nothing: the same key raises a new card at once', async () => {
    const { h } = await host()
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    h.decide(credCards(h)[0].id, 'choose', '停掉这个会话的工单')
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    expect(credCards(h)).toHaveLength(1)
    await h.stop()
  })

  it('past 24 h after 「知道了」 the same key raises again', async () => {
    const { h, C } = await host()
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    h.decide(credCards(h)[0].id, 'choose', '知道了')
    C.advance(24 * 60 * 60_000 + 60_000)
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    expect(credCards(h)).toHaveLength(1)
    await h.stop()
  })

  it('an open card still suppresses inside the 10-minute gap; a new kind raises', async () => {
    const { h } = await host()
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
    expect(credCards(h)).toHaveLength(1)
    h.auditCall('session-m', 'member', 'bash', { command: `curl -H "Authorization: Bearer ${SECRET}" http://127.0.0.1/x && cat ~/.dsh/a2a/cli.json` })
    expect(credCards(h)).toHaveLength(2)
    await h.stop()
  })
})