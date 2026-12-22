// @vitest-environment node
/** #990: a map by session id that is kept in a file. How it writes, and what it does when it cannot, is in kept-words.spec.ts. */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SessionFile } from '../../src/session-file.ts'
import { mkdtempSync } from '../temp-dirs.ts'

it('SessionFile has after a restart what of each value is meant to be in the file', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'session-file-')), 'marks.json')
  const open = () => new SessionFile<{ since: number; said?: string }>({
    path, what: 'marks', warn: message => { throw new Error(message) }, write: ({ since }) => ({ since }),
  })
  const marks = open()
  marks.set('a', { since: 1 }).set('b', { since: 2, said: 'x' })
  expect(marks.get('b')).toEqual({ since: 2, said: 'x' })
  expect([marks.delete('a'), marks.delete('a')]).toEqual([true, false])
  expect([...open()]).toEqual([['b', { since: 2 }]])
})
