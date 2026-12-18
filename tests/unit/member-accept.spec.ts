import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeFileSync } from 'node:fs'
import { mkdtempSync } from '../temp-dirs.ts'
import { MemberAcceptBook } from '../../src/member-accept.ts'

const a = 'session-0123456789abcdef', b = 'session-aaaaaaaaaaaaaaaa'

describe('#1472 member acceptance', () => {
  it('defaults on, persists per member, and can be reenabled', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'member-accept-')), 'member-accept.json')
    const first = new MemberAcceptBook(path)
    expect(first.accepting(a)).toBe(true)
    first.set(a, false)
    const restarted = new MemberAcceptBook(path)
    expect(restarted.accepting(a)).toBe(false)
    expect(restarted.accepting(b)).toBe(true)
    restarted.set(a, true)
    expect(new MemberAcceptBook(path).accepting(a)).toBe(true)
  })
  it('does not overwrite an unreadable journal', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'member-accept-')), 'member-accept.json')
    writeFileSync(path, 'bad')
    const book = new MemberAcceptBook(path)
    expect(book.accepting(a)).toBe(false)
    expect(() => book.set(a, true)).toThrow('unavailable')
  })
})
