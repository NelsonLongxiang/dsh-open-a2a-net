// @vitest-environment node
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { diskHandler } from '../../src/faces/disk.ts'
import { terminalHandler } from '../../src/faces/terminal.ts'
import { uri } from '../../src/disk/address.ts'
import { workspaceNotice } from '../../src/terminal/workspace.ts'
import type { OriginClaimVerdict } from '../../src/origin-claim.ts'

const team = 'test/canvas/one'
const member = 'alice/' + '1'.repeat(16)
const piece = 'first'
const version = 'ac'.repeat(33)
const root = uri(team, { member, piece }, version)
const audience = 'https://hand.example.test'
const address = 'a2a://' + encodeURIComponent(team) + '/terminal/' + randomUUID()
const auth = {
  key: () => true,
  deposited: () => true,
  async verifyOriginClaim() {
    // The existing signed wire test covers admission. These cases inspect only the resulting projections.
    return { ok: true, cli: true, caller: member, card: { publicKey: 'fixture' }, bound: true, bodyBound: true } as OriginClaimVerdict
  },
}

async function post(handler: ReturnType<typeof terminalHandler>, input: object, aud = audience) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const where = server.address()
    if (!where || typeof where === 'string') throw Error()
    const response = await fetch('http://127.0.0.1:' + where.port + '/', {
      method: 'POST',
      headers: { 'x-a2a-caller-aud': aud, 'x-a2a-caller-sig3': 'fixture', 'x-a2a-caller-url': audience, connection: 'close' },
      body: JSON.stringify(input),
    })
    expect(response.headers.get('cache-control')).toBe('no-store')
    return { code: response.status, value: await response.json() as Record<string, unknown> }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

describe('tool projections stay at the local boundary', () => {
  it('resolves an omitted folder only after verifying the original disk start', async () => {
    const input = { act: 'start', team, requestId: randomUUID(), work: '1'.repeat(32) }
    const request = vi.fn(async () => ({ ok: true as const, address, running: true, diskNotice: workspaceNotice }))
    const verifyOriginClaim = vi.fn(auth.verifyOriginClaim)
    const handler = terminalHandler({ ...auth, verifyOriginClaim }, { request })
    expect((await post(handler, input)).code).toBe(200)
    expect(verifyOriginClaim).toHaveBeenCalledWith(expect.anything(), { cli: true, rawBody: Buffer.from(JSON.stringify(input)) })
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ handle: member }), { ...input, folder: '.' })
    expect((await post(handler, { ...input, folder: '' })).code).toBe(400)
    expect((await post(handler, { ...input, work: undefined })).code).toBe(400)
    expect(request).toHaveBeenCalledOnce()
  })

  it('uses the verified audience, never the inbound socket address, only for a live disk start', async () => {
    const result = { ok: true as const, address, running: true, diskNotice: workspaceNotice }
    const request = vi.fn(async () => result)
    const handler = terminalHandler(auth, { request })
    const input = { act: 'start', team, requestId: randomUUID(), folder: '.', work: '1'.repeat(32) }
    const started = await post(handler, input)
    expect(started).toEqual({ code: 200, value: { ...result, handoff: { address, host: audience } } })
    expect(request).toHaveBeenCalledOnce()
    expect(result).not.toHaveProperty('handoff')
    expect((await post(handler, input, audience + '/?token=private')).value).not.toHaveProperty('handoff')
    expect((await post(handler, { ...input, work: undefined })).value).not.toHaveProperty('handoff')
    expect((await post(handler, { act: 'read', address, requestId: randomUUID() })).value).toEqual(result)
  })

  it('keeps the local and paired folder shapes equal and never changes a signed reply in place', async () => {
    const requestId = randomUUID()
    const input = { act: 'look' as const, team, at: root, requestId }
    const original = Object.freeze({
      ...input, ok: true as const, caller: member, kind: 'folder', version, member, piece, entries: ['a #@.md', '内层/'],
    })
    const request = vi.fn(async () => original)
    const local = await post(diskHandler(auth, { request }), input)
    const forward = vi.fn(async () => original)
    const remote = await post(diskHandler(auth, { request }, forward), input)
    expect(local.code).toBe(200)
    expect(remote).toEqual(local)
    expect(request).toHaveBeenCalledOnce()
    expect(forward).toHaveBeenCalledOnce()
    expect(original).not.toHaveProperty('items')
    expect(local.value.entries).toEqual(original.entries)
    expect(local.value.items).toEqual([
      { name: 'a #@.md', kind: 'file', at: uri(team, { member, piece }, version, 'a #@.md') },
      { name: '内层', kind: 'folder', at: uri(team, { member, piece }, version, '内层') },
    ])
    const other = { ...input, requestId: randomUUID() }
    expect((await post(diskHandler(auth, { request }), other)).value).not.toHaveProperty('items')
  })

  it('adds no success hint or tool call when admission fails', async () => {
    const refusal = { ok: false as const, code: 'not-found' as const, next: 'unknown' }
    const request = vi.fn(async () => refusal)
    for (const [handler, input] of [
      [terminalHandler({ ...auth, key: () => false }, { request }), { act: 'start', team }],
      [diskHandler({ ...auth, key: () => false }, { request }), { act: 'look', team }],
    ] as const) {
      const value = (await post(handler, { ...input, requestId: randomUUID() })).value
      expect(value.ok).toBe(false)
      for (const field of ['items', 'handoff', 'hint']) expect(value).not.toHaveProperty(field)
    }
    expect(request).not.toHaveBeenCalled()
  })
})
