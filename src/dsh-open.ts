/**
 * Sessions of this host opened from a web page: what there is to choose from, and the opening itself by the host's own
 * `sessionController.create`. The new session joins the network. What the host says of a failure stays in its log.
 * @module @nelsonlongxiang/dsh-open-a2a-net/dsh-open
 */
import { thrown } from './unattended.ts'
import type { NotWoken } from './wake-guard.ts'

export interface DshWorkspace { readonly id: string; readonly title: string; readonly path: string; readonly preset?: string }
export interface DshPreset { readonly id: string; readonly name: string }
export interface DshOpenInfo { readonly workspaces: readonly DshWorkspace[]; readonly presets: readonly DshPreset[] }
export type DshOpenResult =
  | { readonly ok: true; readonly id: string; readonly preset?: string; readonly joined: boolean }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly why?: string; readonly error: string }

interface HostController { create?(req: { readonly workspaceId: string; readonly agentPreset?: string }): Promise<{ readonly sessionId: string; readonly agentPreset?: string }> }
interface HostWorkspaces { list(): readonly { readonly id: string; readonly title: string; readonly path: string; readonly sessionIds: readonly string[] }[]; readonly archivedSessionIds: readonly string[] }
/** One that is `broken` cannot run a session. */
interface HostPresets { list(): Promise<readonly { readonly id: string; readonly name?: string; readonly broken?: string }[]>; readonly defaultId?: string }

export interface DshOpenDeps {
  readonly service: (name: string) => unknown
  /** The preset a session runs, as far as it is known without reading its log. */
  readonly presetOf: (sessionId: string) => string | undefined
  /** When each session last wrote something. */
  readonly mtimes: () => ReadonlyMap<string, number>
  readonly checkMemory: () => NotWoken | undefined
  readonly join: (sessionId: string) => { readonly ok: boolean; readonly error?: string }
  readonly warn: (message: string) => void
}

/**
 * The host's workspaces, in the order it keeps them, and its presets. A workspace names the preset its latest session
 * ran, or the host's own choice. @returns undefined when this version of the host offers no way to open a session.
 */
export async function dshOpenInfo(d: DshOpenDeps): Promise<DshOpenInfo | undefined> {
  const registry = d.service('workspaceRegistry') as HostWorkspaces | undefined, offered = d.service('agentPresets') as HostPresets | undefined
  if (registry === undefined || typeof (d.service('sessionController') as HostController | undefined)?.create !== 'function') return undefined
  const presets = (await offered?.list() ?? []).filter(row => row.broken === undefined).map(({ id, name }) => ({ id, name: name ?? id })), usable = new Set(presets.map(p => p.id))
  const archived = new Set(registry.archivedSessionIds), at = d.mtimes()
  const workspaces = registry.list().map(({ id, title, path, sessionIds }) => {
    const latest = sessionIds.filter(session => !archived.has(session)).sort((a, b) => (at.get(b) ?? 0) - (at.get(a) ?? 0))
    const preset = [...latest.map(session => d.presetOf(session)), offered?.defaultId].find(p => p !== undefined && usable.has(p))
    return { id, title, path, ...(preset !== undefined ? { preset } : {}) }
  })
  return { workspaces, presets }
}

/** Open a session in a workspace and take it into the network. One that could not join was opened all the same. */
export async function openDshSession(d: DshOpenDeps, workspaceId: string, preset: string | undefined): Promise<DshOpenResult> {
  const full = d.checkMemory()
  if (full !== undefined) return { ok: false, status: 409, code: 'not-live', why: full.why, error: full.error }
  let made: { readonly sessionId: string; readonly agentPreset?: string }
  try { made = await (d.service('sessionController') as Required<HostController>).create({ workspaceId, ...(preset !== undefined ? { agentPreset: preset } : {}) }) } catch (error) {
    d.warn(`a2a: this DSH host could not open a session: ${thrown(error)}`)
    return { ok: false, status: 502, code: 'open-failed', error: 'this DSH host could not open the session' }
  }
  const joined = d.join(made.sessionId), ran = made.agentPreset ?? preset
  if (!joined.ok) d.warn(`a2a: session ${made.sessionId} was opened, but could not join the network: ${joined.error ?? ''}`)
  return { ok: true, id: made.sessionId, joined: joined.ok, ...(ran !== undefined ? { preset: ran } : {}) }
}
