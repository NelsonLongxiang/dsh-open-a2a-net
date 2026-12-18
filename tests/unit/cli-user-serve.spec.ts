/**
 * #951 S2: `a2a-net user serve` — local loopback daemon for registered `user nodes`,
 * one-time 0600 bearer auth, strict node/route allowlist, S3 `X-DSH-Owner-Caller` attribution,
 * redirect refusal, and zero credential leakage across URLs, responses, and logs.
 */
import { describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { cliEnv } from '../mesh/harness.ts'
import {
  listRegisteredNodes,
  redactSecrets,
  resolveRegisteredNode,
  startUserServe,
} from '../../cli/user-serve.mjs'

const CLI_PATH = resolve('cli/a2a.mjs')

interface UpstreamRecord {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: unknown
}

async function startMockUpstream(
  responder: (req: UpstreamRecord, res: ServerResponse) => void,
): Promise<{ url: string; hits: UpstreamRecord[]; close: () => Promise<void> }> {
  const hits: UpstreamRecord[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: unknown = undefined
      if (raw !== '') {
        try { body = JSON.parse(raw) } catch { body = raw }
      }
      const record: UpstreamRecord = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      }
      hits.push(record)
      responder(record, res)
    })
  })
  await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', () => resolveReady()))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    hits,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  }
}

