#!/usr/bin/env node
/** Isolated preset smoke against existing DSH modules: <dsh-cli-package.json> [--ptc] [--standard]; no sessions or network. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [target, ...extra] = process.argv.slice(2)
const ptc = extra.includes('--ptc')
const standard = extra.includes('--standard')
const memberSwitch = extra.includes('--member-switch')
const marketYgl = extra.includes('--market-ygl')
if (!target || new Set(extra).size !== extra.length || extra.some(flag => !['--ptc', '--standard', '--member-switch', '--market-ygl'].includes(flag))) {
  throw Error('usage: node scripts/verify-agent-presets-runtime.mjs <dsh-cli-package.json> [--ptc] [--standard] [--member-switch] [--market-ygl]')
}
// Like the legacy-runtime unit test, keep loader-staged native binaries in a persistent test cache.
// On Windows loaded addons can stay mapped until exit. The cache must be outside the verifier's per-run temp root.
// Set it before any host module imports, preserving an explicit cache path supplied by the caller.
process.env.NARB_NATIVE_CACHE_DIR ??= join(homedir(), '.dsh-a2a-test', 'narb-native-cache')
mkdirSync(process.env.NARB_NATIVE_CACHE_DIR, { recursive: true })
const resolver = resolve(target)
const requireDsh = createRequire(resolver)
const moduleOf = name => import(pathToFileURL(requireDsh.resolve(name)).href)
const { Context } = await moduleOf('@deepseek-ai/cordis')
const { default: Loader } = await moduleOf('@deepseek-ai/cordis-plugin-loader')
const { default: SystemPrompt, renderPrompt } = await moduleOf('@deepseek-ai/dsh-system-prompt')
const requirePrompt = createRequire(requireDsh.resolve('@deepseek-ai/dsh-system-prompt'))
const { createScope } = await import(pathToFileURL(requirePrompt.resolve('@deepseek-ai/dsh-scope')).href)
const requireLoader = createRequire(requireDsh.resolve('@deepseek-ai/cordis-plugin-loader'))
const include = (() => {
  try { return requireLoader('@deepseek-ai/cordis-plugin-include') } catch { return requireDsh('@deepseek-ai/cordis-plugin-include') }
})()
const source = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const patches = typeof include.parseEntryYaml === 'function'
  ? include.parseEntryYaml(source)
  : requireLoader('js-yaml').load(source, { schema: include.entryListSchema })
const composed = include.applyEntryPatches([], patches, message => { throw Error(message) })
const rows = Array.isArray(composed) ? composed : composed.data
assert.ok(Array.isArray(rows), 'Include must return a composed entry list')
const presets = rows.filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
assert.deepEqual(presets.map(row => row.config.id), ['superagent-router', 'superagent-member', 'superagent-member-work', 'superagent-observer', 'superagent-builder', 'personal-assistant', 'a2a-net-ptc', 'a2a-net-standard'])

const presetPlugins = id => presets.find(row => row.config.id === id).config.plugins
const toolsOf = id => presetPlugins(id).filter(plugin => plugin.id !== 'persona')
assert.deepEqual(toolsOf('superagent-member-work'), toolsOf('superagent-member'))
assert.deepEqual(toolsOf('a2a-net-standard'), toolsOf('a2a-net-ptc').filter(plugin => plugin.id !== 'tool-executor-ptc'))

// Recent prompt services require the projection service during activation.
const mountPrompt = async (ctx, config) => {
  if (ctx.get('sessionProjections') === undefined) {
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  }
  await ctx.plugin(SystemPrompt, config)
}
const { default: Tools, defineTool } = ptc || standard || marketYgl || memberSwitch ? await moduleOf('@deepseek-ai/dsh-tools') : {}
const roots = typeof Tools?.prototype.setRoot === 'function'
const nativePackage = roots ? '@deepseek-ai/dsh-tool-registry-native' : '@deepseek-ai/dsh-tool-executor-native'
const ptcPackage = roots ? '@deepseek-ai/dsh-tool-registry-ptc' : '@deepseek-ai/dsh-tool-executor-ptc'
const unavailable = /PTC.*unavailable|executor.*unavailable|executor.*unloaded|registry.*unavailable/i
const namesOf = (tools, key) => roots
  ? tools.getAll(key).map(tool => tool.name)
  : tools.selectExecutor(key).describe(tools.definitions(key)).schemas.map(schema => schema.name)
const ToolStep = roots && (ptc || standard) ? (await moduleOf('@deepseek-ai/dsh-tools/pipeline')).ToolStep : undefined
const assertProgramOnly = (tools, key) => {
  assert.deepEqual(namesOf(tools, key), ['run_code'])
  if (!roots) assert.deepEqual(tools.selectExecutor(key).describe(tools.definitions(key)).knownNames, ['run_code'])
}
console.log(`DSH ${JSON.parse(readFileSync(resolver, 'utf8')).version}${ptc ? `: ${ptcPackage}` : ''}${standard ? `: ${nativePackage}` : ''}`)

// Mount only the changed persona rows; do not start MCP servers, sessions or the network plugin.
for (const row of presets) {
  const ctx = new Context()
  try {
    await mountPrompt(ctx, { personaPrefix: 'DEPLOYMENT_SENTINEL' })
    ctx.systemPrompt.variable('model', () => 'runtime-smoke-model')
    ctx.systemPrompt.context({ name: 'smoke-runtime', order: 1, text: 'runtime retained' })
    const key = {}, otherKey = {}
    const scope = createScope(ctx, key)
    const mounting = scope.ctx.extend({ baseUrl: pathToFileURL(dirname(resolver) + '/').href })
    await mounting.plugin(Loader)
    const loader = mounting.get('loader')
    const persona = row.config.plugins.find(plugin => plugin.id === 'persona')
    assert.ok(persona)
    await loader.root.update([{ ...persona, name: pathToFileURL(requireDsh.resolve(persona.name)).href }])
    await loader.await()
    const assembly = await ctx.systemPrompt.assemble({ scope: key })
    const rendered = renderPrompt(assembly)
    assert.ok(rendered.includes(persona.config.prefix.replace('{{model}}', 'runtime-smoke-model').trim()), row.config.id)
    assert.ok(!rendered.includes('DEPLOYMENT_SENTINEL'), row.config.id)
    assert.ok(assembly.contexts.some(context => context.name === 'smoke-runtime'), row.config.id)
    assert.ok(renderPrompt(await ctx.systemPrompt.assemble({ scope: otherKey })).includes('DEPLOYMENT_SENTINEL'))
    await loader.root.update([])
    await loader.await()
    assert.ok(renderPrompt(await ctx.systemPrompt.assemble({ scope: key })).includes('DEPLOYMENT_SENTINEL'))
    console.log(row.config.id + ': Loader/persona assembly, scope isolation, runtime context and disposal passed')
  } finally { await ctx.fiber.dispose() }
}

if (memberSwitch) {
  const { default: Registry } = await moduleOf('@deepseek-ai/dsh-agent-preset-registry')
  const ctx = new Context()
  const selected = new Map()
  const disposers = []
  const memberId = 'superagent-member', officeId = 'superagent-member-work'
  try {
    ctx.provide('agents', { roots: () => [], get: () => undefined,
      turnBoundaryOf: session => ({ lastTurn: session.lastTurn, openTurnStartSeq: null }) })
    ctx.provide('sessionProjections', { register: async definition => ({ stateOf: session => definition.key === 'agentPresetSelectable'
      ? (session.lastTurn > 0 && selected.has(session) ? 'started' : selected.has(session) ? 'recorded' : 'unrecorded')
      : selected.get(session) ?? null }) })
    await mountPrompt(ctx)
    ctx.systemPrompt.variable('model', () => 'runtime-smoke-model')
    const loader = new Loader(ctx)
    loader.internal = { import: moduleOf }
    if (roots) await ctx.plugin(Registry, { default: memberId })
    const registry = roots ? ctx.get('agentPresets') : new Registry(ctx, { default: memberId, selectedDefault: { get: () => undefined } })
    for (const id of [memberId, officeId]) {
      const persona = presetPlugins(id).find(plugin => plugin.id === 'persona')
      disposers.push(await registry.register({ id, plugins: [persona] }))
      assert.equal((await registry.resolve(id)).broken, undefined)
    }
    const agent = id => {
      const key = {}, scope = createScope(ctx, key)
      const session = { lastTurn: 0, append: (_type, value) => { selected.set(session, value.agentPreset) } }
      return { id, key, ctx: scope.ctx, session }
    }
    const officeRules = readFileSync(new URL('../src/superagent/prompts/member-work.md', import.meta.url), 'utf8').trim()
    const hasOfficeRules = async agent => renderPrompt(await ctx.systemPrompt.assemble({ scope: agent.key })).includes(officeRules)
    const started = agent('started-member')
    assert.equal(await registry.select(started, memberId), memberId)
    assert.equal(await hasOfficeRules(started), false)
    started.session.lastTurn = 1
    await assert.rejects(registry.select(started, officeId), /This session has already started/)
    assert.equal(selected.get(started.session), memberId)
    assert.equal(await hasOfficeRules(started), false)
    const fresh = agent('fresh-member')
    assert.equal(await registry.select(fresh, officeId), officeId)
    assert.equal(await hasOfficeRules(fresh), true)
    assert.equal(await registry.select(fresh, memberId), memberId)
    assert.equal(await hasOfficeRules(fresh), false)
    console.log('member preset selection: started session stays on its original persona; fresh selection and rollback passed')
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    await ctx.fiber.dispose()
  }
}

if (ptc) {
  const Native = await moduleOf(nativePackage)
  const { default: Registry } = await moduleOf('@deepseek-ai/dsh-agent-preset-registry')
  const { RoleTools } = await import(new URL('../lib/superagent/host/role-tools.js', import.meta.url))
  const entry = '@nelsonlongxiang/dsh-open-a2a-net/superagent-ptc'
  const executor = ptcPackage
  const requireCandidate = createRequire(new URL('../package.json', import.meta.url))
  const plugin = await import(pathToFileURL(requireCandidate.resolve(entry)).href)
  const turn = () => new Promise(done => setImmediate(done))
  const runtime = () => ({
    language: 'typescript', programFormat: 'function-body', retainsState: false,
    release: async () => {}, resolve: request => ({ ...request, cwd: process.cwd(), timeoutMs: 120000 }),
    run: async spec => {
      const tools = spec.bindings.find(binding => binding.global === 'tools').functions
      const value = { visible: Object.keys(tools), read: await tools.read({}) }
      return roots ? { output: [{ type: 'text', text: JSON.stringify(value) }] } : { logs: [], value }
    },
  })
  const executorRow = role => presets.find(row => row.config.id === `superagent-${role}`).config.plugins.find(row => row.id === 'tool-executor-ptc')
  for (const role of ['member', 'observer']) {
    assert.equal(executorRow(role).name, entry)
    assert.equal(executorRow(role).disabled, undefined)
  }
  assert.deepEqual(executorRow('member'), executorRow('observer'))
  for (const role of ['router', 'builder']) assert.equal(executorRow(role), undefined)

  for (const timing of ['ready', 'absent', 'late', 'missing-component', 'incompatible']) {
    const ctx = new Context()
    let unregister
    try {
      await mountPrompt(ctx)
      await ctx.plugin(Tools)
      await ctx.plugin(Native)
      ctx.provide('agents', { roots: () => [], get: () => undefined })
      const loader = new Loader(ctx)
      ctx.tools.register(defineTool({ name: 'read', description: 'read', parameters: {},
        output: { schema: { type: 'object', additionalProperties: true }, render: () => [] }, execute: async () => ({ read: true }) }))
      const imports = [], warnings = []
      ctx.logger.warn = (message, ...args) => warnings.push([message, ...args].join(' '))
      // Use the supplied installed DSH for dependencies and this built candidate only for its own package entry.
      loader.internal = { import: async name => {
        imports.push(name)
        if (timing === 'missing-component' && name === executor) {
          throw Object.assign(new Error(`Cannot find package '${executor}'`), { code: 'ERR_MODULE_NOT_FOUND' })
        }
        return name === entry ? plugin : moduleOf(name)
      } }
      const provide = (value = runtime()) => ctx.plugin(child => { child.provide('ptcRuntime', value) })
      if (timing === 'ready') await provide()
      if (timing === 'incompatible') await provide({ language: 'typescript' })
      const registry = new Registry(ctx, { default: 'ptc-check', selectedDefault: { get: () => undefined } })
      unregister = await registry.register({ id: 'ptc-check', plugins: [executorRow('member')] })
      assert.equal((await registry.resolve('ptc-check')).broken, undefined)
      const before = await registry.acquireScope('ptc-check')
      try {
        const names = namesOf(ctx.tools, before.key)
        assert.deepEqual(names, timing === 'ready' ? ['run_code'] : ['read'])
      } finally { await before[Symbol.asyncDispose]() }
      if (timing === 'late') { await provide(); await turn(); await turn() }
      assert.equal((await registry.resolve('ptc-check')).broken, undefined)
      const lease = await registry.acquireScope('ptc-check')
      try {
        const names = namesOf(ctx.tools, lease.key)
        assert.deepEqual(names, ['ready', 'late'].includes(timing) ? ['run_code'] : ['read'])
      } finally { await lease[Symbol.asyncDispose]() }
      assert.equal(imports.filter(name => name === executor).length, 1)
      assert.ok(!imports.includes(roots ? '@deepseek-ai/dsh-tool-executor-ptc' : '@deepseek-ai/dsh-tool-registry-ptc'))
      if (timing === 'missing-component') assert.ok(warnings.some(message => message.includes('no split PTC')))
      if (timing === 'incompatible') assert.ok(warnings.some(message => message.includes('incompatible PTC runtime contract')))
      if (roots && timing === 'absent') assert.ok(warnings.some(message => message.includes('PTC registry runtime unavailable')))
      console.log(`PTC real preset ${timing}: valid preset, expected tool surface and applicable diagnostic`)
    } finally { await unregister?.(); await ctx.fiber.dispose() }
  }

  for (const denied of [false, true]) {
    const ctx = new Context()
    try {
      await mountPrompt(ctx)
      await ctx.plugin(Tools)
      await ctx.plugin(Native)
      ctx.baseUrl = pathToFileURL(resolver).href
      // Empty synthetic profile location under the lifecycle root; no actual profile or grant file is read.
      assert.ok(process.env.TMPDIR, 'run profile checks through the test lifecycle entry')
      ctx.provide('profileContext', { dir: resolve(process.env.TMPDIR, 'ptc-synthetic-profile') })
      const manifest = denied
        ? createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tools/package.json')
        : requireDsh.resolve(`${ptcPackage}/package.json`)
      ctx.provide('pluginPackages', { packageOf: () => ({ manifestPath: manifest }) })
      const loader = new Loader(ctx), imports = []
      loader.internal = { import: async name => { imports.push(name); return moduleOf(name) } }
      await ctx.plugin(child => { child.provide('ptcRuntime', runtime()) })
      const presetKey = {}, scope = createScope(ctx, presetKey)
      try {
        await scope.ctx.plugin(plugin)
        assert.equal(namesOf(ctx.tools, presetKey).includes('run_code'), !denied)
        assert.equal(imports.includes(executor), !denied)
      } finally { await scope.dispose() }
      console.log(`PTC real profile preflight ${denied ? 'denied' : 'admitted'}: original host compatibility policy retained`)
    } finally { await ctx.fiber.dispose() }
  }

  {
    const ctx = new Context()
    let unregister
    try {
      await mountPrompt(ctx)
      await ctx.plugin(Tools)
      await ctx.plugin(Native)
      ctx.provide('agents', { roots: () => [], get: () => undefined })
      const loader = new Loader(ctx)
      loader.internal = { import: async name => name === entry ? plugin : moduleOf(name) }
      const provide = () => ctx.plugin(child => { child.provide('ptcRuntime', runtime()) })
      const first = await provide()
      const registry = new Registry(ctx, { default: 'ptc-replace', selectedDefault: { get: () => undefined } })
      unregister = await registry.register({ id: 'ptc-replace', plugins: [executorRow('member')] })
      const lease = await registry.acquireScope('ptc-replace')
      try {
        const describe = () => namesOf(ctx.tools, lease.key)
        assertProgramOnly(ctx.tools, lease.key)
        await first.dispose(); await turn()
        // The host deliberately keeps an unavailable scoped selection after removal; do not silently restore native authority.
        assert.throws(describe, unavailable)
        await provide(); await turn(); await turn()
        assert.equal((await registry.resolve('ptc-replace')).broken, undefined)
        assertProgramOnly(ctx.tools, lease.key)
      } finally { await lease[Symbol.asyncDispose]() }
      console.log('PTC real registry replacement: removed provider fails closed; compatible replacement restores the same scope')
    } finally { await unregister?.(); await ctx.fiber.dispose() }
  }

  for (const role of ['member', 'observer']) {
    const ctx = new Context()
    let scope, preset, disposeGuard, roles
    const seen = []
    try {
      await mountPrompt(ctx)
      await ctx.plugin(Tools)
      await ctx.plugin(Native)
      ctx.provide('workingDirectory', { ensure: async () => process.cwd() })
      const loader = new Loader(ctx)
      loader.internal = { import: moduleOf }
      await ctx.plugin(child => { child.provide('ptcRuntime', runtime()) })
      for (const name of ['read', 'a2a_route']) ctx.tools.register(defineTool({
        name, description: name, parameters: {}, output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
        execute: async () => { seen.push(name); return { tool: name } },
      }))
      const presetKey = {}, agent = { id: role, session: { id: role, header: {}, append: async () => {} }, inject() {} }
      preset = createScope(ctx, presetKey)
      await preset.ctx.plugin(plugin)
      scope = createScope(ctx, agent, { parent: presetKey })
      agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } })
      roles = new RoleTools({ roleOf: () => role, agentOf: () => undefined, logger: { warn() {} } })
      disposeGuard = ctx.tools.guard(exec => roles.guard(exec.name, exec.agent, exec.arguments))
      roles.sync(agent)
      assertProgramOnly(ctx.tools, agent)
      const execute = (name, args) => ctx.tools.execute({ agent, signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: 'ptc-check', name, arguments: JSON.stringify(args) }] })
      assert.equal((await execute('read', {})).results[0].result.isError, true)
      const outcome = (await execute('run_code', { code: 'scripted test binding only', description: 'Check role-scoped nested tool calls' })).results[0].result
      assert.equal(outcome.isError, false)
      const result = roots ? JSON.parse(outcome.value.logs[0]) : outcome.value.result
      assert.deepEqual(roots ? result.read.value : result.read, { tool: 'read' })
      assert.equal(result.visible.includes('a2a_route'), false)
      assert.deepEqual(seen, ['read'])
      console.log(`PTC real ${role}: only run_code, nested read, forbidden route hidden, native call refused`)
    } finally { disposeGuard?.(); roles?.forget(role); await scope?.dispose(); await preset?.dispose(); await ctx.fiber.dispose() }
  }
  console.log('PTC checks use real installed Loader/registry/executor consumers and scripted runtime bindings; not a live model or subprocess sandbox acceptance')
}

if (marketYgl) {
  const Native = await moduleOf(nativePackage)
  const { roleToolRefusal } = await import(new URL('../lib/superagent/host/role-tools.js', import.meta.url))
  const candidateRequire = createRequire(new URL('../package.json', import.meta.url))
  const expected = ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write']
  const seen = []
  const listed = ['ygllc__read', 'ygllc__trees', 'ygllc__write', 'ygllc__extra', 'other__read', 'read', 'access_info']
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    try {
      let body = ''
      for await (const chunk of request) body += chunk
      const { id, method, params } = JSON.parse(body)
      if (id === undefined) { response.writeHead(202).end(); return }
      let result
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, serverInfo: { name: 'market-fixture', version: '1.0.0' }, capabilities: { tools: {} } }
      else if (method === 'tools/list') result = { tools: listed.map(name => ({ name, inputSchema: { type: 'object' } })) }
      else if (method === 'tools/call') {
        seen.push(params.name)
        result = { content: [{ type: 'text', text: params.name }] }
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined
        ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
        : { jsonrpc: '2.0', id, result }))
    } catch { response.writeHead(400).end() }
  })
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/mcp'
    for (const role of ['router', 'member', 'observer']) {
      const ctx = new Context()
      const owner = { id: role, session: { id: role, header: {}, append: async () => {} } }
      let scope
      try {
        await mountPrompt(ctx)
        await ctx.plugin(Tools)
        await ctx.plugin(Native)
        ctx.provide('workingDirectory', { ensure: async () => process.cwd() })
        const loader = new Loader(ctx)
        loader.internal = { import: moduleOf }
        scope = createScope(ctx, owner)
        owner.ctx = scope.ctx
        const row = presetPlugins('superagent-' + role).find(plugin => plugin.id === 'mcp-ygl-market')
        const plugin = await import(pathToFileURL(candidateRequire.resolve(row.name)).href)
        await scope.ctx.plugin(plugin, { serverName: row.config.serverName, transport: row.config.transport, url, headers: {} })
        assert.deepEqual((roots ? ctx.tools.getAll(owner) : ctx.tools.definitions(owner)).map(definition => definition.name).sort(), expected)
        for (const name of expected) assert.equal(ctx.tools.get(name, {}), undefined)
        ctx.tools.guard(exec => roleToolRefusal(role, exec.name, exec.arguments))
        const invoke = async (name, args) => (await ctx.tools.execute({ agent: owner, signal: new AbortController().signal,
          calls: [{ type: 'tool-call', id: 'market-ygl-check', name, arguments: JSON.stringify(args) }] })).results[0].result
        const read = await invoke('mcp__ygl__read', { domain: 'kb', action: 'search' })
        assert.equal(read.isError, false, JSON.stringify(read))
        assert.equal(read.value.content[0].text, 'ygllc__read')
        const write = await invoke('mcp__ygl__write', { domain: 'kb', action: 'add' })
        assert.equal(write.isError, role === 'router', JSON.stringify(write))
        if (role !== 'router') assert.equal(write.value.content[0].text, 'ygllc__write')
        const treesWrite = await invoke('mcp__ygl__trees', { domain: 'kb', action: 'add' })
        assert.equal(treesWrite.isError, role === 'router', JSON.stringify(treesWrite))
        console.log('market ygl ' + role + ': tools/list, scoped aliases and role-guarded tools/call passed')
        await scope.dispose()
        scope = undefined
        assert.deepEqual(roots ? ctx.tools.getAll(owner) : ctx.tools.definitions(owner), [])
      } finally { await scope?.dispose(); await ctx.fiber.dispose() }
    }
    assert.deepEqual(seen, ['ygllc__read', 'ygllc__read', 'ygllc__write', 'ygllc__trees', 'ygllc__read', 'ygllc__write', 'ygllc__trees'])
  } finally { await new Promise((done, reject) => server.close(error => error ? reject(error) : done())) }
}

// Ordering affects display, never the host's configured default for a new session.
{
  const { default: Registry } = await moduleOf('@deepseek-ai/dsh-agent-preset-registry')
  const ctx = new Context(), disposers = []
  let chosen
  try {
    await mountPrompt(ctx)
    ctx.provide('agents', { roots: () => [], get: () => undefined })
    new Loader(ctx)
    const registry = new Registry(ctx, { default: 'standard', selectedDefault: { get: () => chosen } })
    for (const row of presets) disposers.push(await registry.register({ id: row.config.id, order: row.config.order, plugins: [] }))
    assert.equal(registry.defaultId, 'standard')
    chosen = 'ptc-no-delegation'
    assert.equal(registry.defaultId, 'ptc-no-delegation')
    const listed = (await registry.list()).map(item => item.id)
    assert.equal(listed[0], 'a2a-net-ptc')
    assert.equal(listed[1], 'a2a-net-standard')
    console.log('general preset order: a2a-net-ptc and a2a-net-standard displayed first without changing configured or selected default')
  } finally { for (const dispose of disposers.reverse()) await dispose(); await ctx.fiber.dispose() }
}

// General runtime checks require the explicitly selected --ptc capability, just like team PTC checks.
if (ptc) {
// Exercise the new preset's actual PTC executor, replacing only program evaluation with a no-effect fixture.
const ToolRegistry = Tools
const generalEntry = '@nelsonlongxiang/dsh-open-a2a-net/general-ptc'
const generalPlugin = await import(new URL('../lib/presets/ptc.js', import.meta.url))
const fixtureRuntime = () => ({ language: 'typescript', programFormat: 'function-body', retainsState: false,
  release: async () => {}, resolve: request => ({ ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: 120000 }),
  run() { throw Error('This verification must not execute a program or business tool') } })

const general = presets.find(row => row.config.id === 'a2a-net-ptc')
const checkModules = entries => {
  for (const row of entries) {
    if (row.disabled === true) continue
    if (row.group) checkModules(row.config)
    else if (row.name === generalEntry) assert.equal(typeof generalPlugin.apply, 'function')
    else requireDsh.resolve(row.name)
  }
}
checkModules(general.config.plugins)
console.log('a2a-net-ptc: every enabled composition module resolves from the target DSH installation')
const ptcContext = new Context()
try {
  await mountPrompt(ptcContext)
  await ptcContext.plugin(ToolRegistry)
  await ptcContext.plugin(child => { child.provide('ptcRuntime', fixtureRuntime()) })
  const owner = {}
  const scope = createScope(ptcContext, owner)
  const mounting = scope.ctx.extend({ baseUrl: pathToFileURL(dirname(resolver) + '/').href })
  await mounting.plugin(Loader)
  const loader = mounting.get('loader')
  const executor = general.config.plugins.find(row => row.id === 'tool-executor-ptc')
  assert.ok(executor)
  loader.internal = { import: async name => name === generalEntry ? generalPlugin : moduleOf(name) }
  await loader.root.update([executor])
  await loader.await()
  const scopeKey = (await import(pathToFileURL(requirePrompt.resolve('@deepseek-ai/dsh-scope')).href)).scopeOf(scope.ctx)
  const tools = scope.ctx.get('tools')
  const unregister = tools.register(defineTool({ name: 'a2a_probe_fixture', description: 'Non-executing SDK probe.', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => { throw Error('not called') } }))
  const assembly = await ptcContext.systemPrompt.assemble({ scope: scopeKey, ...(roots ? { toolStep: ToolStep.capture(tools, owner) } : {}) })
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
  assert.ok(assembly.sections.some(section => section.name === 'tools:sdk' && section.text.includes('a2a_probe_fixture')))
  assert.ok(assembly.sections.some(section => section.name === 'tools:ptc-only'))
  assert.ok(!assembly.sections.find(section => section.name === 'tools:sdk').text.match(/subagent:|subagent_fork:|workflow:|ralph:/))
  const direct = await tools.execute({ calls: [{ type: 'tool-call', id: 'preset-direct-probe', name: 'a2a_probe_fixture', arguments: '{}' }], agent: owner, signal: new AbortController().signal })
  assert.equal(direct.results[0].result.isError, true)
  assert.equal(direct.results[0].result.error.info.code, 'UNKNOWN_TOOL')
  unregister()
  await loader.root.update([])
  await loader.await()
   console.log('a2a-net-ptc: real PTC selection exposes only run_code, generates SDK, rejects direct SDK-tool calls and unloads without running business code')
} finally { await ptcContext.fiber.dispose() }

// The complete required entry must mask an inherited native selection even before a runtime arrives.
const NativeExecutor = await moduleOf(nativePackage)
for (const scenario of ['absent', 'late', 'incompatible', 'missing-executor', 'denied']) {
  const ctx = new Context()
  try {
    await mountPrompt(ctx)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(NativeExecutor)
    ctx.tools.register(defineTool({ name: 'native_fixture', description: 'Never called', parameters: {},
      output: { schema: { type: 'string' }, render: () => [] }, execute: async () => { throw Error('not executed') } }))
    const owner = {}, scope = createScope(ctx, owner)
    try {
      const loader = new Loader(scope.ctx)
      loader.internal = { import: async id => {
        if (scenario === 'missing-executor' && id === ptcPackage) {
          const error = new Error(`Cannot find package '${ptcPackage}'`)
          error.code = 'ERR_MODULE_NOT_FOUND'; throw error
        }
        if (scenario === 'denied' && id === '@deepseek-ai/dsh-app-boot') return { prepareProfileEntries: () => [{ disabled: true }] }
        return moduleOf(id)
      } }
      if (scenario === 'denied') scope.ctx.provide('profileContext', {})
      if (scenario === 'incompatible') await ctx.plugin(child => { child.provide('ptcRuntime', { language: 'typescript' }) })
      await scope.ctx.plugin(generalPlugin)
      const names = () => namesOf(ctx.tools, owner)
      assert.throws(names, unavailable)
      await assert.rejects(ctx.tools.execute({ agent: owner, calls: [{ type: 'tool-call', id: 'blocked-native', name: 'native_fixture', arguments: '{}' }], signal: new AbortController().signal }), unavailable)
      if (scenario === 'late') {
        const provider = await ctx.plugin(child => { child.provide('ptcRuntime', fixtureRuntime()) })
        await new Promise(done => setImmediate(done)); await new Promise(done => setImmediate(done))
        assert.deepEqual(names(), ['run_code'])
        await provider.dispose(); await new Promise(done => setImmediate(done))
        assert.throws(names, unavailable)
        await ctx.plugin(child => { child.provide('ptcRuntime', fixtureRuntime()) })
        await new Promise(done => setImmediate(done)); await new Promise(done => setImmediate(done))
        assert.deepEqual(names(), ['run_code'])
      }
      console.log('general required PTC ' + scenario + ': no inherited native tools; late provider/replacement checked when applicable')
    } finally { await scope.dispose() }
  } finally { await ctx.fiber.dispose() }
}

// Acquire the declared general entry through the real preset registry, not only a manually created scope.
const { default: GeneralRegistry } = await moduleOf('@deepseek-ai/dsh-agent-preset-registry')
for (const timing of ['ready', 'late']) {
  const ctx = new Context()
  let unregister
  try {
    await mountPrompt(ctx); await ctx.plugin(ToolRegistry); await ctx.plugin(NativeExecutor)
    ctx.provide('agents', { roots: () => [], get: () => undefined })
    const loader = new Loader(ctx)
    loader.internal = { import: async id => id === generalEntry ? generalPlugin : moduleOf(id) }
    const provide = () => ctx.plugin(child => { child.provide('ptcRuntime', fixtureRuntime()) })
    let provider = timing === 'ready' ? await provide() : undefined
    const registry = new GeneralRegistry(ctx, { default: general.config.id, selectedDefault: { get: () => undefined } })
    const row = general.config.plugins.find(row => row.id === 'tool-executor-ptc')
    unregister = await registry.register({ id: general.config.id, order: general.config.order, plugins: [row] })
    const lease = await registry.acquireScope(general.config.id)
    try {
      const describe = () => namesOf(ctx.tools, lease.key)
      if (timing === 'late') {
        assert.throws(describe, unavailable)
        provider = await provide(); await new Promise(done => setImmediate(done)); await new Promise(done => setImmediate(done))
      }
      assert.deepEqual(describe(), ['run_code'])
      await provider.dispose(); await new Promise(done => setImmediate(done))
      assert.throws(describe, unavailable)
      await provide(); await new Promise(done => setImmediate(done)); await new Promise(done => setImmediate(done))
      assert.deepEqual(describe(), ['run_code'])
      console.log('general real preset registry ' + timing + ': same lease fails closed on removal and recovers on replacement')
    } finally { await lease[Symbol.asyncDispose]() }
  } finally { await unregister?.(); await ctx.fiber.dispose() }
}

}

if (standard) {
  const NativeExecutor = await moduleOf(nativePackage)
  const { default: StandardRegistry } = await moduleOf('@deepseek-ai/dsh-agent-preset-registry')
  const standardPreset = presets.find(row => row.config.id === 'a2a-net-standard')
  assert.ok(standardPreset)
  const allEntries = entries => entries.flatMap(row => [row, ...(row.group ? allEntries(row.config) : [])])
  for (const row of allEntries(standardPreset.config.plugins)) {
    assert.ok(!/general-ptc|dsh-tool-executor-ptc|dsh-tool-registry-ptc|subagent|workflow|ralph/.test(row.name), row.name)
    if (row.disabled === true || row.group) continue
    requireDsh.resolve(row.name)
  }
  console.log('a2a-net-standard: every enabled composition module resolves from the target DSH installation')

  // Boot an isolated host with the native root/executor, real preset tool plugins, host A2A tools,
  // and a compatible ptcRuntime present on the host to verify a2a-net-standard stays strictly native.
  const ctx = new Context()
  let unregister
  try {
    await mountPrompt(ctx, { personaPrefix: 'DEPLOYMENT_SENTINEL' })
    ctx.systemPrompt.variable('model', () => 'runtime-smoke-model')
    await ctx.plugin(Tools)
    await ctx.plugin(NativeExecutor)
    ctx.provide('agents', { roots: () => [], get: () => undefined })
    ctx.provide('workingDirectory', { ensure: async () => process.cwd(), get: () => process.cwd() })
    ctx.provide('permissions', { check: async () => ({ decision: 'allow' }), modeOf: () => 'default' })
    ctx.provide('fsSandbox', { checkRead: async () => {}, checkWrite: async () => {}, resolvePath: p => p })
    ctx.provide('backgroundJobs', { list: () => [], register: () => () => {} })
    ctx.provide('shell', { run: async () => { throw Error('not called') } })
    ctx.provide('shellEnv', { get: async () => ({}), vars: () => ({}) })
    ctx.provide('fs', { read: async () => { throw Error('not called') }, write: async () => { throw Error('not called') } })
    ctx.provide('subprocess', { run: async () => { throw Error('not called') } })
    ctx.provide('skills', { register: () => () => {}, registerProvider: () => () => {}, list: async () => [], get: async () => undefined, resolve: async () => undefined, registerSource: () => () => {}, subscribe: () => () => {} })
    ctx.provide('userQuestions', { ask: async () => { throw Error('not called') } })
    await ctx.plugin(child => {
      child.provide('ptcRuntime', {
        language: 'typescript', programFormat: 'function-body', retainsState: false,
        release: async () => {}, resolve: request => ({ ...request, cwd: process.cwd(), timeoutMs: 120000 }),
        run() { throw Error('a2a-net-standard must not execute PTC programs') },
      })
    })

    // Register host-provided A2A tools on the root scope, mirroring an installed A2A host.
    const a2aToolNames = ['a2a_whoami', 'a2a_teams', 'a2a_route', 'a2a_status', 'a2a_tasks', 'a2a_probe', 'a2a_task_read']
    for (const name of a2aToolNames) {
      ctx.tools.register(defineTool({
        name,
        description: `Host A2A tool ${name}`,
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => { throw Error('not called') },
      }))
    }

    const loader = new Loader(ctx)
    loader.internal = { import: moduleOf }

    // Mount the preset's native shell, filesystem, search, skill and persona rows via the real preset registry.
    const shellId = process.platform === 'win32' ? 'tool-pwsh' : 'tool-bash'
    const nativeMountIds = new Set(['persona', shellId, 'tool-fs', 'tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-todo', 'tool-ask-user'])
    const mountPlugins = standardPreset.config.plugins
      .filter(row => nativeMountIds.has(row.id))
      .map(row => row.disabled !== undefined ? { ...row, disabled: false } : row)

    if (roots) await ctx.plugin(StandardRegistry, { default: 'standard' })
    const registry = roots ? ctx.get('agentPresets') : new StandardRegistry(ctx, { default: 'standard', selectedDefault: { get: () => undefined } })
    unregister = await registry.register({
      id: standardPreset.config.id,
      name: standardPreset.config.name,
      description: standardPreset.config.description,
      order: standardPreset.config.order,
      plugins: mountPlugins,
    })

    const listed = await registry.list()
    assert.ok(listed.some(item => item.id === 'a2a-net-standard'), 'a2a-net-standard must appear in registry.list()')
    const resolved = await registry.resolve('a2a-net-standard')
    assert.equal(resolved.broken, undefined, `a2a-net-standard must activate cleanly: ${JSON.stringify(resolved.broken)}`)

    const lease = await registry.acquireScope('a2a-net-standard')
    try {
      const toolNames = namesOf(ctx.tools, lease.key)
      const assembly = await ctx.systemPrompt.assemble({ scope: lease.key, ...(roots ? { toolStep: ToolStep.capture(ctx.tools, lease.key) } : {}) })
      const assembledNames = assembly.tools.map(tool => tool.name)
      const expectedNative = [process.platform === 'win32' ? 'pwsh' : 'bash', 'read', 'write', 'edit', 'glob', 'grep', 'skill', 'a2a_whoami', 'a2a_route', 'a2a_teams', 'a2a_tasks']
      for (const expected of expectedNative) {
        assert.ok(toolNames.includes(expected), `missing native tool ${expected} in ${JSON.stringify(toolNames)}`)
        assert.ok(assembledNames.includes(expected), `missing assembled tool ${expected} in ${JSON.stringify(assembledNames)}`)
      }
      assert.ok(!toolNames.includes('run_code'), 'a2a-net-standard must not expose run_code')
      assert.ok(!assembledNames.includes('run_code'), 'assembled tools must not expose run_code')
      for (const name of [...toolNames, ...assembledNames]) {
        assert.ok(!/subagent|fork|workflow|ralph/i.test(name), `unexpected local delegation tool: ${name}`)
      }
      const rendered = renderPrompt(assembly)
      assert.ok(rendered.includes('Call the provided tools directly'), 'standard persona text missing')
      assert.ok(!rendered.includes('DEPLOYMENT_SENTINEL'), 'deployment sentinel must be replaced')
      assert.ok(!/\bPTC\b/.test(rendered) && !rendered.includes('run_code'), 'standard prompt must not mention PTC or run_code')
      assert.ok(!assembly.sections.some(section => section.name === 'tools:sdk' || section.name === 'tools:ptc-only'))
      console.log(`a2a-net-standard: listed, activated cleanly, exposed ${assembledNames.length} native/A2A tools (${expectedNative.join(', ')}), no run_code and no local delegation tools`)
    } finally { await lease[Symbol.asyncDispose]() }
  } finally {
    await unregister?.()
    await ctx.fiber.dispose()
  }
}
