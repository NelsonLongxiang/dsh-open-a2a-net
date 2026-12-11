import { describe, expect, it } from 'vitest'
import type { TranscriptTurn } from '../../src/session-transcript.ts'
import {
  contextErrors, contextTurns, CREDENTIAL_CONTENT_REDACTED, OBSERVER_CONTEXT_RESPONSE_CAP, OBSERVER_CONTEXT_TURNS_DEFAULT, OBSERVER_ENVIRONMENT_KINDS,
  OBSERVER_VISIBLE_INPUT_KINDS, OWNER_INPUT_REDACTED,
  parseContextTurns, readObserverContext, redactContextText, type ObserverContextAudit, type ObserverContextDeps,
} from '../../src/superagent/host/observer-context.ts'

const AGENT = new Set(['a2a-direct', 'superagent-input'])
const turn = (n: number, input: { kind: string; text: string } | null, reply: string | null, calls: TranscriptTurn['toolCalls'] = []): TranscriptTurn => ({
  turn: n,
  lines: [
    ...(input === null ? [] : [{ role: 'user' as const, text: input.text, origin: { kind: input.kind }, time: n * 10 }]),
    ...(reply === null ? [] : [{ role: 'assistant' as const, text: reply, origin: { kind: 'model' }, time: n * 10 + 1 }]),
  ],
  toolCalls: calls,
})

function deps(over: Partial<ObserverContextDeps> = {}, log: readonly TranscriptTurn[] = [turn(1, { kind: 'a2a-direct', text: 'do #12' }, 'on it')]) {
  const audits: ObserverContextAudit[] = []
  const d: ObserverContextDeps = {
    observerTeam: actor => actor === 'obs' ? 'alpha' : undefined,
    seat: s => ({ m1: { team: 'alpha', role: 'member' }, r1: { team: 'alpha', role: 'router' }, o1: { team: 'alpha', role: 'observer' }, x1: { team: 'beta', role: 'member' }, pa: { team: 'alpha', role: 'personal-assistant' } } as Record<string, { team: string; role: string }>)[s],
    turnsOf: () => log,
    factsOf: () => ({ openTickets: [] }),
    now: () => 1_000_000,
    agentKinds: AGENT,
    audit: row => { audits.push(row); return true },
    ...over,
  }
  return { d, audits }
}

describe('#931 R1b who may read whose context', () => {
  it('an observer reads its own team\'s member and router', () => {
    const { d } = deps()
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns' })).toMatchObject({ ok: true, session: 'm1', view: 'turns' })
    expect(readObserverContext(d, 'obs', { session_id: 'r1', view: 'turns' })).toMatchObject({ ok: true })
  })
  it('another team\'s seat, an unknown session, an observer or a personal assistant are all not-team, and nothing is audited', () => {
    const { d, audits } = deps()
    for (const s of ['x1', 'nobody', 'o1', 'pa', '']) expect(readObserverContext(d, 'obs', { session_id: s }), s).toMatchObject({ ok: false, code: 'not-team' })
    expect(readObserverContext(d, 'obs', {})).toMatchObject({ ok: false, code: 'not-team' })
    expect(audits).toEqual([])
  })
  it('a caller that is not an observer is refused before anything is looked up', () => {
    const { d } = deps({ seat: () => { throw new Error('looked up') } })
    expect(readObserverContext(d, 'member-7', { session_id: 'm1' })).toMatchObject({ ok: false, code: 'not-observer' })
  })
})

