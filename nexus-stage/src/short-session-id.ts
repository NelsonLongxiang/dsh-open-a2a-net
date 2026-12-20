/**
 * The short id the plugin shows a session (`id8`, #1552): the first 8 characters after `session-`, or of an id without it
 * such as a bare UUID; for an imported session (`import-<hex>`, with or without `session-`) `import-` and the first 8 hex
 * of its id, so two imports are told apart. Handles, team and workbench labels, health texts and the wake exclude list
 * all take this one; the host has the same function in src/session-short-id.ts (#1554).
 */
export function shortSessionId(id: string): string {
  const bare = id.replace(/^session-/, '')
  const imported = /^import-([0-9a-fA-F]+)/.exec(bare)
  return imported !== null ? `import-${imported[1]!.slice(0, 8)}` : bare.slice(0, 8)
}
