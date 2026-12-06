// @vitest-environment node
/**
 * #282 S1 continuation: the superagent face (`/__dsh_a2a/superagent*` and `/__dsh_a2a/owner-delegates*`) gives every
 * refusal a `code` and exactly one actionable `next`, through `superagentRefusal(status, payload)` wrapped around
 * every `send` of the face. Successful payloads pass through untouched; nothing leaks tokens or host paths.
 */
import { describe, expect, it } from 'vitest'
import { superagentFaceRefusalNext, superagentRefusal } from '../../src/faces/superagent.ts'

// Every refusal code the face can emit, with the status it is sent under.
const CODES: ReadonlyArray<readonly [code: string, status: number]> = [
  ['method', 405],
  ['action', 400],
  ['owner-proof', 401],
  ['owner-auth-unavailable', 503],
  ['owner-delegate', 403],
  ['owner-delegate-scope', 403],
  ['on-behalf-of', 400],
  ['name', 400],
  ['scope', 400],
  ['limit', 400],
  ['team', 404],
  ['query', 400],
  ['body', 400],
  ['score', 400],
  ['card', 400],
  ['choice', 400],
  ['stale', 409],
  ['ticket-mismatch', 409],
  ['too-large', 413],
  ['file', 404],
  ['outbound-input', 400],
  ['narrow-recovery-input', 400],
  ['narrow-recovery-receiver', 503],
  ['outbound-unavailable', 503],
  ['unavailable', 503],
  ['diagnostics-unavailable', 503],
  ['internal-error', 500],
  // Codes the face already emitted in its own source before this slice (#282 review round 1, item 2).
  ['arguments', 400],
  ['catalog', 200],
  ['no-service', 200],
  ['not-allowed', 200],
  ['not-granted', 200],
  ['not-joined', 200],
  ['not-listed', 200],
  ['not-member', 200],
  ['not-signer', 200],
  ['not-team', 200],
  ['text', 200],
  ['untrusted-origin', 200],
  ['handle', 400],
]

const FALLBACK = superagentFaceRefusalNext('__unknown_fallback__')

