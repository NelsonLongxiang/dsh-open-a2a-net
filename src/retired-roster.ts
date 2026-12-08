/**
 * #282: roster teams are removed (owner ruling 2026-11-18 retired self-join and kept existing rosters for one version).
 * Their two inputs are no longer read for any decision; a host that still carries one is told once at boot, with the
 * next step, so a link that used to rest on a roster does not disappear without a word.
 * @module @nelsonlongxiang/dsh-open-a2a-net/retired-roster
 */
import { existsSync, readFileSync } from 'node:fs'

const NEXT = 'to let sessions work together, put them in one canvas team (the workbench board, or the team builder)'

/**
 * @param config - the effective a2a config, unknown keys included.
 * @param teamsPath - where roster declarations were kept (`<home>/a2a/teams.json`).
 * @returns one warning per retired input this host still carries; none for a host without them.
 */
export function retiredRosterWarnings(config: Readonly<Record<string, unknown>>, teamsPath: string): string[] {
  const out: string[] = []
  const allow = config.teamJoinAllowlist
  if (Array.isArray(allow) && allow.length > 0) out.push(`a2a: teamJoinAllowlist is ignored, roster teams were removed: delete the key; ${NEXT}`)
  if (!existsSync(teamsPath)) return out
  let count: number | undefined
  try {
    const rows = (JSON.parse(readFileSync(teamsPath, 'utf8')) as { memberships?: unknown } | null)?.memberships
    count = Array.isArray(rows) ? rows.length : undefined
  } catch { /* unreadable: say so below rather than guess it is empty */ }
  if (count === 0) return out
  out.push(`a2a: ${teamsPath} is ignored, roster teams were removed: ${count === undefined ? 'the file could not be read as a roster' : `${String(count)} session(s) declared there are no longer admitted by it`}; ${NEXT}, then delete the file`)
  return out
}
