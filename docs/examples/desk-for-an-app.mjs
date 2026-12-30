// Minimal zero-dependency example: proxy a reception desk to an internal web app ("仓库应用").
// Colleague identity ALWAYS comes from the app's own server-side login session — never from headers or browser body.
// The delegate token stays on the server and is never sent to the browser.
import { createServer } from 'node:http'

const A2A_HOST = process.env.A2A_HOST ?? 'http://127.0.0.1:43321'
const DESK_TOKEN = process.env.DESK_TOKEN ?? 'dshod_replace_with_desk_ask_warehouse_token' // 拿凭证见 docs/guides/desk.md#拿凭证
const DESK_NAME = 'warehouse'
const SESSIONS = new Map([
  ['demo-morgan', { id: 'emp-101', name: 'Morgan' }],
  ['demo-robin', { id: 'emp-102', name: 'Robin' }],
])

function currentColleague(req) {
  const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
  return sid ? SESSIONS.get(sid) : undefined
}

const HTML = `<!doctype html><meta charset="utf-8"><title>仓库应用</title>
<main id="app-main"><h1>库存总览</h1><p>蓝色收纳箱（大号）：可用 42 箱，在途 10 箱</p></main>
<input id="q" placeholder="问接待台眼前这一页…"><button id="go">问</button><pre id="out"></pre>
<script>
go.onclick = async () => {
  out.textContent = ''
  const pageText = Array.from(document.getElementById('app-main').innerText).slice(0, 32768).join('')
  const res = await fetch('/api/desk', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: q.value, page: { title: document.title, url: location.href, text: pageText } }),
  })
  if (!res.ok) { out.textContent = await res.text(); return }
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = ''
  for (;;) {
    const { done, value } = await reader.read(); if (done) break
    buf += dec.decode(value, { stream: true })
    const parts = buf.split('\\n\\n'); buf = parts.pop() ?? ''
    for (const part of parts) {
      const m = /event: ([a-z]+)\\ndata: (.+)/.exec(part)
      if (!m) continue
      const d = JSON.parse(m[2])
      if (m[1] === 'text') out.textContent += d.text
      else if (m[1] === 'done') out.textContent = d.text
      else if (m[1] === 'error') out.textContent += '\\n[' + d.error + ']'
    }
  }
}
</script>`

createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/') {
      const headers = { 'content-type': 'text/html; charset=utf-8' }
      // Demo only: auto-signs in as Morgan — replace with your own app's login flow.
      if (!currentColleague(req)) headers['set-cookie'] = 'sid=demo-morgan; HttpOnly; SameSite=Lax; Path=/'
      res.writeHead(200, headers); res.end(HTML); return
    }
    if (req.method === 'POST' && req.url === '/api/desk') {
      const colleague = currentColleague(req)
      if (!colleague) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"not signed in"}'); return }
      const chunks = []; for await (const c of req) chunks.push(c)
      const { text, page, request_id } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const upstream = await fetch(`${A2A_HOST}/__dsh_a2a/desk/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-owner-delegate': DESK_TOKEN },
        body: JSON.stringify({ desk: DESK_NAME, colleague, text, page, request_id }),
      })
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' })
      for await (const chunk of upstream.body) res.write(chunk)
      res.end(); return
    }
    res.writeHead(404); res.end('not found')
  } catch {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
    if (!res.writableEnded) res.end('{"error":"upstream error"}')
  }
}).listen(3100, '127.0.0.1', () => console.log('仓库应用样例: http://127.0.0.1:3100'))
