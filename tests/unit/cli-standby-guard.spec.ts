import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { cliEnv } from '../mesh/harness.ts'

const CLI = resolve(__dirname, '../../cli/a2a.mjs')

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

function runCli(cliHome: string, args: string[], extraEnv: Record<string, string | undefined> = {}): Promise<CliResult> {
  return new Promise(resolvePromise => {
    const cleanExtra: Record<string, string> = {}
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) cleanExtra[k] = v
    }
    const env = cliEnv(cliHome, { A2A_RETRY_BASE_MS: '0', ...cleanExtra })
    execFile(process.execPath, [CLI, ...args], { env, timeout: 15_000 }, (error, stdout, stderr) => {
      resolvePromise({ code: typeof error?.code === 'number' ? error.code : 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

async function startMockHost(
  handler: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> } catch { /* non-json */ }
      handler(req, body, res)
    })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('expected TCP address')
  return { server, baseUrl: `http://127.0.0.1:${String(addr.port)}` }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>(resolveClose => server.close(() => resolveClose()))
}

describe('#57 S2: cross-home --task resend guard and whoami --standby patrol', () => {
  const tempDirs: string[] = []
  const servers: Server[] = []

  const makeTemp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (servers.length > 0) await closeServer(servers.pop()!)
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('allows same-home same-handle --task resend (gh#112) while recording task-origins.jsonl', async () => {
    const hits: Array<{ taskId: unknown }> = []
    const host = await startMockHost((req, body, res) => {
      if (req.url === '/a2a/direct') {
        hits.push({ taskId: body.task_id })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ delivered: true, team: body.team, task_id: body.task_id }))
        return
      }
      res.writeHead(404).end()
    })
    servers.push(host.server)

    const dirA = makeTemp('s2-same-')
    expect((await runCli(dirA, ['init', 'same-cli', '--home', host.baseUrl])).code).toBe(0)

    const taskId = 'direct-same000001'
    const first = await runCli(dirA, ['route', 'beta/canvas/ops', '--task', taskId, '--json', 'first attempt'])
    expect(first.code, first.stderr).toBe(0)
    const second = await runCli(dirA, ['route', 'beta/canvas/ops', '--task', taskId, '--json', 'same-home resend'])
    expect(second.code, second.stderr).toBe(0)
    expect(hits).toHaveLength(2)

    const origins = readFileSync(join(dirA, 'task-origins.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(origins.length).toBeGreaterThanOrEqual(2)
    expect(origins[0]).toMatchObject({ task_id: taskId, home: host.baseUrl, verb: 'route' })
    expect(origins[0]).not.toHaveProperty('message')
  })

  it('blocks cross-home --task resend before any HTTP request (rc=1 default, rc=4 with --json --exit-class)', async () => {
    const hostAHits: unknown[] = []
    const hostBHits: unknown[] = []
    const hostA = await startMockHost((req, body, res) => {
      hostAHits.push(req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ delivered: true, team: body.team, task_id: body.task_id }))
    })
    const hostB = await startMockHost((req, _body, res) => {
      hostBHits.push(req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ delivered: true }))
    })
    servers.push(hostA.server, hostB.server)

    const dirA = makeTemp('s2-home-a-')
    const dirB = makeTemp('s2-home-b-')
    expect((await runCli(dirA, ['init', 'primary-cli', '--home', hostA.baseUrl])).code).toBe(0)
    expect((await runCli(dirB, ['init', 'standby-cli', '--home', hostB.baseUrl])).code).toBe(0)

    const taskId = 'direct-xhome0001'
    expect((await runCli(dirA, ['route', 'beta/canvas/ops', '--task', taskId, 'from primary'])).code).toBe(0)
    expect(hostAHits).toHaveLength(1)

    const blockedText = await runCli(dirB, ['route', 'beta/canvas/ops', '--task', taskId, 'mistaken resend'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(blockedText.code).toBe(1)
    expect(blockedText.stderr).toContain(hostA.baseUrl)
    expect(blockedText.stderr).toContain('tasks --task ' + taskId)
    expect(hostBHits).toHaveLength(0)

    const blockedJson = await runCli(dirB, ['route', 'beta/canvas/ops', '--task', taskId, '--json', '--exit-class', 'mistaken resend'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(blockedJson.code).toBe(4)
    expect(JSON.parse(blockedJson.stdout)).toMatchObject({
      ok: false,
      delivered: false,
      code: 'cross-home-task-resend',
      class: 'gone',
      task_id: taskId,
      prior_home: hostA.baseUrl,
      current_home: hostB.baseUrl,
      next: expect.stringContaining(taskId),
    })
    expect(hostBHits).toHaveLength(0)
  })

  it('blocks same-home different-handle --task resend with zero HTTP traffic', async () => {
    let directHits = 0
    const host = await startMockHost((req, body, res) => {
      if (req.url === '/a2a/direct') directHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ delivered: true, team: body.team, task_id: body.task_id }))
    })
    servers.push(host.server)

    const dirA = makeTemp('s2-handle-a-')
    const dirB = makeTemp('s2-handle-b-')
    expect((await runCli(dirA, ['init', 'seat-one', '--home', host.baseUrl])).code).toBe(0)
    expect((await runCli(dirB, ['init', 'seat-two', '--home', host.baseUrl])).code).toBe(0)

    const taskId = 'direct-xhandle01'
    expect((await runCli(dirA, ['route', 'beta/canvas/ops', '--task', taskId, 'from seat one'])).code).toBe(0)
    expect(directHits).toBe(1)

    const blocked = await runCli(dirB, ['route', 'beta/canvas/ops', '--task', taskId, '--json', 'from seat two'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(blocked.code).toBe(1)
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      ok: false,
      code: 'cross-home-task-resend',
      class: 'gone',
      task_id: taskId,
      prior_home: host.baseUrl,
      current_home: host.baseUrl,
    })
    expect(directHits).toBe(1)
  })

  it('still blocks cross-home resend after primary 503 failure (not in sent.jsonl, only task-origins.jsonl)', async () => {
    let hostBHits = 0
    const hostA = await startMockHost((_req, _body, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'service unavailable' }))
    })
    const hostB = await startMockHost((_req, _body, res) => {
      hostBHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ delivered: true }))
    })
    servers.push(hostA.server, hostB.server)

    const dirA = makeTemp('s2-503-a-')
    const dirB = makeTemp('s2-503-b-')
    expect((await runCli(dirA, ['init', 'flaky-a', '--home', hostA.baseUrl])).code).toBe(0)
    expect((await runCli(dirB, ['init', 'standby-b', '--home', hostB.baseUrl])).code).toBe(0)

    const taskId = 'direct-503guard1'
    const failed = await runCli(dirA, ['route', 'beta/canvas/ops', '--task', taskId, 'unknown outcome'])
    expect(failed.code).toBe(1)
    expect(existsSync(join(dirA, 'sent.jsonl'))).toBe(false)
    expect(existsSync(join(dirA, 'task-origins.jsonl'))).toBe(true)

    const blocked = await runCli(dirB, ['route', 'beta/canvas/ops', '--task', taskId, '--json', 'retry on standby'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(blocked.code).toBe(1)
    expect(JSON.parse(blocked.stdout)).toMatchObject({ code: 'cross-home-task-resend', prior_home: hostA.baseUrl })
    expect(hostBHits).toBe(0)
  })

  it('blocks cross-home resend using legacy sent.jsonl without home field by falling back to cli.json public home', async () => {
    let hostBHits = 0
    const hostB = await startMockHost((_req, _body, res) => {
      hostBHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ delivered: true }))
    })
    servers.push(hostB.server)

    const dirA = makeTemp('s2-legacy-a-')
    const dirB = makeTemp('s2-legacy-b-')
    const legacyHome = 'http://127.0.0.1:19999'
    writeFileSync(join(dirA, 'cli.json'), JSON.stringify({ name: 'legacy-a', handle: 'legacy-a/0123456789abcdef', home: legacyHome }))
    writeFileSync(join(dirA, 'sent.jsonl'), JSON.stringify({ handle: 'legacy-a/0123456789abcdef', at: Date.now(), team: 'beta/canvas/ops', task_id: 'direct-legacy001', context_id: 'ctx-1', text: 'old' }) + '\n')
    expect((await runCli(dirB, ['init', 'standby-b', '--home', hostB.baseUrl])).code).toBe(0)

    const blocked = await runCli(dirB, ['route', 'beta/canvas/ops', '--task', 'direct-legacy001', '--json', 'resend legacy'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(blocked.code).toBe(1)
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      code: 'cross-home-task-resend',
      prior_home: legacyHome,
      prior_handle: 'legacy-a/0123456789abcdef',
      current_home: hostB.baseUrl,
    })
    expect(hostBHits).toBe(0)
  })

  it('keeps route --check read-only: rejects --task with rc=2 and never creates task-origins.jsonl', async () => {
    const host = await startMockHost((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ checked: true, ok: true, handle: body.handle, team: body.team, localMatch: false, willForward: true, checks: [] }))
    })
    servers.push(host.server)

    const dir = makeTemp('s2-check-readonly-')
    expect((await runCli(dir, ['init', 'check-cli', '--home', host.baseUrl])).code).toBe(0)

    const bad = await runCli(dir, ['route', '--check', 'beta/canvas/ops', '--task', 'direct-notallowed'])
    expect(bad.code).toBe(2)

    const ok = await runCli(dir, ['route', '--check', 'beta/canvas/ops', '--json'])
    expect(ok.code, ok.stderr).toBe(0)
    expect(existsSync(join(dir, 'task-origins.jsonl'))).toBe(false)
  })

  it('whoami --standby reports online/expiring/offline/unreachable/invalid-config states and honors --warn-minutes & --require-standby', async () => {
    const now = Date.now()
    const dirPrimary = makeTemp('s2-patrol-primary-')
    const dirExpiring = makeTemp('s2-patrol-expiring-')
    const dirOffline = makeTemp('s2-patrol-offline-')
    const dirUnreachable = makeTemp('s2-patrol-unreachable-')
    const dirInvalid = makeTemp('s2-patrol-invalid-')

    const primaryHandle = 'patrol-primary/1111111111111111'
    const expiringHandle = 'patrol-expiring/2222222222222222'
    const offlineHandle = 'patrol-offline/3333333333333333'

    const hostPrimary = await startMockHost((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, deposits: [{ handle: primaryHandle, expiresAt: now + 2 * 3_600_000 }] }))
    })
    const hostExpiring = await startMockHost((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, deposits: [{ handle: expiringHandle, expiresAt: now + 10 * 60_000 }] }))
    })
    const hostOffline = await startMockHost((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, deposits: [] }))
    })
    const closedHost = await startMockHost((_req, _body, res) => res.writeHead(200).end('{}'))
    await closeServer(closedHost.server)
    servers.push(hostPrimary.server, hostExpiring.server, hostOffline.server)

    writeFileSync(join(dirPrimary, 'cli.json'), JSON.stringify({ name: 'patrol-primary', handle: primaryHandle, home: hostPrimary.baseUrl }))
    writeFileSync(join(dirExpiring, 'cli.json'), JSON.stringify({ name: 'patrol-expiring', handle: expiringHandle, home: hostExpiring.baseUrl }))
    writeFileSync(join(dirOffline, 'cli.json'), JSON.stringify({ name: 'patrol-offline', handle: offlineHandle, home: hostOffline.baseUrl }))
    writeFileSync(join(dirUnreachable, 'cli.json'), JSON.stringify({ name: 'patrol-unreach', handle: 'patrol-unreach/4444444444444444', home: closedHost.baseUrl }))

    // Usage checks: flags without --standby or empty standby list -> rc=2.
    expect((await runCli(dirPrimary, ['whoami', '--warn-minutes', '15'])).code).toBe(2)
    expect((await runCli(dirPrimary, ['whoami', '--standby'])).code).toBe(2)

    const standbyList = [dirExpiring, dirOffline, dirUnreachable, dirInvalid].join(',')
    const resDefault = await runCli(dirPrimary, ['whoami', '--standby', standbyList, '--warn-minutes', '30', '--json'])
    expect(resDefault.code, resDefault.stderr).toBe(0)
    const report = JSON.parse(resDefault.stdout)
    expect(report).toMatchObject({
      ok: true,
      warnMinutes: 30,
      primary: { status: 'online', handle: primaryHandle, home: hostPrimary.baseUrl },
      summary: { total: 5, online: 1, expiring: 1, offline: 1, authRequired: 0, unreachable: 1, invalidConfig: 1 },
    })
    expect(report.standbys.map((s: { status: string }) => s.status)).toEqual(['expiring', 'offline', 'unreachable', 'invalid-config'])

    // --require-standby fails when no standby is 'online' (expiring < 30m does not count as online).
    const resReq = await runCli(dirPrimary, ['whoami', '--standby', '--warn-minutes', '30', '--require-standby', '--json'], { A2A_CLI_STANDBY_HOMES: standbyList })
    expect(resReq.code).toBe(1)
    expect(JSON.parse(resReq.stdout).ok).toBe(false)

    // Lowering --warn-minutes to 5 makes the 10m standby 'online', so --require-standby passes.
    const resReqPass = await runCli(dirPrimary, ['whoami', '--standby', standbyList, '--warn-minutes', '5', '--require-standby'])
    expect(resReqPass.code, resReqPass.stderr).toBe(0)
    expect(resReqPass.stdout).toContain('[whoami --standby] ok')
  })

  it('isolates primary credentials from different-origin standby hosts and never reads standby privateKeyPem in default mode', async () => {
    const primarySeenHeaders: Array<Record<string, unknown>> = []
    const standbySeenHeaders: Array<Record<string, unknown>> = []
    const now = Date.now()
    const primaryHandle = 'iso-primary/aaaaaaaaaaaaaaaa'
    const standbyHandle = 'iso-standby/bbbbbbbbbbbbbbbb'

    const hostPrimary = await startMockHost((req, _body, res) => {
      primarySeenHeaders.push({ ...req.headers })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, deposits: [{ handle: primaryHandle, expiresAt: now + 3_600_000 }] }))
    })
    const hostStandby = await startMockHost((req, _body, res) => {
      standbySeenHeaders.push({ ...req.headers })
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'key required' }))
    })
    servers.push(hostPrimary.server, hostStandby.server)

    const dirPrimary = makeTemp('s2-iso-primary-')
    const dirStandby = makeTemp('s2-iso-standby-')
    // Intentionally omit privateKeyPem from both cli.json files to prove default patrol never requires or reads private keys.
    writeFileSync(join(dirPrimary, 'cli.json'), JSON.stringify({ name: 'iso-primary', handle: primaryHandle, home: hostPrimary.baseUrl }))
    writeFileSync(join(dirStandby, 'cli.json'), JSON.stringify({ name: 'iso-standby', handle: standbyHandle, home: hostStandby.baseUrl }))

    const res = await runCli(dirPrimary, ['whoami', '--standby', dirStandby, '--json'], {
      A2A_KEY: 'primary-api-secret',
      A2A_POCKET_TOKEN: 'primary-pocket-secret',
    })
    expect(res.code, res.stderr).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report.primary.status).toBe('online')
    expect(report.standbys[0].status).toBe('auth-required')

    expect(primarySeenHeaders[0]?.['x-api-key']).toBe('primary-api-secret')
    expect(String(primarySeenHeaders[0]?.cookie ?? '')).toContain('primary-pocket-secret')
    expect(standbySeenHeaders).toHaveLength(1)
    expect(standbySeenHeaders[0]?.['x-api-key']).toBeUndefined()
    expect(standbySeenHeaders[0]?.cookie).toBeUndefined()
  })

  it('whoami --standby --check-team integrates S1 forward-check and never echoes raw deposits from an old standby host', async () => {
    const now = Date.now()
    const dirPrimary = makeTemp('s2-fc-primary-')
    const dirOldStandby = makeTemp('s2-fc-old-')

    const hostPrimary = await startMockHost((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (body.action === 'list') {
        res.end(JSON.stringify({ ok: true, deposits: [{ handle: primaryHandle, expiresAt: now + 3_600_000 }] }))
        return
      }
      if (body.action === 'forward-check') {
        res.end(JSON.stringify({ checked: true, ok: true, handle: body.handle, team: body.team, localMatch: false, willForward: true, checks: [] }))
        return
      }
      res.end(JSON.stringify({ ok: false }))
    })
    const hostOldStandby = await startMockHost((_req, _body, res) => {
      // Old host ignores unknown action "forward-check" and returns the full deposit list with HTTP 200.
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        deposits: [
          { handle: oldStandbyHandle, expiresAt: now + 3_600_000 },
          { handle: 'victim/deadbeef00001111', expiresAt: now + 3_600_000 },
        ],
      }))
    })
    servers.push(hostPrimary.server, hostOldStandby.server)

    expect((await runCli(dirPrimary, ['init', 'fc-primary', '--home', hostPrimary.baseUrl])).code).toBe(0)
    expect((await runCli(dirOldStandby, ['init', 'fc-old', '--home', hostOldStandby.baseUrl])).code).toBe(0)
    const primaryHandle = (JSON.parse(readFileSync(join(dirPrimary, 'cli.json'), 'utf8')) as { handle: string }).handle
    const oldStandbyHandle = (JSON.parse(readFileSync(join(dirOldStandby, 'cli.json'), 'utf8')) as { handle: string }).handle

    const res = await runCli(dirPrimary, ['whoami', '--standby', dirOldStandby, '--check-team', 'beta/canvas/ops', '--require-standby', '--json'])
    expect(res.code).toBe(1)
    const report = JSON.parse(res.stdout)
    expect(report.ok).toBe(false)
    expect(report.primary.forwardCheck).toMatchObject({ checked: true, ok: true, willForward: true })
    expect(report.standbys[0].forwardCheck).toEqual({
      ok: false,
      checked: false,
      code: 'forward-check-unsupported',
      error: `${hostOldStandby.baseUrl} did not return a forward-check report (HTTP 200)`,
      next: 'Upgrade the home host to a build supporting cli-deposit action "forward-check" (#57 S1), then retry a2a route --check.',
    })
    expect(res.stdout + res.stderr).not.toContain('victim/deadbeef00001111')
    expect(res.stdout + res.stderr).not.toContain('"deposits"')

    // Text mode must also surface degraded forward-check info, its next step, and the A2A_CLI_STANDBY_HOMES note when unset.
    const textRes = await runCli(dirPrimary, ['whoami', '--standby', dirOldStandby, '--check-team', 'beta/canvas/ops'])
    expect(textRes.code, textRes.stderr).toBe(0)
    expect(textRes.stdout).toContain('forward-check(beta/canvas/ops)=forward-check-unsupported')
    expect(textRes.stdout).toContain('forward-check-degraded=1')
    expect(textRes.stdout).toContain('Upgrade the home host')
    expect(textRes.stdout).toContain('A2A_CLI_STANDBY_HOMES=')
    expect(textRes.stdout + textRes.stderr).not.toContain('victim/deadbeef00001111')
  })

  it('fails closed before any HTTP request when task-origins.jsonl is unwritable or unreadable (primary and standby)', async () => {
    const hostAHits: string[] = []
    const hostBHits: string[] = []
    const hostA = await startMockHost((req, _body, res) => {
      hostAHits.push(String(req.url))
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'unavailable' }))
    })
    const hostB = await startMockHost((req, _body, res) => {
      hostBHits.push(String(req.url))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ delivered: true }))
    })
    servers.push(hostA.server, hostB.server)

    const dirA = makeTemp('s2-unwritable-a-')
    const dirB = makeTemp('s2-unwritable-b-')
    expect((await runCli(dirA, ['init', 'unwritable-a', '--home', hostA.baseUrl])).code).toBe(0)
    expect((await runCli(dirB, ['init', 'standby-b', '--home', hostB.baseUrl])).code).toBe(0)

    // Occupy task-origins.jsonl with a directory (EISDIR on both append and read).
    mkdirSync(join(dirA, 'task-origins.jsonl'))

    // 1) Primary send without --task still refuses before HTTP because origin cannot be durably recorded.
    const primaryNoTask = await runCli(dirA, ['route', 'beta/canvas/ops', '--json', 'no task flag'])
    expect(primaryNoTask.code).toBe(1)
    expect(JSON.parse(primaryNoTask.stdout)).toMatchObject({
      ok: false,
      delivered: false,
      code: 'task-origin-journal-unwritable',
      class: 'retry',
      next: expect.stringContaining('A2A_CLI_HOME='),
    })
    expect(hostAHits).toHaveLength(0)

    // 2) Primary send with --task refuses before HTTP, AND standby resend with the same --task also refuses fail-closed with zero HTTP hits.
    const taskId = 'direct-journal0001'
    const primaryWithTask = await runCli(dirA, ['route', 'beta/canvas/ops', '--task', taskId, 'from primary'])
    expect(primaryWithTask.code).toBe(1)
    expect(hostAHits).toHaveLength(0)

    const blocked = await runCli(dirB, ['route', 'beta/canvas/ops', '--task', taskId, '--json', 'mistaken resend'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(blocked.code).toBe(1)
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      ok: false,
      delivered: false,
      code: 'cross-home-task-resend',
      reason: 'task-origin-journal-unreadable',
      class: 'gone',
    })
    expect(hostBHits).toHaveLength(0)

    // 3) Read-only A2A_CLI_HOME (EACCES on POSIX non-root) also refuses before any HTTP traffic.
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const dirRo = makeTemp('s2-readonly-a-')
      expect((await runCli(dirRo, ['init', 'readonly-a', '--home', hostA.baseUrl])).code).toBe(0)
      chmodSync(dirRo, 0o500)
      try {
        const roRes = await runCli(dirRo, ['route', 'beta/canvas/ops', '--task', 'direct-ro00000001', '--json', 'read only dir'])
        expect(roRes.code).toBe(1)
        expect(JSON.parse(roRes.stdout)).toMatchObject({
          ok: false,
          delivered: false,
          code: 'task-origin-journal-unwritable',
          class: 'retry',
          task_id: 'direct-ro00000001',
        })
        expect(hostAHits).toHaveLength(0)
      } finally {
        chmodSync(dirRo, 0o700)
      }
    }
  })

  it('guards cross-home resends for file send, tell-host, and receipt with zero HTTP traffic (no pre-stage, state, or mailbox hits)', async () => {
    const hostBHits: string[] = []
    const hostA = await startMockHost((req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url === '/a2a/blob-stage') {
        res.end(JSON.stringify({ ok: true, sha256: 'a'.repeat(64), size: 5, name: 'note.txt' }))
        return
      }
      if (req.url === '/__dsh_a2a/state') {
        res.end(JSON.stringify({ zone: 'alpha' }))
        return
      }
      if (req.url === '/__dsh_a2a/cli-deposit') {
        res.end(JSON.stringify({ ok: true, mail: [] }))
        return
      }
      res.end(JSON.stringify({ delivered: true, team: body.team ?? 'alpha', task_id: body.task_id }))
    })
    const hostB = await startMockHost((req, _body, res) => {
      hostBHits.push(String(req.url))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, delivered: true }))
    })
    servers.push(hostA.server, hostB.server)

    const dirA = makeTemp('s2-verbs-a-')
    const dirB = makeTemp('s2-verbs-b-')
    const fileDir = makeTemp('s2-verbs-file-')
    const sampleFile = join(fileDir, 'note.txt')
    writeFileSync(sampleFile, 'hello')
    expect((await runCli(dirA, ['init', 'verbs-a', '--home', hostA.baseUrl])).code).toBe(0)
    expect((await runCli(dirB, ['init', 'verbs-b', '--home', hostB.baseUrl])).code).toBe(0)

    // file send
    const fileTask = 'direct-file000001'
    expect((await runCli(dirA, ['file', 'send', sampleFile, 'beta/canvas/ops', '--task', fileTask])).code).toBe(0)
    const fileBlocked = await runCli(dirB, ['file', 'send', sampleFile, 'beta/canvas/ops', '--task', fileTask, '--json'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(fileBlocked.code).toBe(1)
    expect(JSON.parse(fileBlocked.stdout)).toMatchObject({ ok: false, delivered: false, code: 'cross-home-task-resend', task_id: fileTask })

    // tell-host
    const tellTask = 'direct-tell000001'
    expect((await runCli(dirA, ['tell-host', '--task', tellTask, 'ping host'])).code).toBe(0)
    const tellBlocked = await runCli(dirB, ['tell-host', '--task', tellTask, '--json', 'ping standby'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(tellBlocked.code).toBe(1)
    expect(JSON.parse(tellBlocked.stdout)).toMatchObject({ ok: false, delivered: false, code: 'cross-home-task-resend', task_id: tellTask })

    // receipt (deterministic task id `receipt-<task_id>`)
    const origTask = 'direct-rcpt000001'
    expect((await runCli(dirA, ['receipt', origTask, '--to', 'beta/canvas/ops', 'completed on primary'])).code).toBe(0)
    const rcptBlocked = await runCli(dirB, ['receipt', origTask, '--to', 'beta/canvas/ops', '--json', 'duplicate on standby'], { A2A_CLI_STANDBY_HOMES: dirA })
    expect(rcptBlocked.code).toBe(1)
    expect(JSON.parse(rcptBlocked.stdout)).toMatchObject({ ok: false, delivered: false, code: 'cross-home-task-resend', task_id: `receipt-${origTask}` })

    // Zero HTTP requests reached hostB across all three blocked commands (no /a2a/blob-stage, /__dsh_a2a/state, /__dsh_a2a/cli-deposit, or /a2a/direct).
    expect(hostBHits).toHaveLength(0)
  })
})
