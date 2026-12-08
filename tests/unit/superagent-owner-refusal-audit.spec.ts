// @vitest-environment node
/**
 * #1213: the owner-delegate surface keeps a trace of its 401/403 refusals (time, route, code, credential fingerprint; never a
 * token, a query string or a body), bounded in rate and size, apart from the accepted-use audit, whose lines stay as they were.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { issueOwnerDelegate, OwnerDelegates } from '../../src/superagent/host/owner-delegate.ts'
import { OwnerRefusalAudit, credentialFingerprint, REFUSAL_FILE_MAX_BYTES, REFUSAL_MAX_PER_WINDOW } from '../../src/superagent/host/owner-refusal-audit.ts'
import { browserOwnerProof, configureOwnerDelegates, configureOwnerRefusalAudit, keepControlRefusal } from '../../src/superagent/host/owner-proof.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'

type Req = Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>
const browser = { browserPeer: { id: 'browser-owner' }, admit: () => ({ peer: { id: 'browser-owner' } }) }
const reject = (status: 401 | 403) => ({ browserPeer: { id: 'browser-owner' }, admit: () => ({ rejection: status }) })

function rig(opts: { now?: () => Date; limits?: ConstructorParameters<typeof OwnerRefusalAudit>[2] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sa-1213-'))
  const store = join(dir, 'owner-delegates.json'), auditPath = join(dir, 'owner-delegates-audit.jsonl'), refusalPath = join(dir, 'owner-refusals-audit.jsonl')
  let n = 0
  const issue = (scope?: readonly OwnerAction[], at = new Date()) => issueOwnerDelegate(store, 'Market', 1, {
    read: path => { try { return readFileSync(path, 'utf8') } catch { return undefined } }, write: (path, text) => writeFileSync(path, text),
    random: () => ({ token: 'secret-token-' + (++n), id: String(n) }), now: () => at,
  }, scope)
  const trace = new OwnerRefusalAudit(refusalPath, opts.now, opts.limits)
  const book = new OwnerDelegates(store, auditPath)
  configureOwnerDelegates(book)
  configureOwnerRefusalAudit(trace)
  const rows = (path = refusalPath): Array<Record<string, unknown>> => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : []
  const req = (method: string, url: string, headers: Record<string, string> = {}): Req => ({ method, url, headers })
  return { dir, issue, trace, rows, req, auditPath, refusalPath, store }
}

afterEach(() => { configureOwnerDelegates(undefined); configureOwnerRefusalAudit(undefined) })

describe('#1213 what a refusal leaves', () => {
  it('a token the book does not know: one line with time, route, code, reason and the token\'s fingerprint, and nothing a reader could replay', () => {
    const t = rig()
    const request = t.req('POST', '/__dsh_a2a/superagent/decisions?api_key=QUERY-SECRET&x=1', { 'x-dsh-owner-delegate': 'guessed-token-value', 'content-type': 'application/json' })
    expect(browserOwnerProof(browser, request)).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    const rows = t.rows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), status: 403, code: 'owner-delegate', reason: 'unknown', method: 'POST', path: '/__dsh_a2a/superagent/decisions', cred: 'delegate', fp: credentialFingerprint('guessed-token-value') })
    expect(rows[0]!.fp).toMatch(/^[0-9a-f]{12}$/)
    const text = readFileSync(t.refusalPath, 'utf8')
    for (const secret of ['guessed-token-value', 'QUERY-SECRET', 'api_key', 'content-type']) expect(text).not.toContain(secret)
    if (process.platform !== 'win32') expect(statSync(t.refusalPath).mode & 0o777).toBe(0o600)
  })

  it.each(['unknown', 'revoked', 'expired'] as const)('a %s delegate token is 403 owner-delegate with its reason', reason => {
    const t = rig()
    const issued = t.issue(undefined, reason === 'expired' ? new Date(Date.now() - 3 * 86_400_000) : new Date())
    if (reason === 'revoked') writeFileSync(t.store, readFileSync(t.store, 'utf8').replace('"revokedAt": null', '"revokedAt": "2026-01-01T00:00:00.000Z"'))
    const token = reason === 'unknown' ? 'never-issued' : issued.token
    expect(browserOwnerProof(browser, t.req('GET', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': token }))).toMatchObject({ ok: false, status: 403 })
    expect(t.rows()).toEqual([expect.objectContaining({ status: 403, code: 'owner-delegate', reason, fp: credentialFingerprint(token) })])
  })

  it('a scoped token outside its scope, on an unmapped route, and an unscoped token on a delegation-only action are 403 owner-delegate-scope', () => {
    const t = rig()
    const scoped = t.issue(['session.list']).token
    const legacy = t.issue().token
    expect(browserOwnerProof(browser, t.req('POST', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': scoped }))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    expect(browserOwnerProof(browser, t.req('GET', '/__dsh_a2a/nowhere', { 'x-dsh-owner-delegate': scoped }))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    expect(browserOwnerProof(browser, t.req('POST', '/__dsh_a2a/superagent/deliverables', { 'x-dsh-owner-delegate': legacy }))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    expect(t.rows().map(r => [r.status, r.code, r.reason])).toEqual([[403, 'owner-delegate-scope', 'action-not-in-scope'], [403, 'owner-delegate-scope', 'unmapped-route'], [403, 'owner-delegate-scope', 'deliverable.score']])
  })

  it.each([[401, 'no-login'], [403, 'origin-check']] as const)('the browser login refused %s is an owner-proof line; with no credential the line says so', (status, reason) => {
    const t = rig()
    expect(browserOwnerProof(reject(status), t.req('POST', '/__dsh_a2a/superagent/decisions'))).toMatchObject({ ok: false, status, code: 'owner-proof' })
    expect(t.rows()).toEqual([expect.objectContaining({ status, code: 'owner-proof', reason, cred: 'none' })])
    expect(t.rows()[0]).not.toHaveProperty('fp')
  })

  it('an admitted API peer is 403 owner-proof not-browser-peer, and a control key it presented is fingerprinted, not kept', () => {
    const t = rig()
    const api = { browserPeer: { id: 'browser-owner' }, admit: () => ({ peer: { id: 'api-owner' } }) }
    expect(browserOwnerProof(api, t.req('POST', '/__dsh_a2a/superagent/decisions', { 'x-api-key': 'the-control-key' }))).toMatchObject({ status: 403, code: 'owner-proof' })
    expect(t.rows()).toEqual([expect.objectContaining({ status: 403, code: 'owner-proof', reason: 'not-browser-peer', cred: 'control-key', fp: credentialFingerprint('the-control-key') })])
    expect(readFileSync(t.refusalPath, 'utf8')).not.toContain('the-control-key')
  })

  it('what is not an authentication or authorization refusal leaves nothing: an unavailable service (503), a malformed delegation header (400)', () => {
    const t = rig()
    expect(browserOwnerProof(undefined, t.req('POST', '/__dsh_a2a/superagent/decisions'))).toMatchObject({ status: 503 })
    const token = t.issue().token
    expect(browserOwnerProof(browser, t.req('POST', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': token, 'x-dsh-on-behalf-of': 'not json' }))).toMatchObject({ status: 400, code: 'on-behalf-of' })
    expect(t.rows()).toEqual([])
  })
})

describe('#1213 what stays as it was', () => {
  it('an accepted use writes its one accepted-use line as before and no refusal line; a refusal writes nothing to the accepted-use file', () => {
    const t = rig()
    const token = t.issue().token
    expect(browserOwnerProof(browser, t.req('GET', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': token }))).toEqual({ ok: true })
    expect(browserOwnerProof(browser, t.req('GET', '/__dsh_a2a/superagent/decisions'))).toEqual({ ok: true })
    const used = t.rows(t.auditPath)
    expect(used).toHaveLength(1)
    expect(Object.keys(used[0]!).sort()).toEqual(['action', 'at', 'id', 'method', 'name', 'path'])
    expect(t.rows()).toEqual([])
    expect(browserOwnerProof(browser, t.req('GET', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': 'bad' }))).toMatchObject({ status: 403 })
    expect(t.rows(t.auditPath)).toEqual(used)
    expect(t.rows()).toHaveLength(1)
  })

  it('with no trace configured a refusal is the same refusal and nothing is written', () => {
    const t = rig()
    configureOwnerRefusalAudit(undefined)
    expect(browserOwnerProof(browser, t.req('GET', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': 'bad' }))).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    expect(existsSync(t.refusalPath)).toBe(false)
  })

  it('a trace that cannot be written, or that throws, never changes the refusal', () => {
    const t = rig()
    configureOwnerRefusalAudit(new OwnerRefusalAudit(join(t.dir, 'missing-dir', 'x.jsonl')))
    expect(browserOwnerProof(browser, t.req('GET', '/x', { 'x-dsh-owner-delegate': 'bad' }))).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    configureOwnerRefusalAudit({ record: () => { throw new Error('disk gone') } })
    expect(browserOwnerProof(reject(401), t.req('GET', '/x'))).toMatchObject({ ok: false, status: 401, code: 'owner-proof' })
  })
})

describe('#1213 bounds', () => {
  it('keeps one line per request however many layers refuse it', () => {
    const t = rig()
    const request = t.req('GET', '/__dsh_a2a/superagent/decisions', { 'x-dsh-owner-delegate': 'bad' })
    browserOwnerProof(browser, request); browserOwnerProof(browser, request)
    keepControlRefusal(request, 403, 'owner-delegate-scope')
    expect(t.rows()).toHaveLength(1)
  })

  it('writes at most the window\'s share, counts the rest, and says how many were left out when the next window opens', () => {
    let at = Date.parse('2026-12-07T10:00:00.000Z')
    const t = rig({ now: () => new Date(at), limits: { maxPerWindow: 3, windowMs: 1000 } })
    for (let i = 0; i < 5; i++) browserOwnerProof(browser, t.req('GET', '/x', { 'x-dsh-owner-delegate': 'bad-' + i }))
    expect(t.rows()).toHaveLength(3)
    at += 1000
    browserOwnerProof(browser, t.req('GET', '/x', { 'x-dsh-owner-delegate': 'later' }))
    const rows = t.rows()
    expect(rows).toHaveLength(5)
    expect(rows[3]).toMatchObject({ event: 'refusals-dropped', dropped: 2, windowMs: 1000 })
    expect(rows[4]).toMatchObject({ code: 'owner-delegate', fp: credentialFingerprint('later') })
    expect(REFUSAL_MAX_PER_WINDOW).toBe(30)
  })

  it('moves a full file to .1, replacing the older one: two files, never more, each about the bound', () => {
    let at = Date.parse('2026-12-07T10:00:00.000Z')
    const t = rig({ now: () => new Date((at += 61_000)), limits: { maxBytes: 600, maxPerWindow: 5 } })
    for (let i = 0; i < 40; i++) browserOwnerProof(browser, t.req('GET', '/x', { 'x-dsh-owner-delegate': 'bad-' + i }))
    const files = readdirSync(t.dir).filter(name => name.startsWith('owner-refusals-audit'))
    expect(files.sort()).toEqual(['owner-refusals-audit.jsonl', 'owner-refusals-audit.jsonl.1'])
    for (const name of files) expect(statSync(join(t.dir, name)).size).toBeLessThan(600 + 260)
    expect(REFUSAL_FILE_MAX_BYTES).toBe(1024 * 1024)
  })
})

describe('#1213 the control layer', () => {
  it('keeps a control-route refusal of the owner surface (a delegate token presented, or a route the scopes name) and no other', () => {
    const t = rig()
    keepControlRefusal(t.req('GET', '/__dsh_a2a/state', { 'x-dsh-owner-delegate': 'tok' }), 401, 'control-key-missing')
    keepControlRefusal(t.req('GET', '/__dsh_a2a/user/sessions'), 401, 'control-key-missing')
    keepControlRefusal(t.req('POST', '/__dsh_a2a/user/session/prompt?id=x', { 'x-api-key': 'wrong' }), 403, 'untrusted-origin')
    keepControlRefusal(t.req('GET', '/__dsh_a2a/state'), 401, 'control-key-missing')
    keepControlRefusal(t.req('GET', '/__dsh_a2a/state', { 'x-api-key': 'wrong' }), 403, 'untrusted-origin')
    expect(t.rows().map(r => [r.status, r.code, r.path, r.cred])).toEqual([
      [401, 'control-key-missing', '/__dsh_a2a/state', 'delegate'],
      [401, 'control-key-missing', '/__dsh_a2a/user/sessions', 'none'],
      [403, 'untrusted-origin', '/__dsh_a2a/user/session/prompt', 'control-key'],
    ])
  })
})
