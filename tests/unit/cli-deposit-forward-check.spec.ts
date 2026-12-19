// @vitest-environment node
/**
 * #57 S1: unit tests for signed `cli-deposit` `forward-check` verification and admin face boundaries.
 */
import { describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  ADMISSION_QUERY_WINDOW_MS,
  CliDepositStore,
  cliDepositActionPayload,
  cliDepositPublicKey,
  forwardCheckQueryPayload,
  verifyForwardCheckQuery,
} from '../../src/cli-deposit.ts'
import { registerAdminFaces } from '../../src/faces/admin.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { signCard } from '../../src/card.ts'
import type { ForwardPreflightResult } from '../../src/direct-forward.ts'

const HANDLE_A = 'fwd-cli-a/0123456789abcdef'
const HANDLE_B = 'fwd-cli-b/fedcba9876543210'

function makeIdentity(handle: string, key = generateKeyPairSync('ed25519').privateKey) {
  const name = handle.split('/')[0]!
  const cardJson = JSON.stringify(signCard({
    name,
    session: `cli-${name}`,
    team: handle,
    capabilities: { route: true, async: true },
    expiresAt: Date.now() + 3_600_000,
  }, key))
  return { handle, key, cardJson }
}

function signForwardCheck(key: KeyObject, handle: string, team: string, ts: number, audience?: string): string {
  return sign(null, Buffer.from(forwardCheckQueryPayload(handle, team, ts, audience)), key).toString('base64')
}

function mountAdmin(
  cliDeposits: CliDepositStore,
  forwardPreflight?: (req: unknown, handle: string, team: string, audience?: string) => Promise<ForwardPreflightResult>,
) {
  type Handler = (req: unknown, res: unknown) => void
  const routes = new Map<string, Handler>()
  const layoutStore = new LayoutStore(join(mkdtempSync(join(tmpdir(), 'cli-fwdchk-admin-')), 'canvas-layout.json'))
  registerAdminFaces({ register: (row: { path: string; handler: Handler }) => { routes.set(row.path, row.handler); return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => undefined, on: () => () => {} },
    config: { team: 'zone' },
    logger: { info: () => {}, warn: () => {} },
    home: mkdtempSync(join(tmpdir(), 'cli-fwdchk-home-')),
    controlRoute: (fn: Handler) => fn,
    readJsonBody: (req: { body?: unknown }, _res: unknown, use: (body: unknown) => void) => { use(req.body ?? {}) },
    liveRoots: new Map(),
    sessionNodes: new Map(),
    joinedSessions: { has: () => false, add: () => {}, remove: () => {} },
    canvasStore: { onChange: () => () => {}, hasTeam: () => false, clearCliHomeForLocal: () => false },
    peerStore: { list: () => ['http://10.0.0.2:13080'] },
    cardCache: new Map(),
    layoutStore,
    teamAuditRing: [],
    revokeCanvasMember: () => true,
    cliDeposits,
    ...(forwardPreflight !== undefined ? { forwardPreflight } : {}),
  } as never)
  return (body: Record<string, unknown>) => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    let status = 0
    routes.get('/__dsh_a2a/cli-deposit')!({ method: 'POST', url: '/__dsh_a2a/cli-deposit', headers: {}, body }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
    })
  })
}

