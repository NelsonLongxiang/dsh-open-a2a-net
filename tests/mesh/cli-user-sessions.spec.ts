// @vitest-environment node
/** #951 S1: `a2a-net user sessions / session read / session prompt` against a stub of the three routes (loopback only, a made-up delegate). */
import { mkdtempSync } from '../temp-dirs.ts'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cliEnv } from './harness.ts'

let server: Server, base = '', seen: Array<{ method: string; url: string; headers: Record<string, unknown>; body: string }> = [], answer: { status: number; body: unknown } = { status: 200, body: {} }, answers: unknown[] = [], identity = ''
const CLI = join(process.cwd(), 'cli/a2a.mjs')

beforeEach(async () => {
  seen = []; answer = { status: 200, body: {} }; answers = []
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      const payload = JSON.stringify(answers.length > 0 ? answers.shift() : answer.body)
      res.writeHead(answer.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  identity = mkdtempSync(join(tmpdir(), 'cli-user-sessions-'))
  mkdirSync(identity, { recursive: true })
  writeFileSync(join(identity, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_made-up-fixture', id: 'd-1', name: 'fixture' } } }))
})
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })

// Async on purpose: the stub server answers from this very process, which a synchronous spawn would block.
const run = (...args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise(resolve => {
  const child = spawn(process.execPath, [CLI, '--home', base, '--key', 'fixture-control-key', ...args], { env: cliEnv(identity) })
  let out = '', err = ''
  child.stdout.on('data', c => { out += String(c) }); child.stderr.on('data', c => { err += String(c) })
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
  child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }) })
})

describe('#1472 user member accept', () => {
  it.each(['on', 'off'])('sends %s to the owner-authenticated face', async action => {
    const id = 'session-0123456789abcdef'
    answer.body = { ok: true, id, accepting: action === 'on' }
    const r = await run('user', 'member', 'accept', action, id, '--json')
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/user/member/accept' })
    expect(JSON.parse(seen[0]!.body)).toEqual({ id, action })
  })
})

describe('#929 user ticket stop', () => {
  const id = 'ticket-929'
  const stopped = { id, ended: { by: 'human', outcome: 'stopped', reason: 'not needed', at: '2026-01-01T00:00:00.000Z' } }
  it('uses the existing team stop API and owner credentials, and reports the host-confirmed result', async () => {
    answer.body = { ok: true, ticket: stopped }
    const r = await run('user', 'ticket', 'stop', id, '--team', 'ops team', '--reason', 'not needed')
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/superagent' })
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'stop', teamId: 'ops team', ticket_id: id, reason: 'not needed' })
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture')
    expect(seen[0]!.headers['x-api-key']).toBe('fixture-control-key')
    expect(r.out).toContain('human/stopped')
    expect(r.out + r.err).not.toContain('dshod_')
  })
  it('accepts the full stopped ID returned for a ticket prefix', async () => {
    answer.body = { ok: true, ticket: stopped }
    const prefix = id.slice(0, 8)
    const result = await run('user', 'ticket', 'stop', '--team', 'ops', prefix, '--reason', 'done')
    expect(result.code).toBe(0)
    expect(result.out).toContain(id + '  human/stopped')
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ teamId: 'ops', ticket_id: prefix })
  })
  it('returns the actual persisted human stop record as JSON, including an already-stopped ticket', async () => {
    answer.body = { ok: true, ticket: stopped }
    const r = await run('user', 'ticket', 'stop', id, '--team', 'ops', '--reason', 'a later reason', '--json')
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toEqual(answer.body)
  })
  it.each([
    ['missing ticket', ['--team', 'ops', '--reason', 'why']],
    ['missing team', [id, '--reason', 'why']],
    ['missing reason', [id, '--team', 'ops']],
    ['empty reason', [id, '--team', 'ops', '--reason', '  ']],
    ['extra positional', [id, 'another', '--team', 'ops', '--reason', 'why']],
  ])('%s is a usage error before any request', async (_label, args) => {
    const r = await run('user', 'ticket', 'stop', ...args)
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
  it('can explicitly select the primary team with an empty team id', async () => {
    answer.body = { ok: true, ticket: stopped }
    expect((await run('user', 'ticket', 'stop', id, '--team', '', '--reason', 'why')).code).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ teamId: '', ticket_id: id })
  })
  it('preserves host refusals without retrying or reporting success', async () => {
    answer = { status: 403, body: { ok: false, code: 'owner-delegate-scope', error: 'outside the owner scope' } }
    const r = await run('user', 'ticket', 'stop', id, '--team', 'ops', '--reason', 'why', '--json')
    expect(r.code).toBe(1)
    expect(JSON.parse(r.out)).toMatchObject(answer.body)
    expect(seen).toHaveLength(1)
  })
  it.each([
    { ok: true },
    { ok: true, ticket: { ...stopped, id: 'different-ticket' } },
    { ok: true, ticket: { id, ended: { by: 'executor', outcome: 'completed' } } },
  ])('does not accept an unconfirmed stop, including in JSON mode', async body => {
    answer.body = body
    const r = await run('user', 'ticket', 'stop', id, '--team', 'ops', '--reason', 'why', '--json')
    expect(r.code).toBe(1)
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: 'stop-unconfirmed' })
    expect(seen).toHaveLength(1)
  })
})

