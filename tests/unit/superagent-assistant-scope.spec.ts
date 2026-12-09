// @vitest-environment node
/** #931 R2b-a: the assistantScope setting — off by default, only what the manifest lets a team allow, stamped by the host. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { armAssistantScope, parseAssistantScope, restoreAssistantScope, ASSISTANT_API_WRITE_ROUTES, ASSISTANT_SCOPE_API_WRITES_MAX } from '../../src/superagent/host/assistant-scope.ts'
import { DEFAULT_SETTINGS, parseSettings, parseStoredSettings } from '../../src/superagent/host/policy.ts'
import { needsBrowserOwnerAlone, touchesRules } from '../../src/superagent/host/owner-proof.ts'
import { USER_COMMAND_SPECS } from '../../src/user-commands-manifest.ts'

const router = 'session-router', observer = 'session-observer', worker = 'session-member'
const T = '2026-12-09T10:00:00.000Z'
/** Write paths a test may name: none is registered yet, so the registry that is asked is the test's own. */
const REGISTERED = ['/__dsh_a2a/user/a', '/__dsh_a2a/user/b', ...Array.from({ length: ASSISTANT_SCOPE_API_WRITES_MAX }, (_, n) => `/__dsh_a2a/user/p${String(n)}`)]
const ok = (value: unknown) => { const out = parseAssistantScope(value, REGISTERED); if (typeof out === 'string') throw new Error(out); return out }

