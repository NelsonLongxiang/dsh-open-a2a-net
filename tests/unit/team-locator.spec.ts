// @vitest-environment node
/** #57 read-only probe: which held card lists the team, and what the next hop is. Nothing here dials. */
import { describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { createDirectForward, ForwardBirths, type ForwardRequest } from '../../src/direct-forward.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { canonicalPeerUrl, LOCATE_HOSTS_MAX, locateTeam } from '../../src/team-locator.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const card = (over: Record<string, unknown>): A2aPeerCard => ({ name: 'n', session: 'host-x', team: 'zone-x', capabilities: {}, expiresAt: 1, publicKey: 'k', signature: 's', ...over }) as unknown as A2aPeerCard
const LINKED = 'https://linked.test:3081', LEARNED = 'https://learned.test:3081'

describe('locateTeam', () => {
  it('a linked host that lists the team (as host team, session or canvas) is the answer, and the next hop explains no candidate was selected without promising retry', () => {
    for (const [c, how] of [[card({ team: 'beta' }), 'host-team'], [card({ sessionTeams: [{ team: 'beta', title: 't' }] }), 'session'], [card({ team: 'zone-x', canvasOrg: [{ name: 'beta', team: 'zone-x/canvas/beta', members: ['a'] }] }), 'canvas']] as const) {
      const team = how === 'canvas' ? 'zone-x/canvas/beta' : 'beta'
      const out = locateTeam(team, [LINKED], [{ url: LINKED, card: c }])
      expect(out).toMatchObject({ state: 'linked', hosts: [{ url: LINKED, seenAs: how, linked: true }] })
      expect(out.next).toContain(LINKED)
      expect(out.next).toContain('linked host')
      expect(out.next).toContain('not selected as an eligible candidate')
      expect(out.next).toContain('not a member of that canvas')
      expect(out.next).not.toContain('retry')
    }
  })

  it('a team only an unlinked host claims is a lead worded as unverified, whose next hop is linking, never a dial', () => {
    const out = locateTeam('beta', [LINKED], [{ url: LINKED, card: card({ team: 'other' }) }, { url: LEARNED, card: card({ team: 'beta', session: 'learned-host' }) }])
    expect(out).toMatchObject({ state: 'unlinked-claim', hosts: [{ url: LEARNED, session: 'learned-host', seenAs: 'host-team', linked: false }] })
    expect(out.next).toContain('unverified')
    expect(out.next).toContain('not linked')
    expect(out.next).toContain('operator to link')
  })

  it('a linked host wins over an unlinked claimant of the same name, and is listed first', () => {
    const out = locateTeam('beta', [LINKED], [{ url: LEARNED, card: card({ team: 'beta' }) }, { url: LINKED, card: card({ team: 'beta' }) }])
    expect(out.state).toBe('linked')
    expect(out.hosts.map(h => h.url)).toEqual([LINKED, LEARNED])
    expect(out.next).not.toContain(LEARNED)
  })

  it('no held card lists it, a missing card, or a canvas-shaped claim for a session name: unknown, with the name check', () => {
    expect(locateTeam('beta', [LINKED], [{ url: LINKED, card: undefined }, { url: LEARNED, card: card({ team: 'gamma' }) }])).toMatchObject({ state: 'unknown', hosts: [] })
    expect(locateTeam('beta', [], []).next).toContain('a2a-net teams')
    // a foreign canvas-shaped session claim is not a session
    expect(locateTeam('other/canvas/beta', [LINKED], [{ url: LINKED, card: card({ team: 'zone-x', sessionTeams: [{ team: 'other/canvas/beta', title: 't' }] }) }]).state).toBe('unknown')
  })

  it('user info in a URL and control characters never reach the text; the list is bounded', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ url: 'https://u:p@h' + i + '.test', card: card({ team: 'beta', session: 'h\n' + i }) }))
    const out = locateTeam('beta', many.map(m => m.url), many)
    expect(out.hosts).toHaveLength(LOCATE_HOSTS_MAX)
    const text = JSON.stringify(out)
    expect(text).not.toContain('u:p@')
    expect(text).not.toMatch(/\\n/)
    // a name with a control character is cut clean in the sentence too
    expect(locateTeam('be\nta', [], []).next).not.toMatch(/\n/)
  })

  it('owner-qualified @<fp8> canvas and member targets match only cards whose signing key matches fp8 and never advise linking another owner', () => {
    const linkedKey = Buffer.from('linked-owner-key-bytes').toString('base64')
    const learnedKey = Buffer.from('learned-owner-key-bytes').toString('base64')
    const linkedFp = canvasOwnerFingerprint(linkedKey)
    const learnedFp = canvasOwnerFingerprint(learnedKey)
    const wrongFp = linkedFp === 'ffffffff' || learnedFp === 'ffffffff' ? 'eeeeeeee' : 'ffffffff'
    const cards = [
      { url: LINKED, card: card({ publicKey: linkedKey, team: 'zone-x', sessionTeams: [{ team: 'zone-x/01234567', name: 's' }], canvasOrg: [{ name: 'ops', team: 'zone-x/canvas/ops', members: ['a'] }] }) },
      { url: LEARNED, card: card({ publicKey: learnedKey, team: 'zone-y', sessionTeams: [{ team: 'zone-y/01234567', name: 's' }], canvasOrg: [{ name: 'ops', team: 'zone-y/canvas/ops', members: ['a'] }] }) },
    ]

    // Mismatched fingerprint on linked or unlinked canvas -> unknown, never blames or advises linking mismatched hosts.
    for (const [qualified, badHost] of [[`zone-x/canvas/ops@${wrongFp}`, LINKED], [`zone-y/canvas/ops@${wrongFp}`, LEARNED], [`zone-y/01234567@${wrongFp}`, LEARNED]] as const) {
      const out = locateTeam(qualified, [LINKED], cards)
      expect(out.state).toBe('unknown')
      expect(out.hosts).toEqual([])
      expect(out.next).toContain(qualified)
      expect(out.next).toContain(`owner fingerprint ${wrongFp}`)
      expect(out.next).not.toContain(badHost)
      expect(out.next).not.toContain('linked host')
      expect(out.next).not.toContain('link that host')
    }

    // Matching fingerprint succeeds for both linked canvas and unlinked canvas / member.
    expect(locateTeam(`zone-x/canvas/ops@${linkedFp}`, [LINKED], cards)).toMatchObject({ state: 'linked', hosts: [{ url: LINKED, seenAs: 'canvas', linked: true }] })
    expect(locateTeam(`zone-y/canvas/ops@${learnedFp}`, [LINKED], cards)).toMatchObject({ state: 'unlinked-claim', hosts: [{ url: LEARNED, seenAs: 'canvas', linked: false }] })
    expect(locateTeam(`zone-y/01234567@${learnedFp}`, [LINKED], cards)).toMatchObject({ state: 'unlinked-claim', hosts: [{ url: LEARNED, seenAs: 'session', linked: false }] })
  })

  it('canonicalizes peer URL spellings so linked hosts are never misclassified as unlinked and aliases deduplicate cleanly', () => {
    // Trailing slash, uppercase scheme/host, and default port all resolve to the same linked host.
    expect(canonicalPeerUrl('HTTPS://LINKED.TEST:443/')).toBe('https://linked.test')
    expect(canonicalPeerUrl('https://user:p@ss@learned.test:3081/?token=secret#frag')).toBe('https://learned.test:3081')
    expect(canonicalPeerUrl('https://host.test/mount-a/')).toBe('https://host.test/mount-a')

    const trailingLinked = locateTeam('beta', [`${LINKED}/`], [{ url: 'HTTPS://LINKED.TEST:3081', card: card({ team: 'beta' }) }])
    expect(trailingLinked).toMatchObject({ state: 'linked', hosts: [{ url: LINKED, seenAs: 'host-team', linked: true }] })
    expect(trailingLinked.next).toContain(LINKED)
    expect(trailingLinked.next).not.toContain('not linked')

    // Distinct mounted card paths do not cross-authorize each other, while trailing slash on the same mount matches.
    const mounts = locateTeam('beta', ['https://host.test/mount-a'], [
      { url: 'https://host.test/mount-a/', card: card({ team: 'beta' }) },
      { url: 'https://host.test/mount-b', card: card({ team: 'beta' }) },
    ])
    expect(mounts.state).toBe('linked')
    expect(mounts.hosts).toEqual([
      { url: 'https://host.test/mount-a', session: 'host-x', seenAs: 'host-team', linked: true },
      { url: 'https://host.test/mount-b', session: 'host-x', seenAs: 'host-team', linked: false },
    ])

    // Duplicate query/fragment/slash aliases of an unlinked referral collapse into one entry and strip secrets.
    const flooded = locateTeam('beta', [], [
      ...Array.from({ length: 8 }, (_, i) => ({
        url: `https://u:p@ss@learned.test:3081/?token=secret-${String(i)}#frag-${String(i)}`,
        card: card({ team: 'beta' }),
      })),
      { url: 'https://other.test:3081', card: card({ team: 'beta' }) },
    ])
    expect(flooded.state).toBe('unlinked-claim')
    expect(flooded.hosts.map(h => h.url)).toEqual([LEARNED, 'https://other.test:3081'])
    const serialized = JSON.stringify(flooded)
    expect(serialized).not.toContain('secret-')
    expect(serialized).not.toContain('frag-')
    expect(serialized).not.toContain('u:p@ss')
  })
})

