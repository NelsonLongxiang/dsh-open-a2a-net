// Local fake codex binary target for Windows CI trials (invoked via a tiny C# codex.exe shim).
// Implements `queue --help`, `queue --thread <id> --message=<text> --resume`, and `app-server` (`thread/name/set`).
// Calls the local fake Anthropic server (`ANTHROPIC_BASE_URL`, `try/model.mjs`) so no real account or network is used.
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const codexHome = process.env.CODEX_HOME
const deliveryLog = process.env.FAKE_CODEX_LOG
const modelUrl = process.env.ANTHROPIC_BASE_URL

if (args[0] === 'queue' && args.includes('--help')) {
  console.log('Usage: codex queue --thread <id> --message <text> --resume')
  process.exit(0)
}

if (args[0] === 'app-server') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const raw of rl) {
    if (!raw.trim()) continue
    let msg
    try { msg = JSON.parse(raw) } catch { continue }
    if (msg.method === 'initialize') {
      process.stdout.write(`${JSON.stringify({ id: msg.id, result: { serverInfo: { name: 'fake-codex' } } })}\n`)
      continue
    }
    if (msg.method === 'thread/name/set') {
      const { threadId, name } = msg.params ?? {}
      const idxPath = join(codexHome, 'session_index.jsonl')
      const lines = existsSync(idxPath) ? readFileSync(idxPath, 'utf8').split('\n').filter(Boolean) : []
      const updated = lines.map(l => {
        try { const o = JSON.parse(l); return o.id === threadId ? JSON.stringify({ ...o, thread_name: name }) : l } catch { return l }
      })
      writeFileSync(idxPath, `${updated.join('\n')}\n`, 'utf8')
      process.stdout.write(`${JSON.stringify({ id: msg.id, result: { threadId, name } })}\n`)
    }
  }
  process.exit(0)
}

if (args[0] === 'queue') {
  let threadId = '', message = ''
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a === '--thread') threadId = args[++i] ?? ''
    else if (a.startsWith('--thread=')) threadId = a.slice('--thread='.length)
    else if (a === '--message') message = args[++i] ?? ''
    else if (a.startsWith('--message=')) message = a.slice('--message='.length)
  }
  const rollout = join(codexHome, 'sessions', '2026', '12', '29', `rollout-2026-12-29T00-00-00-${threadId}.jsonl`)
  if (!existsSync(rollout)) process.exit(2)
  const existing = readFileSync(rollout, 'utf8').split('\n').filter(Boolean)
  const priorUsers = existing.filter(l => l.includes('"user_message"')).length
  const round = priorUsers + 1
  const nowIso = () => new Date().toISOString()

  if (deliveryLog) appendFileSync(deliveryLog, `${JSON.stringify({ at: Date.now(), threadId, round, chars: message.length })}\n`, 'utf8')
  appendFileSync(rollout, `${JSON.stringify({ timestamp: nowIso(), type: 'event_msg', payload: { type: 'user_message', message } })}\n`, 'utf8')

  // Determine the deterministic 3-step reply via the local fake Anthropic model server.
  const firstUser = existing.find(l => l.includes('"user_message"')) ?? message
  const tag = /step3|stoptest|restarttest/.exec(`${firstUser}\n${message}`)?.[0] ?? 'step3'
  const promptWord = tag === 'step3' && round >= 3
    ? 'say the word STEP3_DONE'
    : tag === 'restarttest' && round >= 3
      ? 'say the word RESTART_DONE'
      : `say the word ROUND_${round}`

  let reply = `round ${round} ok`
  if (modelUrl) {
    try {
      const r = await fetch(`${modelUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'made-up', stream: false, messages: [{ role: 'user', content: promptWord }] }),
      })
      const j = await r.json()
      reply = j?.content?.[0]?.text ?? reply
    } catch { /* fallback to local reply */ }
  }
  if ((tag === 'step3' || tag === 'restarttest') && round >= 3) reply = `${reply}\n目标完成`

  appendFileSync(rollout, `${JSON.stringify({ timestamp: nowIso(), type: 'event_msg', payload: { type: 'agent_message', message: reply } })}\n`, 'utf8')
  appendFileSync(rollout, `${JSON.stringify({ timestamp: nowIso(), type: 'event_msg', payload: { type: 'task_complete' } })}\n`, 'utf8')
  console.log(`Queued message ${randomUUID()} for thread ${threadId}.`)
  process.exit(0)
}

process.exit(1)
