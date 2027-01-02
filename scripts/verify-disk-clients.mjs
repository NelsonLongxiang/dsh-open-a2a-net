#!/usr/bin/env node
/**
 * Opt in to two real Windows clients using only a local scripted model.
 * Requires an isolated test profile, not a logged-in user profile.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { withTeam } from './verify-disk-members.mjs'

const run = promisify(execFile)
const log = (event, fields) => console.log(JSON.stringify({ event, ...fields }))
const id = () => randomUUID().replaceAll('-', '')
const tools = ['look', 'write', 'open', 'save', 'close']
const expected = tools.map(tool => 'mcp__disk__' + tool)
const [lf, scratch, claude, codex] = process.argv.slice(2)
assert.ok([lf, scratch, claude, codex].every(isAbsolute))

function testEnv(actor, cwd, profile, temp) {
  const env = {}
  // No ambient provider credentials, plugin configuration or user CLI identity.
  const inherit = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PROCESSOR_ARCHITECTURE',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'USERNAME', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS']
  for (const [key, value] of Object.entries(process.env)) {
    if (inherit.includes(key.toUpperCase())) env[key] = value
  }
  return { ...env, A2A_HOME: actor.env.A2A_HOME, A2A_CLI_HOME: actor.env.A2A_CLI_HOME, A2A_KEY: actor.env.A2A_KEY,
    HOME: cwd, USERPROFILE: cwd, HOMEDRIVE: cwd.slice(0, 2), HOMEPATH: cwd.slice(2),
    LOCALAPPDATA: join(cwd, 'local'), APPDATA: join(cwd, 'roaming'), TEMP: temp, TMP: temp, TMPDIR: temp,
    CLAUDE_CONFIG_DIR: profile, CODEX_HOME: profile, DISABLE_TELEMETRY: '1', CI: 'true', NO_COLOR: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1', HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1' }
}

// Each step consumes the actual result the client sent back to its model.
async function * cycle(client, { team, alice, bob }, other) {
  const member = (client === 'claude' ? alice : bob).handle
  const call = (tool, args) => ({ tool, args: { team, ...args } })
  const first = yield call('look', other ? { at: other.at, find: 'saved' } : {})
  if (other) {
    assert.equal(first.member, alice.handle)
    assert.equal(first.matches[0].text, 'claude saved')
  } else assert.deepEqual(first.pieces, [])
  const written = yield call('write', { at: 'demo/note.txt', ifVersion: null, text: client })
  assert.equal(written.member, member)
  const work = yield call('open', { piece: 'demo', from: written.at.replace('/note.txt@', '@'), ifVersion: written.version })
  assert.equal(work.openedFrom, written.version)
  assert.match(work.path, /^[A-Z]:\\files$/i)
  const note = join(work.path, 'note.txt')
  assert.equal(await readFile(note, 'utf8'), client)
  // A local editor changes the real file. Never grant a shell tool to either model.
  await writeFile(note, client + ' saved')
  const saved = yield call('save', { work: work.work })
  assert.equal(saved.member, member)
  assert.notEqual(saved.version, written.version)
  const closed = yield call('close', { work: work.work })
  assert.equal(closed.closed, true)
  assert.equal(closed.version, saved.version)
  return saved
}

function toolResult(raw) {
  if (typeof raw === 'string') {
    try { return toolResult(JSON.parse(raw)) } catch {
      const marker = raw.indexOf('\nOutput:\n')
      if (marker !== -1) return toolResult(raw.slice(marker + '\nOutput:\n'.length))
      return
    }
  }
  if (Array.isArray(raw)) return raw.map(toolResult).find(Boolean)
  if (!raw || typeof raw !== 'object') return
  if (typeof raw.ok === 'boolean') return raw
  return toolResult(raw.structuredContent ?? raw.text ?? raw.content ?? raw.output)
}

function claudeResponse(res, body, call) {
  const message = {
    id: 'msg_' + id(), type: 'message', role: 'assistant', model: body.model, stop_sequence: null,
    usage: { input_tokens: 80, output_tokens: 15 }, stop_reason: call ? 'tool_use' : 'end_turn',
    content: [call ? { type: 'tool_use', name: call.name, id: call.id, input: call.args } : { type: 'text', text: 'disk-done' }],
  }
  if (!body.stream) return json(res, message)
  const item = message.content[0]
  const start = call ? { ...item, input: {} } : { type: 'text', text: '' }
  const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } : { type: 'text_delta', text: item.text }
  stream(res, [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: start },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 15 } },
    { type: 'message_stop' },
  ])
}

function codexResponse(res, body, call) {
  const msg = { type: 'output_text', text: 'disk-done', annotations: [] }
  const item = call
    ? { id: 'fc_' + id(), type: 'function_call', name: call.name, ...(call.namespace && { namespace: call.namespace }),
      arguments: JSON.stringify(call.args), call_id: call.id, status: 'completed' }
    : { id: 'msg_' + id(), type: 'message', role: 'assistant', content: [msg], status: 'completed' }
  const response = { id: 'resp_' + id(), object: 'response', model: body.model, output: [], status: 'in_progress', created_at: Math.floor(Date.now() / 1000) }
  const start = call ? { ...item, arguments: '' } : { ...item, content: [] }
  stream(res, [
    { type: 'response.created', response },
    { type: 'response.output_item.added', output_index: 0, item: { ...start, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, output: [item], status: 'completed',
      usage: { input_tokens: 80, output_tokens: 15, total_tokens: 95 } } },
  ])
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function stream(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
  for (const [sequence_number, event] of events.entries()) {
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
  }
  res.end()
}

function localTools(body) {
  const selected = {}
  for (const t of body.tools ?? []) {
    const name = t.name?.replace(/^mcp__disk__/, '')
    if (tools.includes(name) && expected.includes(t.name)) selected[name] = { name: t.name }
    if (t.type === 'namespace' && ['mcp__disk', 'mcp__disk__', 'disk'].includes(t.name)) {
      for (const fn of t.tools ?? []) {
        if (tools.includes(fn.name)) selected[fn.name] = { name: fn.name, namespace: t.name }
      }
    }
  }
  return selected
}

async function client(fixture, kind, other) {
  const anthropic = kind === 'claude'
  const member = anthropic ? fixture.alice : fixture.bob
  const script = cycle(kind, fixture, other)
  const observed = []
  const marker = 'local-disk-' + id()
  const token = id()
  const respond = anthropic ? claudeResponse : codexResponse
  let waiting, saved, failure
  const host = createServer(async (request, response) => {
    try {
      const path = request.url.split('?')[0]
      const parts = []
      for await (const part of request) parts.push(part)
      if (path.endsWith('/count_tokens')) return json(response, { input_tokens: 80 })
      if (path !== (anthropic ? '/v1/messages' : '/v1/responses')) {
        log('aux', { kind, path: path.slice(0, 40) })
        return json(response, {}, 404)
      }
      assert.ok(request.headers['x-api-key'] === token || request.headers.authorization === 'Bearer ' + token)
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
      const selected = localTools(body)
      if (anthropic && !waiting && !JSON.stringify(body.messages).includes(marker)) return respond(response, body)
      if (failure || saved) return respond(response, body)
      if (!waiting) {
        log('model', { kind, tools: Object.keys(selected), exposed: body.tools?.map(t => t.name ?? t.type).slice(0, 24) })
        assert.deepEqual(Object.keys(selected).sort(), [...tools].sort(), 'missing disk MCP tools')
      }
      let reply
      if (waiting) {
        const result = anthropic
          ? body.messages.flatMap(m => m.content).find(m => m?.type === 'tool_result' && m.tool_use_id === waiting.id)
          : body.input.find(m => m.type === 'function_call_output' && m.call_id === waiting.id)
        assert.ok(result, 'client did not return ' + waiting.tool + ' result')
        reply = toolResult(anthropic ? result.content : result.output)
        if (!reply) log('missing-receipt', { kind, tool: waiting.tool, fields: Object.keys(result), length: JSON.stringify(result).length,
          needsApproval: JSON.stringify(result).includes('approval') })
        assert.ok(reply?.ok, 'rejected ' + waiting.tool + ' ' + (reply?.code ?? 'no disk receipt'))
        assert.equal(reply.caller, member.handle)
        assert.equal(reply.team, fixture.team)
        assert.equal(reply.act, waiting.tool)
        assert.equal(reply.requestId, waiting.args.requestId)
        observed.push(reply.act)
      }
      const { value, done } = await script.next(reply)
      if (done) {
        saved = value
        return respond(response, body)
      }
      waiting = { ...value, ...selected[value.tool], id: 'call_' + id(), args: { ...value.args, requestId: randomUUID() } }
      return respond(response, body, waiting)
    } catch (e) {
      failure ??= e
      if (!response.headersSent) json(response, { error: { message: 'Local assertion failed', type: 'invalid_request_error' } }, 400)
      else response.end()
    }
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const url = 'http://127.0.0.1:' + host.address().port
  try {
    const cwd = join(fixture.dir, 'client-' + kind)
    const profile = join(cwd, 'config')
    await mkdir(cwd)
    await mkdir(profile)
    const temp = join(cwd, 'temp')
    await mkdir(temp)
    const args = [fixture.cli, 'disk', 'mcp']
    const env = testEnv(member, cwd, profile, temp)
    await mkdir(env.LOCALAPPDATA)
    await mkdir(env.APPDATA)
    const prompt = 'Run only the five disk MCP tools for fixture ' + marker
    let exe, argv
    if (anthropic) {
      env.ANTHROPIC_BASE_URL = url
      env.ANTHROPIC_API_KEY = token
      const config = join(cwd, 'clients.json')
      await writeFile(config, JSON.stringify({ mcpServers: { disk: { command: process.execPath, args } } }), { flag: 'wx' })
      exe = claude
      argv = ['--bare', '--no-session-persistence', '--model', 'claude-sonnet-4-6', '--strict-mcp-config', '--mcp-config', config,
        '--tools', '', '--allowedTools', expected.join(','), '--disable-slash-commands', '--output-format', 'json', '-p', prompt]
    } else {
      env.LOCAL_MODEL_FIXTURE_KEY = token
      await writeFile(join(profile, 'config.toml'), [
        'model_provider = "fixture"', 'model = "gpt-5.4"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
        '[model_providers.fixture]', 'name = "Loopback"', 'base_url = "' + url + '/v1"', 'wire_api = "responses"',
        'env_key = "LOCAL_MODEL_FIXTURE_KEY"', 'stream_max_retries = 0', 'request_max_retries = 0',
        '[mcp_servers.disk]', 'command = ' + JSON.stringify(process.execPath), 'args = ' + JSON.stringify(args),
        'env_vars = ["A2A_HOME", "A2A_CLI_HOME", "A2A_KEY"]', 'required = true',
        // Test operator consent applies only to these calls on this disposable server.
        ...['write', 'save', 'close'].flatMap(name => ['[mcp_servers.disk.tools.' + name + ']', 'approval_mode = "approve"']), '',
      ].join('\n'), { flag: 'wx' })
      exe = process.execPath
      argv = [codex, 'exec', '--ephemeral', '--skip-git-repo-check', '--json', prompt]
    }
    let out
    try {
      const child = run(exe, argv, { env, cwd, windowsHide: true, timeout: 35000, maxBuffer: 2 ** 21 })
      child.child.stdin.end()
      out = await child
    } catch (err) {
      log('client-stopped', { kind, code: err.code, killed: err.killed })
      throw failure ?? Error(kind + ' exited without completing the test')
    }
    if (failure) throw failure
    assert.ok(out.stdout.includes('disk-done'), kind + ' did not finish')
    assert.deepEqual(observed, tools)
    assert.ok(saved)
    log('mcp-complete', { kind, observed, member: member.name, version: saved.version })
    return saved
  } finally {
    host.close()
    host.closeAllConnections()
  }
}

await withTeam(lf, scratch, async fixture => {
  const first = await client(fixture, 'claude')
  const second = await client(fixture, 'codex', first)
  assert.notEqual(first.version, second.version)
  const result = await fixture.alice.send('look', { at: second.at, find: 'saved' })
  assert.equal(result.member, fixture.bob.handle)
  assert.deepEqual(result.matches, [{ path: 'note.txt', line: 1, text: 'codex saved' }])
  log('cross-client', { readBothDirections: true, model: 'local scripted', externalAccount: false })
})
