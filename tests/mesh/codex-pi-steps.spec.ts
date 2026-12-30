import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootNode, bootWithRetry, MockGuiConnection, postJson, reservePorts, tmpHome, type MeshNode } from './harness.ts'
import { eventsPageOf, readEventsPage } from '../../src/session-events-page.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'

const dirs: string[] = []
const open: Array<() => Promise<unknown>> = []
function tempFile(name: string, rows: readonly Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-chat-steps-'))
  dirs.push(dir)
  const path = join(dir, name)
  writeFileSync(path, rows.map(r => JSON.stringify(r) + '\n').join(''))
  return path
}

afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('Codex and Pi Web step events in eventsPageOf', () => {
  it('reads Codex tool calls, custom calls, local shell, web search, reasoning, and outputs in standard DSH event shape', () => {
    const t0 = '2026-12-28T10:00:00.000Z'
    const log = tempFile('codex.jsonl', [
      { timestamp: t0, type: 'session_meta', payload: { id: '019b67d2-1071-70a6-b254-0123456789ab', source: 'cli', cwd: '/work' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'internal-system-instructions' }] } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'Inspect and fix the config' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'First inspect files' }], encrypted_content: 'gAAAAAB_ENCRYPTED_SHOULD_NOT_APPEAR' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls -la', workdir: '/work' }) } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'file1.ts\nfile2.ts' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: 'Success. Updated the following files:\nM src/app.ts' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'local_shell_call', call_id: 'c3', status: 'completed', action: { type: 'exec', command: ['npm', 'test'], working_directory: '/work' } } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3', output: JSON.stringify({ output: '1 failed', metadata: { exit_code: 1 } }) } },
      { timestamp: t0, type: 'response_item', payload: { type: 'web_search_call', id: 'ws1', status: 'completed', action: { type: 'search', query: 'node sqlite readonly' } } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'c4', name: 'mcp_lookup', namespace: 'docs', arguments: JSON.stringify({ topic: 'events' }) } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c4', output: [{ type: 'input_text', text: 'matched 2 docs' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }] } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Updated src/app.ts.' } },
    ])

    const page = eventsPageOf.codex!(log, { limit: 30, chars: 4000 })
    const raw = JSON.stringify(page)
    expect(raw).not.toContain('internal-system-instructions')
    expect(raw).not.toContain('gAAAAAB_ENCRYPTED_SHOULD_NOT_APPEAR')

    // Host readEventsPage must accept the page unchanged (wire compatibility with existing host & market)
    expect(readEventsPage(page)).toBeDefined()

    const summary = page.events.map(e => {
      const msg = (e.data.message ?? e.data) as { content: Array<Record<string, unknown>>; toolCallId?: string; isError?: boolean }
      return [e.type, msg.toolCallId ?? null, msg.isError ?? false, msg.content.map(b => b.type === 'tool-call' ? `${b.name}:${b.id}` : b.type)]
    })
    expect(summary).toEqual([
      ['user/message', null, false, ['text']],
      ['assistant/message', null, false, ['reasoning']],
      ['assistant/message', null, false, ['bash:c1']],
      ['tool/result', 'c1', false, ['text']],
      ['assistant/message', null, false, ['edit:c2']],
      ['tool/result', 'c2', false, ['text']],
      ['assistant/message', null, false, ['bash:c3']],
      ['tool/result', 'c3', true, ['text']],
      ['assistant/message', null, false, ['web_search:ws1']],
      ['assistant/message', null, false, ['docs:mcp_lookup:c4']],
      ['tool/result', 'c4', false, ['text', 'image']],
      ['assistant/message', null, false, ['text']],
    ])

    // Check normalized arguments for bash & edit
    const bash1 = ((page.events[2]!.data.message as { content: Array<{ arguments: string }> }).content[0]!).arguments
    expect(JSON.parse(bash1)).toMatchObject({ command: 'ls -la', workdir: '/work' })
    const edit1 = ((page.events[4]!.data.message as { content: Array<{ arguments: string }> }).content[0]!).arguments
    expect(JSON.parse(edit1)).toMatchObject({ file_path: 'src/app.ts' })
    expect(JSON.parse(edit1).patch).toContain('*** Update File: src/app.ts')
    const bash2 = ((page.events[6]!.data.message as { content: Array<{ arguments: string }> }).content[0]!).arguments
    expect(JSON.parse(bash2)).toMatchObject({ command: 'npm test', workdir: '/work' })
  })

  it('reads Pi Web thinking, toolCall, and toolResult along the active parentId branch', () => {
    const t0 = '2026-12-28T10:00:00.000Z'
    const log = tempFile('pi.jsonl', [
      { timestamp: t0, type: 'session', id: '019b67d2-1071-70a6-b254-0123456789ab' },
      { timestamp: t0, type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Run tests' } },
      { timestamp: t0, type: 'message', id: 'a-dead', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'dead1', name: 'bash', arguments: { command: 'echo dead' } }] } },
      { timestamp: t0, type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Check test output' }, { type: 'toolCall', id: 'p1', name: 'bash', arguments: { command: 'pnpm test' } }], stopReason: 'toolUse' } },
      { timestamp: t0, type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'p1', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'FAIL 1 test' }] } },
      { timestamp: t0, type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'One test failed.' }], stopReason: 'stop' } },
    ])

    const page = eventsPageOf['pi-web']!(log, { limit: 30, chars: 4000 })
    expect(readEventsPage(page)).toBeDefined()
    expect(JSON.stringify(page)).not.toContain('dead1')
    expect(page.events.map(e => {
      const msg = (e.data.message ?? e.data) as { content: Array<Record<string, unknown>>; toolCallId?: string; isError?: boolean }
      return [e.type, msg.toolCallId ?? null, msg.isError ?? false, msg.content.map(b => b.type === 'tool-call' ? `${b.name}:${b.id}` : b.type)]
    })).toEqual([
      ['user/message', null, false, ['text']],
      ['assistant/message', null, false, ['reasoning', 'bash:p1']],
      ['tool/result', 'p1', true, ['text']],
      ['assistant/message', null, false, ['text']],
    ])
  })

  it('truncates long outputs/arguments, redacts secrets, and strips steps when asked.said=true', () => {
    const t0 = '2026-12-28T10:00:00.000Z'
    const log = tempFile('secrets.jsonl', [
      { timestamp: t0, type: 'session_meta', payload: { id: '019b67d2-1071-70a6-b254-0123456789ab', source: 'cli' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'Check env' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 's1', name: 'shell_command', arguments: JSON.stringify({ command: 'curl -H "Authorization: Bearer abc12345xyz9876" https://user:secret99@example.invalid/api' }) } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call_output', call_id: 's1', output: 'token=ghp_1234567890abcdef123456\n' + 'A'.repeat(500) } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Checked.' } },
    ])

    const full = eventsPageOf.codex!(log, { limit: 20, chars: 120 })
    const serialized = JSON.stringify(full)
    expect(serialized).not.toContain('abc12345xyz9876')
    expect(serialized).not.toContain('secret99')
    expect(serialized).not.toContain('ghp_1234567890abcdef123456')
    expect(serialized).toContain('〔已遮住〕')
    const outBlock = ((full.events[2]!.data.message as { content: Array<{ text: string; cut?: boolean; total?: number }> }).content[0]!)
    expect(outBlock.cut).toBe(true)
    expect(outBlock.text.length).toBeLessThanOrEqual(120)

    const saidOnly = eventsPageOf.codex!(log, { limit: 20, chars: 4000, said: true })
    expect(saidOnly.events.map(e => [e.type, e.steps ?? 0])).toEqual([
      ['user/message', 1],
      ['assistant/message', 0],
    ])
  })

  it('paginates backwards across Codex steps without duplicates or gaps', () => {
    const t0 = '2026-12-28T10:00:00.000Z'
    const log = tempFile('paginate.jsonl', [
      { timestamp: t0, type: 'session_meta', payload: { id: '019b67d2-1071-70a6-b254-0123456789ab', source: 'cli' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'One' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'p1', name: 'exec_command', arguments: '{"cmd":"echo 1"}' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call_output', call_id: 'p1', output: '1' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Done 1' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'Two' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'p2', name: 'exec_command', arguments: '{"cmd":"echo 2"}' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call_output', call_id: 'p2', output: '2' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Done 2' } },
    ])

    const all = eventsPageOf.codex!(log, { limit: 20, chars: 4000 })
    const collected = []
    let before: number | undefined
    for (let guard = 0; guard < 10; guard++) {
      const p = eventsPageOf.codex!(log, { ...(before !== undefined ? { before } : {}), limit: 3, chars: 4000 })
      collected.unshift(...p.events)
      if (p.next === undefined) break
      before = p.next
    }
    expect(collected.map(e => [e.seq, e.type])).toEqual(all.events.map(e => [e.seq, e.type]))
  })

  it('serves Codex and Pi Web steps end-to-end through a real host only to session.read owners and keeps old/new pages compatible', async () => {
    const n: MeshNode = await bootWithRetry(async () => {
      const [port] = await reservePorts(1)
      const node = await bootNode({ name: 'H', session: 'steps-host', team: 'dsh', agentId: 'session-aaaaaaaa11112222', sessionNodes: true, port, home: tmpHome(), peers: [] })
      node.ctx.plugin(MockGuiConnection)
      await postJson(node.baseUrl, '/__dsh_a2a/join', { id: 'session-aaaaaaaa11112222' })
      open.push(() => node.dispose())
      return node
    })
    let seq = 0
    const issue = (...scope: OwnerAction[]) => {
      const id = `s${String(++seq)}`
      const io = { read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } }, write: (p: string, text: string) => { writeFileSync(p, text) }, now: () => new Date(), random: () => ({ id, token: `dshod_steps-${id}` }) }
      return issueOwnerDelegate(join(n.home, 'a2a', 'owner-delegates.json'), id, 30, io, scope).token
    }
    const reporterTok = issue('session.report')
    const ownerTok = issue('session.list', 'session.read')
    const listOnlyTok = issue('session.list')

    const home = mkdtempSync(join(tmpdir(), 'a2a-steps-host-'))
    dirs.push(home)
    const id = '019b67d2-1071-70a6-b254-0123456789cd', ts = '2026-12-28T10:00:00.000Z'
    const day = join(home, '.codex', 'sessions', '2026', '12', '28')
    const piDir = join(home, '.pi', 'agent', 'sessions', '--proj--')
    const cliDir = join(home, 'cli')
    for (const d of [day, piDir, cliDir]) mkdirSync(d, { recursive: true })
    const lines = (...rows: Record<string, unknown>[]) => rows.map(r => JSON.stringify({ timestamp: ts, ...r }) + '\n').join('')
    writeFileSync(join(home, '.codex', 'session_index.jsonl'), lines({ id, thread_name: 'Steps Check' }))
    writeFileSync(join(day, `rollout-2026-12-28T10-00-00-${id}.jsonl`), lines(
      { type: 'session_meta', payload: { id, source: 'cli', cwd: '/work' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Check status' } },
      { type: 'response_item', payload: { type: 'function_call', call_id: 'hc1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status' }) } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'hc1', output: 'clean; key=sk-1234567890abcdef123456' } },
      { type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'All clean.' } },
    ))
    const piLog = join(piDir, `2026-12-28_${id}.jsonl`)
    writeFileSync(join(home, '.pi', 'agent', 'pi-web-session-index.json'), JSON.stringify({ entries: { [piLog]: { info: { id, path: piLog, name: 'Pi Steps' } } } }))
    writeFileSync(piLog, lines(
      { type: 'session', id },
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Read readme' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'hp1', name: 'read', arguments: { file_path: 'README.md' } }], stopReason: 'toolUse' } },
      { type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'hp1', toolName: 'read', isError: false, content: [{ type: 'text', text: '# Hello' }] } },
      { type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'Read it.' }], stopReason: 'stop' } },
    ))
    writeFileSync(join(cliDir, 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: reporterTok, id: 'd-1', name: 'steps' } } }))

    const prog = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', '--sources', 'codex,pi-web', '--interval', '10', '--home', n.baseUrl], {
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, A2A_CLI_HOME: cliDir },
    })
    const ended = once(prog, 'close')
    open.push(async () => { prog.kill(); await ended })

    const fetchPage = async (tok: string, sessionId: string, extra = '') => {
      const r = await fetch(`${n.baseUrl}/__dsh_a2a/user/session?id=${encodeURIComponent(sessionId)}&format=events${extra}`, { headers: { 'X-DSH-Owner-Delegate': tok } })
      return { status: r.status, ...(await r.json() as Record<string, unknown>) }
    }

    await vi.waitFor(async () => {
      const r = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions?limit=50`, { headers: { 'X-DSH-Owner-Delegate': ownerTok } })
      const body = await r.json() as { sessions: Array<{ id: string; can: string[] }> }
      expect(body.sessions.some(s => s.id === `codex:${id}` && s.can.includes('read'))).toBe(true)
      expect(body.sessions.some(s => s.id === `pi-web:${id}` && s.can.includes('read'))).toBe(true)
    }, 20_000)

    // Owner gets steps + redacted secrets
    const codexRes = await fetchPage(ownerTok, `codex:${id}`)
    expect(codexRes.status).toBe(200)
    const codexEvents = codexRes.events as Array<{ type: string; data: Record<string, unknown> }>
    expect(codexEvents.map(e => e.type)).toEqual(['user/message', 'assistant/message', 'tool/result', 'assistant/message'])
    expect(JSON.stringify(codexRes)).not.toContain('sk-1234567890abcdef123456')
    expect(JSON.stringify(codexRes)).toContain('〔已遮住〕')

    const piRes = await fetchPage(ownerTok, `pi-web:${id}`)
    expect(piRes.status).toBe(200)
    expect((piRes.events as Array<{ type: string }>).map(e => e.type)).toEqual(['user/message', 'assistant/message', 'tool/result', 'assistant/message'])

    // steps=none strips steps while counting them
    const noSteps = await fetchPage(ownerTok, `codex:${id}`, '&steps=none')
    expect(noSteps.status).toBe(200)
    expect((noSteps.events as Array<{ type: string; steps?: number }>).map(e => [e.type, e.steps ?? 0])).toEqual([['user/message', 1], ['assistant/message', 0]])

    // Non-owner / missing session.read scope is refused 403 on the exact same door
    expect((await fetchPage(reporterTok, `codex:${id}`)).status).toBe(403)
    expect((await fetchPage(listOnlyTok, `codex:${id}`)).status).toBe(403)

    // Old reporter pure-text page (no steps) remains valid on new host
    const oldPage = { events: [{ type: 'user/message', seq: 10, time: Date.parse(ts), data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } }, { type: 'assistant/message', seq: 20, time: Date.parse(ts), data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } }] }
    expect(readEventsPage(oldPage)?.events).toHaveLength(2)
  }, 45_000)

  it('redacts quoted secrets in Codex commands, patches, reasoning, Pi Web steps, and across chars truncation boundaries', () => {
    const t0 = '2026-12-28T10:00:00.000Z'
    const cmdSecret = 'CmdPass9876xyz'
    const shellSecret = 'ShellPass4321abc'
    const patchSecret = 'PatchPass6543def'
    const reasonSecret = 'ReasonPass2468ghi'
    const webSecret = 'WebTok1357jkl'
    const cutSecret = 'CutMidPass8899mno'
    const piThinkSecret = 'PiThinkPass7711pqr'
    const piArgSecret = 'PiArgPass3344stu'
    const piResSecret = 'PiResPass5566vwx'
    const customObjSecret = 'ObjPass9900yza'

    const codexLog = tempFile('quoted-secrets-codex.jsonl', [
      { timestamp: t0, type: 'session_meta', payload: { id: '019b67d2-1071-70a6-b254-0123456789ab', source: 'cli' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'Deploy' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: `Check PASSWORD="${reasonSecret}" before run` }] } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'q1', name: 'exec_command', arguments: JSON.stringify({ cmd: `PASSWORD="${cmdSecret}" ./deploy.sh` }) } },
      { timestamp: t0, type: 'response_item', payload: { type: 'local_shell_call', call_id: 'q2', action: { type: 'exec', command: ['sh', '-c', `PASSWORD="${shellSecret}" env`] } } },
      { timestamp: t0, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'q3', name: 'apply_patch', input: `*** Begin Patch\n*** Update File: .env\n@@\n+PASSWORD="${patchSecret}"\n*** End Patch` } },
      { timestamp: t0, type: 'response_item', payload: { type: 'web_search_call', id: 'q4', action: { type: 'search', query: `API_TOKEN="${webSecret}" docs` } } },
      { timestamp: t0, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'q5', name: 'custom_obj', input: { note: `PASSWORD="${customObjSecret}"` } } },
      // Truncation boundary cuts right through the middle of PASSWORD="CutMidPass8899mno"
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'q6', name: 'exec_command', arguments: JSON.stringify({ cmd: `${'x'.repeat(24)} PASSWORD="${cutSecret}" tail` }) } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Done.' } },
    ])

    const codexFull = eventsPageOf.codex!(codexLog, { limit: 30, chars: 4000 })
    const codexFullRaw = JSON.stringify(codexFull)
    for (const s of [cmdSecret, shellSecret, patchSecret, reasonSecret, webSecret, cutSecret, customObjSecret]) {
      expect(codexFullRaw).not.toContain(s)
    }
    expect(codexFullRaw).not.toContain('[object Object]')
    // Every redacted event actually contains the redaction marker (not hidden by truncation)
    expect(codexFullRaw.match(/〔已遮住〕/g)?.length).toBeGreaterThanOrEqual(7)
    expect(readEventsPage(codexFull)).toBeDefined()

    // With chars=50 slicing right through the middle of PASSWORD="CutMidPass8899mno", no prefix leaks
    const codexCut = eventsPageOf.codex!(codexLog, { limit: 30, chars: 50 })
    const codexCutRaw = JSON.stringify(codexCut)
    for (const s of [cmdSecret, shellSecret, patchSecret, reasonSecret, webSecret, cutSecret, customObjSecret, 'CutMid', '\\"Cu']) {
      expect(codexCutRaw).not.toContain(s)
    }
    expect(readEventsPage(codexCut)).toBeDefined()

    const piLog = tempFile('quoted-secrets-pi.jsonl', [
      { timestamp: t0, type: 'session', id: '019b67d2-1071-70a6-b254-0123456789ab' },
      { timestamp: t0, type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Run Pi' } },
      { timestamp: t0, type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: `Checking PASSWORD="${piThinkSecret}"` },
        { type: 'toolCall', id: 'pt1', name: 'bash', arguments: { command: `PASSWORD="${piArgSecret}" run`, nested: { secret: `secret="${piArgSecret}"` } } },
        { type: 'toolCall', id: 'pt2', name: 'mcp_auth', arguments: { api_key: 'PiApiKey998877', password: 'PiJsonPass1234', token: 'piJsonTok1234abc' } },
      ], stopReason: 'toolUse' } },
      { timestamp: t0, type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'pt1', toolName: 'bash', isError: false, content: [{ type: 'text', text: `PASSWORD="${piResSecret}"` }] } },
      { timestamp: t0, type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stopReason: 'stop' } },
    ])

    const piPage = eventsPageOf['pi-web']!(piLog, { limit: 30, chars: 4000 })
    const piRaw = JSON.stringify(piPage)
    for (const s of [piThinkSecret, piArgSecret, piResSecret, 'PiApiKey998877', 'PiJsonPass1234', 'piJsonTok1234abc']) {
      expect(piRaw).not.toContain(s)
    }
    expect(piRaw).toContain('〔已遮住〕')
    expect(readEventsPage(piPage)).toBeDefined()

    // Codex MCP / custom tool JSON key-value secrets (api_key / password / token as object keys)
    const kvLog = tempFile('kv-secrets-codex.jsonl', [
      { timestamp: t0, type: 'session_meta', payload: { id: '019b67d2-1071-70a6-b254-0123456789ab', source: 'cli' } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'Auth' } },
      { timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'kv1', name: 'mcp_login', namespace: 'auth', arguments: JSON.stringify({ api_key: 'McpApiKey998877', password: 'McpPassword1234', token: 'mcpToken1234abc' }) } },
      { timestamp: t0, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'kv2', name: 'custom_auth', input: { api_key: 'CustApiKey998877', password: 'CustPass1234', token: 'custToken1234abc' } } },
      { timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Authed.' } },
    ])
    const kvPage = eventsPageOf.codex!(kvLog, { limit: 20, chars: 4000 })
    const kvRaw = JSON.stringify(kvPage)
    for (const s of ['McpApiKey998877', 'McpPassword1234', 'mcpToken1234abc', 'CustApiKey998877', 'CustPass1234', 'custToken1234abc']) {
      expect(kvRaw).not.toContain(s)
    }
    expect(kvRaw.match(/〔已遮住〕/g)?.length).toBeGreaterThanOrEqual(6)
    expect(readEventsPage(kvPage)).toBeDefined()
  })

  it('handles malformed Codex and Pi Web lines safely: truncated line, unknown payload type, empty arguments, and invalid JSON arguments', () => {
    const t0 = '2026-12-28T10:00:00.000Z'
    const dir = mkdtempSync(join(tmpdir(), 'a2a-chat-bad-'))
    dirs.push(dir)
    const log = join(dir, 'bad.jsonl')
    const badRawSecret = 'RawBadPass1234xyz'
    const content = [
      JSON.stringify({ timestamp: t0, type: 'session_meta', payload: { id: '019b67d2-1071-70a6-b254-0123456789ab' } }),
      JSON.stringify({ timestamp: t0, type: 'event_msg', payload: { type: 'user_message', message: 'Start' } }),
      JSON.stringify({ timestamp: t0, type: 'response_item', payload: { type: 'unknown_future_item', data: 'ignored' } }),
      JSON.stringify({ timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'b1', name: 'exec_command', arguments: '' } }),
      JSON.stringify({ timestamp: t0, type: 'response_item', payload: { type: 'function_call', call_id: 'b2', name: 'exec_command', arguments: `{broken json PASSWORD=\\"${badRawSecret}\\"` } }),
      JSON.stringify({ timestamp: t0, type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'Recovered.' } }),
      '{"timestamp":"2026-12-28T10:00:05.000Z","type":"response_item","payload":{"type":"function_call"', // truncated half-line
    ].join('\n')
    writeFileSync(log, content)

    const page = eventsPageOf.codex!(log, { limit: 30, chars: 4000 })
    const raw = JSON.stringify(page)
    expect(raw).not.toContain(badRawSecret)
    expect(raw).toContain('〔已遮住〕')
    expect(readEventsPage(page)).toBeDefined()
    expect(page.events.map(e => e.type)).toEqual(['user/message', 'assistant/message', 'assistant/message', 'assistant/message'])

    // Pi Web malformed tail line + invalid JSON string arguments with secret
    const piBadLog = join(dir, 'pi-bad.jsonl')
    const piBadSecret = 'PiBadRawPass9876xyz'
    writeFileSync(piBadLog, [
      JSON.stringify({ timestamp: t0, type: 'session', id: '019b67d2-1071-70a6-b254-0123456789ab' }),
      JSON.stringify({ timestamp: t0, type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Hi' } }),
      JSON.stringify({ timestamp: t0, type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'pb1', name: 'bash', arguments: `{broken PASSWORD=\\"${piBadSecret}\\"` }, { type: 'text', text: 'Done.' }] } }),
      '{"timestamp":"2026-12-28T10:00:05.000Z","type":"message","id":"trunc"', // truncated half-line at tail
    ].join('\n'))
    const piBadPage = eventsPageOf['pi-web']!(piBadLog, { limit: 30, chars: 4000 })
    const piBadRaw = JSON.stringify(piBadPage)
    expect(piBadRaw).not.toContain(piBadSecret)
    expect(piBadRaw).toContain('〔已遮住〕')
    expect(readEventsPage(piBadPage)).toBeDefined()
    expect(piBadPage.events.map(e => e.type)).toEqual(['user/message', 'assistant/message'])
  })
})
