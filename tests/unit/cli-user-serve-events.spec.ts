/**
 * #951 S5: Multi-node seat status event stream (SSE & long-poll) on `a2a-net user serve`.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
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
      server.closeIdleConnections?.()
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
      const wrongMethod = await fetch(`${daemon.url}/events`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } })
      expect(wrongMethod.status).toBe(405)
      const unknownNode = await fetch(`${daemon.url}/events?nodes=alpha,ghost`, { headers: { Authorization: `Bearer ${bearer}` } })
      expect(unknownNode.status).toBe(404)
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
    } finally {
      await daemon.close()
      await nodeAlpha.close()
    }
  })

  it('isolates per-node redirects/errors, redacts leaked secrets, recovers, and closes cleanly with active subscribers', async () => {
    const secretAlpha = 'dshod_super_secret_alpha_leak_test'
    let alphaMode: 'ok' | 'redirect' | 'error' = 'ok'
    let betaStatus = 'idle'

    const nodeAlpha = await startMockNode((_hit, res) => {
      if (alphaMode === 'redirect') {
        res.writeHead(302, { Location: 'https://attacker.example.invalid/steal' })
        res.end()
        return
      }
      if (alphaMode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: `boom leaked ${secretAlpha}` }))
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
            alphaMode = 'ok'
          }
          return frames.some(f => f.event === 'seat.running' && f.data?.node === 'beta')
            && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-redirect')
            && frames.some(f => f.event === 'node.error' && f.data?.code === 'upstream-http-500')
            && frames.some(f => f.event === 'node.recovered' && f.data?.node === 'alpha')
        },
      )

      // Healthy beta kept streaming while alpha errored; leaked token was redacted in both stream and logs.
      expect(sse.frames.some(f => f.event === 'seat.running' && f.data?.node === 'beta')).toBe(true)
      const err500 = sse.frames.find(f => f.event === 'node.error' && f.data?.code === 'upstream-http-500')
      expect(String(err500?.data?.error ?? '')).toContain('[REDACTED]')
      expect(`${sse.raw}\n${logs.join('\n')}`).not.toContain(secretAlpha)
      expect(`${sse.raw}\n${logs.join('\n')}`).not.toContain(bearer)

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

      await daemon.close()
      const closedPollRes = await pendingLongPoll
      expect(closedPollRes.status).toBe(200)
      sseController.abort()
    } finally {
      await daemon.close().catch(() => {})
      await Promise.all([nodeAlpha.close(), nodeBeta.close()])
    }
  })
})
