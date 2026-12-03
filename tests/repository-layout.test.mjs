import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, symlinkSync, renameSync, lstatSync, openSync, closeSync, ftruncateSync } from 'node:fs'
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { layoutFindings, checkRepositoryLayout } from '../scripts/verify-repository-layout.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixtures = join(repo, 'tmp', 'repository-layout-tests')
mkdirSync(fixtures, { recursive: true })
function fixture(t) {
  const root = mkdtempSync(join(fixtures, 'run-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  return root
}
function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
function lifecycle(t, source) {
  const home = fixture(t)
  const script = join(home, 'child.mjs')
  writeFileSync(script, source)
  const result = spawnSync(process.execPath, [join(repo, 'scripts/verify-temp-clean.mjs'), '--', process.execPath, script], { cwd: repo, encoding: 'utf8', timeout: 30000 })
  const line = result.stdout.split(/\r?\n/).find(line => line.startsWith('[temp-clean] '))
  assert.ok(line, result.stderr + result.stdout)
  return { ...result, report: JSON.parse(line.slice('[temp-clean] '.length)) }
}

test('documented source directories, required root entrypoints and local runtime data are allowed', () => {
  assert.deepEqual(layoutFindings([
    'package.json', 'README.md', 'AGENTS.md', 'LICENSE', 'cordis.patch.yml',
    'scripts/check.mjs', 'docs/guides/a.md', 'verify/material.md', 'nexus-stage/package-lock.json',
  ], [
    { name: 'package.json', kind: 'file' }, { name: 'src', kind: 'directory' },
    { name: 'tmp', kind: 'directory' }, { name: 'feedback', kind: 'directory' },
    { name: 'a2a-inbox', kind: 'directory' }, { name: 'node_modules', kind: 'link' },
    { name: '.npmrc', kind: 'file' },
  ]), [])
})

test('feedback, received files, scratch and generated output cannot be tracked', () => {
  for (const path of ['feedback/review.md', 'a2a-inbox/file.log', 'tmp/task/log.txt', 'lib/index.js', 'node_modules/x.js']) {
    assert.equal(layoutFindings([path], [])[0]?.code, 'tracked-local-artifact', path)
  }
})

test('ignored archives, extracted packages and root reports are reported without being hidden or deleted', () => {
  const paths = ['old.tgz', 'package', '.claude-fix.py', 'results.json', 'package-lock.json']
  const entries = paths.map(name => ({ name, kind: name === 'package' ? 'directory' : 'file' }))
  assert.deepEqual(layoutFindings([], entries).map(f => f.path), paths)
})

test('new root files, source directories and unexpected links need explicit placement', () => {
  assert.equal(layoutFindings(['fix.py'], [])[0]?.code, 'unexpected-tracked-root-file')
  assert.equal(layoutFindings(['dump/log.json'], [])[0]?.code, 'unexpected-tracked-root-directory')
  assert.equal(layoutFindings([], [{ name: 'feedback', kind: 'link' }])[0]?.code, 'unexpected-root-entry')
})

test('index-only feedback removal preserves local bytes and the subproject npm lock remains trackable', t => {
  const root = fixture(t)
  git(root, 'init', '--quiet')
  mkdirSync(join(root, 'feedback')); mkdirSync(join(root, 'nexus-stage'))
  writeFileSync(join(root, 'feedback', 'review.md'), 'keep original feedback\n')
  git(root, 'add', '--', 'feedback/review.md')
  writeFileSync(join(root, 'nexus-stage', 'package-lock.json'), '{}\n')
  writeFileSync(join(root, '.gitignore'), '/feedback/\n/a2a-inbox/\n/package/\n/package-lock.json\n')
  git(root, 'add', '--', '.gitignore', 'nexus-stage/package-lock.json')
  assert.equal(checkRepositoryLayout(root).findings[0]?.code, 'tracked-local-artifact')
  git(root, 'rm', '--cached', '--', 'feedback/review.md')
  assert.equal(readFileSync(join(root, 'feedback', 'review.md'), 'utf8'), 'keep original feedback\n')
  assert.deepEqual(checkRepositoryLayout(root).findings, [])
  assert.equal(git(root, 'ls-files', '--', 'nexus-stage/package-lock.json').trim(), 'nexus-stage/package-lock.json')
  writeFileSync(join(root, 'old.tgz'), 'not a real archive; read-only root fixture')
  assert.equal(checkRepositoryLayout(root).findings[0]?.path, 'old.tgz')
  assert.ok(existsSync(join(root, 'old.tgz')))
})

test('current checkout passes the same index and real-root check', () => {
  assert.deepEqual(checkRepositoryLayout(repo).findings, [])
})

test('existing lifecycle runner owns project-local temp and isolates the ygl workspace', t => {
  const child = "import {tmpdir} from 'node:os';import {mkdirSync} from 'node:fs';if(tmpdir()!==process.env.TEMP||tmpdir()!==process.env.TMP||tmpdir()!==process.env.TMPDIR)process.exit(9);mkdirSync(process.env.A2A_TEST_YGL_HOME,{recursive:true});console.log('FIXTURE_TMP='+tmpdir())"
  const result = lifecycle(t, child)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const rel = relative(realpathSync(repo), result.report.root)
  assert.ok(!isAbsolute(rel) && !rel.startsWith('..' + sep) && rel.startsWith('tmp' + sep + 'test-runs' + sep))
  assert.equal(result.report.entries, 0)
  assert.equal(existsSync(result.report.root), false)
})

test('lifecycle gate reports leaks before cleaning only its owned root', t => {
  const sentinel = join(fixture(t), 'keep.txt')
  writeFileSync(sentinel, 'do not sweep other task directories')
  const child = "import {tmpdir} from 'node:os';import {writeFileSync} from 'node:fs';import {join} from 'node:path';writeFileSync(join(tmpdir(),'unexpected.log'),'fixture residue')"
  const result = lifecycle(t, child)
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.deepEqual(result.report.remaining, ['unexpected.log'])
  assert.equal(existsSync(result.report.root), false)
  assert.equal(readFileSync(sentinel, 'utf8'), 'do not sweep other task directories')
})

test('lifecycle wrapper propagates a nonzero child status', t => {
  const result = lifecycle(t, 'process.exit(7)\n')
  assert.equal(result.status, 7, result.stderr + result.stdout)
  assert.equal(result.report.entries, 0)
  assert.equal(existsSync(result.report.root), false)
})

function worktreeFixture(t) {
  const home = fixture(t), main = join(home, 'main'), linked = join(home, 'linked checkout')
  mkdirSync(main)
  git(main, 'init', '--quiet')
  git(main, 'config', 'user.name', 'Layout fixture')
  git(main, 'config', 'user.email', 'layout@example.invalid')
  writeFileSync(join(main, 'README.md'), 'layout fixture\n')
  git(main, 'add', 'README.md')
  git(main, 'commit', '--quiet', '-m', 'layout fixture')
  git(main, 'worktree', 'add', '--detach', linked, 'HEAD')
  return { home, main, linked }
}

test('linked worktree accepts its Git-created pointer without permitting other root files', t => {
  const { main, linked } = worktreeFixture(t)
  assert.deepEqual(checkRepositoryLayout(main).findings, [], 'ordinary .git directory remains allowed')
  assert.match(readFileSync(join(linked, '.git'), 'utf8'), /^gitdir: /)
  assert.deepEqual(checkRepositoryLayout(linked).findings, [], 'registered linked worktree is accepted')
  writeFileSync(join(linked, 'surprise.txt'), 'not a root entrypoint')
  assert.deepEqual(checkRepositoryLayout(linked).findings.map(f => [f.code, f.path]), [['unexpected-root-entry', 'surprise.txt']])
})

test('git pointer text alone is never an exception to the pure layout policy', () => {
  assert.deepEqual(layoutFindings([], [{ name: '.git', kind: 'file' }]).map(f => [f.code, f.path]), [['unexpected-root-entry', '.git']])
})

test('copied git pointer to another live worktree is rejected even when Git can read its index', t => {
  const { home, linked } = worktreeFixture(t)
  const impostor = join(home, 'impostor'); mkdirSync(impostor)
  writeFileSync(join(impostor, '.git'), readFileSync(join(linked, '.git')))
  assert.equal(git(impostor, 'rev-parse', '--is-inside-work-tree').trim(), 'true', 'Git itself can resolve the copied file')
  assert.equal(checkRepositoryLayout(impostor).findings.some(f => f.code === 'unexpected-root-entry' && f.path === '.git'), true, 'back pointer must belong to this checkout')
})

test('malformed or missing-target git pointer never passes the checker CLI', t => {
  for (const content of ['not a git pointer\n', 'gitdir: missing-administrative-directory\n']) {
    const root = fixture(t); writeFileSync(join(root, '.git'), content)
    const result = spawnSync(process.execPath, [join(repo, 'scripts/verify-repository-layout.mjs'), '--root', root], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Cannot inspect Git index|repository-layout:/)
  }
})

test('separate git directory pointer is not mistaken for a registered linked worktree', t => {
  const home = fixture(t), root = join(home, 'separate'), admin = join(home, 'admin')
  mkdirSync(root)
  git(root, 'init', '--quiet', '--separate-git-dir', admin)
  assert.equal(git(root, 'rev-parse', '--is-inside-work-tree').trim(), 'true')
  writeFileSync(join(admin, 'gitdir'), join(root, '.git') + '\n') // Even a forged reverse pointer is not a linked admin directory.
  assert.equal(checkRepositoryLayout(root).findings.some(f => f.code === 'unexpected-root-entry' && f.path === '.git'), true)
})

test('linked worktree also accepts a Git-readable relative gitdir pointer', t => {
  const { linked } = worktreeFixture(t)
  const admin = git(linked, 'rev-parse', '--absolute-git-dir').trim()
  const pointer = 'gitdir: ' + relative(linked, admin) + '\n'
  // Git for Windows marks this existing pointer hidden: the default 'w' open is refused (EPERM), so rewrite it in place.
  const fd = openSync(join(linked, '.git'), 'r+')
  try { writeFileSync(fd, pointer); ftruncateSync(fd, Buffer.byteLength(pointer)) } finally { closeSync(fd) }
  assert.equal(readFileSync(join(linked, '.git'), 'utf8'), pointer)
  assert.equal(git(linked, 'rev-parse', '--absolute-git-dir').trim(), admin)
  assert.deepEqual(checkRepositoryLayout(linked).findings, [])
})

test('Git environment overrides cannot disguise an invalid local git pointer', t => {
  const { home, main } = worktreeFixture(t)
  const root = join(home, 'invalid'); mkdirSync(root)
  writeFileSync(join(root, '.git'), 'gitdir: missing\n')
  const result = spawnSync(process.execPath, [join(repo, 'scripts/verify-repository-layout.mjs'), '--root', root], {
    encoding: 'utf8', env: { ...process.env, GIT_DIR: join(main, '.git'), GIT_WORK_TREE: root },
  })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Cannot inspect Git index/)
})

test('separate gitdir with forged commondir and backlink is not a registered worktree', t => {
  const { home, main } = worktreeFixture(t)
  const root = join(home, 'forged checkout'), admin = join(home, 'unregistered admin')
  mkdirSync(root)
  git(root, 'init', '--quiet', '--separate-git-dir', admin)
  writeFileSync(join(admin, 'commondir'), git(main, 'rev-parse', '--absolute-git-dir').trim() + '\n')
  writeFileSync(join(admin, 'gitdir'), join(root, '.git') + '\n')
  assert.equal(git(root, 'rev-parse', '--is-inside-work-tree').trim(), 'true', 'Git can resolve these individually valid files')
  const registered = git(root, 'worktree', 'list', '--porcelain', '-z').split('\0').filter(field => field.startsWith('worktree '))
  assert.equal(registered.includes('worktree ' + root), false, 'the common repository has not registered this checkout')
  const result = spawnSync(process.execPath, [join(repo, 'scripts/verify-repository-layout.mjs'), '--root', root], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.deepEqual(JSON.parse(result.stdout).findings.map(f => [f.code, f.path]), [['unexpected-root-entry', '.git']])
})

test('another missing registered worktree does not hide a valid linked checkout', t => {
  const { home, main, linked } = worktreeFixture(t)
  const valid = join(home, 'valid checkout'); git(main, 'worktree', 'add', '--detach', valid, 'HEAD')
  rmSync(linked, { recursive: true, force: true }) // Our fixture only: leave a stale registration, without pruning it.
  assert.deepEqual(checkRepositoryLayout(valid).findings, [])
})

function layoutCli(root) {
  const result = spawnSync(process.execPath, [join(repo, 'scripts/verify-repository-layout.mjs'), '--root', root], { encoding: 'utf8' })
  assert.equal(result.error, undefined)
  assert.equal(result.signal, null)
  assert.equal(result.stderr, '')
  return { status: result.status, report: JSON.parse(result.stdout) }
}

test('a real local submodule gitfile is rejected rather than treated as a linked worktree', t => {
  const { home, main } = worktreeFixture(t)
  const parent = join(home, 'parent'); mkdirSync(parent)
  git(parent, 'init', '--quiet')
  // Only this fixture command permits the local file transport; no network or global config changes.
  git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', main, 'sub')
  const root = join(parent, 'sub'), pointer = readFileSync(join(root, '.git'), 'utf8')
  assert.equal(lstatSync(join(root, '.git')).isFile(), true)
  assert.match(pointer, /^gitdir: /)
  assert.equal(realpathSync(git(root, 'rev-parse', '--show-superproject-working-tree').trim()), realpathSync(parent))
  assert.equal(realpathSync(git(root, 'rev-parse', '--absolute-git-dir').trim()), realpathSync(join(parent, '.git', 'modules', 'sub')))
  const result = layoutCli(root)
  assert.equal(result.status, 1)
  assert.deepEqual(result.report.findings.map(f => [f.code, f.path]), [['unexpected-root-entry', '.git']])
  assert.equal(readFileSync(join(root, '.git'), 'utf8'), pointer, 'checking preserves the submodule pointer')
})

for (const kind of ['ordinary', 'linked']) {
  test('the existing baseline accepts a root directory symlink for a checkout of kind ' + kind, t => {
    const { home, main, linked } = worktreeFixture(t)
    const target = kind === 'ordinary' ? main : linked, alias = join(home, 'root alias')
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(lstatSync(alias).isSymbolicLink(), true)
    assert.deepEqual(checkRepositoryLayout(target).findings, [])
    const result = layoutCli(alias)
    assert.equal(result.status, 0)
    assert.deepEqual(result.report.findings, [])
    assert.equal(result.report.root, resolve(alias), 'the report retains the caller-supplied root')
  })

  test('the existing baseline accepts a .git symlink to the ' + kind + ' checkout metadata', {
    skip: process.platform === 'win32' && kind === 'linked' ? 'File symlinks require Windows privileges; not covered by this fixture' : false,
  }, t => {
    const { home, main, linked } = worktreeFixture(t)
    const root = kind === 'ordinary' ? main : linked, dotgit = join(root, '.git'), saved = join(home, 'saved git metadata')
    // Move only this fixture's metadata. Both the symlink and its target remain under the owned fixture root.
    renameSync(dotgit, saved)
    symlinkSync(saved, dotgit, kind === 'ordinary' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file')
    assert.equal(lstatSync(dotgit).isSymbolicLink(), true)
    assert.equal(git(root, 'rev-parse', '--is-inside-work-tree').trim(), 'true')
    const result = layoutCli(root)
    assert.equal(result.status, 0)
    assert.deepEqual(result.report.findings, [])
    assert.equal(lstatSync(dotgit).isSymbolicLink(), true, 'checking does not replace the link')
  })
}

test('node_modules symlinks remain allowed while arbitrary root symlinks remain rejected', t => {
  const { home, main } = worktreeFixture(t)
  const target = join(home, 'dependencies'); mkdirSync(target)
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(target, join(main, 'node_modules'), linkType)
  assert.deepEqual(checkRepositoryLayout(main).findings, [])
  symlinkSync(target, join(main, 'unexpected-link'), linkType)
  const result = layoutCli(main)
  assert.equal(result.status, 1)
  assert.deepEqual(result.report.findings.map(f => [f.code, f.path]), [['unexpected-root-entry', 'unexpected-link']])
})
