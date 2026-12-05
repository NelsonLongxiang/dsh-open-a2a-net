/**
 * Built-artifact guard: the host transport module and the browser loader
 * bundle have different output paths. The DSH client export reserves
 * `lib/client.js`, so the host package root must import `lib/a2a-client.js`.
 */
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const root = new URL('../../', import.meta.url)

/** Resolve one generated artifact relative to the package root. */
function artifact(path: string): URL {
  return new URL(path, root)
}

describe('built package layout', () => {
  it('keeps the host A2aClient separate from the browser client bundle', async () => {
    const manifest = JSON.parse(await readFile(artifact('package.json'), 'utf8')) as {
      exports: { './client': { default: string } }
    }
    expect(manifest.exports['./client'].default).toBe('./lib/client.js')

    const browserBundle = await readFile(artifact('lib/client.js'), 'utf8')
    expect(browserBundle).toContain('window.__ModuleLoader__.load')

    await expect(readFile(artifact('lib/a2a-client.js'), 'utf8')).resolves.toContain('export class A2aClient')

    // The delivery is compiled ESM. Import it with Node, not Vitest's source transformer and SSR cache.
    const inspect = "const host = await import('./lib/index.js'); console.log('[host-layout] ' + JSON.stringify({ A2aClient: typeof host.A2aClient }))"
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', inspect], {
      cwd: fileURLToPath(root), env: process.env, encoding: 'utf8', timeout: 4000,
    })
    expect(imported.error).toBeUndefined()
    expect(imported.signal).toBeNull()
    expect(imported.status, imported.stderr).toBe(0)
    const lines = imported.stdout.split(/\r?\n/).filter(line => line.startsWith('[host-layout] '))
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!.slice('[host-layout] '.length)).A2aClient).toBe('function')
  })

  it('exports the optional PTC preset entry as built code and declarations', async () => {
    const manifest = JSON.parse(await readFile(artifact('package.json'), 'utf8'))
    expect(manifest.exports['./superagent-ptc']).toEqual({ types: './lib/types/superagent/ptc.d.ts', default: './lib/superagent/ptc.js' })
    // Import the built entry natively in a child process, as the host-layout test does (#778): an in-process import of
    // built code under the test runner can leave the native loader's temp directory behind.
    const inspect = "const entry = await import('" + manifest.exports['./superagent-ptc'].default + "'); console.log('[ptc-layout] ' + JSON.stringify({ apply: typeof entry.apply, inject: entry.inject }))"
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', inspect], {
      cwd: fileURLToPath(root), env: process.env, encoding: 'utf8', timeout: 4000,
    })
    expect(imported.error).toBeUndefined()
    expect(imported.signal).toBeNull()
    expect(imported.status, imported.stderr).toBe(0)
    const lines = imported.stdout.split(/\r?\n/).filter(line => line.startsWith('[ptc-layout] '))
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0]!.slice('[ptc-layout] '.length)) as { apply: string; inject: unknown }
    expect(entry.apply).toBe('function')
    expect(entry.inject).toEqual(['tools', 'systemPrompt', 'loader'])
    await expect(readFile(artifact(manifest.exports['./superagent-ptc'].types), 'utf8')).resolves.toContain('compatiblePtcRuntime')
  })

  it('exports the required general PTC entry as built code and declarations', async () => {
    const manifest = JSON.parse(await readFile(artifact('package.json'), 'utf8'))
    expect(manifest.exports['./general-ptc']).toEqual({ types: './lib/types/presets/ptc.d.ts', default: './lib/presets/ptc.js' })
    const inspect = "const entry = await import('" + manifest.exports['./general-ptc'].default + "'); console.log('[general-ptc-layout] ' + JSON.stringify({ name: entry.name, apply: typeof entry.apply, inject: entry.inject }))"
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', inspect], {
      cwd: fileURLToPath(root), env: process.env, encoding: 'utf8', timeout: 4000,
    })
    expect(imported.error).toBeUndefined()
    expect(imported.signal).toBeNull()
    expect(imported.status, imported.stderr).toBe(0)
    const lines = imported.stdout.split(/\r?\n/).filter(line => line.startsWith('[general-ptc-layout] '))
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0]!.slice('[general-ptc-layout] '.length)) as { name: string; apply: string; inject: unknown }
    expect(entry.name).toBe('a2a-net-ptc')
    expect(entry.apply).toBe('function')
    expect(entry.inject).toEqual(['tools', 'systemPrompt', 'loader'])
    const declarations = await readFile(artifact(manifest.exports['./general-ptc'].types), 'utf8')
    expect(declarations).toContain('export declare function apply(ctx: Context): Promise<void>')
  })

  it('ships a compiled artifact for every host source module', async () => {
    // The pack file list is `lib` wholesale, so a module missing its build
    // output would ship as a broken import. The guard walks the host tree
    // (`src/client` bundles separately; `css-modules.d.ts` declares no
    // runtime) and demands both shapes of each artifact.
    const sources = (await readdir(artifact('src'), { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.ts') && entry.name !== 'css-modules.d.ts')
      .map(entry => entry.name.replace(/\.ts$/, ''))
    expect(sources.length).toBeGreaterThan(0)
    const compiled = new Set(await readdir(artifact('lib')))
    const declared = new Set(await readdir(artifact('lib/types')))
    for (const name of sources) {
      expect(compiled.has(`${name}.js`)).toBe(true)
      expect(declared.has(`${name}.d.ts`)).toBe(true)
    }
  })

  it('serves the nexus stage shell whose hashed bundle exists with no orphans', async () => {
    // The nexus subpackage ships as a committed dist tree (PR #18 hold, PR #25
    // transport). This guard keeps it honest: the shell's module reference
    // must resolve on disk, and every hashed bundle in assets/ must be the
    // one the current shell references - a half-rebuilt tree leaves stale
    // doubles that silently serve old code.
    const shell = await readFile(artifact('assets/nexusDist/index.html'), 'utf8')
    const referenced = [...shell.matchAll(/assets\/(index-[\w-]+\.js)/g)].map(m => m[1] as string)
    expect(referenced.length).toBeGreaterThan(0)
    const present = (await readdir(artifact('assets/nexusDist/assets')))
      .filter(name => name.endsWith('.js'))
    for (const name of referenced) expect(present, `missing ${name}`).toContain(name)
    expect(present.slice().sort()).toEqual(referenced.slice().sort())
  })
})
