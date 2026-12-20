/** Optional PTC activation uses Cordis lifetimes, not a one-shot preset disabled expression. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { apply, compatiblePtcRuntime, inject, name, presentsByMode, ptcGap, requestToolNames, SeatRequests } from '../../src/superagent/ptc.ts'
import { Session, SessionId } from '@deepseek-ai/dsh-session'

const runtime = () => ({ language: 'typescript', programFormat: 'function-body', retainsState: false, release() {}, resolve() {}, run() {} })
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function host(options: { oldTools?: boolean; noSeam?: boolean; registry?: boolean; imported?: () => Promise<unknown> } = {}) {
  const ctx = new Context()
  const mounted = vi.fn(), removed = vi.fn(), warn = vi.fn()
  const setExecutor = options.oldTools || options.noSeam || options.registry ? undefined : vi.fn()
  // Old tools present each scope through `presentAs`; tools with no seam have none of the three (#1529).
  ctx.provide('tools', { setExecutor, ...(options.registry ? { setRoot: vi.fn() } : {}), ...(options.oldTools ? { presentAs: vi.fn() } : {}) } as never)
  ctx.provide('systemPrompt', {} as never)
  const executor = { apply(child: Context) { mounted(); child.effect(() => () => { removed() }) } }
  const importer = vi.fn(options.imported ?? (async () => executor))
  ctx.baseUrl = import.meta.url
  ctx.provide('loader', { import: importer, ctx } as never)
  ctx.logger.warn = warn
  const load = () => ctx.plugin({ name, inject, apply })
  const provide = async (value = runtime()) => {
    const fiber = ctx.plugin((child: Context) => { child.provide('ptcRuntime', value as never) })
    await fiber
    return fiber
  }
  return { ctx, mounted, removed, warn, importer, load, provide }
}

describe('optional team PTC entry', () => {
  it('requires the new runtime contract, not the legacy shared service name', () => {
    expect(compatiblePtcRuntime(runtime())).toBe(true)
    expect(compatiblePtcRuntime({ language: 'typescript', resolve() {}, run() {} })).toBe(false)
    for (const key of ['release', 'retainsState', 'programFormat', 'resolve', 'run']) {
      const partial: Record<string, unknown> = { ...runtime() }; delete partial[key]
      expect(compatiblePtcRuntime(partial), key).toBe(false)
    }
    expect(compatiblePtcRuntime({ ...runtime(), language: 'unsupported' })).toBe(false)
    expect(compatiblePtcRuntime(null)).toBe(false)
  })

  it('accepts every program format the host runtime reports, including scoped-repl, and refuses an empty or non-string one', () => {
    // 0.2.2-rc.1..5 report function-body, repl or script; DSH master adds scoped-repl (persistent-in-memory with replScoped).
    for (const programFormat of ['function-body', 'repl', 'script', 'scoped-repl']) {
      expect(compatiblePtcRuntime({ ...runtime(), programFormat }), programFormat).toBe(true)
    }
    for (const programFormat of ['', 1, true, null, {}]) {
      expect(compatiblePtcRuntime({ ...runtime(), programFormat }), JSON.stringify(programFormat)).toBe(false)
    }
  })

  it('imports nothing on old tools even when the old named runtime exists', async () => {
    const h = host({ oldTools: true })
    try {
      await h.provide({ language: 'typescript', resolve() {}, run() {} } as never)
      await h.load()
      expect(h.importer).not.toHaveBeenCalled()
      expect(h.mounted).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })

  it('the actual legacy tools and runtime service never import the unavailable new executor', async () => {
    const ctx = new Context(), imports: string[] = []
    // The real PTC runtime loads a native addon whose loader caches binaries under its cache root. A per-run
    // temp dir cannot work here: the loader `require()`s the staged .node, and a required native binary stays
    // memory-mapped until process exit on Windows, so in-suite deletion hit EPERM even inside a 3 s retry
    // window (2026-11-22). Use one stable persistent cache outside every temp root instead: reused across
    // runs, never owned by temp-dirs, nothing to delete, and the residue gate keeps its meaning.
    const previousCache = process.env.NARB_NATIVE_CACHE_DIR
    process.env.NARB_NATIVE_CACHE_DIR = process.env.NARB_NATIVE_CACHE_DIR ?? join(homedir(), '.dsh-a2a-test', 'narb-native-cache')
    mkdirSync(process.env.NARB_NATIVE_CACHE_DIR, { recursive: true })
    onTestFinished(() => { if (previousCache === undefined) delete process.env.NARB_NATIVE_CACHE_DIR; else process.env.NARB_NATIVE_CACHE_DIR = previousCache })
    const requireTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
    const { PtcRuntime } = await import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-ptc-runtime')).href)
    class LegacyRuntime extends PtcRuntime {
      language = 'typescript'; isolation = 'test'
      resolve(request: unknown) { return request }
      async run() { return { logs: [], value: null } }
    }
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(LegacyRuntime)
      const loader = new Loader(ctx)
      loader.internal = { import: async (id: string) => { imports.push(id); throw Error('new executor must not be resolved by this legacy host') } } as never
      expect(typeof (ctx.get('tools') as unknown as { setExecutor?: unknown }).setExecutor).toBe('undefined')
      // Real old tools present each scope by their own mode, so they are no gap to report (#1529).
      expect(ptcGap(ctx.get('tools'))).toBeUndefined()
      expect(compatiblePtcRuntime(ctx.get('ptcRuntime'))).toBe(false)
      await ctx.plugin({ name, inject, apply })
      expect(imports).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('leaves native execution alone while the runtime remains absent', async () => {
    const h = host()
    try {
      await h.load()
      await flush()
      expect(h.importer).toHaveBeenCalledExactlyOnceWith('@deepseek-ai/dsh-tool-executor-ptc')
      expect(h.mounted).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })

  it.each(['ready', 'late'])('mounts once for a compatible %s provider', async timing => {
    const h = host()
    try {
      if (timing === 'ready') await h.provide()
      await h.load()
      if (timing === 'late') await h.provide()
      await vi.waitFor(() => expect(h.mounted).toHaveBeenCalledTimes(1))
      expect(h.importer).toHaveBeenCalledTimes(1)
    } finally { await h.ctx.fiber.dispose() }
    expect(h.removed).toHaveBeenCalledTimes(1)
  })

  it.each(['ready', 'late'])('selects the root-registry package for a compatible %s provider on rc.3', async timing => {
    const h = host({ registry: true })
    try {
      if (timing === 'ready') await h.provide()
      await h.load()
      if (timing === 'late') await h.provide()
      await vi.waitFor(() => expect(h.mounted).toHaveBeenCalledTimes(1))
      expect(h.importer).toHaveBeenCalledExactlyOnceWith('@deepseek-ai/dsh-tool-registry-ptc')
      if (timing === 'late') expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('PTC registry runtime unavailable'))
    } finally { await h.ctx.fiber.dispose() }
    expect(h.removed).toHaveBeenCalledTimes(1)
  })

  it('waits for a runtime on the executor without a warning; each registry mount warns while it waits (review of #1559, N5)', async () => {
    const executor = host(), registry = host({ registry: true })
    try {
      await executor.load(); await executor.load(); await flush()
      expect(executor.mounted).not.toHaveBeenCalled()
      await executor.provide()
      await vi.waitFor(() => expect(executor.mounted).toHaveBeenCalledTimes(2))
      expect(executor.warn).not.toHaveBeenCalled()
      await registry.load(); await registry.load(); await flush()
      expect(registry.warn.mock.calls.map(call => call[0])).toEqual(Array(2).fill('superagent: PTC registry runtime unavailable; waiting for a compatible provider'))
      await registry.provide()
      await vi.waitFor(() => expect(registry.mounted).toHaveBeenCalledTimes(2))
    } finally { await executor.ctx.fiber.dispose(); await registry.ctx.fiber.dispose() }
  })

  it('reports a missing registry and refuses a broken registry dependency', async () => {
    const missing = Object.assign(new Error("Cannot find package '@deepseek-ai/dsh-tool-registry-ptc'"), { code: 'ERR_MODULE_NOT_FOUND' })
    const h = host({ registry: true, imported: async () => { throw missing } })
    try {
      await h.load()
      expect(h.mounted).not.toHaveBeenCalled()
      expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('no split PTC registry'))
    } finally { await h.ctx.fiber.dispose() }
    const broken = host({ registry: true, imported: async () => { throw Object.assign(new Error("Cannot find package 'dependency'"), { code: 'ERR_MODULE_NOT_FOUND' }) } })
    try { await expect(broken.load()).rejects.toThrow('dependency') } finally { await broken.ctx.fiber.dispose() }
  })

  it('releases the selected executor before replacement and unmounts with its scope', async () => {
    const h = host()
    try {
      const owner = await h.provide()
      const entry = await h.load()
      expect(h.mounted).toHaveBeenCalledTimes(1)
      await owner.dispose()
      expect(h.removed).toHaveBeenCalledTimes(1)
      await h.provide()
      await vi.waitFor(() => expect(h.mounted).toHaveBeenCalledTimes(2))
      await entry.dispose()
      expect(h.removed).toHaveBeenCalledTimes(2)
    } finally { await h.ctx.fiber.dispose() }
  })

  it('does not mount the split executor against an incompatible runtime on newer tools', async () => {
    const h = host()
    try {
      await h.provide({ language: 'typescript', resolve() {}, run() {} } as never)
      await h.load()
      expect(h.mounted).not.toHaveBeenCalled()
      expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('incompatible PTC runtime'))
    } finally { await h.ctx.fiber.dispose() }
  })

  it('an absent optional package is native fallback, not an install request', async () => {
    const h = host({ imported: async () => { throw Object.assign(new Error("Cannot find package '@deepseek-ai/dsh-tool-executor-ptc' imported from fixture"), { code: 'ERR_MODULE_NOT_FOUND' }) } })
    try {
      await h.provide()
      await h.load()
      expect(h.mounted).not.toHaveBeenCalled()
      expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('no split PTC executor'))
    } finally { await h.ctx.fiber.dispose() }
  })

  it('does not swallow a missing transitive dependency or a broken executor import', async () => {
    for (const error of [Object.assign(new Error("Cannot find package 'a-transitive-dependency' imported from executor"), { code: 'ERR_MODULE_NOT_FOUND' }), new Error('executor syntax failure')]) {
      const h = host({ imported: async () => { throw error } })
      try {
        await expect(h.load()).rejects.toThrow(error.message)
        expect(h.warn).not.toHaveBeenCalled()
      } finally { await h.ctx.fiber.dispose() }
    }
  })

  it('a profile compatibility denial prevents importing or mounting the executor', async () => {
    const preflight = vi.fn(() => [{ disabled: true }])
    const h = host({ imported: async () => ({ prepareProfileEntries: preflight }) })
    try {
      h.ctx.provide('profileContext', { dir: 'test-only-profile' } as never)
      await h.provide()
      await h.load()
      expect(preflight).toHaveBeenCalledTimes(1)
      expect(h.importer.mock.calls.map(call => call[0])).toEqual(['@deepseek-ai/dsh-app-boot'])
      expect(h.mounted).not.toHaveBeenCalled()
      expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('compatibility policy denied'))
    } finally { await h.ctx.fiber.dispose() }
  })

  it('an admitted profile resolves and mounts the executor after the host preflight', async () => {
    const preflight = vi.fn((_ctx, rows) => rows), selected = vi.fn()
    const importer = vi.fn(async (id: string) => id === '@deepseek-ai/dsh-app-boot'
      ? { prepareProfileEntries: preflight }
      : { apply() { selected() } })
    const h = host({ imported: importer as never })
    try {
      h.ctx.provide('profileContext', { dir: 'test-only-profile' } as never)
      await h.provide()
      await h.load()
      expect(preflight).toHaveBeenCalledTimes(1)
      expect(importer.mock.calls.map(call => call[0])).toEqual(['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-tool-executor-ptc'])
      expect(selected).toHaveBeenCalledTimes(1)
    } finally { await h.ctx.fiber.dispose() }
  })

  it('a malformed executor module is a visible activation failure, not native compatibility fallback', async () => {
    const h = host({ imported: async () => ({}) })
    try {
      await h.provide()
      await expect(h.load()).rejects.toThrow('incompatible split PTC executor module')
      expect(h.warn).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })

  it('a disposed entry cannot mount after its import settles', async () => {
    let resolve!: (value: unknown) => void
    const delayed = new Promise<unknown>(done => { resolve = done })
    const h = host({ imported: () => delayed })
    try {
      await h.provide()
      const loading = h.load()
      await vi.waitFor(() => expect(h.importer).toHaveBeenCalledTimes(1))
      const disposed = loading.dispose()
      resolve({ apply() { h.mounted() } })
      await disposed
      await loading
      expect(h.mounted).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })
})

describe('tools with no code-mode API (#1529)', () => {
  it('names the gap only for tools with none of setRoot, setExecutor and presentAs', () => {
    expect(ptcGap({})).toBe('no-scoped-api')
    expect(ptcGap({ setExecutor: undefined, setRoot: 'not a function' })).toBe('no-scoped-api')
    expect(ptcGap({ setRoot() {} })).toBeUndefined()
    expect(ptcGap({ setExecutor() {} })).toBeUndefined()
    expect(ptcGap({ presentAs() {} })).toBeUndefined()
    expect(ptcGap(undefined)).toBeUndefined()
    expect(ptcGap(null)).toBeUndefined()
  })

  it('warns once per app however many presets mount it, and imports nothing', async () => {
    const h = host({ noSeam: true })
    try {
      await h.load()
      await h.load()
      await flush()
      expect(h.importer).not.toHaveBeenCalled()
      expect(h.mounted).not.toHaveBeenCalled()
      expect(h.warn).toHaveBeenCalledOnce()
      expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('code mode is off'))
    } finally { await h.ctx.fiber.dispose() }
    const other = host({ noSeam: true })
    try {
      await other.load()
      expect(other.warn).toHaveBeenCalledOnce()
    } finally { await other.ctx.fiber.dispose() }
  })

  it('reads the app by Cordis 4.2\'s root symbol, where ctx.root throws: one warning, no rejection (review of #1531, B1)', async () => {
    const app = {}
    const warn = vi.fn()
    const preset = (): Context => {
      const ctx = { get: (key: string) => key === 'tools' ? {} : undefined, logger: { warn } } as Record<string | symbol, unknown>
      Object.defineProperty(ctx, 'root', { get() { throw new Error('cannot get property "root" without inject') } })
      ctx[Symbol.for('cordis.root')] = app
      return ctx as unknown as Context
    }
    await expect(apply(preset())).resolves.toBeUndefined()
    await expect(apply(preset())).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('code mode is off'))
  })

  it('stays quiet on old tools, which present each scope by their own mode', async () => {
    const h = host({ oldTools: true })
    try {
      await h.load()
      expect(h.warn).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })
})

describe('the tools a session saw on its latest request (#1529)', () => {
  const agent = (requestHeader?: () => unknown) => ({ session: requestHeader === undefined ? {} : { requestHeader } })
  it('reads the names from the header, and nothing before a first request or without the fold', () => {
    expect(requestToolNames(agent(() => ({ config: {}, tools: [{ name: 'bash' }, { name: 'read' }, { name: 7 }] })))).toEqual(['bash', 'read'])
    expect(requestToolNames(agent(() => ({ config: {} })))).toEqual([])
    expect(requestToolNames(agent(() => undefined))).toBeUndefined()
    expect(requestToolNames(agent(() => { throw Error('fold failed') }))).toBeUndefined()
    expect(requestToolNames(agent())).toBeUndefined()
    expect(requestToolNames({})).toBeUndefined()
    expect(requestToolNames(undefined)).toBeUndefined()
  })

  it("reads a real session's fold of its request/header events, the latest one winning", () => {
    const session = Session.create(SessionId('session-code0000mode0001'), [], { version: 4, id: 'session-code0000mode0001', createdAt: Date.now(), isSeeded: false } as never)
    expect(requestToolNames({ session })).toBeUndefined()
    const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
    session.append('request/header', { header: { config: { provider: 'p', model: 'm' }, tools: [schema('bash'), schema('read')] }, reason: 'initial' } as never)
    expect(requestToolNames({ session })).toEqual(['bash', 'read'])
    session.append('request/header', { header: { config: { provider: 'p', model: 'm' }, tools: [schema('run_code')] }, reason: 'change' } as never)
    expect(requestToolNames({ session })).toEqual(['run_code'])
  })
})

describe("each seat's latest request this process built (#1529, review of #1532)", () => {
  const PRESET = 'superagent-member'
  const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  const header = (...names: string[]) => ({ header: { config: { provider: 'p', model: 'm' }, tools: names.map(schema) }, reason: 'initial' }) as never
  const sessionOf = (id: string, stored: readonly unknown[] = []) => Session.create(SessionId(id), stored as never, { version: 4, id, createdAt: Date.now(), isSeeded: false } as never)

  it("counts a header only from the session's current lifecycle: a restored seat says nothing before its first request since the load", () => {
    const id = 'session-restored0000000001'
    const before = sessionOf(id)
    before.append('request/header', header('bash', 'read'))
    const loaded = sessionOf(id, before.snapshotEvents())
    const requests = new SeatRequests()
    expect(requestToolNames({ session: loaded })).toEqual(['bash', 'read'])
    expect(requests.read(id, { session: loaded }, false, PRESET)).toBeUndefined()
    loaded.append('request/header', header('run_code'))
    expect(requests.read(id, { session: loaded }, false, PRESET)).toEqual({ preset: PRESET, tools: ['run_code'] })
  })

  it('reads a new session from its first request, and says nothing where the lifecycle offset is missing or unreadable', () => {
    const requests = new SeatRequests()
    const fresh = sessionOf('session-fresh000000000001')
    expect(requests.read('a', { session: fresh }, false, PRESET)).toBeUndefined()
    fresh.append('request/header', header('bash'))
    expect(requests.read('a', { session: fresh }, false, PRESET)).toEqual({ preset: PRESET, tools: ['bash'] })
    const requestHeader = () => ({ config: {}, tools: [{ name: 'bash' }] })
    expect(requests.read('b', { session: { requestHeader, events: [{ type: 'request/header' }] } }, false, PRESET)).toBeUndefined()
    const unreadable = { get firstLifecycleSeq(): number { throw Error('state error') }, requestHeader, events: [{ type: 'request/header' }] }
    expect(requests.read('c', { session: unreadable }, false, PRESET)).toBeUndefined()
    expect(requests.read('d', { session: { firstLifecycleSeq: 0, requestHeader, events: [{ type: 'request/header' }] } }, false, PRESET)).toEqual({ preset: PRESET, tools: ['bash'] })
  })

  it('keeps what a seat showed while it is idle-released and from a wake to its first request, and drops it once the seat is gone', () => {
    const id = 'session-idle00000000000001'
    const first = sessionOf(id)
    first.append('request/header', header('bash'))
    const requests = new SeatRequests()
    const shown = { preset: PRESET, tools: ['bash'] }
    expect(requests.read(id, { session: first }, false, PRESET)).toEqual(shown)
    expect(requests.read(id, undefined, true, undefined)).toEqual(shown)
    const woken = sessionOf(id, first.snapshotEvents())
    expect(requests.read(id, { session: woken }, false, PRESET)).toEqual(shown)
    woken.append('request/header', header('run_code'))
    expect(requests.read(id, { session: woken }, false, PRESET)).toEqual({ preset: PRESET, tools: ['run_code'] })
    expect(requests.read(id, undefined, false, undefined)).toBeUndefined()
    expect(requests.read(id, undefined, true, undefined)).toBeUndefined()
  })
})

describe('old tools present each scope by the tools row mode (#1529, review of #1532, S2)', () => {
  it('holds for presentAs without a seam, and not once the tools have setExecutor or setRoot', () => {
    const presentAs = () => undefined
    expect(presentsByMode({ presentAs })).toBe(true)
    expect(presentsByMode({ presentAs, setExecutor: () => undefined })).toBe(false)
    expect(presentsByMode({ presentAs, setRoot: () => undefined })).toBe(false)
    expect(presentsByMode({})).toBe(false)
    expect(presentsByMode(undefined)).toBe(false)
    expect(presentsByMode(null)).toBe(false)
  })
})
