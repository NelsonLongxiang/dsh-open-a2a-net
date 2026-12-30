// @vitest-environment node
/** Node operations: replace this plugin's own directory from a tarball, keep backups, roll back, restart through the owner. */
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { KEEP_BACKUPS, NodeOps, OWN_PACKAGE, ownPackageRoot, tarballListingRefusal } from '../../src/superagent/host/node-ops.ts'
import { loopbackRestart, nodeOpsRefusalNext, registerNodeOpsFace } from '../../src/faces/node-ops.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) }
})

let base = ''
let root = ''
let dir = ''
const at = new Date('2026-11-25T00:00:00Z')
let tick = 0
const clock = () => new Date(at.getTime() + (tick++) * 1000)

const pkg = (version: string, dependencies?: Record<string, string>) => JSON.stringify({ name: OWN_PACKAGE, version, ...(dependencies ? { dependencies } : {}) })
/** An `npm pack`-shaped tarball: one package/ directory. */
const tarball = (json: string, extra: Record<string, string> = {}): Buffer => {
  const work = mkdtempSync(join(base, 'pack-'))
  mkdirSync(join(work, 'package', 'lib'), { recursive: true })
  writeFileSync(join(work, 'package', 'package.json'), json)
  writeFileSync(join(work, 'package', 'lib', 'index.js'), `// ${json}\n`)
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(work, name), text)
  execFileSync('tar', ['-czf', 'out.tgz', 'package', ...Object.keys(extra)], { cwd: work })
  return readFileSync(join(work, 'out.tgz'))
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const version = () => (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'node-ops-'))
  root = join(base, 'profile', 'node_modules', '@nelsonlongxiang', 'dsh-open-a2a-net')
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(root, 'package.json'), pkg('1.0.0'))
  writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'dep\n')
  dir = join(base, 'dsh', 'a2a', 'node-ops')
  tick = 0
})
afterEach(() => { configureOwnerDelegates(undefined); rmSync(base, { recursive: true, force: true }) })

