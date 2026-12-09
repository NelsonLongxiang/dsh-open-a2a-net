// @vitest-environment node
/**
 * #1283: the access audit runs on every tool call and on every text the observer reads. A few of its names are looked for
 * word by word; a text that holds none of their places must not be cut into words for them.
 */
import { describe, expect, it, vi } from 'vitest'
import { credentialAccess } from '../../src/superagent/host/credential-audit.ts'

describe('the names that are looked for word by word', () => {
  it('a text that holds none of those places is not cut into words', () => {
    const split = vi.spyOn(String.prototype, 'split')
    const found = credentialAccess('w '.repeat(1_000))
    const cuts = split.mock.calls.length
    split.mockRestore()
    expect(found).toEqual([])
    expect(cuts).toBe(0)
  })

  it('a text that holds one is still read word by word', () => {
    for (const path of ['/a/keys/deep/x.json', '/h/.dsh/profiles/web/cordis.override.yml', '/w/ygl-trees.db']) {
      expect(credentialAccess(`see ${path}`), path).toContain('credential-file')
    }
    for (const text of ['/a/keys/ x.json', '/h/.dsh/profiles/web/ cordis.yml', 'ygl x.db']) {
      expect(credentialAccess(`see ${text}`), text).toEqual([])
    }
  })
})