describe('#929 / #965 user ticket priority', () => {
  const id = 'ticket-965'
  const confirmed = { ok: true, ticket_id: id, changed: true, priority: 'priority', member: 'seat-2', member_id: 'session-2222222222222222', queue: { priority: 'priority', reason: 'member-busy', member: 'seat-2' } }
  it('defaults to priority level, sends owner delegate + control key, and prints host-confirmed result', async () => {
    answer.body = confirmed
    const r = await run('user', 'ticket', 'priority', id, '--team', 'ops team', '--reason', 'fast-track')
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/superagent' })
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'priority', teamId: 'ops team', ticket_id: id, priority: 'priority', reason: 'fast-track' })
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture')
    expect(seen[0]!.headers['x-api-key']).toBe('fixture-control-key')
    expect(r.out).toContain('priority=priority')
    expect(r.out).toContain('member=seat-2')
    expect(r.out + r.err).not.toContain('dshod_')
  })
  it('supports --level normal, --member, --clear-member, --approval and --json', async () => {
    answer.body = { ok: true, ticket_id: id, changed: true, priority: 'normal', member: null, member_id: null }
    const r1 = await run('user', 'ticket', 'priority', id, '--team', 'ops', '--level', 'normal', '--clear-member', '--reason', 'demote', '--approval', 'card-42', '--json')
    expect(r1.code).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'priority', teamId: 'ops', ticket_id: id, priority: 'normal', member: null, reason: 'demote', approval: 'card-42' })
    expect(JSON.parse(r1.out)).toEqual(answer.body)

    seen = []
    answer.body = confirmed
    const r2 = await run('user', 'ticket', 'priority', id, '--team', '', '--member', 'seat-2', '--reason', 'take idle seat')
    expect(r2.code).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'priority', teamId: '', ticket_id: id, member: 'seat-2', reason: 'take idle seat' })
  })
  it.each([
    ['missing ticket', ['--team', 'ops', '--reason', 'why']],
    ['missing team', [id, '--reason', 'why']],
    ['missing reason', [id, '--team', 'ops']],
    ['empty reason', [id, '--team', 'ops', '--reason', '  ']],
    ['invalid level', [id, '--team', 'ops', '--level', 'urgent', '--reason', 'why']],
    ['member and clear-member', [id, '--team', 'ops', '--member', 's1', '--clear-member', '--reason', 'why']],
    ['blank member', [id, '--team', 'ops', '--member', ' ', '--reason', 'why']],
    ['extra positional', [id, 'extra', '--team', 'ops', '--reason', 'why']],
  ])('%s is a usage error before any request', async (_label, args) => {
    const r = await run('user', 'ticket', 'priority', ...args)
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
  it('preserves host refusals and rejects unconfirmed responses', async () => {
    answer = { status: 403, body: { ok: false, code: 'owner-delegate-scope', error: 'outside owner scope' } }
    const refused = await run('user', 'ticket', 'priority', id, '--team', 'ops', '--reason', 'why', '--json')
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out)).toMatchObject(answer.body)

    seen = []
    answer = { status: 200, body: { ok: true, ticket_id: 'other-ticket', priority: 'priority' } }
    const unconfirmed = await run('user', 'ticket', 'priority', id, '--team', 'ops', '--reason', 'why', '--json')
    expect(unconfirmed.code).toBe(1)
    expect(JSON.parse(unconfirmed.out)).toMatchObject({ ok: false, code: 'priority-unconfirmed' })
  })
})

describe('#965 user ticket release-slot', () => {
  const id = 'ticket-965'
  const sha = (c: string): string => c.repeat(40)
  const args = [id, '--team', 'ops team', '--operation-id', 'op-1', '--assignment', 'as-1', '--run', 'run-1', '--pr', 'owner/repo#7', '--head', sha('a'), '--base', sha('b'), '--tree', sha('c'), '--verdict', 'PASS', '--cleanup', '--reason', 'delivered']
  const body = { action: 'release-slot', teamId: 'ops team', operation_id: 'op-1', reason: 'delivered', ticket_id: id, assignment_id: 'as-1', run: 'run-1', evidence: { pr: 'owner/repo#7', head: sha('a'), base: sha('b'), tree: sha('c'), verdict: 'PASS', cleanup: true } }
  const confirmed = { ok: true, ticket_id: id, released: true, record: { operationId: 'op-1' } }
  it('sends the host payload with owner delegate + control key and prints the confirmed result', async () => {
    answer.body = confirmed
    const r = await run('user', 'ticket', 'release-slot', ...args)
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/superagent' })
    expect(JSON.parse(seen[0]!.body)).toEqual(body)
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture')
    expect(seen[0]!.headers['x-api-key']).toBe('fixture-control-key')
    expect(r.out).toContain('slot released')
    expect(r.out + r.err).not.toContain('dshod_')
  })
  it('passes --approval, returns the host record as JSON and marks an idempotent replay', async () => {
    answer.body = { ...confirmed, released: false, idempotent: true }
    const json = await run('user', 'ticket', 'release-slot', ...args, '--approval', 'card-9', '--json')
    expect(json.code).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ ...body, approval: 'card-9' })
    expect(JSON.parse(json.out)).toEqual(answer.body)
    expect((await run('user', 'ticket', 'release-slot', ...args)).out).toContain('already recorded')
  })
  it.each(['--team', '--operation-id', '--assignment', '--run', '--pr', '--head', '--base', '--tree', '--verdict', '--reason'])('without %s it is a usage error before any request', async name => {
    const at = args.indexOf(name)
    const r = await run('user', 'ticket', 'release-slot', ...args.slice(0, at), ...args.slice(at + 2))
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
  it('requires the explicit --cleanup statement', async () => {
    const r = await run('user', 'ticket', 'release-slot', ...args.filter(a => a !== '--cleanup'))
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
  it('preserves host refusals and rejects a reply for another operation', async () => {
    answer = { status: 200, body: { ok: false, code: 'stale-run', error: 'stale' } }
    const refused = await run('user', 'ticket', 'release-slot', ...args, '--json')
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out)).toMatchObject(answer.body as object)
    for (const other of [{ ...confirmed, record: { operationId: 'op-2' } }, { ...confirmed, ticket_id: 'other' }]) {
      answer = { status: 200, body: other }
      const r = await run('user', 'ticket', 'release-slot', ...args, '--json')
      expect(r.code).toBe(1)
      expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: 'release-slot-unconfirmed' })
    }
  })
})

