// @vitest-environment node
/** #990: what is said to a session while it sleeps is on disk until the session has heard it. */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { KEPT_WORDS_CAP, KeptWords } from '../../src/kept-words.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const A = 'session-aaaaaaaa00001111', B = 'session-bbbbbbbb00002222'
const open = (path = join(mkdtempSync(join(tmpdir(), 'kept-words-')), 'a2a', 'kept-words.json')) => {
  const warned: string[] = []
  return { path, warned, words: new KeptWords(path, message => { warned.push(message) }) }
}

describe('KeptWords', () => {
  it('has what is kept for each session in order, a message with its source as it was, and has it after a restart', () => {
    const first = open()
    const decision: UserMessage = { id: MessageId('consent-notice-1'), role: 'user', content: [{ type: 'text', text: '已批准' }], source: { kind: 'user' } }
    first.words.keep(A, '第一句')
    first.words.keep(B, '另一席的')
    first.words.keep(A, decision)
    const again = open(first.path)
    expect([again.words.sessions(), again.words.has(A), again.words.take(A), again.words.take(B)]).toEqual([[A, B], true, ['第一句', decision], ['另一席的']])
    expect([...first.warned, ...again.warned]).toEqual([])
  })

  it('keeps nothing any longer once it is taken, after a restart either', () => {
    const { path, words } = open()
    words.keep(A, '第一句')
    words.keep(B, '另一席的')
    words.take(A)
    for (const now of [words, open(path).words]) expect([now.sessions(), now.has(A), now.take(A)]).toEqual([[B], false, []])
  })

  it('keeps the last hundred for a session', () => {
    const { path, words } = open()
    for (let i = 1; i <= KEPT_WORDS_CAP + 2; i++) words.keep(A, String(i))
    const kept = open(path).words.take(A)
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([KEPT_WORDS_CAP, '3', String(KEPT_WORDS_CAP + 2)])
  })

  it('writes a file only its owner reads, whole, and none while nothing is kept', () => {
    const { path, words } = open()
    words.take(A)
    expect(existsSync(path)).toBe(false)
    words.keep(A, '第一句')
    expect([statSync(path).mode & 0o777, readdirSync(dirname(path)), JSON.parse(readFileSync(path, 'utf8'))]).toEqual([0o600, ['kept-words.json'], { [A]: ['第一句'] }])
  })

  it('says so when the file cannot be read or written, and goes on in memory', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'kept-words-')), 'taken')
    writeFileSync(file, 'not json')
    const damaged = open(file)
    expect([damaged.words.sessions(), damaged.warned]).toEqual([[], [expect.stringContaining('could not be read')]])
    const { warned, words } = open(join(file, 'kept-words.json'))
    warned.length = 0
    words.keep(A, '第一句')
    expect(warned).toEqual([expect.stringContaining('could not be written')])
    expect(words.take(A)).toEqual(['第一句'])
  })
})