describe('node operations', () => {
  it('finds the package root of a file inside it', () => {
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(base, 'package.json'), pkg('0.0.0'))
    expect(ownPackageRoot(join(root, 'lib', 'index.js'))).toBe(root)
    expect(ownPackageRoot(join(base, 'elsewhere.js'))).toBe(base)
  })

  it('returns undefined at the filesystem root without a matching package', () => {
    // A temp directory can be inside the checkout. Control the manifest at the actual lookup boundary.
    const volumeRoot = parse(base).root
    const readPackage = vi.mocked(readFileSync)
    readPackage.mockClear()
    readPackage.mockReturnValue(JSON.stringify({ name: 'another-package' }))
    try {
      expect(ownPackageRoot(join(volumeRoot, 'elsewhere.js'))).toBeUndefined()
      expect(readPackage).toHaveBeenCalledExactlyOnceWith(join(volumeRoot, 'package.json'), 'utf8')
    } finally { readPackage.mockReset() }
  })

  it('install swaps the package, carries its node_modules across, keeps a backup and logs', () => {
    const ops = new NodeOps({ root, dir }, clock)
    const tgz = tarball(pkg('1.1.0'))
    const out = ops.install(tgz, sha(tgz), 'delegate')
    expect(out).toMatchObject({ ok: true, from: '1.0.0', to: '1.1.0' })
    expect(version()).toBe('1.1.0')
    expect(readFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('dep\n')
    expect(ops.listBackups().map(b => b.version)).toEqual(['1.0.0'])
    expect(readdirSync(dir).filter(n => n.startsWith('stage-'))).toEqual([])
    const log = readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(log.at(-1)).toMatchObject({ op: 'install', who: 'delegate', ok: true, from: '1.0.0', to: '1.1.0' })
  })

  it('a sha256 mismatch changes nothing', () => {
    const ops = new NodeOps({ root, dir }, clock)
    const tgz = tarball(pkg('1.1.0'))
    expect(ops.install(tgz, 'a'.repeat(64), 'owner')).toMatchObject({ ok: false, code: 'sha256' })
    expect(version()).toBe('1.0.0')
    expect(ops.listBackups()).toEqual([])
  })

  it('changed dependencies refuse unless forceDeps', () => {
    const ops = new NodeOps({ root, dir }, clock)
    const tgz = tarball(pkg('1.1.0', { leftpad: '1.0.0' }))
    expect(ops.install(tgz, sha(tgz), 'owner')).toMatchObject({ ok: false, code: 'deps-changed' })
    expect(version()).toBe('1.0.0')
    expect(ops.install(tgz, sha(tgz), 'owner', true)).toMatchObject({ ok: true, to: '1.1.0' })
  })

  it('a tarball of another package, or with more than package/, changes nothing', () => {
    const ops = new NodeOps({ root, dir }, clock)
    const other = tarball(JSON.stringify({ name: 'other', version: '9.9.9' }))
    expect(ops.install(other, sha(other), 'owner')).toMatchObject({ ok: false, code: 'tarball' })
    const extra = tarball(pkg('1.1.0'), { 'stray.txt': 'x' })
    expect(ops.install(extra, sha(extra), 'owner')).toMatchObject({ ok: false, code: 'tarball' })
    expect(version()).toBe('1.0.0')
    expect(existsSync(join(root, 'node_modules', 'dep'))).toBe(true)
  })

  // #898 review P1: a tarball cannot point the running directory, a file in it, or a backup outside its place.
  it('a package/ that is a symbolic link is refused and nothing outside is touched (ATT3b)', () => {
    const ops = new NodeOps({ root, dir }, clock)
    const work = mkdtempSync(join(base, 'evil-'))
    mkdirSync(join(base, 'outside'), { recursive: true })
    symlinkSync('../../../../outside', join(work, 'package'))
    execFileSync('tar', ['-czf', 'out.tgz', 'package'], { cwd: work })
    const tgz = readFileSync(join(work, 'out.tgz'))
    expect(ops.install(tgz, sha(tgz), 'owner')).toMatchObject({ ok: false, code: 'tarball' })
    expect(lstatSync(root).isSymbolicLink()).toBe(false)
    expect(version()).toBe('1.0.0')
    expect(readdirSync(join(base, 'outside'))).toEqual([])
    expect(existsSync(join(root, 'node_modules', 'dep'))).toBe(true)
  })
  it('a symbolic or hard link inside package/ is refused (ATT4)', () => {
    const ops = new NodeOps({ root, dir }, clock)
    for (const kind of ['symlink', 'hardlink'] as const) {
      const work = mkdtempSync(join(base, `evil-${kind}-`))
      mkdirSync(join(work, 'package'), { recursive: true })
      writeFileSync(join(work, 'package', 'package.json'), pkg('1.1.0'))
      writeFileSync(join(work, 'secret.txt'), 'host file\n')
      if (kind === 'symlink') symlinkSync(join(work, 'secret.txt'), join(work, 'package', 'leak.txt'))
      else linkSync(join(work, 'package', 'package.json'), join(work, 'package', 'twin.json'))
      execFileSync('tar', ['-czf', 'out.tgz', 'package'], { cwd: work })
      const tgz = readFileSync(join(work, 'out.tgz'))
      expect(ops.install(tgz, sha(tgz), 'owner')).toMatchObject({ ok: false, code: 'tarball' })
      expect(version()).toBe('1.0.0')
    }
  })
  it('a version that is not one plain segment is refused, and no backup leaves backups/ (ATT5)', () => {
    const ops = new NodeOps({ root, dir }, clock)
    for (const bad of ['0.8.1/../../outside-backup', '..', 'a/b', '', '1.0.0\\..\\x']) {
      const tgz = tarball(pkg(bad))
      expect(ops.install(tgz, sha(tgz), 'owner')).toMatchObject({ ok: false, code: 'tarball' })
    }
    expect(version()).toBe('1.0.0')
    expect(existsSync(join(dir, 'outside-backup'))).toBe(false)
    expect(readdirSync(dir).filter(name => name !== 'log.jsonl')).toEqual([])
  })
  it('two installs in the same millisecond keep two backups (ATT7)', () => {
    const fixed = () => new Date(at.getTime())
    const ops = new NodeOps({ root, dir }, fixed)
    for (const v of ['1.1.0', '1.2.0']) { const tgz = tarball(pkg(v)); expect(ops.install(tgz, sha(tgz), 'owner').ok).toBe(true) }
    expect(readdirSync(join(dir, 'backups'))).toHaveLength(2)
  })
  it('replacing the same version twice in the same millisecond keeps two different backups (ATT7b, #914 review)', () => {
    // Time and version are equal for both backups, so only the random part of the name keeps them apart.
    const fixed = () => new Date(at.getTime())
    const ops = new NodeOps({ root, dir }, fixed)
    for (let i = 0; i < 2; i++) { const tgz = tarball(pkg('1.0.0')); expect(ops.install(tgz, sha(tgz), 'owner')).toMatchObject({ ok: true, from: '1.0.0', to: '1.0.0' }) }
    const kept = readdirSync(join(dir, 'backups'))
    expect(kept).toHaveLength(2)
    expect(kept.every(name => name.includes('-1.0.0-'))).toBe(true)
    expect(version()).toBe('1.0.0')
  })
  it('the listing check refuses absolute, .. and outside paths and any non-plain entry', () => {
    const ok = ['package/', 'package/package.json']
    expect(tarballListingRefusal(ok, ['drwxr-xr-x  0 a b 0 Nov 25 00:00 package/', '-rw-r--r--  0 a b 9 Nov 25 00:00 package/package.json'])).toBeUndefined()
    expect(tarballListingRefusal(['/etc/passwd'], [])).toMatch(/absolute/)
    expect(tarballListingRefusal(['C:\\x'], [])).toMatch(/absolute/)
    expect(tarballListingRefusal(['package/../x'], [])).toMatch(/\.\./)
    expect(tarballListingRefusal(['other/x'], [])).toMatch(/outside/)
    expect(tarballListingRefusal(ok, ['lrwxr-xr-x  0 a b 0 Nov 25 00:00 package/x -> /etc/hosts'])).toMatch(/link/)
    expect(tarballListingRefusal(ok, ['hrw-r--r--  0 a b 0 Nov 25 00:00 package/y link to package/x'])).toMatch(/link/)
    expect(tarballListingRefusal(ok, ['crw-r--r--  0 a b 0 Nov 25 00:00 package/dev'])).toMatch(/special/)
    expect(tarballListingRefusal([], [])).toMatch(/empty/)
  })

  it('a source checkout is never replaced', () => {
    const src = join(base, 'checkout')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'package.json'), pkg('0.0.1'))
    const ops = new NodeOps({ root: src, dir }, clock)
    const tgz = tarball(pkg('1.1.0'))
    expect(ops.install(tgz, sha(tgz), 'owner')).toMatchObject({ ok: false, code: 'not-installed' })
    expect(ops.status()).toMatchObject({ installed: false, version: '0.0.1' })
  })

  it('rollback puts the previous version back with its node_modules, and can be undone the same way', () => {
    const ops = new NodeOps({ root, dir }, clock)
    const tgz = tarball(pkg('1.1.0'))
    ops.install(tgz, sha(tgz), 'owner')
    expect(ops.rollback('owner')).toMatchObject({ ok: true, from: '1.1.0', to: '1.0.0' })
    expect(version()).toBe('1.0.0')
    expect(readFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('dep\n')
    expect(ops.listBackups().map(b => b.version)).toEqual(['1.1.0'])
    expect(ops.rollback('owner')).toMatchObject({ ok: true, to: '1.1.0' })
    expect(version()).toBe('1.1.0')
    expect(new NodeOps({ root, dir }, clock).rollback('owner', 'no-such')).toMatchObject({ ok: false, code: 'no-backup' })
  })

  it(`keeps only the newest ${String(KEEP_BACKUPS)} backups`, () => {
    const ops = new NodeOps({ root, dir }, clock)
    for (const v of ['1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0']) { const tgz = tarball(pkg(v)); expect(ops.install(tgz, sha(tgz), 'owner').ok).toBe(true) }
    expect(ops.listBackups().map(b => b.version)).toEqual(['1.4.0', '1.3.0', '1.2.0'])
  })
})

