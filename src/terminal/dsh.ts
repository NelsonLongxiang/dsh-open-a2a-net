/**
 * Optional DSH bridge. Load the host's own terminal-bash only after admission.
 * Register a fresh backend type for the duration of terminal_open. Never change "shell".
 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { Guard } from './guard.ts'
import type { End } from './ledger.ts'
import type { BashSession, Screen, TerminalDeps } from './service.ts'

type Tool = 'terminal_open' | 'terminal_list' | 'terminal_read' | 'terminal_send' | 'terminal_signal' | 'terminal_close'
type Data = Record<string, unknown>
interface Tools {
  execute(input: {
    agent: object; signal: AbortSignal
    calls: { type: 'tool-call'; id: string; name: Tool; arguments: string }[]
  }): Promise<{ results: { result: { isError?: boolean; value?: unknown } }[] }>
}
interface Backend { type: string; spawn(spec: { owner: object; cwd: string }): Promise<unknown> }
interface Registry {
  registerBackend(backend: Backend): () => void
  list(owner: object): { sessionId: string; type: string }[]
}
export interface DshHost {
  context: object
  registry(): Registry | undefined
  tools(): Tools | undefined
  /** Existing live root only. Never wake or switch a member. */
  agent(team: string, id: string): object | undefined
  directory: string
}

function data(v: unknown): Data {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw Error()
  return v as Data
}
function screen(v: unknown): Screen {
  const { text, totalLines, lineBegin, lineEnd, truncated } = data(v)
  if (typeof text !== 'string' || Buffer.byteLength(text) > 32_768 || typeof totalLines !== 'number'
    || typeof lineBegin !== 'number' || typeof lineEnd !== 'number' || typeof truncated !== 'boolean') throw Error()
  return { text, totalLines, lineBegin, lineEnd, truncated }
}

function exitStatus(row: Data): End | undefined {
  const status = data(row.status)
  if (status.kind === 'exited') return {
    reason: 'shell-exit', ...(typeof status.exitCode === 'number' ? { exitCode: status.exitCode } : {}),
  }
}

export function dshOpen(host: DshHost): TerminalDeps['open'] {
  return async (team, binding, folder, ended, allowed) => {
    const agent = host.agent(team, binding.agent)
    const registry = host.registry(), tools = host.tools()
    if (!agent || typeof registry?.list !== 'function' || !tools || !allowed()) throw Error()
    const online = () => host.agent(team, binding.agent) === agent
    const type = 'a2a-' + randomUUID()
    let sessionId: string | undefined
    // DSH assigns pty-1, pty-2, ... anew on reload. Never read, type into, or close a replacement.
    const matches = (row: { sessionId: string; type: string }) => row.sessionId === sessionId && row.type === type
    const invoke = async (name: Tool, args: Data) => {
      if (sessionId && name !== 'terminal_list' && !host.registry()?.list(agent).some(matches)) throw Error()
      const reply = await tools.execute({
        agent, signal: AbortSignal.timeout(9_000),
        calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
      })
      const result = reply.results[0]?.result
      if (!result || result.isError) throw Error()
      return result.value
    }
    const modulePath = binding.backend ? pathToFileURL(binding.backend).href : '@deepseek-ai/dsh-terminal-bash'
    const { BashTerminalBackend } = await import(modulePath) as {
      BashTerminalBackend: new (ctx: object, config: Data) => Backend
    }
    const guard = new Guard(binding, host.directory, folder)
    let closing = false, released = false
    let monitor: NodeJS.Timeout | undefined
    const list = async () => {
      const rows = await invoke('terminal_list', {})
      if (!Array.isArray(rows)) throw Error()
      return rows.find(matches) as Data | undefined
    }
    const close = async (): Promise<End> => {
      closing = true
      clearInterval(monitor)
      let end = await guard.stop().catch((): End => ({ reason: 'cleanup-unconfirmed' }))
      try {
        if (sessionId) {
          const current = await list()
          if (current) {
            if (end.reason === 'closed') end = exitStatus(current) ?? end
            await invoke('terminal_close', { sessionId })
            if (await list()) throw Error()
          }
        }
        released = true
        guard.release()
        return await guard.confirm(end)
      } catch {
        if (!online()) guard.release()
        return { reason: 'cleanup-unconfirmed' }
      }
    }
    try {
      const backend = new BashTerminalBackend(host.context, {
        backendType: type, shellDialect: 'bash', shellPath: guard.shellPath, shellArgs: guard.shellArgs,
        rows: 40, cols: 160, scrollbackLines: 1000, scrollbackMaxBytes: 256 * 1024, maxReadBytes: 32_768,
        pollIntervalMs: 30, exactProbeAfterMs: 60, idleSilenceMs: 300, handoffGraceMs: 400,
        promptTailGraceMs: 0, timeoutMs: 1800, disposeGraceMs: 2000,
      })
      let claimed = false
      const unregister = registry.registerBackend({
        type, async spawn(spec) {
          if (claimed || spec.owner !== agent || spec.cwd !== folder || !allowed() || !online()) throw Error()
          claimed = true
          return backend.spawn(spec)
        },
      })
      try {
        const snapshot = data(await invoke('terminal_open', { type, cwd: folder }))
        if (snapshot.type !== type || typeof snapshot.sessionId !== 'string' || !snapshot.sessionId) throw Error()
        sessionId = snapshot.sessionId
        await guard.ready(snapshot.pid)
      } finally { unregister() }
      if (!allowed() || !online()) throw Error()
    } catch {
      await close()
      throw Error()
    }

    let checking = false
    const check = async (): Promise<End | undefined> => {
      if (!online()) return { reason: 'host-gone' }
      const end = await guard.poll()
      if (end) return end
      const row = await list()
      if (!row) return { reason: 'host-gone' }
      return exitStatus(row)
    }
    monitor = setInterval(() => {
      if (checking || closing) return
      checking = true
      void check().catch((): End => ({ reason: 'cleanup-unconfirmed' })).then(end => {
        checking = false
        if (end && !closing) { clearInterval(monitor); ended(end) }
      })
    }, 1000)
    monitor.unref()
    const session: BashSession = {
      online: () => !released && online(),
      async send(text, submit) {
        const { waitReason } = data(await invoke('terminal_send', { sessionId, text, submit }))
        if (waitReason !== 'stdin_read' && waitReason !== 'inferred_idle' && waitReason !== 'timeout' && waitReason !== 'session_exit') throw Error()
        return waitReason
      },
      async interrupt() {
        // script owns the inner PTY. Signalling the outer foreground group would tear down bwrap.
        if (guard.nestedPty) {
          if (await session.send('\x03', false) === 'session_exit') throw Error()
        } else if (data(await invoke('terminal_signal', { sessionId, signal: 'SIGINT' })).delivered !== true) throw Error()
      },
      async read(offset, count) {
        const page = screen(await invoke('terminal_read', { sessionId, offset, count }))
        return { ...page, programs: guard.programs }
      },
      close,
    }
    return session
  }
}
