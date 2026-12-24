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
  // #1330: stop / retry sent without a teamId for another team's ticket.
  ['team-required', 200],
  ['ambiguous-ticket', 200],
  ['query', 400],
  ['body', 400],
  ['score', 400],
  ['reason', 400],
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
  // #933: a terminal asks to be paired on a node without a browser login.
  ['no-owner-login', 503],
  // #1420: the owner's ticket-directory view.
  ['ticket-dirs-limit', 400],
  ['ticket-dirs-unavailable', 503],
  ['internal-error', 500],
  // Codes the face already emitted in its own source before this slice (#282 review round 1, item 2).
  ['arguments', 400],
  ['catalog', 200],
  ['no-service', 200],
  ['not-allowed', 200],
  ['not-granted', 200],
  ['not-joined', 200],
  ['not-live', 200],
  ['not-listed', 200],
  ['not-member', 200],
  ['not-signer', 200],
  ['not-team', 200],
  ['text', 200],
  ['untrusted-origin', 200],
  // Review of #1535: reevaluate's refusal of a split's part request has a next step of its own.
  ['splitPart', 200],
  ['handle', 400],
  // #282 review round 3: codes the decision, answer and peer-channel routes pass through from the host, and
  // the three input refusals of the two host-to-host faces. Each now has a next step of its own.
  ['no-card', 200],
  ['needs-choice', 200],
  ['needs-input', 200],
  ['already-decided', 200],
  ['not-owner', 200],
  ['op', 200],
  // #282 review round 4: the owner-delegates revoke and pair-deny routes answer 200 with not-found when the id names
  // nothing live; the face says so rather than leaving a bare { ok: false } to be read as a fault of this host.
  ['not-found', 200],
  ['peer-method', 200],
  ['peer-body', 200],
  ['peer-too-large', 200],
]

/**
 * Every code this face can send that has no next step of its own, so it leaves with the honest fallback.
 *
 * How this list was drawn (#282 review round 3, must-fix 2: the earlier list started from seven service methods and
 * missed whole families). From every `send(...)` call of the face, following what each sends: an object written there, or a
 * service return value, a local, a spread, a conditional, a helper of this face (with its arguments bound), or a
 * method of the receiver's declared type (SuperagentHost, StaffingExecutor, SuperagentTeams, OwnerPairings).
 * Three codes were closed by reading the source, where that walk cannot follow the value: two come in through an
 * injected dependency (`files`, `file-not-granted`), and `already-decided` sits in a branch of `decide()` the walk does
 * not reach.
 *
 * **This list is not an exhaustive enumeration of what the face can send, and no static walk can make it one.** The
 * face hands several service results straight through (`firstTeam(team => team.remoteEvent(...))`, and the three
 * `send(200, team.decide(...))` calls), and those services are typed `Record<string, unknown>`: their return type does
 * not name a single refusal code. A code that lives only inside such a service is invisible to reading this file.
 * A whole family was missed that way — the ten below, which arrive through `remoteEvent` from `applyRules`,
 * `fileProposal` and the structured-consent gate. So read this as *the codes known to reach the caller*, kept
 * current by the pass-through guard below, not as a proof that nothing else can.
 *
 * These are the caller's own refusals and their error text already names the input or precondition, so the fallback
 * (read the error in this reply, correct it and resend) is the truth for them. When one gets a next step of its own it moves
 * to CODES and leaves this list; the tests below fail on a sent code that sits in both or in neither — for a code the
 * face names itself, and for the pass-through family once it is listed here.
 */
