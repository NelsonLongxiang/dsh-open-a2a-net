/** Owner checks for scripts/verify-terminal-peers.mjs. Only the isolated alpha guest issues test delegates. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { issueOwnerDelegate, revokeOwnerDelegate } from '../lib/superagent/host/owner-delegate.js'

export function viewer({ local, home, team, address, apiKey, opener, piece, secrets }) {
  assert.equal(home, '/tmp/fixture')
  const store = home + '/a2a/owner-delegates.json'
  const io = {
    read: path => existsSync(path) ? readFileSync(path, 'utf8') : undefined,
    write: (path, value) => writeFileSync(path, value, { mode: 0o600 }),
    now: () => new Date(), random: () => ({ id: randomUUID(), token: randomUUID() }),
  }
  const issue = scope => issueOwnerDelegate(store, 'isolated-view', 1, io, scope)
  const token = item => ({ 'x-dsh-owner-delegate': item.token })
  const owner = issue(['terminal.read']), login = token(owner)
  const key = { 'x-api-key': apiKey }
  const wrong = [token(issue(['session.read', 'session.list'])), { ...key, ...token(issue()) }]
  const byAddress = '?address=' + encodeURIComponent(address)
  const list = 'terminals?team=' + encodeURIComponent(team)
  const screen = 'terminal/screen' + byAddress
  const ledger = 'terminal/ledger' + byAddress
  const latencies = { screen: [], list: [] }
  const summary = key => {
    const ms = latencies[key].slice().sort((a, b) => a - b)
    return key + ' count=' + ms.length + ' p95=' + ms[Math.ceil(ms.length * 0.95) - 1].toFixed(1) + 'ms max=' + ms.at(-1).toFixed(1) + 'ms'
  }
  async function get(path, headers = login, status = 200) {
    const start = performance.now()
    const res = await fetch(local + '/__dsh_a2a/user/' + path, { headers, signal: AbortSignal.timeout(5000) })
    assert.equal(res.status, status, path.split('?')[0])
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.text()
    if (status === 200 && (path === list || path === screen)) latencies[path === list ? 'list' : 'screen'].push(performance.now() - start)
    for (const value of [...secrets, owner.token]) assert(!body.includes(value), 'sensitive output reached an owner response')
    const result = JSON.parse(body)
    if (status === 404) assert.deepEqual(result, { ok: false, code: 'not-found' })
    else if (status === 403) assert.equal(result.code, 'owner-delegate-scope')
    else assert(Number.isSafeInteger(result.asOf))
    return result
  }
  let watch, failure, last = 0, count = 0, pending
  let ticks = 0
  async function observe() {
    const state = await get(screen)
    if (state.hand === opener) {
      assert(state.idleMs >= last)
      last = state.idleMs
      count++
    }
    return state
  }
  return {
    async opened(idle) {
      for (const path of [list, screen, ledger]) {
        await get(path, key, 404)
        for (const headers of wrong) await get(path, headers, 403)
      }
      const { items } = await get(list)
      assert.equal(items.length, 1)
      const row = items[0]
      assert.equal(row.address, address)
      assert.equal(row.team, team)
      assert.equal(row.opener, opener)
      assert.equal(row.hand, opener)
      assert.equal(row.handIdleMs, 600000)
      assert.equal(row.folder, '.')
      assert.equal(row.handAway, false)
      assert(Number.isSafeInteger(row.openedAt) && row.openedAt <= Date.now())
      if (idle) assert.equal(row.next, null)
      else assert(row.next && row.next !== opener)
      assert(row.host === null || (row.host.id && row.host.name))
      assert(row.hostName && (row.host === null || row.hostName === row.host.name))
      assert.equal(row.disk, true)
      assert.equal(row.piece, piece)
      const before = await get(ledger)
      assert.deepEqual(before.items.map(i => i.act), ['start'])
      let view
      for (let i = 0; i < 50; i++) {
        view = await observe()
        if (/READY-\d+/.test(view.text)) break
        await wait(100)
      }
      assert.match(view.text, /READY-\d+/)
      assert.match(view.text, /〔已遮住〕/)
      assert(view.hidden > 0)
      assert.equal(view.hand, opener)
      assert.deepEqual((await get(ledger)).items, before.items)
      console.log('PASS owner list, workspace name, redacted live screen, ledger. API key alone 404, old and session delegates 403 before lookup.')
      if (idle) {
        watch = setInterval(() => {
          if (++ticks === 119) clearInterval(watch)
          if (!pending) pending = Promise.all([observe(), ...(ticks % 12 ? [] : [get(list)])])
            .catch(e => { failure = e }).finally(() => { pending = undefined })
        }, 5000)
        watch.unref()
      }
    },
    async transferred(hand) {
      clearInterval(watch)
      await pending
      if (failure) throw failure
      const audit = readFileSync(home + '/a2a/owner-delegates-audit.jsonl', 'utf8')
      const accepted = audit.trim().split('\n').map(line => JSON.parse(line))
        .filter(row => row.id === owner.record.id && row.outcome === 'ok')
      for (const kind of ['screen', 'list']) {
        const rows = accepted.filter(row => row.action === 'terminal.' + kind)
        assert.equal(rows.length, latencies[kind].length)
        assert(rows.every(row => row.target === team && !row.path.includes('?')))
      }
      for (const value of [...secrets, owner.token, address]) assert(!audit.includes(value), 'sensitive audit')
      console.log('PASS one audit entry per authorized list and screen read. No secrets, query or terminal address.')
      if (watch) {
        assert(count >= 115 && last >= 570_000 && latencies.list.length >= 10)
        console.log('PASS every 5s and 60s over loopback HTTP, ' + summary('screen') + ', ' + summary('list'))
        console.log('PASS owner observed ' + count + ' times. Original holder idle for ' + last + ' ms before takeover.')
      }
      const state = await get(screen)
      assert.equal(state.hand, hand)
      const row = (await get(list)).items[0]
      assert.equal(row.hand, hand)
      assert.equal(row.next, null)
      assert.equal(row.handAway, false)
    },
    async closed(hand) {
      assert.deepEqual((await get(list)).items, [])
      await get(screen, login, 404)
      const history = (await get(ledger + '&limit=100')).items
      assert.equal(history.filter(row => row.act === 'stop' && row.actor === hand && row.outcome === 'closed').length, 1)
      assert(history.some(row => row.act === 'take' && row.fromHand === opener && row.toHand === hand))
      assert(!JSON.stringify(history).includes('A2A_TEST_PRIVATE'))
      const byTeam = 'terminal/ledger?team=' + encodeURIComponent(team)
      assert.deepEqual((await get(byTeam + '&limit=100')).items, history)
      assert(revokeOwnerDelegate(store, owner.record.id, io))
      await get(ledger, login, 404)
      console.log('PASS owner sees the new holder. Closed list empty, no screen, durable team and address history, revoked reader denied.')
    },
  }
}
