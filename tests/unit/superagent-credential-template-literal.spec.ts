// @vitest-environment node
/**
 * #1500: a template literal names a file the way a quoted string does, so its absolute path is read out for the 24-hour
 * dedup; one with `${…}` names its path only at run time and stays unresolved. All paths are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { credentialVerdict } from '../../src/superagent/host/credential-audit.ts'

const opts = { homeDir: '/home/u' }

describe('a template literal names a file like a quoted string (#1500)', () => {
  it.each([
    ['single quotes', "require('fs').readFileSync('/home/u/.ssh/id_rsa', 'utf8')"],
    ['double quotes', 'require("fs").readFileSync("/home/u/.ssh/id_rsa", "utf8")'],
    ['a template literal', 'require("fs").readFileSync(`/home/u/.ssh/id_rsa`, "utf8")'],
  ])('reads the path out of %s', (_form, code) => {
    expect(credentialVerdict('run_code', { code }, opts)).toMatchObject({ card: ['credential-file'], paths: { 'credential-file': ['/home/u/.ssh/id_rsa'] } })
  })
  it('leaves a template literal with ${…} unresolved', () => {
    const verdict = credentialVerdict('run_code', { code: 'const home = process.env.HOME\nrequire("fs").readFileSync(`${home}/.ssh/id_rsa`, "utf8")' }, opts)
    expect(verdict.card).toEqual(['credential-file'])
    expect(verdict.paths?.['credential-file'] ?? []).toEqual([])
  })
  it('reads escapes in a template literal the way a double-quoted string does', () => {
    const win = { homeDir: 'C:/Users/u' }
    const quoted = credentialVerdict('run_code', { code: 'require("fs").readFileSync("C:\\\\Users\\\\u\\\\.ssh\\\\id_rsa", "utf8")' }, win)
    expect(quoted.paths?.['credential-file']?.length).toBe(1)
    expect(credentialVerdict('run_code', { code: 'require("fs").readFileSync(`C:\\\\Users\\\\u\\\\.ssh\\\\id_rsa`, "utf8")' }, win).paths).toEqual(quoted.paths)
  })
  it('still reads the path out of a bare --name=path word', () => {
    // What `node tool.js` runs cannot be read, so its words are scanned as free text.
    expect(credentialVerdict('bash', { command: 'node tool.js --key=/home/u/.ssh/id_rsa' }, opts).paths).toEqual({ 'credential-file': ['/home/u/.ssh/id_rsa'] })
  })
  // The verdicts in the next test were read on the tree before #1500 and are unchanged by it: a shell command has no template literals.
  it('reads a shell backtick substitution word by word, as before', () => {
    const file = { kinds: ['credential-file'], card: ['credential-file'] }
    // Word by word, the path is a word of its own here; read as one span, `cat /home/u/… | wc -c` would name no file.
    expect(credentialVerdict('bash', { command: 'echo `cat /home/u/.ssh/id_rsa | wc -c`' }, opts)).toEqual({ ...file, paths: { 'credential-file': ['/home/u/.ssh/id_rsa'] } })
    // Here the path's word ends in the closing backtick, so no path is read out.
    expect(credentialVerdict('bash', { command: 'cat `echo /home/u/.ssh/id_rsa`' }, opts)).toEqual(file)
    // What `node tool.js` runs cannot be read, so the whole command is scanned as free text, the substitution word by word.
    expect(credentialVerdict('bash', { command: 'node tool.js `cat /home/u/.ssh/id_rsa | head -1`' }, opts)).toEqual({ ...file, paths: { 'credential-file': ['/home/u/.ssh/id_rsa'] } })
  })
  it('reads a template literal whose path holds a space, like a quoted one', () => {
    const quoted = credentialVerdict('run_code', { code: 'require("fs").readFileSync("/home/u/My Keys/id_rsa", "utf8")' }, opts)
    expect(quoted.paths?.['credential-file']?.length).toBe(1)
    expect(credentialVerdict('run_code', { code: 'require("fs").readFileSync(`/home/u/My Keys/id_rsa`, "utf8")' }, opts).paths).toEqual(quoted.paths)
  })
  it('reads a template literal in the code of node -e as well', () => {
    expect(credentialVerdict('bash', { command: "node -e 'require(\"fs\").readFileSync(`/home/u/.ssh/id_rsa`, \"utf8\")'" }, opts).paths).toEqual({ 'credential-file': ['/home/u/.ssh/id_rsa'] })
  })
})
