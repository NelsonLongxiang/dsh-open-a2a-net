/** Two independent CLI keys, one temporary A2A home. Only prewritten test actions are executed.
 * The first client uses the authority machine. The second runs on the other Windows machine.
 * The SSH test connection transports the existing CLI protocol. It is not a product terminal relay. */
import assert from 'node:assert/strict'
import { verifyStop } from './verify-disk-stop.mjs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const team = 'dsh/canvas/trial'
const cli = fileURLToPath(new URL('../cli/a2a.mjs', import.meta.url))
const good = reply => { assert.equal(reply.ok, true, reply.code); return reply }
const file = r => r.at.replace('@', '/note@')
const readVersion = async (agent, at) => good(await agent.send('look', { at })).text
const sameShell = /^before\nalpha-(\d+)\ngamma-\1\n$/
const idleMs = 4100

export async function startShell({ executable, parent, modules, port, ephemeralKey, send, read, pause, idle, log }) {
  const { withTerminal } = await import('./verify-disk-terminal.mjs')
  const args = [executable, parent, ...modules, 'handoff']
  // In the idle case the opener leaves after the first edit. The host stays available.
  let away = false, openerCommands = 0
  const beforeCommand = name => {
    if (name === 'alpha' && away) ++openerCommands
  }
  await withTerminal(args, async (fixture, bind, until) => {
    const { alice, bob, outside, directory, restart, canvas } = fixture
    const terminal = async (actor, ...args) => JSON.parse(await actor.invoke(['terminal', ...args]))
    send('home')
    const { handle } = await read('identity')
    assert.match(handle, /^gamma\/[a-f0-9]{16}$/)
    await canvas('add-member', handle)
    const session = await bind(fixture, [alice.handle, handle], idle ? idleMs : undefined)
    const first = good(await alice.send('write', { at: 'story/note', ifVersion: null, text: 'before\n' }))
    const opened = good(await alice.send('open', { piece: 'story', from: first.at.replace('/note@', '@'), ifVersion: first.version }))
    const original = { work: opened.work }
    const path = join(opened.path, 'note')
    let running, stopping = false
    try {
      const firstTurn = good(await terminal(alice, 'start', '--team', team, '--folder', '.', '--work', opened.work,
        ...idle ? [] : ['--next', handle]))
      running = firstTurn.address
      assert.equal(firstTurn.diskNotice, '接手的人能把这里的内容存成他自己的一版')
      assert.equal(firstTurn.hand, alice.handle)
      assert.equal((await terminal(bob, 'stop', running)).code, 'not-your-turn')
      assert.equal((await terminal(outside, 'read', running)).code, 'not-found')
      assert.equal((await alice.send('close', original)).code, 'busy')
      assert.equal((await alice.send('save', original)).code, 'busy')
      const typed = await terminal(alice, 'type', running, '--epoch', '1', '--seq', '1', '--text', 'printf "alpha-%s\\n" "$$" >> note')
      assert.equal(typed.outcome, 'sent')
      await until(async () => /^before\nalpha-\d+\n$/.test(await readFile(path, 'utf8')))
      away = idle
      send('running', { address: running, work: opened.work, version: first.version })
      await read('typed')
      await until(async () => sameShell.test(await readFile(path, 'utf8')))
      const before = await readFile(path, 'utf8')
      if (away) {
        assert.equal(await readVersion(bob, first.at), 'before\n')
        assert.equal((await bob.send('save', original)).code, 'not-found')
      } else {
        const refused = await terminal(alice, 'type', running, '--epoch', '1', '--seq', '2', '--text', 'echo denied >> note')
        assert.equal(refused.code, 'not-your-turn')
        assert.equal(refused.hand, handle)
        assert.equal((await alice.send('save', original)).code, 'busy')
      }
      stopping = true
      send('checked')
      const reported = await read('stopped')
      // Observe the one host-created ticket before restart. Do not supply it to the other client.
      const pending = join(directory, 'handoffs')
      const files = await readdir(pending)
      assert.equal(files.length, 1)
      const issued = JSON.parse(await readFile(join(pending, files[0]), 'utf8')).record
      const { piece } = issued
      assert.equal(files[0], issued.work + '.json')
      assert.match(piece, /^held-[a-f0-9]{15}$/)
      if (idle) assert.equal(reported.piece, undefined)
      else assert.equal(reported.piece, piece)
      assert.equal(session.active(), 0)
      assert.equal(session.turns(), 0)
      const ledger = good(await terminal(away ? bob : alice, 'ledger', running))
      assert.doesNotMatch(JSON.stringify(ledger), /h-[a-f0-9]{32}/)
      verifyStop(ledger, running, [alice.handle, handle])
      const stops = ledger.entries.filter(r => r.outcome === 'closed')
      assert.equal(stops.length, 1)
      assert.equal(stops[0].actor, handle)
      assert.equal(ledger.entries.filter(r => r.outcome === 'sent').length, 2)
      assert.ok(ledger.entries.some(r => r.outcome === 'taken' && r.actor === handle && r.epoch === 2))
      running = undefined
      assert.equal(await readFile(path, 'utf8'), before)
      if (!away) assert.equal((await alice.send('close', original)).code, 'dirty')
      await session.stop()
      let downtime
      await restart(async () => {
        const t = performance.now()
        send('down')
        await read('seen-down')
        await writeFile(path, before + 'later\n')
        await delay(Math.max(0, pause + 15 - (performance.now() - t)))
        downtime = Math.floor(performance.now() - t)
        assert.ok(downtime >= pause)
      })
      if (!away) assert.equal((await alice.send('close', original)).code, 'dirty')
      send('up')
      const member = await read('saved')
      assert.equal(openerCommands, 0)
      if (away) {
        away = false
        assert.equal((await alice.send('close', original)).code, 'dirty')
        assert.equal(await readFile(path, 'utf8'), before + 'later\n')
      }
      assert.equal(member.member, handle)
      assert.equal(member.piece, piece)
      assert.deepEqual(await readdir(pending), [files[0] + '.attempt'])
      assert.equal(await readVersion(alice, file(member)), before)
      assert.equal(await readVersion(alice, first.at), 'before\n')
      const mine = good(await alice.send('save', original))
      assert.equal(mine.member, alice.handle)
      assert.equal(new Set([member.version, mine.version, first.version]).size, 3)
      assert.equal(await readVersion(alice, file(mine)), before + 'later\n')
      good(await alice.send('close', original))
      send('both', { at: mine.at, version: mine.version, initial: first.at })
      await read('seen')
      await canvas('remove-member', handle)
      send('removed')
      await read('denied')
      assert.deepEqual(await readdir(join(directory, 'open')), [])
      assert.deepEqual(await readdir(join(directory, 'pending')), [])
      const histories = join(directory, 'versions')
      const counts = []
      for (const name of await readdir(histories)) counts.push((await readdir(join(histories, name))).length)
      assert.deepEqual(counts.sort(), [1, 2])
      log('paired-owner', { stop: 'dsh', transport: 'one test home', callback: 'host', hand: idle ? 'idle' : 'named',
        ...(idle && { openerCommandsUntilSaved: openerCommands, sameTicketAfterRestart: true }), sameBash: true, stoppedByHolder: true, initial: first.version, own: mine.version, peer: member.version,
        active: 0, turns: 0, downtime, counts, drivesReleased: true })
    } finally {
      if (running && !stopping) await terminal(alice, 'stop', running).catch(() => {})
      await session.stop()
    }
  }, { port, ephemeralKey, beforeCommand })
}

