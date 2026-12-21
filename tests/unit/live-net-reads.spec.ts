// @vitest-environment node
/**
 * #838 H (the page's "防解构捕获旧快照的静态回归检查"): the four hot-loaded network keys are read through `config` at the point of
 * use (src/live-net-config.ts: each is a getter over one replaceable snapshot). Destructuring them, or keeping a value read
 * from them in a name that lives on, silently pins the old snapshot and defeats the hot reload.
 *
 * This is a source check, not a runtime one. Comments are removed first (strings are kept), then it finds, in src/**:
 *  - destructuring a hot key, or a rest element, out of anything ending in `config` (single or several lines, defaults that
 *    contain braces, a rest-only pattern, a bare assignment `({ peers } = config)`);
 *  - a named binding that reads a hot key: `[export] const|let|var x = ... config.<hotKey> ...`, array destructuring of one,
 *    and a plain assignment `x = ... config.<hotKey> ...`, each on one line.
 * Text inside '…' and "…" is ignored for matching (it is kept in what is reported). Destructuring is never allowed. A named binding or assignment is allowed only if it is in the list below with the reason it
 * is safe (read per call, or rebuilt by the hot-reload handler). A new one fails here: read `config.<key>` where you use it,
 * or add it with its reason. An entry that no longer matches (or whose count is not the source's) also fails, so the list cannot rot.
 *
 * A statement whose initializer is a function that reads `config` when called (`const f = () => config.peers`) is not a captured
 * value and is not reported; one that calls something now (`config.peers.some(x => …)`) is.
 *
 * What it does NOT see: an alias (`const c = config; c.peers`), a pattern inside another declarator
 * (`const { peers: live = config.peers } = boot`), a statement split over several lines after its first one, and where in the
 * file a listed statement sits (a listed statement moved to module scope still passes). Those need a lint rule or a review.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NETWORK_KEYS } from '../../src/owner-settings.ts'

export const HOT_KEYS = ['peers', 'originClaimUrl', 'originClaimAudiences', 'originClaimByPeer', 'originClaimPinnedKeys'] as const
const KEYS = HOT_KEYS.join('|')
const HOT = new RegExp(String.raw`\b(?:${KEYS})\b`)
const BINDING = new RegExp(String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+(?:\w+|\[[^\]]*\])\s*(?::[^=]+)?=(?![=>])(?![^;]*=>[^;]*\bconfig\.)[^;]*\bconfig\.(?:${KEYS})\b`)
const ASSIGN = new RegExp(String.raw`(?:^|[\s;(])[\w$][\w$.\[\]]*\s*=(?![=>])(?![^;]*=>[^;]*\bconfig\.)[^;]*\bconfig\.(?:${KEYS})\b`)

export interface Finding { readonly kind: 'destructure' | 'binding'; readonly line: number; readonly text: string }

/** The source with comments blanked (newlines kept, so line numbers hold); quotes and template text are left alone. */
export function stripComments(source: string, blankStrings = false): string {
  let out = ''
  for (let i = 0; i < source.length;) {
    const c = source[i]!, n = source[i + 1]
    if (c === '/' && n === '/') { while (i < source.length && source[i] !== '\n') { out += ' '; i += 1 } continue }
    if (c === '/' && n === '*') {
      out += '  '; i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) { out += source[i] === '\n' ? '\n' : ' '; i += 1 }
      if (i < source.length) { out += '  '; i += 2 }
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      out += c; i += 1
      const blank = blankStrings && c !== '`'
      while (i < source.length && source[i] !== c) { if (source[i] === '\\') { out += blank ? ' ' : source[i]!; i += 1 } if (i < source.length) { out += blank && source[i] !== '\n' ? ' ' : source[i]!; i += 1 } }
      if (i < source.length) { out += c; i += 1 }
      continue
    }
    out += c; i += 1
  }
  return out
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length

