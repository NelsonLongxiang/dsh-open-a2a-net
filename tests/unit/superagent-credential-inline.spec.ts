// @vitest-environment node
/** Wrappers that run a program named after their own words, where nothing protected is read: no card. */
import { describe, expect, it } from 'vitest'
import { credentialVerdict } from '../../src/superagent/host/credential-audit.ts'

const card = (command: string) => credentialVerdict('bash', { command }, { homeDir: '/home/dev' }).card

describe('a wrapper that reads nothing protected', () => {
  it('raises no card', () => {
    for (const command of ['env -S "ls -la" /tmp', 'flock /tmp/lock -c "make test"', 'flock -n /tmp/lock ls -la', 'env -S "echo done"']) {
      expect(card(command), command).toEqual([])
    }
  })
})
