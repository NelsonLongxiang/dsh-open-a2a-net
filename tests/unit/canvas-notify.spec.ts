/**
 * refreshPeerCard (single owner + mirror): the mirror re-reads a peer's card
 * after a change ping or a relayed edit.
 */
import { EventEmitter } from 'node:events'
import { format } from 'node:util'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORIGIN_CLAIM_CALLER_NOT_ASCII, signOriginClaim } from '../../src/origin-claim.ts'
import { refreshPeerCard, registerCanvasNotify, CANVAS_NOTIFY_DEBOUNCE_MS, CANVAS_REFRESH_TRACK_CAP, type CanvasNotifyDeps } from '../../src/faces/canvas-notify.ts'
import type { CardCacheEntry } from '../../src/runtime.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const card = (tag: string): A2aPeerCard => ({ name: tag, team: 'dsh' }) as unknown as A2aPeerCard
const URL_A = 'http://127.0.0.1:1'

/** A single-flight cache stand-in that answers the queued results in order. */
function deps(answers: Array<A2aPeerCard | undefined>, start?: A2aPeerCard) {
  const cardCache = new Map<string, CardCacheEntry>()
  if (start !== undefined) cardCache.set(URL_A, { at: Date.now(), card: start })
  let calls = 0
  return {
    cardCache,
    calls: () => calls,
    cachedCardFetch: async (url: string) => {
      calls += 1
      const next = answers.shift()
      cardCache.set(url, { at: Date.now(), card: next })
      return next
    },
  }
}

/** Tell the face that a canvas of the host at `url` changed. */
const pings = (face: (req: any, res: any) => void) => async (url: string): Promise<{ ok: boolean; refreshed?: number; deferred?: number }> => {
  const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { 'x-a2a-caller-url': url }, destroy: () => {} })
  const answer = new Promise<string>(done => { face(req, { writeHead: () => {}, end: done }) })
  req.emit('data', Buffer.from('{}'))
  req.emit('end')
  return JSON.parse(await answer) as { ok: boolean; refreshed?: number; deferred?: number }
}

describe('refreshPeerCard', () => {
  it('a first fetch that joined a pre-change flight is followed by a fresh one', async () => {
    const d = deps([card('old'), card('new')], card('old'))
    await refreshPeerCard(d, URL_A)
    expect(d.calls()).toBe(2)
    expect(d.cardCache.get(URL_A)?.card?.name).toBe('new')
  })

  it('a miss no longer restores mid-loop — both passes run genuine refetches; keeping the old card belongs to cachedCardFetch (integration-pinned)', async () => {
    const d = deps([undefined], card('good'))
    await refreshPeerCard(d, URL_A)
    // This mock writes the miss itself; production cachedCardFetch keeps the
    // last good card through the missAt window (pinned in card-cache.spec).
    expect(d.calls()).toBe(2)
    expect(d.cardCache.get(URL_A)?.card).toBeUndefined()
  })

  it('with nothing cached, a miss stays a miss', async () => {
    const d = deps([undefined, undefined])
    await refreshPeerCard(d, URL_A)
    expect(d.cardCache.get(URL_A)?.card).toBeUndefined()
  })
})

