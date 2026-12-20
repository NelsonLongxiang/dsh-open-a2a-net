// @vitest-environment node
/**
 * #1500: a template literal names a file the way a quoted string does, so its absolute path is read out for the 24-hour
 * dedup; one with `${…}` names its path only at run time and stays unresolved. All paths are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { auditCallRefs, credentialVerdict } from '../../src/superagent/host/credential-audit.ts'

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


describe('a template or quoted command beside another file never leaves that file out (review of 06e5d7cb)', () => {
  const KEY = "require('fs').readFileSync('/home/u/.ssh/id_rsa')\n"
  const filePaths = (code: string): string[] | undefined => credentialVerdict('run_code', { code }, opts).paths?.['credential-file']
  it('keeps backticks paired after a template with ${…} and code after it (M2)', () => {
    const code = "const fs = require('fs')\nconst script = `\ncd ${dir}\nls\n`\nconst key = fs.readFileSync('/home/u/.ssh/id_rsa', 'utf8')\nconsole.log(`len ${key.length}`)"
    expect(filePaths(code)).toEqual(['/home/u/.ssh/id_rsa'])
    expect(filePaths("const page = `<p>${name}</p>`\nrequire('fs').readFileSync(`/home/u/.ssh/id_rsa`)")).toEqual(['/home/u/.ssh/id_rsa'])
  })
  it.each([
    ['a substitution in a template', "require('child_process').execSync(`echo $(cat /srv/app/api.token)`)"],
    ['a command list in a template', "require('child_process').execSync(`cat /etc/app/server.key; echo done`)"],
    ['an export in a template', 'const s = `export T=$(cat ~/.config/app/api.token)`'],
    ['a pipe in a quoted string', "require('child_process').execSync('cat /etc/app/server.key|base64')"],
    // Review of #1506 at eebc82fa: each separator of the rescan (S3, S5), and a `..` that folds the file name out (S4).
    ['an input redirection in a template', 'const s = `export X=$(<.env)`'],
    ['an output redirection in a template', "require('child_process').execSync(`cat /srv/x/db.pem>out`)"],
    ['an output redirection in a quoted string', "require('child_process').execSync('cat /srv/x/db.pem>out')"],
    ['an && list in a template', "require('child_process').execSync(`cat /etc/app/d.key&&echo`)"],
    ['a substitution in backticks in a template', "require('child_process').execSync(`echo \\`cat /etc/app/e.key\\``)"],
    ['a .. after the file in a template command', "require('child_process').execSync(`/bin/cat /etc/app/a.key /../x`)"],
    ['a .. after the file in a quoted command list', "require('child_process').execSync('/bin/cat</home/u/.ssh/id_ed25519;/../../x')"],
    // Review of #1517 at 3cacc6eb: each kind of separator before a `..` (S3), a `..` that ends the span (S3), whitespace
    // written as an escape (S1), and an escape right after the file name (P1).
    ['a < and an && around the file before a .. in a quoted string', "require('child_process').execSync('/bin/cat</home/u/.ssh/id_ed25519&&/../../x')"],
    ['a .. that ends a template command', "require('child_process').execSync(`/bin/cat /home/u/.ssh/id_ed25519 /..`)"],
    ['a tab written as an escape before a .. in a template', "require('child_process').execSync(`/bin/cat\\t/home/u/.ssh/id_ed25519\\t/../../../x`)"],
    ['a space written as \\x20 before a .. in a quoted string', "require('child_process').execSync('/bin/cat\\x20/home/u/.ssh/id_ed25519\\x20/../../../x')"],
    ['a newline written as an escape after the file in a quoted string', "require('child_process').execSync('cat /etc/app/server.key\\necho ok')"],
  ])('leaves the file unresolved in %s, so the program is not deduped onto the other file\'s card (M1, S2)', (_case, extra) => {
    const verdict = credentialVerdict('run_code', { code: KEY + extra }, opts)
    expect(verdict.card).toEqual(['credential-file'])
    expect(verdict.paths?.['credential-file'] ?? []).toEqual([])
  })
  it('reads past an escaped backtick in a template literal (review of #1506 at eebc82fa, N2)', () => {
    expect(filePaths("const a = `a\\`b`\nrequire('fs').readFileSync(`/home/u/.ssh/id_ed25519`)\n" + KEY)).toEqual(['/home/u/.ssh/id_ed25519', '/home/u/.ssh/id_rsa'])
  })
  it('still dedups a path with a .. and no space on its folded path (review of #1506 at eebc82fa, S4)', () => {
    expect(filePaths("require('fs').readFileSync(`/home/u/.ssh/../.ssh/id_rsa`)")).toEqual(['/home/u/.ssh/id_rsa'])
  })
  it('reads past a line continuation in a template literal of program text (review of #1517 at 3cacc6eb, N3)', () => {
    // Read word by word from the backslash on, the closing backtick would open a span that pairs with the next template's.
    expect(filePaths("const a = `x\\\ny `\nrequire('fs').readFileSync(`/home/u/.ssh/id_ed25519`)\n" + KEY)).toEqual(['/home/u/.ssh/id_ed25519', '/home/u/.ssh/id_rsa'])
  })
  it('folds the .. of one path that holds a space, as a tool\'s target or a shell word (review of #1517 at 3cacc6eb, S2)', () => {
    const one = { 'credential-file': ['/srv/.ssh/id_rsa'] }
    expect(credentialVerdict('read', { file_path: '/srv/My Files/../.ssh/id_rsa' }, opts).paths).toEqual(one)
    expect(credentialVerdict('bash', { command: 'cat "/srv/My Files/../.ssh/id_rsa"' }, opts).paths).toEqual(one)
    expect(credentialVerdict('bash', { command: 'ssh -i "/srv/My Files/../.ssh/id_rsa" host uptime' }, opts).paths).toEqual(one)
    // A bare word of free text is one path too, backslashes and all.
    expect(credentialVerdict('bash', { command: 'node tool.js --key=C:\\Users\\u\\..\\u\\.ssh\\id_rsa' }, { homeDir: 'C:/Users/u' }).paths).toEqual({ 'credential-file': ['c:/Users/u/.ssh/id_rsa'] })
  })
  it('raises a card for a second program that reads a new file inside a template command (M1)', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    let clock = Date.parse('2026-12-20T00:00:00.000Z')
    const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-m'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-cred-template-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
      now: () => new Date(clock).toISOString(), sessionName: (id: string) => id } as never)
    cleanupBeforeTempDirs(() => h.stop())
    h.saveSettings({ canvas: 'team', router: 'session-m' }, () => true)
    const run = (id: string, code: string): void => { h.auditCall('session-m', 'member', 'run_code', { code }, auditCallRefs({ callId: id, rootCallId: id })) }
    const cards = (): unknown[] => h.decisionCards().filter((c: { by: string }) => c.by === 'credential:session-m')
    run('call-1', "require('fs').readFileSync('/srv/u/.ssh/id_rsa')")
    expect(cards()).toHaveLength(1)
    clock += 11 * 60_000
    run('call-2', "require('fs').readFileSync('/srv/u/.ssh/id_rsa')\nrequire('child_process').execSync(`echo $(cat /srv/app/api.token)`)")
    expect(cards()).toHaveLength(2)
  })
})

describe('a span or a word that may be a command keeps its `..` from folding a file away (review of #1523)', () => {
  const unresolvedFor = (tool: string, args: Record<string, unknown>, homeDir = '/home/u'): void => {
    const verdict = credentialVerdict(tool, args, { homeDir })
    expect(verdict.card).toEqual(['credential-file'])
    expect(verdict.paths?.['credential-file'] ?? []).toEqual([])
  }
  it.each([
    ['a .. that ends a quoted command before a ;', "require('child_process').execSync('/bin/cat /home/u/.ssh/id_ed25519 /..;')", '/home/u'],
    ['a .. that ends a template command before a )', "require('child_process').execSync(`/bin/cat /home/u/.ssh/id_ed25519 /..)`)", '/home/u'],
    ['a Windows command with \\..\\ after the file', "require('child_process').execSync('C:\\\\Windows\\\\System32\\\\cmd.exe /c type C:\\\\Users\\\\u\\\\.ssh\\\\id_ed25519 \\\\..\\\\x')", 'C:/Users/u'],
  ])('B1, S2: leaves %s unresolved', (_case, code, homeDir) => { unresolvedFor('run_code', { code }, homeDir) })
  it.each([
    ['su -c', "su -c '/bin/cat /home/u/.ssh/id_ed25519 /../../../x'"],
    ['docker exec … sh -c', "docker exec app sh -c '/bin/cat /home/u/.ssh/id_ed25519 /../../../x'"],
    ['xargs sh -c', "echo go | xargs sh -c '/bin/cat /home/u/.ssh/id_ed25519 /../../../x'"],
    ['an unknown tool given a command', "tool --cmd='/bin/cat /home/u/.ssh/id_ed25519 /../../../x'"],
    ['an env value given to an unknown tool', "CMD='/bin/cat /home/u/.ssh/id_ed25519 /../../../x' tool"],
  ])('B2: leaves the command a shell word holds unresolved (%s)', (_case, command) => { unresolvedFor('bash', { command }) })
  it('S1: leaves a bare word whose file name a backtick ends unresolved', () => {
    unresolvedFor('bash', { command: 'python3 tool.py /home/u/.ssh/id_ed25519`/../../x`' })
  })
  it('keeps the fold of one shell path with a space: a reader, ssh -i and --key-file (S2 of #1517)', () => {
    const one = { 'credential-file': ['/srv/.ssh/id_rsa'] }
    expect(credentialVerdict('bash', { command: 'cat "/srv/My Files/../.ssh/id_rsa"' }, opts).paths).toEqual(one)
    expect(credentialVerdict('bash', { command: 'ssh -i "/srv/My Files/../.ssh/id_rsa" host uptime' }, opts).paths).toEqual(one)
    expect(credentialVerdict('bash', { command: 'tool --key-file="/srv/My Files/../.ssh/id_rsa"' }, opts).paths).toEqual(one)
  })
})
