// @vitest-environment node
/** Unit tests for DSH session renaming: name sanitization, length caps, auth, duplicate-name isolation, idempotency, and audit privacy. */
import { describe, expect, it, vi } from 'vitest'
import { cleanSessionName, renameOwnerSession, RENAME_NAME_MAX } from '../../src/user-session-rename.ts'
import { PromptIdempotency } from '../../src/user-sessions.ts'

const S1 = 'session-0123456789abcdef'
const S2 = 'session-fedcba9876543210'
const OWNER = { kind: 'owner', id: 'u-1', name: 'Owner' }
const VOICE_DELEGATE = { id: 'd-voice', name: 'Market' }

describe('cleanSessionName', () => {
  it('strips line breaks, control chars, and directional controls, trims whitespace, and enforces 1..100 code points', () => {
    expect(RENAME_NAME_MAX).toBe(100)
    expect(cleanSessionName('  North\r\npier\u202e\u200f\u0007\u2028  ')).toBe('Northpier')
    expect(cleanSessionName('  港口清单 North "one"  ')).toBe('港口清单 North "one"')
    expect(cleanSessionName('港'.repeat(100))).toBe('港'.repeat(100))
    expect(cleanSessionName('😀'.repeat(100))).toBe('😀'.repeat(100))
    expect(cleanSessionName('港'.repeat(101))).toBeUndefined()
    expect(cleanSessionName('😀'.repeat(101))).toBeUndefined()
    for (const bad of ['', '   ', '\r\n\t', '\u202e\u200b\u0000', null, undefined, 42, ['x']]) {
      expect(cleanSessionName(bad), JSON.stringify(bad)).toBeUndefined()
    }
  })
})

describe('renameOwnerSession', () => {
  it('targets strictly by full session id when two sessions share the exact same name, and never logs the name text', () => {
    const titles = new Map<string, string>([[S1, 'Same title'], [S2, 'Same title']])
    const sessions = new Map<string, { id: string }>([[S1, { id: S1 }], [S2, { id: S2 }]])
    const audited: Array<Record<string, unknown>> = [], warned: string[] = [], cleared: string[] = []
    const idem = new PromptIdempotency()
    const deps = {
      live: (id: string) => sessions.has(id),
      joined: (id: string) => sessions.has(id),
      archived: () => false,
      sessionOf: (id: string) => sessions.get(id),
      titleService: () => ({
        rename: (session: unknown, title: string) => {
          const sid = (session as { id: string }).id
          // Simulate DSH 80-byte UTF-8 truncation
          let out = '', bytes = 0
          for (const ch of title) { const b = Buffer.byteLength(ch, 'utf8'); if (bytes + b > 80) break; out += ch; bytes += b }
          titles.set(sid, out)
          return { title: out }
        },
      }),
      clearSeatName: (id: string) => { cleared.push(id) },
      warn: (msg: string) => { warned.push(msg) },
    }
    const call = (over: Record<string, unknown> = {}) => renameOwnerSession(deps, idem, {
      id: S2, name: 'South pier', speaker: OWNER, requestId: 'rn-dup-1', auditRequestId: 'rn-dup-1',
      delegate: VOICE_DELEGATE, scope: ['session.owner-voice'], ...over,
    }, fields => { audited.push(fields); return true })

    // Auth: missing owner-voice scope, agent speaker, and deputy speaker are all refused 403
    expect(call({ scope: ['session.prompt'] })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })
    expect(call({ scope: undefined })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })
    expect(call({ speaker: { kind: 'agent', id: 'a1', name: 'Bot' } })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })
    expect(call({ speaker: { ...OWNER, via: { id: 'dep-1', name: 'Deputy' } } })).toMatchObject({ status: 403, response: { code: 'owner-voice-required' } })
    expect([...titles.values()]).toEqual(['Same title', 'Same title'])

    // Rename S2 only: S1 keeps its identical original title untouched
    const ok = call({ name: '  South\n pier  ' })
    expect(ok).toEqual({ status: 200, response: { ok: true, id: S2, name: 'South pier', shows: 'now', request_id: 'rn-dup-1' } })
    expect(titles.get(S1)).toBe('Same title')
    expect(titles.get(S2)).toBe('South pier')

    // Replay same request_id + same cleaned name returns replayed: true; different name returns 409 request-id-conflict
    expect(call({ name: 'South pier' })).toEqual({ status: 200, response: { ok: true, id: S2, name: 'South pier', shows: 'now', request_id: 'rn-dup-1', replayed: true } })
    expect(call({ name: 'East pier' })).toMatchObject({ status: 409, response: { code: 'request-id-conflict' } })

    // 80-byte CJK truncation returns the actual stored title
    const cjk30 = '港'.repeat(30) // 90 UTF-8 bytes, 30 code points (< 100)
    const trunc = call({ id: S1, name: cjk30, requestId: 'rn-cjk', auditRequestId: 'rn-cjk' })
    expect(trunc).toEqual({ status: 200, response: { ok: true, id: S1, name: '港'.repeat(26), shows: 'now', request_id: 'rn-cjk' } })

    // Audit records never contain the name text itself
    const rawAudit = JSON.stringify(audited)
    expect(rawAudit).not.toContain('South pier')
    expect(rawAudit).not.toContain('港')
    expect(audited).toEqual([
      expect.objectContaining({ action: 'rename', target: S2, chars: 'South pier'.length, request_id: 'rn-dup-1', phase: 'accepted', outcome: 'renamed' }),
      expect.objectContaining({ action: 'rename', target: S1, chars: 30, request_id: 'rn-cjk', phase: 'accepted', outcome: 'renamed' }),
    ])
    expect(cleared).toEqual([S2, S1])
    expect(warned).toEqual([])
  })
})
