// @vitest-environment node
/** ACP sessions across host restarts: resuming waits, preserving broken-off status, model replay, dir serialization, orphan reaping, and malformed rows. */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpRefusal, AcpSessions } from '../../src/acp-sessions.ts'
import { SessionsDoer } from '../../src/harness-sessions.ts'
import { AGENT, isAlive, makeEnv, sessionOf } from './acp-bench.ts'

const WAIT = { timeout: 6_000, interval: 20 }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

describe('ACP sessions across restarts', () => {
  it('resumes fresh queued waits after a restart, but skips waits stopped by hand or at least an hour old', async () => {
    const e = makeEnv('acp-resume-waits-', cleanups)
    let clock = 10_000_000
    const h = e.harness('fake')
    const s1 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [h], now: () => clock })
    cleanups.push(() => s1.end())

    const freshId = await s1.open({ harness: 'fake', folder: e.work, asksFirst: true })
    const stoppedId = await s1.open({ harness: 'fake', folder: e.work, asksFirst: true })
    const staleId = await s1.open({ harness: 'fake', folder: e.work, asksFirst: true })

    await s1.say(freshId, '[[delay:3000]] active-fresh')
    await s1.say(freshId, 'resume-me')

    await s1.say(stoppedId, '[[delay:3000]] active-stop')
    await s1.say(stoppedId, 'held-after-stop')
    await s1.stop(stoppedId)

    await s1.say(staleId, '[[delay:3000]] active-stale')
    await s1.say(staleId, 'too-old-wait')
    await s1.end()

    // Advance clock by 2 hours so staleId's wait is >= 1 hour old, while keeping freshId's wait fresh.
    clock += 2 * 3_600_000
    const disk = JSON.parse(readFileSync(join(e.dir, 'sessions.json'), 'utf8')) as Record<string, { waits: { at: number }[] }>
    disk[freshId]!.waits[0]!.at = clock - 1_000
    writeFileSync(join(e.dir, 'sessions.json'), JSON.stringify(disk))

    const s2 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [h], now: () => clock })
    cleanups.push(() => s2.end())
    await vi.waitFor(() => {
      expect(e.readLog().some(r => r.event === 'turn-done' && r.text === 'resume-me')).toBe(true)
    }, WAIT)
    const doneTexts = e.readLog().filter(r => r.event === 'turn-done').map(r => r.text)
    expect(doneTexts).not.toContain('held-after-stop')
    expect(doneTexts).not.toContain('too-old-wait')
    expect(sessionOf(s2, stoppedId)?.waits.map(w => w.text)).toEqual(['held-after-stop'])
    expect(sessionOf(s2, staleId)?.waits.map(w => w.text)).toEqual(['too-old-wait'])
  })

  it('under one number opens one session, also when it was started anew before anybody heard of it', async () => {
    const e = makeEnv('acp-once-', cleanups), other = realpathSync(mkdirSync(join(e.root, 'other'), { recursive: true })!)
    const opts = { dir: e.dir, home: e.home, log: e.log, harnesses: [e.harness('fake'), e.harness('else')] }, open = { do: 'open', harness: 'fake', folder: e.work, asksFirst: true } as const
    const before = await AcpSessions.at(opts)
    cleanups.push(() => before.end())
    const first = await new SessionsDoer(before, e.log).do(open, 'n-1')
    expect(first).toEqual({ ok: true, id: expect.stringMatching(/^fake:/) })
    await before.end()

    const after = await AcpSessions.at(opts), again = (what: Partial<typeof open> | { harness: string }, number: string) => new SessionsDoer(after, e.log).do({ ...open, ...what }, number)
    cleanups.push(() => after.end())
    expect(await again({}, 'n-1')).toEqual(first)
    // That number stands for this session and for no other.
    expect(await again({ folder: other as typeof open.folder }, 'n-1')).toEqual({ ok: false, code: 'request-id-conflict' })
    expect(await again({ harness: 'else' }, 'n-1')).toEqual({ ok: false, code: 'request-id-conflict' })
    expect(await again({ asksFirst: false as true }, 'n-1')).toEqual({ ok: false, code: 'request-id-conflict' })
    expect(after.list()).toHaveLength(1)
    expect(await again({}, 'n-2')).not.toEqual(first)
    expect(after.list()).toHaveLength(2)
  })

  it('tells a word to wait only for a turn that began: when the session cannot be taken up each word is refused, and none of them is left behind', async () => {
    const e = makeEnv('acp-begun-', cleanups), file = join(e.dir, 'sessions.json')
    const start = async (...args: string[]) => {
      const acp = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [e.harness('fake', args)], stopMs: 200 })
      cleanups.push(() => acp.end())
      return acp
    }
    const waits = (acp: AcpSessions) => sessionOf(acp, id)?.waits.map(w => w.text), done = () => e.readLog().filter(r => r.event === 'turn-done').map(r => r.text)
    const before = await start(), id = await before.open({ harness: 'fake', folder: e.work, asksFirst: true })
    await before.end()

    const lost = await start('--resume-delay', '200', '--unknown-resume'), said = await Promise.allSettled(['one', 'two', 'three'].map(text => lost.say(id, text)))
    expect(said.map(s => s.status === 'rejected' ? (s.reason as AcpRefusal).code : s.value)).toEqual(['unknown-session', 'unknown-session', 'unknown-session'])
    expect(waits(lost)).toEqual([])
    await lost.end()

    // What waited from before is taken up by itself: a word that comes in the middle of that hears what became of it, and what waited stays.
    const disk = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { waits: object[]; stoppedByHuman?: boolean }>
    disk[id]!.waits = [{ key: 'k-old', text: 'old', at: Date.now() }]
    writeFileSync(file, JSON.stringify(disk))
    const again = await start('--resume-delay', '200', '--unknown-resume')
    await expect(again.say(id, 'new')).rejects.toMatchObject({ code: 'unknown-session' } satisfies Partial<AcpRefusal>)
    expect(waits(again)).toEqual(['old'])
    await again.end()

    const well = await start('--resume-delay', '200')
    expect(await well.say(id, 'new')).toBe('waits')
    await vi.waitFor(() => { expect(done()).toEqual(['old', 'new']) }, WAIT)
    await well.end()

    // Stopped while it is taken up: what was said before that waits until somebody says more.
    const slow = await start('--resume-delay', '800'), boots = e.readLog().filter(r => r.event === 'boot').length, words = [slow.say(id, 'four'), slow.say(id, 'five')]
    await vi.waitFor(() => { expect(e.readLog().filter(r => r.event === 'boot')).toHaveLength(boots + 1) }, WAIT)
    expect(await slow.stop(id)).toBe(true)
    expect(await Promise.all(words)).toEqual(['waits', 'waits'])
    expect(e.readLog().filter(r => r.event === 'boot'), 'nothing is started for them again').toHaveLength(boots + 1)
    expect(sessionOf(slow, id)?.state).toBe('idle')
    expect(waits(slow)).toEqual(['four', 'five'])
    expect(await slow.say(id, 'six')).toBe('waits')
    await vi.waitFor(() => { expect(done()).toEqual(['old', 'new', 'four', 'five', 'six']) }, WAIT)
  })

  it('keeps broken-off, failed, and idle states across a restart, and distinguishes our own shutdown from a human stop', async () => {
    const e = makeEnv('acp-left-', cleanups)
    const opts = { dir: e.dir, home: e.home, log: e.log, harnesses: [e.harness('fake')] }
    const before = await AcpSessions.at(opts)
    cleanups.push(() => before.end())

    const cut = await before.open({ harness: 'fake', folder: e.work, asksFirst: true })
    const failed = await before.open({ harness: 'fake', folder: e.work, asksFirst: true })
    const done = await before.open({ harness: 'fake', folder: e.work, asksFirst: true })
    const humanStopped = await before.open({ harness: 'fake', folder: e.work, asksFirst: true })
    await before.say(cut, '[[delay:5000]]')
    await before.say(failed, '[[fail:-32603]]')
    await before.say(done, 'said')
    await before.say(humanStopped, '[[delay:5000]]')

    await vi.waitFor(() => {
      expect(sessionOf(before, cut)?.state).toBe('working')
      expect(sessionOf(before, failed)?.why).toBe('error')
      expect(sessionOf(before, done)?.state).toBe('idle')
      expect(sessionOf(before, done)?.said).toBeDefined()
      expect(sessionOf(before, humanStopped)?.state).toBe('working')
    }, WAIT)

    await before.stop(humanStopped)
    await before.end()

    const after = await AcpSessions.at(opts)
    cleanups.push(() => after.end())
    expect(sessionOf(after, cut)).toMatchObject({ state: 'stopped', why: 'exited', failed: { code: 'interrupted', at: expect.any(Number) } })
    expect(sessionOf(after, failed)).toMatchObject({ state: 'stopped', why: 'error', error: 'Forced failure -32603' })
    expect(sessionOf(after, done)?.state).toBe('idle')
    expect(sessionOf(after, humanStopped)?.state).toBe('idle')
  })

  it('replays saved model and effort on resume, continues with a warning if replay is refused, and blocks symlink folder-swap TOCTOU', async () => {
    const e = makeEnv('acp-replay-', cleanups)
    const allowed = realpathSync(mkdirSync(join(e.root, 'allowed'), { recursive: true })!)
    const sub = realpathSync(mkdirSync(join(allowed, 'proj'), { recursive: true })!)
    const outside = realpathSync(mkdirSync(join(e.root, 'outside-secret'), { recursive: true })!)
    const validateFolder = (f: string) => {
      try { const r = realpathSync(f); return r === allowed || r.startsWith(`${allowed}/`) ? r : undefined } catch { return undefined }
    }

    const hReset = e.harness('claude-code', ['--effort-id', 'effort', '--reset-on-resume'])
    const s1 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, idleMs: 60, harnesses: [hReset], validateFolder })
    const id = await s1.open({ harness: 'claude-code', folder: sub, asksFirst: true, model: 'model-b', effort: 'low' })
    await vi.waitFor(() => { expect(sessionOf(s1, id)?.running).toBe(false) }, WAIT)

    // Swap folder to symlink outside allowed root before resume -> refused without booting harness
    rmSync(sub, { recursive: true, force: true })
    symlinkSync(outside, sub)
    const bootsBefore = e.readLog().filter(r => r.event === 'boot').length
    await expect(s1.say(id, 'escape')).rejects.toMatchObject({ code: 'folder' } satisfies Partial<AcpRefusal>)
    expect(e.readLog().filter(r => r.event === 'boot')).toHaveLength(bootsBefore)
    await s1.end()

    // Restore folder -> restart replays model-b + low even though fake agent resets to model-a + high on resume
    rmSync(sub, { force: true }); mkdirSync(sub, { recursive: true })
    const s2 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [hReset], validateFolder })
    cleanups.push(() => s2.end())
    await s2.say(id, 'after-replay')
    await vi.waitFor(() => {
      const done = e.readLog().find(r => r.event === 'turn-done' && r.text === 'after-replay')
      expect(done).toMatchObject({ model: 'model-b', effort: 'low' })
    }, WAIT)
    expect(sessionOf(s2, id)).toMatchObject({ model: 'model-b', effort: 'low' })
    await s2.end()

    // If replay is refused by harness, warn and continue with harness's real model instead of failing
    const hRefuse = e.harness('claude-code', ['--effort-id', 'effort', '--reset-on-resume', '--refuse-replay', 'model-b'])
    const s3 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [hRefuse], validateFolder })
    cleanups.push(() => s3.end())
    await s3.say(id, 'after-refuse-replay')
    await vi.waitFor(() => {
      expect(e.readLog().some(r => r.event === 'turn-done' && r.text === 'after-refuse-replay')).toBe(true)
    }, WAIT)
    expect(sessionOf(s3, id)?.model).toBe('model-a')
    expect(e.warnings.some(w => w.includes('replay model refused'))).toBe(true)
  })

  it('is held by one program at a time, skips malformed rows, and reaps only our own orphaned process groups', async () => {
    const e = makeEnv('acp-serial-', cleanups)

    // 1. Overlapping AcpSessions.at() waits until the previous instance's end() finishes
    const hSlow = e.harness('fake', ['--close-delay', '180'])
    const s1 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [hSlow] })
    cleanups.push(() => s1.end())
    await s1.open({ harness: 'fake', folder: e.work, asksFirst: true })
    let ended = false
    const pEnd = s1.end().then(() => { ended = true })
    const s2 = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [hSlow] })
    cleanups.push(() => s2.end())
    expect(ended).toBe(true)
    await pEnd
    await s2.end()

    // 2. Malformed rows in sessions.json are skipped with a warning and dropped from the store
    const eBad = makeEnv('acp-badrow-', cleanups)
    mkdirSync(eBad.dir, { recursive: true })
    writeFileSync(join(eBad.dir, 'sessions.json'), JSON.stringify({
      'fake:broken-no-waits': { harness: 'fake', folder: eBad.work, name: 'bad', asksFirst: true, cliHome: eBad.dir, mtimeMs: 1 },
      'fake:broken-null': null,
      'fake:good': { harness: 'fake', folder: eBad.work, name: 'good', asksFirst: true, waits: [], cliHome: join(eBad.dir, 'cli-homes', 'good'), mtimeMs: 2 },
    }))
    const sBad = await AcpSessions.at({ dir: eBad.dir, home: eBad.home, log: eBad.log, harnesses: [eBad.harness('fake')] })
    cleanups.push(() => sBad.end())
    expect(sBad.list().map(r => r.id)).toEqual(['fake:good'])
    expect(eBad.warnings.some(w => w.includes('skipping malformed entry'))).toBe(true)
    await sBad.end()

    if (process.platform === 'win32') return

    // 3. After a SIGKILLed host, orphaned grandchildren with our A2A_CLI_HOME marker are reaped,
    //    while an unrelated process in a reused PGID without that marker stays alive.
    const eReap = makeEnv('acp-reap-', cleanups)
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore' })
    bystander.unref()
    const bystanderPid = bystander.pid!
    cleanups.push(() => { try { process.kill(-bystanderPid, 'SIGKILL') } catch { /* gone */ } })

    const helper = join(eReap.root, 'host.ts')
    const sessionsMod = resolve(import.meta.dirname, '../../src/acp-sessions.ts')
    writeFileSync(helper, `
      import { AcpSessions } from ${JSON.stringify(sessionsMod)}
      const h = { id: 'fake', file: () => process.execPath, args: () => [${JSON.stringify(AGENT)}, '--log', ${JSON.stringify(eReap.logFile)}, '--spawn-grandchild'] }
      const s = await AcpSessions.at({ dir: ${JSON.stringify(eReap.dir)}, home: ${JSON.stringify(eReap.home)}, log: { warn() {} }, harnesses: [h] })
      const id = await s.open({ harness: 'fake', folder: ${JSON.stringify(eReap.work)}, asksFirst: true })
      console.log(JSON.stringify({ hostPid: process.pid, id }))
      setTimeout(() => {}, 120000)
    `)
    const host = spawn(process.execPath, ['--no-warnings', '--experimental-transform-types', helper], { stdio: ['ignore', 'pipe', 'pipe'] })
    cleanups.push(() => { try { host.kill('SIGKILL') } catch { /* gone */ } })
    const info = await new Promise<{ hostPid: number; id: string }>((ok, fail) => {
      let out = '', err = ''
      const t = setTimeout(() => fail(new Error(`host boot timeout: ${err}`)), 10_000)
      host.stderr.on('data', d => { err += d.toString() })
      host.stdout.on('data', d => {
        out += d.toString()
        const nl = out.indexOf('\n')
        if (nl !== -1) { clearTimeout(t); ok(JSON.parse(out.slice(0, nl))) }
      })
    })
    const gcPid = await vi.waitFor(() => {
      const row = eReap.readLog().find(r => r.event === 'grandchild')
      expect(row).toBeDefined()
      return Number(row!.grandchildPid)
    }, WAIT)
    expect(isAlive(gcPid)).toBe(true)
    // While that host runs, nobody else gets in, and nothing of its sessions is taken for a leftover.
    const again = { dir: eReap.dir, home: eReap.home, log: eReap.log, harnesses: [eReap.harness('fake')] }
    await expect(AcpSessions.at(again)).rejects.toThrow('another program holds the sessions in')
    expect(isAlive(gcPid)).toBe(true)
    process.kill(info.hostPid, 'SIGKILL')
    await vi.waitFor(() => { expect(isAlive(info.hostPid)).toBe(false) }, WAIT)
    expect(isAlive(gcPid)).toBe(true)

    // Inject a second row whose pgid collides with the unrelated bystander (different cliHome).
    const disk = JSON.parse(readFileSync(join(eReap.dir, 'sessions.json'), 'utf8')) as Record<string, Record<string, unknown>>
    disk['fake:reused-pgid'] = {
      harness: 'fake', folder: eReap.work, name: 'reused', asksFirst: true, waits: [],
      cliHome: join(eReap.dir, 'cli-homes', 'someone-else'), pgid: bystanderPid, mtimeMs: 1,
    }
    writeFileSync(join(eReap.dir, 'sessions.json'), JSON.stringify(disk))

    const recovered = await AcpSessions.at(again)
    cleanups.push(() => recovered.end())
    await vi.waitFor(() => { expect(isAlive(gcPid)).toBe(false) }, WAIT)
    // Unrelated bystander must still be alive (SIGTERM from a broken marker check would have killed it immediately).
    await new Promise(r => setTimeout(r, 150))
    expect(isAlive(bystanderPid)).toBe(true)
  })
})
