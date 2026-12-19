/**
 * #951 S5: Multi-node seat status event stream (SSE & long-poll) on `a2a-net user serve`.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { startUserServe } from '../../cli/user-serve.mjs'
import {
  createNodeTracker,
  diffNodeSessions,
  formatSseEvent,
  parseEventsQuery,
} from '../../cli/user-serve-events.mjs'

interface UpstreamHit {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
}

async function startMockNode(
  responder: (hit: UpstreamHit, res: ServerResponse) => void,
): Promise<{ url: string; hits: UpstreamHit[]; close: () => Promise<void> }> {
  const hits: UpstreamHit[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const hit: UpstreamHit = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
    }
    hits.push(hit)
    responder(hit, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}

interface ParsedSseFrame {
  id?: string
  event?: string
  data?: Record<string, unknown>
  comment?: string
}

function parseSseFrames(raw: string): { frames: ParsedSseFrame[]; rest: string } {
  const frames: ParsedSseFrame[] = []
  const normalized = raw.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n\n')
  const rest = parts.pop() ?? ''
  for (const block of parts) {
    if (block.trim() === '') continue
    const frame: ParsedSseFrame = {}
    const dataLines: string[] = []
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        frame.comment = line.slice(1).trim()
      } else if (line.startsWith('id:')) {
        frame.id = line.slice(3).trim()
      } else if (line.startsWith('event:')) {
        frame.event = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim())
      }
    }
    if (dataLines.length > 0) {
      frame.data = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
    }
    frames.push(frame)
  }
  return { frames, rest }
}

async function collectSse(
  url: string,
  headers: Record<string, string>,
  until: (frames: ParsedSseFrame[]) => boolean,
  timeoutMs = 5_000,
): Promise<{ status: number; contentType: string | null; frames: ParsedSseFrame[]; raw: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let raw = ''
  const collected: ParsedSseFrame[] = []
  try {
    const res = await fetch(url, { headers, signal: controller.signal })
    const contentType = res.headers.get('content-type')
    if (res.status !== 200 || res.body === null) {
      return { status: res.status, contentType, frames: [], raw: await res.text() }
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      raw += chunk
      buffer += chunk
      const parsed = parseSseFrames(buffer)
      buffer = parsed.rest
      collected.push(...parsed.frames)
      if (until(collected)) {
        void reader.cancel().catch(() => {})
        controller.abort()
        break
      }
    }
    return { status: res.status, contentType, frames: collected, raw }
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') {
      return { status: 200, contentType: 'text/event-stream; charset=utf-8', frames: collected, raw }
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

describe('#951 S5 pure transition engine and query validation', () => {
  it('validates event query parameters and rejects malformed inputs fail-closed', () => {
    expect(parseEventsQuery(new URLSearchParams('mode=invalid'), null).ok).toBe(false)
    expect(parseEventsQuery(new URLSearchParams('nodes=https://evil.example'), null).ok).toBe(false)
    expect(parseEventsQuery(new URLSearchParams('node=alpha'), 'alpha').ok).toBe(false)
    expect(parseEventsQuery(new URLSearchParams('intervalMs=10'), null).ok).toBe(false)
    expect(parseEventsQuery(new URLSearchParams('queueThreshold=0'), null).ok).toBe(false)
    expect(parseEventsQuery(new URLSearchParams('stallMs=-1'), null).ok).toBe(false)
    expect(parseEventsQuery(new URLSearchParams('cursor=abc'), null).ok).toBe(false)

    const valid = parseEventsQuery(
      new URLSearchParams('mode=poll&nodes=beta,alpha&team=team-1&intervalMs=500&queueThreshold=4&stallMs=0&cursor=7&timeoutMs=1000'),
      null,
    )
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.query).toMatchObject({
        mode: 'poll',
        requestedNodes: ['alpha', 'beta'],
        team: 'team-1',
        intervalMs: 500,
        queueThreshold: 4,
        stallMs: 0,
        cursor: 7,
        timeoutMs: 1000,
      })
    }

    const fromLastEventId = parseEventsQuery(new URLSearchParams(''), null, { lastEventId: '12' })
    expect(fromLastEventId.ok && fromLastEventId.query.cursor).toBe(12)

    const frame = formatSseEvent({ seq: 5, type: 'seat.running', node: 'alpha' })
    expect(frame).toBe('id: 5\nevent: seat.running\ndata: {"seq":5,"type":"seat.running","node":"alpha"}\n\n')
  })

  it('detects seat.running, seat.idle, seat.queue-backlog/cleared, and team.stalled/resumed cleanly', () => {
    const t0 = Date.parse('2026-12-14T00:00:00Z')
    let tracker = createNodeTracker()

    // Baseline: two live joined seats in team-1 (both idle), one archived seat ignored.
    const r0 = diffNodeSessions(tracker, [
      { id: 'session-1', name: 'A', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 1 },
      { id: 'session-2', name: 'B', team: 'team-1', role: 'member', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
      { id: 'session-old', name: 'Old', team: 'team-1', role: 'member', joined: true, live: false, archived: true, status: 'idle', queued: 9 },
    ], { node: 'alpha', now: t0, queueThreshold: 3, stallMs: 10_000 })
    tracker = r0.tracker
    expect(r0.events).toEqual([])
    expect(tracker.seats.has('session-old')).toBe(false)

    // After stallMs (10s) with all joined seats still idle -> team.stalled fires ONCE.
    const r1 = diffNodeSessions(tracker, [
      { id: 'session-1', name: 'A', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 1 },
      { id: 'session-2', name: 'B', team: 'team-1', role: 'member', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
    ], { node: 'alpha', now: t0 + 10_000, queueThreshold: 3, stallMs: 10_000 })
    tracker = r1.tracker
    expect(r1.events.map(e => e.type)).toEqual(['team.stalled'])
    expect(r1.events[0]).toMatchObject({ node: 'alpha', team: 'team-1', seatCount: 2, idleCount: 2, stalledMs: 10_000 })

    // Staying idle does NOT duplicate team.stalled.
    const r2 = diffNodeSessions(tracker, [
      { id: 'session-1', name: 'A', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 1 },
      { id: 'session-2', name: 'B', team: 'team-1', role: 'member', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
    ], { node: 'alpha', now: t0 + 20_000, queueThreshold: 3, stallMs: 10_000 })
    tracker = r2.tracker
    expect(r2.events).toEqual([])

    // session-1 starts running AND hits queue backlog (queued: 4 >= 3) -> seat.running, seat.queue-backlog, team.resumed.
    const r3 = diffNodeSessions(tracker, [
      { id: 'session-1', name: 'A', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: 'running', queued: 4 },
      { id: 'session-2', name: 'B', team: 'team-1', role: 'member', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
    ], { node: 'alpha', now: t0 + 25_000, queueThreshold: 3, stallMs: 10_000 })
    tracker = r3.tracker
    expect(r3.events.map(e => e.type)).toEqual(['seat.running', 'seat.queue-backlog', 'team.resumed'])

    // Missing queued field on live seat is fail-closed (preserves backlogged=true instead of faking cleared).
    const r4 = diffNodeSessions(tracker, [
      { id: 'session-1', name: 'A', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: 'running' },
      { id: 'session-2', name: 'B', team: 'team-1', role: 'member', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
    ], { node: 'alpha', now: t0 + 26_000, queueThreshold: 3, stallMs: 10_000 })
    tracker = r4.tracker
    expect(r4.events).toEqual([])
    expect(tracker.seats.get('session-1')?.backlogged).toBe(true)

    // session-1 goes idle and queue drains to 0, while session-2 has unknown status -> seat.idle + seat.queue-cleared, NO false team.stalled.
    const r5 = diffNodeSessions(tracker, [
      { id: 'session-1', name: 'A', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
      { id: 'session-2', name: 'B', team: 'team-1', role: 'member', joined: true, live: true, archived: false },
    ], { node: 'alpha', now: t0 + 50_000, queueThreshold: 3, stallMs: 0 })
    expect(r5.events.map(e => e.type)).toEqual(['seat.idle', 'seat.queue-cleared'])
  })
})

describe('a2a-net user serve multi-node event stream (#951 S5)', () => {
  it('streams multi-node SSE transitions, heartbeats, Last-Event-ID replay, and enforces auth & redaction', async () => {
    const tokenAlpha = 'dshod_alpha_secret_token_951s5'
    const keyAlpha = 'ctrl_alpha_secret_key_951s5'
    const tokenBeta = 'dshod_beta_secret_token_951s5'

    let alphaSessions = [
      { id: 'session-a1', name: 'AlphaRouter', team: 'team-a', role: 'router', joined: true, live: true, archived: false, status: 'running', queued: 0 },
    ]
    let betaSessions = [
      { id: 'session-b1', name: 'BetaWorker', team: 'team-b', role: 'member', joined: true, live: true, archived: false, status: 'idle', queued: 1 },
    ]

    const nodeAlpha = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, count: alphaSessions.length, truncated: false, sessions: alphaSessions }))
    })
    const nodeBeta = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, count: betaSessions.length, truncated: false, sessions: betaSessions }))
    })

    const logs: string[] = []
    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-s5-sse-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      eventsMinIntervalMs: 20,
      eventsMinHeartbeatMs: 30,
      eventsHubIdleTtlMs: 10_000,
      log: line => logs.push(line),
      readBook: () => ({
        homes: {
          [nodeAlpha.url]: { name: 'alpha', token: tokenAlpha, key: keyAlpha },
          [nodeBeta.url]: { name: 'beta', token: tokenBeta },
        },
      }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()

      // Auth gate + method gate + unknown node gate before any upstream poll.
      const unauth = await fetch(`${daemon.url}/events`)
      expect(unauth.status).toBe(401)
      await unauth.body?.cancel()
      const wrongMethod = await fetch(`${daemon.url}/events`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } })
      expect(wrongMethod.status).toBe(405)
      await wrongMethod.body?.cancel()
      const unknownNode = await fetch(`${daemon.url}/events?nodes=alpha,ghost`, { headers: { Authorization: `Bearer ${bearer}` } })
      expect(unknownNode.status).toBe(404)
      await unknownNode.body?.cancel()
      expect(nodeAlpha.hits.length).toBe(0)
      expect(nodeBeta.hits.length).toBe(0)

      // Open multi-node SSE stream (`stallMs=0`, `queueThreshold=2`, fast interval & heartbeat).
      let mutated = false
      const ssePromise = collectSse(
        `${daemon.url}/events?intervalMs=25&heartbeatMs=40&queueThreshold=2&stallMs=0`,
        { Authorization: `Bearer ${bearer}` },
        (frames) => {
          if (!mutated && frames.some(f => f.event === 'snapshot')) {
            mutated = true
            // Trigger transitions across BOTH nodes:
            // alpha: session-a1 goes idle -> team-a stalls immediately (stallMs=0)
            // beta: session-b1 starts running AND hits queue backlog (queued: 3 >= 2)
            alphaSessions = [
              { id: 'session-a1', name: 'AlphaRouter', team: 'team-a', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
            ]
            betaSessions = [
              { id: 'session-b1', name: 'BetaWorker', team: 'team-b', role: 'member', joined: true, live: true, archived: false, status: 'running', queued: 3 },
            ]
          }
          const types = new Set(frames.map(f => f.event))
          return types.has('snapshot')
            && types.has('seat.idle')
            && types.has('team.stalled')
            && types.has('seat.running')
            && types.has('seat.queue-backlog')
            && frames.some(f => f.comment === 'heartbeat')
        },
      )

      const sse = await ssePromise
      expect(sse.status).toBe(200)
      expect(sse.contentType).toContain('text/event-stream')
      const snapshotFrame = sse.frames.find(f => f.event === 'snapshot')
      expect(snapshotFrame?.data?.nodes).toEqual([
        expect.objectContaining({ node: 'alpha', status: 'ok' }),
        expect.objectContaining({ node: 'beta', status: 'ok' }),
      ])
      expect(sse.frames.some(f => f.event === 'seat.idle' && f.data?.node === 'alpha')).toBe(true)
      expect(sse.frames.some(f => f.event === 'team.stalled' && f.data?.node === 'alpha' && f.data?.team === 'team-a')).toBe(true)
      expect(sse.frames.some(f => f.event === 'seat.running' && f.data?.node === 'beta')).toBe(true)
      expect(sse.frames.some(f => f.event === 'seat.queue-backlog' && f.data?.node === 'beta' && f.data?.queued === 3)).toBe(true)
      expect(sse.frames.some(f => f.comment === 'heartbeat')).toBe(true)

      // Verify upstream headers stamped caller & saved delegate credentials (never local bearer).
      expect(nodeAlpha.hits[0]?.headers['x-dsh-owner-delegate']).toBe(tokenAlpha)
      expect(nodeAlpha.hits[0]?.headers['x-api-key']).toBe(keyAlpha)
      expect(nodeAlpha.hits[0]?.headers['x-dsh-owner-caller']).toBe(`user-serve:${daemon.instance}`)
      expect(nodeAlpha.hits[0]?.headers.authorization).toBeUndefined()

      // Verify zero credential leakage in SSE stream and logs.
      const combinedText = `${sse.raw}\n${logs.join('\n')}`
      for (const secret of [bearer, tokenAlpha, keyAlpha, tokenBeta]) {
        expect(combinedText).not.toContain(secret)
      }

      // Reconnect with Last-Event-ID=1 replays subsequent buffered events (seq > 1) without snapshot reset.
      const replay = await collectSse(
        `${daemon.url}/events?intervalMs=25&heartbeatMs=40&queueThreshold=2&stallMs=0`,
        { Authorization: `Bearer ${bearer}`, 'Last-Event-ID': '1' },
        (frames) => frames.length >= 2,
      )
      expect(replay.frames.some(f => f.event === 'snapshot')).toBe(false)
      expect(replay.frames.every(f => Number(f.id) > 1)).toBe(true)
    } finally {
      await daemon.close()
      await Promise.all([nodeAlpha.close(), nodeBeta.close()])
    }
  })

  it('supports long-poll mode on /nodes/<name>/events without polling unrelated nodes', async () => {
    let alphaStatus = 'idle'
    const nodeAlpha = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        sessions: [
          { id: 'session-1', name: 'Solo', team: 'team-1', role: 'router', joined: true, live: true, archived: false, status: alphaStatus, queued: 0 },
        ],
      }))
    })
    const nodeBeta = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, count: 0, truncated: false, sessions: [] }))
    })

    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-s5-poll-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      eventsMinIntervalMs: 20,
      eventsHubIdleTtlMs: 10_000,
      readBook: () => ({
        homes: {
          [nodeAlpha.url]: { name: 'alpha', token: 'tok-alpha' },
          [nodeBeta.url]: { name: 'beta', token: 'tok-beta' },
        },
      }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      const auth = { Authorization: `Bearer ${bearer}` }

      // Initial poll (no cursor) returns baseline snapshot immediately.
      const p0Res = await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&team=team-1`, { headers: auth })
      expect(p0Res.status).toBe(200)
      const p0 = await p0Res.json() as { ok: boolean; mode: string; cursor: number; reset: boolean; snapshot: { nodes: Array<{ node: string }> }; events: unknown[] }
      expect(p0).toMatchObject({ ok: true, mode: 'poll', cursor: 0, reset: true, events: [] })
      expect(p0.snapshot.nodes.map(n => n.node)).toEqual(['alpha'])
      expect(nodeAlpha.hits[0]?.url).toBe('/__dsh_a2a/user/sessions?team=team-1')
      expect(nodeBeta.hits.length).toBe(0)

      // Long-poll with cursor=0 blocks until alpha transitions to running.
      const waitPromise = fetch(
        `${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&team=team-1&cursor=0&timeoutMs=3000`,
        { headers: auth },
      )
      setTimeout(() => { alphaStatus = 'running' }, 30)
      const p1Res = await waitPromise
      expect(p1Res.status).toBe(200)
      const p1 = await p1Res.json() as { ok: boolean; cursor: number; reset: boolean; events: Array<{ type: string; node: string; seq: number }> }
      expect(p1.reset).toBe(false)
      expect(p1.events.map(e => e.type)).toContain('seat.running')
      expect(p1.cursor).toBe(p1.events[p1.events.length - 1]!.seq)

      // Subsequent poll with no changes returns empty events after timeoutMs.
      const p2Res = await fetch(
        `${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&team=team-1&cursor=${String(p1.cursor)}&timeoutMs=40`,
        { headers: auth },
      )
      const p2 = await p2Res.json() as { ok: boolean; reset: boolean; events: unknown[] }
      expect(p2).toMatchObject({ ok: true, reset: false, events: [] })

      // Out-of-range cursor resets cleanly with a fresh snapshot.
      const p3Res = await fetch(
        `${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&team=team-1&cursor=99999&timeoutMs=40`,
        { headers: auth },
      )
      const p3 = await p3Res.json() as { ok: boolean; reset: boolean; snapshot?: unknown }
      expect(p3.ok).toBe(true)
      expect(p3.reset).toBe(true)
      expect(p3.snapshot).toBeDefined()
      expect(nodeBeta.hits.length).toBe(0)
    } finally {
      await daemon.close()
      await Promise.all([nodeAlpha.close(), nodeBeta.close()])
    }
  })

  it('stops polling a node revoked from owner-delegates.json mid-stream and reports node.error', async () => {
    let bookHasAlpha = true
    const nodeAlpha = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        sessions: [
          { id: 'session-a1', name: 'A1', team: 'team-a', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
        ],
      }))
    })

    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-s5-revoke-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      eventsMinIntervalMs: 20,
      eventsHubIdleTtlMs: 10_000,
      readBook: () => ({
        homes: bookHasAlpha ? { [nodeAlpha.url]: { name: 'alpha', token: 'tok-revoked-later' } } : {},
      }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      let hitsAtRevoke = 0
      const sse = await collectSse(
        `${daemon.url}/nodes/alpha/events?intervalMs=25&heartbeatMs=5000`,
        { Authorization: `Bearer ${bearer}` },
        (frames) => {
          if (bookHasAlpha && frames.some(f => f.event === 'snapshot')) {
            bookHasAlpha = false
            hitsAtRevoke = nodeAlpha.hits.length
          }
          return frames.some(f => f.event === 'node.error' && f.data?.code === 'unknown-node')
        },
      )
      expect(sse.frames.some(f => f.event === 'node.error' && f.data?.code === 'unknown-node')).toBe(true)
      await new Promise(r => setTimeout(r, 70))
      expect(nodeAlpha.hits.length).toBe(hitsAtRevoke)

      // #1367 review #1: after revocation, neither snapshot nor replay can read stale session metadata.
      const postSnap = await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25`, {
        headers: { Authorization: `Bearer ${bearer}` },
      })
      expect(postSnap.status).toBe(404)
      const postSnapText = await postSnap.text()
      expect(postSnapText).not.toContain('session-a1')
      expect(postSnapText).not.toContain('team-a')

      const postReplay = await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&cursor=0`, {
        headers: { Authorization: `Bearer ${bearer}` },
      })
      expect(postReplay.status).toBe(404)
      expect(await postReplay.text()).not.toContain('session-a1')
    } finally {
      await daemon.close()
      await nodeAlpha.close()
    }
  })

  it('isolates per-node redirects/errors with fixed local descriptions (never forwarding upstream bodies), recovers, and closes cleanly with active subscribers', async () => {
    const secretAlpha = 'dshod_super_secret_alpha_leak_test'
    const upstreamErrorBody = 'PRIVATE_UPSTREAM_ERROR_BODY_951S5'
    const upstreamHtmlBody = '<html>UNREGISTERED_UPSTREAM_HTML_LEAK_951S5</html>'
    let alphaMode: 'ok' | 'redirect' | 'error' | 'nonjson' = 'ok'
    let betaStatus = 'idle'

    const nodeAlpha = await startMockNode((_hit, res) => {
      if (alphaMode === 'redirect') {
        res.writeHead(302, { Location: 'https://attacker.example.invalid/steal' })
        res.end()
        return
      }
      if (alphaMode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: `boom leaked ${secretAlpha} ${upstreamErrorBody}` }))
        return
      }
      if (alphaMode === 'nonjson') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(upstreamHtmlBody)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        sessions: [
          { id: 'session-a1', name: 'A1', team: 'team-a', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
        ],
      }))
    })
    const nodeBeta = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        sessions: [
          { id: 'session-b1', name: 'B1', team: 'team-b', role: 'member', joined: true, live: true, archived: false, status: betaStatus, queued: 0 },
        ],
      }))
    })

    const logs: string[] = []
    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-s5-iso-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      eventsMinIntervalMs: 20,
      eventsHubIdleTtlMs: 10_000,
      log: line => logs.push(line),
      readBook: () => ({
        homes: {
          [nodeAlpha.url]: { name: 'alpha', token: secretAlpha },
          [nodeBeta.url]: { name: 'beta', token: 'dshod_beta_secret_iso' },
        },
      }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      let step = 0
      const sse = await collectSse(
        `${daemon.url}/events?intervalMs=25&heartbeatMs=5000`,
        { Authorization: `Bearer ${bearer}` },
        (frames) => {
          if (step === 0 && frames.some(f => f.event === 'snapshot')) {
            step = 1
            alphaMode = 'redirect'
            betaStatus = 'running'
          } else if (step === 1 && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-redirect')) {
            step = 2
            alphaMode = 'error'
          } else if (step === 2 && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-http-500')) {
            step = 3
            alphaMode = 'nonjson'
          } else if (step === 3 && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-bad-reply')) {
            step = 4
            alphaMode = 'ok'
          }
          return frames.some(f => f.event === 'seat.running' && f.data?.node === 'beta')
            && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-redirect')
            && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-http-500')
            && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-bad-reply')
            && frames.some(f => f.event === 'node.recovered' && f.data?.node === 'alpha')
        },
      )

      // Healthy beta kept streaming while alpha errored; upstream error/non-JSON bodies NEVER enter events, snapshots, or logs (#1367 review #2).
      expect(sse.frames.some(f => f.event === 'seat.running' && f.data?.node === 'beta')).toBe(true)
      const err500 = sse.frames.find(f => f.event === 'node.error' && f.data?.code === 'upstream-http-500')
      expect(err500?.data?.error).toBe('upstream node "alpha" returned HTTP 500')
      const errBadReply = sse.frames.find(f => f.event === 'node.error' && f.data?.code === 'upstream-bad-reply')
      expect(errBadReply?.data?.error).toBe('upstream node "alpha" returned a malformed response (HTTP 200)')
      const combined = `${sse.raw}\n${logs.join('\n')}`
      expect(combined).not.toContain(secretAlpha)
      expect(combined).not.toContain(bearer)
      expect(combined).not.toContain(upstreamErrorBody)
      expect(combined).not.toContain(upstreamHtmlBody)
      expect(combined).not.toContain('boom leaked')

      // Open an active SSE stream AND an active long-poll waiter, then verify daemon.close() finishes cleanly without hanging.
      const sseController = new AbortController()
      const openSse = await fetch(`${daemon.url}/events?intervalMs=100&heartbeatMs=5000`, {
        headers: { Authorization: `Bearer ${bearer}` },
        signal: sseController.signal,
      })
      expect(openSse.status).toBe(200)
      const reader = openSse.body!.getReader()
      await reader.read() // consume initial snapshot so stream is live

      const pollSnap = await (await fetch(`${daemon.url}/nodes/beta/events?mode=poll&intervalMs=100`, {
        headers: { Authorization: `Bearer ${bearer}` },
      })).json() as { cursor: number }
      const pendingLongPoll = fetch(
        `${daemon.url}/nodes/beta/events?mode=poll&intervalMs=100&cursor=${String(pollSnap.cursor)}&timeoutMs=30000`,
        { headers: { Authorization: `Bearer ${bearer}` } },
      )
      await new Promise(r => setTimeout(r, 30))

      // Also hold an idle pre-request TCP connection (mimicking undici's replacement pool socket
      // after SSE aborts). A raw TCP socket never closes on its own, so daemon.close() returning
      // and idleClosed resolving deterministically proves zero-request sockets are closed (#1458).
      const idleSocket = createConnection({ host: '127.0.0.1', port: daemon.port })
      try {
        await new Promise<void>((resolve, reject) => {
          idleSocket.once('connect', () => resolve())
          idleSocket.once('error', reject)
        })
        const idleClosed = new Promise<void>(resolve => idleSocket.once('close', () => resolve()))

        await daemon.close()
        await idleClosed
      } finally {
        idleSocket.destroy()
      }
      const closedPollRes = await pendingLongPoll
      expect(closedPollRes.status).toBe(200)
      await closedPollRes.body?.cancel()
      sseController.abort()
    } finally {
      await daemon.close().catch(() => {})
      await Promise.all([nodeAlpha.close(), nodeBeta.close()])
    }
  })

  it('invalidates cached snapshots and replay ring on upstream 403/401 denial, aggregate node removal, credential rotation, and in-flight revocation (#1367 review #1)', async () => {
    let alphaStatus: 'idle' | 'running' = 'idle'
    let alphaAuthStatus: 200 | 401 | 403 = 200
    let betaStatus: 'idle' | 'running' = 'idle'

    const nodeAlpha = await startMockNode((_hit, res) => {
      if (alphaAuthStatus !== 200) {
        res.writeHead(alphaAuthStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, code: 'owner-delegate', error: 'SECRET_UPSTREAM_DENIAL_TEXT' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        sessions: [
          { id: 'session-alpha-secret', name: 'SecretAlphaSeat', team: 'team-alpha-secret', role: 'router', joined: true, live: true, archived: false, status: alphaStatus, queued: 0 },
        ],
      }))
    })

    // Separate delayed node to test in-flight revocation TOCTOU cleanly without racing other subcases.
    let releaseSlowAlpha: (() => void) | null = null
    let slowAlphaHitResolve: (() => void) | null = null
    const slowAlpha = await startMockNode((_hit, res) => {
      slowAlphaHitResolve?.()
      slowAlphaHitResolve = null
      releaseSlowAlpha = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          count: 1,
          truncated: false,
          sessions: [
            { id: 'session-inflight-revoked', name: 'InflightSecret', team: 'team-inflight', role: 'member', joined: true, live: true, archived: false, status: 'running', queued: 0 },
          ],
        }))
      }
    })

    const nodeBeta = await startMockNode((_hit, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        sessions: [
          { id: 'session-beta-ok', name: 'BetaOk', team: 'team-beta', role: 'member', joined: true, live: true, archived: false, status: betaStatus, queued: 0 },
        ],
      }))
    })

    let bookHomes: Record<string, { name: string; token: string }> = {
      [nodeAlpha.url]: { name: 'alpha', token: 'tok-alpha-v1' },
      [nodeBeta.url]: { name: 'beta', token: 'tok-beta-v1' },
    }

    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-s5-authinv-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      eventsMinIntervalMs: 20,
      eventsHubIdleTtlMs: 10_000,
      readBook: () => ({ homes: bookHomes }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      const auth = { Authorization: `Bearer ${bearer}` }

      // A. Seed single-node hub on `alpha`, generate a buffered `seat.running` event in its replay ring.
      const s0 = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25`, { headers: auth })).json() as {
        cursor: number; snapshot: { nodes: Array<{ node: string; seats: Array<{ id: string }> }> }
      }
      expect(s0.snapshot.nodes[0]?.seats.map(s => s.id)).toEqual(['session-alpha-secret'])

      alphaStatus = 'running'
      const s1 = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&cursor=${String(s0.cursor)}&timeoutMs=5000`, { headers: auth })).json() as {
        cursor: number; events: Array<{ type: string; session?: string }>
      }
      expect(s1.events.some(e => e.type === 'seat.running' && e.session === 'session-alpha-secret')).toBe(true)

      // Upstream revokes delegate (HTTP 403): snapshot must drop stale seats/teams and replay must NOT return old alpha events.
      alphaAuthStatus = 403
      const s2 = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&cursor=${String(s1.cursor)}&timeoutMs=5000`, { headers: auth })).json() as {
        cursor: number; reset: boolean; events: Array<{ type: string; code?: string; error?: string }>; snapshot?: { nodes: Array<{ status: string; seats: unknown[]; teams: unknown[] }> }
      }
      expect(JSON.stringify(s2)).not.toContain('session-alpha-secret')
      expect(JSON.stringify(s2)).not.toContain('SecretAlphaSeat')
      expect(JSON.stringify(s2)).not.toContain('SECRET_UPSTREAM_DENIAL_TEXT')

      // Fresh snapshot AND pre-revocation replay cursor=0 / Last-Event-ID:0 must contain ZERO stale alpha metadata.
      const snapAfter403 = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25`, { headers: auth })).json() as {
        snapshot: { nodes: Array<{ node: string; status: string; error?: string; seats: unknown[]; teams: unknown[] }> }
      }
      expect(snapAfter403.snapshot.nodes).toEqual([
        expect.objectContaining({
          node: 'alpha',
          status: 'error',
          error: 'upstream node "alpha" refused authorization (HTTP 403)',
          seats: [],
          teams: [],
        }),
      ])
      expect(JSON.stringify(snapAfter403)).not.toContain('session-alpha-secret')
      expect(JSON.stringify(snapAfter403)).not.toContain('team-alpha-secret')

      const replayAfter403 = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&cursor=0&timeoutMs=50`, { headers: auth })).json() as {
        reset: boolean; events: unknown[]; snapshot?: { nodes: Array<{ seats: unknown[]; teams: unknown[] }> }
      }
      expect(replayAfter403.reset).toBe(true)
      expect(replayAfter403.events).toEqual([])
      expect(replayAfter403.snapshot?.nodes[0]?.seats).toEqual([])
      expect(JSON.stringify(replayAfter403)).not.toContain('session-alpha-secret')

      const sseAfter403 = await collectSse(
        `${daemon.url}/nodes/alpha/events?intervalMs=25&heartbeatMs=5000`,
        { ...auth, 'Last-Event-ID': '0' },
        frames => frames.some(f => f.event === 'snapshot'),
        8_000,
      )
      expect(sseAfter403.raw).not.toContain('session-alpha-secret')
      expect(sseAfter403.raw).not.toContain('SecretAlphaSeat')

      // A2. Cross-hub revocation propagation (#1367 round-2 review): a SEPARATE query hub sharing the same
      // node credential (with a long 60s poll interval so it does NOT poll on its own) must also purge cached
      // seats/teams and buffered replay events immediately when another hub observes HTTP 403.
      alphaAuthStatus = 200
      alphaStatus = 'idle'
      // Populate Hub 2 (aggregate `/events` with 60s interval) and record a real alpha transition into Hub 2's ring.
      const crossAgg0 = await (await fetch(`${daemon.url}/events?mode=poll&intervalMs=60000`, { headers: auth })).json() as {
        cursor: number; snapshot: { nodes: Array<{ node: string; status: string; seats: Array<{ id: string }> }> }
      }
      expect(crossAgg0.snapshot.nodes.find(n => n.node === 'alpha')?.status).toBe('ok')
      expect(JSON.stringify(crossAgg0)).toContain('session-alpha-secret')
      // Also populate Hub 2b (different intervalMs=60001 -> distinct hub) with a buffered ring event via short poll,
      // OR wait for Hub 1 (25ms) to populate and observe 403, verifying Hub 2 purges immediately without polling.
      await vi.waitFor(async () => {
        const h1 = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25`, { headers: auth })).json() as {
          snapshot: { nodes: Array<{ status: string }> }
        }
        expect(h1.snapshot.nodes[0]?.status).toBe('ok')
      }, { timeout: 5_000, interval: 25 })
      // Use a second distinct hub (`team=team-alpha-secret&intervalMs=60000`) to verify both aggregate and filtered hubs purge.
      const crossTeam0 = await (await fetch(`${daemon.url}/events?mode=poll&intervalMs=60000&team=team-alpha-secret`, { headers: auth })).json() as {
        cursor: number; snapshot: { nodes: Array<{ node: string; status: string; seats: Array<{ id: string }> }> }
      }
      expect(crossTeam0.snapshot.nodes.find(n => n.node === 'alpha')?.seats[0]?.id).toBe('session-alpha-secret')

      // Revoke upstream and let ONLY Hub 1 observe 403; Hub 2 & Hub 2b have 60s intervals and must purge via cross-hub propagation.
      alphaAuthStatus = 403
      await vi.waitFor(async () => {
        const h1Denied = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25`, { headers: auth })).json() as {
          snapshot: { nodes: Array<{ status: string }> }
        }
        expect(h1Denied.snapshot.nodes[0]?.status).toBe('error')
      }, { timeout: 5_000, interval: 25 })

      // Immediately read Hub 2 & Hub 2b (snapshot, old cursor=0 replay, and SSE Last-Event-ID: 0): ZERO stale alpha metadata!
      for (const qs of ['intervalMs=60000', 'intervalMs=60000&team=team-alpha-secret']) {
        const crossSnap = await (await fetch(`${daemon.url}/events?mode=poll&${qs}`, { headers: auth })).json() as {
          snapshot: { nodes: Array<{ node: string; status: string; error?: string; seats: unknown[]; teams: unknown[] }> }
        }
        expect(crossSnap.snapshot.nodes.find(n => n.node === 'alpha')).toMatchObject({
          node: 'alpha',
          status: 'error',
          error: 'upstream node "alpha" refused authorization (HTTP 403)',
          seats: [],
          teams: [],
        })
        expect(JSON.stringify(crossSnap)).not.toContain('session-alpha-secret')
        expect(JSON.stringify(crossSnap)).not.toContain('SecretAlphaSeat')
        expect(JSON.stringify(crossSnap)).not.toContain('team-alpha-secret')

        const crossReplay = await (await fetch(`${daemon.url}/events?mode=poll&${qs}&cursor=0&timeoutMs=50`, { headers: auth })).json() as {
          reset: boolean; events: Array<{ type: string; node?: string }>; snapshot?: { nodes: Array<{ node: string; seats: unknown[]; teams: unknown[] }> }
        }
        expect(crossReplay.reset).toBe(true)
        expect(crossReplay.events).toEqual([])
        expect(crossReplay.snapshot?.nodes.find(n => n.node === 'alpha')?.seats).toEqual([])
        expect(JSON.stringify(crossReplay)).not.toContain('session-alpha-secret')
        expect(JSON.stringify(crossReplay)).not.toContain('SecretAlphaSeat')
        expect(JSON.stringify(crossReplay)).not.toContain('team-alpha-secret')
      }

      const crossAggSse = await collectSse(
        `${daemon.url}/events?intervalMs=60000&heartbeatMs=5000`,
        { ...auth, 'Last-Event-ID': '0' },
        frames => frames.some(f => f.event === 'snapshot' || f.event === 'node.error'),
        8_000,
      )
      expect(crossAggSse.raw).not.toContain('session-alpha-secret')
      expect(crossAggSse.raw).not.toContain('SecretAlphaSeat')

      // B. Credential rotation in owner-delegates.json invalidates prior cached metadata immediately and waits for
      // a poll with the rotated token (never returning a transient `pending` snapshot).
      alphaAuthStatus = 200
      alphaStatus = 'idle'
      // Wait for an observable healthy poll to repopulate `alpha` before rotating credentials (#1458).
      await vi.waitFor(async () => {
        const healed = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25`, { headers: auth })).json() as {
          snapshot: { nodes: Array<{ status: string; seats: Array<{ id: string }> }> }
        }
        expect(healed.snapshot.nodes[0]?.status).toBe('ok')
      }, { timeout: 5_000, interval: 25 })
      alphaAuthStatus = 401
      bookHomes = {
        [nodeAlpha.url]: { name: 'alpha', token: 'tok-alpha-v2-rotated' },
        [nodeBeta.url]: { name: 'beta', token: 'tok-beta-v1' },
      }
      const afterRotate = await (await fetch(`${daemon.url}/nodes/alpha/events?mode=poll&intervalMs=25&cursor=0&timeoutMs=5000`, { headers: auth })).json() as {
        reset: boolean; snapshot: { nodes: Array<{ status: string; error?: string; seats: unknown[]; teams: unknown[] }> }
      }
      expect(afterRotate.reset).toBe(true)
      expect(afterRotate.snapshot.nodes[0]).toMatchObject({
        status: 'error',
        error: 'upstream node "alpha" refused authentication (HTTP 401)',
        seats: [],
        teams: [],
      })
      expect(JSON.stringify(afterRotate)).not.toContain('session-alpha-secret')

      // C. Aggregate `/events` stream removing `alpha` from owner-delegates.json purges BOTH tracker AND replay ring immediately.
      alphaAuthStatus = 200
      alphaStatus = 'idle'
      betaStatus = 'idle'
      const agg0 = await (await fetch(`${daemon.url}/events?mode=poll&intervalMs=25`, { headers: auth })).json() as {
        cursor: number; snapshot: { nodes: Array<{ node: string }> }
      }
      expect(agg0.snapshot.nodes.map(n => n.node)).toEqual(['alpha', 'beta'])
      alphaStatus = 'running'
      betaStatus = 'running'
      const agg1 = await (await fetch(`${daemon.url}/events?mode=poll&intervalMs=25&cursor=${String(agg0.cursor)}&timeoutMs=5000`, { headers: auth })).json() as {
        events: Array<{ node: string; type: string }>
      }
      expect(agg1.events.some(e => e.node === 'alpha' && e.type === 'seat.running')).toBe(true)

      // Remove `alpha` from registration book and immediately query aggregate `/events` (both snapshot and pre-removal cursor=0).
      bookHomes = {
        [nodeBeta.url]: { name: 'beta', token: 'tok-beta-v1' },
      }
      const aggAfterRemove = await (await fetch(`${daemon.url}/events?mode=poll&intervalMs=25&cursor=0&timeoutMs=100`, { headers: auth })).json() as {
        reset: boolean; events: unknown[]; snapshot: { nodes: Array<{ node: string }> }
      }
      expect(aggAfterRemove.reset).toBe(true)
      expect(aggAfterRemove.events).toEqual([])
      expect(aggAfterRemove.snapshot.nodes.map(n => n.node)).toEqual(['beta'])
      expect(JSON.stringify(aggAfterRemove)).not.toContain('session-alpha-secret')
      expect(JSON.stringify(aggAfterRemove)).not.toContain('SecretAlphaSeat')

      const aggSseAfterRemove = await collectSse(
        `${daemon.url}/events?intervalMs=25&heartbeatMs=5000`,
        { ...auth, 'Last-Event-ID': '0' },
        frames => frames.some(f => f.event === 'snapshot'),
        8_000,
      )
      expect(aggSseAfterRemove.raw).not.toContain('session-alpha-secret')
      expect(aggSseAfterRemove.raw).not.toContain('SecretAlphaSeat')

      // D. In-flight revocation TOCTOU: remove `slow` while its upstream HTTP poll is in flight; its result must be discarded.
      const slowHitPromise = new Promise<void>(r => { slowAlphaHitResolve = r })
      bookHomes = {
        [slowAlpha.url]: { name: 'slow', token: 'tok-slow' },
        [nodeBeta.url]: { name: 'beta', token: 'tok-beta-v1' },
      }
      const inflightReq = fetch(`${daemon.url}/events?mode=poll&intervalMs=30&team=inflight-check`, { headers: auth })
      await slowHitPromise
      // Revoke `slow` while its HTTP response is still pending, then let upstream reply arrive.
      bookHomes = {
        [nodeBeta.url]: { name: 'beta', token: 'tok-beta-v1' },
      }
      releaseSlowAlpha?.()
      const inflightRes = await inflightReq
      expect(inflightRes.status).toBe(200)
      const inflightJson = await inflightRes.json() as { snapshot: { nodes: Array<{ node: string }> } }
      expect(inflightJson.snapshot.nodes.map(n => n.node)).toEqual(['beta'])
      expect(JSON.stringify(inflightJson)).not.toContain('session-inflight-revoked')
    } finally {
      await daemon.close()
      await Promise.all([nodeAlpha.close(), slowAlpha.close(), nodeBeta.close()])
    }
  }, 15_000) // #1458: multi-hub HTTP/SSE revocation & rotation scenario under concurrent verify CPU load

  it('enforces subscriber cap during initial upstream poll and releases slots immediately on disconnect and timeout (#1367 review #3)', async () => {
    const releaseGates: Array<() => void> = []
    let hitCount = 0
    let firstHitResolve: (() => void) | null = null
    const firstHitPromise = new Promise<void>(r => { firstHitResolve = r })

    const slowNode = await startMockNode((_hit, res) => {
      hitCount += 1
      firstHitResolve?.()
      firstHitResolve = null
      releaseGates.push(() => {
        if (res.writableEnded) return
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          count: 1,
          truncated: false,
          sessions: [
            { id: 'session-slow-1', name: 'Slow1', team: 'team-s', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 0 },
          ],
        }))
      })
    })

    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-s5-cap-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      eventsMinIntervalMs: 25,
      eventsHubIdleTtlMs: 10_000,
      eventsMaxSubscribers: 2,
      readBook: () => ({
        homes: { [slowNode.url]: { name: 'slow', token: 'tok-slow' } },
      }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      const auth = { Authorization: `Bearer ${bearer}` }

      // 1. Start 2 concurrent connections while initial poll is held open -> both occupy pending slots.
      const c1Abort = new AbortController()
      const c2Abort = new AbortController()
      const p1 = fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50&timeoutMs=5000`, { headers: auth, signal: c1Abort.signal })
      await firstHitPromise
      const p2 = fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50&timeoutMs=5000`, { headers: auth, signal: c2Abort.signal })
      // Give p2 a tick to enter handle() and occupy the 2nd slot.
      await new Promise(r => setTimeout(r, 25))

      // 2. 3rd concurrent request MUST be refused immediately with 429 BEFORE initial poll finishes!
      const p3Res = await fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50&timeoutMs=5000`, { headers: auth })
      expect(p3Res.status).toBe(429)
      expect(await p3Res.json()).toMatchObject({ ok: false, code: 'too-many-streams' })

      // 3. Disconnect Client 1 mid-initial-poll -> slot is freed immediately (without releasing upstream gate!).
      c1Abort.abort()
      await expect(p1).rejects.toThrow()
      await new Promise(r => setTimeout(r, 30))

      // 4. Client 4 using short timeoutMs takes the freed slot and times out with 504, freeing its slot again!
      const p4Res = await fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50&timeoutMs=40`, { headers: auth })
      expect(p4Res.status).toBe(504)
      expect(await p4Res.json()).toMatchObject({ ok: false, code: 'poll-timeout' })

      // 5. Client 5 now succeeds in taking the freed slot (2 active: p2 + p5), while Client 6 gets 429.
      const p5 = fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50&timeoutMs=5000`, { headers: auth })
      await new Promise(r => setTimeout(r, 25))
      const p6Res = await fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50&timeoutMs=5000`, { headers: auth })
      expect(p6Res.status).toBe(429)

      // 6. Release the initial upstream poll -> both surviving clients (p2 and p5) receive 200 snapshots!
      expect(hitCount).toBe(1)
      for (const release of releaseGates.splice(0)) release()
      const [r2, r5] = await Promise.all([p2, p5])
      expect(r2.status).toBe(200)
      expect(r5.status).toBe(200)
      expect((await r2.json() as { snapshot: { nodes: Array<{ seats: Array<{ id: string }> }> } }).snapshot.nodes[0]?.seats[0]?.id).toBe('session-slow-1')
      expect((await r5.json() as { snapshot: { nodes: Array<{ seats: Array<{ id: string }> }> } }).snapshot.nodes[0]?.seats[0]?.id).toBe('session-slow-1')

      // 7. After poll responses complete, slots are released and subsequent requests succeed.
      const afterRes = await fetch(`${daemon.url}/nodes/slow/events?mode=poll&intervalMs=50`, { headers: auth })
      expect(afterRes.status).toBe(200)
    } finally {
      for (const release of releaseGates.splice(0)) release()
      await daemon.close()
      await slowNode.close()
    }
  })

  it('waits for an already in-flight poll with rotated credentials instead of returning a transient pending snapshot (#1367 round-2 review)', async () => {
    let releaseRotatedPoll: (() => void) | null = null
    let rotatedPollHitResolve: (() => void) | null = null
    const rotatedPollHit = new Promise<void>(r => { rotatedPollHitResolve = r })

    const node = await startMockNode((hit, res) => {
      const token = hit.headers['x-dsh-owner-delegate']
      if (token === 'tok-v1') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          count: 1,
          truncated: false,
          sessions: [{ id: 'session-rot-1', name: 'RotSeat', team: 'team-rot', role: 'router', joined: true, live: true, archived: false, status: 'idle', queued: 0 }],
        }))
        return
      }
      // Hold the rotated-token poll open until the client snapshot request has arrived, deterministically
      // reproducing the timer-triggered in-flight rotation window.
      rotatedPollHitResolve?.()
      void new Promise<void>(r => { releaseRotatedPoll = r }).then(() => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'rotated token rejected' }))
      })
    })

    const home = mkdtempSync(join(tmpdir(), 'a2a-user-serve-events-'))
    const tokenFile = join(home, 'user-serve.token')
    let currentToken = 'tok-v1'
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      stateFile: join(home, 'user-serve.json'),
      log: () => {},
      eventsMinIntervalMs: 20,
      eventsMinHeartbeatMs: 50,
      eventsHubIdleTtlMs: 10_000,
      readBook: () => ({
        homes: { [node.url]: { name: 'rot', token: currentToken } },
      }),
    })

    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      const auth = { Authorization: `Bearer ${bearer}` }

      // Initial poll establishes cached state under tok-v1 and arms the 20ms periodic poll timer.
      const s0 = await (await fetch(`${daemon.url}/nodes/rot/events?mode=poll&intervalMs=20`, { headers: auth })).json() as {
        snapshot: { nodes: Array<{ status: string; seats: Array<{ id: string }> }> }
      }
      expect(s0.snapshot.nodes[0]?.status).toBe('ok')
      expect(s0.snapshot.nodes[0]?.seats[0]?.id).toBe('session-rot-1')

      // Rotate token and wait until the periodic timer has STARTED the upstream poll with tok-v2 (mid-flight!).
      currentToken = 'tok-v2-rejected'
      await rotatedPollHit

      // Issue snapshot request WHILE the tok-v2 poll is in flight; it must wait and return `error` (HTTP 401), never `pending`.
      const reqPromise = fetch(`${daemon.url}/nodes/rot/events?mode=poll&intervalMs=20&cursor=0&timeoutMs=2000`, { headers: auth })
      await new Promise(r => setTimeout(r, 25))
      releaseRotatedPoll?.()
      const res = await reqPromise
      expect(res.status).toBe(200)
      const body = await res.json() as {
        reset: boolean
        snapshot: { nodes: Array<{ status: string; error?: string; seats: unknown[]; teams: unknown[] }> }
      }
      expect(body.reset).toBe(true)
      expect(body.snapshot.nodes[0]).toMatchObject({
        status: 'error',
        error: 'upstream node "rot" refused authentication (HTTP 401)',
        seats: [],
        teams: [],
      })
      expect(JSON.stringify(body)).not.toContain('session-rot-1')
    } finally {
      releaseRotatedPoll?.()
      await daemon.close()
      await node.close()
    }
  })
})