export async function joinShell({ parent, port, ephemeralKey, send, read, idle, log }) {
  const home = 'http://127.0.0.1:' + port
  const cliHome = join(parent, 'other-cli')
  const env = { ...process.env, A2A_CLI_HOME: cliHome, A2A_HOME: home, A2A_KEY: ephemeralKey }
  const invoke = async (...args) => {
    try {
      return (await exec(process.execPath, [cli, ...args], { cwd: parent, env, timeout: 16000, windowsHide: true })).stdout
    } catch (err) {
      if (['disk', 'terminal'].includes(args[0]) && err.code === 1 && err.stdout?.startsWith('{')) return err.stdout
      throw Error('test CLI ' + args[0] + ' failed ' + err.code)
    }
  }
  await read('home')
  await invoke('init', 'gamma', '--harness', 'codex')
  await invoke('publish')
  const { handle } = JSON.parse(await readFile(join(cliHome, 'cli.json'), 'utf8'))
  send('identity', { handle })
  const { address, work, version } = await read('running')
  const terminal = async (action, ...args) => JSON.parse(await invoke('terminal', action, address, ...args))
  const disk = async (act, fields = {}) => JSON.parse(await invoke('disk', act, '--data', JSON.stringify({ team, ...fields })))
  const note = async at => good(await disk('look', { at })).text
  assert.equal((await terminal('read')).running, true)
  assert.equal((await disk('save', { work })).code, 'not-found')
  if (idle) {
    assert.equal((await terminal('take', '--epoch', '1')).code, 'not-your-turn')
    await delay(idleMs + 50)
  }
  const hand = good(await terminal('take', '--epoch', '1'))
  assert.equal(hand.hand, handle)
  assert.equal(hand.epoch, 2)
  const input = ['--epoch', '2', '--seq', '1', '--text', 'printf "gamma-%s\\n" "$$" >> note']
  assert.equal((await terminal('type', ...input)).outcome, 'sent')
  send('typed')
  await read('checked')
  const stopId = randomUUID()
  const receipt = async () => {
    const closed = good(await terminal('stop', '--request-id', stopId))
    assert.equal(closed.requestId, stopId)
    assert.equal(closed.reason, 'closed')
    assert.equal(closed.running, false)
    return good(closed.grant)
  }
  let ticket
  if (idle) {
    // Deliberately discard stdout from the first CLI. Only the original request ID survives.
    await invoke('terminal', 'stop', address, '--request-id', stopId)
  } else ticket = await receipt()
  assert.equal((await disk('save', { work })).code, 'not-found')
  send('stopped', { piece: ticket?.piece })
  await read('down')
  // Independently observe that the home is unreachable. This is a read-only readiness observation.
  const response = await fetch(home + '/__dsh_a2a/state', { redirect: 'error', signal: AbortSignal.timeout(2000) })
    .catch(() => undefined)
  assert.equal(response, undefined)
  send('seen-down')
  await read('up')
  good(await disk('look'))
  if (idle) {
    assert.equal((await terminal('stop')).code, 'over')
    ticket = await receipt()
  }
  assert.equal(ticket.openedFrom, version)
  assert.notEqual(ticket.work, work)
  assert.match(ticket.work, /^h-[0-9a-f]{32}$/)
  const task = { work: ticket.work }
  const request = { ...task, requestId: randomUUID() }
  assert.equal((await disk('close', task)).code, 'dirty')
  const mine = good(await disk('save', request))
  assert.equal(mine.member, handle)
  assert.equal(mine.piece, ticket.piece)
  const content = await note(file(mine))
  assert.match(content, sameShell)
  good(await disk('close', task))
  assert.equal(good(await terminal('stop', '--request-id', stopId)).grant, undefined)
  assert.deepEqual(await disk('save', request), mine)
  send('saved', { member: mine.member, piece: mine.piece, version: mine.version, at: mine.at })
  const both = await read('both')
  assert.equal(await note(file(both)), content + 'later\n')
  assert.equal(await note(both.initial), 'before\n')
  send('seen')
  await read('removed')
  assert.equal((await disk('save', request)).code, 'not-found')
  log('paired-guest', { realCli: true, initial: version, peer: both.version, own: mine.version, hand: idle ? 'idle' : 'named',
    retainedGrant: true, firstReceiptDiscarded: idle, recoveredFromStopId: idle, closedTicketHidden: true, earlyTakeDenied: idle, oldWorkDenied: true, readAll: true, localStore: false, revoked: true })
  send('denied')
}
