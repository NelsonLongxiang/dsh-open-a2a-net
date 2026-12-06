// @vitest-environment node
/**
 * #838 H (the page's "防解构捕获旧快照的静态回归检查"): the four hot-loaded network keys are read through `config` at the point of
 * use (src/live-net-config.ts: each is a getter over one replaceable snapshot). Destructuring them, or keeping a value read
 * from them in a name that lives on, silently pins the old snapshot and defeats the hot reload.
 *
 * This is a source check, not a runtime one. It finds two shapes in src/**:
 *  - destructuring a hot key out of anything named like a config;
 *  - a named binding (`const|let|var x = ... config.<hotKey> ...`) on one line.
 * Destructuring is never allowed. A named binding is allowed only if it is in the list below with the reason it is safe (read
 * per call, or rebuilt by the hot-reload handler). A new one fails here: read `config.<key>` where you use it, or add it with
 * its reason. An entry that no longer matches anything also fails, so the list cannot rot.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

export const HOT_KEYS = ['peers', 'originClaimUrl', 'originClaimAudiences', 'originClaimByPeer'] as const
const KEYS = HOT_KEYS.join('|')
const DESTRUCTURE = new RegExp(String.raw`\{[^}]*\b(?:${KEYS})\b[^}]*\}\s*=\s*[\w.$]*\bconfig\b`)
const BINDING = new RegExp(String.raw`^\s*(?:const|let|var)\s+\w+\s*(?::[^=]+)?=.*\bconfig\.(?:${KEYS})\b`)

export interface Finding { readonly kind: 'destructure' | 'binding'; readonly line: number; readonly text: string }

/** The two shapes in one source text. Comment-only lines are skipped. */
export function findHotKeyReads(source: string): Finding[] {
  const out: Finding[] = []
  source.split('\n').forEach((raw, i) => {
    const text = raw.trim()
    if (text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) return
    if (DESTRUCTURE.test(text)) out.push({ kind: 'destructure', line: i + 1, text })
    else if (BINDING.test(text)) out.push({ kind: 'binding', line: i + 1, text })
  })
  return out
}

/** Every named binding that reads a hot key today, and why it is safe. `count` is how many such statements the file has. */
export const ALLOWED_BINDINGS: ReadonlyArray<{ file: string; startsWith: string; count: number; reason: string }> = [
  { file: 'src/index.ts', startsWith: 'let originClaimByPeer = normalizeOriginClaimByPeer(config.originClaimByPeer)', count: 1, reason: 'a derived map rebuilt by the hot-reload handler whenever originClaimByPeer changes' },
  { file: 'src/index.ts', startsWith: 'const exposure = directDeliveryExposure(config.peers, config.apiKey)', count: 1, reason: 'only feeds one boot-time warning line; nothing else reads it (a peer added later does not repeat the warning)' },
  { file: 'src/index.ts', startsWith: "const peerStore = new PeerStore(config.peers,", count: 1, reason: 'the seeds the store starts with; the hot-reload handler calls peerStore.setSeeds on every peers change' },
  { file: 'src/index.ts', startsWith: "const bilateral = ourOrigin !== '' && config.peers.some(sameOrigin)", count: 1, reason: 'a boolean computed per call inside intakeHostLinked' },
  { file: 'src/index.ts', startsWith: 'const running = { peers: config.peers,', count: 1, reason: 'built per call inside netDoctorReport, then dropped' },
  { file: 'src/index.ts', startsWith: "const urlOverride = config.originClaimUrl ?? ''", count: 1, reason: 'computes the boot value of ownCardUrl once; the hot-reload handler recomputes ownCardUrl when originClaimUrl changes' },
  { file: 'src/index.ts', startsWith: 'const weSeedThem = config.peers.some(', count: 2, reason: 'a boolean computed per call from the current peers' },
  { file: 'src/index.ts', startsWith: 'const peerUrl = config.peers.find(sameOrigin) ?? origin', count: 1, reason: 'computed per call inside intakeHostLinked' },
]

/** Every destructuring of a hot key out of a config, as `file:line text`. None is allowed. */
export function destructuresIn(sources: Readonly<Record<string, string>>): string[] {
  return Object.entries(sources).flatMap(([rel, source]) => findHotKeyReads(source).filter(f => f.kind === 'destructure').map(f => rel + ':' + String(f.line) + ' ' + f.text))
}

type Allowed = ReadonlyArray<{ file: string; startsWith: string; count: number; reason: string }>

