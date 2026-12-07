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

let server: Server, base = '', seen: Array<{ method: string; url: string; headers: Record<string, unknown>; body: string }> = [], answer: { status: number; body: unknown } = { status: 200, body: {} }, identity = ''
const CLI = join(process.cwd(), 'cli/a2a.mjs')

beforeEach(async () => {
  seen = []; answer = { status: 200, body: {} }
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      const payload = JSON.stringify(answer.body)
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

describe('user session read', () => {
  it('passes the cursor, the page size and the cut, prints each entry with its index and the way to the older page', async () => {
    answer.body = { ok: true, id: 'session-0123456789abcdef', total: 45, from: 25, to: 45, stale: false, entries: [{ i: 25, role: 'user', text: '问 25' }, { i: 26, role: 'assistant', text: '答 26' }] }
    const r = await run('user', 'session', 'read', 'session-0123456789abcdef', '--before', '45', '--limit', '20', '--chars', '900')
    expect(r.code).toBe(0)
    expect(seen[0]!.url).toBe('/__dsh_a2a/user/session?id=session-0123456789abcdef&before=45&limit=20&chars=900')
    expect(r.out).toContain('entries 25–44 of 45'); expect(r.out).toContain('older: --before 25'); expect(r.out).toContain('[25] user: 问 25')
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
