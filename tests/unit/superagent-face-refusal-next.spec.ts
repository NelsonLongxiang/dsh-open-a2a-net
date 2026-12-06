// @vitest-environment node
/**
 * #282 S1 continuation: the superagent face (`/__dsh_a2a/superagent*` and `/__dsh_a2a/owner-delegates*`) gives every
 * refusal a `code` and exactly one actionable `next`, through `superagentRefusal(status, payload)` wrapped around
 * every `send` of the face. Successful payloads pass through untouched; nothing leaks tokens or host paths.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { superagentFaceRefusalNext, superagentRefusal } from '../../src/faces/superagent.ts'

const FACE_SOURCE = readFileSync(fileURLToPath(new URL('../../src/faces/superagent.ts', import.meta.url)), 'utf8')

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
  // #282 review round 2: this one is a `code:` literal in the face source that the first audit missed, because
  // that audit only compared the derivation function's return values, not the literals the face sends.
  ['narrow-recovery-unavailable', 503],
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
  // #282 review round 3: codes the decision, answer and peer-channel routes pass through from the host, and
  // the three input refusals of the two host-to-host faces. Each now has a next step of its own.
  ['no-card', 200],
  ['needs-choice', 200],
  ['needs-input', 200],
  ['already-decided', 200],
  ['not-owner', 200],
  ['peer-method', 200],
  ['peer-body', 200],
  ['peer-too-large', 200],
]

/**
 * Every code this face can send that has no next step of its own, so it leaves with the honest fallback.
 *
 * How this list was drawn (#282 review round 3, must-fix 2: the earlier list started from seven service methods and
 * missed whole families). From every one of the face's 133 `send(...)` calls, following what each sends: an object
 * written there, or a service return value, a local, a spread, a conditional, a helper of this face, or a method of the
 * receiver's declared type (SuperagentHost, StaffingExecutor, SuperagentTeams, OwnerPairings). Three codes were closed
 * by reading the source, where the walk could not follow the value: two come in through an injected dependency (`files`,
 * `file-not-granted`), and `already-decided` sits in a branch of `decide()` the walk does not reach. That gives 113 codes
 * this face sends: 38 of them now have a next step in the table above, and the `PASSTHROUGH_FALLBACK` list below is the rest.
 *
 * These are the caller's own refusals and their error text already names the input or precondition, so the fallback
 * (read the error in this reply, correct it and resend) is the truth for them. When one gets a next step of its own it moves
 * to CODES and leaves this list; the tests below fail on a sent code that sits in both or in neither.
 */
