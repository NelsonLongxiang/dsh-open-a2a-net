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


  // Each case below changes what the code does when one guard of the open-card tally is removed.
  /** A card that only raised carries no tally: `accessCount` stays undefined until the card's first repeat. */
  const lastHit = (h: any): any => (h.state() as { credentialAudit: any[] }).credentialAudit.at(-1)
  const hitsOf = (h: any): any[] => (h.state() as { credentialAudit: any[] }).credentialAudit
  const untallied = (h: any, id: string): void => {
    const card = h.decisions.get(id)
    expect(card.accessCount, `card ${id} carries no count`).toBeUndefined()
    expect(card.accesses, `card ${id} keeps no repeat access`).toBeUndefined()
    expect(card.reason, `card ${id} has no repeat line`).not.toContain('已重复')
  }

  it('an access past the 10-minute gap raises its own card and leaves the earlier cards untallied', async () => {
    const { h, C } = await host()
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      C.advance(11 * 60_000)
      h.auditCall('session-m', 'member', 'bash', fixture)
      C.advance(61 * 60_000)
      h.auditCall('session-m', 'member', 'bash', fixture)
      const cards = credCards(h)
      expect(cards).toHaveLength(3)
      expect(new Set(cards.map(card => card.id)).size).toBe(3)
      // Each access was the first of its own card: none of them is also a repeat of an older card.
      for (const card of cards) untallied(h, card.id)
      expect(hitsOf(h)).toHaveLength(3)
      for (const hit of hitsOf(h)) {
        expect(hit.card).toBeDefined()
        expect(hit.count).toBeUndefined()
        expect(hit.dedupedCard).toBeUndefined()
      }
    } finally { await h.stop() }
  })

  it.each(['在团队设置里禁用这个工具', '停掉这个会话的工单'])('a card decided「%s」takes no further count', async option => {
    const { h, C } = await host()
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      const first = credCards(h)[0]
      expect(h.decide(first.id, 'choose', option)).toMatchObject({ ok: true })
      expect(h.decisions.get(first.id).decided).toBeDefined()
      C.advance(60_000)
      h.auditCall('session-m', 'member', 'bash', fixture)
      untallied(h, first.id)
      // Block-tool leaves the key covered by the decided card: the access is recorded and nothing is raised. Stop
      // raises a new card for the same key at once; that access is the new card's first, not a repeat.
      if (option === '在团队设置里禁用这个工具') {
        expect(credCards(h)).toHaveLength(0)
        expect(lastHit(h).card).toBeUndefined()
        expect(lastHit(h).count).toBeUndefined()
      } else {
        expect(credCards(h)).toHaveLength(1)
        expect(credCards(h)[0].id).not.toBe(first.id)
        untallied(h, credCards(h)[0].id)
        expect(lastHit(h).card).toBe(credCards(h)[0].id)
        expect(lastHit(h).count).toBeUndefined()
      }
    } finally { await h.stop() }
  })

  // The key entry of a withdrawn card is swept only on a later audit call (pruneCredentialDedup), so the very next
  // access still finds it: that access must not be counted on the card that is no longer waiting.
  it('a card the owner withdrew takes no count from the next access to the same key', async () => {
    const { h } = await host()
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      const first = credCards(h)[0]
      h.decisions.ownerWithdraw(first.id, { by: 'host', at: new Date().toISOString(), reason: 'owner withdrew the question' })
      expect(h.decisions.get(first.id).withdrawn).toMatchObject({ reason: 'owner withdrew the question' })
      h.auditCall('session-m', 'member', 'bash', fixture)
      untallied(h, first.id)
      expect(lastHit(h).count).toBeUndefined()
    } finally { await h.stop() }
  })

  it('a credential card cannot be superseded through the decision proposal API', async () => {
    const { h } = await host()
    try {
      h.auditCall('session-m', 'member', 'bash', call('127.0.0.1'))
      const first = credCards(h)[0]
      // Only a router's or an observer's own card can be superseded; a credential card is the host's health reminder.
      const refused = h.decisions.propose({ source: 'observer', by: 'session-r', supersedes: first.id, at: new Date().toISOString(),
        question: 'took over the credential question', spec: { level: 'P1', options: ['知道了'], recommended: '知道了' } })
      expect(refused).toMatchObject({ ok: false, code: 'cannot-supersede' })
      expect(h.decisions.get(first.id).supersededBy).toBeUndefined()
    } finally { await h.stop() }
  })

  it('retains the tally guard when restored card metadata marks the record superseded', async () => {
    const { h } = await host()
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      const first = credCards(h)[0]
      // Synthetic persisted state exercises defensive handling independently of the proposal API.
      const book = h.decisions as { cards: any[] }
      book.cards = book.cards.map(card => card.id === first.id ? {
        ...card, supersededBy: { cardId: 'replacement-fixture', at: first.at, by: 'fixture' },
      } : card)
      h.auditCall('session-m', 'member', 'bash', fixture)
      untallied(h, first.id)
      expect(lastHit(h).count).toBeUndefined()
      expect(hitsOf(h)).toHaveLength(2)
    } finally { await h.stop() }
  })

  it('keeps conflicting audit-card references separate', async () => {
    const { h } = await host()
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      const first = credCards(h)[0]
      const state = h as unknown as {
        credentialRepeat: Map<string, { card: string; at: number }>
        credentialRemindCooldown: Map<string, { card: string; at: number }>
        credentialCardAt: Map<string, number>
      }
      const [key, entry] = [...state.credentialRepeat.entries()][0]!
      // Inject an inconsistent cache record only in this test fixture.
      state.credentialRemindCooldown.set(key, { ...entry, card: 'unrelated-fixture-card' })
      state.credentialCardAt.clear()
      h.auditCall('session-m', 'member', 'bash', fixture)
      untallied(h, first.id)
      expect(lastHit(h).count).toBeUndefined()
      expect(hitsOf(h)).toHaveLength(2)
    } finally { await h.stop() }
  })

  it('a key whose card is gone takes no count and raises no error', async () => {
    const { h } = await host()
    const warnings: string[] = []
    h.d.logger.warn = (message: string, ...args: unknown[]) => { warnings.push([message, ...args].join(' ')) }
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      // The key's entry stays (it is swept only on a later audit call) while the card itself is no longer there.
      const entry = [...(h as any).credentialRepeat.values()].at(-1)
      expect(entry).toBeDefined()
      ;(h as any).decisions.cards = []
      expect(h.decisions.get(entry.card)).toBeUndefined()
      h.auditCall('session-m', 'member', 'bash', fixture)
      expect(lastHit(h).count).toBeUndefined()
      expect(lastHit(h).card).toBeUndefined()
      expect(warnings.filter(message => message.includes('repeat tally not kept'))).toEqual([])
    } finally { await h.stop() }
  })

  it('the same call over the analysis cap twice is never tallied as a repeat of the first card', async () => {
    const { h } = await host()
    try {
      // Longer than the analysis cap: the call counts as every kind and shares a card only with the very same text.
      // Its key is the same both times, so without the cap guard the second access would be counted on the first card.
      const { ANALYSIS_CAP } = await import('../../src/superagent/host/credential-audit.ts')
      const tooLong = { command: `curl -H "Authorization: Bearer ${SECRET}" http://127.0.0.1/mcp # ${'x'.repeat(ANALYSIS_CAP)}` }
      h.auditCall('session-m', 'member', 'bash', tooLong)
      const first = credCards(h)[0]
      expect(h.auditCall('session-m', 'member', 'bash', tooLong)).toEqual(expect.arrayContaining(['authorization-header', 'credential-file']))
      untallied(h, first.id)
      // The second access is inside the reminder cooldown, so it raises nothing and names the first card as the
      // card it was silenced by; it is recorded, but not as a count on that card.
      expect(credCards(h)).toHaveLength(1)
      expect(lastHit(h).card).toBeUndefined()
      expect(lastHit(h).dedupedCard).toBe(first.id)
      expect(lastHit(h).count).toBeUndefined()
      expect(hitsOf(h)).toHaveLength(2)
      expect(hitsOf(h)[0].card).toBe(first.id)
    } finally { await h.stop() }
  })

  // The normal lifecycle keeps both indexes aligned; the defensive guard also checks inconsistent records.
  it('for one key the reminder cooldown and the repeat entry always name the same card', async () => {
    const { h, C } = await host()
    const internals = h as unknown as {
      credentialRepeat: Map<string, { card: string }>
      credentialRemindCooldown: Map<string, { card: string }>
    }
    /** How many keys have both entries, after checking that each of them names one card in both. */
    const agree = (): number => {
      let named = 0
      for (const [key, entry] of internals.credentialRemindCooldown) {
        const repeat = internals.credentialRepeat.get(key)
        if (repeat === undefined) continue
        named++
        expect(repeat.card, 'cooldown and repeat entry name one card').toBe(entry.card)
      }
      return named
    }
    try {
      const fixture = call('127.0.0.1')
      h.auditCall('session-m', 'member', 'bash', fixture)
      expect(agree()).toBeGreaterThan(0)
      // An access of another key inside its own reminder cooldown raises nothing.
      h.auditCall('session-m', 'member', 'bash', call('example.org'))
      expect(agree()).toBeGreaterThan(0)
      // The gap passes: the same key raises a second card, which both entries take at once.
      C.advance(11 * 60_000)
      h.auditCall('session-m', 'member', 'bash', fixture)
      expect(credCards(h)).toHaveLength(2)
      expect(agree()).toBeGreaterThan(0)
      // The owner decides the first card: its key's entries still name the second card.
      expect(h.decide(credCards(h)[0].id, 'choose', '知道了')).toMatchObject({ ok: true })
      C.advance(60_000)
      h.auditCall('session-m', 'member', 'bash', fixture)
      expect(agree()).toBeGreaterThan(0)
      expect(credCards(h)).toHaveLength(1)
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
