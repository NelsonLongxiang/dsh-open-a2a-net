// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { dispatch, terminalCommand, terminalTools } from '../../cli/terminal.mjs'
import { parseAction, type Action } from '../../src/terminal/protocol.ts'
import { localPolicy } from '../../src/terminal/settings.ts'
import { TerminalOpenFailure, TerminalService, type Principal, type BashSession } from '../../src/terminal/service.ts'

// Simulate only the driver-owned starting folder. The Windows runner verifies the real path and PTY.
vi.mock('../../src/terminal/settings.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/terminal/settings.ts')>(),
  initialDiskFolder: (root: string, relative: string) => relative === '.' ? root : undefined,
}))

const team = 'dsh/canvas/demo'
const who: Principal = { handle: 'alice/1111111111111111', publicKey: 'first' }
const work = '9'.repeat(32)
const start = (): Action => ({ act: 'start', team, folder: '.', work, requestId: randomUUID() })
const services: TerminalService[] = []
afterEach(async () => { for (const service of services.splice(0)) await service.dispose() })

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'disk-terminal-'))
  const config = join(dir, 'terminals.json')
  const set = (extra: object) => writeFileSync(config, JSON.stringify({
    on: true, teams: { [team]: { agent: 'agent', trusted: [who.handle], ...extra } },
  }))
  set({ disk: true })
  const lease = { root: 'T:\\files', verify: vi.fn(async () => true), release: vi.fn() }
  const attach = vi.fn(async () => lease)
  const close = vi.fn<BashSession['close']>(async () => ({ reason: 'closed' }))
  const send = vi.fn(async () => 'sent')
  const open = vi.fn(async () => ({
    online: () => true, send, close, interrupt: async () => {},
    read: async () => ({ text: '', totalLines: 0, lineBegin: 0, lineEnd: 0, truncated: false }),
  }))
  const service = new TerminalService({ ledger: join(dir, 'audit.sqlite'), admits: () => true, present: () => true,
    policy: t => localPolicy(config, t), attach, open })
  services.push(service)
  const request = (action: Action) => service.request(who, action)
  return { dir, config, set, lease, attach, open, close, send, request, hosts: () => service.hosts('agent') }
}