/** Destructuring patterns taken out of a config: `{ ... } = <...>config`, found by matching the braces backwards from the `=`. */
function destructures(text: string, shown: string): Finding[] {
  const out: Finding[] = []
  const rhs = /(?<![=!<>])=(?![=>])\s*(?:[\w$]+\.)*config\b/g
  for (let m = rhs.exec(text); m !== null; m = rhs.exec(text)) {
    let i = m.index - 1
    while (i >= 0 && /\s/.test(text[i]!)) i -= 1
    if (text[i] !== '}') continue
    let depth = 0, open = -1
    for (let j = i; j >= 0; j -= 1) {
      if (text[j] === '}') depth += 1
      else if (text[j] === '{') { depth -= 1; if (depth === 0) { open = j; break } }
    }
    if (open < 0) continue
    const pattern = text.slice(open + 1, i)
    if (HOT.test(pattern) || /\.\.\.\s*[\w$]/.test(pattern)) out.push({ kind: 'destructure', line: lineOf(text, open), text: shown.slice(open, m.index + m[0].length).replace(/\s+/g, ' ').trim() })
  }
  return out
}

/** The two shapes in one source text. */
export function findHotKeyReads(source: string): Finding[] {
  const shown = stripComments(source)
  const text = stripComments(source, true)
  const out = destructures(text, shown)
  const shownLines = shown.split('\n')
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (BINDING.test(line) || ASSIGN.test(line)) out.push({ kind: 'binding', line: i + 1, text: (shownLines[i] ?? '').trim() })
  })
  return out.sort((a, b) => a.line - b.line)
}

export interface Allowed { readonly file: string; readonly startsWith: string; readonly count: number; readonly reason: string }

/** Every statement that reads a hot key into a name or an assignment today, and why it is safe. `count` is how many such statements the file has. */
export const ALLOWED_BINDINGS: readonly Allowed[] = [
  { file: 'src/index.ts', startsWith: 'let originClaimByPeer = normalizeOriginClaimByPeer(config.originClaimByPeer)', count: 1, reason: 'a derived map rebuilt by the hot-reload handler whenever originClaimByPeer changes' },
  { file: 'src/index.ts', startsWith: 'originClaimByPeer = normalizeOriginClaimByPeer(config.originClaimByPeer)', count: 1, reason: 'the hot-reload handler itself rebuilding the derived map from the new snapshot' },
  { file: 'src/index.ts', startsWith: "if (diff.changed.includes('originClaimUrl') && ownCardUrl !== '') ownCardUrl = config.originClaimUrl", count: 1, reason: 'the hot-reload handler itself recomputing ownCardUrl from the new snapshot' },
  { file: 'src/index.ts', startsWith: 'const exposure = directDeliveryExposure(config.peers, config.apiKey)', count: 1, reason: 'only feeds one boot-time warning line; nothing else reads it (a peer added later does not repeat the warning)' },
  { file: 'src/index.ts', startsWith: 'const running = { peers: config.peers,', count: 1, reason: 'built per call inside netDoctorReport, then dropped' },
  { file: 'src/index.ts', startsWith: "const peerStore = new PeerStore(config.peers,", count: 1, reason: 'the seeds the store starts with; the hot-reload handler calls peerStore.setSeeds on every peers change' },
  { file: 'src/index.ts', startsWith: "const urlOverride = config.originClaimUrl ?? ''", count: 1, reason: 'computes the boot value of ownCardUrl once; the hot-reload handler recomputes ownCardUrl when originClaimUrl changes' },
  { file: 'src/index.ts', startsWith: 'const weSeedThem = config.peers.some(', count: 2, reason: 'a boolean computed per call from the current peers' },
  { file: 'src/index.ts', startsWith: 'const peerUrl = config.peers.find(sameOrigin) ?? origin', count: 1, reason: 'computed per call inside intakeHostLinked' },
  { file: 'src/index.ts', startsWith: "const bilateral = ourOrigin !== '' && config.peers.some(sameOrigin)", count: 1, reason: 'a boolean computed per call inside intakeHostLinked' },
]

