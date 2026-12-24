// @vitest-environment node
/**
 * #57 Option A + #1017 E2 acceptance matrix via the shipped `cli/a2a.mjs` binary:
 * 1. Default `forwardDirect` (enabled by default since 0.6.38) + `settlementAuth: 'enforce'` + team scope on both hosts
 *    + owner-host-only canvas link (no per-member link): `a2a-net route <remote-canvas> --sync` receives B's reply,
 *    automatic receipt lands in `a2a-net inbox --json`, and A's outbound row settles on-chain (not off-chain);
 *    async `a2a-net route <remote-canvas>` likewise settles on-chain and delivers the receipt to the CLI mailbox.
 * 2. Unadmitted remote CLI caller: refused by B's `remote-ref-cli` admission with nonzero CLI exit, zero delivery to B,
 *    and no stranded owed row on A.
 * 3. Rollback (`forwardDirect: false`): refuses locally without forwarding, naming `forwardDirect is off` and the owner host.
 * 4. The forward counters (#1171) on real two-host traffic: a CLI forward counts on the home host only; a session's own
 *    cross-host `a2a_route` settles without counting; a refused forward leaves them at zero.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { signCard } from '../../src/card.ts'
import { bootNode, cliEnv, reservePort, reservePorts, runContext, type MeshNode } from './harness.ts'

beforeEach(() => vi.stubGlobal('WebSocket', function noSocket() { throw Error('no socket') }))
afterEach(() => vi.unstubAllGlobals())

const cliHandle = 'accept57-cli/1122334455667788'
const cliKey = generateKeyPairSync('ed25519').privateKey
const memberSessionId = 'session-57575757aaaabbbb'

const post = async (node: MeshNode, path: string, body: unknown): Promise<any> =>
  await fetch(node.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => await r.json())

async function runCli(cliHome: string, args: string[], extraEnv: Record<string, string> = {}) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(cliHome, { A2A_RETRY_BASE_MS: '10', ...extraEnv }) })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

async function setupHosts(opts: {
  readonly forwardDirect?: boolean
  readonly forwardDirectScopeHint?: boolean
  readonly admitCliOnB?: boolean
  readonly shareScopeOnA?: boolean
  readonly withStandby?: boolean
} = {}) {
  const ports = await reservePorts(opts.withStandby ? 3 : 2)
  const [portA, portB, portS] = ports
  const common = {
    sessionNodes: true,
    teamScope: true,
    settlementAuth: 'enforce' as const,
    cardCacheTtlMs: 0,
    ...(opts.forwardDirect !== undefined ? { forwardDirect: opts.forwardDirect } : {}),
  }
  const a = await bootNode({
    name: 'A', session: 'gh57-home', team: 'alpha', port: portA, peers: [`http://127.0.0.1:${String(portB)}`], ...common,
    ...(opts.forwardDirectScopeHint === undefined ? {} : { forwardDirectScopeHint: opts.forwardDirectScopeHint }),
  })
  const bPeers = [a.baseUrl, ...(portS !== undefined ? [`http://127.0.0.1:${String(portS)}`] : [])]
  const b = await bootNode({ name: 'B', session: 'gh57-target', team: 'beta', agentId: memberSessionId, port: portB, peers: bPeers, ...common })
  const s = portS !== undefined
    ? await bootNode({ name: 'S', session: 'gh57-standby', team: 'gamma', port: portS, peers: [b.baseUrl], ...common })
    : undefined

  const cliHome = mkdtempSync(join(tmpdir(), 'gh57-cli-'))
  writeFileSync(
    join(cliHome, 'cli.json'),
    JSON.stringify({
      name: 'accept57-cli',
      uuid: '1122334455667788',
      handle: cliHandle,
      home: a.baseUrl,
      privateKeyPem: cliKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
    { mode: 0o600 },
  )
  const card = JSON.stringify(signCard({
    name: 'accept57-cli',
    session: 'cli-gh57',
    team: cliHandle,
    capabilities: { harness: 'script', route: true, async: true },
    expiresAt: Date.now() + 172_800_000,
  }, cliKey))
  expect((await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)

  // Host B joins its receiving member and owns canvas `beta/canvas/ops`.
  await post(b, '/__dsh_a2a/join', { id: memberSessionId })
  await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberSessionId })
  if (opts.admitCliOnB !== false) {
    expect((await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle, home: a.baseUrl })).ok).toBe(true)
  }

  // #1017 / #282 S3: Host A puts the CLI and ONLY the remote canvas owner target in scope (no direct per-member link).
  await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle })
  if (opts.shareScopeOnA !== false) {
    await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: 'beta/canvas/ops' })
  }

  const agent = b.agents.agent as { steer: (payload: unknown) => void; session: { events: unknown[] } }
  agent.steer = (payload: unknown) => {
    b.steered.push(payload)
    const content = typeof payload === 'string' ? [{ type: 'text', text: payload }] : (payload as { content: unknown[] }).content
    agent.session.events.push({ type: 'user/message', data: { content } })
    setTimeout(() => {
      agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'gh57 cross-host reply from B' }] } } })
      b.ctx.emit('agent/status', { agent, status: 'idle' })
    }, 150)
  }
  return { a, b, cliHome, s }
}

function readLedgerRows(home: string): Array<Record<string, any>> {
  const path = join(home, 'a2a', 'tasks.json')
  if (!existsSync(path)) return []
  const doc = JSON.parse(readFileSync(path, 'utf8')) as { tasks?: any[]; archived?: any[] }
  return [...(doc.tasks ?? []), ...(doc.archived ?? [])]
}

const nodeState = async (node: MeshNode): Promise<any> =>
  await fetch(node.baseUrl + '/__dsh_a2a/state').then(async r => await r.json())

const noForwards = { enabled: true, dispatched: 0, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 }

describe('#57 E2 cross-host direct delivery acceptance (shipped CLI, Option A)', () => {
  it('routes sync and async to a remote canvas via owner-host link only under default forwardDirect + enforce and settles receipts in CLI inbox', async () => {
    const { a, b, cliHome } = await setupHosts()
    try {
      const syncTask = 'direct-gh57-sync-01'
      const syncOut = await runCli(cliHome, ['route', 'beta/canvas/ops', '--sync', '--task', syncTask, 'ping sync across hosts'])
      expect(syncOut.code, syncOut.stderr).toBe(0)
      expect(syncOut.stdout).toContain('gh57 cross-host reply from B')

      const asyncTask = 'direct-gh57-async-01'
      const asyncOut = await runCli(cliHome, ['route', 'beta/canvas/ops', '--task', asyncTask, 'ping async across hosts'])
      expect(asyncOut.code, asyncOut.stderr).toBe(0)
      expect(asyncOut.stdout).toContain(asyncTask)

      await vi.waitFor(async () => {
        const inbox = await runCli(cliHome, ['inbox', '--json'])
        expect(inbox.code, inbox.stderr).toBe(0)
        const mail = JSON.parse(inbox.stdout) as Array<{ text?: string }>
        expect(mail.some(row => String(row.text ?? '').includes(asyncTask) && String(row.text ?? '').includes('gh57 cross-host reply from B'))).toBe(true)
      }, { timeout: 10_000 })

      await vi.waitFor(async () => {
        const current = await nodeState(a)
        const asyncRow = (current.archived as Array<Record<string, any>>).find(row => row.taskId === asyncTask)
        expect(asyncRow).toMatchObject({ outcome: 'completed', forwarded: true, sender: { kind: 'cli', id: cliHandle } })
        expect(asyncRow!.settledBy?.chain_role).not.toBe('off-chain')
        expect(current.settlement.refusals).toEqual([])
      }, { timeout: 10_000 })

      // #1201 (E1-1): the sync-answered task gets its receipt too, marked a duplicate of the reply the CLI already has,
      // its row settles on-chain, and B no longer owes it.
      await vi.waitFor(async () => {
        const inbox = await runCli(cliHome, ['inbox', '--task', syncTask, '--json'])
        expect(inbox.code, inbox.stderr).toBe(0)
        expect(JSON.parse(inbox.stdout)).toMatchObject([{ receipt_for: syncTask, dup: 'sync-answered' }])
        const syncRow = ((await nodeState(a)).archived as Array<Record<string, any>>).find(row => row.taskId === syncTask)
        expect(syncRow).toMatchObject({ endedBy: 'receipt', forwarded: true })
        expect(syncRow!.settledBy?.chain_role).toBe('target-member')
        expect(readLedgerRows(b.home).filter(row => row.status === 'pending')).toEqual([])
      }, { timeout: 10_000 })

      const allMail = await runCli(cliHome, ['inbox', '--json'])
      expect(allMail.code, allMail.stderr).toBe(0)
      const syncReceipt = (JSON.parse(allMail.stdout) as Array<{ task_id: string; receipt_for?: string }>).find(row => row.receipt_for === syncTask)
      expect(syncReceipt?.task_id).toEqual(expect.any(String))
      expect(syncReceipt?.task_id).not.toBe(syncTask)
      const byTransportId = await runCli(cliHome, ['inbox', '--task', syncReceipt!.task_id, '--json'])
      expect(byTransportId.code, byTransportId.stderr).toBe(0)
      expect(JSON.parse(byTransportId.stdout)).toEqual([syncReceipt])

      const missing = await runCli(cliHome, ['inbox', '--task', syncTask.slice(0, -1), '--json'])
      expect(missing.code, missing.stderr).toBe(0)
      expect(JSON.parse(missing.stdout)).toEqual([])
      expect((await runCli(cliHome, ['inbox', '--task', syncTask, '--new'])).code).toBe(2)
      expect(existsSync(join(cliHome, 'inbox.cursor'))).toBe(false)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 30_000)

  it('routes a new task and settles on the standby home when the operator selects its separate CLI identity', async () => {
    const { a: standby, b: target, cliHome: standbyProfile } = await setupHosts()
    const primaryProfile = mkdtempSync(join(tmpdir(), 'gh57-primary-cli-'))
    const primaryUrl = 'http://127.0.0.1:' + String(await reservePort())
    try {
      const init = await runCli(primaryProfile, ['init', 'primary57-cli', '--home', primaryUrl])
      expect(init.code, init.stderr).toBe(0)
      const primaryTask = 'direct-gh57-primary-unreachable'
      const primary = await runCli(primaryProfile, ['route', 'beta/canvas/ops', '--home', primaryUrl, '--sync', '--task', primaryTask, 'send via primary'])
      expect(primary.code).toBe(1)
      expect(primary.stderr).toContain('cannot reach host ' + primaryUrl)
      expect(primary.stderr).toContain('A2A_CLI_HOME="<standby-profile>" a2a-net whoami --home "<standby-url>" --json')
      expect(primary.stderr).toContain('using the original CLI identity and home')
      expect(target.steered).toHaveLength(0)
      expect((await nodeState(standby)).forward).toEqual(noForwards)

      const standbyStatus = await runCli(standbyProfile, ['whoami', '--home', standby.baseUrl, '--json'])
      expect(standbyStatus.code, standbyStatus.stderr).toBe(0)
      expect(JSON.parse(standbyStatus.stdout)).toMatchObject({
        handle: cliHandle, host: standby.baseUrl, deposit: expect.stringMatching(/^ONLINE, /),
      })
      const task = 'direct-gh57-standby-01'
      const out = await runCli(standbyProfile, ['route', 'beta/canvas/ops', '--home', standby.baseUrl, '--sync', '--task', task, 'new task via standby'])
      expect(out.code, out.stderr).toBe(0)
      expect(out.stdout).toContain('gh57 cross-host reply from B')
      await vi.waitFor(async () => {
        const inbox = await runCli(standbyProfile, ['inbox', '--home', standby.baseUrl, '--task', task, '--json'])
        expect(inbox.code, inbox.stderr).toBe(0)
        expect(JSON.parse(inbox.stdout)).toMatchObject([{ receipt_for: task }])
        const rows = (await nodeState(standby)).archived as Array<Record<string, any>>
        expect(rows.find(row => row.taskId === task)).toMatchObject({
          endedBy: 'receipt', forwarded: true, sender: { kind: 'cli', id: cliHandle }, settledBy: { chain_role: 'target-member' },
        })
      }, { timeout: 10_000 })
      expect(target.steered).toHaveLength(1)
    } finally {
      await standby.dispose()
      await target.dispose()
    }
  }, 30_000)

  it('names the recovery steps when both explicitly selected homes are unreachable', async () => {
    const ports = await reservePorts(2)
    for (const [index, port] of ports.entries()) {
      const url = 'http://127.0.0.1:' + String(port)
      const profile = mkdtempSync(join(tmpdir(), 'gh57-offline-cli-'))
      const init = await runCli(profile, ['init', `offline57-cli-${index}`, '--home', url])
      expect(init.code, init.stderr).toBe(0)
      const out = await runCli(profile, ['whoami', '--home', url, '--json'])
      expect(out.code).toBe(1)
      expect(out.stdout).toBe('')
      expect(out.stderr).toContain('cannot reach host ' + url)
      expect(out.stderr).toContain('A2A_CLI_HOME="<standby-profile>" a2a-net whoami --home "<standby-url>" --json')
      expect(out.stderr).toContain('If the standby is also unreachable, stop and ask the host operator to restore access.')
    }
  }, 30_000)

  it('refuses an unadmitted CLI caller at remote host B without delivering or stranding an owed row on A', async () => {
    const { a, b, cliHome } = await setupHosts({ admitCliOnB: false })
    try {
      const taskId = 'direct-gh57-unadmitted-01'
      const out = await runCli(cliHome, ['route', 'beta/canvas/ops', '--sync', '--task', taskId, 'should be refused'])
      expect(out.code).not.toBe(0)
      expect(b.steered).toHaveLength(0)
      const owed = readLedgerRows(a.home).find(row => row.taskId === taskId && row.status === 'pending')
      expect(owed).toBeUndefined()
      // #57 probe P4: a forward the target refuses leaves no row, so nothing is counted either way.
      expect((await nodeState(a)).forward).toEqual(noForwards)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 20_000)

  it('#57 probe P2/P3: the home host counts a CLI forward once, and a session routing across hosts itself not at all', async () => {
    const { a, b, cliHome } = await setupHosts()
    try {
      const forwarded = 'direct-gh57-count-01'
      const out = await runCli(cliHome, ['route', 'beta/canvas/ops', '--task', forwarded, 'count this one'])
      expect(out.code, out.stderr).toBe(0)
      await vi.waitFor(async () => expect((await nodeState(a)).forward).toEqual({ ...noForwards, dispatched: 1, settled: 1, settledOnChain: 1 }), { timeout: 10_000 })
      // The receiving host forwarded nothing.
      expect((await nodeState(b)).forward).toEqual(noForwards)

      // A session on A routes to B's member by itself: a cross-host row that settles by receipt, but no CLI forward.
      const sender = a.agents.agent!
      const senderId = String(sender.id)
      const senderHandle = `alpha/${senderId.replace(/^session-/, '').slice(0, 8)}`
      const memberHandle = `beta/${memberSessionId.replace(/^session-/, '').slice(0, 8)}`
      await post(a, '/__dsh_a2a/join', { id: senderId })
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'direct', id: senderId })
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'direct', id: memberHandle })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'direct', id: memberSessionId })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'direct', id: senderHandle })
      const routed = await a.ctx.tools.get('a2a_route')?.execute({ team: memberHandle, message: 'my own cross-host route', async: true }, runContext(sender)) as { ok: boolean; task_id?: string; error?: string }
      expect(routed.ok, routed.error).toBe(true)
      await vi.waitFor(async () => {
        const row = ((await nodeState(a)).archived as Array<Record<string, any>>).find(r => r.taskId === routed.task_id)
        expect(row).toMatchObject({ outcome: 'completed' })
        expect(row!.forwarded).toBeUndefined()
      }, { timeout: 10_000 })
      expect((await nodeState(a)).forward).toEqual({ ...noForwards, dispatched: 1, settled: 1, settledOnChain: 1 })
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 40_000)

  it.each([undefined, false, true])('keeps sender-scope refusals local with forwardDirectScopeHint=%s', async scopeHint => {
    const { a, b, cliHome } = await setupHosts({
      shareScopeOnA: false, admitCliOnB: false,
      ...(scopeHint === undefined ? {} : { forwardDirectScopeHint: scopeHint }),
    })
    try {
      const target = 'beta/canvas/ops'
      const taskId = 'direct-gh57-scope-hint'
      const out = await runCli(cliHome, ['route', target, '--sync', '--task', taskId, '--json', 'sender scope check'])
      expect(out.code, out.stderr).toBe(1)
      expect(JSON.parse(out.stdout)).toMatchObject({
        delivery: 'not-sent', task_id: taskId, error: expect.stringContaining('target is outside sender scope'),
        next: scopeHint === true
          ? `ask the operator of this CLI's home host to check that the original CLI (${cliHandle}) and the target (${target}) share an effective canvas membership for this send`
          : `ask this host's operator to link ${target} here: drag it (or one of its members) into a canvas team on this host`,
      })
      expect(b.steered).toHaveLength(0)
      expect(readLedgerRows(a.home)).toEqual([])
      expect(readLedgerRows(b.home)).toEqual([])
      expect((await nodeState(a)).forward).toEqual(noForwards)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 20_000)

  it('honours forwardDirect: false rollback locally without forwarding to B', async () => {
    const { a, b, cliHome } = await setupHosts({ forwardDirect: false })
    try {
      const taskId = 'direct-gh57-rollback-01'
      const out = await runCli(cliHome, ['route', 'beta/canvas/ops', '--sync', '--task', taskId, 'rollback check'])
      expect(out.code).not.toBe(0)
      expect(out.stdout + out.stderr).toContain('forwardDirect is off')
      expect(b.steered).toHaveLength(0)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 20_000)

  it('#57 S1: route --check verifies H-side prerequisites read-only without sending, writing ledgers, or leaking peer URLs', async () => {
    const { a, b, cliHome } = await setupHosts({ shareScopeOnA: false, admitCliOnB: false })
    try {
      // Usage check: incompatible send flags are rejected before contacting the host.
      const badFlags = await runCli(cliHome, ['route', '--check', 'beta/canvas/ops', '--sync'])
      expect(badFlags.code).toBe(2)

      // 1. Missing sender scope on A -> exit 1, structured report, zero peer URL leakage, zero messages/ledger rows.
      const blocked = await runCli(cliHome, ['route', '--check', 'beta/canvas/ops', '--json'])
      expect(blocked.code).toBe(1)
      const blockedJson = JSON.parse(blocked.stdout)
      expect(blockedJson).toMatchObject({
        checked: true,
        ok: false,
        handle: cliHandle,
        team: 'beta/canvas/ops',
        localMatch: false,
        willForward: false,
        reason: expect.stringContaining('target is outside sender scope'),
        next: expect.stringContaining('beta/canvas/ops'),
      })
      expect(blocked.stdout + blocked.stderr).not.toContain(b.baseUrl)
      expect(b.steered).toHaveLength(0)
      expect(readLedgerRows(a.home)).toEqual([])
      expect(readLedgerRows(b.home)).toEqual([])
      expect((await nodeState(a)).forward).toEqual(noForwards)

      // 2. Link CLI on B -> exit 0, willForward=true, STILL zero peer URL leakage & zero messages/ledger rows.
      const addedB = await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle, home: a.baseUrl })
      expect(addedB.ok, JSON.stringify(addedB)).toBe(true)
      const ready = await runCli(cliHome, ['route', '--check', 'beta/canvas/ops', '--json'])
      expect(ready.code, ready.stderr).toBe(0)
      const readyJson = JSON.parse(ready.stdout)
      expect(readyJson).toMatchObject({
        checked: true,
        ok: true,
        handle: cliHandle,
        team: 'beta/canvas/ops',
        localMatch: false,
        willForward: true,
      })
      expect(ready.stdout + ready.stderr).not.toContain(b.baseUrl)
      expect(b.steered).toHaveLength(0)
      expect(readLedgerRows(a.home)).toEqual([])
      expect(readLedgerRows(b.home)).toEqual([])
      expect((await nodeState(a)).forward).toEqual(noForwards)

      // 3. Local target on A -> exit 0, localMatch=true, willForward=false.
      const local = await runCli(cliHome, ['route', '--check', cliHandle, '--json'])
      expect(local.code, local.stderr).toBe(0)
      expect(JSON.parse(local.stdout)).toMatchObject({
        checked: true,
        ok: true,
        handle: cliHandle,
        team: cliHandle,
        localMatch: true,
        willForward: false,
      })
      expect(b.steered).toHaveLength(0)
      expect(readLedgerRows(a.home)).toEqual([])
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 30_000)

  it('#57 S2A: blocks mistaken cross-home --task resend after primary failure and allows a fresh --task on standby', async () => {
    const { a: standby, b: target, cliHome: standbyProfile } = await setupHosts()
    const primary = await bootNode({ name: 'P', session: 'gh57-primary-down', team: 'gamma', port: 0, peers: [target.baseUrl], sessionNodes: true, teamScope: true, cardCacheTtlMs: 0 })
    const primaryUrl = primary.baseUrl
    await primary.dispose()
    const primaryProfile = mkdtempSync(join(tmpdir(), 'gh57-s2a-primary-'))
    try {
      expect((await runCli(primaryProfile, ['init', 's2a-primary', '--home', primaryUrl])).code).toBe(0)
      const originalTask = 'direct-gh57-guard01'
      const failedPrimary = await runCli(primaryProfile, ['route', 'beta/canvas/ops', '--home', primaryUrl, '--task', originalTask, 'sent when primary down'])
      expect(failedPrimary.code).toBe(1)
      expect(existsSync(join(primaryProfile, 'task-origins.jsonl'))).toBe(true)

      // Switching to standby with A2A_CLI_STANDBY_HOMES pointing at primary blocks reusing the original --task before any HTTP call.
      const blocked = await runCli(
        standbyProfile,
        ['route', 'beta/canvas/ops', '--home', standby.baseUrl, '--task', originalTask, '--json', '--exit-class', 'mistaken resend'],
        { A2A_CLI_STANDBY_HOMES: primaryProfile },
      )
      expect(blocked.code).toBe(4)
      expect(JSON.parse(blocked.stdout)).toMatchObject({
        ok: false,
        delivered: false,
        code: 'cross-home-task-resend',
        class: 'gone',
        task_id: originalTask,
        prior_home: primaryUrl,
        current_home: standby.baseUrl,
      })
      expect(target.steered).toHaveLength(0)
      expect((await nodeState(standby)).forward).toEqual(noForwards)

      // Fresh --task on standby delivers once and settles on-chain into standby's inbox.
      const freshTask = 'direct-gh57-guard02'
      const ok = await runCli(
        standbyProfile,
        ['route', 'beta/canvas/ops', '--home', standby.baseUrl, '--sync', '--task', freshTask, 'fresh task on standby'],
        { A2A_CLI_STANDBY_HOMES: primaryProfile },
      )
      expect(ok.code, ok.stderr).toBe(0)
      expect(ok.stdout).toContain('gh57 cross-host reply from B')
      await vi.waitFor(async () => {
        const inbox = await runCli(standbyProfile, ['inbox', '--home', standby.baseUrl, '--task', freshTask, '--json'])
        expect(inbox.code, inbox.stderr).toBe(0)
        expect(JSON.parse(inbox.stdout)).toMatchObject([{ receipt_for: freshTask }])
      }, { timeout: 10_000 })
      expect(target.steered).toHaveLength(1)
    } finally {
      await standby.dispose()
      await target.dispose()
    }
  }, 30_000)

  it('#57 S2B: whoami --standby --check-team patrols primary + standby read-only and detects primary outage', async () => {
    const { a: primary, b: target, cliHome: primaryProfile, s } = await setupHosts({ withStandby: true })
    const standby = s!
    let primaryDisposed = false
    try {
      const standbyProfile = mkdtempSync(join(tmpdir(), 'gh57-s2b-standby-'))
      const standbyHandle = 'standby57-cli/8877665544332211'
      const standbyKey = generateKeyPairSync('ed25519').privateKey
      writeFileSync(
        join(standbyProfile, 'cli.json'),
        JSON.stringify({
          name: 'standby57-cli',
          uuid: '8877665544332211',
          handle: standbyHandle,
          home: standby.baseUrl,
          privateKeyPem: standbyKey.export({ type: 'pkcs8', format: 'pem' }),
        }),
        { mode: 0o600 },
      )
      const standbyCard = JSON.stringify(signCard({
        name: 'standby57-cli',
        session: 'cli-gh57-standby',
        team: standbyHandle,
        capabilities: { harness: 'script', route: true, async: true },
        expiresAt: Date.now() + 172_800_000,
      }, standbyKey))
      expect((await post(standby, '/__dsh_a2a/cli-deposit', { action: 'publish', card: standbyCard })).ok).toBe(true)
      expect((await post(target, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: standbyHandle, home: standby.baseUrl })).ok).toBe(true)
      await post(standby, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: standbyHandle })
      await post(standby, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: 'beta/canvas/ops' })

      // Both primary and standby are online and pass S1 forward-check with zero ledger rows / deliveries.
      const healthy = await runCli(primaryProfile, ['whoami', '--standby', standbyProfile, '--check-team', 'beta/canvas/ops', '--require-standby', '--json'])
      expect(healthy.code, healthy.stdout + healthy.stderr).toBe(0)
      const healthyJson = JSON.parse(healthy.stdout)
      expect(healthyJson).toMatchObject({
        ok: true,
        checkTeam: 'beta/canvas/ops',
        primary: { status: 'online', handle: cliHandle, home: primary.baseUrl, forwardCheck: { checked: true, ok: true, willForward: true } },
        summary: { total: 2, online: 2, expiring: 0, offline: 0, authRequired: 0, unreachable: 0, invalidConfig: 0 },
      })
      expect(healthyJson.standbys[0]).toMatchObject({
        status: 'online',
        handle: standbyHandle,
        home: standby.baseUrl,
        forwardCheck: { checked: true, ok: true, willForward: true },
      })
      expect(target.steered).toHaveLength(0)
      expect(readLedgerRows(primary.home)).toEqual([])
      expect(readLedgerRows(standby.home)).toEqual([])
      expect(readLedgerRows(target.home)).toEqual([])

      // Take primary offline -> default exits 0 (standby still ready), --require-standby exits 1.
      await primary.dispose()
      primaryDisposed = true

      const degradedDefault = await runCli(primaryProfile, ['whoami', '--standby', standbyProfile, '--check-team', 'beta/canvas/ops', '--json'])
      expect(degradedDefault.code, degradedDefault.stderr).toBe(0)
      expect(JSON.parse(degradedDefault.stdout)).toMatchObject({
        ok: true,
        primary: { status: 'unreachable', home: primary.baseUrl },
        summary: { total: 2, online: 1, unreachable: 1 },
      })

      const degradedStrict = await runCli(primaryProfile, ['whoami', '--standby', standbyProfile, '--check-team', 'beta/canvas/ops', '--require-standby', '--json'])
      expect(degradedStrict.code).toBe(1)
      expect(JSON.parse(degradedStrict.stdout).ok).toBe(false)
      expect(target.steered).toHaveLength(0)
    } finally {
      if (!primaryDisposed) await primary.dispose()
      await standby.dispose()
      await target.dispose()
    }
  }, 30_000)
})
