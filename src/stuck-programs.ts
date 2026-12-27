/**
 * The host runs the programs of a session (`run_code`) in environments of their own. When it ends one and cannot see its processes gone, it refuses the session's
 * later programs and never looks again: the session goes on, round after round, and can run nothing. Here the host is asked to look once more. When it still
 * cannot tell, that environment is forgotten, and the session's next program begins in a new one.
 * @module @nelsonlongxiang/dsh-open-a2a-net/stuck-programs
 */

/** An environment as the host's runtime keeps it: `cleanupPending` from the moment it is being ended until its processes are seen gone. */
interface Environment { readonly cleanupPending?: unknown; readonly policy?: { readonly sessionId?: unknown }; dispose(): Promise<unknown>; unregister?(): void }

/** What is read of the host's runtime for programs: all its environments, and which one is kept for the next program of an agent. */
export interface ProgramRuntime { readonly execution?: { readonly workers?: unknown; readonly owners?: unknown } }

/** `cleaned`: their processes are gone now. `forgotten`: that cannot be told, and the next program begins anew. Undefined when nothing was stuck. */
export async function freePrograms(runtime: ProgramRuntime | undefined, sessionId: string, agent: object): Promise<'cleaned' | 'forgotten' | undefined> {
  const workers = runtime?.execution?.workers, owners = runtime?.execution?.owners
  if (!(workers instanceof Set) || !(owners instanceof WeakMap)) return undefined
  let freed: 'cleaned' | 'forgotten' | undefined
  for (const environment of [...workers] as Environment[]) {
    if (environment.cleanupPending !== true || environment.policy?.sessionId !== sessionId) continue
    const gone = await environment.dispose().then(() => true, () => false)
    if (!workers.delete(environment)) continue
    if (owners.get(agent) === environment) owners.delete(agent)
    // The runtime lists them once more: when the session's sandbox changes, no program starts there before all of that list have ended.
    if (!gone) environment.unregister?.()
    freed = gone && freed !== 'forgotten' ? 'cleaned' : 'forgotten'
  }
  return freed
}
