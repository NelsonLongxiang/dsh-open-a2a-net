/**
 * Claude Code's models: its picker and what it says of a change name them "Opus 5.6", its log `claude-opus-5-6`. Which thinking levels each of them has.
 * @module @nelsonlongxiang/dsh-open-a2a-net/claude-models
 */

/** Its thinking levels, lowest first, and what its picker calls them. */
export const EFFORTS = [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'xHigh' }, { id: 'max', name: 'Max' }] as const
export type Effort = (typeof EFFORTS)[number]['id']
/** The names its picker always has: each stands for the newest of its family there. */
export const ALIASES = ['opus', 'fable', 'sonnet', 'haiku'] as const

/** A family with the version that is named, 5.6 as 506; of a name nobody knows here, nothing. */
function familyOf(model: string): { readonly family: string; readonly version?: number } | undefined {
  const [, family, major, minor] = /(?:^|claude-)(fable|opus|sonnet|haiku)(?:[ -](\d{1,2})(?:[.-](\d{1,2}))?(?!\d)|$)/i.exec(model.replace(/ \(default\)$/, '')) ?? []
  return family === undefined ? undefined : { family: family.toLowerCase(), ...(major === undefined ? {} : { version: Number(major) * 100 + Number(minor ?? 0) }) }
}
/** "Opus 5.6 (default)" as its log has it: `claude-opus-5-6`. A name of somebody's own is the same there. */
export function modelOf(name: string): string {
  const [, family, version] = /^(Fable|Opus|Sonnet|Haiku) (\d{1,2}(?:\.\d{1,2})?)$/.exec(name.replace(/ \(default\)$/, '')) ?? []
  return family === undefined ? name.replace(/ \(default\)$/, '') : `claude-${family.toLowerCase()}-${version!.replace('.', '-')}`
}
/** `claude-opus-5-6` as its picker has it: "Opus 5.6". */
export function nameOf(model: string): string {
  const [, family, major, minor] = /^claude-(fable|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model) ?? []
  return family === undefined ? model : `${family[0]!.toUpperCase()}${family.slice(1)} ${major!}${minor === undefined ? '' : `.${minor}`}`
}
/** The levels a model has. Its picker offers all of them for a model it does not know, and an alias stands for a new one. */
export function effortsOf(model: string): readonly (typeof EFFORTS)[number][] {
  const { family, version } = familyOf(model) ?? {}
  if (family === undefined || version === undefined || family === 'fable' || version >= ({ opus: 407, sonnet: 500, haiku: 505 }[family] ?? 0)) return EFFORTS
  return version === 406 && family !== 'haiku' ? EFFORTS.filter(({ id }) => id !== 'xhigh') : []
}
/** The level a model begins with where nobody has chosen one. */
export function defaultEffortOf(model: string): Effort | undefined {
  const { family, version = Infinity } = familyOf(model) ?? {}
  if (effortsOf(model).length === 0) return undefined
  if (family === 'opus' && version === 407) return 'xhigh'
  return family !== undefined && version >= (family === 'fable' ? 502 : 505) ? 'medium' : 'high'
}

/** What Claude Code says of a change of its model or level, in its log or its window: the name of the model, the level, or both. */
export function choiceSaid(text: string): { readonly name?: string; readonly effort?: string } | undefined {
  const said = text.trim(), [, level] = /^(?:Set effort level to|Effort level set to) (\w+)/.exec(said) ?? []
  const [, name, effort = level] = /^Set model to `?(.+?)`?(?: and saved as your default for new sessions| for this session only)?(?: with `?(\w+)`? effort)?$/.exec(said) ?? []
  return name === undefined && effort === undefined ? undefined : { ...(name === undefined ? {} : { name }), ...(effort === undefined ? {} : { effort: effort.toLowerCase() }) }
}
