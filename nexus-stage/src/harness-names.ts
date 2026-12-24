/**
 * Which harness an agent runs in, in words for the page. The ids are what the identities say of themselves (cli/harness.mjs
 * lists the known ones); one this page does not know yet is shown as it is.
 * @module nexus-stage/harness-names
 */
const NAMES = new Map([
  ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['antigravity', 'Antigravity'], ['gemini-cli', 'Gemini CLI'], ['cursor', 'Cursor'],
  ['opencode', 'OpenCode'], ['copilot', 'GitHub Copilot'], ['pi', 'Pi'], ['dsh', 'DSH'], ['script', '脚本'], ['a2a-net', '独立节点'],
])

/** A command-line client's handle: it answers for itself, a session (`zone/id8`) runs in the harness of its host. */
export const isClient = (team: string): boolean => /^[a-z0-9-]{1,32}\/[0-9a-f]{16}$/.test(team)

/** What a row says in front of its address. Only a client that names no harness is told of: an older host names none for anybody. */
export function harnessName(row: { readonly team: string; readonly harness?: string }): string | undefined {
  return row.harness !== undefined ? NAMES.get(row.harness) ?? row.harness : isClient(row.team) ? 'harness 未知' : undefined
}