/** Check findings against an allowed list: what is not listed, and each entry whose count is not what its file has. Keyed by file AND text. */
export function auditBindings(sources: Readonly<Record<string, string>>, allowed: readonly Allowed[]): { unlisted: string[]; mismatched: string[] } {
  const seen = new Map<string, number>()
  const unlisted: string[] = []
  for (const [rel, source] of Object.entries(sources)) {
    for (const f of findHotKeyReads(source).filter(x => x.kind === 'binding')) {
      const entry = allowed.find(e => e.file === rel && f.text.startsWith(e.startsWith))
      if (entry === undefined) unlisted.push(rel + ':' + String(f.line) + ' ' + f.text)
      else seen.set(entry.file + '|' + entry.startsWith, (seen.get(entry.file + '|' + entry.startsWith) ?? 0) + 1)
    }
  }
  const mismatched = allowed.filter(e => (seen.get(e.file + '|' + e.startsWith) ?? 0) !== e.count).map(e => e.file + ': ' + e.startsWith + ' (wanted ' + String(e.count) + ', found ' + String(seen.get(e.file + '|' + e.startsWith) ?? 0) + ')')
  return { unlisted, mismatched }
}

/** Every destructuring of a hot key out of a config, as `file:line text`. None is allowed. */
export function destructuresIn(sources: Readonly<Record<string, string>>): string[] {
  return Object.entries(sources).flatMap(([rel, source]) => findHotKeyReads(source).filter(f => f.kind === 'destructure').map(f => rel + ':' + String(f.line) + ' ' + f.text))
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : []
  })
}

const ROOT = join(import.meta.dirname, '..', '..')
const SRC = join(ROOT, 'src')
const sourcesOfSrc = (): Record<string, string> => Object.fromEntries(sourceFiles(SRC).map(file => [relative(ROOT, file).split(sep).join('/'), readFileSync(file, 'utf8')]))
const kinds = (source: string): string[] => findHotKeyReads(source).map(f => f.kind)