const PASSTHROUGH_FALLBACK: readonly string[] = [
  'a2a-off', 'answered', 'assignment-in-flight', 'assignment-required', 'background-jobs-active', 'bad-request',
  'busy', 'cast', 'cleanup-unverified', 'conflict', 'deliverable', 'delivery-unconfirmed',
  'evidence-mismatch', 'excluded', 'file-not-granted', 'files', 'full', 'github',
  'how', 'incomplete-evidence', 'input', 'inputs-in-flight', 'invalid', 'invalid-arguments',
  'invalid-priority', 'invalid-reason', 'member', 'member-repo-mismatch', 'new-ticket-not-open', 'new-ticket-not-queued',
  'no-qualified-seat', 'no-question', 'no-repos', 'not-awaiting', 'not-in-team',
  'not-running', 'not-saved', 'not-yet', 'not-yours', 'observer-held', 'off',
  'old-run-required', 'old-ticket-not-bound', 'old-ticket-not-open', 'operation-conflict', 'operation-id', 'plugin',
  'priority', 'rate', 'reconcile-blocked', 'reconcile-pending', 'refused',
  'release', 'result-already-consumed', 'run-already-consumed', 'run-required', 'same-ticket', 'shared-ref',
  'stale-run', 'storage', 'storage-error', 'ticket', 'ticket-held', 'ticket-not-open',
  'ticket-not-queued', 'trigger', 'turn-resuming', 'turn-state-unknown', 'unknown', 'unknown-team',
  'unknownTicket', 'unknownTrigger', 'unverified-delivery', 'unverified-result', 'wrong-host',
  // #282 review round 4: these six are reachable through this face's own send(200, ...) but sat in neither the
  // code table nor this list. 'op' moved into the table (it has a next step of its own); the rest are listed here.
  'journal', 'narrow-recovery-refused', 'outbound-storage', 'preset', 'report',
  // #282 review round 5: the family the walk above cannot see. The team face returns the result of
  // `remoteEvent` unmodified, and that dispatches to services whose return type names no code. Each of these is a
  // real refusal the caller can receive, with error text of its own, so the honest fallback is right for it.
  //   applyRules:            not-the-owner, no-proposal
  //   fileProposal:          too-many-open
  //   structured consent gate (claimed.code): not-confirmed, rejected, content-changed, in-flight,
  //                                            already-executed, uncertain-outcome, cancelled
  'not-the-owner', 'no-proposal', 'too-many-open',
  'not-confirmed', 'rejected', 'content-changed', 'in-flight', 'already-executed', 'uncertain-outcome', 'cancelled',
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
    // #282 review round 4: the non-5xx 200 refusals this face passes through are the caller's input or a not-found,
    // not a fault of this host — and for a bare { ok: false } there is not even an error to read. The catch arms that
    // really are captured exceptions now say code: 'internal-error' themselves, so the fallback no longer guesses.
    expect(superagentRefusal(200, { ok: false, error: 'router must be a joined local session' })).toMatchObject({ code: 'input' })
    expect(superagentRefusal(200, { ok: false, error: 'settings must be an object' })).toMatchObject({ code: 'input' })
    expect(superagentRefusal(200, { ok: false, error: 'a team needs a canvas and a router' })).toMatchObject({ code: 'input' })
    expect(superagentRefusal(200, { ok: false, error: 'TypeError: x is not a function' })).toMatchObject({ code: 'input' })
    expect(superagentRefusal(200, { ok: false })).toMatchObject({ code: 'input' })
    // the explicit marks of a real captured exception
    expect(superagentRefusal(200, { ok: false, code: 'internal-error', error: 'boom' })).toMatchObject({ code: 'internal-error' })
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

  /**
   * Codes the face emits through a `case 'x':` arm of `superagentFaceRefusalNext` rather than a `code: 'x'`
   * literal. Those arms are the face's statement "this code is sent from here", so they are a second, independent
   * source of the emitted set — the one the previous audit could not see.
   *
   * Contract at the head of this file: "the tests below fail on a sent code that sits in both or in neither".
   * Read only through `case` arms, that half was vacuous: dropping a case-only code (`op`) from CODES and leaving
   * it out of the fallback left the suite green. This is that half made real.
   */
  const caseArms = (): Set<string> => {
    const names = new Set<string>()
    for (const m of FACE_SOURCE.matchAll(/\bcase '([a-zA-Z][a-zA-Z-]+)':/g)) names.add(m[1])
    return names
  }
  const codeLiterals = (): Set<string> => new Set([...FACE_SOURCE.matchAll(/\bcode: *'([a-zA-Z][a-zA-Z-]+)'/g)].map((m) => m[1]))

  it('the two readers see every case label and code: literal in the face source, camelCase included', () => {
    // Review of #1535, should-fix 1: the readers took only lower-case codes, so `case 'splitPart':` was invisible
    // and the tests below passed without seeing it. A label or literal the readers skip is a code nothing guards.
    expect(caseArms()).toEqual(new Set([...FACE_SOURCE.matchAll(/\bcase '([^']+)':/g)].map((m) => m[1])))
    expect(caseArms().has('splitPart')).toBe(true)
    expect(codeLiterals()).toEqual(new Set([...FACE_SOURCE.matchAll(/\bcode: *'([^']+)'/g)].map((m) => m[1])))
  })

  it('every code: literal in the face source is in CODES, so none can fall to the fallback', () => {
    // #282 review round 2, must-fix 1: the first audit compared only the derivation function. It must also
    // cover the codes the face sends as literals, which is where the round-2 miss hid.
    const literals = codeLiterals()
    const listed = new Set(CODES.map(([code]) => code))
    expect(literals.size).toBeGreaterThan(20)
    expect([...literals].filter((code) => !listed.has(code))).toEqual([])
  })

  it('every case arm of the next-step switch names a code that lives in CODES or the fallback list', () => {
    // The other half of the same contract. An arm is only meaningful for a code the face can send, so an arm
    // naming a code present in neither table is exactly the "in neither" case the contract promises is red.
    // Before this test, 17 of the 52 reachable codes were reachable only through an arm and so were unguarded.
    const arms = caseArms()
    const inCodes = new Set(CODES.map(([code]) => code))
    const inFallback = new Set(PASSTHROUGH_FALLBACK)
    expect(arms.size).toBeGreaterThan(40)
    const inNeither = [...arms].filter((code) => !inCodes.has(code) && !inFallback.has(code))
    expect(inNeither).toEqual([])
  })

  /**
   * Codes that reach the caller only by pass-through: the face hands a service result out unmodified, and the
   * service's type names no code, so nothing in this file can reveal them. They cannot be discovered by reading
   * the face; they can only be *pinned*, together with the shape of the pass-through that carries them.
   *
   * Each entry names the route that carries it and the service that produces it, so a reader can check it against
   * the source, and so that the service moving or renaming is a red test rather than a silently stale list.
   */
  const PASSTHROUGH_FAMILY: ReadonlyArray<readonly [code: string, carrier: string, producer: string]> = [
    ['not-the-owner', 'remoteEvent', 'applyRules'],
    ['no-proposal', 'remoteEvent', 'applyRules'],
    ['too-many-open', 'remoteEvent', 'fileProposal'],
    ['not-confirmed', 'remoteEvent', 'consent-gate verify'],
    ['rejected', 'remoteEvent', 'consent-gate verify'],
    ['content-changed', 'remoteEvent', 'consent-gate verify'],
    ['in-flight', 'remoteEvent', 'consent-gate verify'],
    ['already-executed', 'remoteEvent', 'consent-gate verify'],
    ['uncertain-outcome', 'remoteEvent', 'consent-gate verify'],
    ['cancelled', 'remoteEvent', 'consent-gate verify'],
  ]

  it('every pass-through code is listed, and none was quietly given a next step of its own', () => {
    // The family is the part of the emitted set that no literal or case arm can show. It must sit in the fallback
    // list (so "in neither" is false for it) and not in CODES (so "in both" is false) — the same two halves of the
    // contract as everywhere else, asserted over the one family the other audits are blind to.
    const inCodes = new Set(CODES.map(([code]) => code))
    const inFallback = new Set(PASSTHROUGH_FALLBACK)
    expect(PASSTHROUGH_FAMILY.length).toBeGreaterThanOrEqual(10)
    const familyCodes = PASSTHROUGH_FAMILY.map(([code]) => code)
    expect(familyCodes).toEqual([...new Set(familyCodes)])
    expect(PASSTHROUGH_FAMILY.filter(([code]) => !inFallback.has(code)).map(([code]) => code)).toEqual([])
    expect(PASSTHROUGH_FAMILY.filter(([code]) => inCodes.has(code)).map(([code]) => code)).toEqual([])
  })

  it('the pass-through that carries that family is still shaped the way the list assumes', () => {
    // If the face stops returning the service result unmodified — wraps it, reads a field off it, or routes it
    // somewhere else — the family above may no longer reach the caller, or new codes may start to. Either way the
    // list is stale, so the shape itself is pinned: change it and this goes red on purpose.
    expect(FACE_SOURCE).toMatch(/return firstTeam\(team => team\.remoteEvent\(/)
    expect(FACE_SOURCE).toMatch(/\.code !== 'not-member'\) return result/)
    // and the decide() results are still sent as they come back: two straight, one behind a conditional
    expect([...FACE_SOURCE.matchAll(/send\(200, team\.decide\(/g)].length).toBe(2)
    expect(FACE_SOURCE).toMatch(/current \? team\.decide\(/)
  })

  it('the pass-through codes are real refusals with error text, so the honest fallback is the truth for them', () => {
    // Not a guess about their meaning: each really does leave with the fallback, and the fallback only tells the
    // truth when there is an error in the reply to read.
    for (const [code] of PASSTHROUGH_FAMILY) {
      expect(superagentFaceRefusalNext(code), code).toBe(FALLBACK)
    }
  })

  it('the codes the face can emit through either route are all classified, and none is classified twice', () => {
    // Union of both emission routes: a `code: 'x'` literal, or a `case 'x':` arm. Asserted against both lists.
    // This is the whole-face form of the contract, so the check survives a future code being added through either
    // route: it must land in CODES or in the fallback list, and in only one of them.
    const emitted = new Set<string>()
    for (const code of codeLiterals()) emitted.add(code)
    for (const code of caseArms()) emitted.add(code)
    const inCodes = new Set(CODES.map(([code]) => code))
    const inFallback = new Set(PASSTHROUGH_FALLBACK)
    expect(emitted.size).toBeGreaterThan(40)
    // neither: a reachable code with no next step and no honest fallback
    expect([...emitted].filter((code) => !inCodes.has(code) && !inFallback.has(code))).toEqual([])
    // both: a reachable code whose next step is ambiguous
    expect([...emitted].filter((code) => inCodes.has(code) && inFallback.has(code))).toEqual([])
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

  it('never reads a service-layer 200 refusal as a fault of this host', () => {
    // #282 review round 4, must-fix 1. The face passes many service-layer refusals straight out with status 200.
    // Before this round the fallback assumed "unmatched 200 = captured exception" and told the caller to retry the
    // same request and read this host's log — for input they could have corrected, and for a bare { ok: false }
    // with no error to read at all. Each of these is reachable from a route of this face.
    const refusals: Array<[string, Record<string, unknown>]> = [
      ['settings: router not joined', { ok: false, error: 'router must be a joined local session' }],
      ['settings: settings not an object', { ok: false, error: 'settings must be an object' }],
      ['teams.add: no canvas or router', { ok: false, error: 'a team needs a canvas and a router' }],
      ['serve: s1 is neither router nor member', { ok: false, error: "s1 must be a joined local session that is neither this team's router nor its member" }],
      ['move-seat: no such seat', { ok: false, error: 'no seat seat-1' }],
      ['owner-delegates revoke: the id names nothing live', { ok: false, code: 'not-found', error: 'there is no live delegate with that id' }],
      ['owner-delegates pair-deny: no pending pairing', { ok: false, code: 'not-found', error: 'there is no pending pairing with that id' }],
      ['peer channel operation refused', { ok: false, code: 'op' }],
    ]
    for (const [name, value] of refusals) {
      const reply = superagentRefusal(200, value) as Record<string, unknown>
      expect(reply.code, name).not.toBe('internal-error')
      expect(String(reply.next), name).not.toMatch(/retry the same request once/)
      expect(String(reply.next), name).not.toMatch(/logs? of this host/)
    }
    // The bare refusals carry no error text, so a next step that says 'read the error in this reply' would be a lie:
    // the not-found ones and op carry their own next step instead.
    expect(String((superagentRefusal(200, { ok: false, code: 'not-found' }) as Record<string, unknown>).next)).not.toMatch(/read the error in this reply/)
    expect(String((superagentRefusal(200, { ok: false, code: 'op' }) as Record<string, unknown>).next)).not.toMatch(/read the error in this reply/)
  })

  it('the revoke and pair-deny routes answer a missing id with not-found instead of a bare { ok: false }', () => {
    // #282 review round 4, must-fix 1 item 3. These two used to send the raw result of the delegate store, which for
    // an unknown id is { ok: false } with no error at all — the wrapper then had nothing to read and called it a
    // fault of this host. Pin the source so putting the bare payload back goes red.
    const revoke = FACE_SOURCE.slice(FACE_SOURCE.indexOf("if (fields.action === 'revoke')"))
    expect(revoke).toContain("code: 'not-found'")
    expect(revoke).toContain('there is no live delegate with that id')
    const deny = FACE_SOURCE.slice(FACE_SOURCE.indexOf("fields.action === 'pair-deny'"))
    expect(deny).toContain("code: 'not-found'")
    expect(deny).toContain('there is no pending pairing with that id')
    // and the code has a next step that is not the retry-and-read-the-logs wording
    expect(superagentFaceRefusalNext('not-found')).toMatch(/nothing live matches the id/)
    expect(superagentFaceRefusalNext('not-found')).not.toMatch(/retry the same request once|logs? of this host/)
  })

  it('the five 200 catch arms of this face say internal-error themselves, so the fallback need not guess', () => {
    // #282 review round 4, must-fix 1 item 1. Marking the real caught exceptions explicitly is what lets the
    // fallback stop treating every unmatched 200 as a fault of this host.
    const marked = FACE_SOURCE.match(/code: 'internal-error', error: /g) ?? []
    expect(marked.length).toBeGreaterThanOrEqual(5)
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
    expect(superagentFaceRefusalNext('reason')).toMatch(/non-empty reason/)
  })
})
