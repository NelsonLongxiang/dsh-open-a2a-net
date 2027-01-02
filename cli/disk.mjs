/** CLI and stdio MCP have the same actions. Only the CLI's own transport can choose an identity. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

const value = description => ({ type: 'string', description })
const team = value('Full team name, e.g. dsh/canvas/project')
const at = value('A saved a2a:// address or a relative piece/path on your own branch')
const work = value('Use work from your own open. As a terminal successor, use your private grant.work, never the opener’s ID.')
const message = value('Short description of the version. No secrets.')
const savedVersion = /^[0-9a-f]{66}$/
const ifVersion = { type: ['string', 'null'], pattern: savedVersion.source, description: 'Exact saved version you saw, or null for a new piece.' }
const writeVersion = {
  ...ifVersion, pattern: savedVersion.source + '|^null$',
  description: 'For an existing piece use the full version from look. To create a new piece send JSON null. The exact string "null" also means create only. Neither can overwrite a piece.',
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const requestId = { type: 'string', format: 'uuid', pattern: uuid.source, description: 'Omit for a new call. A UUID v4 is generated automatically. Reuse the original only for an identical retry.' }
const savedId = { ...value('Exact saved version on this team.'), pattern: savedVersion.source }
const proposalId = /^[a-f0-9]{64}$/
const proposal = { ...value('Exact proposal from publish, restore or review.'), pattern: proposalId.source }
const definitions = [
  ['look', 'Browse saved versions only. Omit at to list pieces. Read pieces[].at, then use items[].at verbatim for the file or subfolder. For a handoff, look up the shared note this way without opening a workspace. To check a write or save, pass check alone with the original request ID. To resume an unsaved draft, use terminal read with the terminal address from the handoff.',
    { at, find: value('Text to find under at'), check: { ...requestId, description: 'Your original write or save request ID. Omit at and find. This never repeats the edit.' } }, []],
  ['write', 'Publish one UTF-8 file on your branch using piece/file, e.g. report/log.json. This does not edit an open draft. For terminal work edit the file inside Bash instead. Publish a separate handoff note or receipt directly without open. For an existing note, pass its version from look as ifVersion. A bare filename is invalid. If unresolved, use look with check. Never repeat the edit under a new ID.',
    { at, text: value('New UTF-8 file contents. No credentials.'), ifVersion: writeVersion, message }, ['at', 'text', 'ifVersion']],
  ['open', 'Open a working draft for editing on this Windows host. Do not open a separate workspace to publish a handoff note or receipt. Use look and write directly. First use look without at to list existing pieces. For piece/file use the exact piece before the first slash. To start from current team main, omit ifVersion and from. The initial main can be empty even when you have a saved piece. To resume your saved draft, supply its whole piece address as from and your current personal version as ifVersion. Use look for a saved file. Pass work to terminal start to edit in Bash.',
    { piece: value('Use the exact piece name from look. 1 to 20 lowercase letters, digits or internal hyphens.'), from: value('Saved piece address to start from'), ifVersion }, ['piece']],
  ['save', 'Save edits and deletions on your branch after writers stop. For a handoff, require a confirmed closed terminal and grant.ok=true from your terminal stop. If its reply was lost, use terminal read with check set to the stop request ID. Keep at and version. For a handoff, use look on at and follow items[].at to verify the file and version, then close once with the same grant.work and send the receipt. Report pending disk cleanup separately. Keep work private.', { work, message }, ['work']],
  ['close', 'Release your folder or handoff once after saving. Use the same work as save. Stop writers first. Unsaved edits are refused. With closed=false and cleanup.state=queued, the host will finish cleanup. Do not retry or poll. After checking the saved file, report delivery and any outstanding cleanup separately.', { work }, ['work']],
  ['publish', 'Propose one exact version you saved on your own piece. This never saves the open folder. The holder must decide, including for their own proposal.',
    { piece: value('Your own saved piece name.'), version: savedId }, ['piece', 'version']],
  ['review', 'List proposals or read a proposal and its complete paged change list. Use view history for team main versions. Follow nextCursor until null.',
    { proposal, view: { type: 'string', enum: ['history'] }, cursor: { ...value('Use the nextCursor of this same query.'), pattern: proposalId.source } }, []],
  ['accept', 'As the assigned holder, accept one reviewed proposal. Overlapping edits are returned to their author. Deletions need human approval. Check state.',
    { proposal }, ['proposal']],
  ['reject', 'As the assigned holder, reject one pending proposal with a reason. The member keeps the saved version.',
    { proposal, reason: { ...value('Give a non-empty reason without secrets.'), minLength: 1, maxLength: 1024 } }, ['proposal', 'reason']],
  ['restore', 'As the assigned holder, create a new main version from an older one. Supply the observed current main as ifVersion. A deletion leaves a pending proposal for approval.',
    { version: savedId, ifVersion: savedId }, ['version', 'ifVersion']],
]
export const diskTools = definitions.map(([name, description, properties, required]) => ({
  name, description,
  inputSchema: { type: 'object', properties: { team, ...properties, requestId }, required: ['team', ...required], additionalProperties: false },
  annotations: {
    readOnlyHint: ['look', 'review'].includes(name), destructiveHint: ['write', 'save', 'close', 'accept', 'reject', 'restore'].includes(name),
    idempotentHint: ['look', 'review'].includes(name), openWorldHint: false,
  },
}))
const invalid = { ok: false, code: 'invalid', next: 'Check the disk action, team and JSON arguments. Do not include an author.' }
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const max = 262144

const heldMessages = new Map([
  ['root-directory', '盘根目录正被占用'], ['directory', '有子目录正被占用'],
  ['file', '有文件正被占用'], ['unknown', '占用者尚未确认'],
])

// Only a matching host acknowledgement can describe an accepted background close.
function closeHint(work, reply) {
  if (typeof reply.version !== 'string' || !savedVersion.test(reply.version)) return
  if (reply.closed === true && reply.cleanup === undefined && /^h-[a-f0-9]{32}$/.test(work)) {
    return '交接稿已关闭。请确认已按保存版本读回并核对正文，再发回执，写完整版本号，不要附交接号。'
  }
  const job = reply.cleanup
  if (reply.closed !== false || !/^[a-f0-9]{32}$/.test(work) || !plain(job) || job.state !== 'queued'
    || job.requestId !== reply.requestId || !Number.isSafeInteger(job.requestedAt) || job.requestedAt <= 0) return
  const held = heldMessages.get(job.heldBy)
  if (held) return '已保存，' + held + '。宿主正在后台收盘，尚未确认关闭。不要重复 close 或轮询。读回核对后即可发回执。'
}

export async function dispatch(name, args, post) {
  const tool = diskTools.find(t => t.name === name)
  if (!tool || !plain(args)) return invalid
  const { properties, required } = tool.inputSchema
  if (!required.every(k => Object.hasOwn(args, k))) return invalid
  if (Object.entries(args).some(([k, v]) => !Object.hasOwn(properties, k) ||
    !(typeof v === 'string' || (k === 'ifVersion' && v === null)))) return invalid
  const requestId = args.requestId ?? randomUUID()
  if (!uuid.test(requestId)) return { ...invalid, next: 'Invalid requestId. Nothing was sent. Omit requestId on a new call. For a retry check the original UUID v4 first.' }
  if (args.check !== undefined && (!uuid.test(args.check) || args.at !== undefined || args.find !== undefined)) return invalid
  if ((args.proposal !== undefined && !proposalId.test(args.proposal)) ||
      (args.version !== undefined && !savedVersion.test(args.version)) ||
      (args.cursor !== undefined && !proposalId.test(args.cursor)) ||
      (args.view !== undefined && (args.view !== 'history' || args.proposal !== undefined)) ||
      (name === 'reject' && (!args.reason.trim() || args.reason.length > 1024 || args.reason.includes('\0'))) ||
      (name === 'publish' && !/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/.test(args.piece)) ||
      (name === 'restore' && (args.ifVersion === null || args.ifVersion === args.version))) return invalid
  const action = { ...args, act: name, requestId }
  // Some tool callers spell JSON null as text. Keep the signed protocol and create-only check unchanged.
  if (name === 'write' && action.ifVersion === 'null') action.ifVersion = null
  if (action.ifVersion != null && !savedVersion.test(action.ifVersion)) {
    if (name === 'open') return { ...invalid, next: 'Supply team and piece. To start from team main, omit from and ifVersion. To resume a saved draft use the whole piece address as from and the exact current personal ifVersion.' }
    return invalid
  }
  const body = JSON.stringify(action)
  if (Buffer.byteLength(body) > max) return { ok: false, code: 'too-large', next: 'Edit the file through open and save.' }
  try {
    const reply = await post(body)
    if (plain(reply) && typeof reply.ok === 'boolean') {
      if (reply.ok && reply.act === name && reply.team === args.team && reply.requestId === requestId) {
        if (name === 'close') {
          const hint = closeHint(args.work, reply)
          return hint ? { ...reply, hint } : reply
        }
        if (name === 'look' && reply.kind === 'folder' && Array.isArray(reply.items)
          && typeof reply.member === 'string' && reply.member === reply.caller) {
          return { ...reply, hint: '用 look 直接读 items[].at。交班单和回执可用 write 直接发布，已有工单的 ifVersion 填本次 version，无需 open。从主版新开时，open 填 team 和 piece。要续写这份个人稿，另给整份工单地址 from 和个人当前版本 ifVersion。' }
        }
        if (name === 'open' && typeof reply.work === 'string' && /^[0-9a-f]{32}$/.test(reply.work)) {
          if (reply.version === null && args.from === undefined && reply.baseMain === undefined) {
            return { ...reply, hint: '新建了空白工作区。若要接着已有工单做，先用 look 仅填 team 列出工单，核对 piece。误开的空白工作区尚未改动时可用本次 work 关闭。' }
          }
          return { ...reply, hint: '在共享终端中编辑时，调用 terminal start，沿用 team，原样复制本次返回的 work，folder 填 . 或省略，新请求省略 requestId。未知接手人的完整成员标识时省略 next，勿猜人名。用 terminal type 在 Bash 中操作工单内的相对路径。另发交班单或回执直接用 disk write，无需再 open，不会改动这份工作区。' }
        }
        const saved = typeof reply.version === 'string' && savedVersion.test(reply.version)
          && typeof reply.at === 'string' && reply.at.startsWith('a2a://') && reply.at.endsWith('@' + reply.version)
        if (saved && name === 'save' && /^h-[0-9a-f]{32}$/.test(args.work)) {
          return { ...reply, hint: '先用 look 读取返回的 at，再用 items[].at 直接读文件，核对内容和完整 version。核对后用原交接号调用一次 close，发回执 (receipt) 时附完整版本号，不能附交接号。收盘状态单独说明，不要重复关闭或轮询。' }
        }
        if (saved && name === 'look' && args.check && reply.kind === 'receipt' && reply.check === args.check) {
          return { ...reply, hint: '这是原请求的发布结果。若补查的是交接稿的 save，先用 look 读 at，再按 items[].at 读文件并核对内容和 version。核对后用原交接号调用一次 close，再发回执。收盘状态单独说明，不要重复发布、关闭或轮询。' }
        }
        return reply
      }
      if (!reply.ok && typeof reply.code === 'string' && typeof reply.next === 'string'
        && (!Object.hasOwn(reply, 'requestId') || reply.requestId === requestId)) {
        if (name === 'open' && reply.code === 'invalid') {
          return { ...reply, hint: 'open 填 team 和 piece。省略来源时从当前主版打开。要继续自己的工单，请用整份工单地址作 from，并给出个人当前版本的完整 ifVersion。' }
        }
        return reply
      }
    }
  } catch { /* The host may already have performed this action. */ }
  return { ok: false, code: 'no-receipt', requestId, next: name === 'write' || name === 'save'
    ? 'Use look with check set to this request ID. Never repeat this edit under a new ID, even if no file is visible.'
    : 'Check the original result. Never repeat the action with a new request ID.' }
}

