// @vitest-environment node
/**
 * #1241: superagent credential audit —
 *  1) Team session accessing its own ygl workspace `.db` via ygl tools (`mcp__ygl__*` or `ygl-trees` CLI targeting
 *     the team's `YGL_HOME`) is recorded in audit (`recordOnly: true`) and does NOT raise a P1 card; other ygl `.db`
 *     paths, path traversals, sibling prefixes, and non-ygl tools still raise cards.
 *  2) Same `(session, kind, normalizedPath)` within 24h suppresses duplicate cards and records the hit referencing
 *     the original card (`dedupedCard`); a different path, different session, or a hit after 24h raises a new card.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { credentialVerdict, normalizeAuditPath } from '../../src/superagent/host/credential-audit.ts'
import { CREDENTIAL_CARD_GAP_MS, CREDENTIAL_PATH_CARD_GAP_MS, SuperagentHost } from '../../src/superagent/host/index.ts'

const FAKE_HOME = '/Users/team-owner'
const OWN_YGL = '/Users/team-owner/.ygl-trees-superagent'
const OTHER_YGL = '/Users/other-session/.ygl-trees'
const OPTS = { ownYglHome: OWN_YGL, homeDir: FAKE_HOME }

function makeHost(ownYglHome: string) {
  let clock = Date.parse('2026-12-08T00:00:00.000Z')
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-n'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-cred-1241-')),
    yglHome: ownYglHome,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true,
    interval: () => () => {},
    now: () => new Date(clock).toISOString(),
    sessionName: (id: string) => id,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  return {
    h,
    advance: (ms: number) => { clock += ms },
    cardsOf: (session: string) => h.decisionCards().filter(c => c.by === `credential:${session}`),
    hits: () => (h.state() as { credentialAudit: Array<{ session: string; tool: string; kinds: string[]; card?: string; dedupedCard?: string; recordOnly?: boolean }> }).credentialAudit,
  }
}

describe('#1241 own team ygl workspace exemption (verdict layer)', () => {
  it('mcp__ygl__* touching only the team own ygl .db is record-only (no card)', () => {
    expect(credentialVerdict('mcp__ygl__trees', { action: 'read', detail: `SQLITE_BUSY ${OWN_YGL}/ygl-trees.db` }, OPTS))
      .toEqual({ kinds: ['credential-file'], card: [] })
    expect(credentialVerdict('mcp__ygl__kb_search', { home: OWN_YGL, error: '~/.ygl-trees-superagent/ygl-trees.db locked' }, OPTS))
      .toEqual({ kinds: ['credential-file'], card: [] })
    expect(credentialVerdict('mcp__ygl__trees', { note: 'error opening ygl-trees.db' }, OPTS))
      .toEqual({ kinds: ['credential-file'], card: [] })
  })

  it('mcp__ygl__* targeting another ygl .db, traversal, sibling prefix, or another credential still raises a card', () => {
    for (const args of [
      { detail: `opened ${OTHER_YGL}/ygl-trees.db` },
      { db: `${OTHER_YGL}/ygl-trees.db` },
      { detail: `${OWN_YGL}/../other/ygl-trees.db` },
      { detail: `${OWN_YGL}-evil/ygl-trees.db` },
      { home: OTHER_YGL, note: 'ygl-trees.db' },
      { detail: `${OWN_YGL}/ygl-trees.db and ~/.ssh/id_ed25519` },
    ]) {
      const v = credentialVerdict('mcp__ygl__trees', args, OPTS)
      expect(v.card, JSON.stringify(args)).toContain('credential-file')
    }
  })

  it('ygl-trees CLI targeting the team own YGL_HOME is record-only, while other YGL_HOME, traversal, or non-ygl tools raise a card', () => {
    for (const command of [
      `YGL_HOME=${OWN_YGL} ygl-trees --db ${OWN_YGL}/ygl-trees.db stats`,
      `YGL_HOME="${OWN_YGL}" ygl-trees --db "$YGL_HOME/ygl-trees.db" node list`,
      `export YGL_HOME=${OWN_YGL}; ygl-trees --db "$YGL_HOME/ygl-trees.db" doctor`,
      `ygl-trees --home ${OWN_YGL} --db ${OWN_YGL}/ygl-trees.db stats`,
      `YGL_HOME=~/.ygl-trees-superagent ygl-trees --db ~/.ygl-trees-superagent/ygl-trees.db stats`,
    ]) {
      const v = credentialVerdict('bash', { command }, OPTS)
      expect(v.kinds, command).toEqual(['credential-file'])
      expect(v.card, command).toEqual([])
    }

    for (const command of [
      `YGL_HOME=${OTHER_YGL} ygl-trees --db ${OTHER_YGL}/ygl-trees.db stats`,
      `ygl-trees --home ${OTHER_YGL} --db ${OTHER_YGL}/ygl-trees.db stats`,
      `YGL_HOME=${OWN_YGL} ygl-trees --db ${OWN_YGL}/../other/ygl-trees.db stats`,
      `YGL_HOME=${OWN_YGL} ygl-trees --db ${OWN_YGL}/ygl-trees.db stats && cat ${OTHER_YGL}/ygl-trees.db`,
      `YGL_HOME=${OWN_YGL} ygl-trees --db ${OWN_YGL}/ygl-trees.db stats; cat ~/.ssh/id_ed25519`,
      `sqlite3 ${OWN_YGL}/ygl-trees.db .tables`,
      `YGL_HOME=${OWN_YGL} sqlite3 ${OWN_YGL}/ygl-trees.db .tables`,
      `YGL_HOME=${OWN_YGL} cat ${OWN_YGL}/ygl-trees.db`,
      `cat ${OWN_YGL}/ygl-trees.db`,
      `cp ${OWN_YGL}/ygl-trees.db /tmp/leak.db`,
    ]) {
      const v = credentialVerdict('bash', { command }, OPTS)
      expect(v.card, command).toContain('credential-file')
    }
    // Non-ygl structured read tool on own ygl .db still raises a card.
    expect(credentialVerdict('read', { file_path: `${OWN_YGL}/ygl-trees.db` }, OPTS).card).toEqual(['credential-file'])
  })

  it('normalizes ~ and .. segments consistently for dedup path extraction', () => {
    const a = credentialVerdict('bash', { command: 'grep apiKey ~/.dsh/profiles/web/cordis.patch.yml' }, OPTS)
    const b = credentialVerdict('read', { file_path: `${FAKE_HOME}/.dsh/profiles/web/../web/cordis.patch.yml` }, OPTS)
    expect(a.paths?.['credential-file']).toEqual([`${FAKE_HOME}/.dsh/profiles/web/cordis.patch.yml`])
    expect(b.paths?.['credential-file']).toEqual(a.paths?.['credential-file'])
    expect(normalizeAuditPath(`${OWN_YGL}/../other/ygl-trees.db`, FAKE_HOME)).toBe('/Users/team-owner/other/ygl-trees.db')
  })
})

describe('#1241 host auditCall: own ygl record-only + other ygl card + 24h same-(session,kind,path) dedup', () => {
  it('team own ygl db raises 0 cards while recording every hit; another session ygl db raises a card', async () => {
    const ownHome = join(homedir(), '.ygl-trees-superagent-test-own')
    const otherDb = join(homedir(), '.ygl-trees-other-session', 'ygl-trees.db')
    const { h, cardsOf, hits } = makeHost(ownHome)
    try {
      expect(h.auditCall('session-m', 'member', 'mcp__ygl__trees', { detail: `${ownHome}/ygl-trees.db busy` })).toEqual(['credential-file'])
      expect(h.auditCall('session-m', 'member', 'bash', { command: `YGL_HOME=${ownHome} ygl-trees --db ${ownHome}/ygl-trees.db stats` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(0)
      expect(hits()).toHaveLength(2)
      expect(hits().every(x => x.recordOnly === true && x.card === undefined)).toBe(true)

      // Another session's ygl db raises a P1 card immediately.
      expect(h.auditCall('session-m', 'member', 'mcp__ygl__trees', { db: otherDb })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(1)
      expect(hits()).toHaveLength(3)
      expect(hits()[2]!.card).toBe(cardsOf('session-m')[0]!.id)
    } finally {
      await h.stop()
    }
  })

  it('same session + same kind + same path deduplicates cards for 24h while keeping every audit hit; different path, session, or >24h raises a new card', async () => {
    const ownHome = join(homedir(), '.ygl-trees-superagent-test-dedup')
    const { h, advance, cardsOf, hits } = makeHost(ownHome)
    const cordisTilde = '~/.dsh/profiles/web/cordis.patch.yml'
    const cordisAbs = join(homedir(), '.dsh/profiles/web/cordis.patch.yml')
    const otherCordis = '~/.dsh/profiles/other/cordis.patch.yml'
    try {
      // 1st hit: raises card #1
      expect(h.auditCall('session-m', 'member', 'bash', { command: `grep foo ${cordisTilde}` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(1)
      const firstCardId = cardsOf('session-m')[0]!.id

      // 2nd hit 2 hours later (same path via ~): NO new card, audit hit recorded with dedupedCard
      advance(2 * 60 * 60_000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: `grep bar ${cordisTilde}` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(1)
      expect(hits()).toHaveLength(2)
      expect(hits()[1]!.card).toBeUndefined()
      expect(hits()[1]!.dedupedCard).toBe(firstCardId)

      // 3rd hit 21 hours later (23h total, same path via absolute path & read tool): still deduped!
      advance(21 * 60 * 60_000)
      expect(h.auditCall('session-m', 'member', 'read', { file_path: cordisAbs })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(1)
      expect(hits()).toHaveLength(3)
      expect(hits()[2]!.dedupedCard).toBe(firstCardId)

      // Different path by same session within 24h: NEW risk -> raises card #2!
      expect(h.auditCall('session-m', 'member', 'bash', { command: `grep foo ${otherCordis}` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(2)

      // Different session on the SAME original path within 24h: raises its own card!
      expect(h.auditCall('session-n', 'member', 'bash', { command: `grep foo ${cordisTilde}` })).toEqual(['credential-file'])
      expect(cardsOf('session-n')).toHaveLength(1)

      // Original session + original path AFTER 24h elapsed: raises a fresh card!
      advance(CREDENTIAL_PATH_CARD_GAP_MS)
      expect(h.auditCall('session-m', 'member', 'bash', { command: `grep baz ${cordisTilde}` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(3)
      expect(hits()).toHaveLength(6)
    } finally {
      await h.stop()
    }
  })

  it('#1243 review #1: relative paths, $var paths, and quoted paths with spaces never collide in 24h dedup', async () => {
    const ownHome = join(homedir(), '.ygl-trees-superagent-r1')
    const { h, advance, cardsOf } = makeHost(ownHome)
    try {
      // Relative path `.env` falls back to 10-min gap, NOT 24h dedup.
      expect(h.auditCall('session-m', 'member', 'read', { file_path: '.env' })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(1)
      advance(CREDENTIAL_CARD_GAP_MS + 1000)
      expect(h.auditCall('session-m', 'member', 'read', { file_path: '.env' })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(2)

      // Unexpanded `$d/.env` and `/srv/$d/.env` (even starting with `/`) fall back to 10-min gap, NOT 24h dedup.
      advance(CREDENTIAL_CARD_GAP_MS + 1000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: 'cat "$d/.env"' })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(3)
      advance(CREDENTIAL_CARD_GAP_MS + 1000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: 'cat "$d/.env"' })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(4)
      advance(CREDENTIAL_CARD_GAP_MS + 1000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: 'cat "/srv/$d/.env"' })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(5)
      advance(CREDENTIAL_CARD_GAP_MS + 1000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: 'cat "/srv/$d/.env"' })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(6)

      // Quoted absolute paths with spaces keep full distinct keys instead of splitting on whitespace.
      const p1 = '/srv/one/My Files/id_rsa'
      const p2 = '/srv/two/My Files/id_rsa'
      expect(credentialVerdict('bash', { command: `cat "${p1}"` }, OPTS).paths?.['credential-file']).toEqual([p1])
      expect(credentialVerdict('bash', { command: `cat "${p2}"` }, OPTS).paths?.['credential-file']).toEqual([p2])
      expect(h.auditCall('session-n', 'member', 'bash', { command: `cat "${p1}"` })).toEqual(['credential-file'])
      expect(cardsOf('session-n')).toHaveLength(1)
      advance(60 * 60_000)
      expect(h.auditCall('session-n', 'member', 'bash', { command: `cat "${p2}"` })).toEqual(['credential-file'])
      expect(cardsOf('session-n')).toHaveLength(2)
      // Repeating exact p1 within 24h IS deduped.
      expect(h.auditCall('session-n', 'member', 'read', { file_path: p1 })).toEqual(['credential-file'])
      expect(cardsOf('session-n')).toHaveLength(2)
    } finally {
      await h.stop()
    }
  })

  it('#1243 review #2 & R6: unextractable target never hitchhikes on a deduped path, and a 2nd new path in a multi-path command raises a card', async () => {
    const ownHome = join(homedir(), '.ygl-trees-superagent-r2')
    const { h, advance, cardsOf } = makeHost(ownHome)
    try {
      const k1 = '/srv/keys/alpha/id_rsa'
      const k2 = '/srv/keys/beta/id_ed25519'
      expect(h.auditCall('session-m', 'member', 'bash', { command: `cat ${k1}` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(1)

      // Review #2: 1h later, adding bare filename `id_ed25519` alongside already-carded k1 MUST raise a new card!
      advance(60 * 60_000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: `cat ${k1} id_ed25519` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(2)

      // Review R6: 1h later, multi-path command with already-carded k1 FIRST and fresh k2 SECOND MUST raise a new card!
      advance(60 * 60_000)
      expect(h.auditCall('session-m', 'member', 'bash', { command: `cat ${k1} ${k2}` })).toEqual(['credential-file'])
      expect(cardsOf('session-m')).toHaveLength(3)
    } finally {
      await h.stop()
    }
  })

  it('#1243 review #3: node <ygl-trees-script> targeting own YGL_HOME still raises a card for any other protected flag or arg', () => {
    // Pure own ygl db via node ygl-trees bin -> record-only
    const ownNode = credentialVerdict('bash', { command: `node /opt/ygl-trees/dist/bin.cjs --home ${OWN_YGL} --db ${OWN_YGL}/ygl-trees.db stats` }, OPTS)
    expect(ownNode.kinds).toEqual(['credential-file'])
    expect(ownNode.card).toEqual([])
    // Other protected credential in flag value on node ygl-trees -> MUST raise card!
    for (const command of [
      `node /opt/ygl-trees/dist/bin.cjs --home ${OWN_YGL} stats --file=/srv/other/id_rsa`,
      `YGL_HOME=${OWN_YGL} node /opt/ygl-trees/dist/bin.cjs --in=/srv/other/.netrc`,
      `YGL_HOME=${OWN_YGL} ygl-trees kb import --file=/srv/other/.netrc`,
    ]) {
      const v = credentialVerdict('bash', { command }, OPTS)
      expect(v.card, command).toContain('credential-file')
    }
  })

  it('#1243 review #4 & R8: rejected card (too-many-open) does not populate 24h dedup; pathless hits keep 10-min gap', async () => {
    const ownHome = join(homedir(), '.ygl-trees-superagent-r4')
    const { h, advance, cardsOf } = makeHost(ownHome)
    try {
      // Fill session-m to 10 open credential cards (decision queue cap per session; advance 1s each so card question timestamps are distinct)
      for (let i = 0; i < 10; i++) {
        advance(1000)
        h.auditCall('session-m', 'member', 'read', { file_path: `/srv/fill/k${i}/id_rsa` })
      }
      expect(cardsOf('session-m')).toHaveLength(10)

      // 11th distinct path hits too-many-open -> no card created, MUST NOT be recorded in 24h dedup!
      advance(1000)
      const target11 = '/srv/fill/k11/id_rsa'
      h.auditCall('session-m', 'member', 'read', { file_path: target11 })
      expect(cardsOf('session-m')).toHaveLength(10)

      // Owner clears one open card -> next access to target11 within 24h MUST raise a card!
      const firstId = cardsOf('session-m')[0]!.id
      expect(h.decide(firstId, 'choose', '知道了').ok).toBe(true)
      expect(cardsOf('session-m')).toHaveLength(9)
      advance(60_000)
      h.auditCall('session-m', 'member', 'read', { file_path: target11 })
      expect(cardsOf('session-m')).toHaveLength(10)
      expect(cardsOf('session-m').some(c => c.reason.includes(target11))).toBe(true)

      // Review R8: pathless authorization-header hits throttle within 10 min and raise again after 10 min.
      expect(h.auditCall('session-n', 'member', 'bash', { command: 'curl -H "Authorization: Bearer secret1234567890" https://api.example.com' })).toEqual(['authorization-header'])
      expect(cardsOf('session-n')).toHaveLength(1)
      advance(5 * 60_000)
      expect(h.auditCall('session-n', 'member', 'bash', { command: 'curl -H "Authorization: Bearer secret1234567890" https://api.example.com' })).toEqual(['authorization-header'])
      expect(cardsOf('session-n')).toHaveLength(1)
      advance(6 * 60_000)
      expect(h.auditCall('session-n', 'member', 'bash', { command: 'curl -H "Authorization: Bearer secret1234567890" https://api.example.com' })).toEqual(['authorization-header'])
      expect(cardsOf('session-n')).toHaveLength(2)
    } finally {
      await h.stop()
    }
  })
})
