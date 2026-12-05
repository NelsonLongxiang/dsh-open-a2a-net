// @vitest-environment node
/**
 * #990: bounded reverse-chunked JSONL tail reader for append-only audit & node-ops logs.
 * Verifies chunk-boundary UTF-8 integrity, early-stop byte bounds, hard scan ceiling,
 * oversized-line skipping, and end-to-end `readOwnerDelegateAudit` / `NodeOps.status().last` parity.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forEachJsonlTailLine } from '../../src/superagent/host/jsonl-tail.ts'
import { NodeOps } from '../../src/superagent/host/node-ops.ts'
import { readOwnerDelegateAudit } from '../../src/superagent/host/owner-delegate.ts'

describe('#990 bounded JSONL tail reader', () => {
  const dirs: string[] = []
  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'jsonl-tail-990-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('preserves multi-byte UTF-8 lines across arbitrary chunk boundaries, CRLF, and missing trailing newline', () => {
    const dir = makeDir()
    const file = join(dir, 'utf8.jsonl')
    const expected = [
      '{"i":1,"msg":"第一行：中文与🚀表情符号"}',
      '{"i":2,"msg":"第二行：跨块边界检验🧪🔥"}',
      '{"i":3,"msg":"第三行：无尾部换行符✅"}',
    ]
    writeFileSync(file, `${expected[0]}\r\n\r\n${expected[1]}\n${expected[2]}`, 'utf8')

    for (const chunkBytes of [7, 13, 19, 32, 64]) {
      const seen: string[] = []
      const res = forEachJsonlTailLine(file, (line) => { seen.push(line); return true }, { chunkBytes })
      expect(res.truncated).toBe(false)
      expect(seen).toEqual([...expected].reverse())
    }
  })

  it('stops reading after a single tail chunk when limit is satisfied on a multi-MB log', () => {
    const dir = makeDir()
    const file = join(dir, 'large.jsonl')
    const rows: string[] = []
    for (let i = 0; i < 12_000; i += 1) {
      rows.push(JSON.stringify({ seq: i, pad: 'a'.repeat(180) }))
    }
    writeFileSync(file, `${rows.join('\n')}\n`, 'utf8')

    const seen: number[] = []
    const res = forEachJsonlTailLine(
      file,
      (line) => {
        seen.push((JSON.parse(line) as { seq: number }).seq)
        return seen.length < 5
      },
      { chunkBytes: 16 * 1024, maxScanBytes: 1024 * 1024 },
    )
    expect(seen).toEqual([11_999, 11_998, 11_997, 11_996, 11_995])
    expect(res.bytesRead).toBe(16 * 1024)
    expect(res.truncated).toBe(true)
  })

  it('enforces maxScanBytes ceiling without emitting a torn leading line and skips oversized lines safely', () => {
    const dir = makeDir()
    const file = join(dir, 'ceiling.jsonl')
    const rows: string[] = []
    for (let i = 0; i < 500; i += 1) {
      rows.push(JSON.stringify({ seq: i, tag: 'old', pad: 'z'.repeat(200) }))
    }
    rows.push(JSON.stringify({ seq: 500, huge: 'H'.repeat(8192) }))
    rows.push(JSON.stringify({ seq: 501, tag: 'newest' }))
    writeFileSync(file, `${rows.join('\n')}\n`, 'utf8')

    const parsed: number[] = []
    const res = forEachJsonlTailLine(
      file,
      (line) => {
        parsed.push((JSON.parse(line) as { seq: number }).seq)
        return true
      },
      { chunkBytes: 2048, maxScanBytes: 16 * 1024, maxLineBytes: 4096 },
    )
    expect(res.bytesRead).toBeLessThanOrEqual(16 * 1024)
    expect(res.truncated).toBe(true)
    // Oversized line seq=500 is skipped without error; seq=501 (newer) and earlier valid lines within budget are intact.
    expect(parsed[0]).toBe(501)
    expect(parsed).not.toContain(500)
    expect(parsed.length).toBeGreaterThan(10)
  })

  it('bounds readOwnerDelegateAudit and NodeOps.status().last on large append-only logs', () => {
    const dir = makeDir()
    const auditPath = join(dir, 'owner-delegates-audit.jsonl')
    const auditRows: string[] = []
    for (let i = 0; i < 10_000; i += 1) {
      auditRows.push(JSON.stringify({
        at: '2026-12-04T00:00:00.000Z',
        id: i % 50 === 0 ? 'del-rare' : 'del-common',
        name: i % 50 === 0 ? 'rare' : 'common',
        method: 'GET',
        path: `/__dsh_a2a/superagent/members?i=${i}`,
        caller: `c-${i}`,
      }))
    }
    writeFileSync(auditPath, `${auditRows.join('\n')}\n`, 'utf8')

    const latest = readOwnerDelegateAudit(auditPath, { limit: 3 })
    expect(latest.map(r => r.caller)).toEqual(['c-9999', 'c-9998', 'c-9997'])

    const filtered = readOwnerDelegateAudit(auditPath, { delegateId: 'del-rare', limit: 3 })
    expect(filtered.map(r => r.caller)).toEqual(['c-9950', 'c-9900', 'c-9850'])

    // Missing delegate stops at maxScanBytes cap cleanly with empty result.
    expect(readOwnerDelegateAudit(auditPath, { delegateId: 'del-absent', limit: 5, maxScanBytes: 64 * 1024 })).toEqual([])

    // NodeOps.status().last returns last 5 entries in chronological order even with a corrupt line in the tail.
    const opsDir = join(dir, 'node-ops')
    const rootDir = join(dir, 'node_modules', '@nelsonlongxiang', 'dsh-open-a2a-net')
    mkdirSync(opsDir, { recursive: true })
    mkdirSync(rootDir, { recursive: true })
    writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ name: '@nelsonlongxiang/dsh-open-a2a-net', version: '0.8.5' }))
    const opRows: string[] = []
    for (let i = 0; i < 5_000; i += 1) {
      opRows.push(JSON.stringify({ at: '2026-12-04T00:00:00.000Z', op: 'restart', seq: i, detail: 'd'.repeat(160) }))
    }
    opRows.push('not-valid-json')
    opRows.push(JSON.stringify({ at: '2026-12-04T00:00:01.000Z', op: 'install', seq: 5000 }))
    writeFileSync(join(opsDir, 'log.jsonl'), `${opRows.join('\n')}\n`, 'utf8')

    const ops = new NodeOps({ root: rootDir, dir: opsDir })
    const st = ops.status() as { last: Array<{ seq: number; op: string }> }
    expect(st.last.map(x => x.seq)).toEqual([4996, 4997, 4998, 4999, 5000])
    expect(st.last[4]?.op).toBe('install')
  })
})
