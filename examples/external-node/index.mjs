/**
 * An external A2A node: signs its card and serves it, fetches a peer's card
 * with an audience-bound OriginClaim envelope (origin-claim.mjs), delivers a
 * direct route with caller_session / task_id / context_id, and formats +
 * parses the receipt — through the four npm subpath exports.
 *
 * Run: npm install && node index.mjs            (against the built-in mock peer)
 * Against a real host (see README.md for what its operator does first):
 *   A2A_EXAMPLE_PORT=39999 A2A_PEER_URL=http://host:port A2A_PEER_TEAM=dsh node index.mjs
 * Set A2A_EXAMPLE_URL when the host reaches this node by another address, and
 * A2A_EXAMPLE_KEY to a file so the caller handle stays the same between runs.
 */
import { createServer } from 'node:http'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { originClaimHeaders } from './origin-claim.mjs'

// ① ② ③ ④ — the four subpaths this example exercises:
import { signCard, verifyCard } from '@nelsonlongxiang/dsh-open-a2a-net/card'
import { A2aClient } from '@nelsonlongxiang/dsh-open-a2a-net/a2a-client'
import { formatReceipt, parseReceipt } from '@nelsonlongxiang/dsh-open-a2a-net/receipt'
import { withinRouteBodyCap } from '@nelsonlongxiang/dsh-open-a2a-net/transport-caps'

// ── Self-implementation 1: identity key. A host's operator links this key's caller handle, so keep it (A2A_EXAMPLE_KEY) ──
const keyFile = process.env.A2A_EXAMPLE_KEY
const privateKey = keyFile !== undefined && existsSync(keyFile) ? createPrivateKey(readFileSync(keyFile)) : generateKeyPairSync('ed25519').privateKey
if (keyFile !== undefined && !existsSync(keyFile)) writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
const publicKey = createPublicKey(privateKey)
const MY_ZONE = 'ext-demo'
// A real host admits `<zone>/<8 hex>` as the caller of a delivery, not a free-form label.
const MY_CALLER = `${MY_ZONE}/${createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest('hex').slice(0, 8)}`
const listen = (server, port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)) })

// ── ① /card — sign this node's agent card ──
const card = signCard({
  name: 'external demo node',
  session: 'ext-demo-session',
  team: MY_ZONE,
  capabilities: { route: true, async: true, roster: true },
  expiresAt: Date.now() + 172_800_000,
}, privateKey)
console.log('[card] signed:', card.team, 'sig ok →', verifyCard(card, Date.now()).ok, '· caller:', MY_CALLER)

// ── Self-implementation 2: serve that card — a receiver fetches it to check your envelope ──
// Beside the signed core, a host reads two lists: the handles of this node's agents, and the hosts this node names back.
const realPeer = process.env.A2A_PEER_URL
const served = { ...card, sessionTeams: [{ team: MY_CALLER, name: 'external demo agent', description: '' }], ...(realPeer === undefined ? {} : { peers: [realPeer] }) }
const own = createServer((req, res) => {
  if (new URL(req.url, 'http://x').pathname !== '/.well-known/agent-card.json') { res.statusCode = 404; res.end('{}'); return }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(served))
})
const localUrl = await listen(own, Number(process.env.A2A_EXAMPLE_PORT ?? 0))
const MY_BASE_URL = process.env.A2A_EXAMPLE_URL ?? localUrl
// `node index.mjs serve` only serves the card: the host reads it when its operator adds this node's handle.
if (process.argv[2] === 'serve') {
  console.log('[serve] card at', MY_BASE_URL, '· ask the host operator to add', MY_CALLER)
  await new Promise(() => {})
}

// ── Self-implementation 3: transport + schedule seams for the client ──
const fetchImpl = (url, init) => fetch(url, init).then(async r => ({ ok: r.ok, status: r.status, text: () => r.text() }))
const schedule = (cb, ms) => { const t = setTimeout(cb, ms); return () => clearTimeout(t) }

const peerKey = generateKeyPairSync('ed25519')
const peerCard = signCard({ name: 'mock peer', session: 'mock-session', team: 'peer-zone', capabilities: { route: true }, expiresAt: Date.now() + 3600_000 }, peerKey.privateKey)

// Mock peer: serves the card, verifies the envelope on delivery, answers.
const mock = createServer((req, res) => {
  if (req.url === '/.well-known/agent-card.json') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(peerCard)); return }
  if (req.url === '/a2a/direct' && req.method === 'POST') {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const msg = JSON.parse(body)
      const verdict = verifyCard(peerCard, Date.now()) // a real host verifies the CALLER's envelope against the card it fetches from the caller; the mock only echoes the correlation shape
      const receipt = formatReceipt(msg.task_id ?? 'direct-demo', 'processed by mock peer', { outcome: 'completed', idempotencyKey: msg.task_id })
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ routed: verdict.ok, result: { text: receipt }, task_id: msg.task_id, context_id: msg.context_id }))
    })
    return
  }
  res.statusCode = 404; res.end('{}')
})
const PEER_URL = realPeer ?? await listen(mock, 0)
const PEER_TEAM = process.env.A2A_PEER_TEAM ?? 'peer-zone'

// The client calls this once per request with that request's URL, method and body: the envelope is bound to them.
const originClaim = target => originClaimHeaders({ zone: MY_ZONE, baseUrl: MY_BASE_URL, privateKey }, target)
const client = new A2aClient({ apiKey: process.env.A2A_KEY ?? '', sessionId: 'ext-demo-session', cardCaller: MY_ZONE, originClaim, schedule, fetch: fetchImpl })

// ── ② /a2a-client — fetch the peer's FULL card via the envelope ──
const fetched = await client.fetchCardDetail(PEER_URL)
if (!fetched.ok) throw new Error('card fetch failed: ' + fetched.reason)
console.log('[client] peer card verified:', fetched.card.team, fetched.card.name)

// ── ④ /transport-caps — check the body budget before the wire ──
const message = 'hello from an external node'
console.log('[caps] body within route cap:', withinRouteBodyCap(Buffer.byteLength(JSON.stringify({ team: PEER_TEAM, message }), 'utf8')))

// ── ③ /a2a-client delivery — caller_session / task_id / context_id ride the body ──
const taskId = `direct-ext-${Math.random().toString(16).slice(2, 10)}`
const contextId = `ctx-ext-${Math.random().toString(16).slice(2, 10)}`
const reply = await client.routeDirect(PEER_URL, PEER_TEAM, message, contextId, undefined, MY_CALLER, false, taskId)
if (reply.ok !== true) throw new Error('delivery failed: ' + String(reply.error))
console.log('[route] delivered:', reply.task_id, '· context:', reply.context_id)

// ── ④ /receipt — format a receipt, parse it back, and read the peer's ──
const demoReceipt = formatReceipt(taskId, 'external node round-trip', { outcome: 'completed', idempotencyKey: taskId })
const parsed = parseReceipt(demoReceipt)
console.log('[receipt] parsed:', `[A2A receipt] task ${parsed.taskId} ${parsed.summary}`)

if (realPeer === undefined) mock.close()
own.close()
