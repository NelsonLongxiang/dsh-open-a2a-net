// @vitest-environment node
/** Actual face registration and two independent gates; isolated in-memory request/response adapters. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DeliverableBook } from '../../src/superagent/host/deliverables.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { issueOwnerDelegate, OWNER_DELEGATE_HEADER, OwnerDelegates } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces, superagentFaceRefusalNext, type SuperagentFaceDeps } from '../../src/faces/superagent.ts'
const ID = '12345678abcdefabcdefabcdefabcdef', AT = '2026-11-25T00:00:00Z'
let delegateStorePath = ''
let delegateSeq = 0
const issueDelegate = (name: string, scope?: readonly import('../../src/superagent/host/owner-delegate-scope.ts').OwnerAction[]) =>
  issueOwnerDelegate(delegateStorePath, name, 7, {
    read: p => existsSync(p) ? readFileSync(p, 'utf8') : undefined,
    write: (p, text) => writeFileSync(p, text, 'utf8'),
    random: () => { const n = ++delegateSeq; return { id: `dlg-${n}`, token: `tok-${n}-${name}` } },
    now: () => new Date(),
  }, scope)
beforeEach(() => { const dir = mkdtempSync(join(tmpdir(), 'delivery-face-')); delegateStorePath = join(dir, 'delegates.json'); configureOwnerDelegates(new OwnerDelegates(delegateStorePath, join(dir, 'audit.jsonl'))) })
afterEach(() => { configureOwnerDelegates(undefined) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-face-ledger-')), book = new DeliverableBook(join(dir, 'deliverables.json'))
  book.complete(book.prepare({ deliverableId: ID, ticketIds: [ID], team: 'primary', memberSession: 'member', seatId: 'seat', start: AT, at: AT, reportingTicket: ID, assignmentId: 'a', input: { result: 'file.txt', to: 'owner' }, reworkEvents: [] }))
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const score = vi.fn((proof, id, value, reason, feedback) => book.score(proof, 'primary', id, value, reason ?? '', feedback ?? ''))
  const skip = vi.fn((proof, id, reason, feedback) => book.skip(proof, 'primary', id, reason, feedback ?? ''))
  const ownerCheck = vi.fn((req: IncomingMessage) => req.headers.cookie === 'owner-test=1' ? { peer: { id: 'owner' } } : { rejection: 401 })
  const team = { deliverables: book, deliverableRows: () => book.list(), scoreDeliverable: score, skipDeliverable: skip }
  const deps = { ctx: { effect: (use: () => unknown) => use(), get: () => ({ browserPeer: { id: 'owner' }, admit: ownerCheck }) },
    config: { team: 'test' }, superagentHost: team, superagentTeams: { get: (id = '') => id === '' ? team : undefined },
    controlRoute: (use: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => {
      if (req.headers['x-control-test'] !== 'yes') { res.writeHead(403); res.end(JSON.stringify({ ok: false, code: 'control' })); return }
      use(req, res)
    },
    readJsonBody: (req: unknown, _res: unknown, use: (body: unknown) => void) => use((req as { body: unknown }).body),
  } as unknown as SuperagentFaceDeps
  registerSuperagentFaces({ register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(route.path, route.handler); return () => {} } } as never, deps)
  const send = (method: string, body?: unknown, headers: Record<string, string> = {}) => {
    let status = 0, data: any
    const req = { method, url: '/__dsh_a2a/superagent/deliverables', headers: { 'x-control-test': 'yes', ...headers }, body } as unknown as IncomingMessage
    routes.get(req.url!)!(req, { writeHead: (n: number) => { status = n }, end: (s: string) => { data = JSON.parse(s) } } as unknown as ServerResponse)
    return { status, data }
  }
  return { routes, send, book, score, skip, ownerCheck }
}
describe('delivery ledger face registration', () => {
  it('registers the route and allows GET through the control gate alone', () => {
    const f = fixture(); expect(f.routes.has('/__dsh_a2a/superagent/deliverables')).toBe(true)
    expect(f.send('GET')).toMatchObject({ status: 200, data: { ok: true, deliverables: [{ deliverableId: ID }] } })
    expect(f.ownerCheck).not.toHaveBeenCalled()
    expect(f.send('GET', undefined, { 'x-control-test': 'no' })).toMatchObject({ status: 403 })
  })
  it('requires owner proof in addition to control proof before a POST can score', () => {
    const f = fixture(), body = { id: ID, score: 5, reason: 'accepted' }
    expect(f.send('POST', body)).toMatchObject({ status: 401, data: { ok: false } })
    expect(f.score).not.toHaveBeenCalled()
    expect(f.send('POST', body, { cookie: 'owner-test=1', 'x-control-test': 'no' })).toMatchObject({ status: 403 })
    expect(f.send('POST', body, { cookie: 'owner-test=1' })).toMatchObject({ status: 200, data: { ok: true } })
    expect(f.book.list()[0]!.ownerScore).toBe(5)
  })
  it('refuses invalid bodies, scores, methods and unknown teams without scoring', () => {
    const f = fixture()
    for (const body of [null, [], { id: ID, score: 0 }, { id: ID, score: 3.5 }, { id: ID, score: '5' }, { teamId: 4, id: ID, score: 5 }]) expect(f.send('POST', body, { cookie: 'owner-test=1' }).status).toBe(400)
    expect(f.send('DELETE').status).toBe(405)
    expect(f.send('POST', { teamId: 'other', id: ID, score: 5 }, { cookie: 'owner-test=1' }).status).toBe(404)
    expect(f.score).not.toHaveBeenCalled()
  })
  it('supports disposition: skip (#1244) with mandatory reason and identical owner/deliverable.score auth gates', () => {
    const f = fixture(), body = { id: ID, disposition: 'skip', reason: '中间过程单，不参与计分' }
    // Unauthenticated & control-missing refuse
    expect(f.send('POST', body)).toMatchObject({ status: 401, data: { ok: false } })
    expect(f.send('POST', body, { cookie: 'owner-test=1', 'x-control-test': 'no' })).toMatchObject({ status: 403 })
    // Validation errors: missing/blank reason returns code:'reason' with concrete next step; unknown disposition or score+disposition returns code:'score'
    expect(f.send('POST', { id: ID, disposition: 'skip' }, { cookie: 'owner-test=1' })).toMatchObject({ status: 400, data: { ok: false, code: 'reason', next: superagentFaceRefusalNext('reason'), error: expect.stringMatching(/nonblank reason/) } })
    expect(f.send('POST', { id: ID, disposition: 'skip', reason: '   ' }, { cookie: 'owner-test=1' })).toMatchObject({ status: 400, data: { ok: false, code: 'reason', next: superagentFaceRefusalNext('reason'), error: expect.stringMatching(/nonblank reason/) } })
    expect(f.send('POST', { id: ID, disposition: 'other', reason: 'why' }, { cookie: 'owner-test=1' })).toMatchObject({ status: 400, data: { ok: false, code: 'score' } })
    expect(f.send('POST', { id: ID, score: 4, disposition: 'skip', reason: 'both' }, { cookie: 'owner-test=1' })).toMatchObject({ status: 400, data: { ok: false, code: 'score' } })
    // Unscoped legacy delegate and non-score scoped delegate cannot skip
    const legacy = issueDelegate('legacy-agent')
    const wrongScope = issueDelegate('reader', ['team.read'])
    expect(f.send('POST', body, { [OWNER_DELEGATE_HEADER]: legacy.token })).toMatchObject({ status: 403, data: { ok: false, code: 'owner-delegate-scope' } })
    expect(f.send('POST', body, { [OWNER_DELEGATE_HEADER]: wrongScope.token })).toMatchObject({ status: 403, data: { ok: false, code: 'owner-delegate-scope' } })
    expect(f.skip).not.toHaveBeenCalled()
    // Explicit deliverable.score delegate succeeds and marks disposition: skip with ownerScore/scoredAt/scoredBy unset
    const scorer = issueDelegate('grader', ['deliverable.score'])
    expect(f.send('POST', body, { [OWNER_DELEGATE_HEADER]: scorer.token })).toMatchObject({ status: 200, data: { ok: true, deliverable: { disposition: 'skip', ownerReason: '中间过程单，不参与计分', skippedBy: `delegate:${scorer.record.id}` } } })
    expect(f.book.list()[0]!.ownerScore).toBeUndefined()
    expect(f.book.list()[0]!.scoredAt).toBeUndefined()
    expect(f.book.list()[0]!.scoredBy).toBeUndefined()
    expect(f.book.list()[0]!.skippedAt).toBeTruthy()
    expect(f.book.list()[0]!.disposition).toBe('skip')
    // Browser owner can subsequently score it 4, clearing disposition/skippedAt/skippedBy
    expect(f.send('POST', { id: ID, score: 4, reason: '复核改为正式交付' }, { cookie: 'owner-test=1' })).toMatchObject({ status: 200, data: { ok: true, deliverable: { ownerScore: 4, scoredBy: 'browser-owner' } } })
    expect(f.book.list()[0]!.disposition).toBeUndefined()
    expect(f.book.list()[0]!.skippedAt).toBeUndefined()
    expect(f.book.list()[0]!.skippedBy).toBeUndefined()
    expect(f.book.list()[0]!.ownerScore).toBe(4)
  })
})
