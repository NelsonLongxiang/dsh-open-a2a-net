/**
 * #282 S4-T0 source guard (T0-6):
 * Before legacy `teamScopeRouting` / `teamScopeInfo` keys can be removed from schema (S4-T1),
 * every runtime read under `src/` must go through the single resolution block in `src/index.ts`
 * (`ownerTeamScopeRouting` / `ownerTeamScopeInfo`), and user-facing guidance in `src/tools/info.ts`
 * must point to the unified `teamScope: false` switch rather than `teamScopeInfo: false`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../..')
const SRC = join(ROOT, 'src')

function walkTs(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walkTs(full))
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full)
  }
  return out.sort()
}

describe('#282 S4-T0: teamScope legacy config reads stay confined to the single resolver', () => {
  it('T0-6: no src/ file reads config.teamScopeRouting or config.teamScopeInfo outside src/index.ts resolver lines', () => {
    const hits: Array<{ file: string; line: number; text: string }> = []
    for (const file of walkTs(SRC)) {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((raw, idx) => {
        const trimmed = raw.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return
        if (/\bconfig\.(?:teamScopeRouting|teamScopeInfo)\b/.test(raw)) {
          hits.push({ file: rel, line: idx + 1, text: trimmed })
        }
      })
    }
    expect(hits.length).toBeGreaterThan(0)
    // Only the single boot-time resolution block in src/index.ts (ownerTeamScopeInfo / ownerTeamScopeRouting + deprecation warning).
    for (const hit of hits) {
      expect(hit.file, `${hit.file}:${String(hit.line)} -> ${hit.text}`).toBe('src/index.ts')
      const allowedResolverLine =
        /let ownerTeamScope(?:Info|Routing)\s*=\s*\(config\.teamScope\s*\?\?\s*config\.teamScope(?:Info|Routing)\)\s*===\s*true/.test(hit.text)
        || /if\s*\(config\.teamScope\s*===\s*undefined\s*&&\s*\(config\.teamScopeInfo\s*===\s*false\s*\|\|\s*config\.teamScopeRouting\s*===\s*false\)\)/.test(hit.text)
      expect(allowedResolverLine, `unexpected legacy config read at ${hit.file}:${String(hit.line)}: ${hit.text}`).toBe(true)
    }
    expect(hits).toHaveLength(3)
  })

  it('src/tools/info.ts guidance points operators to unified teamScope: false, not deprecated teamScopeInfo: false', () => {
    const info = readFileSync(join(SRC, 'tools/info.ts'), 'utf8')
    expect(info).not.toContain('teamScopeInfo: false')
    expect(info).toContain('teamScope: false')
  })
})
