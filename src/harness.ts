/**
 * Which harness an agent runs in: the program around the model (DSH, Claude Code, Codex, Antigravity, Pi …). An identity says
 * it of itself in its signed card, as `capabilities.harness`: readers that do not know the field still verify the card.
 * The signature keeps everybody else from changing it; that it is true the identity alone answers for. The ids are written
 * down by the client (cli/harness.mjs).
 * @module @nelsonlongxiang/dsh-open-a2a-net/harness
 */

/** A harness id read from outside this host, or undefined when the value is none. */
export const harnessId = (value: unknown): string | undefined => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? value : undefined

/** The harness a card names, or undefined: an older client names none. */
export const harnessOf = (card: { readonly capabilities?: unknown } | null | undefined): string | undefined =>
  harnessId((card?.capabilities as { readonly harness?: unknown } | null | undefined)?.harness)

/** What some harnesses are called besides; the client knows the same names (cli/harness.mjs). */
export const ALSO: ReadonlyMap<string, string> = new Map([
  ['claude', 'claude-code'], ['agy', 'antigravity'], ['gemini', 'gemini-cli'], ['cursor-cli', 'cursor'], ['copilot-cli', 'copilot'],
  ['github-copilot', 'copilot'], ['github-copilot-cli', 'copilot'], ['deepseek-harness', 'dsh'],
])

/** Whether words somebody searches with mean this harness: `Claude Code` and `claude` mean claude-code, `pi` does not mean copilot. */
export const meansHarness = (words: string, id: string | undefined): boolean => {
  const name = words.trim().toLowerCase().replace(/\s+/g, '-')
  return id !== undefined && `${id}-`.startsWith(`${ALSO.get(name) ?? name}-`)
}
