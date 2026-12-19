// @vitest-environment node
/**
 * #282 S1 continuation: every refusal on `/__dsh_a2a/superagent/consent` includes an actionable `next` step
 * mapped via `consentRefusalNext(code)`, preserving the existing refusal status/code/error and leaking no tokens
 * or host paths.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { consentRefusalNext, registerConsentFace } from '../../src/faces/consent.ts'

type Handler = (req: unknown, res: unknown) => void
type Reply = { readonly status: number; readonly body: Record<string, unknown> }

function invoke(handler: Handler, req: { method: string; url: string; headers?: Record<string, string>; body?: Record<string, unknown> }): Reply {
  let status = 0
  let raw = ''
  const res = {
    writeHead(s: number) { status = s },
    end(chunk?: string | Buffer) { raw += chunk === undefined ? '' : String(chunk) },
  }
  handler({ method: req.method, url: req.url, headers: req.headers ?? {}, __body: req.body }, res)
  return { status, body: JSON.parse(raw) as Record<string, unknown> }
}

function expectRefusal(reply: Reply, status: number, code: string): void {
  expect(reply.status).toBe(status)
  expect(reply.body.ok).toBe(false)
  expect(reply.body.code).toBe(code)
  expect(typeof reply.body.error).toBe('string')
  expect(String(reply.body.error).length).toBeGreaterThan(0)
  expect(reply.body.next).toBe(consentRefusalNext(code))
  expect(reply.body.next).not.toBe(consentRefusalNext('__unknown_fallback__'))
  expect(String(reply.body.next).trim().length).toBeGreaterThan(10)
  // Never leak tokens or local paths in `next`
  expect(String(reply.body.next)).not.toMatch(/dshod_|\/Users\/|C:\\|SECRET/i)
}

// Every code the mapper names. The reviewed must-fix added four (owner-delegate, owner-delegate-scope,
// owner-auth-unavailable, on-behalf-of) that the POST proof path can return, so leaving them out of the literal
// list above would have left those arms unguarded: dropping one from the mapper changed nothing.
const KNOWN = [
  'method', 'owner-ui-only', 'structured-consent-disabled', 'kind', 'proposalId', 'decision',
  'unknown', 'forbidden-actor', 'owner-proof',
  'owner-delegate', 'owner-delegate-scope', 'owner-auth-unavailable', 'on-behalf-of',
]

describe('consentRefusalNext (#282 S1)', () => {
  it('returns a distinct actionable step for every reachable refusal code, and a safe fallback', () => {
    const fallback = consentRefusalNext('some-future-code')
    expect(fallback.length).toBeGreaterThan(10)
    const mapped = new Set<string>()
    for (const code of KNOWN) {
      const next = consentRefusalNext(code)
      expect(next.length).toBeGreaterThan(10)
      expect(next, code).not.toBe(fallback)
      mapped.add(next)
    }
    expect(mapped.size).toBe(KNOWN.length)
  })

  // Pins the mapper's arm set to KNOWN in both directions: an arm added without listing it, or a listed code
  // with no arm (which would silently fall back), both fail here.
  it('names exactly the codes in KNOWN, with no stray arm and no unguarded code', () => {
    const arms = new Set<string>()
    const src = readFileSync(new URL('../../src/faces/consent.ts', import.meta.url), 'utf8')
    // Codes are not all lower-case: proposalId and onBehalfOf are camelCase, so a [a-z][a-z-]+ pattern silently
    // drops them and the set comparison then reports a phantom mismatch. Match any quoted arm name instead.
    for (const m of src.matchAll(/\bcase '([^']+)':/g)) arms.add(m[1])
    expect([...arms].sort()).toEqual([...KNOWN].sort())
  })

})

describe('/__dsh_a2a/superagent/consent refusal next coverage (#282 S1)', () => {
  function register(opts: { readonly enabled?: boolean; readonly delegate?: boolean; readonly gateOut?: { ok: false; code: string; error: string }; readonly admit?: { rejection: 401 | 403 } } = {}): Handler {
    let h: Handler = () => {}
    // admit must hand back a peer, not a boolean: an invalid shape is read as "owner auth unavailable" (503)
    // and would mask the refusal each case is here to pin.
    const connection = { browserPeer: { id: 'owner' }, admit: () => (opts.admit ?? { peer: { id: 'owner' } }) }
    registerConsentFace({ register: (row: { handler: Handler }) => { h = row.handler; return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => fn(), get: () => connection } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use(((req as { __body?: Record<string, unknown> }).__body ?? {}) as Record<string, unknown>) },
      enabled: () => opts.enabled !== false,
      gate: {
        list: () => [],
        decide: () => (opts.gateOut ?? { ok: true, record: { kind: 'issue', proposalId: 'p1', contentHash: '', decision: 'approve', at: '2026-12-07T00:00:00Z' } }),
      } as never,
    })
    return h
  }

  it('refuses a disallowed method with code and next', () => {
    const reply = invoke(register(), { method: 'DELETE', url: '/__dsh_a2a/superagent/consent' })
    expectRefusal(reply, 405, 'method')
  })

  it('refuses a bad kind, a missing proposalId and a bad decision, each with its own next', () => {
    const h = register()
    expectRefusal(invoke(h, { method: 'POST', url: '/__dsh_a2a/superagent/consent', body: { kind: 'nope', proposalId: 'p', decision: 'approve' } }), 400, 'kind')
    expectRefusal(invoke(h, { method: 'POST', url: '/__dsh_a2a/superagent/consent', body: { kind: 'issue', proposalId: '', decision: 'approve' } }), 400, 'proposalId')
    expectRefusal(invoke(h, { method: 'POST', url: '/__dsh_a2a/superagent/consent', body: { kind: 'issue', proposalId: 'p', decision: 'maybe' } }), 400, 'decision')
  })

  it('refuses a disabled gate with its own next', () => {
    const reply = invoke(register({ enabled: false }), {
      method: 'POST', url: '/__dsh_a2a/superagent/consent',
      body: { kind: 'issue', proposalId: 'p', decision: 'approve' },
    })
    expectRefusal(reply, 409, 'structured-consent-disabled')
  })

  // #282 S1 review M1: the POST route (consent.ts) reaches browserOwnerProof with deferAudit, and that refusal used
  // to be sent raw — no next, unlike the GET route. A probe on the reviewer's side proved nothing covered it: adding
  // the next left every test green. So this case exists to make the fix load-bearing rather than cosmetic.
  it('refuses a POST whose owner proof fails, with code and next', () => {
    const h = register({ admit: { rejection: 401 } })
    expectRefusal(invoke(h, {
      method: 'POST', url: '/__dsh_a2a/superagent/consent',
      body: { kind: 'issue', proposalId: 'p', decision: 'approve' },
    }), 401, 'owner-proof')
  })

  it('refuses a GET whose owner proof fails, with code and next', () => {
    const h = register({ admit: { rejection: 401 } })
    expectRefusal(invoke(h, { method: 'GET', url: '/__dsh_a2a/superagent/consent' }), 401, 'owner-proof')
  })

  it('refuses a POST whose origin check fails, with code and next', () => {
    const h = register({ admit: { rejection: 403 } })
    expectRefusal(invoke(h, {
      method: 'POST', url: '/__dsh_a2a/superagent/consent',
      body: { kind: 'issue', proposalId: 'p', decision: 'approve' },
    }), 403, 'owner-proof')
  })

  it('carries the gate\'s own refusal code through with a next, and maps unknown to 404', () => {
    const h = register({ gateOut: { ok: false, code: 'unknown', error: 'no such proposal' } })
    expectRefusal(invoke(h, {
      method: 'POST', url: '/__dsh_a2a/superagent/consent',
      body: { kind: 'issue', proposalId: 'p', decision: 'approve' },
    }), 404, 'unknown')
  })
})
