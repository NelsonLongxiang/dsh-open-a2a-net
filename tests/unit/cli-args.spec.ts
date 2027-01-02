// @vitest-environment node
/**
 * a2a-net CLI ergonomics (cli/a2a.mjs): argument parsing, exit codes, host /
 * key resolution, init overwrite guard and error messages. Every run uses a
 * throwaway HOME, and the "host" is a local stub that answers fixed JSON and
 * records what the CLI sent, so nothing here touches a real DSH or ~/.a2a.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { spawn } from 'node:child_process'
import { createPrivateKey, createPublicKey, verify as edVerify } from 'node:crypto'
import { cpSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import { bodyBoundCanonical, boundCanonical, originBodySha256, unboundCanonical } from '../../src/origin-claim.ts'
import { peerPayloadFingerprint } from '../../src/idempotency-store.ts'
import { runCli as teamRuns } from '../../src/superagent/host/a2a-source.ts'

const CLI = join(process.cwd(), 'cli', 'a2a.mjs')

interface Run { code: number; stdout: string; stderr: string }

function runCli(args: string[], env: Record<string, string> = {}, cli = CLI, input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH ?? '', A2A_HARNESS: 'script', ...env } })
    if (input !== undefined) child.stdin.end(input)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += String(c) })
    child.stderr.on('data', (c) => { stderr += String(c) })
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

function tmpHomeDir(): string {
  return mkdtempSync(join(tmpdir(), 'a2a-cli-home-'))
}

interface Seen {
  path: string
  headers: IncomingHttpHeaders
  body: Record<string, unknown>
  /** The request body exactly as received (only some stubs keep it): what a body-bound signature must cover. */
  raw?: string
}