describe('parsing', () => {
  it('is off unless set, and null clears it', () => {
    expect(parseSettings({}, DEFAULT_SETTINGS)).toMatchObject({ ok: true })
    expect(parseSettings({}, DEFAULT_SETTINGS).ok && 'assistantScope' in (parseSettings({}, DEFAULT_SETTINGS) as { settings: object }).settings).toBe(false)
    expect(parseAssistantScope(null)).toBeUndefined()
    expect(ok({})).toEqual({ enabled: false, allow: [] })
  })

  it('keeps one order, so the same scope compares equal', () => {
    const a = ok({ enabled: true, allow: ['session read', 'teams', 'decide'] })
    const b = ok({ enabled: true, allow: ['decide', 'teams', 'session read'] })
    expect(a).toEqual(b)
    expect(a).toMatchObject({ allow: ['teams', 'decide', 'session read'] })
  })

  it('takes every command a team may ever allow, one at a time', () => {
    for (const spec of USER_COMMAND_SPECS.filter(item => item.category !== 'admin-forbidden')) expect(parseAssistantScope({ enabled: true, allow: [spec.command] }), spec.command).toMatchObject({ allow: [spec.command] })
  })

  it('refuses every forbidden command, and one the manifest does not know, naming it', () => {
    for (const spec of USER_COMMAND_SPECS.filter(item => item.category === 'admin-forbidden')) {
      expect(parseAssistantScope({ enabled: true, allow: ['teams', spec.command] }), spec.command).toEqual(expect.stringContaining(`"${spec.command}"`))
    }
    expect(parseAssistantScope({ allow: ['teams', 'brand new'] })).toEqual(expect.stringContaining('"brand new"'))
    expect(parseAssistantScope({ allow: ['saveSettings'] })).toEqual(expect.stringContaining('saveSettings'))
  })

  it('refuses a malformed scope', () => {
    for (const bad of ['yes', [], 7, { enabled: 'yes' }, { allow: 'teams' }, { allow: [1] }, { allow: ['teams', 'teams'] }, { allow: Array.from({ length: 80 }, () => 'teams') }, { surprise: 1 }]) {
      expect(typeof parseAssistantScope(bad), JSON.stringify(bad)).toBe('string')
    }
  })

  it('ignores a stamp in a request', () => {
    expect(ok({ enabled: true, allow: ['teams'], armedAt: '2020-01-01T00:00:00.000Z' })).not.toHaveProperty('armedAt')
    expect(parseSettings({ assistantScope: { enabled: true, allow: ['teams'], armedAt: 'forged' } }, DEFAULT_SETTINGS)).toMatchObject({ ok: true, settings: { assistantScope: { enabled: true, allow: ['teams'] } } })
  })

  it('takes write paths only with api, only in plain form, and only registered ones', () => {
    expect(ok({ enabled: true, allow: ['api'], apiWriteAllow: ['/__dsh_a2a/user/b', '/__dsh_a2a/user/a'] })).toMatchObject({ apiWriteAllow: ['/__dsh_a2a/user/a', '/__dsh_a2a/user/b'] })
    expect(ok({ enabled: true, allow: ['api'], apiWriteAllow: [] })).not.toHaveProperty('apiWriteAllow')
    expect(parseAssistantScope({ allow: ['teams'], apiWriteAllow: ['/__dsh_a2a/user/a'] }, REGISTERED)).toEqual(expect.stringContaining('needs api'))
    const faults = ['/__dsh_a2a/user/../canvas', '/__dsh_a2a/user/%2e%2e/x', '/__dsh_a2a/user//a', '/__dsh_a2a/user/a/', '/__dsh_a2a/user/./a', '/other/route', 'relative', '/__dsh_a2a/user/a?x=1', '/__dsh_a2a/user/a#f', '/__dsh_a2a/user/a b', '/__dsh_a2a/user/a\\b', `/__dsh_a2a/${'x'.repeat(200)}`, '/__dsh_a2a/', 7, null]
    for (const path of faults) expect(typeof parseAssistantScope({ allow: ['api'], apiWriteAllow: [path] }, REGISTERED), String(path)).toBe('string')
    expect(typeof parseAssistantScope({ allow: ['api'], apiWriteAllow: ['/__dsh_a2a/user/a', '/__dsh_a2a/user/a'] }, REGISTERED)).toBe('string')
    expect(typeof parseAssistantScope({ allow: ['api'], apiWriteAllow: Array.from({ length: ASSISTANT_SCOPE_API_WRITES_MAX + 1 }, (_, n) => `/__dsh_a2a/user/p${String(n)}`) }, [...REGISTERED, '/__dsh_a2a/user/p16'])).toBe('string')
    expect(ok({ allow: ['api'], apiWriteAllow: Array.from({ length: ASSISTANT_SCOPE_API_WRITES_MAX }, (_, n) => `/__dsh_a2a/user/p${String(n)}`) })).toMatchObject({ apiWriteAllow: expect.any(Array) })
    expect(typeof parseAssistantScope({ allow: ['api'], apiWriteAllow: 'x' }, REGISTERED)).toBe('string')
  })

  it('a path that is not on the registered list is refused, however plain it is', () => {
    for (const path of ['/__dsh_a2a/user/c', '/__dsh_a2a/user/a2', '/__dsh_a2a/state', '/__dsh_a2a/tasks/cancel', '/__dsh_a2a/user/session/prompt', '/__dsh_a2a/USER/A']) {
      expect(parseAssistantScope({ allow: ['api'], apiWriteAllow: [path] }, REGISTERED), path).toEqual(expect.stringContaining('not a route an assistant may be given'))
    }
  })

  it('no write path is registered yet, so none is accepted from a real setting', () => {
    expect(ASSISTANT_API_WRITE_ROUTES).toEqual([])
    for (const path of ['/__dsh_a2a/user/session/prompt', '/__dsh_a2a/user/a', '/__dsh_a2a/state']) expect(parseAssistantScope({ allow: ['api'], apiWriteAllow: [path] }), path).toEqual(expect.stringContaining('not a route'))
    expect(parseSettings({ assistantScope: { enabled: true, allow: ['api'], apiWriteAllow: ['/__dsh_a2a/user/a'] } }, DEFAULT_SETTINGS)).toMatchObject({ ok: false })
    expect(parseSettings({ assistantScope: { enabled: true, allow: ['api'] } }, DEFAULT_SETTINGS)).toMatchObject({ ok: true })
  })

  it('refuses the owner\'s own routes by prefix, in any case, even when they are on the registered list', () => {
    const routes = ['owner-delegates', 'owner-settings', 'node-ops', 'admin', 'canvas', 'fleet-canvas-op', 'superagent', 'superagent/deliverables', 'superagent/builder', 'superagent/decisions', 'superagent/staffing',
      'superagent/members', 'superagent/consent', 'superagent/peer-channels', 'user/session/stop', 'user/session/release']
    const named = routes.flatMap(route => [`/__dsh_a2a/${route}`, `/__dsh_a2a/${route}/x`, `/__dsh_a2a/${route}-x`, `/__dsh_a2a/${route}2`, `/__dsh_a2a/${route.toUpperCase()}`, `/__dsh_a2a/${route.toUpperCase()}/x/y`])
    named.push('/__dsh_a2a/canvas-layout', '/__dsh_a2a/admin-x', '/__dsh_a2a/node-ops2', '/__dsh_a2a/owner-delegates-audit', '/__dsh_a2a/canvasx', '/__dsh_a2a/user/session/release/x')
    for (const path of named) {
      expect(parseAssistantScope({ allow: ['api'], apiWriteAllow: [path] }, [path]), path).toEqual(expect.stringContaining('no scope may name'))
    }
    // The first line of defence is the list; this one holds if someone puts a wrong path on it.
    expect(typeof parseAssistantScope({ allow: ['api'], apiWriteAllow: ['/__dsh_a2a/user/a'] }, ['/__dsh_a2a/user/a'])).toBe('object')
  })
})

