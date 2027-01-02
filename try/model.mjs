// A made-up Anthropic server for trials with the real Claude Code: it never reaches a model, and asks nothing of anybody's account.
//   say the word X …      -> X            run sleep N -> one shell command, then `done`           make a note X (make a slow note X) -> a command that needs leave           anything else -> `ok`
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const textOf = m => typeof m?.content === 'string' ? m.content : (m?.content ?? []).map(p => p.type === 'text' ? p.text : '').join('\n')
export function model(note) {
  let n = 0; const asked = []
  const answerTo = body => {
    const last = body.messages?.at(-1), content = Array.isArray(last?.content) ? last.content : [], tools = new Set((body.tools ?? []).map(t => t.name))
    // What Claude Code asks beside the talk once a turn is over: what its user may type next. It shows the answer in grey in the empty box.
    if (/suggest/i.test(textOf(last)) && /(type|say|ask) next|SUGGESTION MODE/i.test(textOf(last))) return { text: process.env.SUGGESTS ?? 'run the tests again' }
    // What came back for a question is said again, so that a trial can see what the session got.
    const back = content.filter(p => p.type === 'tool_result').map(p => typeof p.content === 'string' ? p.content : (p.content ?? []).map(q => q.text ?? '').join('\n')).join('\n')
    if (/Which comes first/.test(back)) return { text: `heard ${/Beta/.test(back) ? 'Beta' : /Alpha/.test(back) ? 'Alpha' : 'none of them'}` }
    // Words that come together with the result of a command that was stopped are asked about all the same.
    const ASK = { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which comes first?', header: 'Order', multiSelect: false, options: [{ label: 'Alpha', description: 'the first one' }, { label: 'Beta', description: 'the second one' }] }] } }
    if (/ask me which/.test(content.filter(p => p.type === 'text').map(p => p.text).join('\n')) && tools.has('AskUserQuestion')) return ASK
    if (content.some(p => p.type === 'tool_result')) { const more = content.filter(p => p.type === 'text').map(p => p.text).join('\n'), w = /say the word (\w+)/g; const all = [...more.matchAll(w)].map(m => m[1]); return { text: all.length ? all.join(' ') : 'done' } }
    const after = (body.messages ?? []).findLastIndex(m => m.role === 'assistant'), said = (body.messages ?? []).slice(after + 1).map(textOf).join('\n'), sleeps = /run sleep (\d+)/.exec(said), words = [...said.matchAll(/say the word (\w+)/g)].map(m => m[1])
    if (/ask me which/.test(said) && tools.has('AskUserQuestion')) return ASK
    if (sleeps && tools.has('Bash')) return { tool: 'Bash', input: { command: `sleep ${sleeps[1]}`, description: 'waits' } }
    if (sleeps && tools.has('PowerShell')) return { tool: 'PowerShell', input: { command: `Start-Sleep ${sleeps[1]}`, description: 'waits' } }
    const note = /make a (slow )?note ([\w-]+)/.exec(said)
    if (note && tools.has('Bash')) return { tool: 'Bash', input: { command: `touch ${note[2]}.txt${note[1] ? ' && sleep 6' : ''}`, description: 'makes a note' } }
    if (note && tools.has('PowerShell')) return { tool: 'PowerShell', input: { command: `New-Item ${note[2]}.txt${note[1] ? '; Start-Sleep 6' : ''}`, description: 'makes a note' } }
    return { text: words.length ? words.join(' ') : 'ok' }
  }
  const server = createServer((req, res) => {
    const pieces = []; req.on('data', d => pieces.push(d)); req.on('end', () => {
      let body = {}; try { body = JSON.parse(Buffer.concat(pieces).toString('utf8') || '{}') } catch { /* none */ }
      const at = new Date().toISOString().slice(11, 23); asked.push({ at, url: req.url, model: body.model, effort: body.output_config?.effort, tools: body.tools?.length ?? 0, last: textOf(body.messages?.at(-1)).slice(-160) })
      if (note) appendFileSync(note, `${at} ${req.method} ${req.url} ${body.model ?? ''} stream ${String(body.stream)} tools ${String(body.tools?.length ?? 0)} last ${JSON.stringify(textOf(body.messages?.at(-1)).slice(0, 400))}\n`)
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(req.method === 'HEAD' ? 200 : 404, { 'Content-Type': 'application/json' }); res.end('{}'); return }
      if (req.url.includes('count_tokens')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"input_tokens":100}'); return }
      const does = answerTo(body), id = `msg_${String(++n).padStart(6, '0')}`, use = `toolu_${String(n).padStart(6, '0')}`, stop = does.tool ? 'tool_use' : 'end_turn', usage = { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
      const head = { id, type: 'message', role: 'assistant', model: body.model ?? 'made-up', content: [], stop_reason: null, stop_sequence: null, usage }
      if (body.stream !== true) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ...head, content: does.tool ? [{ type: 'tool_use', id: use, name: does.tool, input: does.input }] : [{ type: 'text', text: does.text }], stop_reason: stop })); return }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const ev = (type, data) => { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`) }
      ev('message_start', { message: head })
      if (does.tool) { ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: use, name: does.tool, input: {} } }); ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(does.input) } }) }
      else { ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: does.text } }) }
      ev('content_block_stop', { index: 0 }); ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }); ev('message_stop', {}); res.end()
    })
  })
  return new Promise(go => server.listen(0, '127.0.0.1', () => go({ url: `http://127.0.0.1:${server.address().port}`, asked, close: () => { server.closeAllConnections(); server.close() } })))
}