describe('#1265 user ticket unbind-blocked', () => {
  const id = 'ticket-1265'
  const held = { ticketId: id, member: 'seat-1', assignmentId: 'as-1', run: 'run-1', at: '2026-01-01T00:00:00.000Z' }
  const state = (bindings: unknown[], parked: unknown[] = [], tickets: unknown[] = [{ id, stage: { stage: 'person', action: 'blocked' } }]) => ({ tickets, executor: { bindings, slots: [{ member: 'seat-1', parkedTickets: parked }] } })
  const done = { ok: true, ticket_id: id, unbound: true, member: 'Member One', record: { kind: 'unbind-blocked' } }
  const bound = { stage: { stage: 'person', action: 'blocked' }, seat: { member: 'seat-1', held: 'active', assignmentId: 'as-1', run: 'run-1' } }
  const free = { stage: { stage: 'person', action: 'blocked' }, seat: null }
  /** The state before the action, the host's answer to it, then the state after. */
  const script = (...bodies: unknown[]): void => { answers = bodies }
  const args = [id, '--team', 'ops team']

  it('reads the state, sends the control action with the owner proof, and prints the state before and after', async () => {
    script(state([held]), done, state([]))
    const r = await run('user', 'ticket', 'unbind-blocked', ...args, '--note', 'free the seat')
    expect(r.code).toBe(0)
    expect(seen.map(s => [s.method, s.url])).toEqual([
      ['GET', '/__dsh_a2a/superagent?teamId=ops%20team&only=tickets,executor&open=1&summary=1'],
      ['POST', '/__dsh_a2a/superagent'],
      ['GET', '/__dsh_a2a/superagent?teamId=ops%20team&only=tickets,executor&open=1&summary=1'],
    ])
    expect(JSON.parse(seen[1]!.body)).toEqual({ action: 'unbind-blocked', teamId: 'ops team', ticket_id: id, reason: 'free the seat' })
    expect(seen[1]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture')
    expect(seen[1]!.headers['x-api-key']).toBe('fixture-control-key')
    expect(r.out).toContain('before: person/blocked · seat seat-1 (active)')
    expect(r.out).toContain('after:  person/blocked · no seat')
    expect(r.out).toContain('unbound from Member One')
    expect(r.out + r.err).not.toContain('dshod_')
  })
  it('needs no note, passes --approval, accepts --reason, and returns both states as JSON', async () => {
    script(state([held], [held]), done, state([]))
    const json = await run('user', 'ticket', 'unbind-blocked', ...args, '--approval', 'card-4', '--json')
    expect(json.code).toBe(0)
    expect(JSON.parse(seen[1]!.body)).toEqual({ action: 'unbind-blocked', teamId: 'ops team', ticket_id: id, reason: 'unbound from a terminal', approval: 'card-4' })
    expect(JSON.parse(json.out)).toEqual({ ...done, before: { ...bound, seat: { ...bound.seat, held: 'parked' } }, after: free })
    seen = []
    script(state([held]), done, state([]))
    await run('user', 'ticket', 'unbind-blocked', ...args, '--reason', 'said as a reason')
    expect(JSON.parse(seen[1]!.body)).toMatchObject({ reason: 'said as a reason' })
  })
  it('says an already unbound ticket was already unbound', async () => {
    script(state([]), { ...done, unbound: false, record: undefined }, state([]))
    const r = await run('user', 'ticket', 'unbind-blocked', ...args)
    expect(r.code).toBe(0)
    expect(r.out).toContain('already unbound')
    expect(r.out).toContain('before: person/blocked · no seat')
  })
  it('exits nonzero on a host refusal, shows the state it found, and reads no second state', async () => {
    const refusal = { ok: false, code: 'not-blocked', error: 'it is working' }
    script(state([held], [], [{ id, stage: { stage: 'working' } }]), refusal)
    const r = await run('user', 'ticket', 'unbind-blocked', ...args)
    expect(r.code).toBe(1)
    expect(r.out).toContain('before: working · seat seat-1 (active)')
    expect(r.out).not.toContain('after:')
    expect(r.err).toContain('it is working')
    expect(seen).toHaveLength(2)
    script(state([held]), refusal)
    const json = await run('user', 'ticket', 'unbind-blocked', ...args, '--json')
    expect(json.code).toBe(1)
    expect(JSON.parse(json.out)).toEqual({ ...refusal, before: bound, after: null })
  })
  it('sends nothing when the state cannot be read first', async () => {
    script({ ok: false, error: 'no such team on this instance' })
    const r = await run('user', 'ticket', 'unbind-blocked', ...args)
    expect(r.code).toBe(1)
    expect(r.err).toContain('no such team on this instance')
    expect(seen.map(s => s.method)).toEqual(['GET'])
  })
  it('does not report success for a reply that confirms another ticket', async () => {
    for (const other of [{ ...done, ticket_id: 'other' }, { ok: true, ticket_id: id }]) {
      script(state([held]), other, state([held]))
      const r = await run('user', 'ticket', 'unbind-blocked', ...args, '--json')
      expect(r.code).toBe(1)
      expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: 'unbind-blocked-unconfirmed', before: bound, after: bound })
    }
  })
  it('keeps the host answer when the state cannot be read again', async () => {
    script(state([held]), done, { ok: false, error: 'busy' })
    const r = await run('user', 'ticket', 'unbind-blocked', ...args)
    expect(r.code).toBe(0)
    expect(r.out).toContain('after:  not read')
    expect(r.out).toContain('unbound from Member One')
  })
  it.each([['no ticket', ['--team', 'ops']], ['no team', [id]], ['an extra word', [...args, 'more']], ['a blank note', [...args, '--note', '  ']]])('is a usage error before any request: %s', async (_, argv) => {
    const r = await run('user', 'ticket', 'unbind-blocked', ...argv)
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
})

describe('#1438 user ticket end-stale-assignment', () => {
  const id = 'ticket-dormant'
  const args = [id, '--team', 'ops', '--operation-id', 'op-stale-1', '--run', 'run-7', '--reason', 'member session unloaded']
  const body = { action: 'end-stale-assignment', teamId: 'ops', ticket_id: id, run: 'run-7', operation_id: 'op-stale-1', reason: 'member session unloaded' }
  const confirmed = { ok: true, committed: true, reconciled: true, ended: true, ended_reason: 'stale', ticket_id: id, record: { operationId: 'op-stale-1', kind: 'stale-assignment' } }
  it('sends the host payload with owner delegate + control key and prints the confirmed result', async () => {
    answer.body = confirmed
    const r = await run('user', 'ticket', 'end-stale-assignment', ...args)
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('/__dsh_a2a/superagent')
    expect(JSON.parse(seen[0]!.body)).toEqual(body)
    expect(r.out).toContain(`${id}  stale assignment ended (stale)`)
  })
  it('passes --ended-reason, --approval and --json, and marks idempotent and pending replies', async () => {
    answer.body = { ...confirmed, ended_reason: 'superseded', idempotent: true, reconciled: false }
    const json = await run('user', 'ticket', 'end-stale-assignment', ...args, '--ended-reason', 'superseded', '--approval', 'card-11', '--force', '--json')
    expect(json.code).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ ...body, ended_reason: 'superseded', approval: 'card-11', force: true })
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, idempotent: true, reconciled: false })
    const txt = await run('user', 'ticket', 'end-stale-assignment', ...args, '--ended-reason', 'superseded')
    expect(txt.out).toContain('alignment pending')
    expect(txt.out).toContain('already recorded')
  })
  it('refuses unconfirmed replies and host refusals, and catches missing or bad flags locally', async () => {
    answer.body = { ok: false, code: 'stale-run', error: 'run mismatch' }
    const refused = await run('user', 'ticket', 'end-stale-assignment', ...args, '--json')
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out)).toMatchObject({ ok: false, code: 'stale-run' })
    answer.body = { ok: true, committed: true, ticket_id: 'other', record: { operationId: 'op-stale-1' } }
    const unconfirmed = await run('user', 'ticket', 'end-stale-assignment', ...args, '--json')
    expect(unconfirmed.code).toBe(1)
    expect(JSON.parse(unconfirmed.out)).toMatchObject({ ok: false, code: 'end-stale-assignment-unconfirmed' })
    seen = []
    expect((await run('user', 'ticket', 'end-stale-assignment', ...args, '--ended-reason', 'invalid')).code).toBe(2)
    expect((await run('user', 'ticket', 'end-stale-assignment', id, '--team', 'ops', '--run', 'run-7', '--reason', 'r')).code).toBe(2)
    expect(seen).toEqual([])
  })
})

