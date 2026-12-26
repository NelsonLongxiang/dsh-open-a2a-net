// @vitest-environment node
/**
 * Guard against pulling DSH host packages into host-free CLI entrypoints:
 * every `../lib/….js` imported by `cli/*.mjs` (other than `../lib/index.js`, used by `serve`)
 * must transitively depend only on `node:` built-ins and our own `src/` modules at runtime.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../..')

function runtimeSpecifiers(tsFile: string): string[] {
  const source = readFileSync(tsFile, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    fileName: tsFile,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, verbatimModuleSyntax: false },
  })
  const specs = new Set<string>()
  for (const m of outputText.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g)) specs.add(m[1]!)
  for (const m of outputText.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.add(m[1]!)
  return [...specs]
}

describe('host-free CLI runtime imports', () => {
  it('pulls no external (non-node:) packages from any cli/*.mjs lib import except lib/index.js', () => {
    const cliDir = join(ROOT, 'cli')
    const starts = new Set<string>()
    for (const file of readdirSync(cliDir)) {
      if (!file.endsWith('.mjs')) continue
      const text = readFileSync(join(cliDir, file), 'utf8')
      for (const m of text.matchAll(/['"]\.\.\/lib\/([^'"]+)\.js['"]/g)) {
        if (m[1] === 'index') continue
        starts.add(join('src', `${m[1]!}.ts`))
      }
    }
    expect(starts.size).toBeGreaterThan(0)

    const leaks: string[] = []
    for (const start of starts) {
      const parent = new Map<string, string | undefined>()
      const walk = (rel: string, from: string | undefined): void => {
        if (parent.has(rel)) return
        parent.set(rel, from)
        for (const spec of runtimeSpecifiers(join(ROOT, rel))) {
          if (spec.startsWith('.')) {
            walk(join(dirname(rel), spec).replace(/\.js$/, '.ts'), rel)
          } else if (!spec.startsWith('node:')) {
            const chain = [rel]
            for (let cur = rel; parent.get(cur) !== undefined; cur = parent.get(cur)!) chain.unshift(parent.get(cur)!)
            leaks.push(`${start}: ${chain.join(' > ')} -> ${spec}`)
          }
        }
      }
      walk(start, undefined)
    }
    expect(leaks).toEqual([])
  })
})