describe('#931 R1b arguments', () => {
  it('turns defaults to 5 and takes integers 1..20 only', () => {
    expect(parseContextTurns(undefined)).toBe(OBSERVER_CONTEXT_TURNS_DEFAULT)
    expect(parseContextTurns(1)).toBe(1)
    expect(parseContextTurns(20)).toBe(20)
    for (const bad of [0, 21, 2.5, '3', null, -1]) expect(parseContextTurns(bad), String(bad)).toBeUndefined()
    const { d } = deps()
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 21 })).toMatchObject({ ok: false, code: 'turns' })
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'everything' })).toMatchObject({ ok: false, code: 'view' })
  })
  it('only the newest N turns come back, oldest first', () => {
    const log = Array.from({ length: 8 }, (_, i) => turn(i + 1, { kind: 'a2a-direct', text: `t${String(i + 1)}` }, 'ok'))
    const { d } = deps({}, log)
    const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 3 })
    expect(out.ok && out.view === 'turns' ? out.turns.map(t => t.turnIndex) : null).toEqual([6, 7, 8])
  })
  it('a session whose log cannot be read is no-log, not an empty answer', () => {
    const { d } = deps({ turnsOf: () => undefined })
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns' })).toMatchObject({ ok: false, code: 'no-log' })
  })
})

describe('#931 R1b what the observer sees', () => {
  it('an agent\'s input is shown; the owner\'s, a plain user kind and an unknown kind are redacted with their kind kept', () => {
    const rows = contextTurns([
      turn(1, { kind: 'a2a-direct', text: 'route #12' }, 'done'),
      turn(2, { kind: 'a2a-owner-proxy', text: 'private note to this seat' }, 'ok'),
      turn(3, { kind: 'user', text: 'typed in the browser' }, 'ok'),
      turn(4, { kind: 'unknown', text: 'legacy' }, 'ok'),
    ], 5, AGENT)
    expect(rows.map(r => [r.inputKind, r.inputText])).toEqual([['a2a-direct', 'route #12'], ['a2a-owner-proxy', OWNER_INPUT_REDACTED], ['user', OWNER_INPUT_REDACTED], ['unknown', OWNER_INPUT_REDACTED]])
  })
  it('one owner line mixed into a turn hides the whole input', () => {
    const t: TranscriptTurn = { turn: 1, lines: [
      { role: 'user', text: 'agent part', origin: { kind: 'a2a-direct' } },
      { role: 'user', text: 'owner part', origin: { kind: 'user' } },
    ], toolCalls: [] }
    expect(contextTurns([t], 1, AGENT)[0]!.inputText).toBe(OWNER_INPUT_REDACTED)
  })
  it('with no agent kinds named, every input is hidden (fail closed)', () => {
    expect(contextTurns([turn(1, { kind: 'a2a-direct', text: 'x' }, 'y')], 1, new Set())[0]!.inputText).toBe(OWNER_INPUT_REDACTED)
  })
  it('a line naming a credential place is blanked whole; tokens, delegate headers and cookies are blanked in place', () => {
    expect(redactContextText('cat ~/.ssh/id_ed25519 shows the key')).toBe(CREDENTIAL_CONTENT_REDACTED)
    expect(redactContextText('read host.env first')).toBe(CREDENTIAL_CONTENT_REDACTED)
    const out = redactContextText('Authorization: Bearer abcdefghijklmnop x-dsh-owner-delegate: dshod_secretvalue cookie=sid123456 password=hunter22')
    for (const secret of ['abcdefghijklmnop', 'dshod_secretvalue', 'sid123456', 'hunter22']) expect(out).not.toContain(secret)
    // A delegate token pasted into prose, with no header name in front of it, is blanked too.
    expect(redactContextText('try it with dshod_k3y9 now')).toBe('try it with <redacted> now')
    expect(redactContextText('plain words stay')).toBe('plain words stay')
  })
  it('the assistant\'s reply is redacted and cut to 2000 characters', () => {
    const row = contextTurns([turn(1, null, 'token=abcdef123456 ' + 'word '.repeat(700))], 1, AGENT)[0]!
    expect(row.assistantText!.length).toBe(2000)
    expect(row.assistantText).not.toContain('abcdef123456')
    expect(row.inputKind).toBeNull()
  })
  it('tool calls carry name and outcome; the errors view lists only the failures with their code', () => {
    const log = [turn(1, null, 'ok', [{ callId: 'a', name: 'bash' }, { callId: 'b', name: 'read', error: { code: 'ENOENT' } }])]
    expect(contextTurns(log, 1, AGENT)[0]!.toolCalls).toEqual([{ name: 'bash', ok: true }, { name: 'read', ok: false, errorCode: 'ENOENT' }])
    expect(contextErrors(log, 1)).toEqual([{ turnIndex: 1, at: 11, tool: 'read', code: 'ENOENT' }])
    const { d } = deps({}, log)
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'errors' })).toMatchObject({ ok: true, view: 'errors', errors: [{ tool: 'read', code: 'ENOENT' }] })
  })
  it('an answer over 24 KiB drops whole oldest turns and says it was truncated', () => {
    const log = Array.from({ length: 20 }, (_, i) => turn(i + 1, { kind: 'a2a-direct', text: 'yes '.repeat(480) }, 'zed '.repeat(480)))
    const { d } = deps({}, log)
    const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 20 })
    expect(out.ok && out.view === 'turns').toBe(true)
    if (!out.ok || out.view !== 'turns') return
    expect(out.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(OBSERVER_CONTEXT_RESPONSE_CAP)
    expect(out.turns.at(-1)!.turnIndex).toBe(20)
    expect(out.turns.length).toBeGreaterThan(0)
    expect(out.turns.length).toBeLessThan(20)
  })
})