describe('#57 S1 cli-deposit forward-check signature and admin face', () => {
  it('verifyForwardCheckQuery enforces key ownership, domain separation, team/audience binding, and timestamp window', () => {
    const now = Date.now()
    const store = new CliDepositStore(join(mkdtempSync(join(tmpdir(), 'cli-fwdchk-store-')), 'deposits.json'), { now: () => now })
    const a = makeIdentity(HANDLE_A)
    const b = makeIdentity(HANDLE_B)
    expect(store.deposit(a.cardJson).ok).toBe(true)
    expect(store.deposit(b.cardJson).ok).toBe(true)

    const keyA = cliDepositPublicKey(store, HANDLE_A)
    expect(keyA).toBeDefined()

    const sigPlain = signForwardCheck(a.key, HANDLE_A, 'beta/canvas/ops', now)
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: sigPlain }, now)).toBe(true)

    const sigAud = signForwardCheck(a.key, HANDLE_A, 'beta/canvas/ops', now, 'http://127.0.0.1:13080')
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: sigAud, audience: 'http://127.0.0.1:13080' }, now)).toBe(true)
    // Audience tampering or stripping fails.
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: sigAud, audience: 'http://127.0.0.1:13081' }, now)).toBe(false)
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: sigAud }, now)).toBe(false)
    // Team tampering fails.
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/other', ts: now, sig: sigPlain }, now)).toBe(false)
    // Cross-handle spoofing fails.
    const sigByB = signForwardCheck(b.key, HANDLE_A, 'beta/canvas/ops', now)
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: sigByB }, now)).toBe(false)
    // Cross-action signature reuse (inbox payload) fails.
    const inboxSig = sign(null, Buffer.from(cliDepositActionPayload('inbox', HANDLE_A, now)), a.key).toString('base64')
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: inboxSig }, now)).toBe(false)
    // Expired or far-future timestamp fails.
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now - ADMISSION_QUERY_WINDOW_MS - 1, sig: signForwardCheck(a.key, HANDLE_A, 'beta/canvas/ops', now - ADMISSION_QUERY_WINDOW_MS - 1) }, now)).toBe(false)
    expect(verifyForwardCheckQuery(keyA, { handle: HANDLE_A, team: 'beta/canvas/ops', ts: now + ADMISSION_QUERY_WINDOW_MS + 1, sig: signForwardCheck(a.key, HANDLE_A, 'beta/canvas/ops', now + ADMISSION_QUERY_WINDOW_MS + 1) }, now)).toBe(false)
  })

  it('refuses missing sig, bad sig, expired ts, spoofed handle with 403 and invalid team with 400 without running preflight', async () => {
    const now = Date.now()
    const store = new CliDepositStore(join(mkdtempSync(join(tmpdir(), 'cli-fwdchk-403-')), 'deposits.json'), { now: () => now })
    const a = makeIdentity(HANDLE_A)
    const b = makeIdentity(HANDLE_B)
    expect(store.deposit(a.cardJson).ok).toBe(true)
    expect(store.deposit(b.cardJson).ok).toBe(true)

    const preflight = vi.fn(async (_req, handle: string, team: string): Promise<ForwardPreflightResult> => ({
      ok: true,
      handle,
      team,
      localMatch: false,
      willForward: true,
      checks: [{ id: 'candidate', ok: true }],
    }))
    const call = mountAdmin(store, preflight)

    // Missing signature -> 403
    const missingSig = await call({ action: 'forward-check', handle: HANDLE_A, team: 'beta/canvas/ops' })
    expect(missingSig.status).toBe(403)
    expect(missingSig.body).toMatchObject({ ok: false, code: 'cli-signature-required' })

    // Bad signature -> 403
    const badSig = await call({ action: 'forward-check', handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: 'invalid' })
    expect(badSig.status).toBe(403)
    expect(badSig.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })

    // Spoofing HANDLE_A with HANDLE_B's key -> 403
    const spoofed = await call({ action: 'forward-check', handle: HANDLE_A, team: 'beta/canvas/ops', ts: now, sig: signForwardCheck(b.key, HANDLE_A, 'beta/canvas/ops', now) })
    expect(spoofed.status).toBe(403)
    expect(spoofed.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })

    // Expired ts -> 403
    const staleTs = now - ADMISSION_QUERY_WINDOW_MS - 10_000
    const stale = await call({ action: 'forward-check', handle: HANDLE_A, team: 'beta/canvas/ops', ts: staleTs, sig: signForwardCheck(a.key, HANDLE_A, 'beta/canvas/ops', staleTs) })
    expect(stale.status).toBe(403)
    expect(stale.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })

    // Bad team input -> 400
    const emptyTeam = await call({ action: 'forward-check', handle: HANDLE_A, team: '   ', ts: now, sig: signForwardCheck(a.key, HANDLE_A, '', now) })
    expect(emptyTeam.status).toBe(400)
    expect(emptyTeam.body).toMatchObject({ ok: false, code: 'cli-forward-check-input' })

    expect(preflight).not.toHaveBeenCalled()

    // Valid signed query -> 200 with checked: true and zero peer list leakage.
    const valid = await call({
      action: 'forward-check',
      handle: HANDLE_A,
      team: 'beta/canvas/ops',
      ts: now,
      audience: 'http://127.0.0.1:13080',
      sig: signForwardCheck(a.key, HANDLE_A, 'beta/canvas/ops', now, 'http://127.0.0.1:13080'),
    })
    expect(valid.status).toBe(200)
    expect(valid.body).toMatchObject({ checked: true, ok: true, handle: HANDLE_A, team: 'beta/canvas/ops', willForward: true })
    expect(JSON.stringify(valid.body)).not.toContain('10.0.0.2')
    expect(preflight).toHaveBeenCalledTimes(1)
  })

  it('pins cli/a2a.mjs forward-check signed payload shape to forwardCheckQueryPayload', () => {
    const cli = readFileSync(join(process.cwd(), 'cli/a2a.mjs'), 'utf8')
    expect(cli).toContain("['a2a-forward-check', id.handle, team, ts]")
    expect(cli).toContain("['a2a-forward-check/2', id.handle, team, ts, audience]")
  })

  it('mixed-version old host returning default cli-deposit deposits never leaks other CLI deposits in --json or text mode', async () => {
    const leakedHandle = 'victim-cli/deadbeefcafebabe'
    const leakedName = 'victim-cli-secret-name'
    const leakedPublishedAt = 1797500000123
    const leakedExpiresAt = 1797672800456
    const oldHostPayload = {
      ok: true,
      deposits: [
        {
          handle: leakedHandle,
          name: leakedName,
          publishedAt: leakedPublishedAt,
          expiresAt: leakedExpiresAt,
          cardUrl: '/.well-known/agent-card.json',
        },
      ],
    }
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const body = JSON.stringify(oldHostPayload)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
        res.end(body)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const hostUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`

    const cliHome = mkdtempSync(join(tmpdir(), 'cli-fwdchk-oldhost-'))
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(join(cliHome, 'cli.json'), JSON.stringify({
      name: 'caller-cli',
      uuid: '0123456789abcdef',
      handle: 'caller-cli/0123456789abcdef',
      home: hostUrl,
      privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    }), { mode: 0o600 })

    const cliPath = join(process.cwd(), 'cli/a2a.mjs')
    const runCli = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        env: { PATH: process.env.PATH ?? '', HOME: cliHome, A2A_CLI_HOME: cliHome, A2A_HOME: hostUrl },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('close', code => resolve({ code: code ?? -1, stdout, stderr }))
    })

    try {
      const forbidden = ['deposits', leakedHandle, leakedName, String(leakedPublishedAt), String(leakedExpiresAt)]

      const jsonOut = await runCli(['route', '--check', 'beta/canvas/ops', '--json'])
      expect(jsonOut.code).toBe(1)
      expect(jsonOut.stderr).toBe('')
      const parsed = JSON.parse(jsonOut.stdout) as Record<string, unknown>
      expect(Object.keys(parsed).sort()).toEqual(['checked', 'code', 'error', 'next', 'ok'])
      expect(parsed).toMatchObject({ ok: false, checked: false, code: 'forward-check-unsupported' })
      for (const token of forbidden) {
        expect(jsonOut.stdout).not.toContain(token)
        expect(jsonOut.stderr).not.toContain(token)
      }

      const textOut = await runCli(['route', '--check', 'beta/canvas/ops'])
      expect(textOut.code).toBe(1)
      expect(textOut.stdout).toBe('')
      expect(textOut.stderr).toContain('did not return a forward-check report (HTTP 200)')
      expect(textOut.stderr).toContain('Upgrade the home host')
      for (const token of forbidden) {
        expect(textOut.stdout).not.toContain(token)
        expect(textOut.stderr).not.toContain(token)
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