describe('the stamp', () => {
  const rule = (allow: string[], over: object = {}) => ok({ enabled: true, allow, ...over })
  it('is set when it is turned on, and moved by widening only', () => {
    const first = armAssistantScope(undefined, rule(['teams']), T)!
    expect(first.armedAt).toBe(T)
    expect(armAssistantScope(first, rule(['teams']), '2026-12-10T00:00:00.000Z')!.armedAt).toBe(T)
    expect(armAssistantScope(first, rule(['teams', 'state']), '2026-12-10T00:00:00.000Z')!.armedAt).toBe('2026-12-10T00:00:00.000Z')
    const wide = armAssistantScope(first, rule(['teams', 'state']), '2026-12-10T00:00:00.000Z')!
    expect(armAssistantScope(wide, rule(['teams']), '2026-12-11T00:00:00.000Z')!.armedAt).toBe('2026-12-10T00:00:00.000Z')
  })

  it('moves when a write path is added, not when one is dropped', () => {
    const one = armAssistantScope(undefined, rule(['api'], { apiWriteAllow: ['/__dsh_a2a/user/a'] }), T)!
    const two = armAssistantScope(one, rule(['api'], { apiWriteAllow: ['/__dsh_a2a/user/a', '/__dsh_a2a/user/b'] }), '2026-12-10T00:00:00.000Z')!
    expect(two.armedAt).toBe('2026-12-10T00:00:00.000Z')
    expect(armAssistantScope(two, rule(['api'], { apiWriteAllow: ['/__dsh_a2a/user/a'] }), '2026-12-11T00:00:00.000Z')!.armedAt).toBe('2026-12-10T00:00:00.000Z')
  })

  it('a scope that is off keeps no old stamp, whatever the previous one carried', () => {
    const staleOff = { enabled: false, allow: ['teams'], armedAt: '2020-01-01T00:00:00.000Z' }
    expect(armAssistantScope(staleOff, rule(['teams']), T)!.armedAt).toBe(T)
    expect(armAssistantScope(staleOff, ok({ enabled: false, allow: ['teams'] }), T)).not.toHaveProperty('armedAt')
  })

  it('is dropped when it is off, and set anew when it is turned on again', () => {
    const on = armAssistantScope(undefined, rule(['teams']), T)!
    const off = armAssistantScope(on, ok({ enabled: false, allow: ['teams'] }), '2026-12-10T00:00:00.000Z')!
    expect(off).not.toHaveProperty('armedAt')
    expect(armAssistantScope(off, rule(['teams']), '2026-12-11T00:00:00.000Z')!.armedAt).toBe('2026-12-11T00:00:00.000Z')
    expect(armAssistantScope(on, undefined, T)).toBeUndefined()
  })
})