describe('#931 R1b review fixes (PR #1135 FAIL 7471674261)', () => {
  it('B1: a private key block, closed or not, blanks the whole text', () => {
    expect(redactContextText('here it is\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA\n-----END ' + 'OPENSSH PRIVATE KEY-----')).toBe(CREDENTIAL_CONTENT_REDACTED)
    expect(redactContextText('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toBe(CREDENTIAL_CONTENT_REDACTED)
    expect(redactContextText('-----BEGIN ' + 'RSA PRIVATE KEY-----')).toBe(CREDENTIAL_CONTENT_REDACTED)
    expect(redactContextText('-----BEGIN PUBLIC KEY-----')).not.toBe(CREDENTIAL_CONTENT_REDACTED)
  })
  it('B2: an Authorization header of any scheme loses its value, short or long', () => {
    for (const [scheme, secret] of [['Token', 'ghp_s3cr3t12'], ['Token', 'mysecret123'], ['Digest', 'username=a,response=zz9'], ['ApiKey', 'k-123456']]) {
      const out = redactContextText(`Authorization: ${scheme} ${secret}`)
      expect(out, scheme).not.toContain(secret)
      expect(out, scheme).toMatch(/^Authorization: /)
    }
  })
  it('a bare Bearer or Basic token in prose, with no header name, is blanked', () => {
    expect(redactContextText('call it with Bearer tok12345 please')).not.toContain('tok12345')
    expect(redactContextText('or Basic dXNlcjpw then')).not.toContain('dXNlcjpw')
  })
  it('F2 (third review): an armored PGP private key block blanks the whole text; a PGP public key block does not', () => {
    const pgp = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', '', 'lQOYBGFxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxQSECRETBODY', '=abcd', '-----END PGP PRIVATE KEY BLOCK-----'].join('\n')
    expect(redactContextText('see ' + pgp)).toBe(CREDENTIAL_CONTENT_REDACTED)
    expect(redactContextText('-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGFxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxQSECRETBODY')).toBe(CREDENTIAL_CONTENT_REDACTED)
    expect(redactContextText('-----BEGIN PGP PUBLIC KEY BLOCK-----')).not.toBe(CREDENTIAL_CONTENT_REDACTED)
  })
  it('F3 (third review): Authorization with = as the separator never leaks the token', () => {
    for (const [line, secret] of [
      ['Authorization=Bearer tok_live_112233', 'tok_live_112233'],
      ['authorization="Token tok_live_445566"', 'tok_live_445566'],
      ['curl -H authorization=Token tok_live_556677 url', 'tok_live_556677'],
    ]) expect(redactContextText(line), line).not.toContain(secret)
  })
  it('F1 (second review): a quoted Authorization value, or Digest pairs with quotes, never leaks', () => {
    for (const [line, secret] of [
      ['Authorization: Token "ghp_secret123456"', 'ghp_secret123456'],
      ['Authorization: Bearer "tok_live_998877"', 'tok_live_998877'],
      ['Authorization: Digest response="deadbeefcafe", username="x"', 'deadbeefcafe'],
      ['"Authorization": "Token abc12345"', 'abc12345'],
    ]) expect(redactContextText(line), line).not.toContain(secret)
    // The next line is not part of the header value.
    expect(redactContextText('Authorization: Token "a1b2c3d4"\nplain words stay')).toContain('plain words stay')
  })
  it('N3 (second review): the header rule runs before the shared preview, so the order cannot reopen F1', () => {
    // If the shared preview ran first it would blank only the scheme word and leave the quoted token for nothing to catch.
    const out = redactContextText('Authorization: Token "zz99yy88"')
    expect(out).not.toContain('zz99yy88')
    expect(out.startsWith('Authorization')).toBe(true)
  })
  it('B3: every pair of a Cookie or Set-Cookie header is blanked, to the end of the line only', () => {
    const out = redactContextText('Cookie: theme=dark; session=s3cr3t999; auth=tok1234\nnext line stays')
    for (const secret of ['s3cr3t999', 'tok1234', 'dark']) expect(out).not.toContain(secret)
    expect(out).toContain('next line stays')
    expect(redactContextText('Set-Cookie: sid=abc123; Path=/; HttpOnly')).not.toContain('abc123')
  })
  it('B4: growing the answer one byte at a time across the cap, it is never over it (turns view)', () => {
    // 'w ' pairs plus an optional 'z' give every length, so the sweep lands on the exact byte where true and false differ.
    const text = (n: number) => 'w '.repeat(Math.floor(n / 2)) + 'z'.repeat(n % 2)
    const full = Array.from({ length: 5 }, (_, i) => turn(i + 1, { kind: 'a2a-direct', text: text(1999) }, text(1999)))
    let crossed = false
    for (let n = 0; n <= 1999; n += 1) {
      const { d } = deps({}, [...full, turn(6, { kind: 'a2a-direct', text: text(1999) }, text(n))])
      const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 6 })
      expect(Buffer.byteLength(JSON.stringify(out), 'utf8'), `n ${String(n)}`).toBeLessThanOrEqual(OBSERVER_CONTEXT_RESPONSE_CAP)
      if (out.ok && out.view === 'turns' && out.truncated) crossed = true
    }
    expect(crossed).toBe(true)
  })
  it('B4: the same sweep on the errors view', () => {
    const calls = Array.from({ length: 320 }, (_, k) => ({ callId: `c${String(k)}`, name: 'tool_name', error: { code: 'E_CODE_VALUE_' + String(k) } }))
    let crossed = false
    for (let n = 0; n <= 8000; n += 1) {
      const log = [turn(1, null, 'ok', [...calls, { callId: 'last', name: 'tool_name', error: { code: 'L'.repeat(n) } }])]
      const { d } = deps({}, log)
      const out = readObserverContext(d, 'obs', { session_id: 'm1', turns: 1, view: 'errors' })
      expect(Buffer.byteLength(JSON.stringify(out), 'utf8'), `n ${String(n)}`).toBeLessThanOrEqual(OBSERVER_CONTEXT_RESPONSE_CAP)
      if (out.ok && out.view === 'errors' && out.truncated) { crossed = true; break }
    }
    expect(crossed).toBe(true)
  })
  describe('B4 exact construction (second review 7473438763): an answer of exactly CAP + 1 bytes untruncated', () => {
    const CAP = OBSERVER_CONTEXT_RESPONSE_CAP
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
    /** The smallest n whose untruncated answer is exactly CAP + 1 bytes; fails the test if no n lands on it. */
    const landOn = (shape: (n: number) => unknown, from: number, to: number): number => {
      for (let n = from; n <= to; n += 1) if (size(shape(n)) === CAP + 1) return n
      throw new Error('no padding lands on CAP + 1')
    }
    it('turns view: the untruncated answer would be CAP + 1 (CAP if measured with truncated: true); it is cut and marked truncated', () => {
      const text = (n: number) => 'w '.repeat(Math.floor(n / 2)) + 'z'.repeat(n % 2)
      const head = Array.from({ length: 5 }, (_, i) => turn(i + 1, { kind: 'a2a-direct', text: text(1999) }, text(1999)))
      const log = (n: number) => [...head, turn(6, { kind: 'a2a-direct', text: text(1999) }, text(n))]
      const shape = (n: number, truncated: boolean) => ({ ok: true, session: 'm1', view: 'turns', turns: contextTurns(log(n), 6, AGENT), truncated })
      const n = landOn(k => shape(k, false), 0, 1999)
      // The precondition the old measurement got wrong: with `true` the same rows are exactly at the cap.
      expect(size(shape(n, false))).toBe(CAP + 1)
      expect(size(shape(n, true))).toBe(CAP)
      const { d } = deps({}, log(n))
      const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 6 })
      expect(out.ok && out.view === 'turns').toBe(true)
      if (!out.ok || out.view !== 'turns') return
      expect(size(out)).toBeLessThanOrEqual(CAP)
      expect(out.truncated).toBe(true)
      expect(out.turns.at(-1)!.turnIndex).toBe(6)
    })
    it('errors view: the same exact construction', () => {
      const calls = Array.from({ length: 320 }, (_, k) => ({ callId: `c${String(k)}`, name: 'tool_name', error: { code: 'E_CODE_VALUE_' + String(k) } }))
      const log = (n: number) => [turn(1, null, 'ok', [...calls, { callId: 'last', name: 'tool_name', error: { code: 'L'.repeat(n) } }])]
      const shape = (n: number, truncated: boolean) => ({ ok: true, session: 'm1', view: 'errors', errors: contextErrors(log(n), 1), truncated })
      const n = landOn(k => shape(k, false), 0, 12000)
      expect(size(shape(n, false))).toBe(CAP + 1)
      expect(size(shape(n, true))).toBe(CAP)
      const { d } = deps({}, log(n))
      const out = readObserverContext(d, 'obs', { session_id: 'm1', turns: 1, view: 'errors' })
      expect(out.ok && out.view === 'errors').toBe(true)
      if (!out.ok || out.view !== 'errors') return
      expect(size(out)).toBeLessThanOrEqual(CAP)
      expect(out.truncated).toBe(true)
      expect(out.errors.at(-1)!.code).toBe('L'.repeat(n))
    })
  })
  describe('the other side of the cap (#1152 review 7475227780): an answer of exactly CAP bytes is sent whole', () => {
    const CAP = OBSERVER_CONTEXT_RESPONSE_CAP
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
    /** The smallest n whose untruncated answer is exactly CAP bytes; fails the test if no n lands on it. */
    const landOn = (shape: (n: number) => unknown, from: number, to: number): number => {
      for (let n = from; n <= to; n += 1) if (size(shape(n)) === CAP) return n
      throw new Error('no padding lands on CAP')
    }
    it('turns view: an untruncated answer of exactly CAP bytes is not cut, and no turn is dropped', () => {
      const text = (n: number) => 'w '.repeat(Math.floor(n / 2)) + 'z'.repeat(n % 2)
      // The reply never ends in a space (a trailing space is trimmed away), so each step of n adds exactly one byte.
      const reply = (n: number) => n === 0 ? '' : 'w '.repeat(Math.floor((n - 1) / 2)) + (n % 2 === 0 ? 'zz' : 'z')
      const head = Array.from({ length: 5 }, (_, i) => turn(i + 1, { kind: 'a2a-direct', text: text(1999) }, text(1999)))
      const log = (n: number) => [...head, turn(6, { kind: 'a2a-direct', text: text(1999) }, reply(n))]
      const shape = (n: number) => ({ ok: true, session: 'm1', view: 'turns', turns: contextTurns(log(n), 6, AGENT), truncated: false })
      const n = landOn(shape, 0, 1999)
      expect(size(shape(n))).toBe(CAP)
      const { d } = deps({}, log(n))
      const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 6 })
      expect(out.ok && out.view === 'turns').toBe(true)
      if (!out.ok || out.view !== 'turns') return
      expect(out.truncated).toBe(false)
      expect(out.turns.map(r => r.turnIndex)).toEqual([1, 2, 3, 4, 5, 6])
      expect(size(out)).toBe(CAP)
    })
    it('errors view: an untruncated answer of exactly CAP bytes is not cut, and no failure is dropped', () => {
      const calls = Array.from({ length: 320 }, (_, k) => ({ callId: `c${String(k)}`, name: 'tool_name', error: { code: 'E_CODE_VALUE_' + String(k) } }))
      const log = (n: number) => [turn(1, null, 'ok', [...calls, { callId: 'last', name: 'tool_name', error: { code: 'L'.repeat(n) } }])]
      const shape = (n: number) => ({ ok: true, session: 'm1', view: 'errors', errors: contextErrors(log(n), 1), truncated: false })
      const n = landOn(shape, 0, 12000)
      expect(size(shape(n))).toBe(CAP)
      const { d } = deps({}, log(n))
      const out = readObserverContext(d, 'obs', { session_id: 'm1', turns: 1, view: 'errors' })
      expect(out.ok && out.view === 'errors').toBe(true)
      if (!out.ok || out.view !== 'errors') return
      expect(out.truncated).toBe(false)
      expect(out.errors).toHaveLength(321)
      expect(size(out)).toBe(CAP)
    })
  })
  it('N1: the errors view is cut to the cap too, dropping the oldest failures', () => {
    const fail = (n: number) => Array.from({ length: 40 }, (_, k) => ({ callId: `c${String(n)}-${String(k)}`, name: 'tool_' + 'x'.repeat(20), error: { code: 'E_' + 'Y'.repeat(30) } }))
    const log = Array.from({ length: 20 }, (_, i) => turn(i + 1, null, 'ok', fail(i)))
    const { d } = deps({}, log)
    const out = readObserverContext(d, 'obs', { session_id: 'm1', turns: 20, view: 'errors' })
    expect(out.ok && out.view === 'errors').toBe(true)
    if (!out.ok || out.view !== 'errors') return
    expect(out.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(OBSERVER_CONTEXT_RESPONSE_CAP)
    expect(out.errors.at(-1)!.turnIndex).toBe(20)
  })
  it('N2: a count below one reads nothing, never the whole log', () => {
    const log = [turn(1, { kind: 'a2a-direct', text: 'a' }, 'b', [{ callId: 'x', name: 'n', error: { code: 'E' } }])]
    for (const n of [0, -1, Number.NaN]) {
      expect(contextTurns(log, n, AGENT), String(n)).toEqual([])
      expect(contextErrors(log, n), String(n)).toEqual([])
    }
  })
})

