// @vitest-environment node
/** Where a `;`, a `|`, an `&` or a line break ends a statement of a shell command, and where it does not. */
import { describe, expect, it } from 'vitest'
import { segments } from '../../src/superagent/host/credential-audit.ts'

const raw = String.raw
const trimmed = (command: string): string[] => segments(command).map(part => part.trim())

describe('the statements of a command', () => {
  it('ends one at ; | || && & and a line break', () => {
    expect(trimmed('a; b | c || d && e & f\ng')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  })

  it('does not end one inside quotes', () => {
    expect(trimmed('echo "a;b" | cat')).toEqual(['echo "a;b"', 'cat'])
    expect(trimmed("echo 'a|b'; ls")).toEqual(["echo 'a|b'", 'ls'])
    expect(trimmed('echo "a\nb"; ls')).toEqual(['echo "a\nb"', 'ls'])
  })

  it('takes a backslash outside quotes with the character after it', () => {
    expect(trimmed(raw`echo a\; b`)).toEqual([raw`echo a\; b`])
    expect(trimmed(raw`echo a\| b`)).toEqual([raw`echo a\| b`])
    expect(trimmed(raw`echo a\&b`)).toEqual([raw`echo a\&b`])
    expect(trimmed('echo a\\\nb; ls')).toEqual(['echo a\\\nb', 'ls'])
  })

  it('opens no string at an escaped quote', () => {
    expect(trimmed(raw`echo \"a; ls`)).toEqual([raw`echo \"a`, 'ls'])
    expect(trimmed(raw`echo \'a; ls`)).toEqual([raw`echo \'a`, 'ls'])
    expect(trimmed(raw`echo \"a "b;c"; ls`)).toEqual([raw`echo \"a "b;c"`, 'ls'])
    expect(trimmed(raw`echo \"a "b|c" | cat`)).toEqual([raw`echo \"a "b|c"`, 'cat'])
  })

  it('keeps an escaped backslash from escaping what follows it', () => {
    const two = String.fromCharCode(92, 92)
    expect(trimmed(`echo ${two}; ls`)).toEqual([`echo ${two}`, 'ls'])
    expect(trimmed(`echo ${two}"a;b"; ls`)).toEqual([`echo ${two}"a;b"`, 'ls'])
  })

  it('takes a backslash inside double quotes with the character after it, and none inside single quotes', () => {
    expect(trimmed(raw`echo "a \" ; b"; ls`)).toEqual([raw`echo "a \" ; b"`, 'ls'])
    expect(trimmed(raw`echo 'a\'; ls`)).toEqual([raw`echo 'a\'`, 'ls'])
  })

  it('reads a long run of escapes in one pass', () => {
    const began = Date.now()
    expect(segments(raw`\"`.repeat(8000))).toHaveLength(1)
    expect(segments(raw`\;`.repeat(8000))).toHaveLength(1)
    expect(segments('\\'.repeat(15000))).toHaveLength(1)
    expect(Date.now() - began).toBeLessThan(1000)
  })
})
