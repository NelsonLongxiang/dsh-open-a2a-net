// @vitest-environment node
/**
 * Diagnostic single-line logging on host (`MachineAsks` -> `a2a/plugin.log`) and reporter (`cli/reporter.mjs`)
 * when an ask exceeds 5 s or goes unanswered / late (`TASK-178`).
 * Verifies: 0 lines on normal fast asks, shared request id on both sides, picked/last_poll/answered/late_ms/total_ms,
 * and zero leakage of session names, prompt text, or file paths.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MACHINE_SLOW_MS, MachineAsks } from '../../src/machine-asks.ts'

const dirs: string[] = []
const tmp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('host MachineAsks slow/silent/late diagnostic logging (TASK-178)', () => {
  it('writes zero lines for normal fast asks (<= 5s) across page, say, file, and does', async () => {
    let clock = Date.parse('2026-12-29T10:57:00.000Z')
    const lines: string[] = []
    const asks = new MachineAsks(() => clock, line => lines.push(line))
    const ac = new AbortController()

    for (const what of ['page', 'say', 'file'] as const) {
      const pNext = asks.next('rep-1', ac.signal, what, 10_000)
      const pAsk = asks.ask('rep-1', 'claude-code:secret-session-name', { text: 'SECRET_PROMPT_TEXT', path: '/secret/private/file.txt' }, what, 10_000)
      const got = await pNext
      expect(got).toBeDefined()
      clock += MACHINE_SLOW_MS // exactly 5000ms is NOT > 5s
      expect(asks.answer(got!.id, { ok: true })).toBe(true)
      expect(await pAsk).toEqual({ ok: true })
    }
    const pDoesNext = asks.next('rep-1', ac.signal, 'does', 10_000)
    const pDoes = asks.does('rep-1', { do: 'stop', session: 'claude-code:secret-session-name' }, 'req-1', undefined, 10_000)
    const gotDoes = await pDoesNext
    clock += 100
    expect(asks.answer(gotDoes!.id, { did: { ok: true, stopped: true } })).toBe(true)
    expect(await pDoes).toEqual({ ok: true, stopped: true })

    expect(lines).toEqual([])
    asks.end()
  })

  it('logs one line with id, kind, asked/picked/answered/total_ms when > 5s, with zero session/text/path leakage', async () => {
    let clock = Date.parse('2026-12-29T10:57:00.000Z')
    const lines: string[] = []
    const asks = new MachineAsks(() => clock, line => lines.push(line))
    const ac = new AbortController()

    const pNext = asks.next('rep-1', ac.signal, 'say', 10_000)
    const pAsk = asks.ask('rep-1', 'claude-code:secret-session-name', { text: 'TOP_SECRET_WORDS', path: '/private/path.md' }, 'say', 10_000)
    const got = await pNext
    clock += MACHINE_SLOW_MS + 250
    expect(asks.answer(got!.id, { said: { delivered: 'steered' } })).toBe(true)
    await pAsk

    expect(lines).toHaveLength(1)
    const line = lines[0]!
    expect(line).toContain(`id=${got!.id}`)
    expect(line).toContain('kind=say')
    expect(line).toContain('asked=2026-12-29T10:57:00.000Z')
    expect(line).toContain('picked=2026-12-29T10:57:00.000Z')
    expect(line).toContain('answered=2026-12-29T10:57:05.250Z')
    expect(line).toContain('total_ms=5250')
    expect(line).not.toMatch(/secret-session-name|TOP_SECRET_WORDS|\/private\/path\.md/)
    asks.end()
  })

  it('logs silent timeout (picked & unpicked with last_poll), not-heard, and subsequent late answer with late_ms', async () => {
    let clock = Date.parse('2026-12-29T10:57:00.000Z')
    const lines: string[] = []
    const asks = new MachineAsks(() => clock, line => lines.push(line))
    const ac = new AbortController()

    // 1. Not-heard (never polled)
    expect(await asks.ask('rep-never', 'claude-code:secret-1', {}, 'page', 50)).toBeUndefined()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('picked=none last_poll=never answered=silent why=not-heard')

    // 2. Picked up, then times out -> logs silent, then late answer logs late_ms with same id
    const pNext = asks.next('rep-1', ac.signal, 'does', 10_000)
    const pDoes = asks.does('rep-1', { do: 'stop', session: 'claude-code:secret-2' }, undefined, undefined, 25)
    const got = await pNext
    clock += 10_000
    expect(await pDoes).toBeUndefined()
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain(`id=${got!.id}`)
    expect(lines[1]).toContain('kind=does:stop')
    expect(lines[1]).toContain('picked=2026-12-29T10:57:00.000Z')
    expect(lines[1]).toContain('answered=silent')
    expect(lines[1]).toContain('total_ms=10000')
    expect(lines[1]).not.toContain('secret-2')

    // Late answer arrives 1500ms after timeout
    clock += 1_500
    expect(asks.answer(got!.id, { did: { ok: true, stopped: true } })).toBe(false)
    expect(lines).toHaveLength(3)
    expect(lines[2]).toContain(`id=${got!.id}`)
    expect(lines[2]).toContain('kind=does:stop')
    expect(lines[2]).toContain('late_ms=1500')
    expect(lines[2]).toContain('total_ms=11500')

    // 3. Unpicked timeout (reporter polled earlier, left between polls, ask sits in line.asks until timeout)
    const ac2 = new AbortController()
    const pPoll = asks.next('rep-2', ac2.signal, 'file', 10_000)
    ac2.abort()
    await pPoll
    const pollIso = new Date(clock).toISOString()
    clock += 2_000
    expect(await asks.ask('rep-2', 'claude-code:secret-3', { file: '/secret/doc.pdf' }, 'file', 25)).toBeUndefined()
    expect(lines).toHaveLength(4)
    expect(lines[3]).toContain('kind=file')
    expect(lines[3]).toContain(`picked=none last_poll=${pollIso}`)
    expect(lines[3]).toContain('answered=silent')
    expect(lines[3]).not.toMatch(/secret-3|\/secret\/doc\.pdf/)
    asks.end()
  })
})

describe('reporter-side slow/late/failed ask logging (TASK-178)', () => {
  it('writes zero ask lines on normal fast reply, and logs matching id/kind/got/done/sent/reply on late (taken:false) reply without leaking session/text/path', async () => {
    const { reporter } = await import('../../cli/reporter.mjs')
    const home = tmp('t178-home-'), folder = tmp('t178-cli-')
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const fastId = 'ask-fast-1111', lateId = 'ask-late-2222'
    let pollIdx = 0
    let doneLate!: () => void
    const lateDone = new Promise<void>(go => { doneLate = go })

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', d => chunks.push(d))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://x'), raw = Buffer.concat(chunks)
        const body = raw.length === 0 ? undefined : JSON.parse(String(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw))
        const send = (obj: object) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
        if (url.pathname === '/__dsh_a2a/user/sessions' && req.method === 'POST') { send({ ok: true, count: 0 }); return }
        if (url.pathname === '/__dsh_a2a/user/sessions/asked' && req.method === 'GET') {
          if (pollIdx === 0) { pollIdx++; send({ ok: true, ask: { id: fastId, session: 'claude-code:secret-fast-sess' } }); return }
          if (pollIdx === 1) { pollIdx++; send({ ok: true, ask: { id: lateId, session: 'claude-code:secret-late-sess', file: '/secret/private/a.md' } }); return }
          setTimeout(() => { if (!res.writableEnded) send({ ok: true }) }, 500)
          return
        }
        if (url.pathname === '/__dsh_a2a/user/sessions/asked' && req.method === 'POST') {
          if (body.ask === fastId) { send({ ok: true, taken: true }); return }
          if (body.ask === lateId) { send({ ok: true, taken: false }); doneLate(); return }
          send({ ok: true, taken: true })
          return
        }
        res.writeHead(404); res.end('{}')
      })
    })
    await new Promise<void>(go => server.listen(0, '127.0.0.1', go))
    const port = (server.address() as { port: number }).port
    const base = `http://127.0.0.1:${port}`

    const call = async (method: string, path: string, body?: unknown, _ms?: number, headers?: Record<string, string>, signal?: AbortSignal) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(headers ?? {}) },
        ...(body === undefined ? {} : { body: body as BodyInit }),
        signal,
      })
      return await res.json()
    }
    const rep = reporter({
      homeName: 'test-home',
      machine: { id: 'aabbccddeeff', name: 'TestMac' },
      home: '112233445566',
      files: home,
      folder,
      call,
      sources: ['claude-code'],
    })

    const running = rep.on(60)
    try {
      await Promise.race([lateDone, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for late ask')), 8_000))])
      await new Promise(r => setTimeout(r, 80))
    } finally {
      spy.mockRestore()
      server.closeAllConnections()
      server.close()
    }

    const askLines = logs.filter(l => l.includes('ask id='))
    expect(askLines).toHaveLength(1)
    expect(askLines[0]).toContain(`id=${lateId}`)
    expect(askLines[0]).toContain('kind=file')
    expect(askLines[0]).toMatch(/got=\d{4}-\d{2}-\d{2}T/)
    expect(askLines[0]).toMatch(/done=\d{4}-\d{2}-\d{2}T/)
    expect(askLines[0]).toMatch(/sent=\d{4}-\d{2}-\d{2}T/)
    expect(askLines[0]).toContain('reply=ok=true,taken=false')
    expect(askLines[0]).not.toContain(fastId)
    expect(askLines[0]).not.toMatch(/secret-late-sess|secret-fast-sess|\/secret\/private/)
    void running
  }, 15_000)
})
