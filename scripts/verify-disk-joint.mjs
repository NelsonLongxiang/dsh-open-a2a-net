/** #1789. Real cross-home terminal and disk. Run via verify-disk-pair.mjs with fresh isolated homes. */
import assert from 'node:assert/strict'
import { verifyStop } from './verify-disk-stop.mjs'
import { reader } from './disk-owner-client.mjs'
import { randomUUID } from 'node:crypto'
import { open, opendir, readFile, readdir, truncate, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { inspectCleanup } from '../lib/disk/cleanup.js'
import { setTimeout as delay } from 'node:timers/promises'
import { PairedPeers } from '../lib/paired-peers.js'

const team = 'desk/canvas/trial'
const good = r => { assert.equal(r?.ok, true, r?.code ?? 'no private answer'); return r }
const atFile = r => r.at.replace('@', '/sub/note@')
const baseline = 'before\n'
const same = /^before\nalpha-(\d+)\nbeta-\1-kept\n$/
const idleMs = 4500
const notice = '接手的人能把这里的内容存成他自己的一版'
const readNote = async (who, at) => good(await who.call('look', { at })).text
const onlyPrivate = response => {
  assert.ok(!('grant' in response) && !JSON.stringify(response).match(/"h-[a-f0-9]{32}"/))
}

async function untilFile(file, test) {
  const until = Date.now() + 6500
  do {
    const data = await readFile(file, 'utf8')
    if (test.test(data)) return data
    await delay(50)
  } while (Date.now() < until)
  throw Error('No matching content at the end of a Bash write')
}

export async function joint({ owner, side, portA, portB, pause, modules, kind, send, read, log }) {
  const idle = kind !== 'joint-named', lose = kind === 'joint-lost'
  const me = await side.actor(owner ? 'alpha' : 'beta', owner ? 'claude-code' : 'codex')
  const name = owner ? 'desk' : 'other'
  send('card', { origin: side.origin, key: side.key, handle: me.handle, publicKey: me.publicKey })
  const peer = await read('card')
  assert.equal(peer.origin, 'http://127.0.0.1:' + (owner ? portB : portA))
  assert.ok(typeof peer.key === 'string' && typeof peer.publicKey === 'string')
  assert.ok(peer.key !== side.key && peer.publicKey !== me.publicKey)
  assert.match(peer.handle, owner ? /^beta\/[a-f0-9]{16}$/ : /^alpha\/[a-f0-9]{16}$/)
  const file = n => join(side.home, 'a2a', n)
  const other = owner ? 'other' : 'desk'
  const list = new PairedPeers(file('paired-peers.json'))
  assert.equal(list.add({ id: 'pair_62c1581be47ad105', name: other, baseUrl: peer.origin, team: other, publicKey: peer.key,
    audiences: [peer.origin], verifiedCallerUrls: [peer.origin],
    review: { by: 'browser-owner', at: new Date().toISOString(), basis: 'pairing-confirmation' },
  }).ok, true)
  const info = owner ? { modules, opener: me.handle, holder: peer.handle, key: peer.publicKey, idleMs: idle ? idleMs : 600000 } : {}
  const configure = quotaMiB => side.configure({ quotaMiB, ownerRead: kind === 'joint-quota',
    guests: { [peer.origin]: { key: peer.key, members: { [peer.handle]: peer.publicKey } } } })
  if (owner) {
    await configure()
  } else {
    await side.configure({ authority: { origin: peer.origin, key: peer.key } })
    await writeFile(file('shared-terminals.json'), JSON.stringify({ on: true, teams: { [team]: { peer: peer.origin } } }), { flag: 'wx' })
  }
  await side.start(peer, false, false, info)
  await me.publish()
  await side.canvas('create')
  await side.canvas('add-member', me.handle)
  send('published')
  await read('published')
  await side.inspect(peer, peer.handle)
  log('online', { node: process.version, independent: true, name, hand: idle ? 'idle' : 'named' })
  const cmd = async (...args) => JSON.parse(await me.invoke(['terminal', ...args, ...owner ? [] : ['--host', peer.origin]]))
  if (owner) {
    await side.canvas('add-member', peer.handle, peer.origin)
    const page = kind === 'joint-quota' ? reader(side.home, side.origin, team) : undefined
    assert.equal(await side.jointStep('bind-joint'), 'bound')
    const first = good(await me.call('write', { at: 'story/sub/note', ifVersion: null, text: baseline }))
    send('seed', { at: first.at, version: first.version })
    await read('has-read')
    const opened = good(await me.call('open', { piece: 'story', from: first.at.replace('/sub/note@', '@'), ifVersion: first.version }))
    const original = { work: opened.work }
    const note = join(opened.path, 'sub', 'note')
    await writeFile(join(opened.path, 'sibling'), 'unpublished by alpha')
    let address, snapshot, status
    const mcp = me.terminal()
    await mcp.start()
    try {
      const started = good(await mcp.call('start', { team, folder: 'sub', work: opened.work,
        ...idle ? {} : { next: peer.handle } }))
      assert.ok(started.diskNotice === notice || started.notice.includes(notice))
      address = started.address
      assert.equal(started.hand, me.handle)
      assert.equal(started.epoch, 1)
      assert.equal((await me.call('save', original)).code, 'busy')
      const a = good(await mcp.call('type', { address, epoch: 1, seq: 1,
        text: 'export DISK_JOINED=kept; printf "alpha-%s\\n" "$$" >> note' }))
      assert.equal(a.outcome, 'sent')
      await untilFile(note, /^before\nalpha-\d+\n$/)
    } finally {
      // The original interactive client is gone. Keep its membership and the host that owns Bash.
      await mcp.end(idle)
    }
    const disconnect = Date.now()
    log('opener-offline', { exited: true, abrupt: idle, liveHost: true })
    send('offline', { address })
    await read('wrote')
    snapshot = await untilFile(note, same)
    send('observed')
    if (lose) {
      await read('lost')
      status = await side.jointStep('verify-joint')
      assert.deepEqual(status, { active: 0, turns: 0 })
      await side.stop()
      const down = Date.now()
      send('down')
      await read('seen-down')
      await delay(Math.max(0, pause - (Date.now() - down)))
      const downtime = Date.now() - down
      await side.start(peer, false, false, {})
      send('up', { downtime })
    }
    if (kind === 'joint-quota') {
      await read('held')
      const observed = await page.section('drafts')
      assert.equal(observed.items.length, 2)
      const originalDraft = observed.items.find(row => row.member === me.handle)
      const handoff = observed.items.find(row => row.member === peer.handle)
      assert.equal(originalDraft.piece, 'story')
      assert.equal(originalDraft.state, 'dirty')
      assert.equal(handoff.state, 'pending')
      assert.equal(handoff.source, 'handoff')
      const wire = JSON.stringify(observed)
      assert.doesNotMatch(wire, /h-[0-9a-f]{32}/)
      for (const value of [opened.work, 'unpublished by alpha', 'kept\n']) assert.equal(wire.includes(value), false)
      assert.doesNotMatch(wire, /beta-\d+-kept/)
      const pad = join(side.directory, 'quota-fixture.bin')
      await writeFile(pad, '', { flag: 'wx' })
      await truncate(pad, 4 * 2 ** 20)
      await configure(4)
      const ledger = () => readdir(join(side.directory, 'requests'))
      const existing = await ledger()
      const drafts = await readdir(join(side.directory, 'handoffs'))
      assert.equal(drafts.length, 1)
      const report = async () => (await page.list()).items[0]
      const full = await report()
      assert.equal(full.level, 'full')
      assert.equal(full.limitBytes, 4 * 2 ** 20)
      assert.equal((await page.section('files')).items.length, 1)
      const safe = await page.section('drafts')
      assert.equal(safe.items.find(row => row.member === me.handle).state, 'unknown')
      assert.equal(safe.items.find(row => row.member === peer.handle).state, 'pending')
      assert.equal((await page.request('disk/file', { team, at: first.at })).status, 507)
      const after = await report()
      assert.equal(after.breakdown.traces, full.breakdown.traces)
      assert.equal(after.breakdown.receipts, full.breakdown.receipts)
      log('owner-held', { dirty: 1, pending: 1, full: true, fullLive: 'unknown', extraTraceBytes: 0, extraReceiptBytes: 0 })
      send('full')
      await read('denied-at-limit')
      assert.deepEqual(await ledger(), existing)
      assert.deepEqual(await readdir(join(side.directory, 'handoffs')), drafts)
      assert.equal(await readFile(note, 'utf8'), snapshot)
      await configure(16)
      send('room')
    }
    const saved = await read('saved')
    const away = Date.now() - disconnect
    assert.equal(saved.member, peer.handle)
    assert.equal(await readFile(note, 'utf8'), snapshot)
    assert.equal(await readFile(join(opened.path, 'sibling'), 'utf8'), 'unpublished by alpha')
    if (!lose) status = await side.jointStep('verify-joint')
    assert.deepEqual(status, { active: 0, turns: 0 })
    const ledger = good(await cmd('ledger', address, '--limit', '100'))
    onlyPrivate(ledger)
    verifyStop(ledger, address, [me.handle, peer.handle])
    for (const outcome of ['taken', 'closed']) {
      const row = ledger.entries.filter(v => v.outcome === outcome)
      assert.equal(row.length, 1)
      assert.equal(row[0].actor, peer.handle)
    }
    assert.equal(ledger.entries.filter(e => e.outcome === 'sent').length, 2)
    assert.equal(await readNote(me, atFile(saved)), snapshot)
    assert.equal(await readNote(me, saved.at.replace('@', '/sibling@')), 'unpublished by alpha')
    assert.equal((await me.call('close', original)).code, 'dirty')
    await writeFile(note, snapshot + 'alpha returned\n')
    const mine = good(await me.call('save', original))
    assert.equal(mine.member, me.handle)
    assert.equal(new Set([first.version, saved.version, mine.version]).size, 3)
    if (kind === 'joint-reader') {
      // One business close. The host must keep real readers alive, including
      // a directory handle on the root, and continue after the last release.
      const requestId = randomUUID()
      const file = await open(note, 'r')
      const folder = await open(join(opened.path, 'sub'), 'r')
      const root = await opendir(dirname(opened.path))
      const observed = async () => (await inspectCleanup(side.directory)).find(r => r.requestId === requestId)
      try {
        const answer = good(await me.call('close', { ...original, requestId }))
        assert.equal(answer.closed, false)
        assert.equal(answer.version, mine.version)
        assert.equal(answer.requestId, requestId)
        assert.equal(answer.cleanup.state, 'queued')
        assert.equal(answer.cleanup.requestId, requestId)
        assert.equal(answer.cleanup.heldBy, 'file')
        send('recorded')
        await delay(3400)
        const custody = await observed()
        assert.equal(custody.state, 'queued')
        assert.equal(custody.confirmedAt, null)
        assert.equal(custody.requestedAt, answer.cleanup.requestedAt)
        assert.equal(custody.version, mine.version)
        assert.equal(await file.readFile('utf8'), snapshot + 'alpha returned\n')
        assert.equal((await folder.stat()).isDirectory(), true)
        log('live-readers', { fileIntact: true, directoryIntact: true, rootHeld: true, queued: true })
      } finally { await file.close(); await folder.close(); await root.close() }
      // No second CLI command and no call to the disk service. Inspect the
      // local receipt, bounded by the coordinator's independent deadline.
      const end = performance.now() + 9000
      let release = await observed()
      while (release?.state !== 'closed' && performance.now() < end) {
        await delay(250)
        release = await observed()
      }
      assert.equal(release.state, 'closed')
      assert.equal(release.version, mine.version)
      assert.ok(release.confirmedAt > release.requestedAt)
      assert.equal(release.elapsedMs, release.confirmedAt - release.requestedAt)
      await assert.rejects(readdir(opened.path))
      log('auto-confirmed', { elapsedMs: release.elapsedMs, oneClose: true, originalRequest: true })
    } else {
      const closed = good(await me.call('close', original))
      assert.equal(closed.closed, true)
      assert.equal(closed.version, mine.version)
    }
    assert.equal(await readNote(me, first.at), baseline)
    assert.equal(await readNote(me, atFile(mine)), snapshot + 'alpha returned\n')
    assert.equal(await readNote(me, atFile(saved)), snapshot)
    assert.equal(new Set([first.version, saved.version, mine.version]).size, 3)
    if (page) {
      const listed = await page.section('files')
      assert.equal(listed.items.length, 4)
      assert.equal(listed.items.filter(row => row.member === peer.handle).length, 2)
      assert.equal(listed.items.filter(row => row.member === me.handle).length, 2)
      assert.equal((await page.section('versions')).items.length, 3)
      assert.deepEqual((await page.section('conflicts')).items, [])
      assert.deepEqual((await page.section('drafts')).items, [])
      assert.equal((await page.file(first.at)).text, baseline)
      assert.equal((await page.file(atFile(saved))).text, snapshot)
      assert.equal((await page.file(atFile(mine))).text, snapshot + 'alpha returned\n')
      log('owner-after', { files: 4, versions: 3, conflicts: 0, drafts: 0, readAll: true })
    }
    send('returned', { at: mine.at, version: mine.version })
    await read('verified')
    assert.deepEqual(await readdir(join(side.directory, 'open')), [])
    const histories = join(side.directory, 'versions')
    const counts = []
    for (const entry of await readdir(histories)) counts.push((await readdir(join(histories, entry))).length)
    assert.deepEqual(counts.sort(), [1, 2])
    assert.equal((await readdir(join(side.directory, 'handoffs'))).filter(x => x.endsWith('.json')).length, 0)
    await side.canvas('remove-member', peer.handle)
    send('removed')
    await read('denied')
    log('paired-owner', { stop: 'dsh', callback: 'host', independent: true, openerExited: true, abrupt: idle, away,
      sameBash: true, stoppedByHolder: true, ledger: true, sibling: true, ...status, hand: idle ? 'idle' : 'named',
      initial: first.version, own: mine.version, peer: saved.version, counts, drivesReleased: true })
  } else {
    const first = await read('seed')
    assert.equal(await readNote(me, first.at), baseline)
    send('has-read')
    const { address } = await read('offline')
    const screen = good(await cmd('read', address))
    assert.equal(screen.hand, peer.handle)
    onlyPrivate(screen)
    if (idle) {
      assert.equal((await cmd('take', address, '--epoch', '1')).code, 'not-your-turn')
      await delay(idleMs + 100)
    }
    const taken = good(await cmd('take', address, '--epoch', '1'))
    assert.equal(taken.hand, me.handle)
    assert.equal(taken.epoch, 2)
    onlyPrivate(taken)
    const typed = good(await cmd('type', address, '--epoch', '2', '--seq', '1', '--text',
      'printf "beta-%s-%s\\n" "$$" "$DISK_JOINED" >> note'))
    assert.equal(typed.outcome, 'sent')
    send('wrote')
    await read('observed')
    const id = randomUUID()
    const stop = () => cmd('stop', address, '--request-id', id)
    let downtime
    if (lose) {
      await stop() // Discard the entire first answer and keep only our preselected request ID.
      send('lost')
      await read('down')
      const offline = await me.call('look', { at: first.at })
      assert.ok(['unavailable', 'unresolved'].includes(offline.code))
      send('seen-down')
      downtime = (await read('up')).downtime
      assert.ok(downtime >= pause)
    }
    // Unlike a second stop, read --check cannot possibly issue a shutdown. Query first on a lost reply.
    const recover = () => cmd('read', address, '--check', id)
    let original
    if (lose) {
      const checked = good(await recover())
      assert.equal(checked.receipt?.act, 'stop')
      assert.equal(checked.receipt?.outcome, 'closed')
      original = good(checked.grant)
    }
    const result = good(await stop())
    assert.equal(result.reason, 'closed')
    assert.equal(result.running, false)
    const grant = good(result.grant)
    assert.equal(grant.openedFrom, first.version)
    assert.match(grant.work, /^h-[a-f0-9]{32}$/)
    onlyPrivate(good(await cmd('ledger', address)))
    if (lose) assert.deepEqual(grant, original)
    assert.deepEqual(Object.keys(grant).sort(), ['ok', 'openedFrom', 'piece', 'work'])
    const confirmed = good(await recover())
    assert.equal(confirmed.receipt?.outcome, 'closed')
    assert.deepEqual(confirmed.grant, grant)
    onlyPrivate(good(await cmd('read', address)))
    const wrong = good(await cmd('read', address, '--check', randomUUID()))
    assert.equal(wrong.receipt?.outcome, 'not-recorded')
    onlyPrivate(wrong)
    const own = { work: grant.work }
    const submit = { ...own, requestId: randomUUID() }
    if (kind === 'joint-quota') {
      send('held')
      await read('full')
      assert.equal((await me.call('save', submit)).code, 'quota')
      assert.equal((await me.call('close', own)).code, 'dirty')
      assert.deepEqual(good(await recover()).grant, grant)
      send('denied-at-limit')
      await read('room')
    }
    assert.equal((await me.call('close', own)).code, 'dirty')
    const saved = good(await me.call('save', submit))
    if (kind === 'joint-quota') {
      assert.deepEqual(await me.call('save', submit), saved)
      log('quota-handoff', { full: 'quota', untouched: true, receiptPreserved: true, savedOnce: true })
    }
    assert.equal(saved.member, me.handle)
    assert.equal(saved.piece, grant.piece)
    const receipt = good(await me.call('look', { check: submit.requestId }))
    assert.equal(receipt.kind, 'receipt')
    assert.equal(receipt.check, submit.requestId)
    assert.equal(receipt.at, saved.at)
    assert.equal(receipt.version, saved.version)
    onlyPrivate(receipt)
    const report = good(await me.call('look', { at: atFile(receipt) }))
    assert.equal(report.version, saved.version)
    assert.match(report.text, same)
    assert.equal(good(await me.call('close', own)).closed, true)
    onlyPrivate(good(await stop()))
    const after = good(await recover())
    assert.equal(after.receipt?.outcome, 'closed')
    assert.equal(after.grantError, 'not-found')
    onlyPrivate(after)
    const mine = await readNote(me, atFile(saved))
    assert.match(mine, same)
    assert.equal(await readNote(me, saved.at.replace('@', '/sibling@')), 'unpublished by alpha')
    assert.equal(mine, report.text)
    log('checked-save', { exactReceipt: true, verifiedBeforeClose: true, privateIdHidden: true })
    send('saved', { member: saved.member, at: saved.at, version: saved.version })
    if (kind === 'joint-reader') await read('recorded')
    const otherVersion = await read('returned')
    assert.equal(await readNote(me, first.at), baseline)
    assert.equal(await readNote(me, atFile(otherVersion)), mine + 'alpha returned\n')
    assert.equal(await readNote(me, atFile(saved)), mine)
    send('verified')
    await read('removed')
    assert.equal((await cmd('read', address)).code, 'not-found')
    assert.equal((await me.call('look', { at: first.at })).code, 'not-found')
    assert.equal((await me.call('look', { check: submit.requestId })).code, 'not-found')
    await assert.rejects(readdir(side.directory), { code: 'ENOENT' })
    await assert.rejects(readFile(file('terminal-ledger.sqlite')), { code: 'ENOENT' })
    log('paired-guest', { independent: true, realCli: true, stop: 'dsh', hand: idle ? 'idle' : 'named', retainedGrant: true, checkedReceipt: true, consumedHidden: true, wrongIdHidden: true,
      earlyDenied: idle, firstReplyLost: lose, downtime, initial: first.version, own: saved.version, peer: otherVersion.version,
      revoked: true, localStore: false, readAll: true })
    send('denied')
  }
}
