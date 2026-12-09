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
  it('keeps a substitution whole: its own ; | && || & and line breaks end no statement of the outer command', () => {
    expect(trimmed('A=$(echo x; echo y) cat f')).toEqual(['A=$(echo x; echo y) cat f'])
    expect(trimmed('A=`echo x; echo y` cat f')).toEqual(['A=`echo x; echo y` cat f'])
    expect(trimmed('A=$(a && b || c | d & e) cat f')).toEqual(['A=$(a && b || c | d & e) cat f'])
    expect(trimmed('A=$(a\nb) cat f')).toEqual(['A=$(a\nb) cat f'])
    expect(trimmed('echo $(a; b); cat f')).toEqual(['echo $(a; b)', 'cat f'])
    expect(trimmed('echo `a; b` | cat f')).toEqual(['echo `a; b`', 'cat f'])
    expect(trimmed('echo $(a $(b; c); d); ls')).toEqual(['echo $(a $(b; c); d)', 'ls'])
  })

  it('reads a substitution inside double quotes the same way, quotes of its own included', () => {
    expect(trimmed('echo "$(a; b)"; ls')).toEqual(['echo "$(a; b)"', 'ls'])
    expect(trimmed('echo "$(echo "q;r")" ; ls')).toEqual(['echo "$(echo "q;r")"', 'ls'])
    expect(trimmed('echo "`a; b`"; ls')).toEqual(['echo "`a; b`"', 'ls'])
    expect(trimmed('echo "a \\$(b; c)"; ls')).toEqual(['echo "a \\$(b; c)"', 'ls'])
  })

  it('does not take an escaped, single-quoted or unclosed one for a substitution', () => {
    expect(trimmed(raw`echo \$(a; b); ls`)).toEqual([raw`echo \$(a`, 'b)', 'ls'])
    expect(trimmed("echo '$(a; b)'; ls")).toEqual(["echo '$(a; b)'", 'ls'])
    expect(trimmed('echo $(a; b')).toEqual(['echo $(a; b'])
    expect(trimmed('echo `a; b')).toEqual(['echo `a; b'])
  })

  it('reads a long run of substitutions in one pass', () => {
    const began = Date.now()
    expect(segments('$('.repeat(8000))).toHaveLength(1)
    expect(segments('`'.repeat(8000))).toHaveLength(1)
    expect(segments('$(a;'.repeat(3000))).toHaveLength(1)
    expect(segments('$(a); '.repeat(2000))).toHaveLength(2001)
    expect(segments('${'.repeat(8000))).toHaveLength(1)
    expect(segments('${a;'.repeat(3000))).toHaveLength(1)
    expect(segments('${a}; '.repeat(2000))).toHaveLength(2001)
    expect(Date.now() - began).toBeLessThan(1000)
  })
  it('keeps a ${ } expansion whole as well, nested ones and quotes inside it included', () => {
    expect(trimmed('X=${Y:-a; b} cat f')).toEqual(['X=${Y:-a; b} cat f'])
    expect(trimmed('X=${Y:-a && b | c} cat f')).toEqual(['X=${Y:-a && b | c} cat f'])
    expect(trimmed('X=${Y:-${Z:-a; b}; c} cat f')).toEqual(['X=${Y:-${Z:-a; b}; c} cat f'])
    expect(trimmed('X=${Y:-"}; a"} cat f; ls')).toEqual(['X=${Y:-"}; a"} cat f', 'ls'])
    expect(trimmed('X=${Y:-$(a; b)} cat f; ls')).toEqual(['X=${Y:-$(a; b)} cat f', 'ls'])
    expect(trimmed('echo ${A}; cat f')).toEqual(['echo ${A}', 'cat f'])
    expect(trimmed('echo "${Y:-a; b}"; ls')).toEqual(['echo "${Y:-a; b}"', 'ls'])
    expect(trimmed("echo '${Y:-a; b}'; ls")).toEqual(["echo '${Y:-a; b}'", 'ls'])
    expect(trimmed(raw`echo \${Y:-a; b}; ls`)).toEqual([raw`echo \${Y:-a`, 'b}', 'ls'])
    expect(trimmed('echo ${Y:-a; b')).toEqual(['echo ${Y:-a; b'])
    expect(trimmed("echo '$(a'; ls; echo 'b)'")).toEqual(["echo '$(a'", 'ls', "echo 'b)'"])
    expect(trimmed("echo '${a'; ls; echo 'b}'")).toEqual(["echo '${a'", 'ls', "echo 'b}'"])
    expect(trimmed('X=${Y:-$(echo })} cat f; ls')).toEqual(['X=${Y:-$(echo })} cat f', 'ls'])
    expect(trimmed('X=${Y:-$(echo }; ls)} cat f; ls')).toEqual(['X=${Y:-$(echo }; ls)} cat f', 'ls'])
    expect(trimmed('X=${Y:-\\}; a} cat f; ls')).toEqual(['X=${Y:-\\}; a} cat f', 'ls'])
    expect(trimmed("X=${Y:-'}; a'} cat f; ls")).toEqual(["X=${Y:-'}; a'} cat f", 'ls'])
  })
  it('reads a single quote inside a double-quoted ${ } as a character, and outside double quotes as an opening quote', () => {
    expect(trimmed(`echo "\${x:-'}"; cat f`)).toEqual([`echo "\${x:-'}"`, 'cat f'])
    expect(trimmed(`echo "a \${x:-'} b" | cat; cat f`)).toEqual([`echo "a \${x:-'} b"`, 'cat', 'cat f'])
    expect(trimmed(`x="\${y:-'}"; cat f`)).toEqual([`x="\${y:-'}"`, 'cat f'])
    expect(trimmed(`echo "\${x:-\${z:-'}}"; cat f`)).toEqual([`echo "\${x:-\${z:-'}}"`, 'cat f'])
    expect(trimmed(`echo \${x:-'}'}; cat f`)).toEqual([`echo \${x:-'}'}`, 'cat f'])
    expect(trimmed(`echo \${x:-'}; a'}; cat f`)).toEqual([`echo \${x:-'}; a'}`, 'cat f'])
  })
})
