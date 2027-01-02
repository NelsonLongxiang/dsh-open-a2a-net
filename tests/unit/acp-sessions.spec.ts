// @vitest-environment node
/** Sessions of other harnesses opened over ACP: setup, meta, queuing, stopping, permission asks, state updates, and slot limits. */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACP_HARNESSES } from '../../src/acp-harnesses.ts'
import { AcpRefusal, AcpSessions } from '../../src/acp-sessions.ts'
import { isAlive, makeEnv, sessionOf } from './acp-bench.ts'

const WAIT = { timeout: 6_000, interval: 20 }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

describe('a session of another harness, opened over ACP', () => {
  it('refuses a bad folder, missing/unauthenticated harness, or unknown model, and cleans up the process and cli-home folder', async () => {
    const e = makeEnv('acp-open-fail-', cleanups)
    const fileNotDir = join(e.root, 'not-a-dir.txt')
    writeFileSync(fileNotDir, 'hi')
    const allowed = realpathSync(mkdirSync(join(e.root, 'allowed'), { recursive: true })!)
    const outside = realpathSync(mkdirSync(join(e.root, 'outside'), { recursive: true })!)
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log,
      validateFolder: f => { const r = realpathSync(f); return r === allowed || r.startsWith(`${allowed}/`) ? r : undefined },
      harnesses: [
        e.harness('missing', [], { file: () => undefined }),
        e.harness('unauth', ['--auth-status', 'unauthenticated']),
        e.harness('fail-new', ['--fail-new', '-32000']),
        e.harness('agy', ['--profile', 'agy']),
      ],
    })
    cleanups.push(() => acp.end())

    await expect(acp.open({ harness: 'agy', folder: 'relative/path', asksFirst: true })).rejects.toMatchObject({ code: 'folder' } satisfies Partial<AcpRefusal>)
    await expect(acp.open({ harness: 'agy', folder: fileNotDir, asksFirst: true })).rejects.toMatchObject({ code: 'folder' } satisfies Partial<AcpRefusal>)
    await expect(acp.open({ harness: 'agy', folder: outside, asksFirst: true })).rejects.toMatchObject({ code: 'folder' } satisfies Partial<AcpRefusal>)
    await expect(acp.open({ harness: 'missing', folder: allowed, asksFirst: true })).rejects.toMatchObject({ code: 'harness' } satisfies Partial<AcpRefusal>)
    await expect(acp.open({ harness: 'unauth', folder: allowed, asksFirst: true })).rejects.toMatchObject({ code: 'not-signed-in' } satisfies Partial<AcpRefusal>)
    await expect(acp.open({ harness: 'fail-new', folder: allowed, asksFirst: true })).rejects.toMatchObject({ code: 'not-signed-in' } satisfies Partial<AcpRefusal>)
    await expect(acp.open({ harness: 'agy', folder: allowed, asksFirst: true, model: 'no-such-model' })).rejects.toMatchObject({ code: 'model' } satisfies Partial<AcpRefusal>)

    expect(acp.list()).toEqual([])
    const cliHomes = join(e.dir, 'cli-homes')
    expect(existsSync(cliHomes) ? readdirSync(cliHomes) : []).toEqual([])
    const pids = e.readLog().filter(r => r.event === 'boot').map(r => Number(r.pid))
    expect(pids.length).toBeGreaterThanOrEqual(3)
    for (const pid of pids) await vi.waitFor(() => { expect(isAlive(pid)).toBe(false) }, WAIT)
  })

  it('puts the harness settings it needs right at each start, leaves what else stands there, and passes harness meta on session/new and session/resume', async () => {
    const e = makeEnv('acp-meta-', cleanups)
    const meta = { tag: 'from-harness', strict: true }
    const h = e.harness('custom', ['--profile', 'agy'], {
      settings: { path: 'cfg/settings.json', value: { toolPermission: 'request-review' } },
      meta,
    })
    const acp = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, idleMs: 60, harnesses: [h] })
    cleanups.push(() => acp.end())

    const id = await acp.open({ harness: 'custom', folder: e.work, asksFirst: true })
    const settingsPath = join(e.dir, 'harnesses', 'custom', 'cfg', 'settings.json')
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ toolPermission: 'request-review' })

    // Somebody, or that program itself, changes them: it would act unasked from now on.
    writeFileSync(settingsPath, JSON.stringify({ toolPermission: 'always', theme: 'dark' }))
    await vi.waitFor(() => { expect(sessionOf(acp, id)?.running).toBe(false) }, WAIT)
    await acp.say(id, 'resume-with-meta')
    await vi.waitFor(() => { expect(sessionOf(acp, id)?.state).toBe('idle') }, WAIT)
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ toolPermission: 'request-review', theme: 'dark' })

    const recvs = e.readLog().filter(r => r.event === 'recv').map(r => r.msg as { method?: string; params?: { _meta?: unknown } })
    expect(recvs.find(m => m.method === 'session/new')?.params?._meta).toEqual(meta)
    expect(recvs.find(m => m.method === 'session/resume')?.params?._meta).toEqual(meta)
  })

  it('queues three words in FIFO order and runs a word sent during a stop only after the stop finishes', async () => {
    const e = makeEnv('acp-queue-', cleanups)
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log,
      harnesses: [e.harness('agy', ['--profile', 'agy', '--cancel-delay', '150'])],
    })
    cleanups.push(() => acp.end())

    const id = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true, model: 'model-b', effort: 'high' })
    expect(sessionOf(acp, id)).toMatchObject({ model: 'model-b', effort: 'high', state: 'idle' })

    // Three words (two queued in waits) prove FIFO rather than LIFO.
    expect(await acp.say(id, 'first [[delay:100]]')).toBe('said')
    expect(await acp.say(id, 'second')).toBe('waits')
    expect(await acp.say(id, 'third')).toBe('waits')
    await vi.waitFor(() => {
      const done = e.readLog().filter(r => r.event === 'turn-done' && !r.cancelled).map(r => r.text)
      expect(done).toEqual(['first [[delay:100]]', 'second', 'third'])
    }, WAIT)

    // A word sent while a stop is in flight waits for the stop and runs after previously queued words.
    await acp.say(id, '[[delay:3000]] slow')
    await acp.say(id, 'queued-before-stop')
    const pStop = acp.stop(id)
    await new Promise(r => setTimeout(r, 30))
    const pSay = acp.say(id, 'arrived-during-stop')
    await Promise.all([pStop, pSay])
    await vi.waitFor(() => {
      const done = e.readLog().filter(r => r.event === 'turn-done' && !r.cancelled).map(r => r.text)
      expect(done.slice(-2)).toEqual(['queued-before-stop', 'arrived-during-stop'])
      expect(sessionOf(acp, id)?.state).toBe('idle')
    }, WAIT)
  })

  it('says each word to who listens right before its session is given it, with its number, and says when that has answered or failed; it gives it all the same when the listener fails', async () => {
    const e = makeEnv('acp-handed-', cleanups), heard: unknown[] = [], seen = (): number[] => [(r: ReturnType<typeof e.readLog>[number]) => r.event === 'recv' && (r.msg as { method?: string }).method === 'session/prompt', (r: ReturnType<typeof e.readLog>[number]) => r.event === 'turn-done'].map(what => e.readLog().filter(what).length)
    const handed = (id: string, { text, request_id: request }: { text: string; request_id?: string | undefined }): (() => void) => { heard.push([id, text, request, ...seen()]); if (text === 'go') throw new Error('made up'); return () => { heard.push([text, ...seen()]); throw new Error('made up') } }
    const acp = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, handed, harnesses: [e.harness('agy', ['--profile', 'agy'])] })
    cleanups.push(() => acp.end())
    const id = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true })
    await acp.say(id, 'first [[delay:100]]', { request_id: 'r-1' }); await acp.say(id, 'go', { request_id: 'r-2' }); await acp.say(id, 'go')
    await vi.waitFor(() => { expect(heard).toHaveLength(1) }, WAIT)
    await vi.waitFor(() => { expect(e.readLog().filter(r => r.event === 'turn-done').map(r => r.text)).toEqual(['first [[delay:100]]', 'go', 'go']) }, WAIT)
    await acp.say(id, 'and [[long-error]]'); await vi.waitFor(() => { expect(acp.list()[0]).toMatchObject({ state: 'stopped', why: 'error' }) }, WAIT)
    expect(heard).toEqual([[id, 'first [[delay:100]]', 'r-1', 0, 0], ['first [[delay:100]]', 1, 1], [id, 'go', 'r-2', 1, 1], [id, 'go', undefined, 2, 2], [id, 'and [[long-error]]', undefined, 3, 3], ['and [[long-error]]', 4, 3]])
  })

  it('cancels parked and late asks on stop, kills a stubborn turn, kills a process still starting, and drops words that fail to start', async () => {
    const e = makeEnv('acp-stop-', cleanups)
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log, stopMs: 180,
      harnesses: [
        e.harness('agy', ['--profile', 'agy']),
        e.harness('ask-cancel', ['--ask-on-cancel']),
        e.harness('stubborn', ['--ignore-cancel']),
      ],
    })
    cleanups.push(() => acp.end())

    // 1. Stop cancels a parked permission ask
    const id = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true })
    await acp.say(id, '[[ask]]')
    await vi.waitFor(() => { expect(sessionOf(acp, id)?.asks).toHaveLength(1) }, WAIT)
    expect(await acp.stop(id)).toBe(true)
    expect(sessionOf(acp, id)).toMatchObject({ state: 'idle', asks: [] })
    await vi.waitFor(() => {
      const perm = e.readLog().find(r => r.event === 'perm-outcome')
      expect((perm?.perm as { result?: { outcome?: { outcome?: string } } })?.result?.outcome?.outcome).toBe('cancelled')
    }, WAIT)

    // 2. Ask arriving during stop is cancelled at once
    const lateId = await acp.open({ harness: 'ask-cancel', folder: e.work, asksFirst: true })
    await acp.say(lateId, '[[delay:3000]] work')
    await vi.waitFor(() => { expect(sessionOf(acp, lateId)?.state).toBe('working') }, WAIT)
    expect(await acp.stop(lateId)).toBe(true)
    await vi.waitFor(() => {
      const perm = e.readLog().find(r => r.event === 'late-perm-outcome')
      expect((perm?.perm as { result?: { outcome?: { outcome?: string } } })?.result?.outcome?.outcome).toBe('cancelled')
    }, WAIT)
    expect(sessionOf(acp, lateId)?.asks).toEqual([])

    // 3. Turn ignoring session/cancel is force-killed after stopMs
    const sid = await acp.open({ harness: 'stubborn', folder: e.work, asksFirst: true })
    await acp.say(sid, 'stuck [[delay:5000]]')
    await vi.waitFor(() => { expect(sessionOf(acp, sid)?.state).toBe('working') }, WAIT)
    expect(await acp.stop(sid)).toBe(true)
    expect(sessionOf(acp, sid)?.running).toBe(false)
    await acp.end()

    // 4. Stop while resuming a process that hangs on session/resume kills the spawning process
    const hangAcp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log, stopMs: 120, handshakeMs: 30_000,
      harnesses: [e.harness('agy', ['--hang-method', 'session/resume'])],
    })
    cleanups.push(() => hangAcp.end())
    const bootsBefore = e.readLog().filter(r => r.event === 'boot').length
    const pSay = hangAcp.say(id, 'queued-while-spawning')
    const spawnedPid = await vi.waitFor(() => {
      const boots = e.readLog().filter(r => r.event === 'boot')
      expect(boots.length).toBeGreaterThan(bootsBefore)
      return Number(boots.at(-1)!.pid)
    }, WAIT)
    expect(await hangAcp.stop(id)).toBe(true)
    expect(isAlive(spawnedPid)).toBe(false)
    expect(await pSay).toBe('waits')
    expect(sessionOf(hangAcp, id)?.state).toBe('idle')
    await hangAcp.end()

    // 5. A word whose boot/resume fails does not stay in waits
    const badResume = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log,
      harnesses: [e.harness('agy', ['--unknown-resume'])],
    })
    cleanups.push(() => badResume.end())
    const waitsBefore = sessionOf(badResume, id)!.waits.length
    await expect(badResume.say(id, 'do-not-keep')).rejects.toMatchObject({ code: 'unknown-session' })
    expect(sessionOf(badResume, id)!.waits.map(w => w.text)).not.toContain('do-not-keep')
    expect(sessionOf(badResume, id)!.waits).toHaveLength(waitsBefore)
  })

  it('parses ask diff and command details, guards answers, auto-approves only allow_once, and clears dangling asks when a turn ends', async () => {
    const e = makeEnv('acp-perm-', cleanups)
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log,
      harnesses: [
        e.harness('plain', []),
        e.harness('agy', ['--profile', 'agy']),
      ],
    })
    cleanups.push(() => acp.end())

    // 1. Default shape: diff changes + rawInput.command + option validation + double-answer guard
    const id = await acp.open({ harness: 'plain', folder: e.work, asksFirst: true })
    await acp.say(id, 'run [[ask]]')
    const ask = await vi.waitFor(() => {
      const found = sessionOf(acp, id)?.asks[0]
      expect(found).toBeDefined()
      return found!
    }, WAIT)
    expect(sessionOf(acp, id)).toMatchObject({ state: 'stopped', why: 'dialog' })
    expect(ask.command).toBe('echo hi > note.txt')
    expect(ask.changes).toEqual([{ path: 'note.txt', after: 'hi\n' }])
    expect(() => acp.answer(id, ask.key, 'bogus-option')).toThrow(AcpRefusal)
    expect(acp.answer(id, 'stale-wrong-key', 'yes')).toBe(false)
    expect([acp.answer(id, ask.key, 'yes'), acp.answer(id, ask.key, 'yes')]).toEqual([true, false])
    await vi.waitFor(() => { expect(sessionOf(acp, id)?.state).toBe('idle') }, WAIT)
    expect(e.readLog().filter(r => r.event === 'perm-outcome')).toHaveLength(1)

    // 2. Real agy wire shape extracts CommandLine
    const agyId = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true })
    await acp.say(agyId, '[[ask]]')
    const agyAsk = await vi.waitFor(() => {
      const found = sessionOf(acp, agyId)?.asks[0]
      expect(found).toBeDefined()
      return found!
    }, WAIT)
    expect(agyAsk.command).toBe('echo ok > probe.txt')
    expect(acp.answer(agyId, agyAsk.key, agyAsk.options.find(o => o.kind === 'allow_once')!.key)).toBe(true)
    await vi.waitFor(() => { expect(sessionOf(acp, agyId)?.state).toBe('idle') }, WAIT)

    // 3. asksFirst=false auto-approves allow_once, but still parks when only allow_always is offered
    const autoId = await acp.open({ harness: 'plain', folder: e.work, asksFirst: false })
    await acp.say(autoId, 'auto [[ask]]')
    await vi.waitFor(() => { expect(sessionOf(acp, autoId)?.state).toBe('idle'); expect(sessionOf(acp, autoId)?.said?.text).toBeTruthy() }, WAIT)
    expect(sessionOf(acp, autoId)?.asks).toEqual([])
    await acp.say(autoId, '[[ask-no-once]]')
    const noOnce = await vi.waitFor(() => {
      const found = sessionOf(acp, autoId)?.asks[0]
      expect(found).toBeDefined()
      return found!
    }, WAIT)
    expect(sessionOf(acp, autoId)).toMatchObject({ state: 'stopped', why: 'dialog' })
    expect(acp.answer(autoId, noOnce.key, 'always')).toBe(true)
    await vi.waitFor(() => { expect(sessionOf(acp, autoId)?.state).toBe('idle') }, WAIT)

    // 4. Dangling ask left open when a turn replies is cancelled so the next queued turn runs cleanly
    await acp.say(id, '[[ask-dangling]]')
    await acp.say(id, 'after-dangling')
    await vi.waitFor(() => {
      const perm = e.readLog().find(r => r.event === 'dangling-perm-outcome')
      expect((perm?.perm as { result?: { outcome?: { outcome?: string } } })?.result?.outcome?.outcome).toBe('cancelled')
      expect(sessionOf(acp, id)?.state).toBe('idle')
      expect(sessionOf(acp, id)?.asks).toEqual([])
      expect(sessionOf(acp, id)?.said?.text).toBe('reply:after-dangling')
    }, WAIT)
  })

  it('asks no more from the moment its owner says so, and asks again when they take that back: in the same program and its next, with the record as it was', async () => {
    const e = makeEnv('acp-asks-', cleanups), at = (harnesses = [e.harness('plain', [])]) => AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses }), acp = await at(); let ended = false
    cleanups.push(async () => { if (!ended) await acp.end() })
    const id = await acp.open({ harness: 'plain', folder: e.work, asksFirst: true, by: 'Morgan' }), row = (of = acp) => sessionOf(of, id)!, idle = (of = acp) => vi.waitFor(() => { expect(row(of)).toMatchObject({ state: 'idle', asks: [] }) }, WAIT)
    const stands = (of = acp) => vi.waitFor(() => { const ask = row(of).asks[0]; expect(ask).toBeDefined(); return ask! }, WAIT)
    const begun = row().asksSince!; expect(begun).toEqual({ at: expect.any(Number), by: 'Morgan' })
    await acp.say(id, 'one [[ask]]'); const open = await stands(), proc = row().pid

    // What stands open waits for its owner all the same; what is asked after that is allowed, once each.
    const off = acp.asks(id, false, 'Robin'); expect(off).toEqual({ asksFirst: false, at: expect.any(Number), by: 'Robin' }); expect(row()).toMatchObject({ asksFirst: false, asksSince: { at: off.at, by: 'Robin' }, asks: [{ key: open.key }] })
    // A program that is killed now has it, too.
    expect(JSON.parse(readFileSync(join(e.dir, 'sessions.json'), 'utf8'))).toMatchObject({ [id]: { asksFirst: false, asksSince: { at: off.at, by: 'Robin' } } })
    expect(acp.answer(id, open.key, 'yes')).toBe(true); await idle(); await acp.say(id, 'two [[ask]]'); await vi.waitFor(() => { expect(e.readLog().filter(r => r.event === 'perm-outcome')).toHaveLength(2) }, WAIT); await idle(); expect(row().pid).toBe(proc)
    // Said once more it keeps its time and who said it first.
    expect(acp.asks(id, false, 'Morgan')).toEqual(off); expect(() => acp.asks('plain:none', false, 'Robin')).toThrow(AcpRefusal)

    // It holds when this program is started again, and taken back it asks there.
    await acp.end(); ended = true; const next = await at(); cleanups.push(() => next.end())
    expect(row(next)).toMatchObject({ asksFirst: false, asksSince: { at: off.at, by: 'Robin' } }); await next.say(id, 'three [[ask]]'); await vi.waitFor(() => { expect(e.readLog().filter(r => r.event === 'perm-outcome')).toHaveLength(3) }, WAIT); await idle(next)
    expect(next.asks(id, true)).toEqual({ asksFirst: true, at: expect.any(Number) }); await next.say(id, 'four [[ask]]'); const again = await stands(next); expect(next.answer(id, again.key, 'yes')).toBe(true); await idle(next)
  })

  it('does not say that one asks no more, or asks again, while that cannot be written down', async () => {
    const e = makeEnv('acp-asks-disk-', cleanups), acp = await AcpSessions.at({ dir: e.dir, home: e.home, log: e.log, harnesses: [e.harness('plain', [])] }); cleanups.push(() => acp.end())
    const id = await acp.open({ harness: 'plain', folder: e.work, asksFirst: true, by: 'Morgan' }), row = () => sessionOf(acp, id)!, before = row().asksSince, block = join(e.dir, `sessions.json.tmp-${String(process.pid)}`)
    mkdirSync(block); expect(() => acp.asks(id, false, 'Robin')).toThrow(AcpRefusal); expect(row()).toMatchObject({ asksFirst: true, asksSince: before })
    rmSync(block, { recursive: true }); expect(acp.asks(id, false, 'Robin')).toMatchObject({ asksFirst: false, by: 'Robin' })
    // It asks again from now on, and is not said to until it would after a restart, too.
    mkdirSync(block); for (let i = 0; i < 2; i++) expect(() => acp.asks(id, true, 'Morgan')).toThrow(AcpRefusal); expect(row()).toMatchObject({ asksFirst: true, asksSince: { by: 'Morgan' } })
    rmSync(block, { recursive: true }); expect(acp.asks(id, true, 'Morgan')).toMatchObject({ asksFirst: true, by: 'Morgan' }); expect(JSON.parse(readFileSync(join(e.dir, 'sessions.json'), 'utf8'))).toMatchObject({ [id]: { asksFirst: true } })
  })

  it('has Claude Code ask before it does anything, also after it was taken up again, and opens none that cannot be made to ask', async () => {
    const e = makeEnv('acp-mode-', cleanups), { asksIn } = ACP_HARNESSES.find(h => h.id === 'claude-code')!
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log, idleMs: 60,
      harnesses: [
        e.harness('claude-code', ['--profile', 'claude-code'], { asksIn }),
        e.harness('stays', ['--profile', 'claude-code', '--refuse-mode'], { asksIn }),
      ],
    })
    cleanups.push(() => acp.end())
    const id = await acp.open({ harness: 'claude-code', folder: e.work, asksFirst: true })
    for (const words of ['one [[ask]]', 'two [[ask]]']) {
      await acp.say(id, words)
      const ask = await vi.waitFor(() => {
        const found = sessionOf(acp, id)?.asks[0]
        expect(found).toBeDefined()
        return found!
      }, WAIT)
      expect(acp.answer(id, ask.key, 'allow-once')).toBe(true)
      // The second one goes to a program that started anew.
      await vi.waitFor(() => { expect(sessionOf(acp, id)?.running).toBe(false) }, WAIT)
    }
    expect(e.readLog().filter(r => r.event === 'boot')).toHaveLength(2)
    expect(e.readLog().filter(r => r.event === 'did-unasked')).toEqual([])

    await expect(acp.open({ harness: 'stays', folder: e.work, asksFirst: false })).rejects.toMatchObject({ code: 'failed' } satisfies Partial<AcpRefusal>)
    expect(acp.list().map(s => s.id)).toEqual([id])
  })

  it('tracks max_tokens, last reply after tools capped at 2000 chars, title updates, usage context, and whole-word auth errors', async () => {
    const e = makeEnv('acp-state-', cleanups)
    const errScript = join(e.root, 'err-agent.mjs')
    writeFileSync(errScript, `import { createInterface } from 'node:readline'
const mode = process.argv[2]
createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l)
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n')
  else if (m.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-' + mode } }) + '\\n')
  else if (m.method === 'session/prompt') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32001, message: mode === 'author' ? 'missing author header' : 'unauthorized: not signed in' } }) + '\\n')
})`)
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log,
      harnesses: [
        e.harness('fake', ['--usage', '--title-update', 'Harness Title']),
        { id: 'h-author', file: () => process.execPath, args: () => [errScript, 'author'] },
        { id: 'h-auth', file: () => process.execPath, args: () => [errScript, 'auth'] },
      ],
    })
    cleanups.push(() => acp.end())

    // 1. Custom name stays; default name adopts harness title; said keeps only text after tool_call capped at 2000 chars; usage updates context
    const customId = await acp.open({ harness: 'fake', folder: e.work, name: 'Given Name', asksFirst: true })
    const autoId = await acp.open({ harness: 'fake', folder: e.work, asksFirst: true })
    await acp.say(customId, '[[chunks]]')
    await acp.say(autoId, '[[chunks]]')
    await vi.waitFor(() => {
      expect(sessionOf(acp, customId)?.state).toBe('idle')
      expect(sessionOf(acp, autoId)?.state).toBe('idle')
    }, WAIT)
    expect(sessionOf(acp, customId)?.name).toBe('Given Name')
    expect(sessionOf(acp, autoId)?.name).toBe('Harness Title')
    const said = sessionOf(acp, autoId)?.said?.text ?? ''
    expect(said.startsWith('after-tool:XXX')).toBe(true)
    expect(said).not.toContain('first-part')
    expect(said).toHaveLength(2_000)
    expect(sessionOf(acp, autoId)?.context).toEqual({ used: 1200, window: 200000 })

    // 2. max_tokens stopReason marks stopped/error with failed.code='max-tokens'
    await acp.say(autoId, 'cut short [[stop:max_tokens]]')
    await vi.waitFor(() => { expect(sessionOf(acp, autoId)?.failed?.code).toBe('max-tokens') }, WAIT)
    expect(sessionOf(acp, autoId)).toMatchObject({ state: 'stopped', why: 'error', failed: { code: 'max-tokens', at: expect.any(Number) } })

    // 3. failureCodeOf whole-word auth guard: "author" stays SERVER, real auth errors -> AUTH
    const a1 = await acp.open({ harness: 'h-author', folder: e.work, asksFirst: true })
    const a2 = await acp.open({ harness: 'h-auth', folder: e.work, asksFirst: true })
    await acp.say(a1, 'hi'); await acp.say(a2, 'hi')
    await vi.waitFor(() => {
      expect(sessionOf(acp, a1)?.failed?.code).toBe('SERVER')
      expect(sessionOf(acp, a2)?.failed?.code).toBe('AUTH')
    }, WAIT)
  })

  it('evicts the oldest idle process, refuses when all slots are busy, keeps a newly active session from idle-close, and marks mid-turn crashes', async () => {
    const e = makeEnv('acp-slots-', cleanups)
    let clock = 1_000
    const acp = await AcpSessions.at({
      dir: e.dir, home: e.home, log: e.log, most: 2, idleMs: 40, now: () => clock,
      harnesses: [e.harness('agy', ['--bad-lines', '--spawn-grandchild'])],
    })
    cleanups.push(() => acp.end())

    clock += 10
    const s1 = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true })
    clock += 10
    const s2 = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true })
    clock += 10
    // Third open evicts oldest idle (s1)
    const s3 = await acp.open({ harness: 'agy', folder: e.work, asksFirst: true })
    expect(sessionOf(acp, s1)?.running).toBe(false)
    expect(acp.list().filter(s => s.running)).toHaveLength(2)

    // Idle sweep queued right before a new turn begins must leave the newly working turn alone.
    clock += 100
    ;(acp as unknown as { sweepIdle: () => void }).sweepIdle()
    // Both are at work for long enough that a slow machine gets to the next line before either is done.
    await acp.say(s2, '[[delay:1500]] must-finish')
    await acp.say(s3, '[[delay:1500]] busy3')
    await expect(acp.say(s1, 'blocked')).rejects.toMatchObject({ code: 'busy' } satisfies Partial<AcpRefusal>)
    await vi.waitFor(() => {
      expect(e.readLog().some(r => r.event === 'turn-done' && r.text === '[[delay:1500]] must-finish' && !r.cancelled)).toBe(true)
      expect(sessionOf(acp, s2)?.state).toBe('idle')
      expect(sessionOf(acp, s3)?.state).toBe('idle')
    }, WAIT)

    // Mid-turn crash marks stopped/exited with failed.code='interrupted' and clears since/activeAt
    await acp.say(s2, 'boom [[crash]]')
    await vi.waitFor(() => { expect(sessionOf(acp, s2)?.why).toBe('exited') }, WAIT)
    expect(sessionOf(acp, s2)).toMatchObject({ failed: { code: 'interrupted', at: expect.any(Number) } })
    expect(sessionOf(acp, s2)?.since).toBeUndefined()
    expect(sessionOf(acp, s2)?.activeAt).toBeUndefined()

    const gcPids = e.readLog().filter(r => r.event === 'grandchild').map(r => Number(r.grandchildPid))
    await acp.end()
    for (const pid of gcPids) await vi.waitFor(() => { expect(isAlive(pid)).toBe(false) }, WAIT)
  })

  it('defines isolated settings for antigravity, runs the hooks of its owner for claude-code, and blocks path traversal in log lookup', () => {
    const e = makeEnv('acp-harnesses-', cleanups)
    const agy = ACP_HARNESSES.find(h => h.id === 'antigravity')!
    const cc = ACP_HARNESSES.find(h => h.id === 'claude-code')!

    const own = join(e.dir, 'harnesses', 'antigravity')
    expect(agy.args(own)).toEqual(['acp', '--gemini-dir', own])
    expect(agy.settings?.value).toEqual({ toolPermission: 'request-review' })
    // Each is put into the mode that asks, whatever mode it would begin in.
    expect(ACP_HARNESSES.map(h => h.asksIn)).toEqual(['default', 'default'])
    expect(cc.meta).toEqual({ claudeCode: { options: { settingSources: ['user', 'project', 'local'], allowDangerouslySkipPermissions: false } } })

    // Create real files at traversal targets so only safeRawId blocks them.
    const agyValid = join(own, 'antigravity-cli', 'brain', 'ok-id', '.system_generated', 'logs', 'transcript_full.jsonl')
    const agyEsc = join(own, 'antigravity-cli', 'brain', 'escaped', '.system_generated', 'logs', 'transcript_full.jsonl')
    mkdirSync(dirname(agyValid), { recursive: true }); writeFileSync(agyValid, '{}\n')
    mkdirSync(dirname(agyEsc), { recursive: true }); writeFileSync(agyEsc, '{}\n')
    expect(agy.log?.(e.home, own, 'ok-id')).toBe(agyValid)
    for (const bad of ['', '.', '..', '../brain/escaped', 'a/b', 'a\\b', 'ok\0id']) {
      expect(agy.log?.(e.home, own, bad), `agy ${bad}`).toBeUndefined()
    }

    const ccValid = join(e.home, '.claude', 'projects', 'p1', 'ok-cc.jsonl')
    const ccEsc = join(e.home, '.claude', 'projects', 'p1', 'sub', 'esc.jsonl')
    mkdirSync(dirname(ccValid), { recursive: true }); writeFileSync(ccValid, '{}\n')
    mkdirSync(dirname(ccEsc), { recursive: true }); writeFileSync(ccEsc, '{}\n')
    expect(cc.log?.(e.home, own, 'ok-cc')).toBe(ccValid)
    for (const bad of ['', '.', '..', 'sub/esc', '../p1/ok-cc', 'a\\b', 'ok\0cc']) {
      expect(cc.log?.(e.home, own, bad), `cc ${bad}`).toBeUndefined()
    }
  })
})