/** Check named bindings against an allowed list: what is not listed, and each entry whose count is not what the source has. */
export function auditBindings(sources: Readonly<Record<string, string>>, allowed: Allowed): { unlisted: string[]; mismatched: string[] } {
  const seen = new Map<string, number>()
  const unlisted: string[] = []
  for (const [rel, source] of Object.entries(sources)) {
    for (const f of findHotKeyReads(source).filter(x => x.kind === 'binding')) {
      const entry = allowed.find(e => e.file === rel && f.text.startsWith(e.startsWith))
      if (entry === undefined) unlisted.push(rel + ':' + String(f.line) + ' ' + f.text)
      else seen.set(entry.startsWith, (seen.get(entry.startsWith) ?? 0) + 1)
    }
  }
  const mismatched = allowed.filter(e => (seen.get(e.startsWith) ?? 0) !== e.count).map(e => e.startsWith + ' (wanted ' + String(e.count) + ', found ' + String(seen.get(e.startsWith) ?? 0) + ')')
  return { unlisted, mismatched }
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : []
  })
}

const ROOT = join(import.meta.dirname, '..', '..')
const SRC = join(ROOT, 'src')

describe('#838 H: hot network keys are read where they are used', () => {
  it('finds destructuring and a captured binding, and ignores a plain read, a comment and an unrelated key', () => {
    expect(findHotKeyReads('const { peers } = config').map(f => f.kind)).toEqual(['destructure'])
    expect(findHotKeyReads('const { announce, originClaimUrl: url } = this.config').map(f => f.kind)).toEqual(['destructure'])
    expect(findHotKeyReads('const { peers = [] } = liveNet.config').map(f => f.kind)).toEqual(['destructure'])
    expect(findHotKeyReads('const seeds = config.peers').map(f => f.kind)).toEqual(['binding'])
    expect(findHotKeyReads('let audiences: string[] = [ownCardUrl, ...config.originClaimAudiences ?? []]').map(f => f.kind)).toEqual(['binding'])
    expect(findHotKeyReads('var m = normalize(config.originClaimByPeer)').map(f => f.kind)).toEqual(['binding'])
    expect(findHotKeyReads('if (config.peers.length > 0) go()')).toEqual([])
    expect(findHotKeyReads('foo(config.peers)')).toEqual([])
    expect(findHotKeyReads('// const { peers } = config')).toEqual([])
    expect(findHotKeyReads(' * const seeds = config.peers')).toEqual([])
    expect(findHotKeyReads(' * const { peers } = config')).toEqual([])
    expect(findHotKeyReads('/* const { peers } = config */')).toEqual([])
    expect(findHotKeyReads('const { announce, teamScope } = config')).toEqual([])
    expect(findHotKeyReads('const seeds = other.peers')).toEqual([])
    expect(findHotKeyReads('const { peers } = state')).toEqual([])
  })

  it('the audit names an unlisted binding, a stale entry and a wrong count, and passes an exact match', () => {
    const allowed: Allowed = [{ file: 'a.ts', startsWith: 'const n = config.peers.length', count: 2, reason: 'a number computed per call, never kept' }]
    const two = 'function f() {\n  const n = config.peers.length\n}\nfunction g() {\n  const n = config.peers.length\n}\n'
    expect(auditBindings({ 'a.ts': two }, allowed)).toEqual({ unlisted: [], mismatched: [] })
    expect(auditBindings({ 'a.ts': two + 'const kept = config.peers\n' }, allowed).unlisted).toEqual(['a.ts:7 const kept = config.peers'])
    expect(auditBindings({ 'b.ts': two }, allowed).unlisted).toHaveLength(2)
    expect(auditBindings({ 'a.ts': 'const n = config.peers.length\n' }, allowed).mismatched).toEqual(['const n = config.peers.length (wanted 2, found 1)'])
    expect(auditBindings({ 'a.ts': 'const x = 1\n' }, allowed).mismatched).toEqual(['const n = config.peers.length (wanted 2, found 0)'])
    expect(auditBindings({ 'a.ts': two + 'const n = config.peers.length\n' }, allowed).mismatched).toEqual(['const n = config.peers.length (wanted 2, found 3)'])
  })

  it('lists every destructuring, per file and line', () => {
    expect(destructuresIn({ 'a.ts': 'const x = 1\nconst { peers } = config\n', 'b.ts': 'const { originClaimUrl } = this.config\n', 'c.ts': 'const seeds = config.peers\n' })).toEqual(['a.ts:2 const { peers } = config', 'b.ts:1 const { originClaimUrl } = this.config'])
  })

  it('no source file destructures a hot key out of a config', () => {
    const found = destructuresIn(Object.fromEntries(sourceFiles(SRC).map(file => [relative(ROOT, file), readFileSync(file, 'utf8')])))
    expect(found).toEqual([])
  })

  it('every named binding that reads a hot key is in the allowed list with a reason, and every entry still matches', () => {
    const sources = Object.fromEntries(sourceFiles(SRC).map(file => [relative(ROOT, file), readFileSync(file, 'utf8')]))
    const { unlisted, mismatched } = auditBindings(sources, ALLOWED_BINDINGS)
    expect(unlisted, 'read config.<key> where you use it, or add the binding to ALLOWED_BINDINGS with the reason it is safe').toEqual([])
    expect(mismatched).toEqual([])
    for (const e of ALLOWED_BINDINGS) expect(e.reason.length).toBeGreaterThan(20)
  })
})
