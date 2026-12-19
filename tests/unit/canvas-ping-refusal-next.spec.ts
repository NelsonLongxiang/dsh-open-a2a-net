// @vitest-environment node
/** #282 S1 R6: the four refusals of /a2a/canvas-changed carry a code and one fixed next step; status and error unchanged. */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { canvasPingRefusalNext, registerCanvasNotify, type CanvasNotifyDeps, type CanvasPingRefusalCode } from '../../src/faces/canvas-notify.ts'

const PEER = 'http://peer.test'
const CODES: readonly CanvasPingRefusalCode[] = ['canvas-ping-method', 'canvas-ping-peer', 'untrusted-origin', 'canvas-ping-closing']

function mount(claim: { ok: boolean; reason?: string } = { ok: true }) {
  let handler: ((req: unknown, res: unknown) => void) | undefined
  const disposers: Array<() => void> = []
  const fetched: string[] = []
  registerCanvasNotify({ register: (row: { handler: (req: unknown, res: unknown) => void }) => { handler = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose as () => void) } },
    logger: { debug: () => {} },
    peerStore: { list: () => [PEER] },
    canvasStore: { onChange: () => () => {} },
    cardCache: new Map([[PEER, { at: Date.now(), card: { team: 'dsh' } }]]),
    originClaimHeaders: () => ({}),
    verifyOriginClaim: async () => claim,
    callerLinkedToThisHost: () => false,
    cachedCardFetch: async (url: string) => { fetched.push(url) },
    peerFetch: async () => new Response('{}'),
  } as unknown as CanvasNotifyDeps)
  const ping = (method = 'POST', caller: string | null = PEER) => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    const req = Object.assign(new EventEmitter(), { method, headers: caller === null ? {} : { 'x-a2a-caller-url': caller } })
    let status = 0
    handler!(req, { writeHead: (s: number) => { status = s }, end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) } })
    req.emit('end')
  })
  return { ping, fetched, close: () => { for (const dispose of disposers) dispose() } }
}
const refused = (code: CanvasPingRefusalCode, error: string) => ({ status: 200, body: { ok: false, code, error, next: canvasPingRefusalNext(code) } })

describe('#282 S1 R6 canvas-changed refusals', () => {
  it('each code has its own step, naming what the face asks for and no address of this host', () => {
    expect(new Set(CODES.map(canvasPingRefusalNext)).size).toBe(CODES.length)
    expect(canvasPingRefusalNext('canvas-ping-method')).toContain('with POST')
    for (const part of ['tracks', 'read a card', 'X-A2A-Caller-URL']) expect(canvasPingRefusalNext('canvas-ping-peer')).toContain(part)
    expect(canvasPingRefusalNext('untrusted-origin')).toContain('reason in the error')
    expect(canvasPingRefusalNext('canvas-ping-closing')).toContain('once this host is back')
    for (const code of CODES) expect(canvasPingRefusalNext(code)).not.toMatch(/https?:\/\/|\/Users\//)
  })

  it('wrong method and a caller this host does not track: nothing is fetched', async () => {
    const face = mount()
    expect(await face.ping('GET')).toEqual(refused('canvas-ping-method', 'POST required'))
    for (const caller of [null, 'http://other.test', `${PEER}/path`])
      expect(await face.ping('POST', caller), String(caller)).toEqual(refused('canvas-ping-peer', 'caller is not a tracked peer of this host'))
    expect(face.fetched).toEqual([])
  })

  it('a claim that does not verify keeps its reason in the error, not in the step', async () => {
    const face = mount({ ok: false, reason: 'bad signature' })
    expect(await face.ping()).toEqual(refused('untrusted-origin', 'untrusted-origin: OriginClaim verification failed (bad signature)'))
    expect(face.fetched).toEqual([])
  })

  it('a host that is closing refuses; a ping it takes carries neither code nor next', async () => {
    const open = mount()
    expect(await open.ping()).toEqual({ status: 200, body: { ok: true, refreshed: 1, deferred: 0 } })
    const closing = mount()
    closing.close()
    expect(await closing.ping()).toEqual(refused('canvas-ping-closing', 'host is shutting down'))
    expect(closing.fetched).toEqual([])
  })
})
