// @vitest-environment node
/**
 * #64 S-a: the external-node example signs the audience-bound envelope. Its signer matches the host's byte for byte, the
 * example runs against its mock peer and against a real host whose unbound window is closed, and the old form alone is
 * refused there as `unbound-closed`.
 */
import { spawn } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain ESM module of the example, no declarations
import { originClaimHeaders } from '../../examples/external-node/origin-claim.mjs'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { bootNode } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const sign = originClaimHeaders as (node: object, target: object, options?: object) => Record<string, string>

/** The example in a directory of its own, resolving the package to this checkout (its built lib). */
function installed(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gh64-example-'))
  cpSync(join(process.cwd(), 'examples/external-node'), dir, { recursive: true, filter: source => !source.includes('node_modules') })
  mkdirSync(join(dir, 'node_modules/@nelsonlongxiang'), { recursive: true })
  symlinkSync(process.cwd(), join(dir, 'node_modules/@nelsonlongxiang/dsh-open-a2a-net'), 'junction')
  return dir
}

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('A2A_')))

/** `index.mjs serve`: resolves once the node says it is serving its card. */
function serve(dir: string, env: Record<string, string>): Promise<{ line: string; stop: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['index.mjs', 'serve'], { cwd: dir, env: { ...cleanEnv(), ...env }, timeout: 20_000 })
    const closed = new Promise<void>(done => { child.on('close', () => done()) })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => {
      stdout += String(d)
      const line = /^\[serve\] .*$/m.exec(stdout)?.[0]
      if (line !== undefined) resolve({ line, stop: async () => { child.kill(); await closed } })
    })
    child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject); child.on('close', code => reject(new Error(`serve ended ${String(code)}: ${stderr}`)))
  })
}

function run(dir: string, env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const clean = cleanEnv()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['index.mjs'], { cwd: dir, env: { ...clean, ...env }, timeout: 20_000 })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += String(d) }); child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

const LINES = ['[card]', '[client]', '[caps]', '[route]', '[receipt]']

describe('#64 S-a: the external-node example', () => {
  it('signs exactly what a host signs, with and without a body, and adds the old form only when asked', () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const node = { zone: 'ext-demo', baseUrl: 'http://ext.example:39999', privateKey }
    const signer = { caller: node.zone, callerUrl: node.baseUrl, privateKey, now: 1_800_000_000_000 }
    for (const target of [
      { url: 'http://peer.example:3000/.well-known/agent-card.json?discovery=1', method: 'get' },
      { url: 'https://peer.example/a2a/direct', method: 'POST', body: '{"team":"dsh","message":"héllo"}' },
    ]) {
      for (const unbound of [false, true]) {
        expect(sign(node, target, { now: signer.now, unbound }), target.url).toEqual(signOriginClaim(target, { ...signer, unbound }))
      }
      expect(sign(node, target)).not.toHaveProperty('X-A2A-Caller-Sig')
      expect(Math.abs(Number(sign(node, target)['X-A2A-Caller-Ts']) - Date.now())).toBeLessThan(60_000)
    }
  })

  it('runs against its mock peer, and keeps its caller handle when given a key file', async () => {
    const dir = installed()
    const out = await run(dir)
    expect(out.code, out.stderr).toBe(0)
    for (const line of LINES) expect(out.stdout).toContain(line)
    const keyFile = join(dir, 'kept.pem')
    const callers: string[] = []
    for (let n = 0; n < 2; n++) callers.push(/caller: (ext-demo\/[0-9a-f]{8})/.exec((await run(dir, { A2A_EXAMPLE_KEY: keyFile })).stdout)![1]!)
    expect(callers[1]).toBe(callers[0])
    expect(existsSync(keyFile)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(keyFile, 'utf8')).toContain('PRIVATE KEY')
  }, 60_000)

  it('delivers to a real host whose unbound window is closed, where the old form alone is refused', async () => {
    // Every socket binds port 0: a tiny port-0 front proxy gives `host` a stable peer URL up front while `index.mjs serve`
    // and `index.mjs` both bind port 0 (zero reservePort TOCTOU window).
    let upstream = ''
    const front = createServer(async (req, res) => {
      // The example is stopped before `host`, which may be reading its card again just then: that read gets a 503 as well.
      const got = upstream === '' ? undefined : await fetch(upstream + (req.url ?? '/'))
        .then(async r => ({ status: r.status, type: r.headers.get('content-type'), text: await r.text() })).catch(() => undefined)
      res.statusCode = got?.status ?? 503
      res.setHeader('Content-Type', got?.type ?? 'application/json')
      res.end(got?.text ?? '{}')
    })
    await new Promise<void>(resolve => front.listen(0, '127.0.0.1', () => resolve()))
    const addr = front.address()
    const example = `http://127.0.0.1:${String(typeof addr === 'object' && addr !== null ? addr.port : 0)}`
    const host = await bootNode({ name: 'H', session: 'mesh-ext-example', team: 'dsh', sessionNodes: true, originClaimWindow: false, originClaimUnboundWindow: false, peers: [example] })
    const dir = installed()
    const keyFile = join(dir, 'node-key.pem')
    const key = generateKeyPairSync('ed25519').privateKey
    writeFileSync(keyFile, key.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
    const caller = 'ext-demo/' + createHash('sha256').update(createPublicKey(key).export({ format: 'der', type: 'spki' })).digest('hex').slice(0, 8)
    const serving = await serve(dir, { A2A_EXAMPLE_KEY: keyFile, A2A_EXAMPLE_PORT: '0', A2A_PEER_URL: host.baseUrl })
    try {
      upstream = /\[serve\] card at (http:\/\/127\.0\.0\.1:\d+)/.exec(serving.line)![1]!
      expect(serving.line).toContain(caller)
      const added = await fetch(`${host.baseUrl}/__dsh_a2a/canvas`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'add-member', name: 'ops', id: caller }) })
      expect(await added.json()).toMatchObject({ ok: true })
      const out = await run(dir, { A2A_EXAMPLE_KEY: keyFile, A2A_EXAMPLE_PORT: '0', A2A_EXAMPLE_URL: example, A2A_PEER_URL: host.baseUrl, A2A_PEER_TEAM: 'dsh' })
      expect(out.code, out.stdout + out.stderr).toBe(0)
      for (const line of LINES) expect(out.stdout).toContain(line)
      expect(out.stdout).toContain('[client] peer card verified: dsh')
      expect(out.stdout).toContain('caller: ' + caller)
      expect(await fetch(`${host.baseUrl}/__dsh_a2a/state`).then(r => r.json())).toMatchObject({ unboundInbound: 0, boundMissInbound: 0, legacyInbound: 0 })

      const url = `${host.baseUrl}/a2a/direct`
      const body = JSON.stringify({ team: 'dsh', message: 'old form', caller_session: 'ext-demo', task_id: 'direct-ext-old' })
      const { privateKey } = generateKeyPairSync('ed25519')
      const all = sign({ zone: 'ext-demo', baseUrl: example, privateKey }, { url, method: 'POST', body }, { unbound: true })
      const oldOnly = Object.fromEntries(['X-A2A-Caller', 'X-A2A-Caller-Url', 'X-A2A-Caller-Ts', 'X-A2A-Caller-Sig'].map(name => [name, all[name]!]))
      const refused = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...oldOnly }, body })
      expect(JSON.stringify(await refused.json())).toContain('unbound-closed')
    } finally {
      await serving.stop()
      await new Promise<void>(resolve => front.close(() => resolve()))
      await host.dispose()
    }
  }, 60_000)
})
