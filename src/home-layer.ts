/**
 * The home layer's settings file (`<DSH_HOME>/cordis.patch.yml`) on the disk, for the one that writes it
 * (owner-settings.ts) and for the network check. What stands in it is read, and put over the layers before it, by the
 * host's own functions, the ones it starts with.
 * @module @nelsonlongxiang/dsh-open-a2a-net/home-layer
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { HomeFiles, PatchRow, Taken } from './owner-settings.ts'

interface Host {
  loadOptionalPatches(bin: string, file: string): readonly PatchRow[] | undefined
  composeEntries(layers: readonly (readonly PatchRow[])[]): readonly PatchRow[]
}
// Every host has them for its plugins. A standalone node (`a2a-net serve`) has not, and a later host may have others.
// @ts-ignore the types are not at hand in every checkout
const host: Host | undefined = await import('@deepseek-ai/dsh-app-boot').then((boot: Partial<Host>) => boot.loadOptionalPatches && boot.composeEntries ? boot as Host : undefined, () => undefined)

/**
 * What the host takes from a settings file.
 * @returns an Error when it does not start with it: the message is where its reader stopped (`line:column`), or empty;
 *   undefined when the host's functions are not at hand.
 */
export function takesFrom(path: string): Taken | Error | undefined {
  if (!existsSync(path)) return { rows: [], config: undefined }
  if (host === undefined) return undefined
  try {
    const rows = host.loadOptionalPatches('dsh', path) ?? []
    // Over an entry of ours without settings, as this package's own cordis.patch.yml brings it.
    const entries = host.composeEntries([[{ insert: [{ id: 'a2a', name: '@nelsonlongxiang/dsh-open-a2a-net' }] }], rows])
    return { rows, config: entries.findLast(entry => entry.id === 'a2a')?.config }
  } catch (error) {
    // Its place alone, each of the hosts' two readers has its way to name it: the rest quotes the file, which may hold keys.
    const said = String(error).split('\n')[0]!, at = /YAMLException: .*\((\d+):(\d+)\)$/.exec(said) ?? / at line (\d+), column (\d+):$/.exec(said)
    return Error(at === null ? '' : `${at[1]!}:${at[2]!}`)
  }
}

export const HOME_FILES: HomeFiles = {
  exists: existsSync, read: p => readFileSync(p, 'utf8'), write: (p, s) => writeFileSync(p, s, 'utf8'),
  takes: (p, yaml) => {
    // Beside the file: a row may name a plugin by a path from there.
    const trial = `${p}.a2a-trial`
    try { writeFileSync(trial, yaml, { mode: 0o600 }); return takesFrom(trial) } finally { rmSync(trial, { force: true }) }
  },
}
