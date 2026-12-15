import { describe, expect, it } from 'vitest'
import { cliHomeChoices, decideCliHome, type CliHomeCandidate } from '../../src/cli-home.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const handle = 'ops-cli/a1b2c3d4e5f60718'
const row = (url: string, linked = true, listed = true, offline = false): CliHomeCandidate => ({
  url, linked, card: { sessionTeams: listed ? [{ team: handle, name: 'CLI', description: '', offline }] : [] } as unknown as A2aPeerCard,
})

describe('CLI home pin at the operator link gesture', () => {
  it('pins only one linked origin, deduplicates aliases, and leaves zero/multiple homes unknown', () => {
    expect(decideCliHome(handle, undefined, [])).toEqual({ ok: true })
    expect(decideCliHome(handle, undefined, [row('https://one.test', false)])).toEqual({ ok: true })
    expect(decideCliHome(handle, undefined, [row('https://one.test'), row('https://one.test/alias')])).toEqual({ ok: true, home: 'https://one.test' })
    expect(decideCliHome(handle, undefined, [row('https://one.test'), row('https://two.test')])).toEqual({ ok: true })
  })
  it('a locally held online or offline household rejects foreign-home choices until revoked', () => {
    const candidates = [row('https://replay.test')]
    expect(decideCliHome(handle, undefined, candidates, true)).toEqual({ ok: true })
    expect(decideCliHome(handle, 'https://replay.test', candidates, true)).toMatchObject({ ok: false, error: expect.stringContaining('revoke') })
    expect(cliHomeChoices(handle, candidates, true)).toEqual({ homes: [], unreadable: 0, held: true })
    expect(decideCliHome(handle, 'https://unlisted.test', candidates, true).ok).toBe(false)
  })
  it('an unreadable linked host prevents automatic pinning, but an explicit verified choice remains available', () => {
    const candidates = [row('https://attacker.test'), { url: 'https://home.test', linked: true }]
    expect(decideCliHome(handle, undefined, candidates)).toEqual({ ok: true })
    expect(decideCliHome(handle, 'https://attacker.test/', candidates)).toEqual({ ok: true, home: 'https://attacker.test' })
    expect(decideCliHome(handle, 'https://home.test', candidates).ok).toBe(false)
  })
  it('choice projection includes only linked advertisers, counts unreadable cards, and deduplicates origins', () => {
    const candidates = [row('https://one.test'), row('https://one.test/alias'), row('https://stranger.test', false), row('https://unlisted.test', true, false), { url: 'https://dead.test', linked: true }]
    expect(cliHomeChoices(handle, candidates)).toEqual({ homes: ['https://one.test'], unreadable: 1 })
  })
  it('accepts explicit home only when its linked host lists that exact CLI handle', () => {
    const candidates = [row('https://one.test'), row('https://two.test', false), row('https://three.test', true, false)]
    expect(decideCliHome(handle, 'https://one.test', candidates)).toEqual({ ok: true, home: 'https://one.test' })
    for (const bad of ['https://two.test', 'https://three.test', 'https://one.test/path', 'http://one.test', null]) expect(decideCliHome(handle, bad, candidates).ok).toBe(false)
    expect(decideCliHome('zone/01234567', 'https://one.test', candidates).ok).toBe(false)
  })
  it('excludes offline CLI tombstones and non-HTTP(S) or credential-bearing candidate URLs from home pinning', () => {
    const legacyRow: CliHomeCandidate = {
      url: 'https://legacy.test',
      linked: true,
      card: { sessionTeams: [{ team: handle, name: 'CLI', description: '' }] } as unknown as A2aPeerCard,
    }
    // Sole offline tombstone is never offered or pinned (auto or explicit).
    const offlineOnly = [row('https://tomb.test', true, true, true)]
    expect(cliHomeChoices(handle, offlineOnly)).toEqual({ homes: [], unreadable: 0 })
    expect(decideCliHome(handle, undefined, offlineOnly)).toEqual({ ok: true })
    expect(decideCliHome(handle, 'https://tomb.test', offlineOnly).ok).toBe(false)

    // An offline tombstone on another host does not block auto-pinning the single live home.
    const mixed = [row('https://live.test', true, true, false), row('https://tomb.test', true, true, true)]
    expect(cliHomeChoices(handle, mixed)).toEqual({ homes: ['https://live.test'], unreadable: 0 })
    expect(decideCliHome(handle, undefined, mixed)).toEqual({ ok: true, home: 'https://live.test' })
    expect(decideCliHome(handle, 'https://tomb.test', mixed).ok).toBe(false)

    // Legacy cards omitting `offline` stay eligible.
    expect(decideCliHome(handle, undefined, [legacyRow])).toEqual({ ok: true, home: 'https://legacy.test' })

    // Non-HTTP(S) schemes and credential-bearing URLs never enter home choices.
    const unsafeUrls = [
      row('ws://ws.test'),
      row('ftp://ftp.test'),
      row('file:///etc/hosts'),
      row('https://user:pass@cred.test'),
      row('https://clean.test/alias'),
    ]
    expect(cliHomeChoices(handle, unsafeUrls)).toEqual({ homes: ['https://clean.test'], unreadable: 0 })
    expect(decideCliHome(handle, undefined, unsafeUrls)).toEqual({ ok: true, home: 'https://clean.test' })
  })
})
