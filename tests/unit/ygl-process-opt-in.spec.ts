/** A test that needs the real ygl-trees process says so, and gets the module as the plugin ships it. */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { ensureTeamYglHome, refreshYglCapabilities } from '../../src/superagent/host/teams.ts'

vi.unmock('../../src/superagent/host/ygl-home.ts')

// This file only checks the switch: the process call is recorded here, not made.
const started = vi.hoisted(() => [] as string[])
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFile = (file: string, args: readonly string[], _options: unknown, done: (error: Error) => void): void => {
    started.push([file, ...args].join(' '))
    done(Object.assign(new Error('not in this test'), { code: 'ENOENT' }))
  }
  return { ...actual, default: { ...actual, execFile }, execFile }
})

describe('shared test setup: ygl-trees, switched on', () => {
  it('reaches the process call for the workspace and the version', async () => {
    const logger = { warn: () => {} }
    await ensureTeamYglHome({ logger, home: mkdtempSync(join(tmpdir(), 'a2a-ygl-optin-')) })
    await refreshYglCapabilities({ logger })
    expect(started.map(command => command.replace(/^.*?(db init|--version)$/, '$1'))).toEqual(['db init', '--version'])
  })
})
