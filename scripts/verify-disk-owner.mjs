#!/usr/bin/env node
/** #1789. A real plugin, new NTFS Store and the shipped command. No UI code or live owner credentials. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { reader } from './disk-owner-client.mjs'
import { withTeam } from './verify-disk-members.mjs'

const emit = (event, data) => console.log(JSON.stringify({ event, ...data }))
const ok = response => { assert.equal(response.ok, true, response.code); return response }
const [executable, parent] = process.argv.slice(2)
// Independently decodable 1x1 fixtures. A PNG, JPEG, GIF and WebP, not just their signatures.
const images = {
  "one.png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "one.jpg": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIoAB//Z",
  "one.gif": "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  "one.webp": "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"
}
const types = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

await withTeam(executable, parent, async ({ dir, team, home, directory, alice, bob, restart }) => {
  const dsh = join(dir, 'home')
  const settings = join(dsh, 'a2a', 'shared-disks.json')
  const set = (ownerRead, quotaMiB) => writeFile(settings, JSON.stringify({ on: true, executable, teams: {
    [team]: { directory, ownerRead, quotaMiB }, hidden: { directory: join(dir, 'not-a-disk') },
  } }))
  const web = reader(dsh, home, team)
  const request = web.request
  // Even an explicit delegate reads nothing unless the owner opts this team in locally.
  assert.deepEqual((await web.list()).items, [])
  const refused = await request('disk', { team, section: 'versions' })
  assert.equal(refused.status, 404)
  assert.deepEqual(await request('disk', { team: 'elsewhere', section: 'versions' }), refused)
  assert.deepEqual(await request('disks', {}, {}), refused)
  const key = { 'x-api-key': alice.env.A2A_KEY }
  assert.deepEqual(await request('disks', {}, key), refused)
  const scopes = [[web.issue(), 403], [web.issue(['session.files', 'session.handed']), 403],
    [web.issue(['team.read']), 403], [web.issue(['disk.read'], 0), 404], [randomUUID(), 404]]
  for (const [token, status] of scopes) {
    for (const auth of [web.header(token), { ...key, ...web.header(token) }]) {
      for (const [view, fields] of [['disks', {}], ['disk', { team, section: 'versions' }], ['disk/file', { team, at: 'x' }]]) {
        const denied = await request(view, fields, auth)
        if (status === 404) assert.deepEqual(denied, refused)
        else assert.deepEqual(denied, { status: 403, body: { ok: false, code: 'owner-delegate-scope' }, contentRange: null })
      }
    }
  }
  await set('true')
  assert.deepEqual((await web.list()).items, [])
  await set(true)
  const empty = await web.list()
  assert.equal(empty.items.length, 1)
  assert.equal(empty.items[0].state, 'empty')
  assert.equal(empty.items[0].usedBytes, 0)
  assert.deepEqual((await web.section('versions')).items, [])
  assert.ok(!(await readdir(dir)).includes('team'))
  const both = { ...key, ...web.header(web.issue(['disk.read'])) }
  for (const view of ['disks', 'disk', 'disk/file']) {
    for (const method of ['POST', 'DELETE', 'PUT']) assert.equal((await request(view, {}, both, method)).status, 405)
  }
  assert.equal((await request('disk', { team, section: 'versions', action: 'save' })).status, 400)
  assert.equal((await request('disk', { team, section: 'versions', limit: 0 })).status, 400)
  assert.equal((await request('disk/file', { team, at: 'X', host: 'other' })).status, 400)
  emit('owner-admission', { optIn: true, withheld: ['key', 'expired', 'invalid'], denied: ['legacy', 'session.files', 'team.read'],
    withAndWithoutKey: true, noDiskCreated: true })

  const first = ok(await alice.send('write', { at: 'note/readme.md', text: 'first', ifVersion: null }))
  const draft = ok(await alice.send('open', { piece: 'note', from: first.at.replace('/readme.md@', '@'), ifVersion: first.version }))
  const used = () => web.list().then(r => r.items[0])
  const base = await used()
  assert.equal(base.state, 'authority')
  assert.equal(base.team, team)
  assert.equal(base.softLimit, true)
  assert.equal(base.warningBytes, 192 * 1024 ** 2)
  assert.equal(base.pauseBytes, 224 * 1024 ** 2)
  assert.equal(base.limitBytes, 256 * 1024 ** 2)
  assert.equal(base.quotaState, 'normal')
  assert.equal(base.level, 'normal')
  assert.ok(Number.isSafeInteger(base.measuredAt))
  assert.equal(Object.keys(base.breakdown).length, 9)
  assert.equal(Object.values(base.breakdown).reduce((x, y) => x + y, 0), base.usedBytes)
  assert.deepEqual((await web.section('drafts')).items, [])
  const secret = 'dshod_' + randomUUID()
  const note = join(draft.path, 'readme.md')
  await writeFile(note, '# before\n' + secret)
  await writeFile(join(draft.path, 'page.html'), '<script>example</script>')
  await writeFile(join(draft.path, 'vector.svg'), '<svg onload="example()"/>')
  await writeFile(join(draft.path, 'other.bin'), Buffer.from([0, 255, 2]))
  await writeFile(join(draft.path, 'remove.txt'), 'will be deleted')
  const sub = join(draft.path, '图 100%')
  await mkdir(sub)
  for (const [name, data] of Object.entries(images)) await writeFile(join(sub, name), Buffer.from(data, 'base64'))
  const changes = await web.section('drafts')
  assert.equal(changes.items.length, 1)
  assert.equal(changes.items[0].member, alice.handle)
  assert.equal(changes.items[0].state, 'dirty')
  assert.equal(changes.incomplete, false)
  const checkHidden = item => {
    const wire = JSON.stringify(item)
    for (const value of [draft.work, secret, 'host:', 'dpapi', 'work-', 'workspace:', ':\\\\', '# before', 'will be deleted']) {
      assert.equal(wire.includes(value), false, 'private information exposed')
    }
  }
  checkHidden(changes)
  const packet = { work: draft.work, message: 'not displayed in this channel' }
  const second = ok(await alice.send('save', packet))
  assert.deepEqual((await web.section('drafts')).items, [])
  await writeFile(note, '# after')
  await unlink(join(draft.path, 'remove.txt'))
  const third = ok(await alice.send('save', packet))
  assert.notEqual(third.version, second.version)
  ok(await alice.send('close', { work: draft.work }))
  const copy = ok(await bob.send('open', { piece: 'copy', from: second.at }))
  await writeFile(join(copy.path, 'readme.md'), 'beta')
  const saved = ok(await bob.send('save', { work: copy.work }))
  ok(await bob.send('close', { work: copy.work }))
  await restart()
  const versionPage = await web.section('versions', { limit: 2 })
  assert.equal(versionPage.items.length, 2)
  assert.equal(versionPage.items[0].member, bob.handle)
  assert.equal(versionPage.items[0].version, saved.version)
  assert.equal(versionPage.items[1].version, third.version)
  assert.deepEqual(versionPage.items[1].changes, [{ path: 'readme.md', kind: 'modified' }, { path: 'remove.txt', kind: 'deleted' }])
  assert.ok(Number.isSafeInteger(versionPage.asOf) && Number.isSafeInteger(versionPage.items[0].savedAt))
  const next = await web.section('versions', { limit: 2, cursor: versionPage.nextCursor })
  assert.deepEqual(next.items.map(one => one.version), [second.version, first.version])
  assert.equal(next.nextCursor, null)
  assert.equal(next.items[0].changesTotal, 9)
  assert.deepEqual(next.items[1].changes, [{ path: 'readme.md', kind: 'added' }])
  assert.deepEqual((await web.section('conflicts')).items, [])
  checkHidden([versionPage, next])
  const path = (pin, relative) => pin.at.replace('@', '/' + relative.split('/').map(encodeURIComponent).join('/') + '@')
  const get = name => web.file(path(second, name))
  const filePage = () => web.section('files')
  const catalog = await filePage()
  assert.equal(catalog.incomplete, false)
  assert.equal(catalog.items.length, 17)
  assert.equal(catalog.items.filter(r => r.member === alice.handle).length, 8)
  assert.equal(catalog.items.filter(r => r.member === bob.handle).length, 9)
  assert.deepEqual(catalog.items.filter(r => r.path === 'remove.txt').map(r => r.at), [path(saved, 'remove.txt')])
  assert.equal((await get('remove.txt')).text, 'will be deleted')
  const mine = catalog.items.find(r => r.member === alice.handle && r.path === 'readme.md')
  assert.equal(mine.at, path(third, 'readme.md'))
  assert.equal(mine.kind, 'text')
  assert.equal(mine.sizeBytes, Buffer.byteLength('# after'))
  assert.equal(mine.savedAt, versionPage.items[1].savedAt)
  const beforeRefresh = (await used()).breakdown
  const folders = { prefix: '图 100%/', limit: 5 }
  const images1 = await web.section('files', folders)
  const images2 = await web.section('files', { ...folders, cursor: images1.nextCursor })
  assert.equal(images1.items.length, 5)
  assert.equal(images2.items.length, 3)
  assert.equal(images2.nextCursor, null)
  assert.equal(new Set([...images1.items, ...images2.items].map(r => r.at)).size, 8)
  assert.ok([...images1.items, ...images2.items].every(r => r.kind === 'image' && r.path.startsWith('图 100%/')))
  assert.deepEqual((await web.section('files', { prefix: '图' })).items, [])
  assert.equal((await request('disk', { team, section: 'files', prefix: '../' })).status, 400)
  assert.equal((await request('disk', { team, section: 'files', cursor: images1.nextCursor })).status, 400)
  assert.equal((await request('disk', { team, section: 'versions', prefix: '图' })).status, 400)
  const afterRefresh = (await used()).breakdown
  assert.equal(afterRefresh.receipts, beforeRefresh.receipts)
  assert.equal(afterRefresh.traces, beforeRefresh.traces)
  emit('owner-files', { current: 17, inherited: 8, imageRows: 8, pages: 2, extraReceipts: 0, extraTraces: 0 })
  assert.equal((await web.file(first.at)).text, 'first')
  const redacted = await get('readme.md')
  assert.equal(redacted.text, '# before\n〔已遮住〕')
  assert.equal(redacted.redacted, true)
  assert.equal(redacted.hidden, 1)
  const visible = await web.file(path(third, 'readme.md'))
  assert.equal(visible.text, '# after')
  assert.equal(Object.hasOwn(visible, 'hidden'), false)
  assert.equal((await web.file(path(saved, 'readme.md'))).text, 'beta')
  for (const name of ['page.html', 'vector.svg']) {
    const result = await get(name)
    assert.equal(result.kind, 'text')
    assert.ok(result.text.startsWith('<'))
  }
  const binary = await get('other.bin')
  assert.equal(binary.kind, 'binary')
  assert.equal(binary.sizeBytes, 3)
  assert.deepEqual(Object.keys(binary).sort(), ['at', 'kind', 'ok', 'sizeBytes', 'type', 'version'])
  for (const [name, data] of Object.entries(images)) {
    const result = await request('disk/file', { team, at: path(second, '图 100%/' + name) })
    assert.equal(result.status, 200)
    assert.equal(result.type, types[name.split('.')[1]])
    assert.equal(result.version, second.version)
    assert.deepEqual(result.buffer, Buffer.from(data, 'base64'))
    assert.match(result.etag, /^"[0-9a-f]{64}"$/)
    const fields = { team, at: path(second, '图 100%/' + name) }
    const part = await request('disk/file', fields, { ...web.headers, range: 'bytes=3-20', 'if-range': result.etag })
    assert.equal(part.status, 206)
    assert.equal(part.contentRange, 'bytes 3-20/' + result.buffer.length)
    assert.deepEqual(part.buffer, result.buffer.subarray(3, 21))
    const stale = await request('disk/file', fields, { ...web.headers, range: 'bytes=0-1', 'if-range': '"previous"' })
    assert.equal(stale.status, 200)
    assert.deepEqual(stale.buffer, result.buffer)
    const out = await request('disk/file', fields, { ...web.headers, range: 'bytes=500-' })
    assert.equal(out.status, 416)
    assert.equal(out.contentRange, 'bytes */' + result.buffer.length)
  }
  for (const at of [second.at, second.at.split('@')[0], path(second, '.env'), path(second, '../readme.md'),
    path(second, 'C:/Windows'), path(second, 'none'), path(second, 'readme.md').replace(second.version, '0'.repeat(66))]) {
    assert.ok([400, 404].includes((await request('disk/file', { team, at })).status))
  }
  const after = await used()
  checkHidden(after)
  assert.equal(after.hostName, hostname())
  assert.equal(versionPage.hostName, hostname())
  if (after.host === null) {
    assert.equal(versionPage.host, null)
    assert.ok(after.hostName.length > 0)
  } else {
    assert.ok(after.host?.name && /^[0-9a-f]{12}$/.test(after.host.id))
    assert.equal(after.host.name, hostname())
    assert.deepEqual(Object.keys(after.host).sort(), ['id', 'name'])
  }
  assert.ok(Number.isSafeInteger(after.since) && Number.isSafeInteger(after.changedAt))
  assert.equal(Object.keys(after.growthBytes).length, 9)
  assert.deepEqual(await readdir(join(directory, 'open')), [])
  emit('owner-versions', { members: 2, versions: 4, pages: 2, restart: true, redacted: true, fileChanges: 9,
    text: ['md', 'html', 'svg'], images: Object.values(types), opaque: 1, hostName: true, machineId: !!after.host,
    usage: after.usedBytes, growth: after.growthBytes })
  await set(false)
  assert.deepEqual((await web.list()).items, [])
  assert.equal((await request('disk/file', { team, at: first.at })).status, 404)
  const audit = join(dsh, 'a2a', 'owner-delegates-audit.jsonl')
  const log = await readFile(audit, 'utf8')
  assert.ok(!log.includes('readme.md') && !log.includes(first.version) && !log.includes(secret))
  const seen = log.trim().split('\n').map(l => JSON.parse(l)).filter(r => r.action === 'disk.read')
  assert.ok(seen.some(one => one.view === 'disk/file' && one.outcome === 'ok'))
  assert.ok(seen.some(one => one.outcome === 'not-found'))
  await set(true)
  await rename(audit, audit + '.evidence')
  await mkdir(audit)
  const blocked = await request('disk/file', { team, at: first.at })
  assert.equal(blocked.status, 503)
  assert.deepEqual(blocked.body, { ok: false, code: 'audit' })
  emit('owner-audit', { recorded: seen.length, paths: false, missingAuditDenied: true, revokedTeamDenied: true })
})
