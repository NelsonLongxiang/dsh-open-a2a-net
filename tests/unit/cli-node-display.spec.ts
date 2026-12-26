// @vitest-environment node
/** #936: execute the real CLI with synthetic replies, never a real node, installer or registry. */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync } from '../temp-dirs.ts'

const CLI = join(process.cwd(), 'cli/a2a.mjs')
const HOME = 'https://node-display.invalid'
const status = { ok: true, version: '1.0.0', pid: 7, startedAt: 'fixed', platform: 'fixture', node: 'fixture', installed: true, backups: [] }
const installed = { ok: true, from: '1.0.0', to: '1.0.1', backup: 'fixture-backup' }

function run(args: string[], replies: unknown[]) {
  const home = mkdtempSync(join(tmpdir(), 'cli-node-display-'))
  const preload = join(home, 'preload.mjs'), requests = join(home, 'requests.jsonl')
  writeFileSync(join(home, 'owner-delegates.json'), JSON.stringify({ homes: { [HOME]: { token: 'synthetic-not-a-credential' } } }))
  writeFileSync(join(home, 'replies.json'), JSON.stringify(replies))
  writeFileSync(requests, '')
  const tgz = join(home, 'fixture.tgz')
  writeFileSync(tgz, 'synthetic-display-fixture')
  writeFileSync(preload, [
    "import { readFileSync, appendFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import cp from 'node:child_process'",
    "import { syncBuiltinESMExports } from 'node:module'",
    "const home = process.env.A2A_CLI_HOME",
    "const replies = JSON.parse(readFileSync(join(home, 'replies.json'), 'utf8')); let index = 0",
    "globalThis.fetch = async (url, options = {}) => {",
    "  if (String(url) !== 'https://node-display.invalid/__dsh_a2a/node-ops') throw Error('unexpected network target')",
    "  appendFileSync(join(home, 'requests.jsonl'), JSON.stringify({ method: options.method, body: options.body ? JSON.parse(options.body) : null }) + '\\n')",
    "  if (index >= replies.length) throw Error('unexpected extra request')",
    "  return new Response(JSON.stringify(replies[index++]), { status: 200, headers: { 'Content-Type': 'application/json' } })",
    "}",
    // npmDeclaration's existing tar inspection is intercepted; no tar extraction, npm lookup or package installation.
    "cp.execFileSync = (command, args) => { if (command !== 'tar' || args[0] !== '-xzOf') throw Error('unexpected executable'); return JSON.stringify({ name: 'fixture-not-the-plugin', version: '1.0.1' }) }",
    "syncBuiltinESMExports()",
  ].join('\n'))
  const env: NodeJS.ProcessEnv = { A2A_CLI_HOME: home, NODE_DISABLE_COMPILE_CACHE: '1' }
  // Explicit minimal process environment: no inherited A2A identity, delegates, tokens or NODE_OPTIONS.
  for (const name of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[name] !== undefined) env[name] = process.env[name]
  let code = 0, stdout = '', stderr = ''
  try { stdout = execFileSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, ...args.map(a => a === '<tgz>' ? tgz : a), '--home', HOME], { env, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch (error) { const e = error as { status?: number; stdout?: string; stderr?: string }; code = e.status ?? 1; stdout = String(e.stdout ?? ''); stderr = String(e.stderr ?? '') }
  const seen = readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { method: string; body: Record<string, unknown> | null })
  return { code, stdout, stderr, seen }
}

const values = [true, false, undefined, null, 0, 'false'] as const
const shown = (value: unknown) => typeof value === 'boolean' ? String(value) : 'UNKNOWN'

