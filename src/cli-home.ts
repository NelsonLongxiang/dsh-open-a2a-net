import { CLI_HANDLE_RE } from './cli-deposit.ts'
import type { A2aPeerCard } from './types.ts'

/** A verified, operator-linked host's full card at link time. */
export interface CliHomeCandidate { readonly url: string; readonly linked: boolean; readonly card?: A2aPeerCard }
/** Canonical root HTTP(S) origin; address aliases remain distinct trust decisions. */
export function cliHomeOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : undefined
  } catch { return undefined }
}
export type CliHomeDecision = { readonly ok: true; readonly home?: string } | { readonly ok: false; readonly error: string }

/** Read-only projection of the same fresh evidence used by explicit home validation. */
export function cliHomeChoices(handle: string, candidates: readonly CliHomeCandidate[], locallyHeld = false): { homes: string[]; unreadable: number; held?: true } {
  if (locallyHeld) return { homes: [], unreadable: 0, held: true }
  const homes = new Set<string>()
  for (const row of candidates) {
    if (!row.linked || !row.card?.sessionTeams?.some(t => t.team === handle && t.offline !== true)) continue
    try {
      const url = new URL(row.url)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) homes.add(url.origin)
    } catch { /* not a host card URL */ }
  }
  return { homes: [...homes], unreadable: candidates.filter(row => row.card === undefined).length }
}

/** Count origins, not URL aliases: two card URLs on one host are one home. */
export function decideCliHome(handle: string, requested: unknown, candidates: readonly CliHomeCandidate[], locallyHeld = false): CliHomeDecision {
  if (!CLI_HANDLE_RE.test(handle)) return requested === undefined ? { ok: true } : { ok: false, error: 'home is only valid for a CLI handle' }
  if (locallyHeld) return requested === undefined ? { ok: true } : { ok: false, error: 'CLI household is held locally; revoke the local household before specifying another home' }
  const homes = new Set(cliHomeChoices(handle, candidates).homes)
  if (requested !== undefined) {
    const origin = cliHomeOrigin(requested)
    if (origin === undefined || !homes.has(origin)) return { ok: false, error: 'home must be a linked host that currently lists this CLI handle' }
    return { ok: true, home: origin }
  }
  // An unreadable linked host may be another home; lack of evidence is not absence.
  return !candidates.some(row => row.linked && row.card === undefined) && homes.size === 1 ? { ok: true, home: [...homes][0]! } : { ok: true }
}