describe('the starting folder belongs to the requesting disk member', () => {
  it('sends the opened root from both clients when only work is specified, without mutating the request', async () => {
    const args = Object.freeze({ team, work })
    const address = 'a2a://fixture/terminal/' + randomUUID()
    const post = vi.fn(async (_raw: string) => ({ ok: true, running: true, address, handoff: { address, host: 'https://fixture.invalid' } }))
    const cli = await terminalCommand(['start'], new Map([['--team', team], ['--work', work]]), post)
    const mcp = await dispatch('start', args, post)
    expect(terminalTools.find(t => t.name === 'start').inputSchema.required).toEqual(['team'])
    for (const result of [cli, mcp]) {
      expect(result.ok).toBe(true)
      expect(result.hint).toContain('工单根目录')
      expect(result.hint).not.toContain(work)
    }
    expect(post).toHaveBeenCalledTimes(2)
    for (const [raw] of post.mock.calls) expect(JSON.parse(raw)).toMatchObject({ act: 'start', team, work, folder: '.' })
    await dispatch('start', { ...args, folder: '草稿' }, post)
    expect(JSON.parse(post.mock.calls[2]![0]).folder).toBe('草稿')
  })

  it('never guesses a workspace or converts an invalid folder to the root', async () => {
    const post = vi.fn()
    const missing = await terminalCommand(['start'], new Map([['--team', team]]), post)
    expect(missing).toMatchObject({ code: 'bad-request', next: expect.stringMatching(/disk open/) })
    for (const extra of [{}, { work: 'invalid' }, { work, folder: '' }, { work, folder: null }]) {
      expect(await dispatch('start', { team, ...extra }, post)).toMatchObject({ code: 'bad-request' })
      expect(parseAction({ act: 'start', team, requestId: randomUUID(), ...extra })).toBeUndefined()
    }
    expect(post).not.toHaveBeenCalled()
    const stale = await dispatch('start', { team, work }, async () => ({ ok: false, code: 'not-found', next: 'Check membership.' }))
    expect(stale.hint).toContain('disk open')
    expect(stale.hint).not.toContain(work)
  })

  it('selects each named lease independently when the same member has two works open', async () => {
    const f = setup()
    const other = '8'.repeat(32)
    const started = (id: string) => f.request(parseAction({ act: 'start', team, requestId: randomUUID(), work: id })!)
    expect(await started(work)).toMatchObject({ running: true })
    f.attach.mockResolvedValueOnce({ ...f.lease, root: 'R:\\second' })
    expect(await started(other)).toMatchObject({ running: true })
    expect(f.attach).toHaveBeenNthCalledWith(1, team, who, work)
    expect(f.attach).toHaveBeenNthCalledWith(2, team, who, other)
    for (const [index, root] of [f.lease.root, 'R:\\second'].entries()) {
      expect(f.open).toHaveBeenNthCalledWith(index + 1, team, expect.anything(), root, expect.any(Function), expect.any(Function))
    }
  })

  it('forwards the opaque work ID only on start, from CLI, MCP and the signed protocol', async () => {
    const post = vi.fn(async (body: string) => ({ ok: !!parseAction(JSON.parse(body)) }))
    const answer = await terminalCommand(['start'], new Map([['--team', team], ['--folder', '.'], ['--work', work]]), post)
    expect(answer.ok).toBe(true)
    expect(JSON.parse(post.mock.calls[0]![0])).toMatchObject({ team, work, folder: '.', act: 'start' })
    expect(terminalTools.filter(t => t.inputSchema.properties.work).map(t => t.name)).toEqual(['start'])
    for (const bad of ['../', 'R:\\files', 'ABC', '1'.repeat(31)]) expect(parseAction({ ...start(), work: bad })).toBeUndefined()
  })

  it('requires exactly one source and forbids a client-selected switch to another root', async () => {
    const f = setup()
    f.set({ root: f.dir, disk: true })
    expect(localPolicy(f.config, team).on).toBe(false)
    f.set({ root: f.dir })
    expect(await f.request(start())).toMatchObject({ code: 'bad-folder' })
    f.set({ disk: true })
    expect(await f.request({ ...start(), work: undefined })).toMatchObject({ code: 'bad-folder' })
    expect(f.attach).not.toHaveBeenCalled()
    expect(f.open).not.toHaveBeenCalled()
  })

  it('holds the member before asynchronous disk attachment and unpins it after a rejected opening', async () => {
    const f = setup()
    const states: boolean[] = []
    f.attach.mockImplementationOnce(async () => {
      states.push(f.hosts())
      await Promise.resolve()
      states.push(f.hosts())
      throw Error('draft already held')
    })
    expect(f.hosts()).toBe(false)
    expect(await f.request(start())).toMatchObject({ code: 'not-found' })
    expect(states).toEqual([true, true])
    expect(f.open).not.toHaveBeenCalled()
    expect(f.hosts()).toBe(false)
  })

  it('rechecks disabled disk policy after attachment, before Bash is opened', async () => {
    const f = setup()
    f.attach.mockImplementationOnce(async () => {
      f.set({ disk: true, on: false })
      return f.lease
    })
    expect(await f.request(start())).toMatchObject({ code: 'unavailable' })
    expect(f.open).not.toHaveBeenCalled()
    expect(f.lease.release).toHaveBeenCalledOnce()
    expect(f.hosts()).toBe(false)
    f.set({ disk: true, on: 'no' })
    const bad = vi.fn()
    expect(localPolicy(f.config, team, bad).on).toBe(false)
    expect(bad).toHaveBeenCalledOnce()
  })

  it('checks again after acquisition and releases a rejected folder before any PTY input', async () => {
    const f = setup()
    expect(await f.request({ ...start(), folder: '..' })).toMatchObject({ code: 'bad-folder' })
    expect(f.lease.release).toHaveBeenCalledTimes(1)
    f.lease.verify.mockResolvedValueOnce(false)
    expect(await f.request(start())).toMatchObject({ code: 'unavailable' })
    expect(f.attach).toHaveBeenCalledWith(team, who, work)
    expect(f.open).not.toHaveBeenCalled()
    expect(f.lease.release).toHaveBeenCalledTimes(2)
    f.lease.verify.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await f.request({ ...start(), text: 'never' })).toMatchObject({ code: 'unavailable' })
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.lease.release).toHaveBeenCalledTimes(3)
  })

  it('does not send to a stale mount or release it after an uncertain terminal stop', async () => {
    const f = setup()
    const action = start()
    const opened = await f.request(action)
    if (!opened.ok) throw Error(opened.code)
    const address = String(opened.address)
    expect(await f.request({ ...action, work: '8'.repeat(32) })).toMatchObject({ code: 'conflict' })
    expect(f.open).toHaveBeenCalledOnce()
    f.lease.verify.mockResolvedValue(false)
    expect(await f.request({ act: 'type', requestId: randomUUID(), address, text: 'never', epoch: 1, seq: 1 })).toMatchObject({ code: 'unavailable' })
    expect(f.send).not.toHaveBeenCalled()
    f.close.mockResolvedValueOnce({ reason: 'cleanup-unconfirmed' })
    expect(await f.request({ act: 'stop', requestId: randomUUID(), address })).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(f.lease.release).not.toHaveBeenCalled()
    expect(f.hosts()).toBe(true)
    expect(await f.request({ act: 'stop', requestId: randomUUID(), address })).toMatchObject({ reason: 'closed' })
    expect(f.hosts()).toBe(false)
    expect(f.lease.release).toHaveBeenCalledOnce()
  })

  it('keeps the work reserved when DSH could not confirm cleanup of a failed start', async () => {
    const f = setup()
    const action = start()
    const leftovers = [{ pid: 123, name: 'worker' }]
    f.open.mockRejectedValueOnce(new TerminalOpenFailure({ reason: 'cleanup-unconfirmed', leftovers }))
    expect(await f.request(action)).toMatchObject({ code: 'cleanup-unconfirmed', leftovers })
    expect(await f.request(action)).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(f.attach).toHaveBeenCalledOnce()
    expect(f.open).toHaveBeenCalledOnce()
    expect(f.lease.release).not.toHaveBeenCalled()
  })
})
