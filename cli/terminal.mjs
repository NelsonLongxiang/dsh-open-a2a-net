/** CLI and MCP use the same action descriptors and signed home transport. No credentials or shell data in client logs. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

const string = description => ({ type: 'string', description })
const positive = { type: 'integer', minimum: 1 }
const address = string('The exact a2a://…/terminal/… address returned by start')
const next = string('Optional. Omit unless given the exact full handle of a named successor. Never guess from a role, shift or display name.')
const text = string('Bash input, at most 16 KiB. Do not put secrets in a shared terminal.')
const epoch = { ...positive, description: 'The current hand epoch from read' }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const requestId = { type: 'string', format: 'uuid', pattern: uuid.source, description: 'Omit for a new call. A UUID v4 is generated automatically. Reuse the original only for an identical retry.' }
const definitions = [
  ['start', 'Open shared Bash in a team folder. The starting directory only prevents mistakes. Anyone with the keyboard can do everything the host user can. No sandbox. Edit the open files inside Bash with terminal type. For a disk handoff leave the terminal and workspace open without stop, save or close. Omit next for an unnamed shift. Publish handoff.address and handoff.host to the assigned handoff note via disk write. Do not open another workspace for the note. Keep work private.', {
    team: string('Full canvas team name'), folder: string('Existing relative directory. With work, omit folder for the opened root or pass a subdirectory. Without work, folder is required.'),
    work: { ...string('For a disk use the exact private work returned by disk open. Never put the ID on a handoff note.'), pattern: '^[0-9a-f]{32}$' }, text, next,
  }, ['team']],
  ['read', 'Read the latest screen or resume with after. On a gap, read a fresh page. Check a missing receipt before retrying. A signed read by the writer keeps it active. For a handoff find the shared note with disk look. Use its address and the configured host on every remote terminal call.', {
    address, offset: { type: 'integer', minimum: 0, maximum: 1_000_000 }, count: { ...positive, maximum: 200 },
    after: string('screen.cursor from a previous page. Append text exactly and continue while more is true. Do not combine with offset.'),
    check: { ...requestId, description: 'Your original request ID to check on the terminal host. Use a new ID for the read.' },
  }, ['address']],
  ['type', 'Type as the current hand, or interrupt the foreground command. Use text or interrupt, never both.', {
    address, epoch, seq: { ...positive, description: 'Use nextSeq from read. Retry with the same epoch and sequence.' },
    text, submit: { type: 'boolean', default: true }, interrupt: { type: 'boolean', const: true }, next,
  }, ['address', 'epoch', 'seq']],
  ['take', 'Take the keyboard after nomination, departure or inactivity (default 10 minutes). Check the returned screen before typing. Jobs continue.', { address, epoch }, ['address', 'epoch']],
  ['stop', 'Close the shared terminal and terminate its process tree. For a disk handoff require reason=closed, running=false and your own grant.ok=true. Use grant.work privately with disk save. Lost reply? Use read on the same host with check set to the original stop request ID.', { address }, ['address']],
  ['ledger', 'Read the audit trail for one terminal without input or output text. Use its exact address from start or from the handoff note. To find the note, use disk look. This tool cannot list terminals by team.', {
    address, member: string('Full actor handle'), before: positive, limit: { ...positive, maximum: 100 },
  }, ['address']],
]
export const terminalTools = definitions.map(([name, description, fields, required]) => {
  const readOnlyHint = name === 'read' || name === 'ledger'
  return {
    name, description, inputSchema: { type: 'object', properties: {
      ...fields, requestId, ...(name === 'start' ? {} : {
        host: string('For a remote team only, the terminal host origin already configured at home. Keep using your own home.'),
      }),
    }, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: !readOnlyHint },
  }
})

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const bad = { ok: false, code: 'bad-request', next: 'Check terminal arguments, including address, epoch, sequence and UUID v4.' }

// A hint describes the next manual tool call. Never take, stop, save or send for the caller.
function guidance(name, args, reply) {
  if (name === 'start' && args.work && !reply.ok && reply.code === 'not-found') {
    return '请核对团队和本人正在使用的工作区。还没打开工作时，先用 disk open，再用它返回的 work 开终端。'
  }
  if (!reply.ok) return
  if (name === 'start' && args.work && reply.running === true && reply.handoff?.address === reply.address && reply.handoff?.host) {
    const location = args.folder === '.' ? '已在工单根目录，文件路径去掉开头的工单名和斜杠。' : ''
    return location + '用 terminal type 在原 Bash 中编辑并核对文件。需要交班时，保持终端和工作区打开，不要 stop、save 或 close。交班单只需用 disk look 查阅。把 handoff.address 和 handoff.host 直接用 disk write 填进交班单，ifVersion 用交班单的完整版本。不要为交班单调用 disk open。勿传工作区号、凭据或屏幕内容。'
  }
  const check = name === 'read' && args.check && reply.receipt?.outcome === 'closed'
  if (name !== 'stop' && !check) return
  if (reply.address !== args.address || reply.running !== false || reply.reason !== 'closed'
    || (reply.leftovers !== undefined && (!Array.isArray(reply.leftovers) || reply.leftovers.length))) return
  if (reply.grant?.ok === true && typeof reply.grant.work === 'string' && /^h-[0-9a-f]{32}$/.test(reply.grant.work)) {
    return '已确认停止。用 disk save 保存自己的版本，work 只填本次的 grant.work。读回并核对后再发回执，交接号只供本人使用。'
  }
  if (reply.grant || reply.grantError) return '没有可用的本人交接号。保留原停止请求号，核对原结果，不要另存或发回执。'
}

/** An MCP client can select one of six actions. Neither its name nor its arguments can change the destination or actor. */
export async function dispatch(name, args, post) {
  const tool = terminalTools.find(t => t.name === name)
  if (!tool || !object(args)) return bad
  const { properties, required } = tool.inputSchema
  if (name === 'start') {
    const hasWork = Object.hasOwn(args, 'work')
    if (hasWork && (typeof args.work !== 'string' || !/^[0-9a-f]{32}$/.test(args.work))) {
      return { ...bad, next: 'Use your own private work ID from disk open. Never guess an ID.' }
    }
    if (!Object.hasOwn(args, 'folder') && hasWork) {
      // Sign an explicit root so older disk hosts can accept the same command.
      args = { ...args, folder: '.' }
    } else if (!Object.hasOwn(args, 'folder') || args.folder === '') {
      return { ...bad, next: 'For a disk, first use disk open and pass your own work ID. Other teams require a relative folder.' }
    }
  }
  if (name !== 'start' && (typeof args.address !== 'string' || !/^a2a:\/\/[^/]+\/terminal\/[a-f0-9-]{36}$/.test(args.address))) return bad
  if (name === 'type' && (args.interrupt === true ? args.text !== undefined || args.submit !== undefined
    : args.interrupt !== undefined || typeof args.text !== 'string')) return bad
  if (name === 'read' && args.after !== undefined && args.offset !== undefined) return bad
  if (!required.every(k => Object.hasOwn(args, k)) || Object.entries(args).some(([k, v]) => {
    if (!Object.hasOwn(properties, k)) return true
    const field = properties[k]
    return field.type === 'integer'
      ? !Number.isSafeInteger(v) || v < field.minimum || v > (field.maximum ?? Number.MAX_SAFE_INTEGER)
      : typeof v !== field.type
  })) return bad
  const id = args.requestId ?? randomUUID()
  if (!uuid.test(id)) return { ...bad, next: 'Invalid requestId. Nothing was sent. Omit requestId on a new call. For a retry check the original UUID v4 first.' }
  const body = JSON.stringify({ ...args, act: name, requestId: id })
  if (Buffer.byteLength(body) > 65_536) return bad
  try {
    const reply = await post(body)
    if (object(reply) && typeof reply.ok === 'boolean') {
      const hint = guidance(name, args, reply)
      return { ...reply, requestId: id, ...(hint && { hint }) }
    }
  } catch (error) {
    // A broken socket or a timeout after connecting cannot prove the action never arrived.
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code)) {
      return { ok: false, code: 'not-sent', requestId: id, next: 'No connection to home. Restore it and retry the same request ID, epoch and sequence.' }
    }
  }
  return { ok: false, code: 'no-receipt', requestId: id,
    next: 'Delivery unknown. Read with check set to this request ID and inspect the ledger before retrying. Keep the same request ID, epoch, sequence and input.' }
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