describe('node operations face', () => {
  type Handler = (req: unknown, res: unknown) => void
  const mount = (restart = vi.fn(async () => ({ ok: true, status: 202, mode: 'helper' })), host: Record<string, unknown> = {}) => {
    let handler: Handler = () => {}
    const ops = new NodeOps({ root, dir }, clock)
    registerNodeOpsFace({ port: host.port, register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }) } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use((req as { body: Record<string, unknown> }).body) },
      ops,
      restart,
      ...host,
    })
    const call = (method: string, body?: Record<string, unknown>, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      let status = 0
      handler({ method, url: '/__dsh_a2a/node-ops', headers, body, socket: { localPort: 3080 } }, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
      })
    })
    return { call, restart }
  }
  const delegate = () => {
    const store = join(base, 'owner-delegates.json')
    configureOwnerDelegates(new OwnerDelegates(store, join(base, 'audit.jsonl'), () => at))
    return issueOwnerDelegate(store, 'coordinator', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'y'.repeat(40)}`, id: 'd1' }),
      now: () => at,
    }).token
  }

  it.each([
    ['no plugin serves the address, the web page answers for it', 405, '', { ok: false, status: 405, code: 'restart-unavailable', error: expect.stringMatching(/not installed or is switched off, or DSH left it out/) }],
    ['no plugin serves it, and there is no web page', 404, '', { ok: false, status: 404, code: 'restart-unavailable' }],
    ['the restart plugin refuses', 403, '{"ok":false,"error":"not here"}', { ok: false, status: 403, error: 'not here' }],
    ['the restart plugin is at it already', 409, '{"ok":false,"error":"under way"}', { ok: false, status: 409, error: 'under way' }],
    ['it restarts', 202, '{"ok":true,"mode":"helper"}', { ok: true, status: 202, mode: 'helper' }],
  ])('a restart asked of the own host: %s', async (_what, status, body, told) => {
    const asked: string[] = [], own = createServer((req, res) => { asked.push(`${String(req.method)} ${String(req.url)}`); res.writeHead(status).end(body) }).listen(0, '127.0.0.1')
    await once(own, 'listening'); onTestFinished(() => { own.close() })
    const out = await loopbackRestart((own.address() as AddressInfo).port, new Context())
    expect(out).toMatchObject(told); expect(asked).toEqual(['POST /dsh-simple-restart/api/restart'])
    if (!('code' in told)) expect(out.code).toBeUndefined()
  })

  describe('#282 S1: every refusal carries one next step', () => {
    const KNOWN = ['method', 'input-install', 'input-declare', 'input-rollback', 'input-action', 'owner-proof', 'owner-delegate', 'owner-delegate-scope',
      'owner-auth-unavailable', 'on-behalf-of', 'not-installed', 'busy', 'tarball', 'fetch', 'deps-changed', 'no-backup', 'restart-unavailable', 'restart-unreachable', 'failed']
    const safe = (next: unknown) => { expect(typeof next).toBe('string'); expect(String(next).length).toBeGreaterThan(10); expect(String(next)).not.toMatch(/dshod_|\/Users\/|C:\\|SECRET/i) }
    it('the mapper gives a distinct step for every code it names, and a safe fallback', () => {
      const fallback = nodeOpsRefusalNext('some-future-code')
      const seen = new Set<string>()
      for (const code of KNOWN) { const next = nodeOpsRefusalNext(code); safe(next); expect(next, code).not.toBe(fallback); seen.add(next) }
      expect(seen.size).toBe(KNOWN.length)
      // Restarted by hand without it, the next restart from outside would be refused once more.
      expect(nodeOpsRefusalNext('restart-unavailable')).toMatch(/^install .*, or switch on the one that is there, then restart /)
    })
    it('a method other than GET or POST is refused with a code and a next step', async () => {
      const { call } = mount()
      expect(await call('PUT')).toMatchObject({ status: 405, body: { ok: false, code: 'method', next: nodeOpsRefusalNext('method') } })
    })
    it('a POST without the browser owner or a delegate carries the owner-proof step', async () => {
      const { call } = mount()
      const out = await call('POST', { action: 'restart' })
      expect(out.status).toBe(401)
      expect(out.body).toMatchObject({ ok: false, code: 'owner-proof', next: nodeOpsRefusalNext('owner-proof') })
    })
    it('each malformed input says what to send instead', async () => {
      const { call } = mount()
      const h = { [OWNER_DELEGATE_HEADER]: delegate() }
      const tgz = tarball(pkg('1.1.0'))
      for (const [body, key] of [
        [{ action: 'install', tgz: tgz.toString('base64'), sha256: 'nothex' }, 'input-install'],
        [{ action: 'install', sha256: sha(tgz) }, 'input-install'],
        [{ action: 'install', release: '../1.1.0', sha256: sha(tgz) }, 'input-install'],
        [{ action: 'install', release: '1.1.0', tgz: tgz.toString('base64'), sha256: sha(tgz) }, 'input-install'],
        [{ action: 'install', release: 'the last one', tgz: tgz.toString('base64'), sha256: sha(tgz) }, 'input-install'],
        [{ action: 'install', release: 7, sha256: sha(tgz) }, 'input-install'],
        [{ action: 'install', release: '1.1.0', tgz: 7, sha256: sha(tgz) }, 'input-install'],
        [{ action: 'install', tgz: tgz.toString('base64'), sha256: sha(tgz), declare: 'git' }, 'input-declare'],
        [{ action: 'rollback', id: 7 }, 'input-rollback'],
        [{ action: 'reboot' }, 'input-action'],
      ] as const) {
        const out = await call('POST', body as never, h)
        expect(out, key).toMatchObject({ status: 400, body: { ok: false, code: 'input', next: nodeOpsRefusalNext(key) } })
      }
      expect(version()).toBe('1.0.0')
    })
    it('an operation the node refuses, and a restart that cannot run, carry their next steps; a success carries none', async () => {
      const { call } = mount(vi.fn(async () => ({ ok: false, status: 404, code: 'restart-unavailable', error: 'no plugin' })))
      const h = { [OWNER_DELEGATE_HEADER]: delegate() }
      expect(await call('POST', { action: 'rollback', id: 'no-such' }, h)).toMatchObject({ status: 200, body: { ok: false, code: 'no-backup', next: nodeOpsRefusalNext('no-backup') } })
      const tgz = tarball(pkg('1.1.0'))
      const installed = await call('POST', { action: 'install', tgz: tgz.toString('base64'), sha256: sha(tgz), restart: true }, h)
      expect(installed.body).toMatchObject({ ok: true, restart: { ok: false, code: 'restart-unavailable', next: nodeOpsRefusalNext('restart-unavailable') } })
      expect(installed.body.next).toBeUndefined()
      expect(await call('POST', { action: 'restart' }, h)).toMatchObject({ status: 200, body: { ok: false, code: 'restart-unavailable', next: nodeOpsRefusalNext('restart-unavailable') } })
    })
    it('a successful install without restart, and a successful restart, carry no next step', async () => {
      const { call } = mount()
      const h = { [OWNER_DELEGATE_HEADER]: delegate() }
      const tgz = tarball(pkg('1.1.0'))
      const installed = await call('POST', { action: 'install', tgz: tgz.toString('base64'), sha256: sha(tgz) }, h)
      expect(installed.body).toMatchObject({ ok: true, to: '1.1.0' })
      expect(installed.body.next).toBeUndefined()
      const restarted = await call('POST', { action: 'restart' }, h)
      expect(restarted.body).toMatchObject({ ok: true })
      expect(restarted.body.next).toBeUndefined()
    })
    it('an unexpected failure answers 500 with the failed step', async () => {
      const { call } = mount(vi.fn(async () => { throw new Error('boom') }))
      const out = await call('POST', { action: 'restart' }, { [OWNER_DELEGATE_HEADER]: delegate() })
      expect(out).toMatchObject({ status: 500, body: { ok: false, code: 'failed', next: nodeOpsRefusalNext('failed') } })
    })
  })

  it('GET answers the status with the control key alone', async () => {
    const { call } = mount()
    expect(await call('GET')).toMatchObject({ status: 200, body: { ok: true, version: '1.0.0', installed: true } })
  })

  it('a POST without the browser owner or a delegate is refused and changes nothing', async () => {
    const { call, restart } = mount()
    const tgz = tarball(pkg('1.1.0'))
    const out = await call('POST', { action: 'install', tgz: tgz.toString('base64'), sha256: sha(tgz), restart: true })
    expect(out.status).toBe(401)
    expect(version()).toBe('1.0.0')
    expect(restart).not.toHaveBeenCalled()
  })

  it('a delegate installs and restarts in one call; the restart is logged', async () => {
    const { call, restart } = mount()
    const token = delegate()
    const tgz = tarball(pkg('1.1.0'))
    const out = await call('POST', { action: 'install', tgz: tgz.toString('base64'), sha256: sha(tgz), restart: true }, { [OWNER_DELEGATE_HEADER]: token })
    expect(out).toMatchObject({ status: 200, body: { ok: true, to: '1.1.0', restart: { ok: true, status: 202 } } })
    expect(restart).toHaveBeenCalledWith(3080)
    const log = readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(log.map(l => l.op)).toEqual(['install', 'restart'])
  })

  describe('the package of a release, which the node fetches', () => {
    afterEach(() => { vi.unstubAllGlobals() })
    it('is installed like one that was sent, when it is the one the caller knows', async () => {
      const { call, restart } = mount(), h = { [OWNER_DELEGATE_HEADER]: delegate() }, tgz = tarball(pkg('1.1.0-rc.1'))
      writeFileSync(join(base, 'profile', 'package.json'), JSON.stringify({ dependencies: { [OWN_PACKAGE]: '1.0.0' } }))
      const asked = vi.fn(async (_url: string, _init: { signal: AbortSignal }) => new Response(new Uint8Array(tgz))), limit = vi.spyOn(AbortSignal, 'timeout'); vi.stubGlobal('fetch', asked)
      expect(await call('POST', { action: 'install', release: '1.1.0-rc.1', sha256: 'b'.repeat(64), restart: true }, h)).toMatchObject({ status: 200, body: { ok: false, code: 'sha256' } })
      expect(version()).toBe('1.0.0'); expect(restart).not.toHaveBeenCalled()
      expect(await call('POST', { action: 'install', release: '1.1.0-rc.1', sha256: sha(tgz), restart: true, declare: 'npm' }, h)).toMatchObject({ status: 200, body: { ok: true, from: '1.0.0', to: '1.1.0-rc.1', declaration: { updated: true, spec: '1.1.0-rc.1' }, restart: { ok: true } } })
      expect(version()).toBe('1.1.0-rc.1'); expect(restart).toHaveBeenCalledTimes(1)
      const from = 'https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/download/v1.1.0-rc.1/nelsonlongxiang-dsh-open-a2a-net-1.1.0-rc.1.tgz'
      expect(asked.mock.calls).toEqual([[from, { signal: limit.mock.results[0]!.value }], [from, { signal: limit.mock.results[1]!.value }]])
      // Whoever asked waits five minutes for the answer.
      expect(limit.mock.calls.map(([ms]) => ms < 300_000)).toEqual([true, true]); limit.mockRestore()
    })
    it('keeps every other operation out from the moment it is fetched', async () => {
      const { call } = mount(), h = { [OWNER_DELEGATE_HEADER]: delegate() }, tgz = tarball(pkg('1.1.0')), other = tarball(pkg('1.2.0')), busy = { body: { ok: false, code: 'busy', next: nodeOpsRefusalNext('busy') } }; let come = (): void => {}
      const asked = vi.fn(async () => { await new Promise<void>(open => { come = open }); return new Response(new Uint8Array(tgz)) }); vi.stubGlobal('fetch', asked)
      const first = call('POST', { action: 'install', release: '1.1.0', sha256: sha(tgz) }, h); await vi.waitFor(() => { expect(asked).toHaveBeenCalledTimes(1) })
      for (const other_ of [{ action: 'install', release: '1.1.0', sha256: sha(tgz) }, { action: 'install', tgz: other.toString('base64'), sha256: sha(other) }, { action: 'rollback' }]) expect(await call('POST', other_, h), other_.action).toMatchObject(busy)
      expect((await call('GET')).body).toMatchObject({ busy: true, version: '1.0.0' }); come(); expect(await first).toMatchObject({ body: { ok: true, to: '1.1.0' } }); expect(asked).toHaveBeenCalledTimes(1)
      // It is over, also when nothing came.
      asked.mockRejectedValueOnce(new Error('cut off')); expect(await call('POST', { action: 'install', release: '1.2.0', sha256: sha(other) }, h)).toMatchObject({ body: { code: 'fetch' } }); expect((await call('GET')).body).toMatchObject({ busy: false })
      expect(await call('POST', { action: 'install', tgz: other.toString('base64'), sha256: sha(other) }, h)).toMatchObject({ body: { ok: true, from: '1.1.0', to: '1.2.0' } })
    })
    it('is held against the dependencies it runs with, unless the caller says otherwise', async () => {
      const { call } = mount(), h = { [OWNER_DELEGATE_HEADER]: delegate() }, tgz = tarball(pkg('1.1.0', { left: '^2.0.0' })); vi.stubGlobal('fetch', async () => new Response(new Uint8Array(tgz)))
      const install = async (more = {}): Promise<unknown> => (await call('POST', { action: 'install', release: '1.1.0', sha256: sha(tgz), ...more }, h)).body
      expect(await install()).toMatchObject({ ok: false, code: 'deps-changed' }); expect(await install({ forceDeps: true })).toMatchObject({ ok: true, to: '1.1.0' })
    })
    it('changes nothing when it cannot be had, and says why, in its log too', async () => {
      const { call, restart } = mount(), h = { [OWNER_DELEGATE_HEADER]: delegate() }, asked = vi.fn(); vi.stubGlobal('fetch', asked)
      asked.mockResolvedValueOnce(new Response('Not Found', { status: 404 })).mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })).mockRejectedValueOnce(new Error('it took too long'))
      for (const why of ['HTTP 404', 'ENOTFOUND', 'it took too long']) {
        const error = `release 1.1.0 could not be fetched from github.com: ${why}`
        expect(await call('POST', { action: 'install', release: '1.1.0', sha256: 'b'.repeat(64), restart: true }, h)).toStrictEqual({ status: 200, body: { ok: false, code: 'fetch', error, next: nodeOpsRefusalNext('fetch') } })
        expect(JSON.parse(readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').at(-1)!)).toMatchObject({ op: 'install', who: 'delegate', ok: false, code: 'fetch', error })
      }
      expect(version()).toBe('1.0.0'); expect(restart).not.toHaveBeenCalled()
    })
  })

  // DSH up to 0.2.2 asks nobody; from 0.3.0 on nobody comes to a plugin's route without a decision, nor to one that wants a login without a peer.
  it.each([['0.2.2', false], ['0.3.0', true]])('the restart comes to the route of the restart plugin, and nothing else does with it: DSH %s', async (_, asks) => {
    const ctx = new Context(), owner = { id: 'owner' }, came: unknown[] = []
    ctx.provide('connection', { browserPeer: owner, admit: () => ({ rejection: 401 }) } as never)
    const on = ctx.on.bind(ctx) as (name: string, decide: () => unknown) => void, bail = ctx.bail.bind(ctx) as (name: string, request: unknown, policy: string) => { kind: string; status?: number; peer?: unknown } | undefined
    on('webserver/authorize', () => ({ kind: 'deny', status: 401 }))
    const web = createServer((req, res) => {
      const decided = asks ? bail('webserver/authorize', { headers: req.headers }, 'required') ?? { kind: 'deny', status: 503 } : { kind: 'allow', peer: owner }
      const refused = decided.kind === 'deny' ? decided.status! : decided.peer === undefined ? 503 : undefined
      if (refused !== undefined) { res.writeHead(refused).end('unauthorized'); return }
      came.push([req.method, req.url, req.headers.origin === `http://127.0.0.1:${String(port)}`, decided.peer === owner])
      // While it is on its way somebody else asks as well.
      void (asks ? fetch(req.headers.origin!, { method: 'POST' }).then(other => { came.push(other.status) }) : Promise.resolve()).then(() => { res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"ok":true,"mode":"helper"}') })
      headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith('x-')) as [string, string][])
    })
    let headers: Record<string, string> = {}
    web.listen(0, '127.0.0.1'); await once(web, 'listening'); onTestFinished(() => { web.closeAllConnections(); web.close() })
    const { port } = web.address() as AddressInfo, { call } = mount(undefined, { ctx, port, restart: undefined })
    expect(await call('POST', { action: 'restart' }, { [OWNER_DELEGATE_HEADER]: delegate() })).toEqual({ status: 200, body: { ok: true, status: 202, mode: 'helper' } })
    expect(came).toEqual([['POST', '/dsh-simple-restart/api/restart', true, true], ...(asks ? [401] : [])])
    // What let it in is of no use afterwards.
    if (asks) expect((await fetch(`http://127.0.0.1:${String(port)}/`, { method: 'POST', headers })).status).toBe(401)
  })

  it('a failed install never restarts', async () => {
    const { call, restart } = mount()
    const token = delegate()
    const tgz = tarball(pkg('1.1.0'))
    const out = await call('POST', { action: 'install', tgz: tgz.toString('base64'), sha256: 'b'.repeat(64), restart: true }, { [OWNER_DELEGATE_HEADER]: token })
    expect(out.body).toMatchObject({ ok: false, code: 'sha256' })
    expect(restart).not.toHaveBeenCalled()
  })
})
