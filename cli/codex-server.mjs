/**
 * One request to the server that the windows of Codex share on this machine (Codex starts it by itself from 0.180.0 on). `codex app-server proxy` joins its standard input
 * and output to that server's socket, which Node cannot open on Windows; what goes over it is JSON-RPC in a WebSocket.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const MESSAGE_MOST = 8 * 1024 * 1024
/** So long the connection stays after an answer: the server answers first and then sets to work, and what it does for a connection that is gone it leaves off. */
const STAYS_MS = 2_000

/** One frame of ours. A client's frames are masked. */
function frame(text, op = 1) {
  const data = Buffer.from(text), mask = randomBytes(4), long = data.length >= 126, huge = data.length > 0xffff
  const head = Buffer.alloc(huge ? 10 : long ? 4 : 2)
  head[0] = 0x80 | op
  head[1] = 0x80 | (huge ? 127 : long ? 126 : data.length)
  if (huge) head.writeBigUInt64BE(BigInt(data.length), 2); else if (long) head.writeUInt16BE(data.length, 2)
  for (let n = 0; n < data.length; n++) data[n] ^= mask[n % 4]
  return Buffer.concat([head, mask, data])
}

/** Takes what comes in, in whatever pieces: gives the first line of the server's greeting once, then each whole message. Throws on what no server of this kind sends. */
function listener(greeted, told, pong) {
  let rest = Buffer.alloc(0), part = [], size = 0, up = false
  return piece => {
    rest = Buffer.concat([rest, piece])
    if (!up) {
      const end = rest.indexOf('\r\n\r\n')
      if (end < 0) { if (rest.length > 16_384) throw new Error('no greeting'); return }
      up = true
      greeted(rest.toString('latin1', 0, rest.indexOf('\r\n')))
      rest = rest.subarray(end + 4)
    }
    while (rest.length >= 2) {
      const short = rest[1] & 127, from = short === 127 ? 10 : short === 126 ? 4 : 2
      if (rest.length < from) return
      const length = short === 127 ? Number(rest.readBigUInt64BE(2)) : short === 126 ? rest.readUInt16BE(2) : short
      if (length + size > MESSAGE_MOST) throw new Error('too much at once')
      if (rest.length < from + length) return
      const op = rest[0] & 15, data = rest.subarray(from, from + length), last = (rest[0] & 128) !== 0
      rest = rest.subarray(from + length)
      if (op === 9) pong(data)
      if (op > 2) continue
      part.push(data); size += length
      if (last) { const whole = Buffer.concat(part).toString('utf8'); part = []; size = 0; told(whole) }
    }
  }
}

/**
 * Put one request to it; without a method only whether it is there is looked at.
 * @returns `{ result }`; `{ refused }`, its own reason, when it said no: then nothing was done; `{ sent: true }` when the request had gone out and no answer came, so nobody
 *   knows; undefined when there is no such server, or it did not come to the request.
 */
export function askCodex(file, env, method, params, ms = 8_000) {
  return new Promise(resolve => {
    let sent = false, over = false
    const child = spawn(file, ['app-server', 'proxy'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env })
    const end = answer => {
      if (over) return
      over = true
      clearTimeout(limit)
      setTimeout(() => { child.stdin.end(frame('', 8)); setTimeout(() => { child.kill('SIGKILL') }, 1_000) }, STAYS_MS)
      resolve(answer ?? (sent ? { sent } : undefined))
    }
    const limit = setTimeout(() => { end() }, ms)
    const say = message => { child.stdin.write(frame(JSON.stringify(message))) }
    const hear = listener(line => {
      if (!/^HTTP\/1\.1 101\b/.test(line)) throw new Error('no such server')
      say({ id: 0, method: 'initialize', params: { clientInfo: { name: 'a2a-net', title: 'A2A-NET', version: '1' }, capabilities: { experimentalApi: true } } })
    }, text => {
      const { id, method: theirs, result, error } = JSON.parse(text)
      // What it tells or asks of its own accord is for its windows.
      if (theirs !== undefined) return
      if (id === 0) {
        if (error !== undefined) throw new Error('not let in')
        if (method === undefined) { end({ result }); return }
        say({ method: 'initialized' })
        sent = true
        say({ id: 1, method, params })
      } else if (id === 1) end(error === undefined ? { result } : { refused: String(error?.message ?? '') })
    }, data => { child.stdin.write(frame(data, 10)) })
    child.on('error', () => { end() }).on('close', () => { end() })
    child.stdin.on('error', () => { end() })
    child.stdout.on('data', piece => { if (!over) try { hear(piece) } catch { end() } })
    child.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  })
}

/**
 * Run one JSON-RPC method against a short-lived `codex app-server` over its own stdin/stdout (one JSON line each), then close it.
 * Raw error text from Codex never leaves this function.
 * @returns `{ result }`, `{ refused: true }`, `{ sent: true }`, or undefined when the server could not start.
 */
export function askCodexStdio(file, env, method, params, ms = 10_000) {
  return new Promise(resolve => {
    let over = false, sent = false, text = ''
    const child = spawn(file, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env })
    const end = answer => {
      if (over) return
      over = true
      clearTimeout(limit)
      try { child.stdin.end() } catch { /* closing */ }
      const killer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, 1_500)
      killer.unref?.()
      child.once('exit', () => { clearTimeout(killer) })
      resolve(answer ?? (sent ? { sent: true } : undefined))
    }
    const limit = setTimeout(() => { end() }, ms)
    const write = message => { child.stdin.write(`${JSON.stringify(message)}\n`) }
    child.on('error', () => { end() }).on('close', () => { end() })
    child.stdin.on('error', () => { end() })
    child.stdout.on('data', chunk => {
      if (over) return
      text += chunk.toString('utf8')
      if (text.length > MESSAGE_MOST) { end(); return }
      for (let nl; (nl = text.indexOf('\n')) >= 0; text = text.slice(nl + 1)) {
        const line = text.slice(0, nl).trim()
        if (line === '') continue
        let message
        try { message = JSON.parse(line) } catch { end(); return }
        if (message.id === 1) {
          if (message.error !== undefined) { end({ refused: true }); return }
          write({ method: 'initialized' })
          sent = true
          write({ id: 2, method, params })
        } else if (message.id === 2) {
          end(message.error === undefined ? { result: message.result } : { refused: true })
          return
        }
      }
    })
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'a2a-net', title: 'A2A-NET', version: '1' }, capabilities: { experimentalApi: true } } })
  })
}
