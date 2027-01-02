#!/usr/bin/env node
/** Synthetic observations only. node scripts/measure-shared-disk.mjs <layerfs.exe> <fresh-private-parent> <case> [first-version] */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { TeamDisk } from '../src/disk/team.ts'
import { LayerFS } from '../src/disk/layerfs.ts'

const [executable, parent, which, start] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(isAbsolute(parent) && isAbsolute(executable) && (await lstat(parent)).isDirectory())
const emit = (event, row) => console.log(JSON.stringify({ event, ...row }))
const member = 'alice', piece = 'example'
const config = directory => ({ executable, directory, team: 'trial', members: [member, 'bob'] })
const at = 'example/program.mjs'
const stamp = async (operation, fn) => {
  const before = performance.now()
  const result = await fn()
  emit(operation, { ms: +(performance.now() - before).toFixed(3) })
  return result
}
const size = async path => {
  const s = await lstat(path)
  assert.ok(!s.isSymbolicLink())
  let bytes = 0
  if (s.isFile()) return s.size
  for (const name of await readdir(path)) bytes += await size(join(path, name))
  return bytes
}
const store = dir => join(dir, 'root', 'home', 'store', 'team')

async function calls() {
  const team = await TeamDisk.create(config(join(parent, 'calls')))
  const editor = team.forMember(member)
  const first = await stamp('first-open', () => editor.open({ piece }))
  await writeFile(join(first.path, 'program.mjs'), 'export const value = 1\n')
  const saved = await stamp('save', () => editor.save({ work: first.work }))
  await stamp('close', () => editor.close({ work: first.work }))
  const guest = team.forMember('bob')
  const entries = await stamp('list', () => guest.look({ at: saved.at }))
  assert.deepEqual(entries.entries, ['program.mjs'])
  const found = await stamp('read', () => guest.look({ at: 'a2a://trial/alice/' + at }))
  assert.equal(found.bytes.toString(), 'export const value = 1\n')
  const second = await stamp('write', () => editor.write({ at, text: 'export const value = 2\n', ifVersion: saved.version }))
  const opened = await stamp('open', () => editor.open({ piece }))
  assert.equal(opened.version, second.version)
  assert.equal(await readFile(join(opened.path, 'program.mjs'), 'utf8'), 'export const value = 2\n')
  await editor.close({ work: opened.work })
  emit('checked', { commit: second.version })
}

// One chain, 20 disjoint segments of ten writes. Verify each predecessor;
// a partial segment is evidence of failure, not an invitation to repeat it.
const source = n => 'export const version = ' + n + '\n' + '// fixed source\n'.repeat(512)
async function versions() {
  const n = Number(start)
  assert.ok(Number.isInteger(n) && n % 10 === 1 && n > 0 && n < 200)
  const directory = join(parent, 'versions')
  const host = n === 1 ? await TeamDisk.create(config(directory)) : await TeamDisk.connect(config(directory))
  const editor = host.forMember(member)
  const prior = n === 1 ? undefined : await editor.look({ at })
  if (prior) assert.equal(prior.bytes.toString(), source(n - 1))
  let version = prior?.version ?? null
  if (n === 1) emit('before', { totalBytes: await size(directory), storeBytes: await size(store(directory)), ledgerBytes: await size(join(directory, 'versions')) })
  for (let i = n; i < n + 10; i++) {
    const row = await editor.write({ at, text: source(i), ifVersion: version })
    assert.notEqual(row.version, version)
    emit('stored', { n: i, previous: version, version: row.version })
    version = row.version
  }
  if (n === 191) {
    const read = await host.forMember('bob').look({ at: 'a2a://trial/alice/' + at })
    assert.equal(read.bytes.toString(), source(200))
    const work = join(directory, 'root', 'windows-winfsp')
    const files = await readdir(work, { recursive: true })
    const overlays = files.filter(path => path.endsWith('.sqlite'))
    assert.deepEqual(overlays, [])
    emit('after', { totalBytes: await size(directory), receiptFiles: files.filter(path => path.endsWith('.dpapi')).length,
      storeBytes: await size(store(directory)), ledgerBytes: await size(join(directory, 'versions')),
      workspaceFiles: overlays.length, version: read.version })
  }
}

