/**
 * ACP harness launch definitions: how each installed CLI starts in ACP mode without touching the owner's global setup.
 * @module @nelsonlongxiang/dsh-open-a2a-net/acp-harnesses
 */
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { delimiter, dirname, join, relative } from 'node:path'

export interface AcpHarness {
  /** The id src/harness.ts knows it by: `antigravity`, `claude-code`. */
  readonly id: string
  /** The program's file on this machine; undefined when it is not installed. */
  file(home: string): string | undefined
  /** `own`: a folder of ours for this harness alone. When `adopt` is true, open against the owner's session store with our own settings. */
  args(own: string, opts?: { readonly home: string; readonly adopt?: boolean }): readonly string[]
  /** Stands in `own` at each start, whatever else that file has. */
  readonly settings?: { readonly path: string; readonly value: object }
  /** Goes with session/new, session/resume and session/load. */
  readonly meta?: object
  /** The mode in which it asks before whatever it does. Left alone, a program may decide by itself. */
  readonly asksIn?: string
  /** All its sessions lie in one place, whoever began them: a window finds one that was opened here as well. */
  readonly onePlace?: true
  /** Where this session writes its own log file, or undefined when absent. */
  readonly log?: (home: string, own: string, rawId: string, adopted?: boolean) => string | undefined
}

function findBinary(name: string, home: string): string | undefined {
  for (const dir of new Set([join(home, '.local', 'bin'), dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)].filter(Boolean))) {
    const candidate = join(dir, name)
    try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) return candidate } catch { /* absent */ }
  }
  return undefined
}

function existingFile(path: string): string | undefined {
  try { return statSync(path).isFile() ? path : undefined } catch { return undefined }
}

function safeRawId(rawId: string): boolean {
  return rawId.length > 0 && rawId !== '.' && rawId !== '..' && !rawId.includes('/') && !rawId.includes('\\') && !rawId.includes('\0')
}

export const ACP_HARNESSES: readonly AcpHarness[] = [
  {
    id: 'antigravity', file: home => findBinary('agy', home),
    // New sessions isolate `--gemini-dir` under `own`; adopted sessions write back to the owner's conversation store
    // while `--cli_dir_name` isolates settings/logs/cache strictly inside `own/antigravity-cli`.
    args: (own, opts) => {
      if (opts?.adopt) {
        const geminiDir = join(opts.home, '.gemini')
        return ['acp', '--gemini-dir', geminiDir, '--cli_dir_name', relative(join(geminiDir, 'antigravity-cli'), join(own, 'antigravity-cli'))]
      }
      return ['acp', '--gemini-dir', own]
    },
    settings: { path: 'antigravity-cli/settings.json', value: { toolPermission: 'request-review' } },
    asksIn: 'default',
    log: (home, own, rawId, adopted) => safeRawId(rawId)
      ? existingFile(join(adopted ? join(home, '.gemini') : own, 'antigravity-cli', 'brain', rawId, '.system_generated', 'logs', 'transcript_full.jsonl'))
      : undefined,
  },
  {
    id: 'claude-code', file: home => findBinary('claude-agent-acp', home), args: () => [], onePlace: true,
    // Its own choice is `auto`, or what the user's settings say; `default` is the mode that asks.
    asksIn: 'default',
    // Keep user CLAUDE.md and OAuth login, disable all hooks, and prevent bypassPermissions from skipping asks.
    meta: { claudeCode: { options: { settingSources: ['user', 'project', 'local'], settings: { disableAllHooks: true }, allowDangerouslySkipPermissions: false } } },
    log: (home, _own, rawId) => {
      if (!safeRawId(rawId)) return undefined
      const base = join(home, '.claude', 'projects')
      try {
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const hit = existingFile(join(base, entry.name, `${rawId}.jsonl`))
          if (hit) return hit
        }
      } catch { /* absent */ }
      return undefined
    },
  },
]
