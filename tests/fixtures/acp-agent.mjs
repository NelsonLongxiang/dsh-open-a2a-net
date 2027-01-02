#!/usr/bin/env node
/**
 * A made-up harness that speaks ACP. What it is to do comes in its arguments: its environment is cleaned like that of any other.
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const flag = (name) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : undefined }
const has = (name) => args.includes(name)

const logFile = flag('--log')
const geminiDir = flag('--gemini-dir')
const claudeLogDir = flag('--claude-log-dir')
const profile = flag('--profile') // 'agy' | 'claude-code' | undefined
const effortId = flag('--effort-id') ?? (profile === 'claude-code' ? 'effort' : 'thought_level')
const authState = flag('--auth-status') ?? (profile === 'claude-code' ? 'authenticated' : undefined)
const failInit = flag('--fail-init') ? Number(flag('--fail-init')) : undefined
const failNew = flag('--fail-new') ? Number(flag('--fail-new')) : undefined
const failPrompt = flag('--fail-prompt') ? Number(flag('--fail-prompt')) : undefined
const refuseReplay = flag('--refuse-replay')
const unknownResume = has('--unknown-resume')
const resetOnResume = has('--reset-on-resume')
const ignoreCancel = has('--ignore-cancel')
const ignoreEof = has('--ignore-eof')
const closeStdin = has('--close-stdin')
const crashAfterNew = has('--crash-after-new')
const badLines = has('--bad-lines')
const spamBadLines = Number(flag('--spam-bad-lines') ?? '0')
const weirdConfig = has('--weird-config')
const hangMethod = flag('--hang-method')
const resumeDelay = Number(flag('--resume-delay') ?? '0')
const cancelDelay = Number(flag('--cancel-delay') ?? '0')
const closeDelay = Number(flag('--close-delay') ?? '0')
const askOnCancel = has('--ask-on-cancel')
const askIdle = has('--ask-idle')
const spawnGrandchild = has('--spawn-grandchild')
const grandchildIgnoreTerm = has('--grandchild-ignore-term')
const promptDelay = Number(flag('--prompt-delay') ?? '0')
const crashAfterMs = flag('--crash-after-ms') ? Number(flag('--crash-after-ms')) : undefined
const stderrSecret = flag('--stderr-secret')
const fixedId = flag('--id')
const titleUpdate = flag('--title-update')
const longError = has('--long-error')
const refuseMode = has('--refuse-mode')
const registers = has('--registers')
// Real claude-agent-acp starts, and takes a session up, in a mode of its own choice: `auto` asks nothing.
let mode = profile === 'claude-code' ? 'auto' : 'default'

function record(event, data = {}) {
  if (!logFile) return
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, at: Date.now(), event, ...data }) + '\n')
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }) }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

if (stderrSecret) process.stderr.write(stderrSecret + '\n')
record('boot', { env: process.env, argv: args, cwd: process.cwd() })
if (crashAfterMs !== undefined) setTimeout(() => { record('crash-timer'); process.exit(1) }, crashAfterMs).unref()

// Whatever is made up to stay alive goes by itself after two minutes: a run that is killed ends none of it.
if (spawnGrandchild) {
  const code = grandchildIgnoreTerm ? 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 120000)' : 'setTimeout(() => {}, 120000)'
  const gc = spawn(process.execPath, ['-e', code], { stdio: 'ignore' })
  gc.unref()
  record('grandchild', { grandchildPid: gc.pid })
}

const models = profile === 'claude-code'
  ? [
      { value: 'default', name: 'Default (recommended)', description: 'Opus', efforts: ['low', 'medium', 'high'] },
      { value: 'opus', name: 'Opus', description: 'Flagship', efforts: ['low', 'medium', 'high'] },
      { value: 'model-b', name: 'Model B', description: 'Fast model', efforts: ['low', 'high'] },
    ]
  : [
      { value: 'model-a', name: 'Model A', description: 'Default model', efforts: ['low', 'medium', 'high'] },
      { value: 'model-b', name: 'Model B', description: 'Fast model', efforts: ['low', 'high'] },
      { value: 'model-no-effort', name: 'No Effort', efforts: [] },
    ]
let currentModel = profile === 'claude-code' ? 'opus' : 'model-a'
let currentEffort = profile === 'claude-code' ? 'medium' : 'high'
let sessionCounter = 0
let msgCounter = 0
// Real claude-agent-acp starts agent->client JSON-RPC request ids at 0; real agy starts at 1.
let nextAgentReqId = profile === 'claude-code' ? 0 : profile === 'agy' ? 1 : 100
const agentPending = new Map()
const activeTurns = new Map()

function configOptions() {
  if (weirdConfig) {
    return [
      null,
      42,
      { id: 'broken' },
      {
        id: 'model', category: 'model', currentValue: 'g1',
        options: [
          null,
          { group: 'fast', name: 'Fast', options: [{ value: 'g1', name: 'G1', description: 'fast one' }, null, { value: 'g2', name: 'G2' }] },
          { value: 'flat', name: 'Flat' },
        ],
      },
      {
        id: effortId, category: 'thought_level', currentValue: 'lo',
        options: [{ group: 'lvl', name: 'Levels', options: [{ value: 'lo', name: 'Low' }, { value: 'hi', name: 'High' }] }],
      },
    ]
  }
  const m = models.find(x => x.value === currentModel) ?? models[0]
  const list = [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: m.value,
    options: models.map(x => ({ value: x.value, name: x.name, ...(x.description ? { description: x.description } : {}) })),
  }]
  if (m.efforts.length) {
    if (!m.efforts.includes(currentEffort)) currentEffort = m.efforts[0]
    list.push({
      id: effortId, name: 'Effort', category: 'thought_level', type: 'select', currentValue: currentEffort,
      options: m.efforts.map(v => ({ value: v, name: v.toUpperCase() })),
    })
  }
  return list
}

/** As the real one: Claude Code itself runs as a program below this one, and tells in ~/.claude/sessions which session it has, as each of its windows does. */
function register(sessionId) {
  if (!registers) return
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' }), dir = join(process.env.HOME, '.claude', 'sessions')
  const procStart = execFileSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).trim()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${child.pid}.json`), JSON.stringify({ pid: child.pid, sessionId, cwd: process.cwd(), kind: 'interactive', entrypoint: 'sdk-ts', status: 'idle', procStart }))
}

function agentRequest(method, params) {
  const id = nextAgentReqId++
  return new Promise((resolve) => {
    agentPending.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function askOutsideTurn(sessionId) {
  setTimeout(() => {
    void agentRequest('session/request_permission', {
      sessionId,
      toolCall: { kind: 'execute', title: 'Idle background ask' },
      options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }],
    }).then(perm => record('idle-perm-outcome', { sessionId, perm }))
  }, 30)
}

async function emitBadLines(dupId) {
  process.stdout.write('not valid json at all\n')
  process.stdout.write('null\n')
  process.stdout.write('[1, 2, 3]\n')
  process.stdout.write('42\n')
  send({ jsonrpc: '2.0', id: 999999, result: { bogus: true } })
  send({ jsonrpc: '2.0', id: dupId, result: { duplicate: true } })
  send({ jsonrpc: '2.0', noMethodHere: true })
  send({ jsonrpc: '2.0', method: 'quota/status_update', params: { remaining: 99 } })
  for (const method of ['fs/read_text_file', 'terminal/create', 'elicitation/create']) {
    const res = await agentRequest(method, { test: true })
    record('agent-req-reply', { method, reply: res })
  }
}

async function handlePrompt(reqId, params) {
  const sid = params?.sessionId
  const text = params?.prompt?.[0]?.text ?? '', pictures = (params?.prompt ?? []).filter(part => part.type === 'image')
  if (longError || text.includes('[[long-error]]')) { fail(reqId, -32603, 'E'.repeat(1000)); return }
  if (failPrompt !== undefined) { fail(reqId, failPrompt, 'Authentication required'); return }
  const failMatch = text.match(/\[\[fail:(-?\d+)\]\]/)
  if (failMatch) { fail(reqId, Number(failMatch[1]), `Forced failure ${failMatch[1]}`); return }
  if (text.includes('[[crash]]') || has('--crash-on-prompt')) { record('crash-prompt'); process.exit(1) }
  if (text.includes('[[huge]]') || has('--huge-line')) {
    process.stdout.write(Buffer.alloc(32 * 1024 * 1024 + 64, 97))
    process.stdout.write('\n')
    return
  }
  if (has('--usage') || profile === 'agy' || profile === 'claude-code') {
    const used = profile === 'agy' ? 12847 : profile === 'claude-code' ? 47802 : 1200
    const size = profile === 'agy' ? 1048576 : profile === 'claude-code' ? 1000000 : 200000
    if (profile === 'agy' || profile === 'claude-code') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } })
    }
    if (profile === 'claude-code') {
      send({ jsonrpc: '2.0', method: 'quota/status_update', params: { pools: [{ poolId: 'plan', state: 'available' }] } })
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used, size } } })
  }
  if (profile === 'agy') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning response.' } } } })
  }
  if (titleUpdate && profile !== 'claude-code') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', title: titleUpdate } } })
  }
  if (text.includes('[[chunks]]')) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first-part ' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', kind: 'execute', title: 'run' } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tool:' + 'X'.repeat(2500) } } } })
  }
  const burstMatch = text.match(/\[\[burst:(\d+)\]\]/)
  if (burstMatch) {
    const count = Number(burstMatch[1])
    for (let i = 0; i < count; i++) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `w${i} ` } } } })
      await new Promise(r => setTimeout(r, 8))
    }
  }

  let cancelled = false
  let wakeCancel
  const cancelPromise = new Promise(resolve => { wakeCancel = () => { cancelled = true; resolve('cancelled') } })
  const ignoreThisCancel = ignoreCancel || text.includes('[[ignore-cancel]]')
  activeTurns.set(sid, {
    cancel: () => {
      if (ignoreThisCancel) return
      if (askOnCancel) {
        void agentRequest('session/request_permission', {
          sessionId: sid,
          toolCall: { kind: 'execute', title: 'Late ask during cancel' },
          options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }],
        }).then(perm => { record('late-perm-outcome', { sid, perm }); wakeCancel() })
        return
      }
      if (cancelDelay > 0) setTimeout(wakeCancel, cancelDelay)
      else wakeCancel()
    },
  })

  try {
    if (text.includes('[[ask-dangling]]')) {
      void agentRequest('session/request_permission', {
        sessionId: sid,
        toolCall: { kind: 'execute', title: 'Dangling ask after turn reply' },
        options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }],
      }).then(perm => record('dangling-perm-outcome', { sid, perm }))
      await new Promise(r => setTimeout(r, 50))
      reply(reqId, { stopReason: 'end_turn', model: currentModel, effort: currentEffort })
      record('turn-done', { sid, text, cancelled: false, stopReason: 'end_turn', model: currentModel, effort: currentEffort })
      return
    }
    if (mode === 'auto') record('did-unasked', { sid, text })
    else if (text.includes('[[ask]]') || text.includes('[[ask-no-once]]') || has('--ask-on-prompt') || has('--ask-no-allow-once')) {
      const noOnce = text.includes('[[ask-no-once]]') || has('--ask-no-allow-once')
      let permParams
      if (profile === 'agy') {
        const tcId = `call_agy_${++msgCounter}`
        const cmd = 'echo ok > probe.txt'
        const rawInput = { CommandLine: cmd, WaitMsBeforeAsync: 5000, toolSummary: 'Write ok to probe.txt' }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: tcId, name: 'run_command', args: rawInput, status: 'in_progress', kind: 'execute', title: cmd, rawInput } } })
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: tcId, name: 'run_command', args: rawInput, status: 'pending', kind: 'execute', title: cmd, rawInput } } })
        permParams = {
          sessionId: sid,
          toolCall: { sessionUpdate: 'tool_call', toolCallId: tcId, name: 'run_command', args: rawInput, status: 'pending', kind: 'execute', title: cmd, rawInput },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        }
      } else if (profile === 'claude-code') {
        const tcId = `toolu_cc_${++msgCounter}`
        const cmd = 'echo ok > probe.txt'
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: tcId, name: 'Bash', rawInput: {}, status: 'pending', title: 'Terminal', kind: 'execute', content: [] } } })
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: tcId, rawInput: { command: cmd, description: 'Write probe file' }, title: cmd } } })
        permParams = {
          sessionId: sid,
          toolCall: {
            toolCallId: tcId, name: 'Bash', status: 'pending', kind: 'execute', title: cmd,
            rawInput: { command: cmd, description: 'Write probe file' },
            content: [{ type: 'content', content: { type: 'text', text: 'Write probe file' } }],
            locations: [{ path: join(process.cwd(), 'probe.txt') }],
          },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Yes' },
            { optionId: 'allow-with-updates', kind: 'allow_always', name: 'Yes, and allow similar commands' },
            { optionId: 'reject', kind: 'reject_once', name: 'No' },
          ],
        }
      } else {
        const options = noOnce
          ? [{ optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }]
          : [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }]
        permParams = {
          sessionId: sid,
          toolCall: {
            kind: 'edit', title: 'Write note.txt',
            rawInput: { command: 'echo hi > note.txt' },
            content: [{ type: 'diff', path: 'note.txt', oldText: null, newText: 'hi\n' }],
          },
          options,
        }
      }
      const perm = await agentRequest('session/request_permission', permParams)
      record('perm-outcome', { sid, text, perm })
      if (perm?.result?.outcome?.outcome === 'cancelled' || cancelled) {
        reply(reqId, { stopReason: 'cancelled' })
        return
      }
      if (profile === 'agy' || profile === 'claude-code') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: permParams.toolCall.toolCallId, status: 'completed' } } })
      }
    }

    const delayMatch = text.match(/\[\[delay:(\d+)\]\]/)
    const ms = delayMatch ? Number(delayMatch[1]) : promptDelay
    if (text.includes('[[partial]]') && ms > 0) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: `msg_${++msgCounter}`, content: { type: 'text', text: '1\n2\n3\n4' } } } })
    }
    if (ms > 0) {
      let t
      await Promise.race([new Promise(r => { t = setTimeout(r, ms) }), cancelPromise])
      if (t) clearTimeout(t)
    }
    if (ignoreThisCancel) await new Promise(() => {})
    const stopMatch = text.match(/\[\[stop:([a-z_]+)\]\]/)
    const stopReason = cancelled ? 'cancelled' : (stopMatch ? stopMatch[1] : 'end_turn')
    if (geminiDir && sid && !cancelled) {
      const logDir = join(geminiDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
      mkdirSync(logDir, { recursive: true })
      const tpath = join(logDir, 'transcript_full.jsonl')
      const nowIso = new Date().toISOString()
      appendFileSync(tpath, JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: text, ...(pictures.length === 0 ? {} : { media: pictures.map(({ mimeType }, n) => ({ mime_type: mimeType, uri: `/kept/by/agy/${n}` })) }) }) + '\n')
      appendFileSync(tpath, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: `reply:${text}` }) + '\n')
    }
    if (claudeLogDir && sid && !cancelled) {
      mkdirSync(claudeLogDir, { recursive: true })
      const cpath = join(claudeLogDir, `${sid}.jsonl`)
      const nowIso = new Date().toISOString()
      const said = pictures.length === 0 ? text : [...(text === '' ? [] : [{ type: 'text', text }]), ...pictures.map(({ mimeType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } }))]
      appendFileSync(cpath, JSON.stringify({ type: 'user', timestamp: nowIso, message: { role: 'user', content: said } }) + '\n')
      // Real Claude Code tells its model in a row of its own where it put them.
      if (pictures.length > 0) appendFileSync(cpath, JSON.stringify({ type: 'user', isMeta: true, timestamp: nowIso, message: { role: 'user', content: pictures.map((_, n) => ({ type: 'text', text: `[Image: source: /kept/by/claude/${n}]` })) } }) + '\n')
      appendFileSync(cpath, JSON.stringify({ type: 'assistant', timestamp: nowIso, message: { role: 'assistant', content: [{ type: 'text', text: `reply:${text}` }] } }) + '\n')
    }
    // Real agy and real claude-agent-acp never emit new agent_message_chunk frames after session/cancel.
    if (!cancelled && !text.includes('[[chunks]]') && !burstMatch) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: `msg_${++msgCounter}`, content: { type: 'text', text: `reply:${text}` } } } })
    }
    record('turn-done', { sid, text, cancelled, stopReason, model: currentModel, effort: currentEffort })
    if (profile === 'agy' || profile === 'claude-code') {
      reply(reqId, { stopReason, usage: { inputTokens: 10, outputTokens: cancelled ? 0 : 4, totalTokens: 14 } })
      if (profile === 'claude-code' && titleUpdate && !cancelled) {
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', title: titleUpdate, updatedAt: new Date().toISOString() } } })
        }, 15).unref()
      }
    } else {
      reply(reqId, { stopReason, model: currentModel, effort: currentEffort })
    }
    if (text.includes('[[ask-after]]')) askOutsideTurn(sid)
  } finally {
    activeTurns.delete(sid)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  record('recv', { msg })

  if ('id' in msg && !('method' in msg)) {
    const resolve = agentPending.get(msg.id)
    if (resolve) { agentPending.delete(msg.id); resolve(msg) }
    return
  }

  const { id, method, params } = msg
  if (hangMethod && method === hangMethod) return
  if (method === 'initialize') {
    if (failInit !== undefined) { fail(id, failInit, 'Authentication required'); return }
    const caps = authState ? { auth: { status: {} } } : {}
    reply(id, { protocolVersion: 1, agentCapabilities: caps, agentInfo: { name: 'fake-acp', version: '0.1.0' } })
    if (badLines) void emitBadLines(id)
    if (spamBadLines > 0) { for (let i = 0; i < spamBadLines; i++) process.stdout.write(`bad-json-${i}\n`) }
    return
  }
  if (method === 'auth/status') {
    if (profile === 'claude-code') {
      send({ jsonrpc: '2.0', method: '_auth/status_update', params: { authStatus: { kind: 'account', label: 'Fake' } } })
      send({ jsonrpc: '2.0', method: 'auth/status_update', params: { state: authState ?? 'authenticated' } })
    }
    reply(id, { state: authState ?? 'authenticated' })
    return
  }
  if (method === 'session/new') {
    if (failNew !== undefined) { fail(id, failNew, 'Authentication required'); return }
    const sessionId = fixedId ?? `s-${process.pid}-${++sessionCounter}`
    register(sessionId)
    reply(id, { sessionId, configOptions: configOptions() })
    if (closeStdin) setTimeout(() => { process.stdin.destroy(); setTimeout(() => process.exit(0), 200) }, 10)
    if (crashAfterNew) process.stdout.write('', () => process.exit(1))
    if (askIdle) askOutsideTurn(sessionId)
    return
  }
  if (method === 'session/resume') {
    const finishResume = () => {
      if (unknownResume) { fail(id, -32002, 'Session not found'); return }
      if (profile === 'claude-code') {
        send({ jsonrpc: '2.0', method: '_auth/status_update', params: { authStatus: { kind: 'account', label: 'Fake' } } })
        send({ jsonrpc: '2.0', method: 'auth/status_update', params: { state: authState ?? 'authenticated' } })
        currentModel = 'default'
      }
      if (resetOnResume) {
        currentModel = 'model-a'; currentEffort = 'high'
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params?.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } })
      }
      register(params?.sessionId)
      reply(id, { sessionId: params?.sessionId, configOptions: configOptions() })
    }
    if (resumeDelay > 0) setTimeout(finishResume, resumeDelay)
    else finishResume()
    return
  }
  if (method === 'session/set_mode') {
    if (refuseMode) { fail(id, -32602, `Mode ${params?.modeId} is not available in this session`); return }
    mode = params?.modeId
    reply(id, {})
    return
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = params ?? {}
    if (refuseReplay && value === refuseReplay) { fail(id, -32602, `Refused option ${value}`); return }
    if (configId === 'model') {
      const m = models.find(x => x.value === value)
      if (!m) { fail(id, -32602, `Unknown model: ${value}`); return }
      currentModel = m.value
      reply(id, { configOptions: configOptions() })
      return
    }
    if (configId === effortId) {
      const m = models.find(x => x.value === currentModel)
      if (!m?.efforts.includes(value)) { fail(id, -32602, `Invalid effort: ${value}`); return }
      currentEffort = value
      reply(id, { configOptions: configOptions() })
      return
    }
    fail(id, -32602, `Unknown configId: ${configId}`)
    return
  }
  if (method === 'session/prompt') { void handlePrompt(id, params); return }
  if (method === 'session/cancel') { activeTurns.get(params?.sessionId)?.cancel(); return }
  if (method === 'session/close') {
    if (closeDelay > 0) setTimeout(() => reply(id, {}), closeDelay)
    else reply(id, {})
    return
  }
  if (id !== undefined) fail(id, -32601, `Unknown method: ${method}`)
})

let holdTimer
if (ignoreEof) {
  holdTimer = setTimeout(() => {}, 120_000)
  process.on('SIGTERM', () => { process.exit(0) })
}
rl.on('close', () => {
  record('stdin-close')
  if (!ignoreEof) {
    if (closeDelay > 0) setTimeout(() => process.exit(0), closeDelay)
    else process.exit(0)
  }
})
process.on('exit', () => { if (holdTimer) clearTimeout(holdTimer); record('exit') })