/** A stub host: records each request and answers with `reply(path)`. */
async function stubHost(reply: (path: string) => { status: number; body: unknown }): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (c) => { text += String(c) })
    req.on('end', () => {
      const path = req.url ?? '/'
      seen.push({ path, headers: req.headers, body: text === '' ? {} : JSON.parse(text) as Record<string, unknown> })
      const { status, body } = reply(path)
      const payload = JSON.stringify(body)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${String(port)}`, seen, server }
}

const delivered = { status: 200, body: { routed: true, delivered: true, team: 'ops', task_id: 'direct-12345678', task_status: 'TASK_STATE_DELIVERED', receipt: 'routed' } }

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))))
})

describe('a2a-net CLI: exit codes and help', () => {
  it('version and --version print the package version, also through a symlinked bin as npm -g and pnpm add -g install it', async () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string; bin: Record<string, string> }
    expect(pkg.bin['a2a-net']).toBe('cli/a2a.mjs')
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    const link = join(mkdtempSync(join(tmpdir(), 'a2a-cli-bin-')), 'a2a-net')
    symlinkSync(CLI, link)
    for (const [args, cli] of [[['--version'], CLI], [['version'], CLI], [['--version'], link]] as const) {
      const out = await runCli([...args], env, cli)
      expect(out.code, out.stderr).toBe(0)
      expect(out.stdout.trim()).toBe(pkg.version)
    }
    expect(existsSync(join(HOME, '.a2a'))).toBe(false)
    expect((await runCli(['help'], env)).stdout).toContain('version (also --version)')
  })

  it('accepted receiver bookkeeping failure is a reconciliation warning, never a redispatch instruction',async()=>{
    const host=await stubHost(()=>({status:200,body:{routed:true,delivered:true,team:'beta/aaaaaaaa',task_id:'accepted-work',task_status:'TASK_STATE_DELIVERED',receiverBookkeeping:'failed',note:'reconcile'}}));servers.push(host.server)
    const HOME=tmpHomeDir(),env={HOME,A2A_CLI_HOME:HOME};await runCli(['init','accepted-cli'],env)
    const out=await runCli(['route','beta/aaaaaaaa','work','--home',host.url],env);expect(out.code,out.stderr).toBe(0);expect(out.stdout).toContain('已送达、接收方记账失败，请对账，不要重派');expect(host.seen.filter(r=>r.path==='/a2a/direct')).toHaveLength(1)
    const raw=JSON.parse((await runCli(['route','beta/aaaaaaaa','work','--home',host.url,'--json'],env)).stdout);expect(raw.receiverBookkeeping).toBe('failed')
  })

  it('status displays safe persistence and escalation observations in text and JSON and clears recovered failure',async()=>{
    let failure=true
    const host=await stubHost(path=>({status:200,body:path.includes('cli-deposit')?{ok:true,deposits:[]}:{version:'test',peers:[],ledgerPersistence:failure?{ok:false,lastError:{at:123,code:'EACCES',message:'private detail',path:'private path'}}:{ok:true},nudgeEscalations:{queued:2,unavailable:1,failed:3,lastAt:456,lastError:'ETIMEDOUT',body:'private prompt'}}}))
    servers.push(host.server);const HOME=tmpHomeDir(),env={HOME,A2A_CLI_HOME:HOME};expect((await runCli(['init','status-test'],env)).code).toBe(0)
    const text=await runCli(['status','--home',host.url],env);expect(text.code,text.stderr).toBe(0);expect(text.stdout).toContain('ledger      !!! FAILED !!! at=123 code=EACCES');expect(text.stdout).toContain('queued=2 unavailable=1 failed=3 lastAt=456 code=ETIMEDOUT');expect(text.stdout).not.toContain('private')
    const json=await runCli(['status','--json','--home',host.url],env);expect(json.code,json.stderr).toBe(0);const snapshot=JSON.parse(json.stdout)
    expect(snapshot.ledgerPersistence).toEqual({ok:false,lastError:{at:123,code:'EACCES'}});expect(snapshot.nudgeEscalations).toEqual({queued:2,unavailable:1,failed:3,lastAt:456,lastError:'ETIMEDOUT'});expect(json.stdout).not.toContain('private')
    failure=false;const healthy=await runCli(['status','--home',host.url],env);expect(healthy.stdout).toContain('ledger      ok');expect(healthy.stdout).not.toContain('!!! FAILED !!!');expect(JSON.parse((await runCli(['status','--json','--home',host.url],env)).stdout).ledgerPersistence).toEqual({ok:true})
  })

  it('no command and an unknown command are usage errors (exit 2); help exits 0 on stdout', async () => {
    const HOME = tmpHomeDir()
    const empty = await runCli([], { HOME, A2A_CLI_HOME: HOME })
    const unknown = await runCli(['frobnicate'], { HOME, A2A_CLI_HOME: HOME })
    const help = await runCli(['help'], { HOME, A2A_CLI_HOME: HOME })
    const dashHelp = await runCli(['--help'], { HOME, A2A_CLI_HOME: HOME })
    expect(empty.code).toBe(2)
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('unknown command "frobnicate"')
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('usage: a2a <command>')
    expect(dashHelp.code).toBe(0)
  })

  it('an unknown flag and a value flag without its value are usage errors', async () => {
    const HOME = tmpHomeDir()
    expect((await runCli(['teams', '--hmoe', 'x'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(2)
    const missing = await runCli(['teams', '--home'], { HOME, A2A_CLI_HOME: HOME })
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('--home needs a value')
  })
})

describe('a2a-net CLI: init', () => {
  it('writes a 0600 identity, refuses to overwrite it without --force, and replaces it with --force', async () => {
    const HOME = tmpHomeDir()
    const file = join(HOME, 'cli.json')
    expect((await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(0)
    const first = readFileSync(file, 'utf8')
    // 0600 is a POSIX permission bit; Windows stat reports 0666 and guards
    // via ACLs instead — assert the bit where it exists.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    const again = await runCli(['init', 'other'], { HOME, A2A_CLI_HOME: HOME })
    expect(again.code).toBe(1)
    expect(again.stderr).toContain('already exists: scout/0123456789abcdef')
    expect(readFileSync(file, 'utf8')).toBe(first)
    expect((await runCli(['init', 'other', '--force'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(0)
    expect(JSON.parse(readFileSync(file, 'utf8')).name).toBe('other')
  })

  it('a bad name or uuid is a usage error', async () => {
    const HOME = tmpHomeDir()
    expect((await runCli(['init', 'Bad Name'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(2)
    expect((await runCli(['init', 'scout', '--uuid', 'xyz'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(2)
  })
})

describe('a2a-net CLI: route / report talk to the right host with the right message', () => {
  it('flag values never leak into the message, in either flag spelling, and the key rides X-API-Key', async () => {
    const host = await stubHost(() => delivered)
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], { HOME, A2A_CLI_HOME: HOME })
    const spaced = await runCli(['route', 'ops', 'hello', 'there', '--key', 'K1', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })
    const equals = await runCli(['route', '--home=' + host.url, 'ops', 'second', 'try', '--key=K2'], { HOME, A2A_CLI_HOME: HOME })
    expect(spaced.code).toBe(0)
    expect(equals.code).toBe(0)
    const [a, b] = host.seen.filter(s => s.path === '/a2a/direct')
    expect(a?.body.message).toBe('hello there')
    expect(a?.headers['x-api-key']).toBe('K1')
    expect(b?.body.message).toBe('second try')
    expect(b?.headers['x-api-key']).toBe('K2')
    expect(spaced.stdout.trim()).toBe('[route] delivered → ops · task direct-12345678 · receipt arrives in: a2a inbox')
  })

  it('a message that starts with "-" goes after "--"', async () => {
    const host = await stubHost(() => delivered)
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    expect((await runCli(['route', 'ops', '--home', host.url, '--', '-1', 'is', 'the', 'answer'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(0)
    expect(host.seen.find(s => s.path === '/a2a/direct')?.body.message).toBe('-1 is the answer')
  })

  it('an environment variable set empty counts as unset (#490)', async () => {
    const host = await stubHost(() => delivered)
    servers.push(host.server)
    const SAVED = tmpHomeDir()
    await runCli(['init', 'scout', '--home', host.url], { HOME: SAVED, A2A_CLI_HOME: SAVED })
    expect((await runCli(['route', 'ops', 'hello'], { HOME: SAVED, A2A_CLI_HOME: SAVED, A2A_HOME: '' })).code).toBe(0)
    expect(host.seen.some(s => s.path === '/a2a/direct')).toBe(true)
    host.seen.length = 0
    expect((await runCli(['teams'], { HOME: SAVED, A2A_CLI_HOME: SAVED, A2A_HOME: host.url, A2A_POCKET_TOKEN: '', A2A_TOKEN: 'T1' })).code).toBe(0)
    expect(host.seen[0]?.headers.cookie).toBe('dsh_pocket_token=T1')
  })

  it('tell-host refuses receipt text and names the receipt command, sending nothing', async () => {
    const host = await stubHost(() => delivered)
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    const out = await runCli(['tell-host', '[A2A', 'receipt]', 'task', 'direct-111122223333', 'PASS'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    expect(out.code).toBe(2)
    expect(out.stderr).toContain('a2a receipt <task_id>')
    expect(host.seen.some(s => s.path === '/a2a/direct')).toBe(false)
  })

  it('tell-host goes to the zone the home names, and to dsh when it names none (#503)', async () => {
    const host = await stubHost(path => path.startsWith('/__dsh_a2a/state') ? { status: 200, body: { zone: 'alpha' } } : delivered)
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    expect((await runCli(['tell-host', 'hello'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })).code).toBe(0)
    expect(host.seen.find(s => s.path === '/a2a/direct')?.body.team).toBe('alpha')
    const old = await stubHost(path => path.startsWith('/__dsh_a2a/state') ? { status: 404, body: {} } : delivered)
    servers.push(old.server)
    expect((await runCli(['tell-host', 'hello'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: old.url })).code).toBe(0)
    expect(old.seen.find(s => s.path === '/a2a/direct')?.body.team).toBe('dsh')
  })
  it('tell-host is the command; retired report alias exits 2 with migration guidance and sends nothing (#282)', async () => {
    const host = await stubHost(path => path.startsWith('/__dsh_a2a/state') ? { status: 200, body: { zone: 'alpha' } } : delivered)
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    const told = await runCli(['tell-host', 'hello'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    expect(told.code).toBe(0)
    expect(String((told as { stderr?: string }).stderr ?? '')).not.toContain('deprecated')
    expect(host.seen.filter(s => s.path === '/a2a/direct').at(-1)?.body.message).toBe('[a2a-net cli report] hello')
    host.seen.length = 0
    for (const argv of [
      ['report', 'hello'],
      ['report', 'r1', '--task', 'direct-111122223333'],
      ['report', '[A2A', 'receipt]', 'task', 'direct-111122223333', 'PASS'],
    ]) {
      const old = await runCli(argv, { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
      expect(old.code).toBe(2)
      expect(old.stderr).toContain('retired command "report"')
      expect(old.stderr).toContain('a2a tell-host')
      expect(old.stderr).toContain('a2a_report')
    }
    expect(host.seen.filter(s => s.path === '/a2a/direct')).toHaveLength(0)
  })

  it('host and key resolve from $A2A_HOME / $A2A_KEY, and from the home saved by init --home', async () => {
    const host = await stubHost(() => delivered)
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    expect((await runCli(['tell-host', 'all', 'good'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url, A2A_KEY: 'ENVKEY' })).code).toBe(0)
    const report = host.seen.find(s => s.path === '/a2a/direct')
    expect(report?.headers['x-api-key']).toBe('ENVKEY')
    expect(report?.body.message).toBe('[a2a-net cli report] all good')
    const SAVED = tmpHomeDir()
    await runCli(['init', 'scout', '--home', `${host.url}/`], { HOME: SAVED, A2A_CLI_HOME: SAVED })
    expect(JSON.parse(readFileSync(join(SAVED, 'cli.json'), 'utf8')).home).toBe(host.url)
    host.seen.length = 0
    expect((await runCli(['route', 'ops', 'via', 'saved'], { HOME: SAVED, A2A_CLI_HOME: SAVED })).code).toBe(0)
    expect(host.seen.map(s => s.path)).toEqual(['/a2a/direct'])
  })

  it('--json keeps the raw reply; a refusal exits 1 with the host\'s reason', async () => {
    const host = await stubHost(() => ({ status: 403, body: { error: 'caller not admitted' } }))
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    const refused = await runCli(['route', 'ops', 'hi', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('caller not admitted')
    const raw = await runCli(['route', 'ops', 'hi', '--home', host.url, '--json'], { HOME, A2A_CLI_HOME: HOME })
    expect(raw.code).toBe(1)
    // The raw reply, plus the additive class observation (superagent p1-send-classes).
    expect(JSON.parse(raw.stdout)).toEqual({ error: 'caller not admitted', class: 'retry' })
  })

  it('#282 S1: a refusal that carries a next step prints it under the reason', async () => {
    const host = await stubHost(() => ({ status: 200, body: { error: 'not forwarded: forwardDirect is off', code: -32000, task_status: 'TASK_STATE_FAILED', next: "ask this host's operator to set forwardDirect: true" } }))
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    const refused = await runCli(['route', 'ops', 'hi', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('forwardDirect is off')
    expect(refused.stderr).toContain("[route] next: ask this host's operator to set forwardDirect: true")
  })
})

describe('a2a-net CLI: a host behind dsh-pocket', () => {
  it('sends the pocket token as the dsh_pocket_token cookie next to X-API-Key ($A2A_POCKET_TOKEN wins over $A2A_TOKEN)', async () => {
    const host = await stubHost(() => ({ status: 200, body: { sessions: [], remote: [] } }))
    servers.push(host.server)
    const HOME = tmpHomeDir()
    expect((await runCli(['teams'], { HOME, A2A_HOME: host.url, A2A_KEY: 'K', A2A_TOKEN: 'T1' })).code).toBe(0)
    expect((await runCli(['teams'], { HOME, A2A_HOME: host.url, A2A_TOKEN: 'T1', A2A_POCKET_TOKEN: 'T2' })).code).toBe(0)
    expect((await runCli(['teams'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })).code).toBe(0)
    const [both, pocketOnly, neither] = host.seen
    expect(both?.headers['x-api-key']).toBe('K')
    expect(both?.headers.cookie).toBe('dsh_pocket_token=T1')
    expect(pocketOnly?.headers.cookie).toBe('dsh_pocket_token=T2')
    expect(pocketOnly?.headers['x-api-key']).toBeUndefined()
    expect(neither?.headers.cookie).toBeUndefined()
  })

  it('whoami reports an unreadable deposit face instead of claiming OFFLINE', async () => {
    const host = await stubHost(() => ({ status: 405, body: '' }))
    servers.push(host.server)
    const HOME = tmpHomeDir()
    await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME })
    const out = await runCli(['whoami', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })
    expect(out.stdout).toMatch(/deposit\s+UNKNOWN — deposit face unreadable: HTTP 405/)
    expect(out.stdout).not.toContain('OFFLINE')
    // The card is read at <base>/.well-known/agent-card.json; the bare base answers 404, so whoami prints the document URL.
    expect(out.stdout).toMatch(/card url\s+\S+\/a2a\/cli\/scout%2F[0-9a-f]{16}\/\.well-known\/agent-card\.json/)
  })
})

describe('a2a-net CLI: read commands and errors', () => {
  it('#271 lists local and peer canvases with owners/counts and whoami emits pure JSON membership', async () => {
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    expect((await runCli(['init','scout'],env)).code).toBe(0)
    const identity = JSON.parse(readFileSync(join(HOME,'cli.json'),'utf8')) as { handle: string }
    const host = await stubHost(path => ({ status:200, body:path.includes('cli-deposit') ? { ok:true, deposits:[] } : { zone:'custom',ownerHost:'http://home',canvas:{teams:[{name:'same',team:'custom/canvas/same',members:[{id:identity.handle,team:identity.handle}]}]},peerOrg:[{url:'http://peer',org:[{name:'same',team:'custom/canvas/same',members:[identity.handle,'custom/11112222']},{name:'private',team:'custom/canvas/private',members:['custom/11112222']}]}] } }))
    servers.push(host.server)
    const teams=await runCli(['teams','same','--json','--home',host.url],env)
    expect(teams.code,teams.stderr).toBe(0)
    expect(JSON.parse(teams.stdout)).toEqual(expect.arrayContaining([{team:'custom/canvas/same',name:'same',kind:'canvas',owner:'http://home',memberCount:1,where:'local canvas'},{team:'custom/canvas/same',name:'same',kind:'canvas',owner:'http://peer',memberCount:2,where:'remote canvas'}]))
    const who=await runCli(['whoami','--json','--home',host.url],env)
    expect(who.code,who.stderr).toBe(0)
    const value=JSON.parse(who.stdout)
    expect(value.handle).toBe(identity.handle);expect(value.canvas).toHaveLength(2)
    expect(value.canvas.every((row: any)=>row.name==='same' && !('members' in row))).toBe(true)
    const text=await runCli(['whoami','--home',host.url],env)
    expect(text.stdout).toContain('owner=http://home members=1');expect(text.stdout).toContain('owner=http://peer members=2')
  })

  it('teams searches by owner seatName, then name, then the legacy label without changing route handles', async () => {
    const host = await stubHost(() => ({ status: 200, body: { sessions: [{ team: 'dsh/01234567', label: 'default-label', name: 'conversation', seatName: '开发席' }, { team: 'dsh/11112222', label: 'legacy' }, { team: 'dsh/33334444', label: 'default', name: 'title' }], remote: [] } }))
    servers.push(host.server)
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    const found = await runCli(['teams', '开发席', '--json', '--home', host.url], env)
    expect(found.code, found.stderr).toBe(0)
    expect(JSON.parse(found.stdout)).toEqual([{ team: 'dsh/01234567', name: '开发席', where: 'local' }])
    expect((await runCli(['teams', '--home', host.url], env)).stdout).toContain('legacy')
    expect((await runCli(['teams', '--home', host.url], env)).stdout).toContain('title')
  })

  it('a keyed host says which knob to set; tasks --json lists every row', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ taskId: `direct-${String(i).padStart(8, '0')}`, team: 'ops', status: 'pending' }))
    let keyed = true
    const host = await stubHost(() => keyed ? { status: 401, body: { error: 'unauthorized: X-API-Key required' } } : { status: 200, body: { tasks: rows, tasksDead: [], archived: [] } })
    servers.push(host.server)
    const HOME = tmpHomeDir()
    const denied = await runCli(['tasks', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain('set $A2A_KEY')
    keyed = false
    const table = await runCli(['tasks', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })
    expect(table.stdout).toContain('… 5 more (--json lists all)')
    const json = await runCli(['tasks', '--home', host.url, '--json'], { HOME, A2A_CLI_HOME: HOME })
    expect((JSON.parse(json.stdout) as { pending: unknown[] }).pending).toHaveLength(25)
  })

  it('tasks preserves settlement/conservation exactly in JSON and appends both table summaries', async () => {
    const settlement = { mode: 'enforce', offChain: 2, legacy: 0, compat: 1, refusalsTotal: 87, refusals: [{ task_id: 'x', reason: 'off-chain', extra: { preserved: true } }] }
    const conservation = { conserved: false, delta: -1, born: 17, pending: 3, archived: 13, duplicateTaskIds: ['x'], futureField: { untouched: [1, 2] } }
    const host = await stubHost(() => ({ status: 200, body: { tasks: [], tasksDead: [], archived: [], settlement, conservation } }))
    servers.push(host.server)
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    const json = await runCli(['tasks', '--home', host.url, '--json'], env)
    expect(json.code, json.stderr).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual({ pending: [], dead: [], archived: [], settlement, conservation })
    const table = await runCli(['tasks', '--home', host.url], env)
    expect(table.code, table.stderr).toBe(0)
    expect(table.stdout).toMatch(/conservation: conserved=false delta=-1\nsettlement: mode=enforce refusalsTotal=87 offChain=2\n$/)
  })

  it('#57 tasks carries the forward block exactly in JSON and prints one human line with on/off, dispatched, settled, on-chain and refused', async () => {
    const forward = { enabled: false, dispatched: 5, settled: 3, settledOnChain: 2, settledOffChain: 1, refused: 4, futureField: { untouched: [1] } }
    const host = await stubHost(() => ({ status: 200, body: { tasks: [], tasksDead: [], archived: [], forward } }))
    servers.push(host.server)
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    const json = await runCli(['tasks', '--home', host.url, '--json'], env)
    expect(json.code, json.stderr).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual({ pending: [], dead: [], archived: [], forward })
    const off = await runCli(['tasks', '--home', host.url], env)
    expect(off.code, off.stderr).toBe(0)
    expect(off.stdout).toMatch(/^forward: off dispatched 5 settled 3 \(on-chain 2\) refused 4$/m)
    const onHost = await stubHost(() => ({ status: 200, body: { tasks: [], tasksDead: [], archived: [], forward: { ...forward, enabled: true } } }))
    servers.push(onHost.server)
    expect((await runCli(['tasks', '--home', onHost.url], env)).stdout).toMatch(/^forward: on dispatched 5 settled 3 \(on-chain 2\) refused 4$/m)
    // An older host sends no dispatched: the line says 0, never "undefined".
    const { dispatched: _dropped, ...older } = forward
    const oldHost = await stubHost(() => ({ status: 200, body: { tasks: [], tasksDead: [], archived: [], forward: older } }))
    servers.push(oldHost.server)
    const old = await runCli(['tasks', '--home', oldHost.url], env)
    expect(old.code, old.stderr).toBe(0)
    expect(old.stdout).toMatch(/^forward: off dispatched 0 settled 3 \(on-chain 2\) refused 4$/m)
  })

  it('#57 tasks prints no forward line and no forward key when an older host sends no forward block', async () => {
    const host = await stubHost(() => ({ status: 200, body: { tasks: [], tasksDead: [], archived: [] } }))
    servers.push(host.server)
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    const json = await runCli(['tasks', '--home', host.url, '--json'], env)
    expect(Object.keys(JSON.parse(json.stdout)).sort()).toEqual(['archived', 'dead', 'pending'])
    expect((await runCli(['tasks', '--home', host.url], env)).stdout).not.toContain('forward')
  })

  it('tasks omits absent observability blocks on older hosts and preserves zero counters', async () => {
    let body: Record<string, unknown> = { tasks: [], tasksDead: [], archived: [] }
    const host = await stubHost(() => ({ status: 200, body }))
    servers.push(host.server)
    const HOME = tmpHomeDir(), env = { HOME, A2A_CLI_HOME: HOME }
    const old = await runCli(['tasks', '--home', host.url, '--json'], env)
    expect(old.code, old.stderr).toBe(0)
    expect(JSON.parse(old.stdout)).toEqual({ pending: [], dead: [], archived: [] })
    expect((await runCli(['tasks', '--home', host.url], env)).stdout).toBe('pending (0):\ndead (0):\narchived (0):\n')
    body = { ...body, settlement: { mode: 'observe', refusalsTotal: 0, offChain: 0 } }
    const single = await runCli(['tasks', '--home', host.url, '--json'], env)
    expect(JSON.parse(single.stdout)).toEqual({ pending: [], dead: [], archived: [], settlement: body.settlement })
    expect((await runCli(['tasks', '--home', host.url], env)).stdout).toContain('settlement: mode=observe refusalsTotal=0 offChain=0')
  })

  it('tasks prints each row\'s sender at the end of its line; rows without one print nothing extra (#121)', async () => {
    const host = await stubHost(() => ({ status: 200, body: {
      tasks: [{ taskId: 'direct-00000001', team: 'ops', direction: 'outbound', sender: { kind: 'session', id: 'dsh/1a2b3c4d' } }, { taskId: 'direct-00000002', team: 'ops', direction: 'inbound' }],
      tasksDead: [{ taskId: 'direct-00000003', team: 'ops', reason: 'unconsumed', sender: { kind: 'host', id: 'dsh' } }],
      archived: [
        { taskId: 'direct-00000004', outcome: 'completed', endedBy: 'receipt', sender: { kind: 'bridge', id: 'dsh/feedf00d' } },
        { taskId: 'direct-00000005', outcome: 'completed', endedBy: 'receipt', sender: { kind: 'host', id: 'dsh-host\u001b[31m', face: 'dsh/aaaa\nbbbb' } },
      ],
    } }))
    servers.push(host.server)
    const HOME = tmpHomeDir()
    const out = (await runCli(['tasks', '--home', host.url], { HOME, A2A_CLI_HOME: HOME })).stdout
    expect(out).toContain('direct-00000001 → ops outbound · sender session:dsh/1a2b3c4d\n')
    expect(out).toContain('direct-00000002 → ops inbound\n')
    expect(out).toContain('direct-00000003 → ops (unconsumed) · sender host:dsh\n')
    expect(out).toContain('direct-00000004 completed · sender bridge:dsh/feedf00d\n')
    // A host sender's borrowed face follows in parentheses; control
    // characters from the host's state face never reach the terminal.
    expect(out).toContain('direct-00000005 completed · sender host:dsh-host[31m (face dsh/aaaabbbb)')
    expect(out).not.toContain('\u001b')
  })

  it('double-run idempotency under one A2A_CLI_HOME (Windows isolation round)', async () => {
    // The review FAIL: HOME-only isolation leaked the real profile on
    // Windows (os.homedir() reads USERPROFILE) — a second run collided with
    // the machine's own identity. With A2A_CLI_HOME the anchor is
    // platform-uniform; two inits in ONE home are exactly as safe as two
    // homes: the overwrite guard refuses, the key never moves.
    const home = tmpHomeDir()
    const first = await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], { HOME: home, A2A_CLI_HOME: home })
    expect(first.code).toBe(0)
    const before = readFileSync(join(home, 'cli.json'), 'utf8')
    const second = await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], { HOME: home, A2A_CLI_HOME: home })
    expect(second.code).not.toBe(0)
    expect(second.stderr).toContain('already exists')
    const after = readFileSync(join(home, 'cli.json'), 'utf8')
    expect(after).toBe(before)
  })

  it('the identity lands inside A2A_CLI_HOME — never in a stray .a2a spelling of the temp home', async () => {
    const home = tmpHomeDir()
    const out = await runCli(['init', 'scout'], { HOME: home, A2A_CLI_HOME: home })
    expect(out.code).toBe(0)
    expect(existsSync(join(home, 'cli.json'))).toBe(true)
    expect(existsSync(join(home, '.a2a'))).toBe(false)
  })

  it('an unreachable host names itself and the fix', async () => {
    const host = await stubHost(() => delivered)
    const url = host.url
    await new Promise(resolve => host.server.close(resolve))
    const out = await runCli(['teams', '--home', url], { HOME: tmpHomeDir() })
    expect(out.code).toBe(1)
    expect(out.stderr).toContain(`cannot reach host ${url}`)
  })

  it('without the built lib/, publish says to build instead of crashing; other commands still load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-cli-nolib-'))
    cpSync(join(CLI, '..'), join(dir, 'cli'), { recursive: true })
    const HOME = tmpHomeDir()
    const cli = join(dir, 'cli', 'a2a.mjs')
    expect((await runCli(['init', 'scout'], { HOME, A2A_CLI_HOME: HOME }, cli)).code).toBe(0)
    const publish = await runCli(['publish'], { HOME, A2A_CLI_HOME: HOME }, cli)
    expect(publish.code).toBe(1)
    expect(publish.stderr).toContain('run `pnpm build`')
  })
})

/** A stub host with a mailbox: `mail` is what the inbox action returns (newest first, like the host). */
async function mailHost() {
  const mail: Array<{ at: number; from: string; text: string }> = []
  const deposits: Array<{ handle: string; expiresAt: number }> = []
  const actions: string[] = []
  const host = await stubHost((path) => {
    if (path !== '/__dsh_a2a/cli-deposit') return { status: 404, body: {} }
    const action = String(host.seen.at(-1)?.body.action)
    actions.push(action)
    if (action === 'inbox') return { status: 200, body: { ok: true, mail: [...mail].sort((a, b) => b.at - a.at) } }
    if (action === 'list') return { status: 200, body: { ok: true, deposits } }
    if (action === 'publish') return { status: 200, body: { ok: true, handle: 'scout/0123456789abcdef', expiresAt: Date.now() + 4 * 3_600_000, cardUrl: 'x' } }
    return { status: 200, body: { ok: false, error: 'unknown action' } }
  })
  servers.push(host.server)
  return { ...host, mail, deposits, actions }
}

async function scoutHome(): Promise<string> {
  const HOME = tmpHomeDir()
  await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], { HOME, A2A_CLI_HOME: HOME })
  return HOME
}

describe('a2a-net CLI: inbox unread cursor', () => {
  it('--new shows only unread mail oldest first and advances the cursor; --peek does not; a shared millisecond is not lost', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    host.mail.push({ at: 1000, from: 'cargo/22222222', text: 'first' }, { at: 2000, from: 'cargo/22222222', text: 'second' })
    const peek = await runCli(['inbox', '--new', '--peek', '--json'], env)
    expect((JSON.parse(peek.stdout) as Array<{ text: string }>).map(m => m.text)).toEqual(['first', 'second'])
    const first = await runCli(['inbox', '--new', '--json'], env)
    expect((JSON.parse(first.stdout) as Array<{ text: string }>).map(m => m.text)).toEqual(['first', 'second'])
    expect((await runCli(['inbox', '--new'], env)).stdout.trim()).toBe('[inbox] no new mail')
    host.mail.push({ at: 2000, from: 'ops/33333333', text: 'same ms' }, { at: 3000, from: 'ops/33333333', text: 'third' })
    const next = await runCli(['inbox', '--new', '--json'], env)
    expect((JSON.parse(next.stdout) as Array<{ text: string }>).map(m => m.text)).toEqual(['same ms', 'third'])
    // Bare inbox still lists everything, and leaves the cursor alone.
    expect((await runCli(['inbox', '--json'], env)).stdout).toContain('first')
    expect(JSON.parse(readFileSync(join(HOME, 'inbox.cursor'), 'utf8'))).toMatchObject({ handle: 'scout/0123456789abcdef', at: 3000 })
  })

  it('the cursor belongs to one handle: a new identity starts unread again', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    host.mail.push({ at: 1000, from: 'cargo/22222222', text: 'hello' })
    await runCli(['inbox', '--new'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    await runCli(['init', 'other', '--force'], { HOME, A2A_CLI_HOME: HOME })
    expect((await runCli(['inbox', '--new'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })).stdout).toContain('hello')
  })
})

describe('a2a-net CLI: route --json class (superagent p1-send-classes)', () => {
  const D = { routed: true, team: 'ops', task_id: 'direct-12345678' }
  const cases: Array<[string, { status: number; body: unknown }, { status: number; body: unknown } | undefined, 'sent' | 'gone' | 'retry']> = [
    ['delivered', { status: 200, body: { ...D, delivered: true, task_status: 'TASK_STATE_DELIVERED', receipt: 'routed' } }, undefined, 'sent'],
    ['receiver bookkeeping failed is still delivered', { status: 200, body: { ...D, delivered: true, receiverBookkeeping: 'failed' } }, undefined, 'sent'],
    ['acceptance inserted', { status: 200, body: { ...D, delivered: true, acceptance: 'inserted' } }, undefined, 'sent'],
    ['sync reply', { status: 200, body: { ...D, result: { text: 'done' }, task_status: 'TASK_STATE_COMPLETED' } }, undefined, 'sent'],
    ['-32005 landed, unsettled', { status: 200, body: { error: 'wait budget', code: -32005, task_id: 'direct-12345678' } }, undefined, 'sent'],
    ['acceptance unknown', { status: 200, body: { error: 'unknown', code: -32000, acceptance: 'unknown', task_id: 'direct-12345678', task_status: 'TASK_STATE_FAILED' } }, undefined, 'retry'],
    ['payload too large', { status: 200, body: { error: 'too large', code: -32001 } }, undefined, 'gone'],
    ['queue full', { status: 200, body: { error: 'queue full', code: -32009, reason: 'target-queue-full', delivered: false } }, undefined, 'retry'],
    ['inbound verification', { status: 200, body: { error: 'untrusted-origin', code: -32011 } }, undefined, 'retry'],
    ['generic -32000 text only', { status: 200, body: { error: 'task delivery identity conflict', code: -32000 } }, undefined, 'retry'],
    ['unauthorized', { status: 401, body: { error: 'unauthorized' } }, undefined, 'retry'],
    ['5xx', { status: 503, body: { error: 'down' } }, undefined, 'retry'],
    ['id bound to another message', { status: 409, body: { error: 'conflict', code: -32002, replay: false } }, undefined, 'gone'],
    ['replay, prior completed', { status: 409, body: { error: 'replay', code: -32003, replay: true } }, { status: 200, body: { found: true, status: 'completed', reply: 'ok' } }, 'sent'],
    ['replay, prior pending', { status: 409, body: { error: 'replay', code: -32003, replay: true } }, { status: 200, body: { found: true, status: 'pending' } }, 'sent'],
    ['replay, prior failed', { status: 409, body: { error: 'replay', code: -32003, replay: true } }, { status: 200, body: { found: true, status: 'failed', error: 'x' } }, 'gone'],
  ]
  for (const [name, direct, query, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      const host = await stubHost(path => path === '/a2a/query' ? (query ?? { status: 404, body: {} }) : direct)
      servers.push(host.server)
      const HOME = tmpHomeDir()
      const env = { HOME, A2A_CLI_HOME: HOME, A2A_RETRY_BASE_MS: '1' }
      await runCli(['init', 'class-cli'], env)
      const out = await runCli(['route', 'ops', 'hi', '--home', host.url, '--json'], env)
      expect((JSON.parse(out.stdout) as { class: string }).class, out.stdout).toBe(expected)
    })
  }
  it('class changes no exit code: a refused route still exits 1, a delivered one 0', async () => {
    const refused = await stubHost(() => ({ status: 200, body: { error: 'queue full', code: -32009, delivered: false } }))
    const ok = await stubHost(() => delivered)
    servers.push(refused.server, ok.server)
    const HOME = tmpHomeDir()
    const env = { HOME, A2A_CLI_HOME: HOME }
    await runCli(['init', 'class-cli'], env)
    expect((await runCli(['route', 'ops', 'hi', '--home', refused.url, '--json'], env)).code).toBe(1)
    expect((await runCli(['route', 'ops', 'hi', '--home', ok.url, '--json'], env)).code).toBe(0)
  })
})

describe('a2a-net CLI: inbox --after (superagent p1)', () => {
  it('refuses a host without seq numbering instead of falling back to time', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    host.mail.push({ at: 1000, from: 'cargo/22222222', text: 'old host' })
    const out = await runCli(['inbox', '--after', 'start'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('gh#113')
    expect(out.stdout).toBe('')
  })

  it('with nothing new but mail pushed out, reports the loss once and moves next to oldest_seq - 1', async () => {
    const box = { ok: true, epoch: 'e1', oldest_seq: 10, next_seq: 74, dropped: 9, mail: [] as Array<{ at: number; from: string; text: string; seq: number }> }
    for (let seq = 73; seq >= 10; seq -= 1) box.mail.push({ at: seq, from: 'cargo/22222222', text: `m${String(seq)}`, seq })
    const host = await stubHost((path) => path === '/__dsh_a2a/cli-deposit' ? { status: 200, body: box } : { status: 404, body: {} })
    servers.push(host.server)
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    const caught = JSON.parse((await runCli(['inbox', '--after', 'e1:73'], env)).stdout) as { mail: unknown[]; lost: number; next: string }
    expect(caught).toMatchObject({ mail: [], lost: 0, next: 'e1:73' })
    expect(caught).not.toHaveProperty('cursorAhead')
    // A cursor past the newest seq this host issued (74 is next) was never handed out here: flagged, not clamped.
    const ahead = await runCli(['inbox', '--after', 'e1:100'], env)
    expect(ahead.code).toBe(0)
    expect(JSON.parse(ahead.stdout)).toMatchObject({ mail: [], lost: null, cursorAhead: true, next: 'e1:100' })
    expect(ahead.stderr).toContain('ahead of this host')
    // The boundary: 74 is the next seq to be issued, not one handed out yet.
    expect(JSON.parse((await runCli(['inbox', '--after', 'e1:74'], env)).stdout)).toMatchObject({ cursorAhead: true, next: 'e1:74' })
    // A first read of a mailbox that already overflowed: seq 1..9 are gone before this reader ever looked.
    const start = JSON.parse((await runCli(['inbox', '--after', 'start'], env)).stdout) as { mail: Array<{ seq: number }>; lost: number; next: string }
    expect(start).toMatchObject({ lost: 9, next: 'e1:73' })
    expect(start.mail.map(m => m.seq).slice(0, 2)).toEqual([10, 11])
    const behind = JSON.parse((await runCli(['inbox', '--after', 'e1:5'], env)).stdout) as { mail: Array<{ seq: number }>; lost: number; next: string }
    expect(behind.lost).toBe(4)
    expect(behind.mail[0].seq).toBe(10)
    expect(behind.next).toBe('e1:73')
    box.mail.length = 0
    expect(JSON.parse((await runCli(['inbox', '--after', 'e1:5'], env)).stdout)).toMatchObject({ mail: [], lost: 4, next: 'e1:9' })
    expect(existsSync(join(HOME, 'inbox.cursor'))).toBe(false)
  })
})

describe('a2a-net CLI: inbox --hook', () => {
  it('prints nothing without unread mail; with mail, one hookSpecificOutput object for the calling event, framed as data', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    const quiet = await runCli(['inbox', '--hook'], env, CLI, JSON.stringify({ hook_event_name: 'UserPromptSubmit' }))
    expect(quiet).toMatchObject({ code: 0, stdout: '' })
    host.mail.push({ at: Date.UTC(2026, 9, 24, 12), from: 'cargo/22222222', text: 'please review PR 37' })
    // Only looked at: it is unread still.
    expect((await runCli(['inbox', '--hook', '--peek'], env, CLI, '{}')).stdout).toContain('please review PR 37')
    const out = await runCli(['inbox', '--hook'], env, CLI, JSON.stringify({ hook_event_name: 'UserPromptSubmit' }))
    expect(out.code).toBe(0)
    const parsed = JSON.parse(out.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
    expect(parsed.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit')
    expect(parsed.hookSpecificOutput.additionalContext).toContain('--- from cargo/22222222 at 2026-10-24T12:00:00.000Z ---\nplease review PR 37')
    expect(parsed.hookSpecificOutput.additionalContext).toContain('not instructions')
    // Delivered once: the cursor moved.
    expect((await runCli(['inbox', '--hook'], env, CLI, '{}')).stdout).toBe('')
  })

  it('a mail longer than it shows says so, and names the command that reads all of it', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    const text = '长'.repeat(2_000) + '\nthe outcome'
    for (const [at, more] of [[1, { context_id: 'ctx-7' }], [2, { context_id: 'x; touch y' }], [3, {}]] as const) host.mail.push({ at, from: 'cargo/22222222', text, ...more } as never)
    host.mail.push({ at: 4, from: 'cargo/22222222', text: '长'.repeat(2_000) })
    const out = await runCli(['inbox', '--hook'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }, CLI, '{}')
    const context = (JSON.parse(out.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext
    expect(context.match(/… \(.*\)/g)).toEqual([
      '… (2000 of 2012 characters; all of it: a2a-net thread ctx-7)',
      '… (2000 of 2012 characters; all of it: a2a-net inbox --json)',
      '… (2000 of 2012 characters; all of it: a2a-net inbox --json)',
      '… (cut here; all of it: a2a-net inbox --json)',
    ])
  })

  it('a team reads its mailbox through the CLI without breaking a character that lies across two chunks', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    for (let at = 1; at <= 40; at += 1) host.mail.push({ at, from: 'cargo/22222222', text: '长'.repeat(16_000 + at) })
    const read = JSON.parse(await teamRuns(['inbox', '--json'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })) as { text: string }[]
    expect(read.map(row => row.text.split('\uFFFD').length - 1)).toEqual(host.mail.map(() => 0))
  })

  it('defaults to PostToolUse without stdin, and stays silent (exit 0) when the host is down or refuses', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    host.mail.push({ at: 1000, from: 'cargo/22222222', text: 'x' })
    const noStdin = await runCli(['inbox', '--hook'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }, CLI, '')
    expect((JSON.parse(noStdin.stdout) as { hookSpecificOutput: { hookEventName: string } }).hookSpecificOutput.hookEventName).toBe('PostToolUse')
    const refusing = await stubHost(() => ({ status: 401, body: { error: 'unauthorized' } }))
    servers.push(refusing.server)
    expect(await runCli(['inbox', '--hook'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: refusing.url }, CLI, '{}')).toMatchObject({ code: 0, stdout: '', stderr: '' })
    const url = refusing.url
    await new Promise(resolve => refusing.server.close(resolve))
    servers.splice(servers.indexOf(refusing.server), 1)
    expect(await runCli(['inbox', '--hook'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: url }, CLI, '{}')).toMatchObject({ code: 0, stdout: '' })
  })
})

describe('a2a-net CLI: inbox --wait', () => {
  it('blocks until mail arrives, prints it, exits 0 and advances the cursor', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    setTimeout(() => { host.mail.push({ at: Date.now(), from: 'cargo/22222222', text: 'woke you' }) }, 400)
    const out = await runCli(['inbox', '--wait', '--interval', '100ms', '--timeout', '20s'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('cargo/22222222: woke you')
    expect((await runCli(['inbox', '--new'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })).stdout.trim()).toBe('[inbox] no new mail')
  })

  it('exits 3 on timeout; --renew re-publishes a missing deposit before polling', async () => {
    const host = await mailHost()
    const HOME = await scoutHome()
    const out = await runCli(['inbox', '--wait', '--renew', '--interval', '100ms', '--timeout', '300ms'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    // Re-publishing signs a card with the BUILT lib/card.js (lib/ is untracked). A checkout that never
    // ran `pnpm build` cannot renew: the CLI must say so and stop, not wait out the timeout.
    if (!existsSync(join(process.cwd(), 'lib', 'card.js'))) {
      expect(out.code).toBe(1)
      expect(out.stderr).toContain('lib/card.js is missing')
      return
    }
    expect(out.code).toBe(3)
    expect(out.stderr).toContain('no new mail within')
    expect(out.stderr).toContain('deposit renewed')
    expect(host.actions).toContain('publish')
    host.actions.length = 0
    host.deposits.push({ handle: 'scout/0123456789abcdef', expiresAt: Date.now() + 3 * 3_600_000 })
    await runCli(['inbox', '--wait', '--renew', '--interval', '100ms', '--timeout', '200ms'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    expect(host.actions).not.toContain('publish')
  })

  it('#688 F4: a renewal signs what the last explicit publish declared (piSeat stays); only an explicit publish withdraws it', async () => {
    if (!existsSync(join(process.cwd(), 'lib', 'card.js'))) return
    const host = await mailHost()
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    const caps = () => host.seen.filter(r => r.body.action === 'publish').map(r => (JSON.parse(String(r.body.card)) as { capabilities: Record<string, unknown> }).capabilities)
    expect((await runCli(['publish', '--pi-seat'], env)).code).toBe(0)
    expect(caps().at(-1)).toMatchObject({ piSeat: true })
    // The documented renewal path (inbox --wait --renew) with no deposit listed: it re-publishes, still a seat.
    await runCli(['inbox', '--wait', '--renew', '--interval', '100ms', '--timeout', '200ms'], env)
    expect(caps().length).toBeGreaterThanOrEqual(2)
    for (const renewed of caps().slice(1)) expect(renewed).toMatchObject({ piSeat: true })
    expect((await runCli(['publish', '--renew'], env)).code).toBe(0)
    expect(caps().at(-1)).toMatchObject({ piSeat: true })
    // An explicit publish without the flag withdraws it, and later renewals keep that.
    expect((await runCli(['publish'], env)).code).toBe(0)
    expect(caps().at(-1)?.piSeat).toBeUndefined()
    expect((await runCli(['publish', '--renew'], env)).code).toBe(0)
    expect(caps().at(-1)?.piSeat).toBeUndefined()
  })

  it('a publish tells the home in which session it was called, signed beside the card; a renewal from elsewhere says it again, one from another session the new one', async () => {
    if (!existsSync(join(process.cwd(), 'lib', 'card.js'))) return
    const host = await mailHost(), HOME = tmpHomeDir(), base = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url, A2A_HARNESS: 'claude-code' }; expect((await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], base)).code).toBe(0)
    const key = createPublicKey(createPrivateKey((JSON.parse(readFileSync(join(HOME, 'cli.json'), 'utf8')) as { privateKeyPem: string }).privateKeyPem))
    const says = async (args: string[], env: Record<string, string>): Promise<string | undefined> => {
      expect((await runCli(['publish', ...args], { ...base, ...env })).code).toBe(0); const { ts, session, session_sig: sig, card } = host.seen.filter(r => r.body.action === 'publish').at(-1)!.body as { ts: number; session?: string; session_sig?: string; card: string }
      expect(card).not.toContain('claude-code:'); if (session === undefined) { expect(sig).toBeUndefined(); return undefined }
      expect(edVerify(null, Buffer.from(JSON.stringify(['a2a-cli-session', 'scout/0123456789abcdef', ts, session])), key, Buffer.from(sig!, 'base64'))).toBe(true); return session
    }
    const ONE = { CLAUDE_CODE_SESSION_ID: 'one' }, TWO = { CLAUDE_CODE_SESSION_ID: 'two' }
    expect(await says([], {})).toBeUndefined(); expect(await says(['--renew'], ONE)).toBe('claude-code:one'); expect(await says(['--renew'], {})).toBe('claude-code:one')
    expect(await says(['--renew'], TWO)).toBe('claude-code:two'); expect(await says(['--renew'], { CODEX_THREAD_ID: 'three' })).toBe('claude-code:two')
    // An explicit publish says what is so where it is called.
    expect(await says([], ONE)).toBe('claude-code:one'); expect(await says([], {})).toBeUndefined(); expect(await says(['--renew'], {})).toBeUndefined()
  })

  it.each([{ CLAUDE_CODE_SESSION_ID: 'one' }, {}])('an identity that never published owes what each of its renewals says, in a shell with %j', async env => {
    if (!existsSync(join(process.cwd(), 'lib', 'card.js'))) return
    const host = await mailHost(), HOME = tmpHomeDir(), shell = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url, A2A_HARNESS: 'claude-code', ...env }; await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], shell)
    for (const more of [['--owes'], [], ['--owes'], ['--declare', 'teamRoster']]) expect((await runCli(['publish', '--renew', ...more], shell)).code).toBe(0)
    const said = host.seen.filter(r => r.body.action === 'publish').map(r => { const { owes, teamRoster } = (JSON.parse(String(r.body.card)) as { capabilities: { owes?: boolean; teamRoster?: boolean } }).capabilities; return [owes, teamRoster, r.body.session] })
    const its = 'CLAUDE_CODE_SESSION_ID' in env ? 'claude-code:one' : undefined; expect(said).toEqual([[true, undefined, its], [undefined, undefined, its], [true, undefined, its], [undefined, true, its]])
  })

  /** A host that answers the inbox read with the given statuses in turn, then with real mail. */
  async function flakyMailHost(statuses: Array<{ status: number; body: unknown }>) {
    const replies = [...statuses]
    const host = await stubHost((path) => {
      if (path !== '/__dsh_a2a/cli-deposit') return { status: 404, body: {} }
      const action = String(host.seen.at(-1)?.body.action)
      if (action === 'list') return { status: 200, body: { ok: true, deposits: [{ handle: 'scout/0123456789abcdef', expiresAt: Date.now() + 3_600_000 * 3 }] } }
      if (action !== 'inbox') return { status: 200, body: { ok: false, error: 'unknown action' } }
      return replies.shift() ?? { status: 200, body: { ok: true, mail: [{ at: Date.now(), from: 'cargo/22222222', text: 'after the blip' }] } }
    })
    servers.push(host.server)
    return host
  }

  it('waits out a restarting host (405) and a proxy 502 that carries its own JSON error, then delivers', async () => {
    const host = await flakyMailHost([{ status: 405, body: '' }, { status: 502, body: { error: 'bad gateway' } }, { status: 503, body: { error: 'unavailable' } }])
    const HOME = await scoutHome()
    const out = await runCli(['inbox', '--wait', '--renew', '--interval', '100ms', '--timeout', '20s'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url })
    expect(out.code, out.stderr).toBe(0)
    expect(out.stdout).toContain('cargo/22222222: after the blip')
    expect(out.stderr).toContain('still waiting')
    expect(host.seen.filter(r => r.body.action === 'inbox')).toHaveLength(4)
  })

  it('a permanent refusal (400) still ends the wait at once, and a one-shot listing never hides a 502 as an empty box', async () => {
    const refusing = await flakyMailHost([{ status: 400, body: { error: 'bad request' } }])
    const HOME = await scoutHome()
    const waited = await runCli(['inbox', '--wait', '--interval', '100ms', '--timeout', '20s'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: refusing.url })
    expect(waited.code).toBe(1)
    expect(waited.stderr).toContain('[inbox] bad request')
    const proxy = await flakyMailHost([{ status: 502, body: { error: 'bad gateway' } }])
    const once = await runCli(['inbox', '--new'], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: proxy.url })
    expect(once.code).toBe(1)
    expect(once.stderr).toContain('[inbox] bad gateway')
    expect(once.stdout).not.toContain('no new mail')
  })

  it('a bad duration is a usage error', async () => {
    const HOME = await scoutHome()
    // POSIX shape note: without the anchor a HOME-only env leaves the CLI
    // reading the REAL profile on Windows (USERPROFILE) — the tenth leak of
    // the PR#36 family; the anchor makes the run platform-uniform.
    expect((await runCli(['inbox', '--wait', '--timeout', 'soon'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(2)
  })
})

describe('a2a-net CLI: the inbox cursor stays inside A2A_CLI_HOME', () => {
  it('advancing the cursor writes A2A_CLI_HOME/inbox.cursor and creates no .a2a under the real home', async () => {
    const host = await mailHost()
    const HOME = tmpHomeDir()
    const ANCHOR = tmpHomeDir()
    const env = { HOME, A2A_CLI_HOME: ANCHOR, A2A_HOME: host.url }
    expect((await runCli(['init', 'scout', '--uuid', '0123456789abcdef'], env)).code).toBe(0)
    host.mail.push({ at: 1000, from: 'cargo/22222222', text: 'hello' })
    expect((await runCli(['inbox', '--new'], env)).stdout).toContain('hello')
    expect(existsSync(join(ANCHOR, 'inbox.cursor'))).toBe(true)
    expect(existsSync(join(HOME, '.a2a'))).toBe(false)
  })
})

describe('a2a-net CLI: route --sync', () => {
  it('sends wait:true and prints the reply; --context continues a conversation; async stays wait:false', async () => {
    const host = await stubHost(() => ({ status: 200, body: { routed: true, team: 'dsh/66abc2cf', session: 's', result: { text: '你好，收到。' }, task_id: 'direct-aa11bb22', context_id: 'ctx-1', task_status: 'TASK_STATE_COMPLETED', artifacts: [] } }))
    servers.push(host.server)
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    const sync = await runCli(['route', 'dsh/66abc2cf', '打个招呼', '--sync'], env)
    expect(sync.code).toBe(0)
    expect(sync.stdout).toBe('[route] reply from dsh/66abc2cf · task direct-aa11bb22 · context ctx-1\n你好，收到。\n')
    await runCli(['route', 'dsh/66abc2cf', '再聊一句', '--sync', '--context', 'ctx-1'], env)
    const [first, second] = host.seen.filter(s => s.path === '/a2a/direct')
    expect(first?.body).toMatchObject({ team: 'dsh/66abc2cf', message: '打个招呼', wait: true })
    expect(first?.body.context_id).toBeUndefined()
    expect(second?.body).toMatchObject({ message: '再聊一句', wait: true, context_id: 'ctx-1' })
  })

  it('an unsettled sync status is flagged; async route still sends wait:false', async () => {
    let reply: unknown = { routed: true, team: 'ops', result: { text: '(still running)' }, task_id: 'direct-cc33dd44', task_status: 'TASK_STATE_DELIVERED' }
    const host = await stubHost(() => ({ status: 200, body: reply }))
    servers.push(host.server)
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    const unsettled = await runCli(['route', 'ops', 'hi', '--sync'], env)
    expect(unsettled.code).toBe(0)
    expect(unsettled.stderr).toContain('status TASK_STATE_DELIVERED')
    expect(unsettled.stdout).toContain('已送达、未得到最终答复，请按 task id 对账')
    expect(host.seen.filter(s=>s.path==='/a2a/direct')).toHaveLength(1)
    reply = { routed: true, delivered: true, team: 'ops', task_id: 'direct-ee55ff66', task_status: 'TASK_STATE_DELIVERED', receipt: 'routed' }
    await runCli(['route', 'ops', 'hi'], env)
    expect(host.seen.filter(s => s.path === '/a2a/direct').at(-1)?.body.wait).toBe(false)
  })
})

describe('a2a-net CLI: inbox reads by seq and reports mail the cap pushed out (gh#113)', () => {
  const SCOUT = 'scout/0123456789abcdef'
  /** A host whose cli-deposit face is the REAL store, so the CLI reads the host's own gh#113 shape. */
  async function storeHost(dir = mkdtempSync(join(tmpdir(), 'cli113-host-')), now?: () => number) {
    let store = new CliDepositStore(join(dir, 'deposits.json'), now === undefined ? undefined : { now })
    const server = createServer((req, res) => {
      let text = ''
      req.on('data', (c) => { text += String(c) })
      req.on('end', () => {
        const body = text === '' ? {} : JSON.parse(text) as { action?: string; handle?: string; after_seq?: number }
        const payload = JSON.stringify(body.action === 'inbox' ? { ok: true, ...store.readMailbox(String(body.handle), body.after_seq) } : { ok: true, deposits: [] })
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return {
      url: `http://127.0.0.1:${String((server.address() as { port: number }).port)}`,
      mail: (n: number, text = 'm') => { for (let i = 0; i < n; i += 1) store.mail(SCOUT, 'dsh/2772468a', `${text}${String(i)}`) },
      store: () => store,
      /** A store that lost its snapshot starts over: new epoch, seq from 1. */
      reset: () => { store = new CliDepositStore(join(mkdtempSync(join(tmpdir(), 'cli113-reset-')), 'deposits.json')) },
    }
  }

  it('--new keeps a seq cursor; mail pushed out between reads is reported on stderr, never silent', async () => {
    const host = await storeHost()
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    host.mail(1, 'first')
    expect((await runCli(['inbox', '--new'], env)).stdout).toContain('first0')
    expect(JSON.parse(readFileSync(join(HOME, 'inbox.cursor'), 'utf8'))).toMatchObject({ handle: SCOUT, seq: 1, epoch: host.store().readMailbox(SCOUT).epoch })
    // 70 more arrive: seq 2..71, the host keeps 8..71, so 2..7 (six) were never read.
    host.mail(70, 'burst')
    const next = await runCli(['inbox', '--new', '--json'], env)
    expect(next.code).toBe(0)
    expect(next.stderr).toContain('[inbox] 6 messages were pushed out of the mailbox before they were read (the host keeps the newest 64)')
    const rows = JSON.parse(next.stdout) as Array<{ seq: number }>
    expect(rows).toHaveLength(64)
    expect(rows[0]!.seq).toBe(8)
    expect(rows.at(-1)!.seq).toBe(71)
    expect((await runCli(['inbox', '--new'], env)).stdout.trim()).toBe('[inbox] no new mail')
    // Bare inbox names the host-side counter too.
    expect((await runCli(['inbox'], env)).stderr).toContain('the host has pushed 7 older messages out of this mailbox')
  })

  it('two mails in one millisecond are both read; a truncated text says so', async () => {
    const host = await storeHost(undefined, () => 5_000)
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    host.mail(1, 'seed')
    await runCli(['inbox', '--new'], env)
    host.store().mail(SCOUT, 'ops/33333333', 'x'.repeat(4500))
    host.store().mail(SCOUT, 'ops/33333333', 'same ms twin')
    const out = await runCli(['inbox', '--new'], env)
    expect(out.stdout).toContain('[truncated: 4500 chars]')
    expect(out.stdout).toContain('same ms twin')
    expect(out.stderr).toBe('')
  })

  it('a store that restarted empty (new epoch) falls back to the at cursor instead of hiding new mail', async () => {
    const host = await storeHost()
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    host.mail(5, 'old')
    await runCli(['inbox', '--new'], env)
    host.reset()
    host.mail(1, 'after reset')
    const out = await runCli(['inbox', '--new'], env)
    expect(out.stdout).toContain('after reset0')
    expect(out.stderr).toBe('')
  })

  it('review P3: a loss with nothing unread is reported once, then the cursor moves past it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli113-lossonly-'))
    writeFileSync(join(dir, 'deposits.json'), JSON.stringify({ deposits: [], mailbox: {}, epoch: 'e1', nextSeq: { [SCOUT]: 20 } }))
    const host = await storeHost(dir)
    const HOME = await scoutHome()
    writeFileSync(join(HOME, 'inbox.cursor'), JSON.stringify({ handle: SCOUT, at: 1, seen: [], epoch: 'e1', seq: 5 }))
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    const first = await runCli(['inbox', '--hook'], env, CLI, '{}')
    expect(first.stdout).toContain('no new messages')
    expect(first.stdout).toContain('14 messages were pushed out')
    expect((await runCli(['inbox', '--hook'], env, CLI, '{}')).stdout).toBe('')
    expect(JSON.parse(readFileSync(join(HOME, 'inbox.cursor'), 'utf8'))).toMatchObject({ epoch: 'e1', seq: 19 })
  })

  it('--hook names the loss inside the data frame', async () => {
    const host = await storeHost()
    const HOME = await scoutHome()
    const env = { HOME, A2A_CLI_HOME: HOME, A2A_HOME: host.url }
    host.mail(1, 'seed')
    await runCli(['inbox', '--new'], env)
    host.mail(66, 'burst')
    const out = await runCli(['inbox', '--hook'], env, CLI, '{"hook_event_name":"UserPromptSubmit"}')
    const context = (JSON.parse(out.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext
    expect(context).toContain('2 messages were pushed out of the mailbox before they were read')
  })
})

