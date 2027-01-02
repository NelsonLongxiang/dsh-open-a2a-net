/** One disposable guest of verify-terminal-peers.mjs. No outside homes, identities, agents or model calls. */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { apply } from '../lib/index.js'
import { encodePublicKey, signCard } from '../lib/card.js'
import { CanvasStore } from '../lib/canvas-store.js'
import { CliDepositStore } from '../lib/cli-deposit.js'
import { JoinedSessions } from '../lib/joined-store.js'
import { signOriginClaim } from '../lib/origin-claim.js'
import { PairedPeers } from '../lib/paired-peers.js'
import { PEER_PATH } from '../lib/terminal/peer.js'
import { refused } from '../lib/terminal/protocol.js'
import { mcpClient, terminalFixture } from './terminal-test-holder.mjs'
import { viewer } from './terminal-view-fixture.mjs'

const name = process.argv[2], idle = process.argv[3] === '--idle'
assert(['alpha', 'beta'].includes(name) && hostname() === name && process.env.DSH_HOME === '/tmp/fixture')
const host = name === 'alpha', port = 18128, team = 'alpha/canvas/handoff'
const local = 'http://127.0.0.1:' + port
const a = 'http://198.18.17.1:' + port, b = 'http://198.18.17.2:' + port
const here = host ? a : b, there = host ? b : a
let home = process.env.DSH_HOME
const disk = '/tmp/team', file = f => home + '/a2a/' + f
const { resolveHost, direct, run } = terminalFixture('/dsh/packages')
const link = 'isolated-fixture-only', cli = 'cli/a2a.mjs', apiKey = randomUUID()
const node = generateKeyPairSync('ed25519')
mkdirSync(home)
mkdirSync(file(''))
mkdirSync(disk)
writeFileSync(file('node-key.pem'), node.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
const book = new CliDepositStore(file('cli-deposits.json'))
function user(label) {
  const dir = '/tmp/' + label
  const env = { ...process.env, A2A_HOME: local, A2A_CLI_HOME: dir, A2A_CLAIM_AUDIENCE: here, A2A_KEY: apiKey }
  execFileSync(process.execPath, [cli, 'init', label, '--harness', host ? 'claude-code' : 'codex'], { env })
  const { handle, name, privateKeyPem } = JSON.parse(readFileSync(dir + '/cli.json', 'utf8'))
  const key = createPrivateKey(privateKeyPem)
  const card = signCard({ name, team: handle, session: name, capabilities: { route: true, async: true },
    expiresAt: Date.now() + (idle ? 1_800_000 : 600_000) }, key)
  assert(book.deposit(JSON.stringify(card)).ok)
  return { env, key, info: { handle, key: card.publicKey } }
}
const me = user(host ? 'alice' : 'bob'), visitor = !host && user('visitor'), outsider = !host && user('outsider')
const emit = data => console.log('@@' + JSON.stringify(data))
emit({ name, node: encodePublicKey(node.publicKey), ...me.info, visitor: visitor?.info, outsider: outsider?.info })
let remote, address, lost = false, cursor, sent, retry, prefix, counter = 0
const seen = () => readFileSync(disk + '/seen', 'utf8').trim().split('\n')
const stops = []
const original = 'a'.repeat(32)
const piece = 'factory-report'
const sample = 'ghp_' + 'fixture'.repeat(3)
let view
const grant = { ok: true, work: 'h-' + 'b'.repeat(32), piece: 'held-' + 'c'.repeat(15), openedFrom: 'd'.repeat(66) }
let released = 0, recovered = 0, stoppedId
const keys = (seq, text) => ({ epoch: 2, seq, text, requestId: randomUUID() })
const ticks = value => Array.from(value.matchAll(/^TICK_(\d{3})\r?$/gm), m => Number(m[1]))

async function boot(ctx, agent, peer) {
  remote = peer
  assert(new PairedPeers(file('paired-peers.json')).add({
    id: 'pair_0123456789abcdef', name: peer.name, baseUrl: there, team: peer.name, publicKey: peer.node,
    audiences: [there], verifiedCallerUrls: [there],
    review: { by: 'browser-owner', at: new Date().toISOString(), basis: 'pairing-confirmation' },
  }).ok)
  const id = String(agent.id), roster = new CanvasStore(file('canvas.json'))
  new JoinedSessions(file('joined.json')).add(id)
  roster.create('handoff')
  assert(roster.addMember('handoff', id))
  assert(roster.addMember('handoff', me.info.handle))
  const entry = { peer: there }
  if (host) {
    // Exercise the real lease API with a synthetic disk. No LayerFS mount or persisted versions here.
    const member = who => who.handle === peer.handle && who.publicKey === peer.key &&
      who.via?.home === there && who.via?.pairId === 'pair_0123456789abcdef'
    ctx.provide('a2aTerminalWorkspaces', {
      async attach(canvas, who, work) {
        assert.equal(canvas, team)
        assert.equal(who.handle, me.info.handle)
        assert.equal(work, original)
        let bound
        return {
          root: disk, piece, notice: '接手的人能把这里的内容存成他自己的一版',
          bindTerminal(value) { assert(!bound); bound = value },
          async verify(actor) { return !released && (actor.handle === me.info.handle || member(actor)) },
          async stopped(event) {
            assert.equal(event.address, bound)
            assert.equal(event.work, original)
            assert.equal(event.opener, me.info.handle)
            assert(member(event.by) && member(event.hand))
            assert.equal(event.epoch, 2)
            assert.equal(event.reason, 'closed')
            assert.deepEqual(event.leftovers, [])
            assert(!released && event.current() && !ctx.terminals.list(agent).length)
            if (idle) {
              assert.equal(event.via, 'idle')
              assert(Number.isSafeInteger(event.idleMs) && event.idleMs >= 600000 && event.requiredMs === 600000)
            } else {
              assert.equal(event.via, 'named')
              assert.equal(event.nominee, peer.handle)
            }
            await wait(10)
            assert(event.current())
            stops.push({ address: bound, member: event.hand.handle, epoch: event.epoch, basis: event.via, lines: seen() })
            stoppedId = event.requestId
            return grant
          },
          release() { released++ },
        }
      },
      async stopReceipt(canvas, who, ref) {
        assert.equal(canvas, team)
        assert(member(who) && ref.address === address && ref.requestId === stoppedId)
        assert.equal(released, 1)
        recovered++
        return grant
      },
    })
    roster.create('other')
    assert(roster.addMember('other', peer.outsider.handle, there))
    assert(roster.addMember('other', peer.visitor.handle, there))
    assert(roster.addMember('handoff', peer.handle, there))
    assert(roster.addMember('handoff', peer.visitor.handle, there))
    // The third public key is known and trusted for Bash but this actor is absent from alpha's team.
    const remoteKeys = Object.fromEntries([peer, peer.visitor, peer.outsider].map(p => [p.handle, p.key]))
    writeFileSync(file('shared-terminals.json'), JSON.stringify({
      on: true, ownerRead: true, backend: resolveHost('dsh-terminal-bash'), lifetimeMs: idle ? 900_000 : 240_000, memoryMiB: 256,
      teams: { [team]: { agent: id, disk: true, trusted: [me.info.handle, ...Object.keys(remoteKeys)], remoteKeys } },
    }))
  } else {
    assert(roster.addMember('handoff', outsider.info.handle))
    writeFileSync(file('shared-terminals.json'), JSON.stringify({ on: true, teams: { [team]: entry } }))
  }
  await ctx.plugin((await direct('host/webserver')).default, { host: '127.0.0.1', port })
  apply(ctx, {
    apiKey, agentName: name, team: name, session: name + '-session', sessionNodes: true, teamScope: true, dshHome: home,
    peerHost: new URL(here).hostname, peerPort: port,
    originClaimUrl: here, originClaimPinnedKeys: true, originClaimWindow: false, linkKeys: { [there]: link },
    announce: true, forwardDirect: true, peers: [], delegates: [], peerAllowlist: [], referralLearning: false,
    routeTimeoutMs: 4000, flushTimeoutMs: 4000, cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 2000,
    remoteRowsTtlMs: 100, cardTtlMs: 172_800_000, stateColdRowsTtlMs: 5000,
  })
}

async function command(act, args = {}, who = me) {
  const params = [cli, 'terminal', act, ...(act === 'start' ? [] : [address]), ...(host ? [] : ['--host', there])]
  for (const [k, v] of Object.entries(args)) params.push(k === 'requestId' ? '--request-id' : '--' + k, String(v))
  const result = await promisify(execFile)(process.execPath, params, { env: who.env, timeout: 30_000 })
    .catch(e => { if (e.code !== 1 || !e.stdout) throw e; return e })
  return JSON.parse(result.stdout)
}

async function impersonate(signer) {
  const url = a + PEER_PATH, raw = JSON.stringify({ act: 'read', address, host: a, requestId: randomUUID() })
  const handle = me.info.handle, ts = Date.now(), callerUrl = local + '/a2a/cli/' + encodeURIComponent(handle)
  const sig = signer && signOriginClaim({ method: 'POST', url: b + '/a2a/terminal', body: raw },
    { caller: 'bob', callerUrl, privateKey: signer, now: ts, unbound: false })['X-A2A-Caller-Sig3']
  const body = JSON.stringify({ nonce: randomUUID(), raw, url: callerUrl, handle, ts, sig })
  const response = await fetch(url, { method: 'POST', body, headers: {
    'X-API-Key': link, ...signOriginClaim({ url, method: 'POST', body }, { caller: name, callerUrl: here,
      privateKey: node.privateKey, now: ts, unbound: false }),
  } })
  assert.equal(response.status, 404)
  assert.deepEqual((await response.json()).reply, refused('not-found'))
}

async function remove(handle) {
  const response = await fetch(local + '/__dsh_a2a/canvas', { method: 'POST', headers: { 'X-API-Key': apiKey },
    body: JSON.stringify({ action: 'remove-member', name: 'handoff', id: handle }) })
  assert((await response.json()).ok)
}

const ok = reply => { assert(reply.ok, reply.code); return reply }
const steps = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
const first = JSON.parse((await steps.next()).value)
assert.equal(first.phase, 'boot')
const setup = (ctx, agent) => boot(ctx, agent, first.data)
// Both comparisons have the A2A plugin and the same memberships. Only the second makes terminal calls.
const fixture = home
home = '/tmp/control'
mkdirSync(file(''), { recursive: true })
for (const f of ['node-key.pem', 'cli-deposits.json']) copyFileSync(fixture + '/a2a/' + f, file(f))
const baseline = await run(disk, undefined, setup)
home = fixture
const exercised = await run(disk, async (ctx, agent, resumeStream) => {
  const client = !host && mcpClient(cli, me.env)
  if (client) await client.start()
  emit({ phase: 'boot' })
  const request = (name, args) => client.call(name, { address, host: there, ...args })
  const call = async (...args) => ok(await request(...args))
  const phases = {
    async start() {
      const result = ok(await command('start', { team, folder: '.', work: original, ...(!idle && { next: remote.handle }), text:
        'export A2A_TEST_PRIVATE=kept; echo A-$$ > seen; echo ' + sample + '; echo READY-$$' }))
      address = result.address
      assert.equal(result.diskNotice, '接手的人能把这里的内容存成他自己的一版')
      assert.equal(result.epoch, 1)
      const origin = Number(process.hrtime.bigint() / 1_000_000n)
      view = viewer({ local, home, team, address, apiKey, opener: me.info.handle, piece,
        secrets: [original, grant.work, grant.piece, grant.openedFrom, sample] })
      await view.opened(idle)
      return { address, origin }
    },
    async take(id) {
      address = id.address
      assert.equal((await command('read', {}, outsider)).code, 'not-found')
      await impersonate(outsider.key)
      await impersonate()
      assert.equal((await command('read', {}, visitor)).hand, remote.handle)
      assert.equal((await command('take', { epoch: 1 }, visitor)).code, 'not-your-turn')
      const read = await call('read')
      assert.match(read.screen.text, /READY-\d+/)
      const elapsed = () => Number(process.hrtime.bigint() / 1_000_000n) - id.origin
      if (idle) {
        assert.equal((await request('take', { epoch: 1 })).code, 'not-your-turn')
        console.log('PASS original CLI exited. No nomination. Waiting with the real 600 s default.')
        await wait(Math.max(0, 595000 - elapsed()))
        assert.equal((await request('take', { epoch: 1 })).code, 'not-your-turn')
        assert(elapsed() < 600000)
        console.log('PASS nonwriter refused at ' + elapsed() + ' ms.')
        await wait(Math.max(0, 600100 - elapsed()))
      }
      const taken = await call('take', { epoch: 1 })
      console.log('PASS took the same Bash at ' + elapsed() + ' ms via ' + (idle ? 'idle' : 'named') + '.')
      assert.equal(taken.epoch, 2)
      assert.equal(taken.hand, me.info.handle)
      assert.match(taken.screen.text, /READY-\d+/)
      console.log('PASS nonmember, impersonator and carrier alone all not-found. Unnominated member denied. Verified hand took epoch 2.')
    },
    async 'lose-receipt'() {
      await view.transferred(remote.handle)
      assert(new CliDepositStore(file('cli-deposits.json')).get(me.info.handle))
      console.log('PASS original CLI exited and remains registered.')
      await remove(remote.visitor.handle)
      assert.equal((await command('type', { epoch: 1, seq: 1, text: 'echo old >> seen' })).code, 'not-your-turn')
      // In this disposable guest only, lose one peer reply after a real send and ledger commit.
      const end = ServerResponse.prototype.end
      ServerResponse.prototype.end = function (body, ...args) {
        if (this.req.url !== PEER_PATH) return end.call(this, body, ...args)
        ServerResponse.prototype.end = end
        assert.equal(JSON.parse(body).reply.outcome, 'sent')
        lost = true
        return this.destroy()
      }
    },
    async recover() {
      sent = keys(1, 'echo B-$$-$A2A_TEST_PRIVATE >> seen; echo DELIVERED-$$')
      const lost = await request('type', sent)
      assert.equal(lost.code, 'no-receipt')
      assert.equal(lost.requestId, sent.requestId)
      const read = ok(await command('read', { check: sent.requestId }))
      assert.equal(read.receipt.outcome, 'sent')
      assert.match(read.screen.text, /DELIVERED-\d+/)
      assert.equal(read.nextSeq, 2)
      assert.equal((await command('read', {}, visitor)).code, 'not-found')
      console.log('PASS socket dropped after commit. no-receipt, checked original request, sent and nextSeq 2. Removed visitor immediately denied.')
    },
    async 'check-receipt'() {
      assert(lost)
      assert.equal(seen().length, 2)
    },
    async watch() {
      await call('type', keys(2,
        'for ((i=1;i<=66;i++)); do printf "TICK_%03d\\n" "$i"; echo "$i" > progress; sleep 1; done; echo FINISHED-$$'))
      const read = await call('read')
      cursor = read.screen.cursor
      prefix = read.screen.text
      assert(cursor && ticks(prefix).length > 0)
    },
    async offline() {
      retry = keys(3, 'echo C-$$-$A2A_TEST_PRIVATE >> seen; echo LAST-$$')
      const down = await request('type', retry)
      assert.equal(down.code, 'not-sent')
      assert.equal(down.requestId, retry.requestId)
      console.log('PASS unreachable before connect, not-sent.')
    },
    async progress() {
      const current = Number(readFileSync(disk + '/progress'))
      assert(current > counter)
      counter = current
      assert.equal(seen().length, 2)
      console.log('PASS independent Bash progress during outage, tick ' + counter)
    },
    async resume() {
      let all = prefix, pages = 0
      for (; pages < 48; pages++) {
        const read = pages === 0 ? ok(await command('read', { count: 7, after: cursor, check: retry.requestId }))
          : await call('read', { count: 7, after: cursor })
        if (!pages) assert.equal(read.receipt.outcome, 'not-recorded')
        assert.equal(read.nextSeq, 3)
        assert(!read.screen.gap && read.screen.cursor)
        all += read.screen.text
        cursor = read.screen.cursor
        if (!read.screen.more) {
          if (/FINISHED-\d+/.test(all)) break
          await wait(500)
        }
      }
      assert.match(all, /FINISHED-\d+/)
      assert.deepEqual(ticks(all), Array.from({ length: 66 }, (_, i) => i + 1))
      assert.equal((await call('type', retry)).outcome, 'sent')
      assert.equal((await call('type', retry)).outcome, 'sent')
      const last = await call('read', { after: cursor, check: retry.requestId })
      assert.equal(last.receipt.outcome, 'sent')
      assert.match(last.screen.text, /LAST-\d+/)
      console.log('PASS read --after and --check, 66 ticks exactly once across ' + (pages + 1) + ' reads. Retried same input twice.')
    },
    async verify() {
      const pid = seen()[0].slice(2)
      assert.match(pid, /^\d+$/)
      assert.deepEqual(seen(), ['A-' + pid, 'B-' + pid + '-kept', 'C-' + pid + '-kept'])
      console.log('PASS same Bash PID ' + pid + ', variable retained. One effect per input.')
      // Lose the signed stop reply only after verifying the authority saw the complete private grant.
      const end = ServerResponse.prototype.end
      ServerResponse.prototype.end = function (body, ...args) {
        if (this.req.url !== PEER_PATH) return end.call(this, body, ...args)
        ServerResponse.prototype.end = end
        const { reply } = JSON.parse(body)
        assert.equal(reply.reason, 'closed')
        assert.deepEqual(reply.grant, grant)
        return this.destroy()
      }
    },
    async stop() {
      const requestId = randomUUID()
      assert.equal((await request('stop', { requestId })).code, 'no-receipt')
      const plain = await call('read')
      assert(!Object.hasOwn(plain, 'grant'))
      const checked = ok(await command('read', { check: requestId }))
      assert.equal(checked.receipt.outcome, 'closed')
      assert.deepEqual(checked.grant, grant)
      const stopped = await call('stop', { requestId })
      assert.equal(stopped.reason, 'closed')
      assert.deepEqual(stopped.grant, grant)
      assert(!Object.hasOwn(stopped, 'handoff'))
      const ledger = await call('ledger', { limit: 100 })
      assert(!ledger.running)
      for (const secret of [original, grant.work, grant.piece, grant.openedFrom]) assert(!JSON.stringify([plain, ledger]).includes(secret))
      assert.equal(ledger.entries.filter(e => e.act === 'stop' && e.outcome === 'closed').length, 1)
      assert.equal(ledger.entries.filter(e => e.outcome === 'taken').length, 1)
      assert.deepEqual(ledger.entries.filter(e => e.outcome === 'sent').map(e => e.seq).sort(), [1, 2, 3])
      assert(!existsSync(file('terminal-ledger.sqlite')))
      console.log('PASS stopped remotely. Host ledger has one transfer and three sends. No beta ledger.')
    },
    async remove() {
      await view.closed(remote.handle)
      assert.equal(ctx.terminals.list(agent).length, 0)
      assert.deepEqual(stops, [{ address, member: remote.handle, epoch: 2, basis: idle ? 'idle' : 'named', lines: seen() }])
      assert(!Object.hasOwn(ok(await command('read', { check: stoppedId })), 'grant'))
      assert.equal(recovered, 2)
      assert.equal(released, 1)
      console.log('PASS lost stop reply. One callback and release. Only the signer recovered the private grant via check and replay.')
      assert(!readFileSync(file('terminal-ledger.sqlite')).includes('A2A_TEST_PRIVATE'))
      await remove(remote.handle)
    },
    async removed() {
      for (const [act, args] of [['read'], ['type', retry], ['take', { epoch: 2 }], ['stop'], ['ledger']]) {
        assert.equal((await request(act, args)).code, 'not-found')
      }
      assert.equal(stops.length, 0)
      console.log('PASS all five actions not-found after removal.')
    },
  }
  try {
    for await (const line of steps) {
      const { phase, data } = JSON.parse(line)
      assert(Object.hasOwn(phases, phase))
      emit({ phase, result: await phases[phase](data) })
    }
  } finally {
    resumeStream()
    if (client) await client.end()
  }
}, setup)
assert.deepEqual(exercised, baseline)
