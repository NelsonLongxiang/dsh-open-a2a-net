// @vitest-environment node
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { encodePublicKey } from '../../src/card.ts'
import { signOriginClaim, ORIGIN_CLAIM_SKEW_MS } from '../../src/origin-claim.ts'
import { acceptsGuests, cliProof, evidence, guest, owner, resultPath, safeOrigin, verifies } from '../../src/disk/links.ts'
import { digest } from '../../src/disk/outbox.ts'
import { forbidden, route, syncHandler, type Links } from '../../src/faces/disk-sync.ts'
import { diskHandler, roster } from '../../src/faces/disk.ts'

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


// Keep the real body parser, member signature, file pins and handler sequence.
// The host's two verification callbacks return controlled, local fixture verdicts.
const card = (publicKey: string) => ({
  name: 'beta', team, session: 'test', capabilities: [], publicKey, signature: 'fixture', expiresAt: Date.now() + 60000,
})
function exchange(headers: IncomingMessage['headers'], body: string, remoteAddress = '::1') {
  const bytes = Buffer.from(body)
  const result = { status: 0, reply: undefined as unknown, consumed: false }
  const req = {
    headers, method: 'POST', socket: { remoteAddress }, resume() {},
    async *[Symbol.asyncIterator]() {
      result.consumed = true
      yield bytes.subarray(0, 7)
      yield bytes.subarray(7)
    },
  } as unknown as IncomingMessage
  const res = {
    writeHead(status: number) { result.status = status },
    end(raw: string) { result.reply = JSON.parse(raw) },
  } as unknown as ServerResponse
  return { req, res, result }
}

describe('signed disk entry points', () => {
  it.each(['ok', 'unbound body', 'unbound target', 'peer', 'relay', 'forwarded', 'remote', 'offline'] as const)(
    'only forwards the exact local member command (%s)', async kind => {
      const { headers } = signed()
      if (kind === 'forwarded') headers['x-forwarded-for'] = '127.0.0.1'
      const body = '  ' + raw + '\n'
      const { req, res, result } = exchange(headers, body, kind === 'remote' ? '192.0.2.5' : '127.0.0.1')
      const local = vi.fn(async () => ({ ...action, ok: true as const, caller: handle }))
      const forward = vi.fn(async () => ({ ...action, ok: true as const, caller: handle }))
      const verify = vi.fn(async () => ({
        ok: true as const, caller: handle, callerUrl: String(headers['x-a2a-caller-url']), card: card(publicKey),
        cli: kind === 'peer' ? undefined : true as const, bound: kind !== 'unbound target',
        bodyBound: kind === 'unbound body' ? undefined : true as const,
        relay: kind === 'relay' ? { grantId: 'r', relayPairId: 'p' } : undefined,
      }))
      await diskHandler({
        key: () => true, deposited: () => kind !== 'offline', verifyOriginClaim: verify,
      }, { request: local }, forward)(req, res)
      expect(local).not.toHaveBeenCalled()
      if (kind === 'ok') {
        expect(result.status).toBe(200)
        expect(verify).toHaveBeenCalledWith(req, { cli: true, rawBody: Buffer.from(body) })
        expect(forward).toHaveBeenCalledExactlyOnceWith({ handle, publicKey }, action, req, Buffer.from(body))
      } else {
        expect(result).toMatchObject({ status: 404, reply: { code: 'not-found' } })
        expect(forward).not.toHaveBeenCalled()
        if (['forwarded', 'remote', 'offline'].includes(kind)) expect(result.consumed).toBe(false)
      }
    })

  it.each(['ok', 'link', 'node pin', 'origin', 'outer body', 'member body', 'member key', 'via', 'offline', 'gone', 'unbound'] as const)(
    'checks the pinned peer and the live signed member independently (%s)', async kind => {
      const file = join(mkdtempSync(join(tmpdir(), 'disk-sync-')), 'config.json')
      writeFileSync(file, JSON.stringify({ on: true, teams: { [team]: { guests: { [home]: guestPin } } } }))
      const nonce = randomUUID()
      const packet = JSON.stringify({ nonce, handle, proof: evidence(signed()), command: kind === 'member body' ? raw + ' ' : raw })
      const headers = request(signOriginClaim({ url: host + '/a2a/disk-sync', method: 'POST', body: packet }, {
        caller: 'guest', callerUrl: home, privateKey: client.privateKey, now: Date.now(), unbound: false,
      })).headers
      headers['x-api-key'] = kind === 'link' ? 'other' : 'fixture'
      const { req, res, result } = exchange(headers, packet)
      const call = vi.fn(async () => ({ ...action, ok: true as const, caller: handle }))
      const peer = vi.fn(async () => kind === 'link' ? { ok: false as const, reason: 'absent' as const } : ({
        ok: true as const, caller: 'guest', callerUrl: kind === 'origin' ? host : home,
        card: card(kind === 'node pin' ? key : homeKey), bound: true,
        bodyBound: kind === 'outer body' ? undefined : true as const,
      }))
      const links: Links = {
        linkKey: url => url === home ? 'fixture' : undefined,
        secretEqual: (a, b) => a === b,
        peer,
        proof: async member => member !== handle || kind === 'gone' ? undefined : {
          key: kind === 'member key' ? key : publicKey, online: kind !== 'offline', origin: home,
          viaUrl: kind === 'via' ? host : home, bound: kind !== 'unbound',
        },
        sign: target => signOriginClaim(target, {
          caller: 'host', callerUrl: host, privateKey: signer.privateKey, now: Date.now(), unbound: false,
        }),
        async send() { throw Error('inbound only') },
      }
      await syncHandler(file, links, { request: call })(req, res)
      if (kind === 'ok') {
        const site = digest([home, homeKey, publicKey])
        expect(result).toMatchObject({ status: 200, reply: { nonce, answer: { ok: true, caller: handle, ...action } } })
        expect(peer).toHaveBeenCalledWith(req, Buffer.from(packet))
        expect(call).toHaveBeenCalledExactlyOnceWith({ handle, publicKey, home, site }, action, { site })
      } else {
        expect(result).toMatchObject({ status: 404, reply: { code: 'not-found' } })
        expect(call).not.toHaveBeenCalled()
        if (kind === 'link') {
          expect(peer).not.toHaveBeenCalled()
          expect(result.consumed).toBe(false)
        }
      }
    })
})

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
      linkKey: () => 'fixture', secretEqual: (a, b) => a === b,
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
