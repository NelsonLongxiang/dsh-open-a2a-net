/** Ephemeral scoped credentials in a test home. Never borrow a user's login or print a token. */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { issueOwnerDelegate } from '../lib/superagent/host/owner-delegate.js'

export function reader(home, origin, team) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const book = join(home, 'a2a', 'owner-delegates.json')
  const issue = (scope, at = Date.now()) => issueOwnerDelegate(book, 'disk-fixture', 1, {
    read: path => existsSync(path) ? readFileSync(path, 'utf8') : undefined,
    write: (path, data) => writeFileSync(path, data, { mode: 0o600 }),
    now: () => new Date(at),
    random: () => ({ token: 'dshod_' + randomBytes(32).toString('base64url'), id: randomUUID() }),
  }, scope).token
  const header = token => ({ 'x-dsh-owner-delegate': token })
  const headers = header(issue(['disk.read']))
  const request = async (view, fields = {}, auth = headers, method = 'GET') => {
    const url = new URL('/__dsh_a2a/user/' + view, origin)
    url.search = new URLSearchParams(fields).toString()
    const response = await fetch(url, { method, headers: { ...auth, connection: 'close' },
      redirect: 'error', signal: AbortSignal.timeout(16000) })
    const type = response.headers.get('content-type')
    const buffer = Buffer.from(await response.arrayBuffer())
    if (response.status === 200 || response.status === 206) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.match(response.headers.get('content-security-policy'), /sandbox/)
    }
    if (type?.startsWith('image/')) {
      assert.match(response.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/)
      assert.equal(response.headers.get('accept-ranges'), 'bytes')
      assert.equal(response.headers.get('content-security-policy'), 'sandbox')
      assert.ok(Number.isFinite(Date.parse(response.headers.get('last-modified'))))
      assert.ok(response.headers.get('x-dsh-request-id'))
      assert.equal(Number(response.headers.get('content-length')), buffer.length)
      return { status: response.status, type, buffer, version: response.headers.get('x-disk-version'),
        etag: response.headers.get('etag'), contentRange: response.headers.get('content-range') }
    }
    assert.ok(type?.startsWith('application/json'), 'expected JSON, HTTP ' + response.status)
    return { status: response.status, body: JSON.parse(buffer.toString('utf8')), contentRange: response.headers.get('content-range') }
  }
  const read = async (view, fields) => {
    const { status, body } = await request(view, fields)
    assert.equal(status, 200, view + ' HTTP ' + status + ' ' + body?.code)
    assert.equal(body.ok, true)
    return body
  }
  return { issue, header, headers, book, request, list: () => read('disks'),
    section: (section, more) => read('disk', { team, section, ...more }), file: at => read('disk/file', { team, at }) }
}
