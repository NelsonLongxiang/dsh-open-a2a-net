/** CLI and MCP use the same action descriptors and signed home transport. No credentials or shell data in client logs. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

const string = description => ({ type: 'string', description })
const positive = { type: 'integer', minimum: 1 }
const address = string('The exact a2a://…/terminal/… address returned by start')
const next = string('Full team handle allowed to take the keyboard next')
const text = string('Bash input, at most 16 KiB. Do not put secrets in a shared terminal.')
const epoch = { ...positive, description: 'The current hand epoch from read' }
const requestId = { type: 'string', format: 'uuid', description: 'Reuse this UUID v4 to retry the same request' }
const definitions = [
  ['start', 'Open shared Bash in a team folder. Anyone with the keyboard runs as the host user. No sandbox.', {
    team: string('Full canvas team name'), folder: string('Folder under the team root on the host'), text, next,
  }, ['team', 'folder']],
  ['read', 'Read a page and the last process sample before taking over. A signed read by the current hand keeps it active.', {
    address, offset: { type: 'integer', minimum: 0, maximum: 1_000_000 }, count: { ...positive, maximum: 200 },
  }, ['address']],
  ['type', 'Type as the current hand, or interrupt the foreground command. Use text or interrupt, never both.', {
    address, epoch, seq: { ...positive, description: 'Use nextSeq from read. Retry with the same epoch and sequence.' },
    text, submit: { type: 'boolean', default: true }, interrupt: { type: 'boolean', const: true }, next,
  }, ['address', 'epoch', 'seq']],
  ['take', 'Take the keyboard after nomination, departure or inactivity (default 10 minutes). Check the returned screen before typing. Jobs continue.', { address, epoch }, ['address', 'epoch']],
  ['stop', 'Close the shared terminal and terminate its process tree.', { address }, ['address']],
  ['ledger', 'Page through the team audit trail without input or output text.', {
    address, member: string('Full actor handle'), before: positive, limit: { ...positive, maximum: 100 },
  }, ['address']],
]
export const terminalTools = definitions.map(([name, description, fields, required]) => {
  const readOnlyHint = name === 'read' || name === 'ledger'
  return {
    name, description, inputSchema: { type: 'object', properties: { ...fields, requestId }, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: !readOnlyHint },
  }
})

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const bad = { ok: false, code: 'bad-request', next: 'Check terminal arguments, including address, epoch, sequence and UUID v4.' }

/** An MCP client can select one of six actions. Neither its name nor its arguments can change the destination or actor. */
export async function dispatch(name, args, post) {
  const tool = terminalTools.find(t => t.name === name)
  if (!tool || !object(args)) return bad
  const { properties, required } = tool.inputSchema
  if (name !== 'start' && (typeof args.address !== 'string' || !/^a2a:\/\/[^/]+\/terminal\/[a-f0-9-]{36}$/.test(args.address))) return bad
  if (name === 'type' && (args.interrupt === true ? args.text !== undefined || args.submit !== undefined
    : args.interrupt !== undefined || typeof args.text !== 'string')) return bad
  if (!required.every(k => Object.hasOwn(args, k)) || Object.entries(args).some(([k, v]) => {
    if (!Object.hasOwn(properties, k)) return true
    const field = properties[k]
    return field.type === 'integer'
      ? !Number.isSafeInteger(v) || v < field.minimum || v > (field.maximum ?? Number.MAX_SAFE_INTEGER)
      : typeof v !== field.type
  })) return bad
  const id = args.requestId ?? randomUUID()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return bad
  const body = JSON.stringify({ ...args, act: name, requestId: id })
  if (Buffer.byteLength(body) > 65_536) return bad
  try {
    const reply = await post(body)
    if (object(reply) && typeof reply.ok === 'boolean') return { ...reply, requestId: id }
  } catch { /* a lost answer is not a refused write */ }
  return { ok: false, code: 'no-receipt', requestId: id,
    next: 'Check read and ledger. If retrying, use the same request ID, epoch, sequence and input.' }
}

export async function terminalCommand(args, flags, post) {
  const [name, target] = args
  const tool = terminalTools.find(t => t.name === name)
  if (!tool || args.length !== (name === 'start' ? 1 : 2)) return bad
  const options = target === undefined ? {} : { address: target }
  for (const [flag, value] of flags) {
    if (['--home', '--key', '--json'].includes(flag)) continue
    if (flag === '--stdin') {
      if (flags.has('--text') || !['type', 'start'].includes(name)) return bad
      const chunks = []
      let bytes = 0
      for await (const chunk of process.stdin) {
        if ((bytes += chunk.length) > 16_384) return bad
        chunks.push(chunk)
      }
      try { options.text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) }
      catch { return bad }
      continue
    }
    if (flag === '--no-enter') { options.submit = false; continue }
    const key = flag === '--request-id' ? 'requestId' : flag.slice(2)
    const field = tool.inputSchema.properties[key]
    if (!field) return bad
    options[key] = field.type === 'integer' ? Number(value) : value
  }
  return dispatch(name, options, post)
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/** Minimal stdio MCP server. No background subscription or unsolicited context. */
export async function terminalMcp(post, version) {
  let initialized = false
  const send = async message => {
    if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain')
  }
  async function handle(line) {
    let request
    try { request = JSON.parse(line) } catch {
      return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const id = request?.id
    const reply = result => send({ jsonrpc: '2.0', id, result })
    const fail = (code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return fail(-32600, 'Invalid request')
    if (id === undefined) return // Notifications never initiate an action.
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return fail(-32600, 'Invalid request')
    const { method, params } = request
    if (method === 'ping') return reply({})
    if (method === 'initialize') {
      if (initialized || typeof params?.protocolVersion !== 'string') return fail(-32602, 'Invalid initialization')
      initialized = true
      return reply({
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'a2a-net-terminal', version },
      })
    }
    if (!initialized) return fail(-32600, 'Initialize first')
    if (method === 'tools/list') return reply({ tools: terminalTools })
    if (method !== 'tools/call') return fail(-32601, 'Method not found')
    if (!terminalTools.some(t => t.name === params?.name)) return fail(-32602, 'Unknown tool')
    const result = await dispatch(params.name, params.arguments, post)
    return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: !result.ok })
  }

  let pending = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    if (pending.length > 131_072) return
    for (const line of lines) {
      if (line.length > 131_072) return
      if (line.trim()) await handle(line)
    }
  }
}