describe('#965 user ticket supersede', () => {
  const id = 'ticket-old'
  const args = [id, '--team', 'ops', '--replacement', 'ticket-new', '--operation-id', 'op-2', '--run', 'run-9', '--shared-ref', 'owner/repo#7', '--reason', 'replaced']
  const body = { action: 'supersede', teamId: 'ops', operation_id: 'op-2', reason: 'replaced', old_ticket_id: id, old_run: 'run-9', new_ticket_id: 'ticket-new', shared_ref: 'owner/repo#7' }
  const confirmed = { ok: true, committed: true, reconciled: true, old_ticket_id: id, new_ticket_id: 'ticket-new', record: { operationId: 'op-2' } }
  it('sends the host payload with owner delegate + control key and prints the confirmed result', async () => {
    answer.body = confirmed
    const r = await run('user', 'ticket', 'supersede', ...args)
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(JSON.parse(seen[0]!.body)).toEqual(body)
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture')
    expect(r.out).toContain('superseded by ticket-new')
    expect(r.out).not.toContain('alignment pending')
    expect(r.out + r.err).not.toContain('dshod_')
  })
  it('passes --member, --level and --approval, and says when alignment is still pending', async () => {
    answer.body = { ...confirmed, reconciled: false, retry_reconcile: true }
    const r = await run('user', 'ticket', 'supersede', ...args, '--member', 'seat-2', '--level', 'priority', '--approval', 'card-3')
    expect(r.code).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ ...body, member: 'seat-2', priority: 'priority', approval: 'card-3' })
    expect(r.out).toContain('alignment pending')
  })
  it.each(['--team', '--replacement', '--operation-id', '--run', '--shared-ref', '--reason'])('without %s it is a usage error before any request', async name => {
    const at = args.indexOf(name)
    const r = await run('user', 'ticket', 'supersede', ...args.slice(0, at), ...args.slice(at + 2))
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
  it.each([[['--level', 'urgent']], [['--member', ' ']], [['extra']]])('%j is a usage error before any request', async extra => {
    const r = await run('user', 'ticket', 'supersede', ...args, ...extra)
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
  it('does not accept a reply that does not confirm this commit', async () => {
    for (const other of [{ ...confirmed, committed: false }, { ...confirmed, new_ticket_id: 'other' }, { ...confirmed, old_ticket_id: 'other' }, { ok: true }]) {
      answer = { status: 200, body: other }
      const r = await run('user', 'ticket', 'supersede', ...args, '--json')
      expect(r.code).toBe(1)
      expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: 'supersede-unconfirmed' })
    }
  })
})

