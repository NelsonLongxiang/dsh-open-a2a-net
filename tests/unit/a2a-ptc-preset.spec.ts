/** The general PTC collaboration preset is a package asset, not a deployment-specific superagent role. */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyGeneralPtc, inject as generalPtcInject, name as generalPtcName } from '../../src/presets/ptc.ts'
import { readFileSync, mkdirSync, cpSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from '../temp-dirs'
import { createRequire } from 'node:module'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { A2A_PTC_ID, a2aPtcPrompt, a2aPlanModePrompt, renderPresetPatch, presetPrompt, PRESET_PROMPT_PARTS } from '../../scripts/build-agent-presets.mjs'

const loaderRequire = createRequire(import.meta.resolve('@deepseek-ai/cordis-plugin-loader'))
const { load } = loaderRequire('js-yaml')
const { entryListSchema, applyEntryPatches } = loaderRequire('@deepseek-ai/cordis-plugin-include')
const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
const roleTemplate = readFileSync(new URL('../../src/superagent/presets.patch.yml', import.meta.url), 'utf8')
const template = readFileSync(new URL('../../src/presets/a2a-ptc.patch.yml', import.meta.url), 'utf8')
interface Entry { id?: string; name: string; disabled?: boolean | { __jsExpr: string }; group?: boolean; config?: any } // Cordis owns each plugin's schema.
const parsed = (text: string): Entry[] => applyEntryPatches([], load(text, { schema: entryListSchema }), (warning: string) => { throw Error(warning) })
const declarations = parsed(patch).filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
const declaration = declarations.find(row => row.config.id === A2A_PTC_ID)!
const plugins: Entry[] = declaration.config.plugins
const persona = plugins.find(row => row.id === 'persona')!.config
const all = (entries: Entry[]): Entry[] => entries.flatMap(row => [row, ...(row.group ? all(row.config) : [])])

it('ships the sixth preset as a general preset with its own stable id and display name', () => {
  expect(declarations.map(row => row.config.id)).toEqual(['superagent-router', 'superagent-member', 'superagent-member-work', 'superagent-observer', 'superagent-builder', 'personal-assistant', 'a2a-net-ptc'])
  expect(declaration.id).toBe('preset-a2a-net-ptc')
  expect(declaration.config.name).toBe('A2A 协作（PTC）')
  expect(A2A_PTC_ID).toBe('a2a-net-ptc')
  expect(declarations.some(row => row.config.id === 'a2a-ptc' || row.id === 'preset-a2a-ptc')).toBe(false)
  expect(declarations.some(row => row.config.id === 'ptc-no-delegation')).toBe(false)
  expect(patch).toBe(renderPresetPatch())
  expect(persona.prefix).toBe(a2aPtcPrompt())
  expect(persona.suffix ?? '').toBe('')
  expect(persona.complete).not.toBe(true)
})

it('selects the supported PTC executor and omits the entire local delegation capability group', () => {
  const entries = all(plugins), names = entries.map(row => row.name)
  expect(names.filter(name => name === '@nelsonlongxiang/dsh-open-a2a-net/general-ptc')).toHaveLength(1)
  expect(names).not.toContain('@deepseek-ai/dsh-tool-executor-native')
  expect(names).not.toContain('@deepseek-ai/dsh-agent-tool-presentation')
  expect(names.join('\n')).not.toMatch(/subagent|workflow|ralph/)
  expect(entries.some(row => row.id === 'delegation')).toBe(false)
  expect(names).not.toContain('@deepseek-ai/dsh-mcp-client')
  expect(names).not.toContain('@deepseek-ai/dsh-tool-office')
  expect(names).not.toContain('@nelsonlongxiang/dsh-open-a2a-net')
  const planning = plugins.find(row => row.id === 'planning')!
  expect(planning).toMatchObject({ group: true, isolate: { planMode: true } })
  expect(planning.config[0].config.section).toBe(a2aPlanModePrompt())
  expect(a2aPlanModePrompt()).toContain('exit_plan_mode')
  expect(a2aPlanModePrompt()).toContain('send work to another agent')
  expect(a2aPlanModePrompt()).not.toContain('another engineer')
  expect(a2aPlanModePrompt()).toMatchSnapshot('general plan mode')
  expect(plugins.find(row => row.id === 'compaction')).toMatchObject({ group: true, isolate: { compaction: true, toolResultPruner: true } })
  for (const id of ['tool-bash', 'tool-pwsh']) expect(plugins.find(row => row.id === id)?.disabled).toHaveProperty('__jsExpr')
})

describe('general PTC entry fail-closed lifecycle', () => {
  function host(options: { oldTools?: boolean; setExecutor?: ReturnType<typeof vi.fn>; setRoot?: ReturnType<typeof vi.fn>; imported?: () => Promise<unknown>; compatible?: boolean } = {}) {
    const ctx = new Context()
    const setExecutor = options.oldTools || options.setRoot !== undefined ? undefined : options.setExecutor ?? vi.fn(() => vi.fn())
    ctx.provide('tools', { setExecutor, setRoot: options.setRoot } as never)
    ctx.provide('systemPrompt', {} as never)
    const mounted = vi.fn(), removed = vi.fn(), importer = vi.fn(options.imported ?? (async () => ({ apply(child: Context) { mounted(); child.effect(() => () => { removed() }) } })))
    ctx.baseUrl = import.meta.url
    ctx.provide('loader', { import: importer, ctx } as never)
    ctx.logger.warn = vi.fn()
    const load = () => ctx.plugin({ name: generalPtcName, inject: generalPtcInject, apply: applyGeneralPtc })
    const provide = async () => {
      if (!options.compatible) return
      const fiber = ctx.plugin((child: Context) => { child.provide('ptcRuntime', {
        language: 'typescript', programFormat: 'function-body', retainsState: false,
        release() {}, resolve() {}, run() {},
      } as never) })
      await fiber
      return fiber
    }
    return { ctx, setExecutor, mounted, removed, importer, load, provide }
  }

  it('rejects explicitly when the scoped executor API is missing', async () => {
    const h = host({ oldTools: true })
    try {
      await expect(h.load()).rejects.toThrow('a2a-net-ptc requires the scoped tool executor API')
      expect(h.importer).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })

  it('installs the blocker and immediately releases its selection before delegating activation', async () => {
    const release = vi.fn(), setExecutor = vi.fn(() => release)
    const h = host({ setExecutor })
    try {
      await h.load()
      expect(setExecutor).toHaveBeenCalledTimes(1)
      expect(release).toHaveBeenCalledTimes(1)
      const [blocker] = setExecutor.mock.calls[0] as [{ describe(): never; execute(): Promise<never> }]
      expect(() => blocker.describe()).toThrow('compatible PTC executor/runtime unavailable; native fallback is disabled')
      await expect(blocker.execute()).rejects.toThrow('compatible PTC executor/runtime unavailable; native fallback is disabled')
      expect(release.mock.invocationCallOrder[0]).toBeLessThan(h.importer.mock.invocationCallOrder[0]!)
      expect(h.importer.mock.calls.map(call => call[0])).toEqual(['@deepseek-ai/dsh-tool-executor-ptc'])
      expect(h.mounted).not.toHaveBeenCalled()
    } finally { await h.ctx.fiber.dispose() }
  })

  it.each(['ready', 'late'])('masks inherited native roots and selects the rc.3 registry for a %s runtime', async timing => {
    const release = vi.fn(), setRoot = vi.fn(() => release)
    const h = host({ setRoot, compatible: true })
    try {
      if (timing === 'ready') await h.provide()
      await h.load()
      expect(setRoot).toHaveBeenCalledTimes(1)
      const [blocker] = setRoot.mock.calls[0] as unknown as [{ get(): undefined; getAll(): unknown[] }]
      expect(blocker.getAll()).toEqual([])
      expect(blocker.get()).toBeUndefined()
      expect(release).toHaveBeenCalledTimes(1)
      expect(release.mock.invocationCallOrder[0]).toBeLessThan(h.importer.mock.invocationCallOrder[0]!)
      expect(h.importer).toHaveBeenCalledExactlyOnceWith('@deepseek-ai/dsh-tool-registry-ptc')
      if (timing === 'late') { expect(h.mounted).not.toHaveBeenCalled(); await h.provide() }
      await vi.waitFor(() => expect(h.mounted).toHaveBeenCalledTimes(1))
    } finally { await h.ctx.fiber.dispose() }
  })

  it.each(['ready', 'late'] as const)('keeps activation for a compatible %s runtime', async timing => {
    const h = host({ compatible: true })
    try {
      if (timing === 'ready') await h.provide()
      await h.load()
      if (timing === 'late') await h.provide()
      await vi.waitFor(() => expect(h.mounted).toHaveBeenCalledTimes(1))
      expect(h.setExecutor).toHaveBeenCalledTimes(1)
    } finally { await h.ctx.fiber.dispose() }
  })

  it.each(['absent', 'incompatible', 'denied'] as const)('keeps the blocking selection when activation is %s', async mode => {
    const h = host(mode === 'absent' ? { imported: async () => { throw Object.assign(new Error("Cannot find package '@deepseek-ai/dsh-tool-executor-ptc' imported from fixture"), { code: 'ERR_MODULE_NOT_FOUND' }) } } : {})
    try {
      if (mode === 'denied') {
        h.ctx.provide('profileContext', { dir: 'test-only-profile' } as never)
        h.importer.mockImplementation(async id => id === '@deepseek-ai/dsh-app-boot' ? { prepareProfileEntries: () => [{ disabled: true }] } : {})
      }
      if (mode === 'incompatible') {
        const fiber = h.ctx.plugin((child: Context) => { child.provide('ptcRuntime', { language: 'typescript', resolve() {}, run() {} } as never) })
        await fiber
      }
      await h.load()
      expect(h.setExecutor).toHaveBeenCalledTimes(1)
      expect(h.mounted).not.toHaveBeenCalled()
      if (mode !== 'denied') expect(h.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining(mode === 'absent' ? 'no split PTC executor' : 'incompatible PTC runtime'))
    } finally { await h.ctx.fiber.dispose() }
  })
})

it('does not import a deployment identity, filesystem redline, business role or implicit authorization', () => {
  expect(persona.prefix).not.toMatch(/龙翔|jf-tech|[CD]:\\|six criteria|六判据|SOUL|role-declare|a coding agent|superagent_/)
  expect(persona.prefix).toContain('research, analysis, operations, content, business workflows or software development')
  expect(persona.prefix).toContain('Do not start local subagents')
  expect(persona.prefix).toContain('A preset does not join a session')
  expect(persona.prefix).toContain('silence or elapsed time into permission')
  expect(persona.prefix).toContain('without assuming a particular MCP service')
})

it('keeps discovery, bounded dispatch, idempotency, reconciliation and evidence in the reusable procedure', () => {
  for (const word of ['a2a-network', 'a2a_whoami', 'a2a_teams', 'a2a_probe', 'async', 'task_id', 'context_id', 'a2a_tasks', 'a2a_status', 'a2a_task_read', '[A2A receipt] task', 'file channel']) expect(persona.prefix).toContain(word)
  expect(persona.prefix).toContain('not interchangeable completion signals')
  expect(persona.prefix).toContain('do not also send a duplicate receipt')
  expect(persona.prefix).toContain('A terminal receipt needs no receipt in return')
  expect(persona.prefix).toContain('Use branches, commits or pull requests only when relevant')
})

it('refuses missing, duplicate or unknown PTC markers before generating output', () => {
  const marker = '                @a2a-prompt(a2a-net-ptc)\n'
  expect(() => renderPresetPatch(roleTemplate, template.replace(marker, ''))).toThrow(/Expected one A2A prompt marker: a2a-net-ptc/)
  expect(() => renderPresetPatch(roleTemplate, template.replace(marker, marker + marker))).toThrow(/Expected one A2A prompt marker: a2a-net-ptc/)
  expect(() => renderPresetPatch(roleTemplate, template + '# @a2a-prompt(unknown)\n')).toThrow(/Unknown A2A prompt marker/)
  expect(() => renderPresetPatch(roleTemplate, template.replace('                    @a2a-prompt(a2a-plan-mode)\n', ''))).toThrow(/Expected one A2A prompt marker: a2a-plan-mode/)
})

it('adds no changes to any existing superagent declaration', () => {
  // Parse a baseline from the role template, not from the generator under test.
  const aliasMarker = '          @a2a-member-work-plugins\n'
  const emptyPlugins = '          []\n'
  expect(roleTemplate.split(aliasMarker)).toHaveLength(2)
  const baseline = parsed(roleTemplate.replace(aliasMarker, emptyPlugins)).filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
  const member = baseline.find(row => row.config.id === 'superagent-member')!
  const memberWork = baseline.find(row => row.config.id === 'superagent-member-work')!
  expect(memberWork.config.plugins).toEqual([])
  memberWork.config.plugins = structuredClone(member.config.plugins)
  for (const row of baseline) {
    const role = row.config.id.replace('superagent-', '')
    if (Object.hasOwn(PRESET_PROMPT_PARTS, role)) row.config.plugins.find((entry: Entry) => entry.id === 'persona').config.prefix = presetPrompt(role)
  }
  const existing = declarations.filter(row => row.config.id !== A2A_PTC_ID)
  expect(existing).toEqual(baseline)
})

it('the generation CLI rejects stale output without rewriting it and writes the complete bundle', () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-preset-cli-'))
  mkdirSync(join(home, 'scripts'), { recursive: true })
  mkdirSync(join(home, 'src/superagent'), { recursive: true })
  cpSync(new URL('../../scripts/build-agent-presets.mjs', import.meta.url), join(home, 'scripts/build-agent-presets.mjs'))
  cpSync(new URL('../../src/superagent/prompts', import.meta.url), join(home, 'src/superagent/prompts'), { recursive: true })
  cpSync(new URL('../../src/presets', import.meta.url), join(home, 'src/presets'), { recursive: true })
  writeFileSync(join(home, 'src/superagent/presets.patch.yml'), roleTemplate)
  const output = join(home, 'cordis.patch.yml')
  writeFileSync(output, 'stale patch\n')
  const run = (mode: string) => spawnSync(process.execPath, [join(home, 'scripts/build-agent-presets.mjs'), mode], { encoding: 'utf8' })
  expect(run('--check').status).toBe(1)
  expect(readFileSync(output, 'utf8')).toBe('stale patch\n')
  expect(run('--write').status).toBe(0)
  expect(readFileSync(output, 'utf8')).toBe(patch)
  expect(run('--check').status).toBe(0)
})

describe('general A2A PTC model-facing persona', () => {
  it('renders the prompt variable and pins the published collaboration procedure', () => {
    const rendered = renderPrompt({ sections: [{ name: 'a2a:ptc-persona', text: persona.prefix }], contexts: [], tools: [], variables: { model: 'test-model' } })
    expect(rendered).not.toContain('{{')
    expect(rendered).toContain('test-model')
    expect(rendered).toMatchSnapshot()
  })
})