describe('change ping recipients', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  async function harness(opts: { originClaimHeaders?: CanvasNotifyDeps['originClaimHeaders']; answer?: string; cachedCardFetch?: CanvasNotifyDeps['cachedCardFetch'] } = {}) {
    vi.useFakeTimers()
    const pinged: string[] = []
    const debug: string[] = [], warned: string[] = []
    // gh#193: pings go through the host's guarded peer fetch, never the global one.
    vi.stubGlobal('fetch', async () => { throw new Error('canvas pings must use d.peerFetch') })
    const linked = new Set([URL_A])
    const tracked = [URL_A]
    let change: () => void = () => {}
    const cardCache = new Map<string, CardCacheEntry>([[URL_A, { at: Date.now(), card: card('A') }]])
    const d = {
      ctx: { effect: (fn: () => unknown) => { fn() } },
      logger: { debug: (line: string) => { debug.push(line) }, warn: (line: string, ...args: unknown[]) => { warned.push(format(line, ...args)) } },
      peerStore: { list: () => tracked },
      canvasStore: { onChange: (fn: () => void) => { change = fn; return () => {} } },
      cardCache,
      originClaimHeaders: opts.originClaimHeaders ?? (() => ({})),
      verifyOriginClaim: async () => ({ ok: true, caller: 'A', callerUrl: URL_A, card: card('A') }),
      callerLinkedToThisHost: (_c: string, url: string) => linked.has(url),
      cachedCardFetch: opts.cachedCardFetch ?? (async () => undefined),
      peerFetch: async (url: string) => { pinged.push(url); return new Response(opts.answer ?? '{"ok":true}') },
    } as unknown as CanvasNotifyDeps
    let face!: (req: any, res: any) => void
    registerCanvasNotify({ register: (route: { handler: typeof face }) => { face = route.handler; return () => {} } } as never, d)
    const flush = async (): Promise<void> => { change(); await vi.advanceTimersByTimeAsync(CANVAS_NOTIFY_DEBOUNCE_MS + 10) }
    return { pinged, linked, tracked, flush, debug, warned, ping: pings(face) }
  }

  it('a card that cannot be read again after a change over there is a line in the log', async () => {
    const { ping, warned } = await harness({ cachedCardFetch: async () => { throw new Error('no file left') } })
    expect(await ping(URL_A)).toEqual({ ok: true, refreshed: 1, deferred: 0 })
    await vi.waitFor(() => { expect(warned).toEqual([expect.stringMatching(new RegExp(`^a2a: reading the card of ${URL_A} again failed: Error: no file left\\n +at `))]) })
  })

  it('a peer whose link the change just ended still hears about that change, once', async () => {
    const { pinged, linked, flush } = await harness()
    await flush()
    expect(pinged).toEqual([`${URL_A}/a2a/canvas-changed`])
    linked.clear() // e.g. the dissolved team was the only one naming A's handle
    await flush()
    expect(pinged).toHaveLength(2) // told once more: its next card read drops the mirror
    await flush()
    expect(pinged).toHaveLength(2) // and no longer after that
  })

  it('…but not once the operator stopped tracking it', async () => {
    const { pinged, linked, tracked, flush } = await harness()
    await flush()
    linked.clear()
    tracked.length = 0
    await flush()
    expect(pinged).toHaveLength(1)
  })

  it('#1158 review: a host team that cannot be signed fails the ping as a logged rejection, never an exception out of the timer', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const { pinged, flush, debug } = await harness({
      originClaimHeaders: target => signOriginClaim(target, { caller: '多平台部门', callerUrl: 'http://127.0.0.1:8/', privateKey, unbound: false, now: 1 }),
    })
    // Before the fix the signer threw inside the timer callback (uncaughtException: the host goes down).
    await expect(flush()).resolves.toBeUndefined()
    await vi.waitFor(() => { expect(debug.some(line => line.includes(ORIGIN_CLAIM_CALLER_NOT_ASCII))).toBe(true) })
    expect(pinged).toEqual([])
    // The notifier keeps working: the next change still tries again, and still only logs.
    await expect(flush()).resolves.toBeUndefined()
    await vi.waitFor(() => { expect(debug.filter(line => line.includes(ORIGIN_CLAIM_CALLER_NOT_ASCII))).toHaveLength(2) })
  })

  it.each([
    ['{"ok":false,"error":"busy"}', 'busy'],
    ['{"ok":false,"error":{"toString":null}}', 'HTTP 200'],
    ['{"ok":false}', 'HTTP 200'], ['null', 'HTTP 200'], ['not JSON', 'HTTP 200'],
  ])('a peer that answers %s has not taken it, and the log says so: %s', async (answer, why) => {
    const { flush, debug } = await harness({ answer })
    await flush()
    await vi.waitFor(() => { expect(debug).toEqual([`a2a: canvas-changed ping to ${URL_A} not taken: ${why}`]) })
  })

  it('#990 bounds lastRefresh at CANVAS_REFRESH_TRACK_CAP and clears it on teardown', async () => {
    vi.useFakeTimers()
    const total = CANVAS_REFRESH_TRACK_CAP + 10
    const urls = Array.from({ length: total }, (_, i) => `http://127.0.0.1:${String(20000 + i)}`)
    const cardCache = new Map<string, CardCacheEntry>(urls.map(u => [u, { at: Date.now(), card: card(u) }]))
    const disposers: Array<() => void> = []
    let handler!: (req: any, res: any) => void
    const d = {
      ctx: { effect: (fn: () => unknown) => { const out = fn(); if (typeof out === 'function') disposers.push(out as () => void) } },
      logger: { debug: () => undefined },
      peerStore: { list: () => urls },
      canvasStore: { onChange: () => () => {} },
      cardCache,
      originClaimHeaders: () => ({}),
      verifyOriginClaim: async () => ({ ok: true }),
      callerLinkedToThisHost: () => false,
      cachedCardFetch: async () => undefined,
      peerFetch: async () => new Response('{"ok":true}'),
    } as unknown as CanvasNotifyDeps
    registerCanvasNotify({ register: (route: { handler: (req: any, res: any) => void }) => { handler = route.handler; return () => {} } } as never, d)

    const ping = pings((req, res) => { handler(req, res) })

    for (const url of urls) {
      expect(await ping(url)).toEqual({ ok: true, refreshed: 1, deferred: 0 })
    }
    // Oldest peer was evicted past CANVAS_REFRESH_TRACK_CAP -> refreshes immediately; newest stays throttled.
    expect(await ping(urls[0]!)).toEqual({ ok: true, refreshed: 1, deferred: 0 })
    expect(await ping(urls[urls.length - 1]!)).toEqual({ ok: true, refreshed: 0, deferred: 1 })
    for (const dispose of disposers) dispose()
  })
})