describe('#936 ordinary CLI declaration display', () => {
  for (const value of values) {
    it('status preserves drift=' + String(value) + ' without coercion', () => {
      const declaration = value === undefined ? {} : { drift: value }
      const out = run(['user', 'node', 'status'], [{ ...status, declaration }])
      expect(out.code).toBe(0)
      expect(out.stdout).toContain('drift=' + shown(value))
      expect(out.stdout).toContain('1.0.0  pid 7  up since fixed')
      expect(out.seen).toEqual([{ method: 'GET', body: null }])
    })
    it('install binds declaration.updated=' + String(value) + ' to the install result', () => {
      const declaration = value === undefined ? {} : { updated: value }
      const out = run(['user', 'node', 'install', '<tgz>'], [status, { ...installed, declaration }])
      expect(out.code).toBe(0)
      expect(out.stdout).toContain('1.0.0 → 1.0.1 (backup fixture-backup)')
      expect(out.stdout).toContain('declaration.updated=' + shown(value) + '; restart to load it')
      expect(out.seen.map(r => r.method)).toEqual(['GET', 'POST'])
      expect(out.seen[1]!.body).toMatchObject({ action: 'install', restart: false, forceDeps: false, declare: 'file' })
    })
  }
  it('says why the profile does not name what is installed, after an installation and in the status, and nothing when it does', () => {
    const updated = { updated: false, why: 'the lockfile is not version 9' }, drift = { drift: true, why: ['the lockfile pins 0.8.24, node_modules holds 1.0.1', 'a second reason'] }
    const says = '\n  [declaration] the lockfile is not version 9\n', differs = '\n  [declaration] the lockfile pins 0.8.24, node_modules holds 1.0.1; a second reason\n'
    expect(run(['user', 'node', 'install', '<tgz>'], [status, { ...installed, declaration: updated }]).stdout).toContain(says)
    expect(run(['user', 'node', 'install', '<tgz>', '--restart'], [status, { ...installed, declaration: updated, restart: { ok: false, error: 'synthetic refusal' } }]).stdout).toContain(says)
    expect(run(['user', 'node', 'install', '<tgz>', '--restart'], [status, { ...installed, declaration: updated, restart: { ok: true } }, { ...status, pid: 8, declaration: drift }]).stdout).toContain(differs)
    expect(run(['user', 'node', 'status'], [{ ...status, declaration: drift }]).stdout).toContain(differs)
    for (const declaration of [{ drift: false }, { updated: true }]) expect(run(['user', 'node', 'status'], [{ ...status, declaration }]).stdout).not.toContain('[declaration]')
  })
  it('old replies with no declaration remain UNKNOWN, never false', () => {
    expect(run(['user', 'node', 'status'], [status]).stdout).toContain('drift=UNKNOWN')
    expect(run(['user', 'node', 'install', '<tgz>'], [status, installed]).stdout).toContain('declaration.updated=UNKNOWN')
  })
  it('status --all displays each saved home and JSON keeps the exact raw false fields', () => {
    const reply = { ...status, declaration: { drift: false } }
    const text = run(['user', 'node', 'status', '--all'], [reply])
    expect(text.stdout).toContain(HOME + '  1.0.0')
    expect(text.stdout).toContain('drift=false')
    expect(JSON.parse(run(['user', 'node', 'status', '--json'], [reply]).stdout)).toEqual({ home: HOME, ...reply })
  })
  it('install JSON is unchanged and preserves updated=false', () => {
    const reply = { ...installed, declaration: { updated: false, why: 'synthetic dependency change' } }
    const out = run(['user', 'node', 'install', '<tgz>', '--json'], [status, reply])
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual(reply)
    expect(out.stdout).not.toContain('declaration.updated=')
  })
  it('--from-release names the release to the node in place of sending it the package', () => {
    const asked = { action: 'install', sha256: createHash('sha256').update('synthetic-display-fixture').digest('hex'), restart: false, forceDeps: false, declare: 'file' }
    expect(run(['user', 'node', 'install', '<tgz>', '--from-release'], [status, installed]).seen[1]!.body).toStrictEqual({ ...asked, release: '1.0.1' })
    expect(run(['user', 'node', 'install', '<tgz>'], [status, installed]).seen[1]!.body).toStrictEqual({ ...asked, tgz: Buffer.from('synthetic-display-fixture').toString('base64') })
  })
  it('restart success keeps install result updated=false distinct from later status drift=true', () => {
    const out = run(['user', 'node', 'install', '<tgz>', '--restart'], [status, { ...installed, declaration: { updated: false }, restart: { ok: true } }, { ...status, pid: 8, declaration: { drift: true } }])
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('drift=true; declaration.updated=false')
    expect(out.seen.map(r => r.method)).toEqual(['GET', 'POST', 'GET'])
  })
  it('restart refusal still shows the swapped install declaration result, retaining exit 1', () => {
    const out = run(['user', 'node', 'install', '<tgz>', '--restart'], [status, { ...installed, declaration: { updated: false }, restart: { ok: false, error: 'synthetic refusal' } }])
    expect(out.code).toBe(1)
    expect(out.stdout).toContain('swapped; declaration.updated=false')
    expect(out.stderr).toContain('restart refused')
  })
  it('rollback retains its existing successful summary without inventing updated status', () => {
    const out = run(['user', 'node', 'rollback'], [status, installed])
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('1.0.0 → 1.0.1 (backup fixture-backup); restart to load it')
    expect(out.stdout).not.toContain('declaration.updated=')
  })
  it('#1442 status shows aligned host version cleanly and warns with both versions and reinstall command on hostPackage drift', () => {
    const okReply = {
      ...status,
      declaration: { drift: false },
      hostPackage: { ok: true, status: 'ok', drift: false, package: '@deepseek-ai/dsh', runningVersion: '0.2.2-rc.5', diskVersion: '0.2.2-rc.5', packageManager: 'npm' },
    }
    const aligned = run(['user', 'node', 'status'], [okReply])
    expect(aligned.code).toBe(0)
    expect(aligned.stdout).toContain('host 0.2.2-rc.5')
    expect(aligned.stdout).not.toContain('[host-drift]')

    const driftedReply = {
      ...status,
      declaration: { drift: false },
      hostPackage: {
        ok: false,
        status: 'mismatch',
        drift: true,
        package: '@deepseek-ai/dsh',
        runningVersion: '0.2.2-rc.5',
        diskVersion: '0.3.0-rc.3',
        diskPath: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
        packageManager: 'npm',
        reinstallCommand: 'npm install -g @deepseek-ai/dsh@0.2.2-rc.5',
      },
    }
    const drifted = run(['user', 'node', 'status'], [driftedReply])
    expect(drifted.code).toBe(0)
    expect(drifted.stdout).toContain('host 0.2.2-rc.5(!disk=0.3.0-rc.3)')
    expect(drifted.stdout).toContain('[host-drift] @deepseek-ai/dsh running=0.2.2-rc.5 disk=0.3.0-rc.3 (reinstall: npm install -g @deepseek-ai/dsh@0.2.2-rc.5)')
    expect(JSON.parse(run(['user', 'node', 'status', '--json'], [driftedReply]).stdout).hostPackage).toEqual(driftedReply.hostPackage)
  })
})
