// @vitest-environment node
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { encodePublicKey } from '../../src/card.ts'
import { signOriginClaim, ORIGIN_CLAIM_SKEW_MS } from '../../src/origin-claim.ts'
import { acceptsGuests, cliProof, evidence, guest, owner, resultPath, safeOrigin, verifies } from '../../src/disk/links.ts'
import { digest } from '../../src/disk/outbox.ts'
import { forbidden, route, type Links } from '../../src/faces/disk-sync.ts'
import { roster } from '../../src/faces/disk.ts'

const host = 'http://127.0.0.1:58001'
const home = 'http://127.0.0.1:58002'
const team = 'host/canvas/trial'
const handle = 'beta/0123456789abcdef'
const alice = 'alpha/aaaaaaaaaaaaaaaa'
const actor = generateKeyPairSync('ed25519')
const signer = generateKeyPairSync('ed25519')
const client = generateKeyPairSync('ed25519')
const publicKey = encodePublicKey(actor.publicKey)
const key = encodePublicKey(signer.publicKey)
const homeKey = encodePublicKey(client.publicKey)
const guestPin = { origin: home, key: homeKey, members: { [handle]: publicKey } }
const action = { team, act: 'look' as const, requestId: randomUUID() }
const raw = JSON.stringify(action)
const request = (headers: Record<string, string>) => ({ headers: Object.fromEntries(Object.entries(headers)
  .map(([n, v]) => [n.toLowerCase(), v])) }) as IncomingMessage
const signed = () => request(signOriginClaim({ url: home + '/a2a/disk', method: 'POST', body: raw }, {
  caller: 'beta', callerUrl: home + '/a2a/cli/' + encodeURIComponent(handle), privateKey: actor.privateKey, unbound: false, now: Date.now(),
}))

describe('shared disk direct links', () => {
  it.each(['http://example.org', 'http://127.0.0.1:99/path', 'https://user@host', 'https://desk#foo', 'file:///demo', ''])(
    'refuses noncanonical or insecure destinations (%s)', value => expect(safeOrigin(value)).toBe(false))
  it('requires the signed CLI action and the key pinned for this exact handle', () => {
    const claim = evidence(signed())
    expect(cliProof(guestPin, handle, claim, raw)).toBe(publicKey)
    expect(() => cliProof(guestPin, handle, claim, raw + ' ')).toThrow('not-found')
    expect(() => cliProof(guestPin, handle, { ...claim, audience: host }, raw)).toThrow('not-found')
    expect(() => cliProof(guestPin, handle, { ...claim, caller: 'alpha' }, raw)).toThrow('not-found')
    expect(() => cliProof(guestPin, handle, { ...claim, time: Date.now() - ORIGIN_CLAIM_SKEW_MS - 2 }, raw)).toThrow('not-found')
    expect(() => cliProof({ ...guestPin, members: { [handle]: key } }, handle, claim, raw)).toThrow('not-found')
    expect(() => cliProof({ ...guestPin, members: { [alice]: publicKey } }, alice, claim, raw)).toThrow('not-found')
    expect(verifies(publicKey, claim, home, resultPath, raw)).toBe(false)
  })
  it('does not accept forwarding or a browser origin', () => {
    expect(forbidden(signed())).toBe(false)
    for (const name of ['Forwarded', 'X-Forwarded-For', 'Origin', 'Sec-Fetch-Site']) {
      expect(forbidden(request({ [name]: 'local' }))).toBe(true)
    }
  })
  it('removes the link on a host-side roster, home or key change, including cached actor handles', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'disk-peer-')), 'cfg')
    const set = (settings: unknown) => writeFileSync(file, JSON.stringify({ on: true, teams: { [team]: settings } }))
    const guests = { [home]: guestPin }
    set({ guests })
    expect(acceptsGuests(file)).toBe(true)
    expect(guest(file, team, home)).toEqual(guestPin)
    const who = { handle, publicKey, home, site: digest([home, homeKey, publicKey]) }
    let member = true, origin = home
    const canvas = {
      canvas: () => 'trial', members: { membersOf: () => member ? [handle] : [], seatKeyOf: () => undefined, cliHomeOf: () => origin },
      deposits: { heldKey: () => undefined, get: () => undefined },
    } as Parameters<typeof roster>[0]
    expect(roster(canvas, team, who, file)).toEqual([handle])
    expect(roster(canvas, team, { handle, publicKey }, file)).toBeUndefined()
    origin = host
    expect(roster(canvas, team, who, file)).toBeUndefined()
    origin = home
    member = false
    expect(roster(canvas, team, who, file)).toBeUndefined()
    member = true
    set({ guests: { [home]: { ...guestPin, key } } })
    expect(roster(canvas, team, who, file)).toBeUndefined()
    set({ guests, authority: { origin: host, key } })
    expect(acceptsGuests(file)).toBe(false)
    expect(() => owner(file, team)).toThrow('not-found')
    set({ authority: null })
    expect(() => owner(file, team)).toThrow('not-found')
    set({ authority: { origin: host, key } })
    expect(owner(file, team)).toEqual({ origin: host, key })
  })

  it.each(['changed', 'unrelated', 'older', 'wrong-key', 'ok'])('binds the signed reply to the recipient, challenge and action (%s)', async kind => {
    const links: Links = {
      sign: target => signOriginClaim(target, { caller: 'guest', callerUrl: home, privateKey: client.privateKey, now: Date.now(), unbound: false }),
      linkKey: () => 'fixture',
      async proof() { throw Error('outbound only') },
      async peer() { throw Error('outbound only') },
      async send(_, options) {
        const sent = JSON.parse(String(options?.body))
        expect(sent.command).toBe(raw)
        expect(sent.handle).toBe(handle)
        const answer = { ok: true, caller: handle, ...action, ...(kind === 'unrelated' && { requestId: randomUUID() }) }
        const body = JSON.stringify({ nonce: kind === 'older' ? randomUUID() : sent.nonce, answer })
        const signerKey = kind === 'wrong-key' ? client.privateKey : signer.privateKey
        const signature = signOriginClaim({ url: home + resultPath, method: 'POST', body }, {
          caller: 'host', callerUrl: host, privateKey: signerKey, now: Date.now(), unbound: false,
        })
        return new Response(kind === 'changed' ? body + ' ' : body, { headers: signature })
      },
    }
    const call = route(links, { origin: host, key }, { handle, publicKey }, action, signed(), Buffer.from(raw))
    if (kind === 'ok') expect(await call()).toEqual({ ok: true, caller: handle, ...action })
    else await expect(call()).rejects.toThrow(/disk receipt/)
  })
})
