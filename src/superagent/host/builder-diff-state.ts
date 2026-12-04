/**
 * #968 I2 (#1040 review): the host's real state behind the builder's "现在 / 改为" diff lines.
 * One wiring for both consumers — the builder's `superagent_blueprint_propose` tool and the owner's blueprint page — so
 * the owner reads the same current values in either place. Pure functions over injected readers, so a test can drive
 * them with the real SuperagentTeams and CanvasStore.
 */
import type { DiffContext, DiffTeamState } from './builder-tools.ts'

/** The slice of a running team the diff reads (a SuperagentHost satisfies it). */
export interface DiffTeamSource {
  readonly settings: {
    readonly canvas?: string
    readonly rules: ReadonlyArray<{ readonly name: string; readonly text: string }>
    readonly dispatch: string
    readonly approvers?: readonly string[]
    readonly sources: { readonly a2a?: boolean }
    readonly progressOff?: boolean
    readonly decisionPush?: boolean
    readonly reviewer?: string
    readonly members: readonly string[]
    readonly profiles: Readonly<Record<string, { readonly rules?: ReadonlyArray<{ readonly name: string; readonly text: string }> } | undefined>>
  }
  readonly named: { readonly seatIdOf: (session: string) => string | undefined }
}

export interface BuilderDiffWiringDeps {
  /** A team by id ('' is the primary team); undefined when there is none. */
  readonly teamOf: (id: string) => DiffTeamSource | undefined
  /** Canvas names that belong to a team (not plain canvases). */
  readonly teamCanvasNames: () => readonly string[]
  readonly canvasNames: () => readonly string[]
  readonly canvasMembers: (canvas: string) => readonly string[]
  /** Live and joined local session ids. */
  readonly sessionIds: () => Iterable<string>
  readonly joined: (session: string) => boolean
  readonly titleOf: (session: string) => { readonly title?: string; readonly pinned: boolean }
  readonly seatNameOf: (session: string) => string | undefined
  readonly nameOf: (session: string) => string
}

export interface BuilderDiffWiring {
  /** A team ref ('primary' for the primary team) read as the diff's current state. */
  readonly teamRules: (ref: string) => DiffTeamState | undefined
  readonly diffContext: () => DiffContext
}

export function builderDiffWiring(d: BuilderDiffWiringDeps): BuilderDiffWiring {
  const teamRules = (ref: string): DiffTeamState | undefined => {
    if (ref === '') return undefined
    const team = d.teamOf(ref === 'primary' ? '' : ref)
    if (team === undefined) return undefined
    const s = team.settings
    const memberRules: Record<string, ReadonlyArray<{ name: string; text: string }>> = {}
    for (const session of s.members) {
      const rules = s.profiles[session]?.rules ?? []
      memberRules[session] = rules
      const seat = team.named.seatIdOf(session)
      if (seat !== undefined) memberRules[seat] = rules
    }
    return {
      ...(s.canvas !== undefined ? { canvas: s.canvas } : {}),
      rules: s.rules,
      dispatch: s.dispatch,
      approvers: s.approvers ?? [],
      settings: { sources: { a2a: s.sources.a2a === true }, progressOff: s.progressOff === true, decisionPush: s.decisionPush === true, reviewer: s.reviewer ?? null },
      memberRules,
    }
  }
  const diffContext = (): DiffContext => {
    const teamCanvases = new Set(d.teamCanvasNames())
    const canvases: Record<string, readonly string[]> = {}
    for (const name of d.canvasNames()) {
      if (!teamCanvases.has(name)) canvases[name] = d.canvasMembers(name)
    }
    const sessions: Record<string, { joined: boolean; title?: string; titlePinned: boolean; seatName?: string }> = {}
    for (const session of new Set(d.sessionIds())) {
      const title = d.titleOf(session)
      const seatName = d.seatNameOf(session)
      sessions[session] = {
        joined: d.joined(session),
        ...(title.title !== undefined ? { title: title.title } : {}),
        titlePinned: title.pinned,
        ...(seatName !== undefined ? { seatName } : {}),
      }
    }
    return { canvases, sessions, nameOf: d.nameOf }
  }
  return { teamRules, diffContext }
}
