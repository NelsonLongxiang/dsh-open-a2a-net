/**
 * Pure session-name validation shared by host DSH rename and standalone CLI/harness control without pulling host packages.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-name
 */

/** Maximum length of a session name, in Unicode code points. */
export const RENAME_NAME_MAX = 100

/**
 * Strip line breaks, control characters, and directional/format controls, then trim both ends.
 * Returns undefined when not a string, empty, or over 100 Unicode code points.
 */
export function cleanSessionName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
  return cleaned === '' || [...cleaned].length > RENAME_NAME_MAX ? undefined : cleaned
}
