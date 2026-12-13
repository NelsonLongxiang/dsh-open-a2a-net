// @vitest-environment node
/**
 * An approved outbound request whose route the home host refused: the reason the CLI printed on stdout (--json writes
 * nothing to stderr) reaches the ticket with the task id it used, and a refusal for a deposit that is not online there is
 * repaired once — publish, then one more route — since the host refused before any dispatch.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { A2aSource, cliRefusal } from '../../src/superagent/host/a2a-source.ts'
import { OutboundRequests } from '../../src/superagent/host/outbound.ts'
import { forwardScope } from '../../src/outbound-scope.ts'
import { KV } from '../../src/superagent/a2a-watch.ts'

const quiet = { info: () => {}, warn: () => {} }
const exited = (args: string[], out: Record<string, unknown>) => Object.assign(new Error(`a2a-net ${args[0] ?? ''} exited 1: `), { exitCode: 1, stdout: JSON.stringify(out) })
const DEPOSIT = { ok: false, code: -32000, task_id: 'direct-ec79f7226b29', delivered: false, error: 'No live DSH session node accepts team "dsh/420a84a3" and no cold joined session matches it. — not forwarded: caller is not an online local CLI deposit', next: 'run `a2a-net publish` to renew this CLI deposit on its home host, then send again with a new task id' }

function source(run: (args: string[]) => Promise<string>, enabled = true) {
  const calls: string[][] = []
  const dir = mkdtempSync(join(tmpdir(), 'sa-outsend-'))
  const a2a = new A2aSource({
    dir, homeUrl: () => 'http://127.0.0.1:1', apiKey: () => undefined, enabled: () => enabled,
    receive: () => 'accepted' as never, ticket: () => undefined, logger: quiet,
    run: async args => { calls.push(args); return await run(args) },
  })
  return { a2a, calls, dir }
}
const admitted = JSON.stringify({ admitted: true, rule: 'canvas-shared' })

describe('the CLI refusal on stdout', () => {
  it('names the error, the next step and the task id; a non-JSON stdout is kept as it is', () => {
    expect(cliRefusal(JSON.stringify(DEPOSIT))).toMatchObject({ error: DEPOSIT.error, task: 'direct-ec79f7226b29' })
    expect(cliRefusal(JSON.stringify(DEPOSIT)).summary).toContain('next: run `a2a-net publish`')
    expect(cliRefusal('plain words').summary).toBe('plain words')
    expect(cliRefusal(undefined).summary).toBe('no reason given')
  })
})

describe('askReview on a refused route', () => {
  it('a deposit refusal renews the deposit and sends once more; the second task id is the one returned', async () => {
    let routes = 0
    const { a2a, calls } = source(async args => {
      if (args[0] === 'admission') return admitted
      if (args[0] === 'publish') return '{}'
      routes += 1
      if (routes === 1) throw exited(args, DEPOSIT)
      return JSON.stringify({ delivered: true, task_id: 'direct-second00001' })
    })
    await expect(a2a.askReview('dsh/420a84a3', 'text')).resolves.toBe('direct-second00001')
    expect(calls.map(c => c[0])).toEqual(['admission', 'route', 'publish', 'route'])
    expect(calls[2]).toEqual(['publish', '--owes'])
    expect(typeof a2a.context.state.get(KV.renewedAt)).toBe('number')
  })
  it('still refused after renewing: the error carries the reason and the task id, and there is no third route', async () => {
    const { a2a, calls } = source(async args => {
      if (args[0] === 'admission') return admitted
      if (args[0] === 'publish') return '{}'
      throw exited(args, { ...DEPOSIT, task_id: 'direct-again000001' })
    })
    const error = await a2a.askReview('dsh/420a84a3', 'text').catch((e: unknown) => e) as Error & { task?: string }
    expect(error.message).toContain('not an online local CLI deposit')
    expect(error.message).toContain('after renewing the deposit')
    expect(error.task).toBe('direct-again000001')
    expect(calls.filter(c => c[0] === 'route')).toHaveLength(2)
  })
  it('any other refusal is not retried and keeps its reason', async () => {
    const { a2a, calls } = source(async args => {
      if (args[0] === 'admission') return admitted
      throw exited(args, { ok: false, delivered: false, task_id: 'direct-other000001', error: 'not forwarded: target is outside sender scope: x' })
    })
    const error = await a2a.askReview('dsh/420a84a3', 'text').catch((e: unknown) => e) as Error & { task?: string }
    expect(error.message).toContain('outside sender scope')
    expect(error.task).toBe('direct-other000001')
    expect(calls.map(c => c[0])).toEqual(['admission', 'route'])
  })
  it('an unbound signature is its own refusal: no renewal, no second route', async () => {
    const { a2a, calls } = source(async args => {
      if (args[0] === 'admission') return admitted
      throw exited(args, { ...DEPOSIT, error: 'No live DSH session node accepts team "dsh/420a84a3". — not forwarded: caller has no bound CLI signature on this host (unsigned, signed by another identity, or an OriginClaim bound to an origin this host does not list); renewing the deposit does not change this' })
    })
    const error = await a2a.askReview('dsh/420a84a3', 'text').catch((e: unknown) => e) as Error
    expect(error.message).toContain('no bound CLI signature')
    expect(calls.map(c => c[0])).toEqual(['admission', 'route'])
  })
  it('the CLI runs carry the published origin as the claim audience', async () => {
    const seen: NodeJS.ProcessEnv[] = []
    const a2a = new A2aSource({
      dir: mkdtempSync(join(tmpdir(), 'sa-outaud-')), homeUrl: () => 'http://127.0.0.1:1', apiKey: () => undefined, claimAudience: () => 'http://lan.example:13080', enabled: () => true,
      receive: () => 'accepted' as never, ticket: () => undefined, logger: quiet,
      run: async (_args, env) => { seen.push(env); return admitted },
    })
    await a2a.askReview('dsh/420a84a3', 'text')
    expect(seen[0]).toMatchObject({ A2A_HOME: 'http://127.0.0.1:1', A2A_CLAIM_AUDIENCE: 'http://lan.example:13080' })
  })
  it('a failed renewal says so and does not route again', async () => {
    const { a2a, calls } = source(async args => {
      if (args[0] === 'admission') return admitted
      if (args[0] === 'publish') throw new Error('a2a-net publish exited 1: home unreachable')
      throw exited(args, DEPOSIT)
    })
    const error = await a2a.askReview('dsh/420a84a3', 'text').catch((e: unknown) => e) as Error
    expect(error.message).toContain('deposit renewal failed')
    expect(calls.filter(c => c[0] === 'route')).toHaveLength(1)
  })
})

describe('persisted single-use approved attempts', () => {
  const sender = 'superagent-team/0123456789abcdef', task = 'out-fixed-attempt'
  function held(run: (args: string[]) => Promise<string>) {
    const x = source(run)
    const home = join(x.dir, 'team-cli')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'cli.json'), JSON.stringify({ handle: sender }))
    return x
  }
  it('does not silently renew or mint another task after a failed durable route', async () => {
    const x = held(async args => { throw exited(args, { ...DEPOSIT, task_id: task, delivery: 'not-sent' }) })
    const failure = await x.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender).catch(e => e)
    expect(failure).toMatchObject({ task, delivery: 'not-sent' })
    expect(x.calls).toEqual([['route', 'beta/aaaaaaaa', '--json', '--task', task, '--', 'original']])
  })
  it('unknown acceptance, pending, malformed success and mismatched task cannot become positive send evidence', async () => {
    for (const result of [
      { delivered: true, acceptance: 'unknown', task_id: task },
      { routed: true, task_id: task, prior: { status: 'pending' } },
      { task_id: task },
      { delivered: true, task_id: 'another-task' },
    ]) {
      const x = held(async () => JSON.stringify(result))
      const failure = await x.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender).catch(e => e)
      expect(failure).toMatchObject({ task })
      expect(failure).not.toHaveProperty('delivery', 'not-sent')
      expect(x.calls).toHaveLength(1)
    }
    const x = held(async args => { throw exited(args, { ...DEPOSIT, delivery: 'not-sent', task_id: 'another-task' }) })
    const failure = await x.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender).catch(e => e)
    expect(failure).not.toHaveProperty('delivery', 'not-sent')
  })
  it('requires the same held identity before route and returns an exact confirmed task unchanged', async () => {
    const x = held(async () => JSON.stringify({ delivered: true, task_id: task }))
    await expect(x.a2a.askApproved('beta/aaaaaaaa', 'original', task, 'superagent-team/fedcba9876543210')).rejects.toMatchObject({ task, delivery: 'not-sent' })
    expect(x.calls).toHaveLength(0)
    await expect(x.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender)).resolves.toBe(task)
    expect(x.calls).toHaveLength(1)
  })
  it('does not route an approved CLI target after its local admission is revoked', async () => {
    const address = 'worker/0123456789abcdef'
    let linked = true
    const x = held(async () => JSON.stringify(linked ? { admitted: true, rule: 'remote-ref-cli' } : { admitted: false }))
    await expect(x.a2a.admitsOutboundCli(address)).resolves.toBe(true)
    linked = false
    await expect(x.a2a.askApproved(address, 'original', task, sender)).rejects.toMatchObject({ task, delivery: 'not-sent' })
    expect(x.calls).toEqual([['admission', address, '--json'], ['admission', address, '--json']])
  })
  it('contradictory accepted or unsettled output never counts as not-sent', () => {
    for (const contradiction of [{ routed: true }, { delivered: true }, { code: -32005 }, { task_status: 'TASK_STATE_DELIVERED' }, { acceptance: 'unknown' }]) {
      expect(cliRefusal(JSON.stringify({ error: 'no', task_id: task, delivery: 'not-sent', ...contradiction }))).not.toHaveProperty('delivery')
    }
  })
  it('#1338: definitive wire refusals mark refused without not-sent; uncertain/contradictory/mismatched outputs stay unknown', async () => {
    // Local peer refusal (no task_id echoed, e.g. [superagent-member-inbound])
    const localRefusal = { error: '[superagent-member-inbound] a team member takes work only as assignments from the team\'s executor', code: -32000, team: 'beta/aaaaaaaa', task_status: 'TASK_STATE_FAILED', next: 'send to team canvas' }
    expect(cliRefusal(JSON.stringify(localRefusal))).toMatchObject({ refused: true, error: localRefusal.error })
    expect(cliRefusal(JSON.stringify(localRefusal))).not.toHaveProperty('delivery')
    const xLocal = held(async args => { throw exited(args, localRefusal) })
    const localErr = await xLocal.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender).catch(e => e)
    expect(localErr).toMatchObject({ task, refused: true })
    expect(localErr.delivery).toBeUndefined()

    // Forwarded remote peer refusal (task_id echoed, code -32004, TASK_STATE_FAILED)
    const remoteRefusal = { error: 'No live DSH session node — forwarding to "beta/aaaaaaaa" failed: http://peer: [superagent-member-inbound] ...', code: -32004, task_id: task, team: 'beta/aaaaaaaa', task_status: 'TASK_STATE_FAILED' }
    expect(cliRefusal(JSON.stringify(remoteRefusal))).toMatchObject({ refused: true, task })
    const xRemote = held(async args => { throw exited(args, remoteRefusal) })
    const remoteErr = await xRemote.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender).catch(e => e)
    expect(remoteErr).toMatchObject({ task, refused: true })
    expect(remoteErr.delivery).toBeUndefined()

    // Payload too large (-32001) without task_status is also a definitive refusal
    expect(cliRefusal(JSON.stringify({ error: 'payload too large', code: -32001 }))).toMatchObject({ refused: true })

    // Home pre-dispatch not-sent stays delivery:not-sent (recoverable), NOT refused
    expect(cliRefusal(JSON.stringify({ ...DEPOSIT, task_id: task, delivery: 'not-sent', task_status: 'TASK_STATE_FAILED' }))).toMatchObject({ delivery: 'not-sent' })
    expect(cliRefusal(JSON.stringify({ ...DEPOSIT, task_id: task, delivery: 'not-sent', task_status: 'TASK_STATE_FAILED' }))).not.toHaveProperty('refused')

    // Uncertain / contradictory / non-JSON / missing-error outputs MUST NOT set refused
    for (const uncertain of [
      JSON.stringify({ error: 'direct request failed before confirmation', code: -32000, task_status: 'TASK_STATE_FAILED', acceptance: 'unknown' }),
      JSON.stringify({ error: 'maybe inserted', code: -32000, task_status: 'TASK_STATE_FAILED', acceptance: 'inserted' }),
      JSON.stringify({ error: 'conflict', code: -32000, task_status: 'TASK_STATE_FAILED', delivered: true }),
      JSON.stringify({ error: 'conflict', code: -32000, task_status: 'TASK_STATE_FAILED', routed: true }),
      JSON.stringify({ error: 'timeout', code: -32005, task_status: 'TASK_STATE_FAILED' }),
      JSON.stringify({ error: 'replay', code: -32003, task_status: 'TASK_STATE_FAILED', replay: true }),
      JSON.stringify({ error: 'replay', code: -32000, task_status: 'TASK_STATE_FAILED', received: true }),
      JSON.stringify({ error: 'ledger commit failed', code: -32011, task_status: 'TASK_STATE_FAILED' }),
      JSON.stringify({ task_status: 'TASK_STATE_FAILED' }),
      'not json',
      '',
    ]) {
      expect(cliRefusal(uncertain)).not.toHaveProperty('refused')
    }

    // Mismatched task_id on a wire refusal MUST NOT mark this attempt refused
    const xMismatch = held(async args => { throw exited(args, { ...remoteRefusal, task_id: 'other-task' }) })
    const mismatchErr = await xMismatch.a2a.askApproved('beta/aaaaaaaa', 'original', task, sender).catch(e => e)
    expect(mismatchErr).toMatchObject({ task })
    expect(mismatchErr.refused).toBeUndefined()
    expect(mismatchErr.delivery).toBeUndefined()
  })
})
describe('the outbound record of a refused send', () => {
  it('keeps the reason and the task id; the ticket note names both', async () => {
    const note = vi.fn()
    const ask = vi.fn(async (_address: string, _text: string, task?: string) => { throw Object.assign(new Error('a2a-net route refused: not forwarded: caller is not an online local CLI deposit'), { task, delivery: 'not-sent' }) })
    const out = new OutboundRequests({ path: join(mkdtempSync(join(tmpdir(), 'sa-outrec-')), 'outbound.json'), ask, note, logger: quiet, now: () => '2026-11-12T00:00:00.000Z' })
    out.waiting('c1', 't1', 'dsh/420a84a3', '请补材料', 'session-m')
    await expect(out.decided('c1', true, 'team', () => '成本补材料')).resolves.toBeUndefined()
    const task = ask.mock.calls[0]![2]!
    expect(task).toMatch(/^out-/)
    expect(out.list()[0]).toMatchObject({ state: 'failed', task, attempts: [expect.objectContaining({ task, delivery: 'not-sent' })] })
    expect(out.list()[0]!.error).toContain('not an online local CLI deposit')
    expect(String(note.mock.calls[0]![1])).toContain('task ' + task)
    // A trustworthy original-task receipt vetoes retry, even when a not-sent record conflicts with it.
    out.received({ meta: { receiptFor: task, proof: 'origin-claim', settlement: 'settled' }, text: 'x', at: 'now' } as never)
    expect(out.list()[0]!.state).toBe('answered')
  })
})

describe('owner ruling 2026-11-12: an approved card is the team identity\'s sender scope for its address, while it is sent', () => {
  it('authorizes only during the send of an approved card, only its address (a canvas target without its owner suffix too)', async () => {
    let during: boolean[] = []
    let out!: OutboundRequests
    const ask = vi.fn(async () => { during = [out.authorizes('dsh/420a84a3'), out.authorizes('dsh/canvas/fin'), out.authorizes('dsh/canvas/fin@0123abcd'), out.authorizes('dsh/99999999')]; return 'direct-ok0000001' })
    out = new OutboundRequests({ path: join(mkdtempSync(join(tmpdir(), 'sa-outauth-')), 'outbound.json'), ask, note: () => {}, logger: quiet, now: () => '2026-11-12T00:00:00.000Z' })
    out.waiting('c1', 't1', 'dsh/420a84a3', '请补材料', 'session-m')
    expect(out.authorizes('dsh/420a84a3')).toBe(false)
    await out.decided('c1', true, 'team', () => '成本')
    expect(during).toEqual([true, false, false, false])
    expect(out.authorizes('dsh/420a84a3')).toBe(false)

    out.waiting('c2', 't1', 'dsh/canvas/fin@0123abcd', '请补材料', 'session-m')
    const seen: boolean[] = []
    ask.mockImplementationOnce(async () => { seen.push(out.authorizes('dsh/canvas/fin'), out.authorizes('dsh/canvas/fin@0123abcd')); return 'direct-ok0000002' })
    await out.decided('c2', true, 'team', () => '成本')
    expect(seen).toEqual([true, true])
  })
  it('a declined card authorizes nothing; a failed send closes the window as well', async () => {
    let during = false
    let out!: OutboundRequests
    const ask = vi.fn(async () => { during = out.authorizes('dsh/420a84a3'); throw new Error('refused') })
    out = new OutboundRequests({ path: join(mkdtempSync(join(tmpdir(), 'sa-outauth2-')), 'outbound.json'), ask, note: () => {}, logger: quiet, now: () => '2026-11-12T00:00:00.000Z' })
    out.waiting('c1', 't1', 'dsh/420a84a3', 'x', 'session-m')
    await out.decided('c1', false, 'team', () => '')
    expect(ask).not.toHaveBeenCalled()
    out.waiting('c2', 't1', 'dsh/420a84a3', 'x', 'session-m')
    await out.decided('c2', true, 'team', () => '')
    expect(during).toBe(true)
    expect(out.authorizes('dsh/420a84a3')).toBe(false)
  })
  it('forwardScope: the card answers for the identity it names; anyone else, or no card, runs the ordinary scope', async () => {
    const scope = vi.fn(async () => ({ ok: false as const, error: 'outside sender scope' }))
    const card = (handle: string, team: string): boolean => handle === 'superagent-team/abc' && team === 'dsh/420a84a3'
    await expect(forwardScope(card, scope, 'superagent-team/abc', 'dsh/420a84a3')).resolves.toEqual({ ok: true })
    expect(scope).not.toHaveBeenCalled()
    await expect(forwardScope(card, scope, 'superagent-team/abc', 'dsh/99999999')).resolves.toMatchObject({ ok: false })
    await expect(forwardScope(card, scope, 'ops-cli/xyz', 'dsh/420a84a3')).resolves.toMatchObject({ ok: false })
    expect(scope).toHaveBeenCalledTimes(2)
  })
})
