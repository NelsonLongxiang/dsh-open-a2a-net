/** The shared test setup (tests/setup-no-ygl-process.ts): by default no test starts the machine's ygl-trees. */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
// The path the plugin imports them by.
import { ensureTeamYglHome, ensureTeamYglProject, startWhenYglKnown } from '../../src/superagent/host/teams.ts'
import { refreshYglCapabilities } from '../../src/superagent/host/ygl-home.ts'

const started = vi.hoisted(() => [] as string[])
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFile = (file: string, args: readonly string[], _options: unknown, done: (error: Error) => void): void => {
    started.push([file, ...args].join(' '))
    done(Object.assign(new Error('not in this test'), { code: 'ENOENT' }))
  }
  return { ...actual, default: { ...actual, execFile }, execFile }
})

describe('shared test setup: ygl-trees', () => {
  it('starts no process from the calls a booted plugin makes, which answer as without ygl-trees', async () => {
    const logger = { warn: () => {} }
    const home = mkdtempSync(join(tmpdir(), 'a2a-ygl-default-'))
    await expect(ensureTeamYglHome({ logger, home })).resolves.toBe('unavailable')
    await expect(ensureTeamYglProject('team-default', { logger, home })).resolves.toBe('unavailable')
    await expect(refreshYglCapabilities({ logger })).resolves.toEqual({ briefHonorsProject: false, kbScope: false })
    await new Promise<void>(done => { startWhenYglKnown(done, { logger }) })
    expect(started).toEqual([])
  })
})