describe('#931 R1b audit first', () => {
  it('writes one metadata row with the byte count of the answer, and never the text', () => {
    const { d, audits } = deps({}, [turn(1, { kind: 'a2a-direct', text: 'secret plan' }, 'reply text')])
    const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 2 })
    expect(audits).toEqual([{ kind: 'observer.context.read', team: 'alpha', actor: 'obs', target: 'm1', view: 'turns', turns: 2, bytes: Buffer.byteLength(JSON.stringify(out), 'utf8') }])
    expect(JSON.stringify(audits)).not.toMatch(/secret plan|reply text/)
  })
  it('a failed or throwing audit refuses the read and returns no text', () => {
    for (const audit of [() => false, () => { throw new Error('disk full') }]) {
      const { d } = deps({ audit })
      const out = readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns' })
      expect(out).toMatchObject({ ok: false, code: 'audit-unavailable' })
      expect(JSON.stringify(out)).not.toContain('do #12')
    }
  })
})

describe('a restricted seat is not read out', () => {
  const log = [turn(1, { kind: 'a2a-direct', text: 'MARKER-INPUT' }, 'MARKER-REPLY'), turn(2, { kind: 'a2a-direct', text: 'MARKER-MORE' }, 'MARKER-AGAIN')]
  const facts = () => ({ openTickets: [{ id: 't1', title: 'MARKER-TITLE', stage: null }], lastReport: { ticketId: 't1', state: 'working', summary: 'MARKER-REPORT', at: '2026-12-10T00:00:00.000Z' } })
  const held = (over: Partial<ObserverContextDeps> = {}) => deps({ restricted: s => s === 'm1', factsOf: facts, ...over }, log)

  it.each(['summary', 'turns', 'errors', undefined])('answers restricted in the %s view with the seat, its turns and when it was last active, and nothing anyone wrote', view => {
    const { d } = held()
    const out = readObserverContext(d, 'obs', { session_id: 'm1', ...(view !== undefined ? { view } : {}) })
    expect(out).toEqual({ ok: false, code: 'restricted', error: expect.any(String), session: 'm1', role: 'member', turnCount: 2, lastActivityAt: new Date(21).toISOString() })
    expect(JSON.stringify(out)).not.toContain('MARKER')
  })
  it('reads a seat that is not restricted as before, in every view', () => {
    const { d } = held()
    expect(JSON.stringify(readObserverContext(d, 'obs', { session_id: 'r1', view: 'turns' }))).toContain('MARKER-REPLY')
    expect(JSON.stringify(readObserverContext(d, 'obs', { session_id: 'r1' }))).toContain('MARKER-REPORT')
    expect(readObserverContext(d, 'obs', { session_id: 'r1', view: 'errors' })).toMatchObject({ ok: true, view: 'errors' })
  })
  it('does not ask the host for the seat\'s facts at all', () => {
    let asked = 0
    const { d } = held({ factsOf: () => { asked++; return { openTickets: [] } } })
    readObserverContext(d, 'obs', { session_id: 'm1' })
    expect(asked).toBe(0)
  })
  it('writes the audit row for it too, and gives nothing when the row cannot be written', () => {
    const { d, audits } = held()
    readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns', turns: 3 })
    expect(audits).toMatchObject([{ kind: 'observer.context.read', actor: 'obs', target: 'm1', view: 'turns', turns: 3 }])
    const refused = held({ audit: () => false })
    expect(readObserverContext(refused.d, 'obs', { session_id: 'm1' })).toEqual({ ok: false, code: 'audit-unavailable', error: expect.any(String) })
    const broken = held({ audit: () => { throw new Error('disk') } })
    expect(readObserverContext(broken.d, 'obs', { session_id: 'm1' })).toMatchObject({ code: 'audit-unavailable' })
  })
  it('says so with no log too, and treats a check that fails as restricted', () => {
    const { d } = held({ turnsOf: () => undefined })
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'turns' })).toMatchObject({ code: 'restricted', turnCount: null, lastActivityAt: null })
    const empty = deps({ restricted: () => true }, [])
    expect(readObserverContext(empty.d, 'obs', { session_id: 'm1' })).toMatchObject({ code: 'restricted', turnCount: 0, lastActivityAt: null })
    const failing = deps({ restricted: () => { throw new Error('unreadable') } }, log)
    const out = readObserverContext(failing.d, 'obs', { session_id: 'm1', view: 'turns' })
    expect(out).toMatchObject({ code: 'restricted' })
    expect(JSON.stringify(out)).not.toContain('MARKER')
  })
  it('still answers not-team and refuses bad arguments first, so nothing is learned about a session outside the team', () => {
    const { d } = deps({ restricted: () => true }, log)
    expect(readObserverContext(d, 'obs', { session_id: 'x1' })).toMatchObject({ code: 'not-team' })
    expect(readObserverContext(d, 'obs', { session_id: 'o1' })).toMatchObject({ code: 'not-team' })
    expect(readObserverContext(d, 'obs', { session_id: 'm1', view: 'everything' })).toMatchObject({ code: 'view' })
    expect(readObserverContext(d, 'obs', { session_id: 'm1', turns: 99 })).toMatchObject({ code: 'turns' })
  })
})

