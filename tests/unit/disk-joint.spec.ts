// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { addressOf } from '../../src/terminal/protocol.ts'
import { diskSigner, diskTerminals } from '../../src/disk/terminal.ts'
import { digest } from '../../src/disk/outbox.ts'
import { nonce } from '../../src/disk/history.ts'
import type { PairedPeer } from '../../src/paired-peers.ts'

const home = 'https://guest.example'
const id = 'pair_123456789abcdef0'
const peer: PairedPeer = {
  id, name: 'guest', team: 'guest', publicKey: 'node-key', fingerprint: '22223333', baseUrl: home,
  pairedAt: '2026-12-31T12:00:00Z', revokedAt: null, audiences: [home], verifiedCallerUrls: [home],
}
const actor = { handle: 'beta/2222222222222222', publicKey: 'member-key', via: { home, pairId: id } }
const hosts = { lookup: () => ({ state: 'active' as const, peer }) }
const trusted = { lookupForPinnedKey: () => ({ state: 'active' as const, row: peer }) }
const team = 'desk/canvas/trial'
const address = addressOf(team, randomUUID())
const answer = { ok: true as const, work: 'h-' + nonce(), piece: 'held-' + nonce().slice(0, 15), openedFrom: '12' + '1'.repeat(64) }

describe('disk and terminal identity', () => {
  it('requires an active paired peer and its distinct client signer', () => {
    const { handle, publicKey } = actor
    expect(diskSigner({ handle, publicKey }, hosts, trusted)).toEqual({ handle, publicKey })
    expect(diskSigner(actor, hosts, trusted)).toEqual({ handle, publicKey, home, site: digest([home, peer.publicKey, publicKey]) })
    for (const changed of [
      { ...actor, site: 'caller-supplied' }, { ...actor, home }, { ...actor, publicKey: peer.publicKey },
      { ...actor, via: { home, pairId: 'other' } }, { ...actor, via: { home: home + '/path', pairId: id } },
    ]) expect(() => diskSigner(changed, hosts, trusted)).toThrow('not-found')
    expect(() => diskSigner(actor, { lookup: () => ({ state: 'revoked', peer }) }, trusted)).toThrow('not-found')
    for (const row of [{ ...peer, id: 'other' }, { ...peer, publicKey: 'rotated' }]) {
      expect(() => diskSigner(actor, hosts, { lookupForPinnedKey: () => ({ state: 'active', row }) })).toThrow('not-found')
    }
  })

  it('rechecks the current pairing before returning a private receipt', async () => {
    const link = { state: 'active' as 'active' | 'revoked', peer }
    const receipt = vi.fn(async () => { link.state = 'revoked'; return answer })
    const attach = vi.fn(async (): Promise<never> => { throw Error('unexpected attach') })
    const bridge = diskTerminals({ attachTerminal: attach, stopReceipt: receipt }, { lookup: () => link }, trusted)
    await expect(bridge.attach(team, actor, nonce())).rejects.toThrow('not-found')
    expect(attach).not.toHaveBeenCalled()
    const result = await bridge.stopReceipt(team, actor, { address, requestId: randomUUID() })
    expect(result).toMatchObject({ ok: false, code: 'not-found' })
    expect(receipt).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(result)).not.toContain(answer.work)
  })
})