describe('restoring', () => {
  it('keeps a stamp that is a time, and loads a scope that is on without one as off', () => {
    expect(restoreAssistantScope({ enabled: true, allow: ['teams'], armedAt: T })).toEqual({ enabled: true, allow: ['teams'], armedAt: T })
    for (const stamp of [undefined, 'bad', 7, null, '']) expect(restoreAssistantScope({ enabled: true, allow: ['teams'], armedAt: stamp }), String(stamp)).toEqual({ enabled: false, allow: ['teams'] })
    expect(restoreAssistantScope({ enabled: false, allow: ['teams'] })).toEqual({ enabled: false, allow: ['teams'] })
  })

  it('drops a stored scope that no longer parses, and one that names a command now forbidden', () => {
    for (const bad of [{ enabled: true, allow: ['issue'], armedAt: T }, 'x', 7, { enabled: true, allow: ['nope'], armedAt: T }]) expect(restoreAssistantScope(bad)).toBeUndefined()
    expect(restoreAssistantScope(undefined)).toBeUndefined()
    expect(restoreAssistantScope(null)).toBeUndefined()
  })

  it('is read from the stored settings, and an older file without it is read as before', () => {
    expect(parseStoredSettings({ assistantScope: { enabled: true, allow: ['teams'], armedAt: T } })).toMatchObject({ ok: true, settings: { assistantScope: { enabled: true, armedAt: T } } })
    const older = parseStoredSettings({})
    expect(older.ok && older.settings.assistantScope).toBeUndefined()
    const tampered = parseStoredSettings({ assistantScope: { enabled: true, allow: ['teams'] } })
    expect(tampered.ok && tampered.settings.assistantScope).toEqual({ enabled: false, allow: ['teams'] })
  })
})

describe('who may write it', () => {
  it('is an owner rule, and the browser owner alone may write it', () => {
    expect(touchesRules({ assistantScope: null })).toBe(true)
    expect(touchesRules({ assistantScope: { enabled: true } })).toBe(true)
    for (const settings of [{ assistantScope: null }, { assistantScope: {} }, { observerDecides: null }, { canvas: 'x', assistantScope: { enabled: true } }]) expect(needsBrowserOwnerAlone(settings), JSON.stringify(settings)).toBe(true)
    for (const settings of [{}, { canvas: 'x' }, { autoApprove: null }, { approvers: [] }, null, 'x', undefined]) expect(needsBrowserOwnerAlone(settings), String(JSON.stringify(settings))).toBe(false)
  })
})

