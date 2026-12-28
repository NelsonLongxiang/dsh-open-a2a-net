// @vitest-environment node
/** The files of a session's folder: what is told of them, which are not read, and how their bytes go out. */
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import { lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { FileRefusal, handsOver, lookInto, namesPath, ofSession, openFile, partAsked, partOf, sealed, sendPart } from '../../src/workspace-files.ts'

vi.mock('node:fs', async original => { const real = await original<typeof fs>(); return { ...real, lstatSync: vi.fn(real.lstatSync), openSync: vi.fn(real.openSync), fstatSync: vi.fn(real.fstatSync), realpathSync: Object.assign(vi.fn(), { native: vi.fn(real.realpathSync.native) }) } })
vi.mock('node:fs/promises', async original => { const real = await original<typeof import('node:fs/promises')>(); return { ...real, lstat: vi.fn(real.lstat) } })
const { linkSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } = fs
/** Something happens right before the next call of one of the functions of `node:fs`. */
function before(mocked: unknown, happens: () => void): void { const call = vi.mocked(mocked as (...args: unknown[]) => unknown), real = call.getMockImplementation()!; call.mockImplementationOnce((...args) => { happens(); return real(...args) }) }

/** A home folder with a session's folder in it, and one beside that. */
function laid() {
  const base = fs.realpathSync.native(mkdtempSync(join(tmpdir(), 'files-'))), home = join(base, 'home'), folder = join(home, 'work'), beside = join(home, 'beside')
  mkdirSync(join(folder, 'pages'), { recursive: true }); mkdirSync(beside)
  writeFileSync(join(folder, 'pages', 'one.html'), '<h1>one</h1>'); writeFileSync(join(folder, '周报.md'), '# 周报'); writeFileSync(join(folder, '.env'), 'KEY=1'); writeFileSync(join(beside, 'other.txt'), 'not yours')
  return { base, home, folder, beside }
}
const refused = async (work: () => unknown): Promise<unknown> => { try { await work() } catch (error) { if (error instanceof FileRefusal) return [error.status, error.code]; throw error } return 'let in' }

describe('a path in the folder of a session', () => {
  it('may stand as the session wrote it, also when the folder lies behind a link', async () => {
    const { base, home, folder } = laid(); symlinkSync(folder, join(base, 'link'))
    for (const path of ['pages/one.html', './pages/../pages/one.html', join(folder, 'pages', 'one.html'), '~/work/pages/one.html']) expect(await lookInto(folder, path, { home }), path).toMatchObject({ folder, path: 'pages/one.html', kind: 'file', bytes: 12, type: 'text/html; charset=utf-8' })
    for (const path of ['pages/one.html', join(base, 'link', 'pages', 'one.html'), join(folder, 'pages', 'one.html')]) expect(await lookInto(join(base, 'link'), path), path).toMatchObject({ folder, path: 'pages/one.html' })
    for (const [name, type] of [['..notes', 'application/octet-stream'], ['10:30.md', 'text/markdown; charset=utf-8'], ['a.SVG', 'image/svg+xml'], ['a.json', 'application/json; charset=utf-8'], ['a.pdf', 'application/pdf']] as const) { writeFileSync(join(folder, name), 'x'); expect(await lookInto(folder, name)).toMatchObject({ path: name, type }) }
  })

  it('leads nowhere else, by no link either', async () => {
    const { home, folder, beside } = laid(), other = join(beside, 'other.txt')
    symlinkSync(join(folder, 'pages', 'one.html'), join(folder, 'in.html')); symlinkSync(other, join(folder, 'out.txt')); symlinkSync(beside, join(folder, 'away'))
    for (const path of ['../beside/other.txt', other, '~/beside/other.txt', '~', '..', 'in.html', 'out.txt', 'away/other.txt', 'away']) for (const way of [lookInto, openFile]) expect(await refused(() => way(folder, path, { home })), path).toEqual([403, 'outside'])
    expect(await refused(() => lookInto(folder, 'none.txt'))).toEqual([404, 'not-found']); expect(await refused(() => lookInto(folder, 'pages/one.html/more'))).toEqual([404, 'not-found']); for (const none of [join(folder, 'gone'), '']) expect(await refused(() => lookInto(none, ''))).toEqual([404, 'no-folder'])
    expect(await refused(() => lookInto(folder, 'pages/one.html\0.txt'))).toEqual([400, 'path'])
    // On Windows more than one file has a name: what stands behind a colon is another.
    expect(await refused(() => lookInto(folder, 'pages/one.html::$DATA', { platform: 'win32' }))).toEqual([400, 'path']); expect(await refused(() => lookInto(folder, 'C:\\none.txt', { platform: 'win32' }))).toEqual([404, 'not-found'])
  })

  it('is not read when it is named like keys or passwords, or lies in a folder that is', async () => {
    for (const path of [
      '.env', '.env.local', 'a/.ENV.prod', 'k.pem', 'tls.key', 'a.p12', 'a.pfx', 'a.jks', 'a.keystore', 'a.ppk', 'a.kdbx', 'id_rsa', 'id_ed25519', 'id_rsa.old', '.npmrc', '.netrc', '.pypirc', '.dockercfg',
      'cli.json', 'auth.json', 'oauth_creds.json', 'owner-delegates.json', 'service-account-prod.json', '.git/config', 'a/.ssh/config', '.aws/config', '.gnupg/pubring.kbx', '.docker/config.json', '.kube/config',
      'api-secret.txt', 'user_tokens.json', 'db-password.yaml', 'session-cookie.txt', 'Credentials.yml', 'secrets/prod.yaml', 'a/db-passwords/page.html', '.git/', 'secrets/',
      // As people name them: in Chinese, words joined, one or many, a number after them.
      '密码.txt', '账号密码.xlsx', '口令.md', 'API密钥.txt', '秘钥.txt', '私钥.txt', '登录凭据.docx', '令牌.txt', '各站密码/amazon.md', 'clientSecret.json', 'accessToken.json', 'dbPassword.txt', 'Password1.txt', 'passwords2026.xlsx', 'secrets2.yaml', 'passwd', '.htpasswd', 'wifi-pwd.txt', 'dbPwd.txt', 'passcodes.txt', 'passphrase.txt', 'github-recovery-codes.txt',
      'api_key.txt', 'api-keys.json', 'APIKey.txt', 'private_key.txt', 'privkey.txt', 'accessKeys.csv', 'rootkey.csv', 'auth-key.txt', 'signing-key.txt', 'signkey.txt', 'encryptionKey.txt', 'master.key', 'master-key.txt', 'deploy_key', 'ssh-key', 'key.txt', 'keys.json', 'AuthKey_ABC123.p8',
      'prod.env', '.pgpass', '.my.cnf', 'kubeconfig', 'kubeconfig-prod.yaml', 'office.ovpn', 'terraform.tfstate', 'prod.tfvars',
      // And a copy of one, under a name behind its own.
      'terraform.tfstate.backup', 'prod.env.bak', 'app.env.local', 'server.pem.old', 'creds.json', 'aws-creds.txt', 'keys.xlsx', 'Backup-codes-mail.txt', '登录凭证.txt', '授权码.txt', '助记词.txt',
    ]) expect(sealed(path), path).toBe(true)
    for (const path of ['design-tokens.css', 'tokens.html', 'auth-tokens.js', 'token-helper.mjs', 'password-icon.svg', 'secret-banner.png', 'tokens-font.woff2', 'design-tokens/colors.json', 'server.crt', 'ca.cer', 'id_rsa.pub', 'secretary.txt', 'environment.md', 'deploy-key.pub', 'keyboard.md', 'keynote.txt', 'design-keys.md', 'monkeys.csv', 'master-keynote.md', 'key-results.md', 'primary_key.sql', 'tokenizer.json', 'tokenization.md', 'compass.md', 'passport.md', '记账凭证.xlsx', '关键词.csv', '密封件.xlsx', 'password-reset.tsx', '密码页.png', 'vite.env.d.ts', 'query.key.ts', '周报.md', 'a.xlsx', '.github/x.yml', 'pages/'])
      expect(sealed(path), path).toBe(false)
    const { folder } = laid(); for (const name of ['.git', 'design-tokens', 'secrets']) mkdirSync(join(folder, name)); writeFileSync(join(folder, 'secrets', 'prod.yaml'), 'x')
    expect(await lookInto(folder, '')).toMatchObject({ entries: [{ name: '.git', kind: 'folder', sealed: true }, { name: 'design-tokens' }, { name: 'pages' }, { name: 'secrets', kind: 'folder', sealed: true }, { name: '.env', kind: 'file', bytes: 5, sealed: true }, { name: '周报.md' }] })
    expect(JSON.stringify(await lookInto(folder, '')).match(/sealed/g)).toHaveLength(3); expect(await lookInto(folder, 'secrets')).toMatchObject({ entries: [{ name: 'prod.yaml', sealed: true }] })
    for (const path of ['.env', 'secrets/prod.yaml']) { expect(await lookInto(folder, path), path).toMatchObject({ kind: 'file', sealed: true }); expect(await refused(() => openFile(folder, path)), path).toEqual([403, 'sealed']) }
  })

  it('is not read either when the session itself works in a folder such as .ssh, or below one', async () => {
    const { folder } = laid(), keys = join(folder, '.ssh', 'work'); mkdirSync(keys, { recursive: true }); for (const at of [join(folder, '.ssh', 'github'), join(keys, 'config')]) writeFileSync(at, 'x')
    for (const [at, path] of [[join(folder, '.ssh'), 'github'], [keys, 'config']] as const) {
      expect(await refused(() => openFile(at, path)), path).toEqual([403, 'sealed']); expect(await lookInto(at, path), path).toMatchObject({ kind: 'file', sealed: true })
      const { entries } = await lookInto(at, '') as { entries: { sealed?: true }[] }; expect(entries.length).toBeGreaterThan(0); expect(entries.every(entry => entry.sealed === true)).toBe(true)
    }
    // A project may be named after passwords: such a word counts from the session's folder on.
    const named = join(folder, 'password-manager'); mkdirSync(named); writeFileSync(join(named, 'plan.md'), 'x'); expect(await lookInto(named, 'plan.md')).toEqual({ folder: named, path: 'plan.md', kind: 'file', bytes: 1, mtimeMs: expect.any(Number), type: 'text/markdown; charset=utf-8', absolutePath: join(named, 'plan.md'), version: expect.any(String) })
    expect(await refused(() => openFile(folder, 'password-manager/plan.md'))).toEqual([403, 'sealed'])
  })

  it('goes by its name on the disk, which may be another than the one it was asked for by', async () => {
    // As on Windows, where a file has a short name too, and on a disk that takes one letter for another.
    const { folder } = laid(); linkSync(join(folder, '.env'), join(folder, 'ENV~1'))
    const real = vi.mocked(fs.realpathSync.native), found = real.getMockImplementation()!, short = (): void => { real.mockImplementationOnce(found).mockImplementationOnce((() => join(folder, '.env')) as never) }
    short(); expect(await lookInto(folder, 'ENV~1')).toMatchObject({ path: '.env', sealed: true }); short(); expect(await refused(() => openFile(folder, 'ENV~1'))).toEqual([403, 'sealed'])
  })
})

describe('a file that a session handed over', () => {
  it('is found wherever it lies, by the path it was written with, and through links', async () => {
    const { base, home, folder, beside } = laid(), other = join(beside, 'other.txt'); symlinkSync(other, join(base, 'way.txt'))
    for (const path of [other, '../beside/other.txt', '~/beside/other.txt', join(base, 'way.txt')]) {
      const seen = await lookInto(folder, path, { home, anywhere: true })
      expect(seen, path).toEqual({ folder: beside, path: 'other.txt', kind: 'file', bytes: 9, mtimeMs: expect.any(Number), type: 'text/plain; charset=utf-8', absolutePath: other, version: expect.any(String) })
      const { fd, ...about } = openFile(folder, path, { home, anywhere: true }); fs.closeSync(fd)
      expect(about, path).toMatchObject({ path: 'other.txt', name: 'other.txt', absolutePath: other, version: (seen as { version: string }).version })
    }
    // A whole path needs no folder of the session's; without one nothing says where another leads to.
    for (const none of ['', join(base, 'gone')]) expect(await lookInto(none, other, { anywhere: true }), none).toMatchObject({ absolutePath: other })
    expect(await refused(() => lookInto('', 'package.json', { anywhere: true }))).toEqual([404, 'no-folder'])
  })

  it('is a file, on this machine, and not named like keys or passwords where it really lies', async () => {
    const { base, home, folder, beside } = laid(), elsewhere = { home, anywhere: true }
    for (const path of [beside, '..', '~', 'pages']) for (const way of [lookInto, openFile]) expect(await refused(() => way(folder, path, elsewhere)), path).toEqual([409, 'not-a-file'])
    expect(await refused(() => lookInto(folder, '../beside/none.txt', elsewhere))).toEqual([404, 'not-found']); expect(await refused(() => lookInto(folder, 'a\nb', elsewhere))).toEqual([400, 'path'])
    vi.mocked(fs.realpathSync.native).mockClear()
    for (const path of ['//server/share/a.md', '\\\\server\\share\\a.md', '\\\\?\\C:\\a.md']) expect(await refused(() => lookInto(folder, path, elsewhere)), path).toEqual([403, 'outside'])
    expect(fs.realpathSync.native).not.toHaveBeenCalled()
    // Nor by a link that leads there.
    vi.mocked(fs.realpathSync.native).mockReturnValueOnce('//server/share/a.md'); expect(await refused(() => lookInto(folder, join(beside, 'other.txt'), elsewhere))).toEqual([403, 'outside'])
    const keys = join(home, '.ssh'), named = join(base, 'passwords'); for (const at of [keys, named]) { mkdirSync(at); writeFileSync(join(at, 'plan.md'), 'x') }
    writeFileSync(join(beside, '密码.txt'), 'x'); symlinkSync(join(keys, 'plan.md'), join(beside, 'harmless.md'))
    for (const path of [join(keys, 'plan.md'), join(named, 'plan.md'), join(beside, '密码.txt'), join(beside, 'harmless.md')]) {
      expect(await lookInto(folder, path, elsewhere), path).toMatchObject({ kind: 'file', sealed: true }); expect(await refused(() => openFile(folder, path, elsewhere)), path).toEqual([403, 'sealed'])
    }
  })

  it('has another version as soon as it was written again', async () => {
    const { folder } = laid(), version = async (): Promise<string> => (await lookInto(folder, '周报.md') as { version: string }).version, first = await version()
    expect(await version()).toBe(first); fs.utimesSync(join(folder, '周报.md'), 1, 1); const second = await version(); expect(second).not.toBe(first)
    writeFileSync(join(folder, '周报.md'), '# 周报 2'); fs.utimesSync(join(folder, '周报.md'), 1, 1); expect(await version()).not.toBe(second)
  })

  it.each([
    ['见 /x/报告.md。', '/x/报告.md', true], ['在/x/a.md里', '/x/a.md', true], ['/x/a.md:12', '/x/a.md', true], ['(/x/a.md#L3)', '/x/a.md', true], ['Look at /x/a.md.', '/x/a.md', true], ['`../x/a.md`', '../x/a.md', true],
    ['[a](/x/%E6%8A%A5%E5%91%8A.md)', '/x/报告.md', true], ['[a](</x/my file.md>)', '/x/my file.md', true], ['[a](/x/my%20file.md)', '/x/my file.md', true], ['/x/100%.md', '/x/100%.md', true], ['/x/a%20b.md', '/x/a%20b.md', true], ['/x/%zz.md %E6', '/x/%zz.md', true],
    ['`D:\\out\\a.md`', 'D:/out/a.md', true], ['D:\\\\out\\\\a.md', 'D:\\out\\a.md', true], ['[a](file:///D:/out/a.md)', 'D:/out/a.md', true], ['file:///D:%5Cout%5Ca.md', 'D:/out/a.md', true], ['file:///D%3A/out/a.md', 'D:/out/a.md', true], ['file:///x/a.md', '/x/a.md', true],
    ['/y/x/a.md', '/x/a.md', false], ['~/x/a.md', '/x/a.md', false], ['../x/a.md', 'x/a.md', false], ['/x/a.md.bak', '/x/a.md', false], ['/x/a.mdx', '/x/a.md', false], ['/x/a.md/b', '/x/a.md', false], ['/x/a-b.md', '/x/a', false], ['/x/a.报告', '/x/a', false], ['/x/a.𠮷', '/x/a', false], ['/x/a。报告', '/x/a', true],
    ['/x/A.md', '/x/a.md', false], ['/x/a.md', '', false], ['', '/x/a.md', false], ['/y/x/a.md and /x/a.md', '/x/a.md', true],
  ])('is named in words when they have its whole path: %s, %s', (text, path, named) => { expect(namesPath(text, path)).toBe(named) })

  it('is handed over by an answer or by the tool for it, not by what a session thought, gave to a tool or was told', () => {
    const says = (type: string, data: object) => ({ type, seq: 1, data }) as Parameters<typeof handsOver>[0], text = 'see /x/a.md', answered = (...content: object[]) => says('assistant/message', { message: { role: 'assistant', content } })
    expect(handsOver(answered({ type: 'reasoning', text: 'hm' }, { type: 'text', text }), '/x/a.md')).toBe(true); expect(handsOver(answered({ type: 'text', text }), '/x/b.md')).toBe(false)
    expect(handsOver(answered({ type: 'reasoning', text }, { type: 'tool-call', id: 'c', name: 'write', arguments: text }, { type: 'image' }), '/x/a.md')).toBe(false)
    for (const other of [says('user/message', { content: [{ type: 'text', text }] }), says('tool/result', { message: { role: 'tool', content: [{ type: 'text', text }] } }), says('turn/start', {})]) expect(handsOver(other, '/x/a.md')).toBe(false)
    const presented = says('deliverables/presented', { files: [{ path: 'D:\\out\\a.md' }, { path: '/x/a.md' }] })
    expect(['/x/a.md', 'D:/out/a.md', '/x/a', ''].map(path => handsOver(presented, path))).toEqual([true, true, false, false])
  })
})

describe('what a session has at a path', () => {
  const texts = async (path: string, how: Partial<Parameters<typeof ofSession>[2]> & { folders: readonly string[] }): Promise<unknown> => {
    try { const { got: { fd }, beyond } = await ofSession(openFile, path, { may: true, handed: undefined, ...how }); try { return [fs.readFileSync(fd, 'utf8'), beyond] } finally { fs.closeSync(fd) } } catch (error) { if (!(error instanceof FileRefusal)) throw error; return [error.status, error.code, ...Object.values(error.more)] }
  }

  it('is looked for in each of its folders, and first where it stood when it wrote the path', async () => {
    const { base, folder, beside } = laid(), more = join(base, 'more'); mkdirSync(join(folder, 'deep')); mkdirSync(more)
    for (const [at, words] of [[join(folder, 'a.md'), 'the folder'], [join(folder, 'deep', 'a.md'), 'deep'], [join(more, 'b.md'), 'more']] as const) writeFileSync(at, words)
    const folders = [folder, more]; expect(await texts('a.md', { folders })).toEqual(['the folder', false]); expect(await texts(join(more, 'b.md'), { folders })).toEqual(['more', false]); expect(await texts(join(more, 'b.md'), { folders: [join(base, 'gone'), more] })).toEqual(['more', false])
    expect(await texts('b.md', { folders, from: folders })).toEqual(['more', false]); expect(await texts('a.md', { folders, from: [join(folder, 'deep'), folder] })).toEqual(['deep', false]); expect(await texts('../a.md', { folders, from: [join(folder, 'deep'), folder] })).toEqual(['the folder', false])
    // A whole path starts nowhere else. One that is in none of the places is not there; one that is no file is told as that.
    expect(await texts(join(folder, 'a.md'), { folders, from: [beside] })).toEqual(['the folder', false]); expect(await texts('none.md', { folders, from: [folder, join(folder, 'deep')] })).toEqual([404, 'not-found']); expect(await texts('deep', { folders, from: folders })).toEqual([409, 'not-a-file'])
    // It ought to be in one of its folders and is not: that is told, whatever the others say of the path.
    for (const all of [folders, [join(base, 'gone'), more], [more, folder]]) expect(await texts(join(more, 'none.md'), { folders: all, handed: () => false })).toEqual([404, 'not-found'])
    const ways = async (path: string, from: (string | undefined)[]): Promise<string[]> => { const seen: string[] = []; await ofSession((_, way) => { seen.push(way); throw new FileRefusal(404, 'not-found', 'no') }, path, { folders: ['/f'], from, may: true, handed: undefined }).catch(() => undefined); return seen }
    expect([await ways('a', ['/x', '/y']), await ways('a', []), await ways('/z/a', ['/x']), await ways('~/a', ['/x']), await ways('a', [undefined, '/y'])]).toEqual([['/x/a', '/y/a'], ['a'], ['/z/a'], ['~/a'], ['/y/a']])
    await expect(ofSession(() => { throw new Error('the disk') }, 'a.md', { folders, may: true, handed: () => true })).rejects.toThrow('the disk')
  })

  it('may lie elsewhere when it handed that over and whoever asks may have it; one of the same name in its folder is not taken for it', async () => {
    const { base, folder, beside } = laid(), other = join(beside, 'other.txt'), folders = [folder], handed = vi.fn(() => true); writeFileSync(join(folder, 'other.txt'), 'of the folder')
    expect(await texts(other, { folders, handed })).toEqual(['not yours', true]); expect(await texts(other, { folders, handed: async () => false })).toEqual([403, 'outside']); expect(await texts(other, { folders })).toEqual([403, 'outside']); expect(await texts(other, { folders, may: false, handed })).toEqual([403, 'outside', 'session.handed'])
    const from = [beside, folder]; expect(await texts('other.txt', { folders, from, handed })).toEqual(['not yours', true]); expect(await texts('other.txt', { folders, from })).toEqual([403, 'outside']); expect(await texts('other.txt', { folders, from, may: false, handed })).toEqual([403, 'outside', 'session.handed'])
    // It is not there, but in the folder: that is where the session meant it to be. Nothing is asked of its log for what lies in the folder.
    writeFileSync(join(folder, 'only.txt'), 'here'); expect(await texts('only.txt', { folders, from, handed })).toEqual(['here', false]); mkdirSync(join(beside, 'only.txt')); expect(await texts('only.txt', { folders, from, handed })).toEqual([409, 'not-a-file']); handed.mockClear(); expect(await texts('other.txt', { folders, handed })).toEqual(['of the folder', false]); expect(handed).not.toHaveBeenCalled()
    // Only its first place may lead out of the folder. From the others it is a guess, and passed over when it does, by `..` or by a link.
    const near = join(folder, 'near'); mkdirSync(near); writeFileSync(join(near, 'away.txt'), 'near'); symlinkSync(other, join(folder, 'away.txt')); writeFileSync(join(base, 'home', 'up.txt'), 'up')
    for (const may of [true, false]) { expect(await texts('../up.txt', { folders, from: [near, folder], may, handed })).toEqual([404, 'not-found']); expect(await texts('away.txt', { folders, from: [join(folder, 'pages'), folder, near], may, handed })).toEqual(['near', false]) }
    expect(await texts('../up.txt', { folders, from: [folder, near], handed })).toEqual(['up', true]); expect(await texts('away.txt', { folders, from: [folder, near], handed })).toEqual(['not yours', true])
    // Nobody knows where it stood: the others stay what they are, guesses.
    for (const [path, found] of [['../up.txt', [404, 'not-found']], ['away.txt', ['near', false]]] as const) expect(await texts(path, { folders, from: [undefined, folder, near], handed })).toEqual(found)
    expect(await texts('up.txt', { folders: [], from: [undefined, join(base, 'home')], handed })).toEqual([404, 'not-found'])
    // One without a folder has only what it handed over.
    for (const none of [[], [join(base, 'gone')]]) { expect(await texts(other, { folders: none, handed }), String(none)).toEqual(['not yours', true]); expect(await texts(other, { folders: none, may: false, handed })).toEqual([404, 'no-folder']); expect(await texts('other.txt', { folders: none, handed })).toEqual([404, none.length === 0 ? 'no-folder' : 'not-found']) }
    expect(await texts(join(beside, 'gone.txt'), { folders, handed })).toEqual([404, 'not-found']); writeFileSync(join(beside, '.env'), 'x'); expect(await texts(join(beside, '.env'), { folders, handed })).toEqual([403, 'sealed'])
  })
})

describe('what is told of a folder and of a file', () => {
  it('has the names, the folders first, and asks the disk about no more than it names', async () => {
    const { folder } = laid(), many = join(folder, 'many'); mkdirSync(many); for (const name of ['z', 'b']) mkdirSync(join(many, name)); symlinkSync(folder, join(many, 'a-link'))
    for (let n = 0; n < 700; n++) writeFileSync(join(many, `f${String(n).padStart(4, '0')}`), 'x')
    vi.mocked(lstat).mockClear(); const shown = await lookInto(folder, 'many'); expect(lstat).toHaveBeenCalledTimes(499)
    expect(shown).toMatchObject({ path: 'many', kind: 'folder', cut: true }); const { entries } = shown as Extract<typeof shown, { kind: 'folder' }>
    expect(entries).toHaveLength(500); expect(entries.slice(0, 4)).toEqual([{ name: 'b', kind: 'folder', mtimeMs: expect.any(Number) }, { name: 'z', kind: 'folder', mtimeMs: expect.any(Number) }, { name: 'a-link', kind: 'other' }, { name: 'f0000', kind: 'file', bytes: 1, mtimeMs: expect.any(Number) }])
    expect(await lookInto(folder, 'pages')).toEqual({ folder, path: 'pages', kind: 'folder', entries: [{ name: 'one.html', kind: 'file', bytes: 12, mtimeMs: expect.any(Number) }] })
    // One that went away meanwhile does not take the others with it.
    vi.mocked(lstat).mockRejectedValueOnce(new Error('gone')); expect(await lookInto(folder, 'pages')).toMatchObject({ entries: [{ name: 'one.html', kind: 'file' }] })
  })

  it('opens nothing but a file: no folder, no pipe', async () => {
    const { folder } = laid(); execFileSync('mkfifo', [join(folder, 'pipe')])
    expect(await lookInto(folder, 'pipe')).toEqual({ folder, path: 'pipe', kind: 'other' }); for (const path of ['pages', '', 'pipe']) expect(await refused(() => openFile(folder, path)), path).toEqual([409, 'not-a-file'])
  })

  it('takes no pipe that got the number of the file it looked at', async () => {
    const { folder } = laid(), path = 'note.txt'; writeFileSync(join(folder, path), 'mine')
    const seen = vi.mocked(fs.fstatSync), real = seen.getMockImplementation()!; seen.mockImplementationOnce(((fd: number) => Object.assign(real(fd) as fs.Stats, { isFile: () => false })) as never)
    expect(await refused(() => openFile(folder, path))).toEqual([404, 'not-found']); expect(() => fs.fstatSync(vi.mocked(fs.openSync).mock.results.at(-1)!.value as number)).toThrow('EBADF')
  })

  it('does not take what was put in the place of the one it looked at', async () => {
    const { folder, beside } = laid(), swap = join(folder, 'swap'), path = 'swap/other.txt', away = (): void => { fs.rmSync(swap, { recursive: true }); symlinkSync(beside, swap) }, again = (): void => { fs.rmSync(swap, { recursive: true, force: true }); mkdirSync(swap); writeFileSync(join(folder, path), 'mine') }
    again(); const { fd, ...about } = openFile(folder, path); fs.closeSync(fd); expect(about).toEqual({ path, name: 'other.txt', absolutePath: join(folder, path), version: expect.any(String), bytes: 4, mtimeMs: expect.any(Number), type: 'text/plain; charset=utf-8' })
    before(fs.openSync, away); expect(await refused(() => openFile(folder, path))).toEqual([404, 'not-found']); expect(() => fs.fstatSync(vi.mocked(fs.openSync).mock.results.at(-1)!.value as number)).toThrow('EBADF')
    // The same number on another volume is another file. Some versions of Node on Windows know no volume of what is looked at by its path: then the number has to do.
    const seen = vi.mocked(fs.fstatSync), real = seen.getMockImplementation()!, on = (volume: number): void => { seen.mockImplementationOnce(((fd: number) => Object.assign(real(fd) as fs.Stats, { dev: volume })) as never) }
    again(); on(7); expect(await refused(() => openFile(folder, path))).toEqual([404, 'not-found'])
    const look = vi.mocked(fs.lstatSync), plain = look.getMockImplementation()!; look.mockImplementation(((at: string) => Object.assign(plain(at) as fs.Stats, { dev: 0 })) as never); on(7); const known = openFile(folder, path); look.mockImplementation(plain); fs.closeSync(known.fd); expect(known.path).toBe(path)
    // Nor what lies elsewhere by the time its real place is asked for: the folder of the session is asked first.
    again(); before(fs.realpathSync.native, () => { before(fs.realpathSync.native, away) }); expect(await refused(() => openFile(folder, path))).toEqual([403, 'outside'])
    // Nobody writes into this pipe: whoever waited for that would wait for good.
    again(); before(fs.openSync, () => { fs.rmSync(join(folder, path)); execFileSync('mkfifo', [join(folder, path)]) }); expect(await refused(() => openFile(folder, path))).toEqual([404, 'not-found'])
  })
})

describe('the bytes of a file', () => {
  it('are asked for in part only as long as it is the same file', () => {
    const file = { path: 'a', name: 'a', absolutePath: '/a', bytes: 10, mtimeMs: 1_700_000_000_500, version: '1700000000500-10', type: 'text/plain' }, range = 'bytes=2-3', part = { from: 2, to: 4, part: true }, all = { from: 0, to: 10, part: false }
    for (const [had, got] of [[undefined, part], ['"1700000000500-10"', part], ['Tue, 14 Nov 2023 22:13:20 GMT', part], ['1700000000500-10', all], ['"1-10"', all], ['', all]] as const) expect(partAsked(range, had, file), had).toEqual(got)
    expect(partAsked('bytes=10-', undefined, file)).toBeUndefined(); expect(partAsked('bytes=10-', '"1-10"', file)).toEqual(all)
  })

  it.each([
    [undefined, [0, 10, false]], ['bytes=0-3', [0, 4, true]], ['bytes=4-', [4, 10, true]], ['bytes=-4', [6, 10, true]], ['bytes=0-99', [0, 10, true]], ['bytes=-99', [0, 10, true]],
    ['bytes=10-12', undefined], ['bytes=-0', undefined], [`bytes=${'9'.repeat(400)}-`, undefined], ['bytes=0-1,2-3', [0, 10, false]], ['bytes=5-2', [0, 10, false]], ['bytes=-', [0, 10, false]], ['lines=1-2', [0, 10, false]],
  ])('are those a header asks for: %s', (range, wanted) => {
    const part = partOf(range, 10); expect(part && [part.from, part.to, part.part]).toEqual(wanted)
  })

  it('all go out, or the connection is cut', async () => {
    const { folder } = laid(), path = join(folder, 'long.bin'), all = Buffer.from(Array.from({ length: 200_000 }, (_, n) => n % 251)); writeFileSync(path, all)
    const sent = async (part: { from: number; to: number }, meanwhile = (): void => {}): Promise<Buffer | string> => {
      const { fd } = openFile(folder, 'long.bin'), res = new PassThrough(), came: Buffer[] = []; meanwhile(); sendPart(fd, part, res as never)
      try { for await (const piece of res) came.push(piece as Buffer) } catch (error) { expect(() => fs.fstatSync(fd)).toThrow('EBADF'); return (error as Error).message }
      await vi.waitFor(() => { expect(() => fs.fstatSync(fd)).toThrow('EBADF') }); return Buffer.concat(came)
    }
    expect(await sent({ from: 0, to: all.length })).toEqual(all); expect(await sent({ from: 70_000, to: 140_001 })).toEqual(all.subarray(70_000, 140_001)); expect(await sent({ from: 7, to: 7 })).toEqual(Buffer.alloc(0))
    expect(await sent({ from: 0, to: all.length }, () => { truncateSync(path, 100) })).toContain('shorter')
    // Whoever asked goes away in the middle: the file is not left open.
    writeFileSync(path, all); const { fd } = openFile(folder, 'long.bin'), res = new PassThrough({ highWaterMark: 1 }); sendPart(fd, { from: 0, to: all.length }, res as never); await once(res, 'readable'); res.destroy(); await vi.waitFor(() => { expect(() => fs.fstatSync(fd)).toThrow('EBADF') })
  })
})