describe('user sessions', () => {
  it('lists with the team filter, sends the delegate and the key, and prints one line per session', async () => {
    answer.body = { ok: true, count: 2, truncated: false, sessions: [{ id: 'session-0123456789abcdef', name: '席位一', joined: true, live: true, archived: false, role: 'member', status: 'idle', queued: 2 }, { id: 'session-aaaaaaaaaaaaaaaa', name: 'x', joined: false, live: false, archived: true, role: null }] }
    const r = await run('user', 'sessions', '--team', 'ops team')
    expect(r.code).toBe(0)
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/__dsh_a2a/user/sessions?team=ops%20team' })
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture'); expect(seen[0]!.headers['x-api-key']).toBe('fixture-control-key')
    expect(r.out).toContain('session-0123456789abcdef  live'); expect(r.out).toContain('idle q2'); expect(r.out).toContain('session-aaaaaaaaaaaaaaaa'); expect(r.out).not.toContain('dshod_')
  })
})

describe('user sessions of a host where something waits for its owner', () => {
  it('prints each with the address that opens it there, before the sessions', async () => {
    const link = '/__dsh_a2a_nexus/?pairing=', until = Date.UTC(2026, 11, 30)
    answer.body = { ok: true, count: 0, truncated: false, sessions: [], clicks: [{ id: 'p-1', kind: 'terminal', name: 'laptop', code: 'ABCD-EFGH', scope: ['*'], days: 30, since: 0, until, link: `${link}p-1` }, { id: 'pair_0123456789abcdef', kind: 'host', name: 'other', since: 0, until, link: `${link}pair_0123456789abcdef` }] }
    const { code, out } = await run('user', 'sessions'), home = /^ {2}waits for your press: the program "laptop", code ABCD-EFGH, until 2026-12-30T00:00:00\.000Z: (http:\/\/\S+)\/__dsh_a2a_nexus\/\?pairing=p-1$/m.exec(out)?.[1]
    expect(code).toBe(0); expect(home).toBeDefined()
    expect(out).toContain(`  waits for your press: the host "other" until 2026-12-30T00:00:00.000Z: ${home!}${link}pair_0123456789abcdef\n`)
  })
})

describe('user session read', () => {
  it('passes the cursor, the page size and the cut, prints each entry with its index and the way to the older page', async () => {
    answer.body = { ok: true, id: 'session-0123456789abcdef', total: 45, from: 25, to: 45, stale: false, entries: [{ i: 25, role: 'user', text: '问 25' }, { i: 26, role: 'assistant', text: '答 26' }] }
    const r = await run('user', 'session', 'read', 'session-0123456789abcdef', '--before', '45', '--limit', '20', '--chars', '900')
    expect(r.code).toBe(0)
    expect(seen[0]!.url).toBe('/__dsh_a2a/user/session?id=session-0123456789abcdef&before=45&limit=20&chars=900')
    expect(r.out).toContain('entries 25–44 of 45'); expect(r.out).toContain('older: --before 25'); expect(r.out).toContain('[25] user: 问 25')
    expect(r.out).not.toContain('已截断：只能读尾窗')
  })
  it('prints a truncation notice line in text mode when tailOnly is true, while preserving raw JSON under --json', async () => {
    answer.body = { ok: true, id: 'session-0123456789abcdef', total: 12, from: 9, to: 12, stale: false, tailOnly: true, entries: [{ i: 9, role: 'user', text: '尾窗 9' }] }
    const text = await run('user', 'session', 'read', 'session-0123456789abcdef')
    expect(text.code).toBe(0)
    expect(text.out.split('\n')).toContain('已截断：只能读尾窗')
    expect(text.out).toContain('[9] user: 尾窗 9')

    const json = await run('user', 'session', 'read', 'session-0123456789abcdef', '--json')
    expect(json.code).toBe(0)
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, tailOnly: true, from: 9, to: 12, total: 12 })
  })
  it('a refusal is printed and exits non-zero; without an id it is a usage error (exit 2) and sends nothing', async () => {
    answer = { status: 404, body: { ok: false, code: 'no-log', error: 'no log artifact for this session' } }
    expect((await run('user', 'session', 'read', 'session-dddddddddddddddd')).code).toBe(1)
    seen = []
    expect((await run('user', 'session', 'read')).code).toBe(2); expect(seen).toEqual([])
  })
})

