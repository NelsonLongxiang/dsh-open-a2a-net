// @vitest-environment node
/** The consoles of Windows (`cli/windows-console.mjs`): which can be read, and what comes of a program that looks after one and gives no answer. That program is made up here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BEGAN, deskWith, SCREENS, type Desk } from '../desk.ts'

const ITS = { pid: process.pid, start: BEGAN }, GONE = { pid: 1, start: BEGAN }
const withDesk = async (first: Partial<Desk> = {}) => { const desk = deskWith({ by: 'console', ...first }); vi.stubEnv('SystemRoot', desk.windows); return { ...desk, ...await import('../../cli/windows-console.mjs') } }
beforeEach(() => { vi.resetModules() })
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
/** Whatever is waited for takes a twentieth of its time. */
const hurry = (): void => { const real = setTimeout; vi.stubGlobal('setTimeout', (go: () => void, ms = 0) => real(go, ms / 20)) }

describe('which consoles can be read', () => {
  it('is asked once for each process, of one program for all that are new', async () => {
    const d = await withDesk(), other = { ...ITS, start: `${BEGAN}1` }
    expect(await d.withConsole([])).toEqual([]); expect(d.helpers()).toEqual([])
    expect(await d.withConsole([GONE, ITS])).toEqual([ITS]); expect(await d.withConsole([GONE, ITS])).toEqual([ITS]); expect(d.helpers()).toHaveLength(1)
    // The same number with another beginning is another process.
    expect(await d.withConsole([ITS, other])).toEqual([ITS]); expect(d.helpers()).toHaveLength(2)
    // One that was not among them for a while is asked about anew.
    expect(await d.withConsole([])).toEqual([]); expect(await d.withConsole([ITS])).toEqual([ITS]); expect(d.helpers()).toHaveLength(3)
  })
  it('one that could not be read is tried again after two minutes, and one that fails later with the next report', async () => {
    const d = await withDesk({ allowed: false }); let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
    expect(await d.withConsole([ITS])).toEqual([]); d.set({ allowed: true }); now += 119_000; expect(await d.withConsole([ITS])).toEqual([]); expect(d.helpers()).toHaveLength(1)
    now += 1_000; expect(await d.withConsole([ITS])).toEqual([ITS]); now += 3_600_000; expect(await d.withConsole([ITS])).toEqual([ITS]); expect(d.helpers()).toHaveLength(2)
    d.set({ allowed: false }); const one = d.consoleOf(ITS); expect(await one.look()).toEqual({ no: 'access' }); one.close(); expect(await d.withConsole([ITS])).toEqual([]); expect(d.helpers()).toHaveLength(4)
  })
})

describe('where a console gives no answer', () => {
  it('the next ones are asked all the same, over another program', async () => {
    const d = await withDesk({ silent: 1 }); hurry(); expect(await d.withConsole([GONE, ITS])).toEqual([ITS]); expect(d.helpers()).toHaveLength(2); expect(await d.withConsole([GONE, ITS])).toEqual([ITS]); expect(d.helpers()).toHaveLength(2)
  })
  it('there is no more waiting after two of them, until the time for another try has come', async () => {
    const d = await withDesk({ allowed: 'asked' }), all = ['', '1', '2'].map(more => ({ ...ITS, start: `${BEGAN}${more}` })); let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now); hurry()
    expect(await d.withConsole(all)).toEqual([]); expect(await d.withConsole(all)).toEqual([]); expect(d.helpers()).toHaveLength(2); d.set({ allowed: true }); now += 120_000; expect(await d.withConsole(all)).toEqual([all[0]]); expect(d.helpers()).toHaveLength(3)
  })
})

describe('a console that is open', () => {
  it('shows what stands there, takes keys, and says why when it cannot', async () => {
    const d = await withDesk(), one = d.consoleOf(ITS)
    expect(await one.look()).toEqual({ got: SCREENS['claude-code']().trimEnd().replace('\u00a0', '') }); expect(await one.type('go on\r')).toBe('typed'); expect(d.typed()).toEqual(['go on\r'])
    d.set({ none: true }); expect(await one.look()).toEqual({ no: 'window' }); expect(await one.type('more\r')).toBe('window'); expect(d.typed()).toHaveLength(1); expect(d.helpers()).toHaveLength(1); one.close()
  })
  it('that gives no answer is not asked any more: nobody could tell which question a late one belongs to', async () => {
    const d = await withDesk({ allowed: 'asked' }); hurry(); const one = d.consoleOf(ITS), first = one.look(), second = one.type('go on\r').catch((error: Error) => error.message)
    expect(await first).toEqual({ no: 'access' }); expect(await second).toBe('the console gave no answer'); d.set({ allowed: true }); vi.unstubAllGlobals(); const began = Date.now()
    expect(await one.look()).toEqual({ no: 'access' }); expect(Date.now() - began).toBeLessThan(1_000); expect(d.typed()).toEqual([])
    await vi.waitFor(() => { expect(() => process.kill(d.helpers()[0]!, 0)).toThrow() }, 5_000)
  })
  it('nor is one that writes something else first', async () => {
    const d = await withDesk({ noise: true }), one = d.consoleOf(ITS); expect(await one.look()).toEqual({ no: 'access' }); await expect(one.type('go on\r')).rejects.toThrow('the console gave no answer'); expect(d.typed()).toEqual([])
    await vi.waitFor(() => { expect(() => process.kill(d.helpers()[0]!, 0)).toThrow() }, 5_000); expect(await d.withConsole([ITS])).toEqual([])
  })
  it('nor does one work where the program cannot be started', async () => {
    const d = await withDesk(); vi.stubEnv('SystemRoot', d.home); expect(await d.consoleOf(ITS).look()).toEqual({ no: 'access' }); expect(await d.withConsole([ITS])).toEqual([])
  })
})
