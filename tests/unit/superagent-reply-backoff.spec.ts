import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { failedReplyRetry, validReplyRetry } from '../../src/superagent/host/reply-backoff.ts'
const T0 = Date.parse('2026-11-25T10:00:00Z')
async function fixture(home = mkdtempSync(join(tmpdir(), 'reply-backoff-')), initial = T0) {
  let clock = initial, down = true
  const calls: string[][] = [], warnings: unknown[][] = []
  const host = new SuperagentHost({ home, canvasTeam: () => ({ local: [], remote: [] }),
    logger: { info: () => {}, warn: (...args: unknown[]) => { warnings.push(args) } }, deliverToSession: () => true,
    interval: () => () => {}, now: () => new Date(clock).toISOString(), homeUrl: () => 'http://127.0.0.1:1',
    runCli: async (args: string[]) => { calls.push(args); if (args[0] === 'admission') return JSON.stringify({ admitted: true, rule: 'cli-deposit' }); if (down) throw Object.assign(new Error('synthetic private reply body'), { exitCode: 1 }); return '{}' },
  })
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ sources: { a2a: true } }, () => true)).toMatchObject({ ok: true })
  const queue = (id: string) => host.store.atomic(() => host.store.messages.save({ message: { id, channel: { source: 'a2a', thread: 'a2a:ctx', address: { caller: 'peer/0123456789abcdef', task: 'direct-original', context: 'ctx' } }, text: 'synthetic reply', kind: 'reply' }, status: 'pending', queuedAt: new Date(T0).toISOString() }))
  const flush = async () => { host.pass(); for (let n = 0; n < 20; n++) await Promise.resolve() }
  return { home, host, calls, warnings, queue, flush, setClock: (ms: number) => { clock = ms }, recover: () => { down = false }, sends: () => calls.filter(a => a[0] === 'receipt' || a[0] === 'route') }
}
describe('#918 pending reply retries', () => {
  it('review: recovery at 24h preserves original source send-before-drop behavior', async () => {
    const f = await fixture();f.queue('recover-at-deadline');await f.flush()
    f.recover();f.setClock(T0+24*3600000);await f.flush()
    expect(f.host.store.messages.get('recover-at-deadline')?.status).toBe('sent')
    expect(f.sends()).toHaveLength(2)
  })
  it('allows an original-id recovered send after restart at the 24h boundary', async () => {
    const f = await fixture();f.queue('restart-at-deadline');await f.flush();await f.host.stop()
    const g = await fixture(f.home,T0+24*3600000);g.recover();await g.flush()
    expect(g.host.store.messages.get('restart-at-deadline')?.status).toBe('sent')
    expect(g.sends()).toHaveLength(1)
    expect(g.sends()[0]).toEqual(f.sends()[0])
  })
  it('review: a failed pre-send persistence never sends and leaves original row pending', async () => {
    const f = await fixture();f.queue('checkpoint-fail')
    const original=f.host.store.atomic.bind(f.host.store)
    f.host.store.atomic=()=>{throw Error('injected checkpoint failure')}
    try{await f.flush()}finally{f.host.store.atomic=original}
    expect(f.warnings).toContainEqual(['%s failed: %s','superagent: the pass',expect.stringContaining('injected checkpoint failure')])
    expect(f.sends()).toHaveLength(0)
    expect(f.host.store.messages.get('checkpoint-fail')?.status).toBe('pending')
    expect(f.host.store.messages.get('checkpoint-fail')?.retry).toBeUndefined()
  })
  it('review: terminal persistence failure holds original checkpoint and permits original-id recovery', async () => {
    const f = await fixture();f.queue('terminal-fail')
    const atomic=f.host.store.atomic.bind(f.host.store)
    ;(f.host as any).a2a.send=async()=>{f.host.store.atomic=()=>{throw Error('injected completion persistence failure')};return 'sent'}
    try{await f.flush()}finally{f.host.store.atomic=atomic}
    expect(f.host.store.messages.get('terminal-fail')?.status).toBe('pending')
    expect(f.host.store.messages.get('terminal-fail')?.retry?.failures).toBe(1)
    expect(f.warnings.some(w=>JSON.stringify(w).includes('original checkpoint retained'))).toBe(true)
    let again=0
    ;(f.host as any).a2a.send=async(m:any)=>{expect(m.id).toBe('terminal-fail');again++;return 'sent'}
    f.setClock(T0+5000);await f.flush();expect(again).toBe(0)
    f.setClock(T0+30000);await f.flush();expect(again).toBe(1)
    expect(f.host.store.messages.get('terminal-fail')?.status).toBe('sent')
  })
  it('keeps a confirmed gone result terminal instead of retrying it', async () => {
    const f = await fixture();f.queue('one')
    ;(f.host as any).a2a.send = async () => 'gone'
    await f.flush()
    expect(f.host.store.messages.get('one')?.status).toBe('dropped')
    expect((f.host.store.messages.get('one') as any).retry).toBeUndefined()
    f.setClock(T0 + 30000);await f.flush();expect(f.sends()).toHaveLength(0)
  })
  it('validates persisted cooldowns and refuses malformed counts, dates and shortened intervals', () => {
    const one = failedReplyRetry(undefined, T0)
    expect(validReplyRetry(one)).toBe(true)
    for (const bad of [null, {}, { ...one, failures: 0 }, { ...one, failures: Infinity }, { ...one, failures: 100 },
      { ...one, firstFailedAt: 'unknown' }, { ...one, nextAt: new Date(T0 + 1).toISOString() },
      { ...one, nextAt: new Date(T0 + 3600000).toISOString() }]) expect(validReplyRetry(bad)).toBe(false)
  })
  it('does not resend or relog at every five-second host pass, and retries the identical call at the due boundary', async () => {
    const f = await fixture(); f.queue('reply-one'); await f.flush()
    const original = f.sends()[0]
    expect(f.host.state().replyRetries).toEqual([expect.objectContaining({ id: 'reply-one', task: 'direct-original', valid: true, retry: expect.objectContaining({ failures: 1, nextAt: new Date(T0 + 30000).toISOString() }) })])
    expect(JSON.stringify(f.host.state().replyRetries)).not.toContain('synthetic reply')
    expect(f.sends()).toHaveLength(1)
    for (let n = 1; n < 6; n++) { f.setClock(T0 + n * 5000); await f.flush() }
    expect(f.sends()).toHaveLength(1)
    // The host also reports actual slow passes (#1164), independently of reply retry logging.
    expect(f.warnings.filter(w => w[0] === 'superagent: reply %s remains pending; retry is delayed')).toEqual([
      ['superagent: reply %s remains pending; retry is delayed', 'reply-one'],
    ])
    expect(JSON.stringify(f.warnings)).not.toContain('synthetic private reply body')
    expect(f.host.store.messages.get('reply-one')?.status).toBe('pending')
    f.setClock(T0 + 30000); await f.flush(); expect(f.sends()).toHaveLength(2)
    expect(f.sends()[1]).toEqual(original)
    for (let n = 35000; n < 90000; n += 5000) { f.setClock(T0 + n); await f.flush() }
    expect(f.sends()).toHaveLength(2)
    f.recover(); f.setClock(T0 + 90000); await f.flush()
    expect(f.sends()).toHaveLength(3); expect(f.host.store.messages.get('reply-one')?.status).toBe('sent')
    expect((f.host.store.messages.get('reply-one') as any).retry).toBeUndefined()
  })
  it('persists cooldown across a host restart and leaves another message independent', async () => {
    const f = await fixture();f.queue('one');await f.flush();await f.host.stop()
    const g = await fixture(f.home, T0 + 5000);await g.flush();expect(g.sends()).toHaveLength(0)
    g.queue('two');await g.flush();expect(g.sends()).toHaveLength(1)
    g.setClock(T0 + 30000);await g.flush();expect(g.sends()).toHaveLength(2)
  })
  it('caps exponential waiting at five minutes while preserving pending and the original 24h deadline', async () => {
    const f = await fixture();f.queue('one')
    for (const t of [0,30000,90000,210000,450000,750000]) { f.setClock(T0+t);await f.flush() }
    expect(f.sends()).toHaveLength(6)
    expect((f.host.store.messages.get('one') as any).retry.nextAt).toBe(new Date(T0+1050000).toISOString())
    f.setClock(T0 + 24*3600000);await f.flush()
    expect(f.sends()).toHaveLength(7)
    expect(f.host.store.messages.get('one')?.status).toBe('dropped')
    expect(f.host.store.messages.get('one')?.reason).toBe('reply-unsent-24h')
  })
  it('holds malformed persisted retry state without throwing or sending and exposes the problem', async () => {
    const f = await fixture();f.queue('one')
    f.host.store.atomic(() => { const row = f.host.store.messages.get('one')!;f.host.store.messages.save({ ...row, retry: null as never }) })
    await expect(f.flush()).resolves.toBeUndefined();expect(f.sends()).toHaveLength(0)
    expect(f.host.state().replyRetries).toEqual([expect.objectContaining({ id: 'one', valid: false })])
    expect(f.host.store.messages.get('one')?.status).toBe('pending')
  })
  it('reserves the cooldown on disk before starting a send, including a crash before its outcome', async () => {
    const f = await fixture();f.queue('one')
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const savedSend = (f.host as any).a2a.send.bind((f.host as any).a2a)
    ;(f.host as any).a2a.send = async () => { await pending;return savedSend(f.host.store.messages.get('one')!.message) }
    f.host.pass()
    expect((f.host.store.messages.get('one') as any).retry.nextAt).toBe(new Date(T0+30000).toISOString())
    const g = await fixture(f.home, T0+5000);await g.flush();expect(g.sends()).toHaveLength(0)
    release();for(let i=0;i<30;i++)await Promise.resolve()
  })
  it('waits a full cooldown after a slow failure instead of retrying on the next host pass', async () => {
    const f = await fixture();f.queue('slow')
    let fail!: () => void
    const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error('synthetic slow failure')) })
    ;(f.host as any).a2a.send = async () => pending
    f.host.pass();f.setClock(T0 + 60000);fail()
    for(let i=0;i<30;i++)await Promise.resolve()
    expect((f.host.store.messages.get('slow') as any).retry.nextAt).toBe(new Date(T0+90000).toISOString())
    let calls = 0
    ;(f.host as any).a2a.send = async () => { calls++;return 'sent' }
    f.setClock(T0+65000);await f.flush();expect(calls).toBe(0)
    f.setClock(T0+90000);await f.flush();expect(calls).toBe(1)
  })
  it('treats backward wall-clock jumps conservatively instead of restarting the tight loop', async () => {
    const f = await fixture();f.queue('one');await f.flush()
    f.setClock(T0-3600000);await f.flush();expect(f.sends()).toHaveLength(1)
    f.setClock(T0+30000);await f.flush();expect(f.sends()).toHaveLength(2)
  })
  it('review P2: an in-flight backward wall-clock jump keeps retry valid and delivers once clock and transport recover', async () => {
    const f = await fixture(); f.queue('in-flight-rollback')
    let fail!: () => void
    const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error('synthetic transient failure')) })
    const savedSend = (f.host as any).a2a.send.bind((f.host as any).a2a)
    ;(f.host as any).a2a.send = async () => pending
    f.host.pass()
    // Clock steps backward by 1s while the send is still in flight.
    f.setClock(T0 - 1000)
    fail()
    for (let i = 0; i < 30; i++) await Promise.resolve()
    const rowAfter = f.host.store.messages.get('in-flight-rollback')
    expect(rowAfter?.status).toBe('pending')
    expect(validReplyRetry(rowAfter?.retry)).toBe(true)
    expect(rowAfter?.retry?.firstFailedAt).toBe(new Date(T0).toISOString())
    expect(rowAfter?.retry?.lastFailedAt).toBe(new Date(T0).toISOString())
    expect(rowAfter?.retry?.nextAt).toBe(new Date(T0 + 30000).toISOString())
    expect(f.host.state().replyRetries).toEqual([expect.objectContaining({ id: 'in-flight-rollback', valid: true })])
    // Restore transport: still held during cooldown, then delivers once clock advances past cooldown.
    ;(f.host as any).a2a.send = savedSend
    f.recover()
    f.setClock(T0 + 10000); await f.flush()
    expect(f.sends()).toHaveLength(0)
    expect(f.host.store.messages.get('in-flight-rollback')?.status).toBe('pending')
    f.setClock(T0 + 60000); await f.flush()
    expect(f.sends()).toHaveLength(1)
    expect(f.host.store.messages.get('in-flight-rollback')?.status).toBe('sent')
    expect(f.host.store.messages.get('in-flight-rollback')?.retry).toBeUndefined()
  })
  it('review P2: an in-flight backward wall-clock jump survives host restart, enforces cooldown, and recovers', async () => {
    const f = await fixture(); f.queue('in-flight-restart')
    let fail!: () => void
    const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error('synthetic transient failure')) })
    ;(f.host as any).a2a.send = async () => pending
    f.host.pass()
    f.setClock(T0 - 5000)
    fail()
    for (let i = 0; i < 30; i++) await Promise.resolve()
    expect(validReplyRetry(f.host.store.messages.get('in-flight-restart')?.retry)).toBe(true)
    await f.host.stop()

    // Restart still inside the 30s cooldown: must not send early.
    const g = await fixture(f.home, T0 + 10000)
    g.recover()
    await g.flush()
    expect(g.sends()).toHaveLength(0)
    expect(g.host.store.messages.get('in-flight-restart')?.status).toBe('pending')

    // Advance past cooldown: delivers the original message cleanly.
    g.setClock(T0 + 30000)
    await g.flush()
    expect(g.sends()).toHaveLength(1)
    expect(g.host.store.messages.get('in-flight-restart')?.status).toBe('sent')
  })
  it('review P2: preserves 24h termination after in-flight rollback and keeps refusing persisted corrupted time ordering', async () => {
    const f = await fixture(); f.queue('in-flight-24h')
    let fail!: () => void
    const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error('synthetic transient failure')) })
    const savedSend = (f.host as any).a2a.send.bind((f.host as any).a2a)
    ;(f.host as any).a2a.send = async () => pending
    f.host.pass()
    f.setClock(T0 - 2000)
    fail()
    for (let i = 0; i < 30; i++) await Promise.resolve()
    expect(validReplyRetry(f.host.store.messages.get('in-flight-24h')?.retry)).toBe(true)

    // Still drops after 24h on another failed attempt.
    ;(f.host as any).a2a.send = savedSend
    f.setClock(T0 + 24 * 3600000)
    await f.flush()
    expect(f.host.store.messages.get('in-flight-24h')?.status).toBe('dropped')
    expect(f.host.store.messages.get('in-flight-24h')?.reason).toBe('reply-unsent-24h')

    // Pre-existing corrupted record (lastFailedAt < firstFailedAt) is STILL conservatively refused.
    f.queue('corrupt-order')
    f.host.store.atomic(() => {
      const row = f.host.store.messages.get('corrupt-order')!
      f.host.store.messages.save({
        ...row,
        retry: {
          failures: 1,
          firstFailedAt: new Date(T0).toISOString(),
          lastFailedAt: new Date(T0 - 1000).toISOString(),
          nextAt: new Date(T0 + 29000).toISOString(),
        },
      })
    })
    f.recover()
    f.setClock(T0 + 60000)
    await f.flush()
    expect(f.host.store.messages.get('corrupt-order')?.status).toBe('pending')
    expect(f.host.state().replyRetries).toEqual([expect.objectContaining({ id: 'corrupt-order', valid: false })])
  })
  it('review P2: failedReplyRetry clamps backward timestamps to keep persisted retry valid', () => {
    const first = failedReplyRetry(undefined, T0)
    const backward = failedReplyRetry(first, T0 - 5000)
    expect(validReplyRetry(backward)).toBe(true)
    expect(backward.firstFailedAt).toBe(new Date(T0).toISOString())
    expect(backward.lastFailedAt).toBe(new Date(T0).toISOString())
    expect(backward.nextAt).toBe(new Date(T0 + 60000).toISOString())
  })
})
