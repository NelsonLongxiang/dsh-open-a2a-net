/**
 * Claude Code's list of models as its windows show it (2.1.358), and what the keys do there: for the cases that choose in it, and for the made-up desk, whose programs carry both
 * functions by their text. So nothing from outside of them is used in them.
 */
export interface Picks {
  /** Each with what stands beside it, the model it is now, the levels which that has (all five where nothing is said), and the one it begins with (medium). */
  rows: ReadonlyArray<{ name: string; note: string; is: string; efforts?: readonly string[]; begins?: string }>
  /** The row in use, and the level that somebody has chosen: without one each model has its own. */
  has: number
  level?: string
  /** While it stands open: the row pointed at, the level somebody has gone to there, whether the line to search in has the keys, and the answer pointed at in what it asks. */
  at?: number
  turned?: string
  seeks?: boolean
  on?: number
  /** It has a line to search in; so many rows find room; what it asks before it changes to another model. */
  search?: boolean
  fits?: number
  asks?: string
  /** What nobody ever wants: it became the default of every new session, or something was typed that the list has no use for. */
  wrong?: string
}

/** What stands in the list as Claude Code comes, with one more that somebody has set up. */
export const ROWS: Picks['rows'] = [
  { name: 'Default (recommended)', note: 'Use the default model (currently Opus 5.6) · $4/$20 per Mtok', is: 'Opus 5.6 (default)' },
  { name: 'Opus', note: 'Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok', is: 'Opus 5.6' },
  { name: 'Fable', note: 'Fable 5.2 · For your toughest challenges · $8/$40 per Mtok', is: 'Fable 5.2' },
  { name: 'Sonnet', note: 'Sonnet 5.6 · Most efficient for simpler tasks · $2/$10 per Mtok', is: 'Sonnet 5.6' },
  { name: 'Haiku', note: 'Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok', is: 'Haiku 5.5' },
  { name: 'team/planner-one', note: 'Custom model', is: 'team/planner-one', begins: 'high' },
]

/** The window with the list, or with what it asks. */
export function listed({ rows, has, level, at = has, turned = level, seeks, on, search, fits = 99, asks }: Picks): string {
  const { is, efforts, begins = 'medium' } = rows[at]!, n = ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(turned ?? begins)
  const top = ['❯ earlier', '', '⏺ an answer', '', '▔'.repeat(100)], line = (row: number, text: string): string => `  ${row === (on ?? at) ? '❯' : ' '} ${text}`
  if (on !== undefined) return [...top, `  ${asks!}`, '  Your next response will be slower and use more tokens', '', `  This conversation is cached for the current model. Switching to ${is} means the full history gets re-read.`, '',
    line(0, `1. Yes, switch to ${is}`), line(1, '2. No, go back'), '', '  enter to confirm · esc to cancel', ''].join('\n')
  const from = Math.max(0, Math.min(at - fits + 1, rows.length - fits)), to = Math.min(rows.length, from + fits), wide = Math.max(...rows.map(({ name }) => name.length)) + 4, digits = String(rows.length).length + 2
  return [...top, '  Select model', '  Your pick is the default for new sessions. For other models, use --model.', '', ...(search ? ['  ⌕ Search models…', ''] : []), ...(from > 0 ? [`    ↑ ${String(from)} more`] : []),
    ...rows.slice(from, to).map(({ name, note }, row) => line(from + row, `${`${String(from + row + 1)}.`.padEnd(digits)}${(from + row === has ? `${name} ✔` : name).padEnd(wide)}${note}`)),
    ...(to < rows.length ? [`    ↓ ${String(rows.length - to)} more`] : []), '', efforts?.length === 0 ? `  Effort not supported for ${is}` : `  ${'○◐●◉◈'[n]!} ${['Low', 'Medium', 'High', 'xHigh', 'Max'][n]!} effort${turned === undefined ? ' (default)' : ''} ←/→ to adjust`, '',
    `  ${seeks ? '↓ to navigate' : `↑/↓ to navigate · s to use this session only${search ? ' · / to search' : ''}`} · enter to save · esc to cancel`, ''].join('\n')
}

/**
 * Types keys there, all at once. A key that opens or closes something has the rest of them for itself, but for an Enter behind Escape: the list takes that as well.
 * @returns what Claude Code says once the list is closed.
 */
export function chose(picks: Picks, keys: string): string | undefined {
  const { rows, asks } = picks, all = rows.length
  const closes = (says: string): string => { picks.at = picks.turned = picks.seeks = picks.on = undefined; return says }
  const sets = (): string => {
    const with_ = picks.turned !== undefined && picks.turned !== picks.level ? ` with \`${picks.turned}\` effort` : ''
    picks.has = picks.at!; picks.level = picks.turned ?? picks.level
    return closes(`Set model to \`${rows[picks.has]!.is}\` for this session only${with_}`)
  }
  for (const { 0: key, index } of keys.matchAll(/\x1b\[(?:[A-D]|27u)|[^]/gu)) {
    const at = picks.at!, levels = rows[at]!.efforts ?? ['low', 'medium', 'high', 'xhigh', 'max'], turns = (by: number): void => { if (levels.length > 0) picks.turned = levels[Math.max(0, Math.min(levels.length - 1, levels.indexOf(picks.turned ?? picks.level ?? rows[at]!.begins ?? 'medium') + by))]! }
    if (picks.on !== undefined) {
      if (key === '\x1b[A' || key === '\x1b[B') picks.on = 1 - picks.on
      else if (key === '\r' && picks.on === 0) return sets()
      else { picks.on = picks.turned = undefined; picks.at = picks.has; return undefined }
    } else if (key === '\x1b[27u') { if (keys.includes('\r', index)) picks.wrong = 'the default of every new session'; return closes(`Kept model as \`${rows[picks.has]!.is}\``) }
    else if (picks.seeks) { if (key === '\x1b[B') picks.seeks = false; else picks.wrong = `searched for ${JSON.stringify(key)}` }
    else if (key === '\x1b[A') picks.at = (at + all - 1) % all
    else if (key === '\x1b[B') picks.at = (at + 1) % all
    else if (key === '\x1b[C') turns(1)
    else if (key === '\x1b[D') turns(-1)
    else if (key === 's' && asks !== undefined && at !== picks.has) { picks.on = 0; return undefined }
    else if (key === 's') return sets()
    else picks.wrong = key === '\r' ? 'the default of every new session' : `typed ${JSON.stringify(key)}`
  }
  return undefined
}