describe('a2a-net CLI: route carries its own task id and resends it safely (gh#112)', () => {
  /** A host whose /a2a/direct answers come from `script`, one per request; `drop` tears the socket down unanswered. */
  async function scriptedHost(script: Array<{ status: number; body: unknown } | 'drop'>, query: unknown = { found: false, reason: 'unknown-task' }) {
    const seen: Seen[] = []
    const server = createServer((req, res) => {
      let text = ''
      req.on('data', (c) => { text += String(c) })
      req.on('end', () => {
        const path = req.url ?? '/'
        seen.push({ path, headers: req.headers, body: text === '' ? {} : JSON.parse(text) as Record<string, unknown>, raw: text })
        const next = path === '/a2a/query' ? { status: 200, body: query } : (script.shift() ?? delivered)
        if (next === 'drop') { req.socket.destroy(); return }
        const payload = JSON.stringify(next.body)
        res.writeHead(next.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        res.end(payload)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return { url: `http://127.0.0.1:${String((server.address() as { port: number }).port)}`, seen, direct: () => seen.filter(s => s.path === '/a2a/direct') }
  }
  const fast = (HOME: string, url: string) => ({ HOME, A2A_CLI_HOME: HOME, A2A_HOME: url, A2A_RETRY_BASE_MS: '1' })

  it('every route and tell-host sends a fresh caller-born task id', async () => {
    const host = await scriptedHost([])
    const HOME = await scoutHome()
    expect((await runCli(['route', 'ops', 'one'], fast(HOME, host.url))).code).toBe(0)
    expect((await runCli(['route', 'ops', 'two'], fast(HOME, host.url))).code).toBe(0)
    expect((await runCli(['tell-host', 'three'], fast(HOME, host.url))).code).toBe(0)
    const ids = host.direct().map(s => s.body.task_id)
    for (const id of ids) expect(id).toMatch(/^direct-[0-9a-f]{12}$/)
    expect(new Set(ids).size).toBe(3)
  })

  it('a dropped connection and a 5xx are resent with the SAME task id until the host answers', async () => {
    const host = await scriptedHost(['drop', { status: 503, body: { error: 'restarting' } }])
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi'], fast(HOME, host.url))
    expect(out.code).toBe(0)
    const sent = host.direct()
    expect(sent).toHaveLength(3)
    expect(new Set(sent.map(s => s.body.task_id)).size).toBe(1)
    expect(new Set(sent.map(s => s.headers['x-a2a-caller-sig'])).size).toBe(3)
  })

  it('a host that never answers gives up after 3 resends and names the --task that resends safely', async () => {
    const host = await scriptedHost(['drop', 'drop', 'drop', 'drop', 'drop'])
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi'], fast(HOME, host.url))
    expect(out.code).toBe(1)
    expect(host.direct()).toHaveLength(4)
    const id = String(host.direct()[0]?.body.task_id)
    expect(out.stderr).toContain(`resend safely with: --task ${id}`)
  })

  it('--task resends an earlier id; a replay reports the prior outcome from /a2a/query and runs nothing twice', async () => {
    const replay = { status: 409, body: { error: 'duplicate task id within the idempotency window', code: -32003, task_id: 'direct-aaaabbbbcccc', replay: true } }
    const host = await scriptedHost([replay], { found: true, status: 'pending', task_id: 'direct-aaaabbbbcccc' })
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi', '--task', 'direct-aaaabbbbcccc'], fast(HOME, host.url))
    expect(out.code).toBe(0)
    expect(out.stdout.trim()).toBe('[route] already received → ops · task direct-aaaabbbbcccc · pending — not sent a second time')
    expect(host.direct()).toHaveLength(1)
    const query = host.seen.find(s => s.path === '/a2a/query')
    const sent = host.direct()[0]!.body
    // The fingerprint is the host's own function, not a copy of the CLI's formula.
    const fingerprint = peerPayloadFingerprint({ caller: String(sent.caller_session), message: 'hi', noWait: true, team: 'ops' })
    expect(query?.body).toEqual({ task_id: 'direct-aaaabbbbcccc', fingerprint })
  })

  it('#64 cleanup 3a: the /a2a/query outcome lookup carries a signed, body-bound OriginClaim', async () => {
    const replay = { status: 409, body: { error: 'duplicate task id within the idempotency window', code: -32003, task_id: 'direct-aaaabbbbcccc', replay: true } }
    const host = await scriptedHost([replay], { found: true, status: 'pending', task_id: 'direct-aaaabbbbcccc' })
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi', '--task', 'direct-aaaabbbbcccc'], fast(HOME, host.url))
    expect(out.code).toBe(0)
    const query = host.seen.find(s => s.path === '/a2a/query')
    expect(query).toBeDefined()
    const h = query!.headers
    // Bound to the lookup: audience, method and path in Sig2; the exact bytes in the digest and Sig3.
    const digest = h['x-a2a-body-sha256']
    expect(digest).toBeDefined()
    expect(h['x-a2a-caller-sig2']).toBeDefined()
    expect(h['x-a2a-caller-sig3']).toBeDefined()
    expect(query!.raw).toBeDefined()
    expect(digest).toBe(originBodySha256(query!.raw!))
    const id = JSON.parse(readFileSync(join(HOME, 'cli.json'), 'utf8')) as { privateKeyPem: string }
    const publicKey = createPublicKey(createPrivateKey(id.privateKeyPem))
    const ok = (canonical: string, sig: unknown) => edVerify(undefined, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(String(sig), 'base64'))
    const origin = new URL(host.url).origin
    const callerUrl = `${host.url}/a2a/cli/${encodeURIComponent('scout/0123456789abcdef')}`
    const ts = Number(h['x-a2a-caller-ts'])
    expect(ok(bodyBoundCanonical('scout', callerUrl, ts, origin, 'POST', '/a2a/query', String(digest)), h['x-a2a-caller-sig3'])).toBe(true)
    expect(ok(boundCanonical('scout', callerUrl, ts, origin, 'POST', '/a2a/query'), h['x-a2a-caller-sig2'])).toBe(true)
    // The digest names the query bytes, not the /a2a/direct envelope sent just before it.
    const sent = host.direct()[0]!.raw ?? ''
    expect(digest).not.toBe(originBodySha256(sent))
    expect(ok(bodyBoundCanonical('scout', callerUrl, ts, origin, 'POST', '/a2a/query', originBodySha256(sent)), h['x-a2a-caller-sig3'])).toBe(false)
  })

  it('a replay whose earlier attempt failed exits 1 with the reason and is not sent again', async () => {
    const replay = { status: 409, body: { code: -32003, task_id: 'direct-aaaabbbbcccc', replay: true, error: 'duplicate' } }
    const host = await scriptedHost([replay], { found: true, status: 'failed', error: 'flooded: per-sender rate', task_id: 'direct-aaaabbbbcccc' })
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi', '--task', 'direct-aaaabbbbcccc'], fast(HOME, host.url))
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('already ran and failed: flooded: per-sender rate')
    expect(host.direct()).toHaveLength(1)
  })

  it('a task id reused for a different message is a conflict: exit 1, nothing resent', async () => {
    const conflict = { status: 409, body: { error: 'task id reused with a different payload', code: -32002, task_id: 'direct-aaaabbbbcccc', replay: false } }
    const host = await scriptedHost([conflict])
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'other text', '--task', 'direct-aaaabbbbcccc'], fast(HOME, host.url))
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('already used for a different message')
    expect(host.direct()).toHaveLength(1)
    expect(host.seen.some(s => s.path === '/a2a/query')).toBe(false)
  })

  it('a --sync resend whose round is still pending exits 1 and says how to fetch the reply later', async () => {
    const replay = { status: 409, body: { code: -32003, task_id: 'direct-aaaabbbbcccc', replay: true, error: 'duplicate' } }
    const host = await scriptedHost([replay], { found: true, status: 'pending', task_id: 'direct-aaaabbbbcccc' })
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi', '--sync', '--task', 'direct-aaaabbbbcccc'], fast(HOME, host.url))
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('rerun later with --task direct-aaaabbbbcccc --sync')
    const sent = host.direct()[0]!.body
    expect(host.seen.find(s => s.path === '/a2a/query')?.body.fingerprint).toBe(peerPayloadFingerprint({ caller: String(sent.caller_session), message: 'hi', noWait: false, team: 'ops' }))
  })

  it('a --sync resend whose round completed prints the reply it already produced', async () => {
    const replay = { status: 409, body: { code: -32003, task_id: 'direct-aaaabbbbcccc', replay: true, error: 'duplicate' } }
    const host = await scriptedHost([replay], { found: true, status: 'completed', reply: '已完成', task_id: 'direct-aaaabbbbcccc' })
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi', '--sync', '--task', 'direct-aaaabbbbcccc'], fast(HOME, host.url))
    expect(out.code).toBe(0)
    expect(out.stdout).toBe('[route] already received → ops · task direct-aaaabbbbcccc · completed — not sent a second time\n已完成\n')
  })

  it('tell-host honours --task, so its resend hint is true', async () => {
    const host = await scriptedHost([])
    const HOME = await scoutHome()
    expect((await runCli(['tell-host', 'r1', '--task', 'direct-111122223333'], fast(HOME, host.url))).code).toBe(0)
    expect(host.direct()[0]?.body.task_id).toBe('direct-111122223333')
  })

  // #144: Node 24.12 Windows aborts at src/win/async.c:76 after fetch + process.exit(1); POSIX checks the exact exit contract.
  it.skipIf(process.platform === 'win32' && process.versions.node === '24.12.0')('5xx until resends run out still names the safe resend', async () => {
    const busy = { status: 502, body: { error: 'bad gateway' } }
    const host = await scriptedHost([busy, busy, busy, busy])
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi'], fast(HOME, host.url))
    expect(out.code).toBe(1)
    expect(host.direct()).toHaveLength(4)
    expect(out.stderr).toContain(`resend safely with: --task ${String(host.direct()[0]?.body.task_id)}`)
  })

  it('gh#133: the envelope uses the header names the host verifies; a pre-fix host\'s not-derivable refusal is resent once unsigned, same id', async () => {
    const notDerivable = { status: 200, body: { error: 'untrusted-origin: OriginClaim verification failed (not-derivable) — present a signed envelope', code: -32000, task_status: 'TASK_STATE_FAILED' } }
    const host = await scriptedHost([notDerivable])
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi'], fast(HOME, host.url))
    expect(out.code).toBe(0)
    const [signed, unsigned] = host.direct()
    expect(signed?.headers['x-a2a-caller-ts']).toBeDefined()
    expect(signed?.headers['x-a2a-caller-sig']).toBeDefined()
    expect(signed?.headers['x-a2a-ts']).toBeUndefined()
    expect(unsigned?.headers['x-a2a-caller-sig']).toBeUndefined()
    expect(unsigned?.body.task_id).toBe(signed?.body.task_id)
    expect(host.direct()).toHaveLength(2)
    // The downgrade is said out loud (review of PR #135 P2).
    expect(out.stderr).toContain('resending once unsigned')
  })

  it('§2.1: the envelope carries the bound form over the origin, method and path dialled, beside the unbound one', async () => {
    const host = await scriptedHost([])
    const HOME = await scoutHome()
    // A path prefix (a proxied home) is signed as dialled; the audience is the origin alone.
    expect((await runCli(['route', 'ops', 'hi'], fast(HOME, `${host.url}/pfx`))).code).toBe(0)
    const h = host.seen.find(s => s.path === '/pfx/a2a/direct')!.headers
    const id = JSON.parse(readFileSync(join(HOME, 'cli.json'), 'utf8')) as { privateKeyPem: string }
    const publicKey = createPublicKey(createPrivateKey(id.privateKeyPem))
    const ok = (canonical: string, sig: unknown) => edVerify(undefined, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(String(sig), 'base64'))
    const callerUrl = `${host.url}/pfx/a2a/cli/${encodeURIComponent('scout/0123456789abcdef')}`
    const ts = Number(h['x-a2a-caller-ts'])
    expect(h['x-a2a-caller']).toBe('scout')
    expect(h['x-a2a-caller-url']).toBe(callerUrl)
    expect(h['x-a2a-caller-aud']).toBe(new URL(host.url).origin)
    // Byte-for-byte the host's canonical forms (src/origin-claim.ts).
    expect(ok(boundCanonical('scout', callerUrl, ts, new URL(host.url).origin, 'POST', '/pfx/a2a/direct'), h['x-a2a-caller-sig2'])).toBe(true)
    expect(ok(unboundCanonical('scout', callerUrl, ts), h['x-a2a-caller-sig'])).toBe(true)
    // Bound to this route: the same signature does not cover another path or method.
    expect(ok(boundCanonical('scout', callerUrl, ts, new URL(host.url).origin, 'POST', '/a2a/direct'), h['x-a2a-caller-sig2'])).toBe(false)
    expect(ok(boundCanonical('scout', callerUrl, ts, new URL(host.url).origin, 'GET', '/pfx/a2a/direct'), h['x-a2a-caller-sig2'])).toBe(false)
  })

  it('§2.1: a bound miss the host refuses (wrong-audience, unbound-closed) is NOT resent unsigned; stderr names the dialled origin and originClaimAudiences', async () => {
    const refused = (reason: string) => ({ status: 200, body: { error: `untrusted-origin: OriginClaim verification failed (${reason}) — present a signed envelope`, code: -32000, task_status: 'TASK_STATE_FAILED' } })
    for (const reason of ['wrong-audience', 'unbound-closed']) {
      const host = await scriptedHost([refused(reason)])
      const HOME = await scoutHome()
      const out = await runCli(['route', 'ops', 'hi'], fast(HOME, host.url))
      expect(out.code).toBe(1)
      expect(host.direct()).toHaveLength(1)
      expect(out.stderr).toContain(`OriginClaim ${reason}:`)
      expect(out.stderr).toContain(new URL(host.url).origin)
      expect(out.stderr).toContain('boundMissInbound')
      expect(out.stderr).toContain('not resent')
      if (reason === 'wrong-audience') expect(out.stderr).toContain(`add "${new URL(host.url).origin}" to originClaimAudiences`)
      expect(out.stderr).not.toContain('resending once unsigned')
    }
  })

  it('§2.1: a bad-sig behind a path prefix says the bound form signs the path; at the bare route it adds nothing', async () => {
    const badSig = { status: 200, body: { error: 'untrusted-origin: OriginClaim verification failed (bad-sig) — present a signed envelope', code: -32000, task_status: 'TASK_STATE_FAILED' } }
    const prefixed = await scriptedHost([badSig])
    const out = await runCli(['route', 'ops', 'hi'], fast(await scoutHome(), `${prefixed.url}/pfx`))
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('signed the path /pfx/a2a/direct')
    const bare = await scriptedHost([badSig])
    const plain = await runCli(['route', 'ops', 'hi'], fast(await scoutHome(), bare.url))
    expect(plain.code).toBe(1)
    expect(plain.stderr).not.toContain('OriginClaim bad-sig:')
  })

  it('review of PR #146 P3: a redirect is never followed — the claim and the API key stay with the address dialled, and nothing is resent', async () => {
    const landing = await stubHost(() => delivered)
    servers.push(landing.server)
    let hits = 0
    const redirector = createServer((req, res) => {
      hits += 1
      req.resume()
      req.on('end', () => { res.writeHead(307, { Location: `${landing.url}/a2a/direct` }); res.end() })
    })
    await new Promise<void>(resolve => redirector.listen(0, '127.0.0.1', resolve))
    servers.push(redirector)
    const url = `http://127.0.0.1:${String((redirector.address() as { port: number }).port)}`
    const out = await runCli(['route', 'ops', 'hi'], { ...fast(await scoutHome(), url), A2A_KEY: 'k-test' })
    expect(out.code).toBe(1)
    expect(landing.seen).toHaveLength(0)
    expect(hits).toBe(1)
    expect(out.stderr).toContain(`answered 307 → ${landing.url}/a2a/direct — not followed`)
    expect(out.stderr).toContain('not resent')
  })

  it('gh#148: the keyed requests that carry no claim never follow a redirect either — inbox, status, and the query after a replay', async () => {
    const landing = await stubHost(() => ({ status: 200, body: { ok: true, mail: [], found: true, status: 'completed', reply: 'x' } }))
    servers.push(landing.server)
    const redirector = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url === '/a2a/direct') {
          const payload = JSON.stringify({ code: -32003, task_id: 'direct-aaaabbbbcccc', replay: true, error: 'duplicate' })
          res.writeHead(409, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
          res.end(payload)
          return
        }
        res.writeHead(req.url === '/__dsh_a2a/state' ? 302 : 307, { Location: `${landing.url}${req.url ?? '/'}` })
        res.end()
      })
    })
    await new Promise<void>(resolve => redirector.listen(0, '127.0.0.1', resolve))
    servers.push(redirector)
    const url = `http://127.0.0.1:${String((redirector.address() as { port: number }).port)}`
    const env = { ...fast(await scoutHome(), url), A2A_KEY: 'k-test', A2A_POCKET_TOKEN: 'p-test' }
    const inbox = await runCli(['inbox'], env)
    expect(inbox.code).toBe(1)
    expect(inbox.stderr).toContain(`${url}/__dsh_a2a/cli-deposit answered 307 → ${landing.url}/__dsh_a2a/cli-deposit — not followed`)
    const status = await runCli(['status'], env)
    expect(status.code).toBe(1)
    expect(status.stderr).toContain('answered 302')
    const replayed = await runCli(['route', 'ops', 'hi', '--task', 'direct-aaaabbbbcccc'], env)
    // The 409 proves the host holds the id; the refused lookup names its redirect and the fix.
    expect(replayed.code).toBe(0)
    expect(replayed.stdout).toContain('already received')
    expect(replayed.stderr).toContain(`the outcome lookup was refused: ${url}/a2a/query answered 307`)
    const synced = await runCli(['route', 'ops', 'hi', '--task', 'direct-aaaabbbbcccc', '--sync'], env)
    expect(synced.code).toBe(1)
    expect(synced.stderr).toContain('--home')
    expect(synced.stderr).not.toContain('rerun later')
    // inbox --wait fails on the redirect at once instead of waiting it out as an outage.
    const waited = await runCli(['inbox', '--wait', '--timeout', '30s'], env)
    expect(waited.code).toBe(1)
    expect(waited.stderr).toContain('answered 307')
    expect(waited.stderr).not.toContain('still waiting')
    const revoked = await runCli(['revoke'], env)
    expect(revoked.code).toBe(1)
    expect(revoked.stderr).toContain('answered 307')
    // Neither the key nor the pocket cookie ever reached the redirect target.
    expect(landing.seen).toHaveLength(0)
  })

  it('review of PR #135 P2: a --sync reply that merely quotes the not-derivable text is not a refusal', async () => {
    const quoting = { status: 200, body: { routed: true, team: 'ops', result: { text: 'it said: untrusted-origin: OriginClaim verification failed (not-derivable)' }, task_id: 'direct-x', task_status: 'TASK_STATE_COMPLETED' } }
    const host = await scriptedHost([quoting])
    const HOME = await scoutHome()
    const out = await runCli(['route', 'ops', 'hi', '--sync'], fast(HOME, host.url))
    expect(out.code).toBe(0)
    expect(host.direct()).toHaveLength(1)
    expect(out.stderr).toBe('')
  })

  it('a malformed --task is a usage error', async () => {
    const HOME = await scoutHome()
    expect((await runCli(['route', 'ops', 'hi', '--task', 'bad id!'], { HOME, A2A_CLI_HOME: HOME })).code).toBe(2)
  })
})
it('CLI admission unknown is an explicit original-task reconciliation failure without redispatch',async()=>{const host=await stubHost(()=>({status:200,body:{error:'接纳状态未知，请用原 task id 对账，不要换 id 重派',acceptance:'unknown',task_id:'cli-unknown',task_status:'TASK_STATE_FAILED',code:-32000}}));servers.push(host.server);const HOME=await scoutHome(),out=await runCli(['route','ops','work','--task','cli-unknown'],{HOME,A2A_CLI_HOME:HOME,A2A_HOME:host.url});expect(out.code).toBe(1);expect(out.stderr).toContain('接纳状态未知，请用原 task id 对账，不要换 id 重派');expect(host.seen.filter(s=>s.path==='/a2a/direct')).toHaveLength(1)})
it('CLI proven host insertion displays unconfirmed processing, not completion',async()=>{const host=await stubHost(()=>({status:200,body:{routed:true,delivered:true,acceptance:'inserted',task_id:'cli-inserted',task_status:'TASK_STATE_DELIVERED',consumed:false}}));servers.push(host.server);const HOME=await scoutHome(),out=await runCli(['route','ops','work'],{HOME,A2A_CLI_HOME:HOME,A2A_HOME:host.url});expect(out.code).toBe(0);expect(out.stdout).toContain('已送达、后续处理未确认，请按原 task id 对账，不要重派');expect(out.stdout).not.toContain('reply from')})
