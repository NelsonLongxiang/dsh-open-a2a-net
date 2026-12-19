/**
 * #282 S4-T0/T1/T4 source guard:
 * T1 removed the legacy `teamScopeRouting` / `teamScopeInfo` keys from the schema; T4 collapsed the
 * remaining internal dual-half booleans (`ownerTeamScopeRouting` / `ownerTeamScopeInfo` / `teamScopeRouting`)
 * into one unified `ownerTeamScope` / `teamScope` boolean across `src/`.
 * User-facing guidance in `src/tools/info.ts` points to the unified `teamScope` switch and never names
 * the removed per-half keys. Any legacy read or split runtime identifier is rejected outright.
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
    // T1 rejection: the legacy reads are GONE — any regression here is refused outright.
    expect(hits, `legacy teamScopeRouting/teamScopeInfo reads must stay removed (#282 T1): ${JSON.stringify(hits)}`).toHaveLength(0)
  })

  it('T1: the schema no longer defines teamScopeRouting / teamScopeInfo; teamScope defaults on', () => {
    const config = readFileSync(join(SRC, 'config.ts'), 'utf8')
    expect(config).not.toMatch(/teamScopeRouting\s*:\s*s\.boolean\(\)/)
    expect(config).not.toMatch(/teamScopeInfo\s*:\s*s\.boolean\(\)/)
    expect(config).not.toContain('readonly teamScopeRouting')
    expect(config).not.toContain('readonly teamScopeInfo')
    expect(config).toContain('teamScope: s.boolean().default(true)')
  })

  it('T1: a config still carrying the legacy keys is told they are no longer supported and they are ignored', () => {
    const index = readFileSync(join(SRC, 'index.ts'), 'utf8')
    // The resolver must not fall back to the legacy keys any more.
    expect(index).not.toContain('config.teamScope ?? config.teamScopeRouting')
    expect(index).not.toContain('config.teamScope ?? config.teamScopeInfo')
    // The rejection warning names the keys and says they are ignored.
    expect(index).toContain('no longer supported')
    expect(index).toContain('legacyScopeKeys')
    // Resolution reads the one switch only.
    expect(index).toContain('config.teamScope === true')
  })

  it('src/tools/info.ts guidance mentions the unified teamScope switch and never the removed per-half keys', () => {
    const info = readFileSync(join(SRC, 'tools/info.ts'), 'utf8')
    expect(info).not.toContain('teamScopeInfo: false')
    expect(info).not.toContain('teamScopeRouting: false')
    expect(info).toContain('teamScope: false')
  })

  it('T4: no src/ file carries split ownerTeamScopeInfo / ownerTeamScopeRouting or runtime teamScopeRouting identifiers', () => {
    const allowedLegacyKeyFiles = new Set(['src/config.ts', 'src/owner-settings.ts'])
    const hits: Array<{ file: string; line: number; text: string }> = []
    for (const file of walkTs(SRC)) {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((raw, idx) => {
        const trimmed = raw.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return
        if (/\b(?:ownerTeamScopeInfo|ownerTeamScopeRouting)\b/.test(raw)) {
          hits.push({ file: rel, line: idx + 1, text: trimmed })
          return
        }
        if (!allowedLegacyKeyFiles.has(rel) && /\b(?:teamScopeRouting|teamScopeInfo)\b/.test(raw)) {
          hits.push({ file: rel, line: idx + 1, text: trimmed })
        }
      })
    }
    expect(hits, `split per-half scope identifiers must stay collapsed to ownerTeamScope / teamScope (#282 T4): ${JSON.stringify(hits)}`).toHaveLength(0)
  })
})