const PASSTHROUGH_FALLBACK: readonly string[] = [
  'a2a-off', 'answered', 'assignment-in-flight', 'assignment-required', 'background-jobs-active', 'bad-request',
  'busy', 'cast', 'cleanup-unverified', 'conflict', 'deliverable', 'delivery-unconfirmed',
  'evidence-mismatch', 'excluded', 'file-not-granted', 'files', 'full', 'github',
  'how', 'incomplete-evidence', 'input', 'inputs-in-flight', 'invalid', 'invalid-arguments',
  'invalid-priority', 'invalid-reason', 'member', 'member-repo-mismatch', 'new-ticket-not-open', 'new-ticket-not-queued',
  'no-qualified-seat', 'no-question', 'no-repos', 'not-awaiting', 'not-found', 'not-in-team',
  'not-running', 'not-saved', 'not-yet', 'not-yours', 'observer-held', 'off',
  'old-run-required', 'old-ticket-not-bound', 'old-ticket-not-open', 'operation-conflict', 'operation-id', 'plugin',
  'priority', 'rate', 'reason', 'reconcile-blocked', 'reconcile-pending', 'refused',
  'release', 'result-already-consumed', 'run-already-consumed', 'run-required', 'same-ticket', 'shared-ref',
  'stale-run', 'storage', 'storage-error', 'ticket', 'ticket-held', 'ticket-not-open',
  'ticket-not-queued', 'trigger', 'turn-resuming', 'turn-state-unknown', 'unknown', 'unknown-team',
  'unknownTicket', 'unknownTrigger', 'unverified-delivery', 'unverified-result', 'wrong-host',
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

  it('every code: literal in the face source is in CODES, so none can fall to the fallback', () => {
    // #282 review round 2, must-fix 1: the first audit compared only the derivation function. It must also
    // cover the codes the face sends as literals, which is where the round-2 miss hid.
    const literals = new Set([...FACE_SOURCE.matchAll(/\bcode: *'([a-z][a-z-]+)'/g)].map((m) => m[1]))
    const listed = new Set(CODES.map(([code]) => code))
    expect(literals.size).toBeGreaterThan(20)
    expect([...literals].filter((code) => !listed.has(code))).toEqual([])
  })

  it('every /__dsh_a2a path a next step names is a route this face registers', () => {
    // #282 review round 2, must-fix 3: `team` pointed at GET /__dsh_a2a/superagent, which returns one
    // team state and does not list teams; every spec still passed. Pin the named paths to the registrations.
    const registered = new Set([...FACE_SOURCE.matchAll(/path: *'(\/__dsh_a2a[^']*)'/g)].map((m) => m[1]))
    expect(registered.size).toBeGreaterThan(5)
    for (const [code] of CODES) {
      for (const [, hit] of superagentFaceRefusalNext(code).matchAll(/(\/__dsh_a2a[\w\/-]*)/g)) {
        expect(registered.has(hit), code + ' names ' + hit).toBe(true)
      }
    }
  })

  it('the fallback tells the caller to read the error, not to fix a refusal they never made', () => {
    // #282 review round 2, must-fix 2: codes the services hand back (not-awaiting, invalid-priority, …)
    // are not enumerated. The fallback must be honest about that instead of sending the caller to a doc.
    expect(FALLBACK).toMatch(/read the error in this reply/)
    expect(FALLBACK).not.toMatch(/correct the reported superagent-face refusal/)
    for (const code of ['not-awaiting', 'invalid-priority', 'ticket-held', 'conflict']) {
      expect(superagentFaceRefusalNext(code)).toBe(FALLBACK)
    }
  })

  it('the complete list of codes that leave with the fallback: each is a sent code, none is in the table, and the table and the list do not overlap', () => {
    // #282 review round 3, must-fix 2. The list is data on purpose: it is read, checked and kept, not re-derived here.
    expect(PASSTHROUGH_FALLBACK.length).toBeGreaterThan(70)
    expect(new Set(PASSTHROUGH_FALLBACK).size).toBe(PASSTHROUGH_FALLBACK.length)
    const table = new Set(CODES.map(([code]) => code))
    expect(PASSTHROUGH_FALLBACK.filter((code) => table.has(code))).toEqual([])
    for (const code of PASSTHROUGH_FALLBACK) expect(superagentFaceRefusalNext(code), code).toBe(FALLBACK)
    // the honest fallback, and it is not a guess at a fault of this host
    expect(FALLBACK).toMatch(/read the error in this reply/)
    expect(FALLBACK).not.toMatch(/inspect the logs of this host|retry the same request/)
  })

  it('codes the decision and answer routes pass through from the host, with the next step each one names', () => {
    // #282 review round 3, must-fix 2: these fell to the generic fallback although what to do next is plain.
    // no-card is NOT the card next step: there is no card here to retry with.
    expect(superagentFaceRefusalNext('no-card')).toMatch(/text answer, not an option/)
    expect(superagentFaceRefusalNext('no-card')).not.toBe(superagentFaceRefusalNext('card'))
    expect(superagentFaceRefusalNext('needs-choice')).toMatch(/choose one of the card options/)
    expect(superagentFaceRefusalNext('needs-input')).toMatch(/fill it in/)
    expect(superagentFaceRefusalNext('already-decided')).toMatch(/waiting decision cards/)
    expect(superagentFaceRefusalNext('not-owner')).toMatch(/only the owner/)
    for (const code of ['no-card', 'needs-choice', 'needs-input', 'already-decided', 'not-owner']) {
      expect(superagentFaceRefusalNext(code), code).not.toBe(FALLBACK)
      expect(superagentRefusal(200, { ok: false, code, error: 'x' })).toMatchObject({ ok: false, code, next: superagentFaceRefusalNext(code) })
    }
  })

  it('the three input refusals of the two host-to-host faces are sent with their own code, not read as a fault of this host', () => {
    // #282 review round 3, must-fix 1. These faces answer 200 and their refusals used to carry only an error text;
    // deriving a code from the text took all three for internal-error and told the caller to retry and read the logs.
    const sent = [
      [{ ok: false, code: 'peer-method', error: 'POST required' }, 'peer-method'],
      [{ ok: false, code: 'peer-body', error: 'not JSON' }, 'peer-body'],
      [{ ok: false, code: 'peer-too-large', error: 'payload too large' }, 'peer-too-large'],
    ] as const
    for (const [value, code] of sent) {
      const reply = superagentRefusal(200, value) as Record<string, unknown>
      expect(reply.code, code).toBe(code)
      expect(reply.next, code).toBe(superagentFaceRefusalNext(code))
      expect(reply.next, code).not.toBe(FALLBACK)
      expect(String(reply.next), code).not.toMatch(/inspect the logs of this host|retry the same request once/)
    }
    // and the same three error texts no longer read as a fault of this host when the code is not there to derive from
    for (const [text, code] of [['POST required', 'peer-method'], ['not JSON', 'peer-body'], ['payload too large', 'peer-too-large']] as const) {
      expect(superagentRefusal(200, { ok: false, error: text })).toMatchObject({ code })
    }
    // the next steps do not send these two faces to a path they are not under, nor to the file upload they do not have
    for (const code of ['peer-method', 'peer-body', 'peer-too-large']) {
      expect(superagentFaceRefusalNext(code), code).not.toMatch(/superagent\*/)
      expect(superagentFaceRefusalNext(code), code).not.toMatch(/upload again|shrink the file/)
    }
    expect(superagentFaceRefusalNext('peer-too-large')).toMatch(/64 KiB/)
  })

  it('the next steps that were wrong now name the right route and the real score rule', () => {
    expect(superagentFaceRefusalNext('team')).toMatch(/GET \/__dsh_a2a\/superagent\/teams\b/)
    expect(superagentFaceRefusalNext('not-team')).toMatch(/GET \/__dsh_a2a\/superagent\/teams\b/)
    expect(superagentFaceRefusalNext('score')).toMatch(/integer score from 1 to 5/)
    expect(superagentFaceRefusalNext('score')).not.toMatch(/rubric/)
  })
})