describe('#282 S1 superagent face: superagentRefusal', () => {
  it('gives every refusal code one concrete, non-fallback next step', () => {
    for (const [code, status] of CODES) {
      const reply = superagentRefusal(status, { ok: false, code, error: 'x' }) as Record<string, unknown>
      expect(reply.ok, code).toBe(false)
      expect(reply.code, code).toBe(code)
      expect(reply.next, code).toBe(superagentFaceRefusalNext(code))
      expect(reply.next, code).not.toBe(FALLBACK)
      const next = String(reply.next)
      expect(next.trim().length, code).toBeGreaterThan(12)
      // Never leak tokens, delegate credentials or local paths in `next`
      expect(next, code).not.toMatch(/dshod_|\\Users\\|C:\\|SECRET|apiKey=/i)
    }
  })

  it('keeps the status, error and every extra field of the refusal it enriches', () => {
    const reply = superagentRefusal(409, { ok: false, code: 'stale', error: 'generation changed', generation: 7 }) as Record<string, unknown>
    expect(reply).toEqual({ ok: false, code: 'stale', error: 'generation changed', generation: 7, next: superagentFaceRefusalNext('stale') })
  })

  it('derives a code for the bare { ok: false, error } refusals the face still sends', () => {
    expect(superagentRefusal(404, { ok: false, error: 'no such team on this instance' })).toMatchObject({ code: 'team' })
    expect(superagentRefusal(404, { ok: false, error: 'no such file on a card' })).toMatchObject({ code: 'file' })
    expect(superagentRefusal(405, { ok: false, error: 'method not allowed' })).toMatchObject({ code: 'method' })
    expect(superagentRefusal(405, { ok: false, error: 'POST start or poll' })).toMatchObject({ code: 'method' })
    expect(superagentRefusal(410, { ok: false, error: 'expired' })).toMatchObject({ code: 'file' })
    expect(superagentRefusal(400, { ok: false, error: 'limit must be an integer' })).toMatchObject({ code: 'limit' })
    expect(superagentRefusal(400, { ok: false, error: 'name is required, at most 80 characters' })).toMatchObject({ code: 'name' })
    expect(superagentRefusal(400, { ok: false, error: 'scope must be one of …' })).toMatchObject({ code: 'scope' })
    expect(superagentRefusal(400, { ok: false, error: 'action must be issue, revoke, pair-approve or pair-deny' })).toMatchObject({ code: 'action' })
    expect(superagentRefusal(400, { ok: false, error: 'bad only', sections: ['a'] })).toMatchObject({ code: 'query' })
    expect(superagentRefusal(400, { ok: false, error: 'malformed' })).toMatchObject({ code: 'body' })
    expect(superagentRefusal(503, { ok: false, error: 'busy' })).toMatchObject({ code: 'unavailable' })
    expect(superagentRefusal(500, { ok: false, error: 'boom' })).toMatchObject({ code: 'internal-error' })
  })

  it('enriches the 503 refusals that carry a code but no ok:false', () => {
    const reply = superagentRefusal(503, { code: 'diagnostics-unavailable' }) as Record<string, unknown>
    expect(reply.ok).toBe(false)
    expect(reply.code).toBe('diagnostics-unavailable')
    expect(reply.next).toBe(superagentFaceRefusalNext('diagnostics-unavailable'))
  })

  it('reads a 200 refusal by its error text, not as a server fault', () => {
    // #282 review round 1, item 1: the face reports many caller-side problems with status 200. Calling those
    // `internal-error` and telling the caller to retry and read the host log would send them into the same
    // refusal again.
    expect(superagentRefusal(200, { ok: false, error: 'action must be settings, request, answer, serve' })).toMatchObject({ code: 'action' })
    expect(superagentRefusal(200, { ok: false, error: 'team must be a canvas id with its owner: <zone>/canvas/<name>@<fp8>' })).toMatchObject({ code: 'body' })
    expect(superagentRefusal(200, { ok: false, error: "that canvas is this host's own" })).toMatchObject({ code: 'body' })
    expect(superagentRefusal(200, { ok: false, error: 'the team is bound to no canvas: bind it before admitting a root' })).toMatchObject({ code: 'team' })
    expect(superagentRefusal(200, { ok: false, error: 'the team host must be a linked peer' })).toMatchObject({ code: 'team' })
    expect(superagentRefusal(200, { ok: false, error: 'handle (the root team identity, <name>/<16 hex>) is required' })).toMatchObject({ code: 'handle' })
    expect(superagentRefusal(200, { ok: false, error: 'text is required, at most 20000 characters' })).toMatchObject({ code: 'text' })
    // A captured exception on a 200 is still a server fault.
    expect(superagentRefusal(200, { ok: false, error: 'TypeError: x is not a function' })).toMatchObject({ code: 'internal-error' })
  })

  it('never answers a known refusal code with the fallback text', () => {
    // Every code in CODES must be a real arm of the switch; a code that fell through to `default` would still
    // return a string, so compare against the fallback explicitly.
    for (const [code, status] of CODES) {
      const reply = superagentRefusal(status, { ok: false, code, error: 'x' }) as Record<string, unknown>
      expect(reply.code, code).toBe(code)
      expect(reply.next, code).not.toBe(FALLBACK)
    }
  })

  it('passes successful payloads through untouched', () => {
    const ok = { ok: true, added: [], allowed: ['a'] }
    expect(superagentRefusal(200, ok)).toBe(ok)
    expect(superagentRefusal(200, { liveSessions: 1 })).toEqual({ liveSessions: 1 })
    expect(superagentRefusal(200, 'text')).toBe('text')
    expect(superagentRefusal(200, [1, 2])).toEqual([1, 2])
    expect(superagentRefusal(200, null)).toBeNull()
  })
})
