// @vitest-environment node
/** Dispose right after start must kill the a2a-net init child: it must not outlive stop() and recreate team-cli in a removed home. */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { A2aSource } from '../../src/superagent/host/a2a-source.ts'

function source(run: (args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>, dir: string) {
  return new A2aSource({ dir, homeUrl: () => 'http://127.0.0.1:1', apiKey: () => undefined, enabled: () => true, receive: () => 'accepted' as never, ticket: () => undefined,
    logger: { info: () => {}, warn: () => {} }, run } as never)
}

describe('A2aSource identity creation and stop()', () => {
  it('start() then stop() at once: init got a signal, stop() aborted it, and stop() resolves without a second CLI run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-abort-'))
    const runs: { args: string[]; signal: AbortSignal | undefined }[] = []
    const a2a = source((args, _env, signal) => {
      runs.push({ args, signal })
      return new Promise<string>((_resolve, reject) => {
        if (signal?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return }
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
    }, dir)
    a2a.start()
    await a2a.stop()
    expect(runs).toHaveLength(1)
    expect(runs[0]!.args[0]).toBe('init')
    expect(runs[0]!.signal).toBeDefined()
    expect(runs[0]!.signal!.aborted).toBe(true)
  })
  it('the signal is live while the host runs: init is still waiting and not aborted before stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-live-'))
    let seen: AbortSignal | undefined
    const a2a = source((_args, _env, signal) => { seen = signal; return new Promise<string>((_r, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) }, dir)
    a2a.start()
    await new Promise(r => setTimeout(r, 20))
    expect(seen).toBeDefined(); expect(seen!.aborted).toBe(false)
    await a2a.stop()
    expect(seen!.aborted).toBe(true)
  })
  it('outbound path: ensureIdentity() called with no signal and never start()ed is still aborted by stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-outbound-'))
    let seen: AbortSignal | undefined
    const a2a = source((_args, _env, signal) => { seen = signal; return new Promise<string>((_r, reject) => signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })) }, dir)
    const pending = a2a.ensureIdentity().then(() => 'created', () => 'rejected')
    await new Promise(r => setTimeout(r, 20))
    expect(seen).toBeDefined(); expect(seen!.aborted).toBe(false)
    await a2a.stop()
    expect(seen!.aborted).toBe(true)
    expect(await pending).toBe('rejected')
  })
  it('a caller signal that is already aborted ends the init run at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-pre-'))
    let seen: AbortSignal | undefined
    const a2a = source((_args, _env, signal) => { seen = signal; return Promise.resolve('') }, dir)
    const caller = new AbortController(); caller.abort()
    await a2a.ensureIdentity(caller.signal).catch(() => {})
    expect(seen!.aborted).toBe(true)
  })
  it('a finished init run is forgotten: stop() afterwards does not abort the signal it was given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-done-'))
    let seen: AbortSignal | undefined
    const a2a = source((_args, _env, signal) => { seen = signal; return Promise.resolve('') }, dir)
    await a2a.ensureIdentity().catch(() => {})
    await a2a.stop()
    expect(seen!.aborted).toBe(false)
  })
  it('a caller signal aborted while init is in flight, with no stop(), aborts the init run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-caller-'))
    let seen: AbortSignal | undefined
    const a2a = source((_args, _env, signal) => { seen = signal; return new Promise<string>((_r, reject) => signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })) }, dir)
    const caller = new AbortController()
    const pending = a2a.ensureIdentity(caller.signal).then(() => 'created', () => 'rejected')
    await new Promise(r => setTimeout(r, 20))
    expect(seen).toBeDefined(); expect(seen!.aborted).toBe(false)
    caller.abort()
    expect(await pending).toBe('rejected')
    expect(seen!.aborted).toBe(true)
  })
  it('a finished init run no longer follows the caller signal: aborting it afterwards leaves the run signal untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-src-detach-'))
    let seen: AbortSignal | undefined
    const a2a = source((_args, _env, signal) => { seen = signal; return Promise.resolve('') }, dir)
    const caller = new AbortController()
    await a2a.ensureIdentity(caller.signal).catch(() => {})
    expect(seen).toBeDefined(); expect(seen!.aborted).toBe(false)
    caller.abort()
    expect(seen!.aborted).toBe(false)
  })
})