describe('user session stop', () => {
  it('posts the id and idempotency key and reports an idle seat', async () => {
    const id = 'session-0123456789abcdef'
    answer.body = { ok: true, id, stopped: false }
    const result = await run('user', 'session', 'stop', id, '--request-id', 'cancel-1')
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toMatchObject({ stopped: false })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/user/session/stop' })
    expect(JSON.parse(seen[0]!.body)).toEqual({ id, request_id: 'cancel-1' })
  })
})

describe('user session prompt', () => {
  it('--steer sends mode steer with the text after -- (a text that starts with a dash is fine) and the request id', async () => {
    answer.body = { ok: true, id: 'session-0123456789abcdef', mode: 'steer', delivered: 'steered' }
    const r = await run('user', 'session', 'prompt', 'session-0123456789abcdef', '--steer', '--request-id', 'r-1', '--', '--先看', '#12', '的评审')
    expect(r.code).toBe(0); expect(r.out).toContain('steered to session-0123456789abcdef')
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/user/session/prompt' })
    expect(JSON.parse(seen[0]!.body)).toEqual({ id: 'session-0123456789abcdef', mode: 'steer', text: '--先看 #12 的评审', request_id: 'r-1' })
  })
  it('--queue sends mode queue; a replay is said so', async () => {
    answer.body = { ok: true, id: 'session-0123456789abcdef', mode: 'queue', delivered: 'queued', replayed: true }
    const r = await run('user', 'session', 'prompt', 'session-0123456789abcdef', '--queue', '--', '稍后')
    expect(JSON.parse(seen[0]!.body).mode).toBe('queue'); expect(r.out).toContain('queued to'); expect(r.out).toContain('replayed')
  })
  it.each([['neither', []], ['both', ['--steer', '--queue']]])('%s of --steer and --queue is a usage error and sends nothing', async (_n, flags) => {
    const r = await run('user', 'session', 'prompt', 'session-0123456789abcdef', ...flags, '--', '内容')
    expect(r.code).toBe(2); expect(seen).toEqual([])
  })
  it('no text is a usage error; a refusal from the host exits non-zero with its code', async () => {
    expect((await run('user', 'session', 'prompt', 'session-0123456789abcdef', '--steer')).code).toBe(2); expect(seen).toEqual([])
    answer = { status: 409, body: { ok: false, code: 'not-live', error: 'the session is joined but not running' } }
    const r = await run('user', 'session', 'prompt', 'session-aaaaaaaaaaaaaaaa', '--steer', '--', 'x')
    expect(r.code).toBe(1); expect(r.err + r.out).toContain('not running')
  })
  it('the help names the three commands', async () => {
    const r = await run('help')
    expect(r.out + r.err).toContain('user session prompt <id> (--steer|--queue|--wake)')
    expect(r.out + r.err).toContain('user session state <id>')
    expect(r.out + r.err).toContain('user ticket priority --team ID <ticket id>')
    expect(r.out + r.err).toContain('user ticket stop --team ID <ticket id> --reason TEXT')
    expect(r.out + r.err).toContain('user ticket release-slot --team ID <ticket id>')
    expect(r.out + r.err).toContain('user ticket supersede --team ID <old ticket id>')
    expect(r.out + r.err).toContain('user ticket unbind-blocked --team ID <ticket id> [--note TEXT]')
    expect(r.out + r.err).toContain('user ticket end-stale-assignment --team ID <ticket id> --operation-id ID --run RUN --reason TEXT')
  })
  it('the help names skip as a delivery score, like the command itself does (#1244)', async () => {
    const r = await run('help')
    expect(r.out + r.err).toContain('user score <number> <1-5|skip> "<reason>" [--feedback TEXT] [--team ID]')
  })
})