describe('the forward error names the next hop when no linked peer is a candidate', () => {
  const request: ForwardRequest = { team: 'beta', caller: 'ops-cli/a1b2c3d4e5f60718', taskId: 'probe-1', message: 'hello', contextId: 'ctx', noWait: true, localCliProof: true, guarded: false }
  const base = () => ({ births: new ForwardBirths(), enabled: () => true, isolated: () => false, deposited: () => true, scope: async () => ({ ok: true as const }),
    candidates: async () => ({ urls: [] as string[], card: async () => undefined }), dispatch: async () => { throw new Error('must not dial') }, ledger: new TaskLedger(''), activity: () => {} })

  it('with a locator: the error carries its next hop, nothing was sent, and no dial happened', async () => {
    const out = await createDirectForward({ ...base(), locate: team => locateTeam(team, [LINKED], [{ url: LEARNED, card: card({ team: 'beta' }) }]) })(request)
    expect(out).toMatchObject({ ok: false, code: -32004, delivery: 'not-sent' })
    expect((out as { next?: string }).next).toContain(LEARNED)
    expect((out as { next?: string }).next).toContain('unverified')
  })

  it('without one (or where the failures already say why) the old wording stays, and @<fp8> is preserved into locate', async () => {
    const plain = await createDirectForward(base())(request)
    expect((plain as { next?: string }).next).toBe('no linked peer lists beta; check the name with `a2a-net teams`')
    const failed = await createDirectForward({ ...base(), candidates: async (_t, failures) => { failures.push('https://x.test: boom'); return { urls: [], card: async () => undefined } }, locate: () => ({ next: 'SHOULD NOT SHOW' }) })(request)
    expect((failed as { next?: string }).next).toBeUndefined()

    const learnedKey = Buffer.from('direct-forward-learned-key').toString('base64')
    const wrongFp = canvasOwnerFingerprint(learnedKey) === 'ffffffff' ? 'eeeeeeee' : 'ffffffff'
    const qualifiedReq: ForwardRequest = { ...request, team: `zone-y/canvas/ops@${wrongFp}`, taskId: 'probe-fp' }
    const out = await createDirectForward({
      ...base(),
      locate: team => locateTeam(team, [LINKED], [{ url: LEARNED, card: card({ publicKey: learnedKey, team: 'zone-y', canvasOrg: [{ name: 'ops', team: 'zone-y/canvas/ops', members: ['a'] }] }) }]),
    })(qualifiedReq)
    expect(out).toMatchObject({ ok: false, code: -32004, delivery: 'not-sent' })
    expect((out as { next?: string }).next).toContain(`zone-y/canvas/ops@${wrongFp}`)
    expect((out as { next?: string }).next).toContain(`owner fingerprint ${wrongFp}`)
    expect((out as { next?: string }).next).not.toContain(LEARNED)
    expect((out as { next?: string }).next).not.toContain('link that host')
  })
})