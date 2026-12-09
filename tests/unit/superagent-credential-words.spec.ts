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

  it('takes a backslash and the character after it together: an escaped quote opens nothing', () => {
    expect(words('echo \\"a b\\" x "c d"')).toEqual(['echo', '\\"a', 'b\\"', 'x', 'c d'])
    expect(words('a\\ b c')).toEqual(['a\\', 'b', 'c'])
    expect(words('cat \\"a "b c"; true')).toEqual(['cat', '\\"a', 'b c;', 'true'])
  })

  it('reads a long run of quotes that never close in one pass', () => {
    const began = Date.now()
    const escapedAndOpen = '"' + String.fromCharCode(92)
    expect(words(escapedAndOpen.repeat(7950))).toHaveLength(1)
    expect(words('"'.repeat(8000))).toHaveLength(1)
    expect(Date.now() - began).toBeLessThan(1000)
  })

  it('keeps an escaped quote inside a double-quoted stretch as it was written', () => {
    expect(words('a "b \\" c" d')).toEqual(['a', 'b \\" c', 'd'])
  })
  it('keeps a substitution whole in its word, spaces and quotes inside it included', () => {
    expect(words('A=$(echo x) cat f')).toEqual(['A=$(echo x)', 'cat', 'f'])
    expect(words('A=`echo x` cat f')).toEqual(['A=`echo x`', 'cat', 'f'])
    expect(words('A=$(echo "x y") cat f')).toEqual(['A=$(echo "x y")', 'cat', 'f'])
    expect(words("A=$(echo 'x y') cat f")).toEqual(["A=$(echo 'x y')", 'cat', 'f'])
    expect(words('cat $(echo a b)c d')).toEqual(['cat', '$(echo a b)c', 'd'])
    expect(words('x$(echo a)y$(echo b c)z')).toEqual(['x$(echo a)y$(echo b c)z'])
    expect(words('A=$(echo $(date +%s) y) cat f')).toEqual(['A=$(echo $(date +%s) y)', 'cat', 'f'])
    expect(words('A=$(echo ")") cat f')).toEqual(['A=$(echo ")")', 'cat', 'f'])
  })

  it('reads a substitution that never closes to the end of the text, and an escaped $( as plain text', () => {
    expect(words('A=$(echo x cat f')).toEqual(['A=$(echo x cat f'])
    expect(words('A=`echo x cat f')).toEqual(['A=`echo x cat f'])
    expect(words('echo \\$(a b) c')).toEqual(['echo', '\\$(a', 'b)', 'c'])
    expect(words("echo '$(a b)' c")).toEqual(['echo', '$(a b)', 'c'])
  })

  it('reads a long run of substitutions that never close in one pass', () => {
    const began = Date.now()
    expect(words('$('.repeat(8000))).toHaveLength(1)
    expect(words('`'.repeat(8000))).toHaveLength(1)
    expect(words('$(a '.repeat(3000))).toHaveLength(1)
    expect(words('${'.repeat(8000))).toHaveLength(1)
    expect(words('${a '.repeat(3000))).toHaveLength(1)
    expect(Date.now() - began).toBeLessThan(1000)
  })
  it('keeps a ${ } expansion whole in its word, spaces, quotes and nested expansions inside it included', () => {
    expect(words('X=${Y:-a b} cat f')).toEqual(['X=${Y:-a b}', 'cat', 'f'])
    expect(words('X=${Y:-"a b"} cat f')).toEqual(['X=${Y:-"a b"}', 'cat', 'f'])
    expect(words('X=${Y:-${Z:-c d}} cat f')).toEqual(['X=${Y:-${Z:-c d}}', 'cat', 'f'])
    expect(words('X=${Y:-$(echo a b)} cat f')).toEqual(['X=${Y:-$(echo a b)}', 'cat', 'f'])
    expect(words('x${A}y${B:-c d}z e')).toEqual(['x${A}y${B:-c d}z', 'e'])
    expect(words('X=${Y:-a b cat f')).toEqual(['X=${Y:-a b cat f'])
    expect(words("echo '${A:-b c}' d")).toEqual(['echo', '${A:-b c}', 'd'])
  })
})