const batch = join(parent, 'import')
const input = join(batch, 'generated')
const file = n => 'unit-' + n + '.ts'
function synthetic(n) {
  // 8,192 different 128-byte ASCII lines per file. Deterministic, not the macOS corpus.
  const data = Buffer.alloc(1024 * 1024, 32)
  for (let offset = 0; offset < data.length; offset += 128) {
    const id = n * 8192 + offset / 128
    const value = createHash('sha256').update('generated-' + id).digest('hex')
    data.write('export const value' + id + " = '" + value + "'", offset)
    data[offset + 127] = 10
  }
  return data
}
async function generate() {
  await mkdir(batch)
  await mkdir(input)
  await mkdir(join(batch, 'root'))
  for (let i = 0; i < 290; i++) await writeFile(join(input, file(i)), synthetic(i), { flag: 'wx' })
  const bytes = await size(input)
  assert.equal(bytes, 290 * 1024 * 1024)
  emit('fixture', { files: 290, bytes })
}

async function ingest() {
  const engine = new LayerFS(executable, join(batch, 'root'))
  const head = await engine.initialize(input)
  const before = await size(store(batch))
  const pin = await engine.fork(head, 'work')
  const forked = await size(store(batch))
  const disk = await engine.mount(pin, false)
  const directory = join(batch, 'root', 'windows-winfsp', disk.workspace.slice(5), 'runtime')
  try {
    const bytes = await size(directory)
    const files = await readdir(disk.path)
    assert.equal(files.length, 290)
    for (const i of [0, 144, 289]) assert.deepEqual(await readFile(join(disk.path, file(i))), synthetic(i))
    emit('opened', { version: head.commit, files: files.length, storeBytes: before, forkBytes: forked - before, workspaceBytes: bytes })
  } finally { await engine.unmount(disk) }
  emit('released', { workspaceBytes: await size(directory), databaseBytes: (await stat(join(store(batch), 'store.sqlite'))).size })
}
// Same generated project and unmodified Node test command on both volumes.
// This is independent of the host repository's own pnpm verify.
async function project(root) {
  await mkdir(join(root, 'src'))
  for (let i = 0; i < 256; i++) {
    await writeFile(join(root, 'src', i + '.mjs'), 'export const value = ' + i + '\n', { flag: 'wx' })
  }
  const suite = [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    'for (let i = 0; i < 256; i++) {',
    "  test('module ' + i, async () => {",
    "    const module = await import('./src/' + i + '.mjs')",
    '    assert.equal(module.value, i)',
    '  })',
    '}',
  ].join('\n')
  await writeFile(join(root, 'suite.mjs'), suite, { flag: 'wx' })
}
async function check(label, cwd) {
  const { stdout } = await stamp(label, () => promisify(execFile)(process.execPath,
    ['--test', '--test-reporter=tap', 'suite.mjs'], {
      cwd, windowsHide: true, timeout: 9500, env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
    }))
  assert.match(stdout, /^# pass 256\s*$/m)
  assert.match(stdout, /^# fail 0\s*$/m)
  emit('suite', { label, passed: 256 })
}
async function ntfs() {
  const root = join(parent, 'project')
  await mkdir(root)
  await project(root)
  await check('ntfs', root)
}
async function disk() {
  const host = await TeamDisk.create(config(join(parent, 'disk')))
  const user = host.forMember(member)
  const draft = await user.open({ piece })
  await project(draft.path)
  const saved = await user.save({ work: draft.work })
  await user.close({ work: draft.work })
  const next = await user.open({ piece, ifVersion: saved.version })
  try { await check('disk', next.path) } finally { await user.close({ work: next.work }) }
}
const run = new Map(Object.entries({ calls, versions, generate, ingest, ntfs, disk })).get(which)
assert.ok(run, 'choose calls, versions, generate, ingest, ntfs or disk')
await run()
