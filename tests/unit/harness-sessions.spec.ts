// @vitest-environment node
/** Wire validation, ordered execution, host-owned refusal codes (no raw error text), gone on missing ask, heldRow truncation, and request_id dedup/conflict tests. */
import { describe, expect, it, vi } from 'vitest'
import { AcpRefusal, type AcpSession, type AcpSessions } from '../../src/acp-sessions.ts'
import { heldRow, readDid, readDoes, readHeldRow, SessionsDoer, type HarnessDoes } from '../../src/harness-sessions.ts'

function fakeSessions() {
  return {
    open: vi.fn(async () => 'fake:s1'),
    stop: vi.fn(async () => true),
    answer: vi.fn(() => true),
    list: () => [],
  }
}

describe('SessionsDoer, readDoes/readDid, and heldRow', () => {
  it('routes open/stop/answer, returns code-only refusals (raw errors stay in machine log), and returns gone when ask is absent', async () => {
    const warnings: string[] = []
    const sessions = fakeSessions()
    const doer = new SessionsDoer(sessions as unknown as AcpSessions, { warn: (f, ...a) => warnings.push(`${f} ${a.join(' ')}`) })

    expect(await doer.do({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true, name: 'One', model: 'm1', effort: 'high' })).toEqual({ ok: true, id: 'fake:s1' })
    expect(await doer.do({ do: 'stop', session: 'fake:s1' })).toEqual({ ok: true, stopped: true })
    expect(await doer.do({ do: 'answer', session: 'fake:s1', key: 'k1', option: 'once' })).toEqual({ ok: true, taken: true })

    // Missing ask on answer -> { ok: false, code: 'gone' } (never taken: false)
    sessions.answer.mockReturnValueOnce(false)
    expect(await doer.do({ do: 'answer', session: 'fake:s1', key: 'missing', option: 'once' })).toEqual({ ok: false, code: 'gone' })

    // AcpRefusal returns code only; raw message stays in machine log and never leaves the machine
    sessions.open.mockRejectedValueOnce(new AcpRefusal('folder', '/secret/path/leak'))
    const r1 = await doer.do({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true })
    expect(r1).toEqual({ ok: false, code: 'folder' })
    expect(JSON.stringify(r1)).not.toContain('secret')
    expect(warnings.some(w => w.includes('/secret/path/leak'))).toBe(true)

    // Unexpected error returns { ok: false, code: 'failed' } and logs raw detail locally
    sessions.stop.mockRejectedValueOnce(new Error('INTERNAL_SECRET_999'))
    const r2 = await doer.do({ do: 'stop', session: 'fake:s1' })
    expect(r2).toEqual({ ok: false, code: 'failed' })
    expect(JSON.stringify(r2)).not.toContain('INTERNAL_SECRET_999')
    expect(warnings.some(w => w.includes('INTERNAL_SECRET_999'))).toBe(true)
  })

  it('deduplicates identical request_ids, evicts failed results for retry, and refuses mismatched payload reuse', async () => {
    const sessions = fakeSessions()
    const doer = new SessionsDoer(sessions as unknown as AcpSessions, { warn: () => {} })
    const req: HarnessDoes = { do: 'open', harness: 'fake', folder: '/w', asksFirst: true }

    // Failed attempt must NOT poison request_id on retry
    sessions.open.mockRejectedValueOnce(new AcpRefusal('not-signed-in', 'sign in first'))
    expect(await doer.do(req, 'req-1')).toEqual({ ok: false, code: 'not-signed-in' })
    const [a, b] = await Promise.all([doer.do(req, 'req-1'), doer.do(req, 'req-1')])
    expect(a).toEqual({ ok: true, id: 'fake:s1' })
    expect(b).toEqual(a)
    expect(sessions.open).toHaveBeenCalledTimes(2)

    // Reusing req-1 with different payload refuses conflict
    expect(await doer.do({ ...req, asksFirst: false }, 'req-1')).toEqual({ ok: false, code: 'request-id-conflict' })
  })

  it('validates untrusted readDoes/readDid inputs (stripping raw error text) and truncates heldRow asks safely', () => {
    expect(readDoes({ do: 'open', harness: 'claude-code', folder: '/tmp/w', asksFirst: true, text: 'ignored', extra: 1 })).toEqual({ do: 'open', harness: 'claude-code', folder: '/tmp/w', asksFirst: true })
    expect(readDoes({ do: 'open', harness: 'ok', folder: 'relative/path', asksFirst: true })).toBeUndefined()
    expect(readDoes({ do: 'open', harness: 'ok', folder: '/tmp/\0bad', asksFirst: true })).toBeUndefined()
    expect(readDoes({ do: 'say', session: 'antigravity:a1', text: 'hello' })).toBeUndefined()
    expect(readDoes({ do: 'unknown', session: 'fake:1' })).toBeUndefined()
    expect(readDid({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true }, { ok: true, id: 'fake:s1', extra: 1 })).toEqual({ ok: true, id: 'fake:s1' })
    expect(readDid({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true }, { ok: false, code: 'browser-asks', error: 'leaked', confirm: 'WXYZ' })).toEqual({ ok: false, code: 'browser-asks', confirm: 'WXYZ' })
    expect(readDid({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true }, { ok: false, code: 'browser-asks', confirm: 'bad!' })).toEqual({ ok: false, code: 'browser-asks' })
    expect(readDid({ do: 'stop', session: 'fake:s1' }, { ok: true, stopped: 'bad' })).toBeUndefined()

    const big: AcpSession = {
      id: 'fake:s1', harness: 'fake', folder: '/tmp/work', name: 'Work', state: 'stopped', why: 'dialog',
      asksFirst: true, running: true, mtimeMs: 100, waits: [{ key: 'w1', text: 'next', at: 10 }],
      asks: Array.from({ length: 12 }, (_, idx) => ({
        key: `a${idx}`, at: 99 + idx, kind: 'execute', title: 'T'.repeat(300), command: '中'.repeat(4_500),
        changes: Array.from({ length: 12 }, (_, i) => ({ path: `f${i}.ts`, before: '旧'.repeat(4_000), after: '新'.repeat(4_000) })),
        options: Array.from({ length: 12 }, (_, i) => ({ key: `o${i}`, kind: 'allow_once', name: `Opt ${i}` })),
      })),
    }
    const row = heldRow(big)
    expect(row.asks).toHaveLength(8)
    expect(row.asks![0]!.title).toHaveLength(200)
    expect(row.asks![0]!.command).toHaveLength(4_000)
    expect(row.asks![0]!.changes).toHaveLength(10)
    expect(row.asks![0]!.options).toHaveLength(10)
    expect(row.asks![0]!.cut).toBe(true)
    const changeChars = row.asks![0]!.changes!.reduce((n, c) => n + (c.before?.length ?? 0) + c.after.length, 0)
    expect(changeChars + row.asks![0]!.command!.length).toBeLessThanOrEqual(8_000)
    expect(readHeldRow({ ...row, extra: 'drop' })).toEqual(row)
    expect(readHeldRow({ folder: 'relative', asksFirst: true })).toBeUndefined()

    // 8 sessions each packed with 8 max-size Chinese asks stay strictly under REPORT_BODY_MAX_BYTES (2 MiB)
    const eightFull = {
      machine: { id: 'aabbccddeeff', name: 'mac-max' },
      home: '112233445566',
      sessions: Array.from({ length: 8 }, (_, s) => ({
        id: `antigravity:s${s}`, name: `会话${s}`, harness: 'antigravity', state: 'stopped', why: 'dialog',
        ...heldRow({ ...big, id: `antigravity:s${s}` }),
      })),
    }
    expect(Buffer.byteLength(JSON.stringify(eightFull), 'utf8')).toBeLessThan(2 * 1024 * 1024)
  })
})