describe('#951 S1 user session state', () => {
  const id = 'session-0123456789abcdef'
  it('reads the seat state with the delegate and the key, and prints status and inbox counts by kind', async () => {
    answer.body = { ok: true, id, live: true, status: 'running', inbox: { nextTurn: 2, nextStep: 1, total: 3, kinds: { 'a2a-owner-proxy': 2, 'superagent-input': 1 } } }
    const r = await run('user', 'session', 'state', id)
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'GET', url: `/__dsh_a2a/user/session/state?id=${id}` })
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture'); expect(seen[0]!.headers['x-api-key']).toBe('fixture-control-key')
    expect(r.out).toContain(`${id} · live · status running`)
    expect(r.out).toContain('inbox: next turn 2, next step 1, total 3 (a2a-owner-proxy 2, superagent-input 1)')
    expect(r.out).not.toContain('unknown')
    expect(r.out + r.err).not.toContain('dshod_')
  })
  it('a count or status the host could not read is printed as unknown, never as zero', async () => {
    answer.body = { ok: true, id, live: true, inbox: { nextTurn: 0 }, available: false }
    const r = await run('user', 'session', 'state', id)
    expect(r.code).toBe(0)
    expect(r.out).toContain('status unknown')
    expect(r.out).toContain('inbox: next turn 0, next step unknown, total unknown')
    expect(r.out).toContain('unknown, not zero')
  })
  it('a seat that is joined but not live says so', async () => {
    answer.body = { ok: true, id, live: false, inbox: {}, available: false }
    expect((await run('user', 'session', 'state', id)).out).toContain(`${id} · not live · status unknown`)
  })
  it('--json prints the host reply unchanged', async () => {
    answer.body = { ok: true, id, live: true, status: 'idle', inbox: { nextTurn: 0, nextStep: 0, total: 0, kinds: {} } }
    const r = await run('user', 'session', 'state', id, '--json')
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toEqual(answer.body)
  })
  it('a refusal exits 1 and sends one request; without an id, or with an extra word, it is a usage error that sends nothing', async () => {
    answer = { status: 404, body: { ok: false, code: 'unknown-session', error: 'no such session on this host' } }
    const refused = await run('user', 'session', 'state', 'session-dddddddddddddddd')
    expect(refused.code).toBe(1)
    expect(seen).toHaveLength(1)
    seen = []
    expect((await run('user', 'session', 'state')).code).toBe(2)
    expect((await run('user', 'session', 'state', id, 'extra')).code).toBe(2)
    expect(seen).toEqual([])
  })
})

