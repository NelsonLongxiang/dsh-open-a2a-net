// @vitest-environment node
/**
 * #1442: Read-only detection of version drift at the running `@deepseek-ai/dsh` host's own launch
 * location on disk, preventing silent `bootstrap protocol mismatch` failures across `run_code`
 * without false-alarming when another version happens to be installed elsewhere on the machine.
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  HOST_PACKAGE,
  captureRunningHost,
  checkHostPackageDrift,
  hostPackageDriftDetail,
  hostReinstallCommand,
  type HostPackageDriftReading,
} from '../../src/superagent/host/host-package-drift.ts'
import { NodeOps } from '../../src/superagent/host/node-ops.ts'
import { HealthReminders, problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { healthLine } from '../../src/client/TeamHealthBanner.tsx'
import { en, zh, type A2aNetKey } from '../../src/client/locales.ts'

function writePkg(dir: string, name: string, version: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }), 'utf8')
  return dir
}

function makeTranslator(dict: Record<A2aNetKey, string>) {
  return (key: A2aNetKey, params?: Record<string, string>) => {
    let text = dict[key] ?? key
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, v)
    return text
  }
}

describe('#1442 host-package-drift read-only detection', () => {
  it('returns ok when another version exists elsewhere on PATH, NPM_CONFIG_PREFIX, or PNPM_HOME', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-elsewhere-'))
    const runningDir = writePkg(join(base, 'running', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.3.0-rc.5')
    mkdirSync(join(runningDir, 'lib'), { recursive: true })
    const entry = join(runningDir, 'lib', 'bin.js')
    writeFileSync(entry, '// running\n', 'utf8')

    // Put an older global installation in NPM_CONFIG_PREFIX, PNPM_HOME, and PATH.
    const npmPrefix = join(base, 'other-npm')
    const otherNpmPkg = writePkg(join(npmPrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.2.2-rc.5')
    mkdirSync(join(otherNpmPkg, 'lib'), { recursive: true })
    writeFileSync(join(otherNpmPkg, 'lib', 'bin.js'), '// old\n', 'utf8')
    const pathBinDir = join(base, 'other-bin')
    mkdirSync(pathBinDir, { recursive: true })
    symlinkSync(join(otherNpmPkg, 'lib', 'bin.js'), join(pathBinDir, 'dsh'))
    const pnpmHome = join(base, 'other-pnpm')
    writePkg(join(pnpmHome, 'global', '5', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.2.2-rc.5')

    const snapshot = captureRunningHost({ argv1: entry })
    expect(snapshot?.version).toBe('0.3.0-rc.5')

    const prev = { PATH: process.env.PATH, NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX, PNPM_HOME: process.env.PNPM_HOME }
    try {
      process.env.PATH = pathBinDir
      process.env.NPM_CONFIG_PREFIX = npmPrefix
      process.env.PNPM_HOME = pnpmHome
      const reading = checkHostPackageDrift(snapshot)
      expect(reading).toMatchObject({
        ok: true,
        status: 'ok',
        drift: false,
        package: HOST_PACKAGE,
        runningVersion: '0.3.0-rc.5',
        diskVersion: '0.3.0-rc.5',
      })
      expect(reading.reinstallCommand).toBeUndefined()
    } finally {
      if (prev.PATH === undefined) delete process.env.PATH; else process.env.PATH = prev.PATH
      if (prev.NPM_CONFIG_PREFIX === undefined) delete process.env.NPM_CONFIG_PREFIX; else process.env.NPM_CONFIG_PREFIX = prev.NPM_CONFIG_PREFIX
      if (prev.PNPM_HOME === undefined) delete process.env.PNPM_HOME; else process.env.PNPM_HOME = prev.PNPM_HOME
    }
  })

  it('detects in-place overwrite at the running host root and clears once disk aligns back (strictly read-only)', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-npm-'))
    const pkgDir = writePkg(join(base, 'lib', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.2.2-rc.5')
    const binFile = join(pkgDir, 'lib', 'bin.js')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(binFile, '// entry\n', 'utf8')

    const snapshot = captureRunningHost({ argv1: binFile })
    expect(snapshot).toMatchObject({ package: HOST_PACKAGE, version: '0.2.2-rc.5' })

    const aligned = checkHostPackageDrift(snapshot)
    expect(aligned).toMatchObject({
      ok: true,
      status: 'ok',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: '0.2.2-rc.5',
      diskVersion: '0.2.2-rc.5',
      packageManager: 'npm',
    })
    expect(aligned.reinstallCommand).toBeUndefined()

    // Simulate unpinned `npm install -g @deepseek-ai/dsh` overwriting the directory in place.
    const overwrittenJson = JSON.stringify({ name: HOST_PACKAGE, version: '0.3.0-rc.3' })
    writeFileSync(join(pkgDir, 'package.json'), overwrittenJson, 'utf8')

    const drifted = checkHostPackageDrift(snapshot)
    expect(drifted).toMatchObject({
      ok: false,
      status: 'mismatch',
      drift: true,
      package: HOST_PACKAGE,
      runningVersion: '0.2.2-rc.5',
      diskVersion: '0.3.0-rc.3',
      packageManager: 'npm',
      reinstallCommand: 'npm install -g @deepseek-ai/dsh@0.2.2-rc.5',
    })
    // Strictly read-only: disk file was NOT modified.
    expect(readFileSync(join(pkgDir, 'package.json'), 'utf8')).toBe(overwrittenJson)
    // Even without entryPath, in-place overwrite at running.root alone is detected.
    expect(checkHostPackageDrift({ package: HOST_PACKAGE, version: '0.2.2-rc.5', root: pkgDir })).toMatchObject({
      ok: false, status: 'mismatch', drift: true, diskVersion: '0.3.0-rc.3',
    })

    // Operator manually reinstalls pinned version -> drift clears automatically.
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: HOST_PACKAGE, version: '0.2.2-rc.5' }), 'utf8')
    expect(checkHostPackageDrift(snapshot)).toMatchObject({ ok: true, status: 'ok', drift: false })
  })

  it('detects entrypoint symlink retargeting to another version and recommends pnpm add -g', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-pnpm-'))
    const pnpmHome = join(base, 'pnpm')
    const storeOld = writePkg(join(pnpmHome, 'global', '5', '.pnpm', '@deepseek-ai+dsh@0.2.2-rc.5', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.2.2-rc.5')
    mkdirSync(join(storeOld, 'lib'), { recursive: true })
    writeFileSync(join(storeOld, 'lib', 'bin.js'), '// old\n', 'utf8')
    const storeNew = writePkg(join(pnpmHome, 'global', '5', '.pnpm', '@deepseek-ai+dsh@0.3.0-rc.3', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.3.0-rc.3')
    mkdirSync(join(storeNew, 'lib'), { recursive: true })
    writeFileSync(join(storeNew, 'lib', 'bin.js'), '// new\n', 'utf8')

    const globalScope = join(pnpmHome, 'global', '5', 'node_modules', '@deepseek-ai')
    mkdirSync(globalScope, { recursive: true })
    const linkPkg = join(globalScope, 'dsh')
    symlinkSync(storeOld, linkPkg)
    const entryBin = join(pnpmHome, 'dsh')
    symlinkSync(join(linkPkg, 'lib', 'bin.js'), entryBin)

    const snapshot = captureRunningHost({ argv1: entryBin })
    expect(snapshot?.version).toBe('0.2.2-rc.5')

    // Repoint global symlink as `pnpm add -g @deepseek-ai/dsh` does.
    rmSync(linkPkg, { force: true })
    symlinkSync(storeNew, linkPkg)

    const reading = checkHostPackageDrift(snapshot)
    expect(reading).toMatchObject({
      ok: false,
      status: 'mismatch',
      drift: true,
      runningVersion: '0.2.2-rc.5',
      diskVersion: '0.3.0-rc.3',
      packageManager: 'pnpm',
      reinstallCommand: 'pnpm add -g @deepseek-ai/dsh@0.2.2-rc.5',
    })
  })

  it('compares a host that the desktop program brings along with that very copy', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-desktop-'))
    const desktopRoot = writePkg(join(base, 'runtime', 'node_modules', '@deepseek-ai', 'dsh-desktop-host'), '@deepseek-ai/dsh-desktop-host', '0.2.2-rc.5')
    const own = writePkg(join(base, 'runtime', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.2.2-rc.5')
    mkdirSync(join(desktopRoot, 'lib'), { recursive: true })
    const entry = join(desktopRoot, 'lib', 'index.js')
    writeFileSync(entry, '// desktop\n', 'utf8')

    const snapshot = captureRunningHost({ argv1: entry })
    expect(checkHostPackageDrift(snapshot)).toMatchObject({ ok: true, runningVersion: '0.2.2-rc.5', diskVersion: '0.2.2-rc.5' })
    writePkg(own, HOST_PACKAGE, '0.3.0-rc.3')
    expect(checkHostPackageDrift(snapshot)).toMatchObject({ ok: false, status: 'mismatch', diskVersion: '0.3.0-rc.3' })
  })

  it('returns unavailable when the running host root is no longer readable on disk', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-gone-'))
    const pkgDir = writePkg(join(base, 'lib', 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.3.0-rc.5')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    const binFile = join(pkgDir, 'lib', 'bin.js')
    writeFileSync(binFile, '// entry\n', 'utf8')

    const snapshot = captureRunningHost({ argv1: binFile })
    expect(snapshot?.version).toBe('0.3.0-rc.5')

    rmSync(pkgDir, { recursive: true, force: true })
    expect(checkHostPackageDrift(snapshot)).toEqual({
      ok: true,
      status: 'unavailable',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: '0.3.0-rc.5',
      diskVersion: null,
    })
  })

  it('never false-alarms for unrelated scripts (e.g. vitest in a repo containing @deepseek-ai/dsh)', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-unrelated-'))
    writePkg(base, 'unrelated-repo', '1.0.0')
    writePkg(join(base, 'node_modules', '@deepseek-ai', 'dsh'), HOST_PACKAGE, '0.3.0-rc.3')
    const vitestDir = writePkg(join(base, 'node_modules', 'vitest'), 'vitest', '4.0.0')
    const vitestBin = join(vitestDir, 'vitest.mjs')
    writeFileSync(vitestBin, '// test runner\n', 'utf8')

    expect(captureRunningHost({ argv1: vitestBin })).toBeUndefined()
    expect(checkHostPackageDrift(undefined)).toEqual({
      ok: true,
      status: 'unavailable',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: null,
      diskVersion: null,
    })
  })

  it('refuses shell metacharacters in reinstallCommand while still reporting mismatch', () => {
    expect(hostReinstallCommand('0.2.2-rc.5', 'npm')).toBe('npm install -g @deepseek-ai/dsh@0.2.2-rc.5')
    expect(hostReinstallCommand('0.2.2-rc.5', 'pnpm')).toBe('pnpm add -g @deepseek-ai/dsh@0.2.2-rc.5')
    expect(hostReinstallCommand('0.2.2; rm -rf /', 'npm')).toBeUndefined()
    expect(hostReinstallCommand('../evil', 'npm')).toBeUndefined()
  })

  it('exposes hostPackage on NodeOps.status()', () => {
    const base = mkdtempSync(join(tmpdir(), 'host-drift-nodeops-'))
    const pluginRoot = writePkg(join(base, 'profile', 'node_modules', '@nelsonlongxiang', 'dsh-open-a2a-net'), '@nelsonlongxiang/dsh-open-a2a-net', '0.8.10')
    const reading: HostPackageDriftReading = {
      ok: false,
      status: 'mismatch',
      drift: true,
      package: HOST_PACKAGE,
      runningVersion: '0.2.2-rc.5',
      diskVersion: '0.3.0-rc.3',
      diskPath: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
      packageManager: 'npm',
      reinstallCommand: 'npm install -g @deepseek-ai/dsh@0.2.2-rc.5',
    }
    const ops = new NodeOps({ root: pluginRoot, dir: join(base, 'node-ops'), hostPackageDrift: () => reading })
    expect(ops.status().hostPackage).toEqual(reading)
  })

  it('surfaces host-package-version-mismatch in SuperagentHost.health(), HealthReminders, and TeamHealthBanner, then clears on recovery', () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-drift-health-'))
    let reading: HostPackageDriftReading = {
      ok: false,
      status: 'mismatch',
      drift: true,
      package: HOST_PACKAGE,
      runningVersion: '0.2.2-rc.5',
      diskVersion: '0.3.0-rc.3',
      diskPath: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
      packageManager: 'npm',
      reinstallCommand: 'npm install -g @deepseek-ai/dsh@0.2.2-rc.5',
    }
    const host = new SuperagentHost({
      home: dir,
      canvasTeam: (name: string) => name === 'ops' ? { local: ['session-router00000001'], remote: [] } : undefined,
      deliverToSession: () => true,
      sessionLoaded: () => true,
      bootSettled: () => true,
      hostPackageDrift: () => reading,
      logger: { info() {}, warn() {} },
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'session-router00000001' }, () => true)).toMatchObject({ ok: true })

    const problems = host.health()
    const driftProblem = problems.find(p => p.code === 'host-package-version-mismatch')
    expect(driftProblem).toBeDefined()
    expect(driftProblem?.reason).toBe('0.2.2-rc.5->0.3.0-rc.3')
    expect(driftProblem?.detail).toBe(hostPackageDriftDetail(reading))
    expect(driftProblem?.detail).not.toContain('全局包')
    expect(driftProblem?.detail).toContain('0.2.2-rc.5')
    expect(driftProblem?.detail).toContain('0.3.0-rc.3')
    expect(driftProblem?.detail).toContain('npm install -g @deepseek-ai/dsh@0.2.2-rc.5')
    expect(host.state({ only: ['hostPackage'] }).hostPackage).toEqual(reading)

    // HealthReminders raises one card with both versions + reinstall command, and takes it back when resolved.
    const cards: Array<{ id: string; question: string; reason?: string }> = []
    const takenBack: string[] = []
    const reminders = new HealthReminders(
      (question, key) => {
        const id = `card-${String(cards.length + 1)}`
        cards.push({ id, question, reason: key })
        return id
      },
      id => {
        takenBack.push(id)
        const idx = cards.findIndex(c => c.id === id)
        if (idx >= 0) cards.splice(idx, 1)
      },
      () => cards,
      () => '2026-12-16T18:00:00Z',
    )
    const key = problemKey(driftProblem!)
    expect(key).toBe('host-package-version-mismatch:0.2.2-rc.5->0.3.0-rc.3')
    const text = problemText(driftProblem!)
    expect(text).not.toContain('全局')
    expect(text).toContain('0.2.2-rc.5')
    expect(text).toContain('0.3.0-rc.3')
    expect(text).toContain('npm install -g @deepseek-ai/dsh@0.2.2-rc.5')
    expect(text).toContain('bootstrap protocol mismatch')

    const now = Date.parse('2026-12-16T18:00:00Z')
    reminders.tick(problems, now)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.question).toContain('npm install -g @deepseek-ai/dsh@0.2.2-rc.5')

    // Unchanged repeat raises nothing more.
    reminders.tick(problems, now + 60_000)
    expect(cards).toHaveLength(1)

    // TeamHealthBanner formats both zh-CN and en-US with both versions + reinstall command.
    const zhLine = healthLine({ ...driftProblem!, team: 'ops' }, makeTranslator(zh) as never)
    const enLine = healthLine({ ...driftProblem!, team: 'ops' }, makeTranslator(en) as never)
    expect(zhLine).not.toContain('全局')
    expect(enLine).not.toMatch(/\bGlobal\b/i)
    for (const line of [zhLine, enLine]) {
      expect(line).toContain('@deepseek-ai/dsh')
      expect(line).toContain('0.2.2-rc.5')
      expect(line).toContain('0.3.0-rc.3')
      expect(line).toContain('npm install -g @deepseek-ai/dsh@0.2.2-rc.5')
    }

    // Realigned back to 0.2.2-rc.5 -> health clears and undecided card is taken back.
    reading = {
      ok: true,
      status: 'ok',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: '0.2.2-rc.5',
      diskVersion: '0.2.2-rc.5',
      diskPath: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
      packageManager: 'npm',
    }
    const after = host.health()
    expect(after.some(p => p.code === 'host-package-version-mismatch')).toBe(false)
    reminders.tick(after, now + 120_000)
    expect(takenBack).toEqual(['card-1'])
    expect(cards).toHaveLength(0)
  })
})
