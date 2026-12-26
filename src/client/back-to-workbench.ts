/**
 * The workbench (`/__dsh_a2a_nexus/`) opens without a login, but what waits there for the owner's press needs one. It sends a browser
 * that is not signed in to the host's own page, where every way of signing in ends, and leaves a note of the row it was about to
 * show (`signIn` in nexus-stage/src/main.ts): from there this sends it back, once.
 */
const NOTE = 'dsh_a2a_back'

export function backToWorkbench(go: (to: string) => void = to => { window.location.replace(to) }): void {
  let note: { readonly id?: unknown; readonly until?: unknown } | null | undefined
  try {
    note = JSON.parse(window.sessionStorage.getItem(NOTE) ?? 'null') as { readonly id?: unknown; readonly until?: unknown } | null
    window.sessionStorage.removeItem(NOTE)
  } catch { /* blocked site data, or no note of ours */ }
  if (typeof note?.id === 'string' && /^[\w-]{1,64}$/.test(note.id) && Number(note.until) > Date.now()) go(`/__dsh_a2a_nexus/?pairing=${note.id}&back=1`)
}