describe('on a host', () => {
  function open(home = mkdtempSync(join(tmpdir(), 'assistant-scope-'))) {
    const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : 'superagent-member'
    const host = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer], remote: [] } : undefined,
      logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true, interval: () => () => undefined, sessionName: (id: string) => id,
      now: () => T, presetOf } as never)
    return { host, home, save: (settings: object) => host.saveSettings({ canvas: 'team', router, ...settings }, () => true, presetOf) }
  }
  const file = (home: string) => join(home, 'superagent', 'settings.json')
  const stored = (home: string) => (JSON.parse(readFileSync(file(home), 'utf8')) as { assistantScope?: { enabled: boolean; allow: string[]; armedAt?: string } }).assistantScope

  it('stamps it itself, keeps it across other saves, and clears it with null', async () => {
    const { host, home, save } = open()
    try {
      expect(save({})).toMatchObject({ ok: true })
      expect(host.settings.assistantScope).toBeUndefined()
      expect(save({ assistantScope: { enabled: true, allow: ['teams', 'state'], armedAt: '2001-01-01T00:00:00.000Z' } })).toMatchObject({ ok: true })
      expect(host.settings.assistantScope).toEqual({ enabled: true, allow: ['teams', 'state'], armedAt: T })
      expect(stored(home)).toEqual({ enabled: true, allow: ['teams', 'state'], armedAt: T })
      expect(save({ dispatch: 'x' })).toMatchObject({ ok: true })
      expect(host.settings.assistantScope).toEqual({ enabled: true, allow: ['teams', 'state'], armedAt: T })
      expect(save({ assistantScope: null })).toMatchObject({ ok: true })
      expect(host.settings.assistantScope).toBeUndefined()
      expect(stored(home)).toBeUndefined()
    } finally { await host.stop() }
  })

  it('refuses a forbidden command and changes nothing', async () => {
    const { host, home, save } = open()
    try {
      expect(save({ assistantScope: { enabled: true, allow: ['teams'] } })).toMatchObject({ ok: true })
      const before = readFileSync(file(home), 'utf8')
      for (const bad of [{ enabled: true, allow: ['teams', 'session stop'] }, { enabled: true, allow: ['unknown'] }, { enabled: true, allow: ['api'], apiWriteAllow: ['/__dsh_a2a/canvas/x'] }]) {
        expect(save({ assistantScope: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, error: expect.any(String) })
      }
      expect(readFileSync(file(home), 'utf8')).toBe(before)
      expect(host.settings.assistantScope).toEqual({ enabled: true, allow: ['teams'], armedAt: T })
    } finally { await host.stop() }
  })

  it('comes back after a restart, and a file with its stamp removed comes back off', async () => {
    const first = open()
    try { expect(first.save({ assistantScope: { enabled: true, allow: ['teams'] } })).toMatchObject({ ok: true }) } finally { await first.host.stop() }
    const again = open(first.home)
    try { expect(again.host.settings.assistantScope).toEqual({ enabled: true, allow: ['teams'], armedAt: T }) } finally { await again.host.stop() }
    const text = JSON.parse(readFileSync(file(first.home), 'utf8')) as { assistantScope: { armedAt?: string } }
    delete text.assistantScope.armedAt
    writeFileSync(file(first.home), JSON.stringify(text))
    const tampered = open(first.home)
    try { expect(tampered.host.settings.assistantScope).toEqual({ enabled: false, allow: ['teams'] }) } finally { await tampered.host.stop() }
  })

  it('widening restamps it and tightening does not', async () => {
    let now = T
    const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : 'superagent-member'
    const home = mkdtempSync(join(tmpdir(), 'assistant-scope-'))
    const host = new SuperagentHost({ home, canvasTeam: () => ({ local: [router, worker, observer], remote: [] }), logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true,
      interval: () => () => undefined, sessionName: (id: string) => id, now: () => now, presetOf } as never)
    const save = (scope: object) => host.saveSettings({ canvas: 'team', router, assistantScope: scope }, () => true, presetOf)
    try {
      expect(save({ enabled: true, allow: ['teams'] })).toMatchObject({ ok: true })
      now = '2026-12-10T00:00:00.000Z'
      expect(save({ enabled: true, allow: ['teams', 'state'] })).toMatchObject({ ok: true })
      expect(host.settings.assistantScope?.armedAt).toBe(now)
      now = '2026-12-11T00:00:00.000Z'
      expect(save({ enabled: true, allow: ['teams'] })).toMatchObject({ ok: true })
      expect(host.settings.assistantScope?.armedAt).toBe('2026-12-10T00:00:00.000Z')
    } finally { await host.stop() }
  })
})
