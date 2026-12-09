// @vitest-environment node
/** The words of a shell command: the quotes come off, and a quoted stretch inside a word stays in that word. */
import { describe, expect, it } from 'vitest'
import { words } from '../../src/superagent/host/credential-audit.ts'

describe('the words of a command', () => {
  it('splits at spaces and takes the quotes off', () => {
    expect(words('a "b c" d')).toEqual(['a', 'b c', 'd'])
    expect(words("a 'b c' d")).toEqual(['a', 'b c', 'd'])
    expect(words('  a   b ')).toEqual(['a', 'b'])
    expect(words('')).toEqual([])
  })

  it('keeps a quoted stretch inside a word in that word', () => {
    expect(words('key="a b" next')).toEqual(['key=a b', 'next'])
    expect(words("key='a b'rest next")).toEqual(['key=a brest', 'next'])
    expect(words('x"a b"y')).toEqual(['xa by'])
    expect(words('"a"\'b\'c')).toEqual(['abc'])
  })

  it('keeps an empty quoted word, and what a quote that never closes holds', () => {
    expect(words('a "" b')).toEqual(['a', '', 'b'])
    expect(words('a "b c')).toEqual(['a', '"b', 'c'])
    expect(words('a \'b c')).toEqual(['a', "'b", 'c'])
  })

  it('keeps an escaped quote inside a double-quoted stretch as it was written', () => {
    expect(words('a "b \\" c" d')).toEqual(['a', 'b \\" c', 'd'])
  })
})
