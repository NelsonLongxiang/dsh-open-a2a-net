// @vitest-environment node
/** A Mac asks on its screen before the report program may read what lies in some places: only that one look waits for it. */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'

vi.mock('node:child_process', { spy: true })
const system = Object.getOwnPropertyDescriptor(process, 'platform')!, as = (platform: string): void => { Object.defineProperty(process, 'platform', { ...system, value: platform }) }
beforeEach(() => { vi.mocked(spawn).mockReset(); as('darwin') })
afterEach(() => { Object.defineProperty(process, 'platform', system); vi.useRealTimers() })

/** A session with a folder, and what is asked of the files in it. The program that tries them first ends as `ends` says, or waits. */
async function made(ends?: 'exit' | 'error') {
  const { filesHere } = await import('../../cli/files.mjs' as string) as { filesHere: (o: object) => (ask: object) => Promise<Record<string, any>> }
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'a2a-client-files-'))), work = join(base, 'home', 'work'), kill = vi.fn(); mkdirSync(join(work, 'pages'), { recursive: true }); writeFileSync(join(work, 'a.md'), '# a'); writeFileSync(join(work, '.env'), 'x')
  vi.mocked(spawn).mockImplementation((() => { const program = Object.assign(new EventEmitter(), { kill }); if (ends !== undefined) queueMicrotask(() => { program.emit(ends, ends === 'error' ? new Error('ENOENT') : 0) }); return program }) as never)
  const files = filesHere({ home: join(base, 'home'), folder: base, of: () => ({ folders: ['cli', work, undefined], log: undefined, read: undefined }) }), ask = (file: object): Promise<Record<string, any>> => files({ session: 'claude-code:one', file: { beyond: true, ...file } })
  return { work, kill, ask, tried: () => vi.mocked(spawn).mock.calls.map(([program, args]) => [program, args]), notes: () => { try { return readFileSync(join(base, 'files.jsonl'), 'utf8').trim().split('\n').length } catch { return 0 } } }
}

it('a look that waits for somebody at the screen is told as that after ten seconds; nothing is noted, and the program that waits is ended', async () => {
  const { ask, kill, work, tried, notes } = await made(); vi.useFakeTimers()
  for (const [file, program, ...args] of [[{ path: 'a.md' }, '/usr/bin/head', '-c', '1', join(work, 'a.md')], [{ path: 'pages', look: true }, '/usr/bin/find', join(work, 'pages'), '-maxdepth', '0', '-empty']] as const) {
    vi.mocked(spawn).mockClear(); kill.mockClear(); let told: object | undefined; void ask(file).then(answer => { told = answer }); await vi.advanceTimersByTimeAsync(9_900); expect(told).toBeUndefined(); expect(kill).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(100)
    expect(told).toEqual({ refused: { code: 'unreadable', error: expect.stringContaining('on its screen'), why: 'asks' } }); expect(kill.mock.calls).toEqual([['SIGKILL']]); expect(tried()).toEqual([[program, args]])
  }
  expect(notes()).toBe(0)
})

it('it closes what it opened, and a folder that is named by the way is none: it would be one of the program', async () => {
  const { ask } = await made('exit'), open = (): number => readdirSync('/dev/fd').length, before = open(); for (let n = 0; n < 30; n++) expect(await ask({ path: 'a.md' })).toHaveProperty('data'); expect(open() - before).toBeLessThan(15)
  expect(await ask({ path: 'files.mjs' })).toMatchObject({ refused: { code: 'not-found' } })
})

it('it is tried once for a file, and not at all where nothing is read, nor on another system', async () => {
  for (const ends of ['exit', 'error'] as const) {
    const { ask, tried, notes } = await made(ends), { file, data } = await ask({ path: 'a.md' }); expect(Buffer.from(data as string, 'base64').toString()).toBe('# a'); expect(tried()).toHaveLength(1)
    expect(await ask({ path: 'a.md', from: 1, to: 3, version: file.version })).toMatchObject({ from: 1, data: Buffer.from(' a').toString('base64') }); expect(await ask({ path: 'a.md', look: true })).toMatchObject({ shown: { bytes: 3 } }); expect(await ask({ path: '.env' })).toMatchObject({ from: 0, data: Buffer.from('x').toString('base64') }); expect(await ask({ path: 'pages' })).toMatchObject({ refused: { code: 'not-a-file' } })
    expect(tried()).toHaveLength(2); expect(notes()).toBe(3); as('linux'); expect(await ask({ path: 'a.md' })).toHaveProperty('data'); expect(await ask({ path: '', look: true })).toMatchObject({ shown: { kind: 'folder' } }); expect(tried()).toHaveLength(2); vi.mocked(spawn).mockReset(); as('darwin')
  }
})