export async function diskCommand(args, flags, post) {
  if (args.length !== 1 || [...flags.keys()].some(k => !['--data', '--key', '--home', '--json'].includes(k))) return invalid
  let data = flags.get('--data')
  if (data === '-') {
    const parts = []
    let length = 0
    for await (const part of process.stdin) {
      if ((length += part.length) > max) return invalid
      parts.push(part)
    }
    try { data = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(parts)) } catch { return invalid }
  }
  let input
  try { input = JSON.parse(data) } catch { return invalid }
  return dispatch(args[0], input, post)
}

const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/**
 * @param {import('node:stream').Readable} [input]
 * @param {import('node:stream').Writable} [output]
 */
export async function diskMcp(post, version, input = process.stdin, output = process.stdout) {
  let ready = false
  const send = async reply => {
    if (!output.write(JSON.stringify({ jsonrpc: '2.0', ...reply }) + '\n')) await once(output, 'drain')
  }
  async function handle(raw) {
    let q
    try { q = JSON.parse(raw) } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }) }
    const id = typeof q?.id === 'string' || Number.isSafeInteger(q?.id) ? q.id : null
    const error = (code, message) => send({ id, error: { code, message } })
    if (!plain(q) || q.jsonrpc !== '2.0' || typeof q.method !== 'string') return error(-32600, 'Invalid request')
    if (!Object.hasOwn(q, 'id')) return
    if (id === null) return error(-32600, 'Invalid request id')
    const result = value => send({ id, result: value })
    if (q.method === 'ping') return result({})
    if (q.method === 'initialize') {
      const requested = q.params?.protocolVersion
      if (ready || typeof requested !== 'string') return error(-32602, 'Invalid initialization')
      ready = true
      return result({ protocolVersion: supported.includes(requested) ? requested : supported[0],
        serverInfo: { name: 'a2a-net-disk', version }, capabilities: { tools: {} } })
    }
    if (!ready) return error(-32600, 'Initialize first')
    if (q.method === 'tools/list') return result({ tools: diskTools })
    if (q.method !== 'tools/call') return error(-32601, 'Method not found')
    if (!diskTools.some(t => t.name === q.params?.name)) return error(-32602, 'Unknown tool')
    const reply = await dispatch(q.params.name, q.params.arguments, post)
    return result({ content: [{ type: 'text', text: JSON.stringify(reply) }], structuredContent: reply, isError: !reply.ok })
  }
  // Never interpret the tail of a rejected or truncated frame as another call.
  let partial = ''
  input.setEncoding('utf8')
  for await (const chunk of input) {
    const lines = (partial + chunk).split('\n')
    partial = lines.pop()
    if (partial.length > max * 2) return
    for (const line of lines) {
      if (line.length > max * 2) return
      if (line.trim()) await handle(line)
    }
  }
}