describe('#951 S1 user session prompt --wake (the host mode trigger)', () => {
  const id = 'session-0123456789abcdef'
  it('sends mode trigger with the text after -- and reports what woken observed, without asking for a resend', async () => {
    answer.body = { ok: true, id, mode: 'trigger', delivered: 'steered', status: 'idle', woken: true }
    const r = await run('user', 'session', 'prompt', id, '--wake', '--request-id', 't-1', '--', '醒一下，看', '#12')
    expect(r.code).toBe(0)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/user/session/prompt' })
    expect(JSON.parse(seen[0]!.body)).toEqual({ id, mode: 'trigger', text: '醒一下，看 #12', request_id: 't-1' })
    expect(r.out).toContain(`steered to ${id}`)
    expect(r.out).toContain('woken: yes')
  })
  it('woken false is printed as one observation, not as a failure: exit 0 and no second request', async () => {
    answer.body = { ok: true, id, mode: 'trigger', delivered: 'steered', woken: false }
    const r = await run('user', 'session', 'prompt', id, '--wake', '--', '在吗')
    expect(r.code).toBe(0)
    expect(r.out).toContain('woken: not seen (one observation only; the line was delivered, do not resend)')
    expect(seen).toHaveLength(1)
  })
  it('a busy seat is refused by the host: exit 1, one request, no retry', async () => {
    answer = { status: 409, body: { ok: false, code: 'busy', error: 'trigger requires an idle session' } }
    const r = await run('user', 'session', 'prompt', id, '--wake', '--json', '--', '在吗')
    expect(r.code).toBe(1)
    expect(JSON.parse(r.out)).toMatchObject({ code: 'busy' })
    expect(seen).toHaveLength(1)
  })
  it('steer and queue lines never print a woken line', async () => {
    answer.body = { ok: true, id, mode: 'steer', delivered: 'steered', woken: true }
    expect((await run('user', 'session', 'prompt', id, '--steer', '--', 'x')).out).not.toContain('woken')
  })
  it('ticket ack --trigger ID still takes its value: --wake did not take over that flag', async () => {
    const r = await run('ticket', 'ack', '--trigger', 'trig-1', '--', 'ok')
    expect(r.err).not.toContain('usage: a2a ticket ack')
  })
  it.each([
    ['--wake with --steer', ['--wake', '--steer']],
    ['--wake with --queue', ['--wake', '--queue']],
    ['all three', ['--wake', '--steer', '--queue']],
    ['none', []],
  ])('%s is a usage error that sends nothing', async (_label, flags) => {
    const r = await run('user', 'session', 'prompt', id, ...flags, '--', 'x')
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
})

describe('#951 S1b user session release', () => {
  const sid = 'session-bbbbbbbbbbbbbbbb'
  const rel = 'release-11111111-2222-3333-4444-555555555555'
  const row = (state: string, extra: Record<string, unknown> = {}) => ({ release: rel, id: sid, when: 'idle:30', then: 'steer', state, expires_at: '2026-12-08T09:00:00.000Z', chars: 6, sha256: 'a'.repeat(64), ...extra })
  it('arm sends action, seat, mode, condition, expiry, request id and the text after --, and prints the release', async () => {
    answer.body = { ok: true, ...row('armed') }
    const r = await run('user', 'session', 'release', 'arm', sid, '--steer', '--when', 'idle:30', '--expires-hours', '12', '--request-id', 'r-9', '--', '--醒了先看', '#12')
    expect(r.code, r.err).toBe(0)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/__dsh_a2a/user/session/release' })
    expect(seen[0]!.headers['x-dsh-owner-delegate']).toBe('dshod_made-up-fixture')
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'arm', id: sid, then: 'steer', when: 'idle:30', text: '--醒了先看 #12', expires_hours: 12, request_id: 'r-9' })
    expect(r.out).toContain(`armed ${rel} for ${sid}`); expect(r.out).toContain('idle:30 → steer  armed'); expect(r.out).not.toContain('dshod_')
  })
  it('--wake arms mode trigger; without --expires-hours none is sent; a replay is said so', async () => {
    answer.body = { ok: true, ...row('armed', { then: 'trigger', when: 'at:2026-12-07T12:00:00.000Z' }), replayed: true }
    const r = await run('user', 'session', 'release', 'arm', sid, '--wake', '--when', 'at:2026-12-07T12:00:00Z', '--', '稍后')
    expect(r.code, r.err).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'arm', id: sid, then: 'trigger', when: 'at:2026-12-07T12:00:00Z', text: '稍后' })
    expect(r.out).toContain('replayed')
  })
  it.each([
    ['no mode', [sid, '--when', 'idle:30', '--', 'x']],
    ['two modes', [sid, '--steer', '--queue', '--when', 'idle:30', '--', 'x']],
    ['no --when', [sid, '--steer', '--', 'x']],
    ['no text', [sid, '--steer', '--when', 'idle:30']],
    ['bad --expires-hours', [sid, '--steer', '--when', 'idle:30', '--expires-hours', 'soon', '--', 'x']],
  ])('arm with %s is a usage error and sends nothing', async (_n, args) => {
    const r = await run('user', 'session', 'release', 'arm', ...args)
    expect(r.code).toBe(2); expect(seen).toEqual([])
  })
  it('a refused arm exits non-zero with the host error and code', async () => {
    answer = { status: 400, body: { ok: false, code: 'when', error: 'use idle:10..1440 or an ISO at: time between 5 minutes and 7 days ahead and before expiry' } }
    const r = await run('user', 'session', 'release', 'arm', sid, '--queue', '--when', 'idle:5', '--', 'x')
    expect(r.code).toBe(1); expect(r.err).toContain('idle:10..1440')
  })
  it('withdraw sends the release id and prints the withdrawn row; a release no longer armed is refused', async () => {
    answer.body = { ok: true, ...row('withdrawn') }
    const r = await run('user', 'session', 'release', 'withdraw', rel)
    expect(r.code, r.err).toBe(0)
    expect(JSON.parse(seen[0]!.body)).toEqual({ action: 'withdraw', release: rel })
    expect(r.out).toContain(`withdrew ${rel}`); expect(r.out).toContain('withdrawn')
    answer = { status: 409, body: { ok: false, code: 'not-armed', error: 'the release is no longer armed' } }
    const again = await run('user', 'session', 'release', 'withdraw', rel, '--json')
    expect(again.code).toBe(1); expect(JSON.parse(again.out)).toMatchObject({ ok: false, code: 'not-armed' })
    seen = []
    expect((await run('user', 'session', 'release', 'withdraw')).code).toBe(2); expect(seen).toEqual([])
  })
  it('list reads all releases or one seat\'s, one line each with its finish code', async () => {
    answer.body = { ok: true, releases: [row('armed'), row('failed', { release: 'release-99999999-2222-3333-4444-555555555555', code: 'not-live' })] }
    const all = await run('user', 'session', 'release', 'list')
    expect(all.code, all.err).toBe(0)
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/__dsh_a2a/user/session/releases' })
    expect(all.out).toContain('2 releases'); expect(all.out).toContain('failed'); expect(all.out).toContain('(not-live)')
    seen = []; answer.body = { ok: true, releases: [] }
    const one = await run('user', 'session', 'release', 'list', sid)
    expect(seen[0]!.url).toBe(`/__dsh_a2a/user/session/releases?id=${sid}`); expect(one.out).toContain(`0 releases for ${sid}`)
  })
  it('M8 (reviews 7482481919, 7488153808): the text output of list, arm and withdraw never carries the wake text, even if the host were to send it (--json passes the host answer through unchanged)', async () => {
    const SECRET = 'SECRET-WAKE-TEXT-do-not-print'
    answer.body = { ok: true, releases: [row('armed', { text: SECRET, body: SECRET })] }
    const listed = await run('user', 'session', 'release', 'list')
    expect(listed.code, listed.err).toBe(0)
    expect(listed.out).toContain('1 release'); expect(listed.out).toContain(rel)
    expect(listed.out + listed.err).not.toContain(SECRET)
    answer.body = { ok: true, ...row('armed', { text: SECRET }) }
    const armed = await run('user', 'session', 'release', 'arm', sid, '--steer', '--when', 'idle:30', '--', 'x')
    expect(armed.code, armed.err).toBe(0)
    expect(armed.out + armed.err).not.toContain(SECRET)
    answer.body = { ok: true, ...row('withdrawn', { text: SECRET, body: SECRET }) }
    const withdrawn = await run('user', 'session', 'release', 'withdraw', rel)
    expect(withdrawn.code, withdrawn.err).toBe(0)
    expect(withdrawn.out).toContain('withdrew')
    expect(withdrawn.out + withdrawn.err).not.toContain(SECRET)
  })
  it('an unknown release subcommand is a usage error and sends nothing', async () => {
    const r = await run('user', 'session', 'release', 'fire', rel)
    expect(r.code).toBe(2); expect(seen).toEqual([])
  })
})