describe('#838 H: hot network keys are read where they are used', () => {
  it('the key list is the writer\'s own list', () => {
    expect([...HOT_KEYS].sort()).toEqual([...NETWORK_KEYS].sort())
  })

  it('finds every destructuring form: one line, renamed, with defaults (also ones holding braces), over several lines, rest-only, bare assignment, `this.config`', () => {
    expect(kinds('const { peers } = config')).toEqual(['destructure'])
    expect(kinds('const { announce, originClaimUrl: url } = this.config')).toEqual(['destructure'])
    expect(kinds('const { peers = [] } = liveNet.config')).toEqual(['destructure'])
    expect(kinds('const { originClaimByPeer = {} } = config')).toEqual(['destructure'])
    expect(kinds('const {\n  peers,\n  announce,\n} = config')).toEqual(['destructure'])
    expect(kinds('const { ...restOfNet } = config')).toEqual(['destructure'])
    expect(kinds('const { announce, ...rest } = config')).toEqual(['destructure'])
    expect(kinds('let seeds\n;({ peers: seeds } = config)')).toEqual(['destructure'])
    expect(destructuresIn({ 'a.ts': 'const x = 1\nconst {\n  peers,\n} = config\n' })).toEqual(['a.ts:2 { peers, } = config'])
  })

  it('finds a captured binding in each shape: const, let with a type, var, export, an array pattern, and a plain assignment', () => {
    for (const line of ['const seeds = config.peers', 'let audiences: string[] = [ownCardUrl, ...config.originClaimAudiences ?? []]', 'var m = normalize(config.originClaimByPeer)', 'export const livePeers = config.peers', 'export let url = config.originClaimUrl', 'const [firstPeer] = config.peers', 'let x; x = config.peers', 'state.seeds = config.peers', 'seeds = [...config.peers]']) {
      expect(kinds(line), line).toContain('binding')
    }
  })

  it('ignores a plain read, an argument, a comparison, an unrelated key or name, and anything inside a comment (line, trailing, block, block continuation)', () => {
    for (const line of ['if (config.peers.length > 0) go()', 'foo(config.peers)', 'if (x === config.originClaimUrl) go()', 'if (x !== config.peers) go()', 'const { announce, teamScope } = config', 'const seeds = other.peers', 'const { peers } = state', 'const { peers } = this.state.config2', 'const f = (a) => config.peers.length']) {
      expect(kinds(line), line).toEqual([])
    }
    expect(kinds('// const { peers } = config')).toEqual([])
    expect(kinds('const n = 1 // see config.peers and const { peers } = config')).toEqual([])
    expect(kinds('/* const seeds = config.peers */')).toEqual([])
    expect(kinds('/**\n * const seeds = config.peers\n *\n * const { peers } = config\n */\nconst n = 1')).toEqual([])
    expect(kinds('/*\nconst seeds = config.peers\n*/')).toEqual([])
    expect(kinds("const url = 'http://example.test/config.peers'; // x")).toEqual([])
    expect(stripComments('a // b\nc /* d\ne */ f')).toBe('a     \nc     \n     f')
  })

  it('lists every destructuring, per file and line', () => {
    expect(destructuresIn({ 'a.ts': 'const x = 1\nconst { peers } = config\n', 'b.ts': 'const { originClaimUrl } = this.config\n', 'c.ts': 'const seeds = config.peers\n' })).toEqual(['a.ts:2 { peers } = config', 'b.ts:1 { originClaimUrl } = this.config'])
  })

  it('the audit names an unlisted binding, a stale entry and a wrong count, counts per file, and passes an exact match', () => {
    const allowed: readonly Allowed[] = [{ file: 'a.ts', startsWith: 'const n = config.peers.length', count: 2, reason: 'a number computed per call, never kept' }]
    const two = 'function f() {\n  const n = config.peers.length\n}\nfunction g() {\n  const n = config.peers.length\n}\n'
    expect(auditBindings({ 'a.ts': two }, allowed)).toEqual({ unlisted: [], mismatched: [] })
    expect(auditBindings({ 'a.ts': two + 'const kept = config.peers\n' }, allowed).unlisted).toEqual(['a.ts:7 const kept = config.peers'])
    expect(auditBindings({ 'b.ts': two }, allowed).unlisted).toHaveLength(2)
    expect(auditBindings({ 'a.ts': 'const n = config.peers.length\n' }, allowed).mismatched).toEqual(['a.ts: const n = config.peers.length (wanted 2, found 1)'])
    expect(auditBindings({ 'a.ts': 'const x = 1\n' }, allowed).mismatched).toEqual(['a.ts: const n = config.peers.length (wanted 2, found 0)'])
    expect(auditBindings({ 'a.ts': two + 'const n = config.peers.length\n' }, allowed).mismatched).toEqual(['a.ts: const n = config.peers.length (wanted 2, found 3)'])
    const twoFiles: readonly Allowed[] = [{ file: 'a.ts', startsWith: 'const n = config.peers.length', count: 1, reason: 'a number computed per call, never kept' }, { file: 'b.ts', startsWith: 'const n = config.peers.length', count: 1, reason: 'a number computed per call, never kept' }]
    expect(auditBindings({ 'a.ts': two }, twoFiles).mismatched).toEqual(['a.ts: const n = config.peers.length (wanted 1, found 2)', 'b.ts: const n = config.peers.length (wanted 1, found 0)'])
  })

  it('no source file destructures a hot key out of a config', () => {
    expect(destructuresIn(sourcesOfSrc())).toEqual([])
  })

  it('every named binding or assignment that reads a hot key is in the allowed list with a reason, and every entry still matches', () => {
    const { unlisted, mismatched } = auditBindings(sourcesOfSrc(), ALLOWED_BINDINGS)
    expect(unlisted, 'read config.<key> where you use it, or add the statement to ALLOWED_BINDINGS with the reason it is safe').toEqual([])
    expect(mismatched).toEqual([])
    for (const e of ALLOWED_BINDINGS) expect(e.reason.length).toBeGreaterThan(20)
  })
})