describe('a2a-net user serve (#951 S2)', () => {
  it.each(['en-US', 'zh-CN'])('GET /nodes keeps the en-US name order with a %s default', async (defaultLocale) => {
    const tokenFile = join(mkdtempSync(join(tmpdir(), 'a2a-user-serve-order-')), 'user-serve.token')
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      readBook: () => ({ homes: {
        'https://zulu.example.invalid': { name: 'Zulu', token: 'fixture' },
        'https://alpha.example.invalid': { name: 'alpha', token: 'fixture' },
        'https://example.invalid': { name: '示例队', token: 'fixture' },
      } }),
    })
    const compare = String.prototype.localeCompare
    // Windows Node can ignore LANG. Substitute the default collation in this test only.
    const collation = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other, locales, options) {
      return compare.call(this, other, locales ?? defaultLocale, options)
    })
    try {
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      const res = await fetch(daemon.url + '/nodes', { headers: { Authorization: 'Bearer ' + bearer } })
      expect(res.status).toBe(200)
      const body = await res.json() as { nodes: Array<{ name: string }> }
      expect(body.nodes.map(node => node.name)).toEqual(['alpha', 'Zulu', '示例队'])
    } finally {
      collation.mockRestore()
      await daemon.close()
    }
  })

  it('enforces one-time 0600 bearer auth, rejects unknown/URL/ambiguous nodes, forwards allowlisted routes with S3 caller attribution, and scrubs secrets', async () => {
    const delegateToken = 'dshod_secret_delegate_token_0123456789abcdef'
    const controlKey = 'ctrl_key_secret_9876543210'
    let mode: 'normal' | 'leak-json' | 'leak-text' | 'redirect' | 'settings-error' = 'normal'

    const upstream = await startMockUpstream((rec, res) => {
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9/steal' })
        res.end()
        return
      }
      if (mode === 'leak-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, echoed: `${delegateToken} ${controlKey}`, [delegateToken]: 'val1', [controlKey]: 'val2' }))
        return
      }
      if (mode === 'leak-text') {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end(`upstream oops ${delegateToken} ${controlKey}`)
        return
      }
      if (mode === 'settings-error') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 'upstream-settings-err', error: 'boom' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (rec.method === 'GET' && rec.url.startsWith('/__dsh_a2a/superagent?')) {
        res.end(JSON.stringify({ ok: true, settings: { acceptMode: 'observe', paused: false }, extra: 'ignored-in-settings', echoedUrl: rec.url }))
        return
      }
      if (rec.method === 'GET' && rec.url === '/__dsh_a2a/superagent') {
        res.end(JSON.stringify({ ok: true, settings: { acceptMode: 'observe', paused: false }, echoedUrl: rec.url }))
        return
      }
      res.end(JSON.stringify({ ok: true, echoedMethod: rec.method, echoedUrl: rec.url, echoedBody: rec.body ?? null }))
    })

    const dir = mkdtempSync(join(tmpdir(), 'a2a-user-serve-'))
    const tokenFile = join(dir, 'user-serve.token')
    const logs: string[] = []
    let book: { homes: Record<string, Record<string, unknown>> } = {
      homes: {
        [upstream.url]: {
          token: delegateToken,
          key: controlKey,
          id: 'del-coach',
          name: 'coach',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
        'http://127.0.0.1:19991': { token: 'dshod_dup_1_0123456789abcdef', name: 'dup' },
        'http://127.0.0.1:19992': { token: 'dshod_dup_2_0123456789abcdef', name: 'dup' },
        'file:///etc/passwd': { token: 'dshod_file_0123456789abcdef', name: 'filehome' },
        'ftp://127.0.0.1:21': { token: 'dshod_ftp_0123456789abcdef', name: 'ftphome' },
      },
    }

    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      readBook: () => book,
      log: line => logs.push(line),
    })

    try {
      // W16: assert the REAL bound socket address is 127.0.0.1 (not just a hardcoded constant)
      const boundAddr = daemon.server.address() as { address: string; port: number }
      expect(boundAddr.address).toBe('127.0.0.1')
      expect(daemon.host).toBe('127.0.0.1')
      expect(daemon.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(existsSync(tokenFile)).toBe(true)
      if (process.platform !== 'win32') {
        expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
      }
      const bearer = readFileSync(tokenFile, 'utf8').trim()
      expect(bearer).toMatch(/^dshus_[A-Za-z0-9_-]{30,}$/)

      const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: string) => {
        const res = await fetch(`${daemon.url}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
        })
        return { status: res.status, headers: res.headers, json: await res.json() as Record<string, any> }
      }
      const auth = { Authorization: `Bearer ${bearer}` }

      // 1. Missing / invalid local bearer -> 401 before body reading or routing (W19)
      const noAuth = await call('GET', '/nodes')
      expect(noAuth.status).toBe(401)
      expect(noAuth.headers.get('www-authenticate')).toContain('Bearer')
      expect((await call('GET', '/completely-unknown-route')).status).toBe(401)
      expect((await call('DELETE', '/nodes/coach/sessions')).status).toBe(401)
      const badAuth = await call('GET', '/nodes/coach/sessions', { Authorization: 'Bearer wrong-token' })
      expect(badAuth.status).toBe(401)
      const badScheme = await call('GET', '/nodes/coach/sessions', { Authorization: `Basic ${bearer}` })
      expect(badScheme.status).toBe(401)
      expect(upstream.hits.length).toBe(0)

      // 2. GET /nodes lists saved node names without any tokens, keys, or non-http(s) homes (W6)
      const nodesRes = await call('GET', '/nodes', auth)
      expect(nodesRes.status).toBe(200)
      expect(nodesRes.json.ok).toBe(true)
      expect(nodesRes.json.instance).toBe(daemon.instance)
      expect(nodesRes.json.nodes.some((n: { name: string }) => n.name === 'coach')).toBe(true)
      expect(nodesRes.json.nodes.some((n: { name: string }) => n.name === 'filehome' || n.name === 'ftphome')).toBe(false)
      expect(JSON.stringify(nodesRes.json)).not.toContain(delegateToken)
      expect(JSON.stringify(nodesRes.json)).not.toContain(controlKey)
      expect(JSON.stringify(nodesRes.json)).not.toContain(bearer)

      // 3. Unknown, URL-like, path-traversal, non-http(s), malformed percent-encoding (W25), and ambiguous node names refused
      const unknown = await call('GET', '/nodes/not-in-user-nodes/sessions', auth)
      expect(unknown.status).toBe(404)
      expect(unknown.json.code).toBe('unknown-node')

      expect((await call('GET', '/nodes/filehome/sessions', auth)).status).toBe(404)
      expect((await call('GET', '/nodes/ftphome/sessions', auth)).status).toBe(404)

      const badPercent = await call('GET', '/nodes/%E0%A4%A/sessions', auth)
      expect(badPercent.status).toBe(400)
      expect(badPercent.json.code).toBe('bad-path')

      const urlAsNode = await call('GET', `/nodes/${encodeURIComponent('http://evil.invalid:9999')}/sessions`, auth)
      expect(urlAsNode.status).toBe(400)
      expect(urlAsNode.json.code).toBe('bad-node-name')

      const traversal = await call('GET', `/nodes/${encodeURIComponent('../etc')}/sessions`, auth)
      expect(traversal.status).toBe(400)
      expect(traversal.json.code).toBe('bad-node-name')

      const ambiguous = await call('GET', '/nodes/dup/sessions', auth)
      expect(ambiguous.status).toBe(409)
      expect(ambiguous.json.code).toBe('ambiguous-node')

      // Unlisted routes & wrong methods refused
      expect((await call('GET', '/nodes/coach/not-allowlisted', auth)).status).toBe(404)
      expect((await call('DELETE', '/nodes/coach/sessions', auth)).status).toBe(405)
      expect((await call('POST', '/nodes', auth, '{}')).status).toBe(405)
      expect(upstream.hits.length).toBe(0)

      // 4. Forward allowlisted routes with saved delegate + key + S3 caller header, stripping client auth/spoofed headers
      const onBehalf = JSON.stringify({ id: 'u1', name: 'coach' })
      const sessions = await call('GET', '/nodes/coach/sessions?team=alpha', {
        ...auth,
        'X-DSH-Owner-Delegate': 'spoofed-client-token',
        'X-API-Key': 'spoofed-client-key',
        'X-DSH-On-Behalf-Of': onBehalf,
      })
      expect(sessions.status).toBe(200)
      expect(sessions.json.echoedUrl).toBe('/__dsh_a2a/user/sessions?team=alpha')
      const hit0 = upstream.hits.at(-1)!
      expect(hit0.headers['x-dsh-owner-delegate']).toBe(delegateToken)
      expect(hit0.headers['x-api-key']).toBe(controlKey)
      expect(hit0.headers['x-dsh-owner-caller']).toBe(`user-serve:${daemon.instance}`)
      expect(hit0.headers['x-dsh-on-behalf-of']).toBe(onBehalf)
      expect(hit0.headers['authorization']).toBeUndefined()

      // Session read, state (W13: encoded id keeps raw value as single query param), prompt, stop
      const sessRead = await call('GET', '/nodes/coach/sessions/session-1?before=20&limit=5&chars=1000&request_id=req-s3-q', {
        ...auth,
        'X-DSH-Request-Id': 'req-s3-hdr',
      })
      expect(sessRead.status).toBe(200)
      expect(sessRead.json.echoedUrl).toBe('/__dsh_a2a/user/session?id=session-1&before=20&limit=5&chars=1000&request_id=req-s3-q')
      expect(upstream.hits.at(-1)!.headers['x-dsh-request-id']).toBe('req-s3-hdr')

      const sessState = await call('GET', '/nodes/coach/sessions/session-1/state', auth)
      expect(sessState.status).toBe(200)
      expect(sessState.json.echoedUrl).toBe('/__dsh_a2a/user/session/state?id=session-1')

      const trickyId = 'a&team=x#'
      const trickyState = await call('GET', `/nodes/coach/sessions/${encodeURIComponent(trickyId)}/state`, auth)
      expect(trickyState.status).toBe(200)
      const trickyParsed = new URL(trickyState.json.echoedUrl as string, 'http://127.0.0.1')
      expect(trickyParsed.pathname).toBe('/__dsh_a2a/user/session/state')
      expect(trickyParsed.searchParams.getAll('id')).toEqual([trickyId])
      expect(trickyParsed.searchParams.has('team')).toBe(false)

      const prompt = await call('POST', '/nodes/coach/sessions/session-1/prompt', { ...auth, 'Content-Type': 'application/json' },
        JSON.stringify({ id: 'spoofed-other', mode: 'steer', text: 'check status' }))
      expect(prompt.status).toBe(200)
      expect(prompt.json.echoedUrl).toBe('/__dsh_a2a/user/session/prompt')
      expect(prompt.json.echoedBody).toEqual({ id: 'session-1', mode: 'steer', text: 'check status' })

      const stop = await call('POST', '/nodes/coach/sessions/session-1/stop', { ...auth, 'Content-Type': 'application/json' },
        JSON.stringify({ request_id: 'req-1' }))
      expect(stop.status).toBe(200)
      expect(stop.json.echoedBody).toEqual({ id: 'session-1', request_id: 'req-1' })

      const releaseList = '/nodes/coach/session-releases'
      const beforeList = upstream.hits.length
      expect((await call('GET', releaseList)).status).toBe(401)
      expect((await call('POST', releaseList, auth, '{}')).status).toBe(405)
      expect(upstream.hits).toHaveLength(beforeList)
      const unfiltered = await call('GET', releaseList, auth)
      expect(unfiltered.status).toBe(200)
      expect(unfiltered.json.echoedUrl).toBe('/__dsh_a2a/user/session/releases')
      const filtered = await call('GET', `${releaseList}?id=session-1&action=withdraw&id=session-2`, auth)
      expect(filtered.status).toBe(200)
      expect(filtered.json.echoedUrl).toBe('/__dsh_a2a/user/session/releases?id=session-1')
      expect(upstream.hits.at(-1)?.headers['x-dsh-owner-delegate']).toBe(delegateToken)
      expect(upstream.hits.at(-1)?.headers['x-dsh-owner-caller']).toBe(`user-serve:${daemon.instance}`)

      // Decisions GET + POST /decisions/<id>
      expect((await call('GET', '/nodes/coach/decisions', auth)).json.echoedUrl).toBe('/__dsh_a2a/superagent/decisions')
      const decide = await call('POST', '/nodes/coach/decisions/card-9', { ...auth, 'Content-Type': 'application/json' },
        JSON.stringify({ teamId: '', how: 'approve' }))
      expect(decide.status).toBe(200)
      expect(decide.json.echoedBody).toEqual({ teamId: '', how: 'approve', id: 'card-9' })

      // Teams list, team state (W24: primary -> no teamId; #1088 Slice 2: allowlisted trim params forwarded, unknown dropped), team settings GET (only=settings, projected on 2xx, raw on error W27) and POST, delegates audit (W23 allowlist)
      expect((await call('GET', '/nodes/coach/teams', auth)).json.echoedUrl).toBe('/__dsh_a2a/superagent/teams')
      expect((await call('GET', '/nodes/coach/teams/primary/state', auth)).json.echoedUrl).toBe('/__dsh_a2a/superagent')
      expect((await call('GET', '/nodes/coach/teams/team-2/state', auth)).json.echoedUrl).toBe('/__dsh_a2a/superagent?teamId=team-2')
      expect((await call('GET', '/nodes/coach/teams/primary/state?only=tickets&only=health&open=1&summary=1&summaryMax=200&evil=1', auth)).json.echoedUrl)
        .toBe('/__dsh_a2a/superagent?only=tickets&only=health&open=1&summaryMax=200&summary=1')
      expect((await call('GET', '/nodes/coach/teams/team-2/state?only=tickets,executor&open=1&summary=1&extra=drop', auth)).json.echoedUrl)
        .toBe('/__dsh_a2a/superagent?teamId=team-2&only=tickets%2Cexecutor&open=1&summary=1')

      const settingsGet = await call('GET', '/nodes/coach/teams/primary/settings', auth)
      expect(settingsGet.status).toBe(200)
      expect(settingsGet.json).toEqual({ ok: true, teamId: 'primary', settings: { acceptMode: 'observe', paused: false } })
      expect(upstream.hits.at(-1)!.url).toBe('/__dsh_a2a/superagent?only=settings')

      const namedSettingsGet = await call('GET', '/nodes/coach/teams/team-2/settings', auth)
      expect(namedSettingsGet.status).toBe(200)
      expect(upstream.hits.at(-1)!.url).toBe('/__dsh_a2a/superagent?teamId=team-2&only=settings')

      mode = 'settings-error'
      const settingsErr = await call('GET', '/nodes/coach/teams/primary/settings', auth)
      expect(settingsErr.status).toBe(500)
      expect(settingsErr.json).toEqual({ code: 'upstream-settings-err', error: 'boom' })
      mode = 'normal'

      const settingsPost = await call('POST', '/nodes/coach/teams/primary/settings', { ...auth, 'Content-Type': 'application/json' },
        JSON.stringify({ paused: true }))
      expect(settingsPost.status).toBe(200)
      expect(settingsPost.json.echoedUrl).toBe('/__dsh_a2a/superagent')
      expect(settingsPost.json.echoedBody).toEqual({ action: 'settings', teamId: '', settings: { paused: true } })

      const audit = await call('GET', '/nodes/coach/delegates/audit?delegate_id=del-coach&limit=10&evil=1&extra=drop', auth)
      expect(audit.status).toBe(200)
      // What the real route answers is covered by cli-user-serve-audit.spec.ts; here only what travels to the node.
      expect(upstream.hits.at(-1)!.url).toBe('/__dsh_a2a/owner-delegates?audit=1&delegate=del-coach&limit=10')
      expect(audit.json).toEqual({
        ok: false,
        code: 'audit-unsupported',
        error: 'the node answered without audit rows',
        next: expect.stringMatching(/upgrade|audit/i),
      })

      // Lessons summary (#951 S6): forwarded to dsh-prompt-templates' read-only route; only session_id and limit travel
      const lessons = await call('GET', '/nodes/coach/lessons/session-1?limit=5&evil=1&team=x', auth)
      expect(lessons.status).toBe(200)
      expect(lessons.json.echoedUrl).toBe('/plugins/dsh-prompt-templates/lessons/summary?session_id=session-1&limit=5')
      const trickyLessons = await call('GET', `/nodes/coach/lessons/${encodeURIComponent('a&session_id=other#')}`, auth)
      const trickyLessonsUrl = new URL(trickyLessons.json.echoedUrl as string, 'http://127.0.0.1')
      expect(trickyLessonsUrl.pathname).toBe('/plugins/dsh-prompt-templates/lessons/summary')
      expect(trickyLessonsUrl.searchParams.getAll('session_id')).toEqual(['a&session_id=other#'])
      expect((await call('POST', '/nodes/coach/lessons/session-1', { ...auth, 'Content-Type': 'application/json' }, '{}')).status).toBe(405)
      expect((await call('GET', '/nodes/coach/lessons', auth)).status).toBe(404)

      // 5. Redirect refusal + secret redaction on upstream JSON (values & keys W8) & non-JSON replies
      mode = 'redirect'
      const redir = await call('GET', '/nodes/coach/sessions', auth)
      expect(redir.status).toBe(502)
      expect(redir.json.code).toBe('upstream-redirect')

      mode = 'leak-json'
      const leakedJson = await call('GET', '/nodes/coach/sessions', auth)
      expect(leakedJson.status).toBe(200)
      expect(JSON.stringify(leakedJson.json)).not.toContain(delegateToken)
      expect(JSON.stringify(leakedJson.json)).not.toContain(controlKey)
      expect(leakedJson.json.echoed).toBe('[REDACTED] [REDACTED]')
      expect(Object.keys(leakedJson.json)).not.toContain(delegateToken)
      expect(Object.keys(leakedJson.json)).not.toContain(controlKey)

      mode = 'leak-text'
      const leakedText = await call('GET', '/nodes/coach/sessions', auth)
      expect(leakedText.status).toBe(502)
      expect(JSON.stringify(leakedText.json)).not.toContain(delegateToken)
      expect(JSON.stringify(leakedText.json)).not.toContain(controlKey)

      // 6. Body validation & size ceiling
      mode = 'normal'
      expect((await call('POST', '/nodes/coach/sessions/session-1/prompt', auth, '{not-json')).status).toBe(400)
      expect((await call('POST', '/nodes/coach/sessions/session-1/prompt', auth, '[]')).status).toBe(400)
      expect((await call('POST', '/nodes/coach/sessions/session-1/prompt', auth, 'x'.repeat(70_000))).status).toBe(413)

      // 7. No secrets anywhere in logs or upstream URLs
      const allLogs = logs.join('\n')
      for (const secret of [delegateToken, controlKey, bearer]) {
        expect(allLogs).not.toContain(secret)
        for (const hit of upstream.hits) {
          expect(hit.url).not.toContain(secret)
        }
      }
    } finally {
      await daemon.close()
      await upstream.close()
    }
    // Token file removed on graceful close
    expect(existsSync(tokenFile)).toBe(false)
  })

  it('rejects embedded credentials and non-http(s) saved URLs, redacts percent-encoded secrets and JSON keys (W6/W8), and redacts thrown fetchImpl errors (W21)', async () => {
    const book = {
      homes: {
        'http://user:pass@127.0.0.1:3080': { token: 'dshod_bad_url_0123456789abcdef', name: 'badurl' },
        'file:///tmp/secret': { token: 'dshod_file_url_0123456789abcdef', name: 'fileurl' },
        'ftp://127.0.0.1:2121': { token: 'dshod_ftp_url_0123456789abcdef', name: 'ftpurl' },
      },
    }
    expect(listRegisteredNodes(book)).toEqual([])
    expect(resolveRegisteredNode(book, 'badurl').ok).toBe(false)
    expect(resolveRegisteredNode(book, 'fileurl').ok).toBe(false)
    expect(resolveRegisteredNode(book, 'ftpurl').ok).toBe(false)
    const tok = 'dshod_a+b/c=d'
    expect(redactSecrets(`raw=${tok} enc=${encodeURIComponent(tok)}`, [tok])).toBe('raw=[REDACTED] enc=[REDACTED]')
    expect(redactSecrets({ [tok]: 'v' }, [tok])).toEqual({ '[REDACTED]': 'v' })

    // W21: upstream fetchImpl throws an error containing delegate token, control key, and local bearer
    const dir = mkdtempSync(join(tmpdir(), 'a2a-user-serve-err-'))
    const tokenFile = join(dir, 'user-serve.token')
    const delegateToken = 'dshod_fetch_throw_tok_0123456789abcdef'
    const controlKey = 'ctrl_fetch_throw_key_9876543210'
    const logs: string[] = []
    let leakedBearer = ''
    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      readBook: () => ({ homes: { 'http://127.0.0.1:19998': { token: delegateToken, key: controlKey, name: 'broken' } } }),
      fetchImpl: async () => {
        throw new Error(`connect failed with ${delegateToken} key=${controlKey} bearer=${leakedBearer}`)
      },
      log: line => logs.push(line),
    })
    try {
      leakedBearer = readFileSync(tokenFile, 'utf8').trim()
      const res = await fetch(`${daemon.url}/nodes/broken/sessions`, { headers: { Authorization: `Bearer ${leakedBearer}` } })
      expect(res.status).toBe(502)
      const bodyText = await res.text()
      const body = JSON.parse(bodyText) as { ok: boolean; code: string; error: string }
      expect(body.ok).toBe(false)
      expect(body.code).toBe('upstream-unreachable')
      const joinedLogs = logs.join('\n')
      for (const secret of [delegateToken, controlKey, leakedBearer]) {
        expect(bodyText).not.toContain(secret)
        expect(joinedLogs).not.toContain(secret)
      }
    } finally {
      await daemon.close()
    }
  })

  it('CLI subprocess `a2a-net user serve --port 0 --json` boots, guards with 0600 bearer, prints zero tokens, and cleans up on SIGTERM', async () => {
    const cliHome = mkdtempSync(join(tmpdir(), 'a2a-user-serve-cli-'))
    const delegateToken = 'dshod_cli_smoke_token_0123456789abcdef'
    mkdirSync(cliHome, { recursive: true })
    writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({
      homes: {
        'http://127.0.0.1:39999': { token: delegateToken, name: 'smoke-node', expiresAt: null },
      },
    }), { encoding: 'utf8', mode: 0o600 })

    const child = spawn(process.execPath, [CLI_PATH, 'user', 'serve', '--port', '0', '--json'], {
      env: cliEnv(cliHome),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdoutBuf = ''
    let stderrBuf = ''
    const readyLine = await new Promise<string>((resolveLine, rejectLine) => {
      const timer = setTimeout(() => rejectLine(new Error(`user serve did not start: stderr=${stderrBuf}`)), 10_000)
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8')
        const idx = stdoutBuf.indexOf('\n')
        if (idx !== -1) {
          clearTimeout(timer)
          resolveLine(stdoutBuf.slice(0, idx))
        }
      })
      child.stderr.on('data', (chunk: Buffer) => { stderrBuf += chunk.toString('utf8') })
      child.once('exit', (code) => { clearTimeout(timer); rejectLine(new Error(`exited early ${String(code)}: ${stderrBuf}`)) })
    })

    const info = JSON.parse(readyLine) as { ok: boolean; url: string; host: string; port: number; instance: string; tokenFile: string; nodes: number }
    try {
      expect(info.ok).toBe(true)
      expect(info.host).toBe('127.0.0.1')
      expect(info.nodes).toBe(1)
      expect(existsSync(info.tokenFile)).toBe(true)
      const bearer = readFileSync(info.tokenFile, 'utf8').trim()

      // stdout/stderr must never contain the delegate token or local bearer
      expect(stdoutBuf).not.toContain(delegateToken)
      expect(stdoutBuf).not.toContain(bearer)
      expect(stderrBuf).not.toContain(delegateToken)
      expect(stderrBuf).not.toContain(bearer)

      // 401 without bearer, 200 with bearer
      const unauth = await fetch(`${info.url}/nodes`)
      expect(unauth.status).toBe(401)
      const authed = await fetch(`${info.url}/nodes`, { headers: { Authorization: `Bearer ${bearer}` } })
      expect(authed.status).toBe(200)
      const body = await authed.json() as { ok: boolean; nodes: Array<{ name: string }> }
      expect(body.ok).toBe(true)
      expect(body.nodes).toEqual([{ name: 'smoke-node', expiresAt: null }])
      expect(JSON.stringify(body)).not.toContain(delegateToken)
    } finally {
      child.kill('SIGTERM')
    }

    const exitCode = await new Promise<number | null>((resolveExit) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolveExit(-1) }, 5_000)
      child.once('exit', (code) => { clearTimeout(timer); resolveExit(code) })
    })
    expect(exitCode).toBe(0)
    expect(existsSync(info.tokenFile)).toBe(false)
  })
})
