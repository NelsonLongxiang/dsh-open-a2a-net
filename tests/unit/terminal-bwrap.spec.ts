import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Guard } from '../../src/terminal/guard.ts'

const system = vi.hoisted(() => ({ installed: true, probe: vi.fn() }))
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  existsSync: (name: string) => system.installed && (name === '/usr/bin/bwrap' || name === '/usr/bin/script'),
}))
vi.mock('node:child_process', () => ({ execFile: system.probe }))

describe.skipIf(process.platform !== 'linux')('Linux shared terminal launcher', () => {
  const prepare = () => Guard.prepare({ root: '/', agent: 'm', lifetimeMs: 5000, memoryMiB: 64 }, '/', '/fixture')
  beforeEach(() => {
    system.installed = true
    system.probe.mockReset()
  })

  it('uses plain Bash without probing when a required tool is missing', async () => {
    system.installed = false
    const result = await prepare()
    expect(result.nestedPty).toBe(false)
    expect(result.shellArgs).toContain('/bin/bash')
    expect(system.probe).not.toHaveBeenCalled()
  })

  it('probes the requested namespace with a bounded fixed command and falls back when the system denies it', async () => {
    system.probe.mockImplementationOnce((_, __, ___, done) => done(Error('Operation not permitted')))
    const plain = await prepare()
    expect(plain.nestedPty).toBe(false)
    expect(plain.shellArgs).not.toContain('/usr/bin/bwrap')
    expect(plain.shellArgs).toContain('/bin/bash')
    expect(system.probe).toHaveBeenCalledTimes(1)
    const [file, args, options] = system.probe.mock.calls[0]!
    expect(file).toBe('/usr/bin/bwrap')
    expect(args).toContain('--unshare-pid')
    expect(args.slice(-2)).toEqual(['--', '/bin/true'])
    expect(JSON.stringify(args)).not.toContain('/fixture')
    expect(options.timeout).toBeGreaterThan(0)
    expect(options.timeout).toBeLessThanOrEqual(2000)
    // A temporary denial cannot change the next launch or cause a second spawn of the first PTY.
    system.probe.mockImplementationOnce((_, __, ___, done) => done(null, ''))
    const nested = await prepare()
    expect(nested.nestedPty).toBe(true)
    expect(nested.shellArgs.slice(nested.shellArgs.indexOf(file), nested.shellArgs.indexOf('/usr/bin/script')))
      .toEqual([file, ...args.slice(0, -1)])
    expect(nested.shellArgs).toContain('/usr/bin/script')
    expect(system.probe).toHaveBeenCalledTimes(2)
  })
})