describe('#1259 only input whose author the host proves is shown', () => {
  const line = (kind: string, text: string) => ({ role: 'user' as const, text, origin: { kind }, time: 1 })
  const read = (...lines: ReturnType<typeof line>[]) => contextTurns([{ turn: 1, lines, toolCalls: [] }], 1, OBSERVER_VISIBLE_INPUT_KINDS)[0]!

  it('shows exactly two kinds: the team assistant\'s own line and the host\'s decision note', () => {
    expect([...OBSERVER_VISIBLE_INPUT_KINDS].sort()).toEqual(['a2a-team-assistant', 'consent-notice'])
    for (const kind of OBSERVER_VISIBLE_INPUT_KINDS) expect(read(line(kind, `from ${kind}`)), kind).toMatchObject({ inputKind: kind, inputText: `from ${kind}` })
  })

  it('hides every other kind: the owner, relayed dispatches and messages, results, timers, summaries, unknown', () => {
    for (const kind of ['user', 'a2a-owner-proxy', 'owner-delegate', 'a2a-relay', 'agent-message', 'subagent-settled', 'session-reference', 'tool-jobs', 'user-approval', 'schedule', 'goal', 'skill-invocation', 'compact-checkpoint', 'unknown', 'something-new']) {
      expect(read(line(kind, 'SECRET-WORDS')), kind).toMatchObject({ inputKind: kind, inputText: OWNER_INPUT_REDACTED })
    }
  })

  it('environment lines neither show nor hide: the other lines decide, and environment text never appears', () => {
    const env = [...OBSERVER_ENVIRONMENT_KINDS].map(kind => line(kind, `ENV-${kind}`))
    const shown = read(...env, line('a2a-team-assistant', 'please rebase'))
    expect(shown).toMatchObject({ inputKind: 'a2a-team-assistant', inputText: 'please rebase' })
    const hidden = read(...env, line('user', 'SECRET-WORDS'))
    expect(hidden).toMatchObject({ inputKind: 'user', inputText: OWNER_INPUT_REDACTED })
    expect(JSON.stringify([shown, hidden])).not.toMatch(/ENV-|SECRET/)
    expect(read(...env)).toMatchObject({ inputKind: null, inputText: null })
  })

  it('no kind is both environment and shown, and nothing that can carry a person\'s or another session\'s words is environment', () => {
    for (const kind of OBSERVER_ENVIRONMENT_KINDS) expect(OBSERVER_VISIBLE_INPUT_KINDS.has(kind), kind).toBe(false)
    for (const kind of ['user', 'a2a-relay', 'owner-delegate', 'compact-checkpoint', 'schedule', 'goal', 'tool-jobs', 'subagent-settled', 'agent-message', 'skill-invocation', 'user-approval']) expect(OBSERVER_ENVIRONMENT_KINDS.has(kind), kind).toBe(false)
  })

  it('one hidden line beside a shown one hides the whole turn, in either order', () => {
    for (const other of ['user', 'a2a-relay', 'compact-checkpoint']) {
      for (const lines of [[line('a2a-team-assistant', 'shown-words'), line(other, 'SECRET-WORDS')], [line(other, 'SECRET-WORDS'), line('consent-notice', 'shown-words')]]) {
        const row = read(...lines)
        expect(row.inputText).toBe(OWNER_INPUT_REDACTED)
        expect(JSON.stringify(row)).not.toMatch(/SECRET|shown-words/)
      }
    }
  })

  it('a shown line is still redacted for credentials', () => {
    expect(read(line('a2a-team-assistant', 'call it with Authorization: Bearer abcdefghijklmnop')).inputText).not.toContain('abcdefghijklmnop')
  })
})
