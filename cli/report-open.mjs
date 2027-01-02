/**
 * Allowed-folder checks and held-session row formatting for `a2a-net user report --open`.
 * Folder containment rule: absolute existing directory, not $HOME and not above $HOME, and realpath inside allowed roots.
 * Of two programs with `--open` in one client folder the second is refused: `AcpSessions.at()` holds a SQLite `BEGIN EXCLUSIVE` lock.
 */
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { HARNESSES, rowOf } from './report.mjs'

const FOLDERS_MAX = 20

function safeReal(path) {
  try { return realpathSync.native(path) } catch { return resolve(path) }
}

function isSameOrInside(target, base) {
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
}

/** True when `realPath` is $HOME itself or an ancestor directory above $HOME (e.g. `/Users`, `/`). */
function isHomeOrAbove(realPath, homeDir = homedir()) {
  return isSameOrInside(safeReal(homeDir), realPath)
}

/** Validate repeated `--open DIR` flags (never splitting commas) and return deduplicated native realpaths, or an error message. */
export function parseOpenRoots(rawValues, opts = {}) {
  if (rawValues.length === 0) return { error: '--open requires at least one existing absolute folder' }
  const seen = new Set(), roots = [], homeDir = opts.homeDir ?? homedir()
  for (const raw of rawValues) {
    const trimmed = String(raw).trim()
    if (trimmed === '') return { error: '--open contains an empty folder entry' }
    if (!isAbsolute(trimmed) || trimmed.includes('\0')) return { error: `--open folder must be an absolute path: ${trimmed}` }
    let real
    try {
      if (!statSync(trimmed).isDirectory()) return { error: `--open path is not a directory: ${trimmed}` }
      real = realpathSync.native(trimmed)
      if (!statSync(real).isDirectory()) return { error: `--open path is not a directory: ${trimmed}` }
    } catch {
      return { error: `--open folder does not exist or is not readable: ${trimmed}` }
    }
    if (isHomeOrAbove(real, homeDir)) {
      return { error: `--open refused: home directory (~) and directories above it cannot be opened (${real})` }
    }
    if (!seen.has(real)) { seen.add(real); roots.push(real) }
  }
  return { roots }
}

/** Return native realpath of `target` if it is an existing directory inside any allowed root (and not $HOME or above), else undefined. */
export function insideAnyRoot(target, roots, opts = {}) {
  if (typeof target !== 'string' || !isAbsolute(target) || target.includes('\0')) return undefined
  let real
  try {
    real = realpathSync.native(target)
    if (!statSync(real).isDirectory()) return undefined
  } catch {
    return undefined
  }
  if (isHomeOrAbove(real, opts.homeDir ?? homedir())) return undefined
  for (const root of roots) {
    if (isSameOrInside(real, root)) return real
  }
  return undefined
}

/** Build the reported `folders` list: configured roots first, then recent session folders inside them, capped at 20. */
export function collectFolders(roots, acpSessions, recentDirs, opts = {}) {
  const out = [], seen = new Set()
  const add = dir => {
    if (out.length >= FOLDERS_MAX) return
    if (!seen.has(dir)) { seen.add(dir); out.push(dir) }
  }
  for (const root of roots) add(root)
  const heldSorted = [...acpSessions].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
  for (const s of heldSorted) {
    const inside = insideAnyRoot(s.folder, roots, opts)
    if (inside !== undefined) add(inside)
  }
  for (const dir of recentDirs) {
    const inside = insideAnyRoot(dir, roots, opts)
    if (inside !== undefined) add(inside)
  }
  return out
}

/** Format one ACP-managed session row through `rowOf` (preserving `a2a-net waiting`) plus `heldRow(session)`. */
export function heldSessionRow(home, session, acp, heldRowFn) {
  const rawId = session.id.slice(session.harness.length + 1)
  const logPath = acp.logOf(session.id)
  const tells = HARNESSES[session.harness]?.tells ?? (() => ({ text: '' }))
  const log = {
    ...(logPath !== undefined ? { path: logPath } : {}),
    ...(session.said !== undefined ? { said: session.said } : {}),
    at: session.mtimeMs,
  }
  const working = session.state === 'working'
  const state = {
    state: session.state,
    ...(session.why !== undefined ? { why: session.why } : {}),
    ...(working && session.since !== undefined ? { since: session.since } : {}),
  }
  const base = rowOf(home, session.harness, rawId, { name: session.name, state, log, tells, at: session.mtimeMs })
  const askWaits = (session.asks ?? []).map(a => ({
    what: [a.kind, a.title || a.command].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim().slice(0, 500) || 'approval',
    since: a.at,
    key: a.key,
  }))
  const waiting = [...(base.waiting ?? []), ...askWaits].slice(0, 16)
  return {
    ...base,
    say: true,
    ways: { steer: 'no-entry', queue: true, stop: true, recall: true, asks: true },
    ...(waiting.length > 0 ? { waiting } : {}),
    ...(working && session.activeAt !== undefined ? { activeAt: session.activeAt } : {}),
    ...(session.failed !== undefined ? { failed: session.failed } : {}),
    ...heldRowFn(session),
  }
}
