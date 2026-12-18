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

  it('counts all accesses already correlated to an open card, then retains the tally after acknowledgment', async () => {
    const { h, C } = await host()
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      const first = credCards(h)[0]
      for (let i = 0; i < 6; i++) {
        C.advance(1000)
        h.auditCall('session-m', 'member', 'bash', fixture)
      }
      expect(credCards(h)).toHaveLength(1)
      expect(credCards(h)[0]).toMatchObject({ id: first.id, accessCount: 7 })
      expect(credCards(h)[0].accesses).toHaveLength(6)
      const audit = (h.state() as { credentialAudit: any[] }).credentialAudit
      expect(audit).toHaveLength(7)
      expect(audit.slice(1).map(hit => hit.count)).toEqual([2, 3, 4, 5, 6, 7])
      expect(credCards(h)[0].reason.match(/已重复/g)).toHaveLength(1)
      expect(credCards(h)[0].reason).not.toContain(SECRET)
      expect(h.decide(first.id, 'choose', '知道了')).toMatchObject({ ok: true })
      C.advance(11 * 60_000)
      h.auditCall('session-m', 'member', 'bash', fixture)
      expect(credCards(h)).toHaveLength(0)
      const latest = (h.state() as { credentialAudit: any[] }).credentialAudit.at(-1)
      expect(latest).toMatchObject({ dedupedCard: first.id, count: 8 })
    } finally { await h.stop() }
  })
})

describe('#1296 a「知道了」covers what its card showed, no more', () => {
  const auth = `-H "Authorization: Bearer ${SECRET}"`
  /** Raises on the first call, decides「知道了」, waits past the 10-minute gap, then makes the second call. */
  async function after(first: Record<string, unknown>, second: Record<string, unknown>, tool = 'bash'): Promise<number> {
    const { h, C } = await host()
    h.auditCall('session-m', 'member', tool, first)
    expect(h.decide(credCards(h)[0].id, 'choose', '知道了')).toMatchObject({ ok: true })
    C.advance(11 * 60_000)
    h.auditCall('session-m', 'member', tool, second)
    const raised = credCards(h).length
    await h.stop()
    return raised
  }

  it('another request to the same host raises its own card', async () => {
    const health = { command: `curl ${auth} https://api.example.com/health` }
    for (const command of [
      `curl ${auth} https://api.example.com/v1/items?all=1`,
      `curl -X DELETE ${auth} https://api.example.com/health`,
      `curl ${auth} https://api.example.com/health && curl ${auth} https://api.example.com/v1/items`,
    ]) expect(await after(health, { command }), command).toBe(1)
  })

  it('a request whose address is not written out raises when anything in the call changes', async () => {
    expect(await after({ command: `curl ${auth} "$BASE/health"` }, { command: `curl ${auth} "$BASE/v1/items"` })).toBe(1)
  })

  it('a call that names a protected file and also sends a header is not merged by the file alone', async () => {
    const run = (host: string): { command: string } => ({ command: `cat ~/.dsh/a2a/cli.json; curl ${auth} https://${host}/x` })
    expect(await after(run('one.example.com'), run('two.example.com'))).toBe(1)
  })

  it('two long calls that differ only at the end are two calls', async () => {
    const run = (end: string): { command: string } => ({ command: `curl ${auth} https://api.example.com/q?pad=${'p'.repeat(600)}${end}` })
    expect(await after(run('one'), run('two'))).toBe(1)
  })

  it('the very same call still merges, whatever its description says', async () => {
    const command = `curl ${auth} https://api.example.com/health`
    expect(await after({ command, description: 'check' }, { command, description: 'check again' })).toBe(0)
    const code = `await fetch('https://api.example.com/health', { headers: { Authorization: 'Bearer ${SECRET}' } })`
    expect(await after({ code }, { code }, 'run_code')).toBe(0)
  })

  it('the card carries one tally line however often it is merged', async () => {
    const { h, C } = await host()
    const same = { command: `curl ${auth} https://api.example.com/health` }
    h.auditCall('session-m', 'member', 'bash', same)
    const id = credCards(h)[0].id
    h.decide(id, 'choose', '知道了')
    for (let i = 0; i < 3; i++) { C.advance(11 * 60_000); h.auditCall('session-m', 'member', 'bash', same) }
    const reason = String((h as unknown as { decisions: { get(id: string): { reason?: string } } }).decisions.get(id).reason)
    expect(reason.match(/已重复/g)).toHaveLength(1)
    expect(reason).toContain('已重复 3 次')
    await h.stop()
  })
})
