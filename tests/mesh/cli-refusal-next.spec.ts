// @vitest-environment node
/**
 * #282 S1: CLI host-refusal output prints the host's one actionable `next` step on its own
 * `[<verb>] next: …` line across user, node, superagent, publish, doctor, ticket, inbox, and file commands,
 * while staying silent when `next` is absent and keeping `--json` raw.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cliEnv } from './harness.ts'

const CLI = resolve('cli/a2a.mjs')

let server: Server
let baseUrl = ''
let cliHome = ''
let replyFor: (method: string, url: string) => { status: number; body: Record<string, unknown> } = () => ({ status: 200, body: { ok: true } })

function runCli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise(resolveRun => {
    execFile(process.execPath, [CLI, ...args, '--home', baseUrl], {
      env: { ...cliEnv(cliHome), A2A_KEY: 'fixture-control-key' },
    }, (error, out, err) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1
      resolveRun({ code, out, err })
    })
  })
}

beforeAll(async () => {
  cliHome = mkdtempSync(join(tmpdir(), 'cli-282-next-'))
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const out = replyFor(req.method ?? 'GET', req.url ?? '/')
      const payload = JSON.stringify(out.body)
      res.writeHead(out.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  baseUrl = `http://127.0.0.1:${String(addr.port)}`

  const { privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(cliHome, 'cli.json'), JSON.stringify({
    name: 'tester',
    uuid: '0123456789abcdef',
    handle: 'tester/0123456789abcdef',
    home: baseUrl,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }), { mode: 0o600 })
  writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({
    homes: { [baseUrl]: { token: 'dshod_fixture_delegate_token_12345', key: 'fixture-control-key' } },
  }), { mode: 0o600 })
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
})

beforeEach(() => {
  replyFor = () => ({ status: 200, body: { ok: true } })
})

describe('#282 S1 CLI prints host refusal next step consistently across commands', () => {
  it('user commands print `[user] next: …` on refusal, omit it when absent, and keep `--json` raw', async () => {
    replyFor = () => ({
      status: 416,
      body: { ok: false, code: 'window-exceeded', error: 'outside trailing window', next: 'omit before to read the newest page' },
    })
    const text = await runCli('user', 'session', 'read', 'session-0123456789abcdef', '--before', '0')
    expect(text.code).toBe(1)
    expect(text.err).toContain('[user] outside trailing window')
    expect(text.err).toContain('\n[user] next: omit before to read the newest page')

    const json = await runCli('user', 'session', 'read', 'session-0123456789abcdef', '--before', '0', '--json')
    expect(json.code).toBe(1)
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, code: 'window-exceeded', next: 'omit before to read the newest page' })
    expect(json.err).not.toContain('[user] next:')

    replyFor = () => ({ status: 404, body: { ok: false, code: 'no-log', error: 'no log artifact', next: '   ' } })
    const blankNext = await runCli('user', 'session', 'read', 'session-0123456789abcdef')
    expect(blankNext.code).toBe(1)
    expect(blankNext.err).toContain('[user] no log artifact')
    expect(blankNext.err).not.toContain('next:')
  })

  it('user pair and user node refusals print their next step', async () => {
    replyFor = () => ({ status: 429, body: { ok: false, code: 'rate-limited', error: 'too many pending pairs', next: 'wait for a pending pairing to finish before starting another' } })
    const pair = await runCli('user', 'pair', '--name', 'ops')
    expect(pair.code).toBe(1)
    expect(pair.err).toContain('\n[user] next: wait for a pending pairing to finish before starting another')

    replyFor = (method) => method === 'GET'
      ? { status: 200, body: { ok: true, pid: 123, version: '0.8.10' } }
      : { status: 409, body: { ok: false, code: 'busy', error: 'tasks in flight', next: 'wait for active tasks to settle before restarting' } }
    const restart = await runCli('user', 'node', 'restart')
    expect(restart.code).toBe(1)
    expect(restart.err).toContain('[node] restart refused: tasks in flight')
    expect(restart.err).toContain('\n[node] next: wait for active tasks to settle before restarting')
  })

  it('superagent, publish, doctor, ticket, inbox, and file refusals print `[<verb>] next: …`', async () => {
    replyFor = () => ({ status: 409, body: { ok: false, code: 'source-off', error: 'workbench source disabled', next: 'enable the workbench source in team settings and retry' } })
    const sa = await runCli('superagent', 'request', 'hello')
    expect(sa.code).toBe(1)
    expect(sa.err).toContain('\n[superagent] next: enable the workbench source in team settings and retry')

    replyFor = () => ({ status: 400, body: { ok: false, code: 'bad-card', error: 'card signature invalid', next: 'check card state and publish again' } })
    const pub = await runCli('publish')
    expect(pub.code).toBe(1)
    expect(pub.err).toContain('\n[publish] next: check card state and publish again')

    replyFor = () => ({ status: 400, body: { ok: false, code: 'unknown-peer', error: 'peer is not tracked', next: 'pass --peer with one of the URLs listed by a2a probe' } })
    const doc = await runCli('doctor', '--peer', 'http://unknown.example')
    expect(doc.code).toBe(1)
    expect(doc.err).toContain('\n[doctor] next: pass --peer with one of the URLs listed by a2a probe')

    replyFor = () => ({ status: 403, body: { ok: false, code: 'not-member', error: 'seat not in team', next: 'have the team owner add this seat handle to the canvas' } })
    const tkt = await runCli('ticket', 'read')
    expect(tkt.code).toBe(1)
    expect(tkt.err).toContain('\n[ticket] next: have the team owner add this seat handle to the canvas')

    replyFor = () => ({ status: 404, body: { ok: false, code: 'no-deposit', error: 'handle not published', next: 'run a2a publish first' } })
    const inbox = await runCli('inbox')
    expect(inbox.code).toBe(1)
    expect(inbox.err).toContain('\n[inbox] next: run a2a publish first')

    replyFor = () => ({ status: 403, body: { ok: false, code: 'untrusted-origin', error: 'claim rejected', next: 'check A2A_HOME matches the host origin' } })
    const grants = await runCli('file', 'grants')
    expect(grants.code).toBe(1)
    expect(grants.err).toContain('\n[file grants] next: check A2A_HOME matches the host origin')

    const sha = 'a'.repeat(64)
    const ref = `[A2A file] v1 sha256=${sha} size=12 name=note.txt from=${baseUrl}`
    const fetched = await runCli('file', 'fetch', ref)
    expect(fetched.code).toBe(1)
    expect(fetched.err).toContain('\n[file fetch] next: check A2A_HOME matches the host origin')
  })

  it('doctor --json prints structured refusal JSON on stdout without stderr next line, and distinguishes structured 403 from legacy key fallback', async () => {
    replyFor = () => ({ status: 400, body: { ok: false, code: 'peer-unknown', error: 'peer is not tracked', next: 'pass --peer with one of this host peers' } })
    const docJson400 = await runCli('doctor', '--peer', 'http://unknown.example', '--json')
    expect(docJson400.code).toBe(1)
    expect(JSON.parse(docJson400.out)).toMatchObject({ ok: false, code: 'peer-unknown', error: 'peer is not tracked', next: 'pass --peer with one of this host peers' })
    expect(docJson400.err).not.toContain('next:')
    expect(docJson400.err.trim()).toBe('')

    // Structured 403 carrying `next`: text mode preserves the host error + next step; --json returns raw JSON.
    replyFor = () => ({ status: 403, body: { ok: false, code: 'untrusted-origin', error: 'origin not permitted', next: 'call from loopback or configure an apiKey' } })
    const doc403Text = await runCli('doctor')
    expect(doc403Text.code).toBe(1)
    expect(doc403Text.err).toContain('[doctor]')
    expect(doc403Text.err).toContain('origin not permitted')
    expect(doc403Text.err).toContain('\n[doctor] next: call from loopback or configure an apiKey')

    const doc403Json = await runCli('doctor', '--json')
    expect(doc403Json.code).toBe(1)
    expect(JSON.parse(doc403Json.out)).toMatchObject({ ok: false, code: 'untrusted-origin', next: 'call from loopback or configure an apiKey' })
    expect(doc403Json.err).not.toContain('next:')

    // Legacy 403 without `next`: falls back to the CLI's keyHint in text mode.
    replyFor = () => ({ status: 403, body: { error: 'forbidden' } })
    const docLegacy403 = await runCli('doctor')
    expect(docLegacy403.code).toBe(1)
    expect(docLegacy403.err).toContain('the key was refused')
    expect(docLegacy403.err).not.toContain('[doctor] next:')
  })

  it('superagent 401/403 prints structured refusal + next step, preserves --json stdout, and falls back to keyHint on legacy hosts', async () => {
    replyFor = () => ({ status: 401, body: { ok: false, code: 'unauthorized', error: 'missing api key', next: 'send X-API-Key or sign in from browser' } })
    const req401Text = await runCli('superagent', 'request', 'hello')
    expect(req401Text.code).toBe(1)
    expect(req401Text.err).toContain('missing api key')
    expect(req401Text.err).toContain('\n[superagent] next: send X-API-Key or sign in from browser')

    const req401Json = await runCli('superagent', 'request', 'hello', '--json')
    expect(req401Json.code).toBe(1)
    expect(JSON.parse(req401Json.out)).toMatchObject({ ok: false, code: 'unauthorized', next: 'send X-API-Key or sign in from browser' })
    expect(req401Json.err).not.toContain('next:')

    replyFor = () => ({ status: 403, body: { ok: false, code: 'owner-delegate-scope', error: 'delegate scope insufficient', next: 'use a delegate covering superagent actions' } })
    const state403Text = await runCli('superagent', 'state')
    expect(state403Text.code).toBe(1)
    expect(state403Text.err).toContain('delegate scope insufficient')
    expect(state403Text.err).toContain('\n[superagent] next: use a delegate covering superagent actions')

    const state403Json = await runCli('superagent', 'state', '--json')
    expect(state403Json.code).toBe(1)
    expect(JSON.parse(state403Json.out)).toMatchObject({ ok: false, code: 'owner-delegate-scope', next: 'use a delegate covering superagent actions' })
    expect(state403Json.err).not.toContain('next:')

    const reeval403Text = await runCli('superagent', 'reevaluate', 'trig-1')
    expect(reeval403Text.code).toBe(1)
    expect(reeval403Text.err).toContain('\n[superagent] next: use a delegate covering superagent actions')

    // Legacy unstructured 401/403 (no `next`): keeps the legacy keyHint fallback.
    replyFor = () => ({ status: 401, body: { error: 'unauthorized' } })
    const legacy401 = await runCli('superagent', 'state')
    expect(legacy401.code).toBe(1)
    expect(legacy401.err).toContain('the key was refused')
    expect(legacy401.err).not.toContain('[superagent] next:')
  })
})
