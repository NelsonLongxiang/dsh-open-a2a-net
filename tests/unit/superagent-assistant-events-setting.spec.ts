// @vitest-environment node
/** #931 R3a: the assistantEvents setting — off by default, the thresholds checked, only the browser owner writes it, and read back as stored. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { ASSISTANT_EVENT_CODES, DEFAULT_EVENT_CONFIG, parseAssistantEvents, restoreAssistantEvents } from '../../src/superagent/host/assistant-events.ts'
import { DEFAULT_SETTINGS, parseSettings, parseStoredSettings } from '../../src/superagent/host/policy.ts'
import { needsBrowserOwnerAlone, touchesRules } from '../../src/superagent/host/owner-proof.ts'

const router = 'session-router', observer = 'session-observer', worker = 'session-member'
const T = '2026-12-09T10:00:00.000Z'

describe('parsing', () => {
  it('is off unless set, and null clears it', () => {
    const plain = parseSettings({}, DEFAULT_SETTINGS)
    expect(plain.ok && 'assistantEvents' in plain.settings).toBe(false)
    expect(parseAssistantEvents(null)).toBeUndefined()
    expect(parseAssistantEvents({})).toEqual({ enabled: false, ...DEFAULT_EVENT_CONFIG })
    const cleared = parseSettings({ assistantEvents: null }, { ...DEFAULT_SETTINGS, assistantEvents: { enabled: true, ...DEFAULT_EVENT_CONFIG } })
    expect(cleared.ok && cleared.settings.assistantEvents).toBeUndefined()
  })

  it('takes enabled and any of the thresholds, and fills in the rest', () => {
    expect(parseAssistantEvents({ enabled: true })).toEqual({ enabled: true, ...DEFAULT_EVENT_CONFIG })
    expect(parseAssistantEvents({ enabled: true, idleMin: 20, pile: 5, cooldownMin: 30, maxPerHour: 6, on: ['CARD', 'IDLE'] })).toEqual({ enabled: true, ...DEFAULT_EVENT_CONFIG, idleMin: 20, pile: 5, cooldownMin: 30, maxPerHour: 6, on: ['IDLE', 'CARD'] })
    for (const code of ASSISTANT_EVENT_CODES) expect(parseAssistantEvents({ enabled: true, on: [code] })).toMatchObject({ on: [code] })
  })

  it('refuses what is not a rule, naming it', () => {
    for (const bad of [7, 'x', [], [1], { enabled: 'yes' }, { enabled: 1 }, { enabled: true, idleMin: 0 }, { enabled: true, pile: 101 }, { enabled: true, cooldownMin: 1441 }, { enabled: true, maxPerHour: 0 }, { enabled: true, maxPerHour: 101 }, { enabled: true, nope: 1 }, { enabled: true, on: ['NOPE'] }, { enabled: true, on: 'IDLE' }, { enabled: true, armedAt: T }]) {
      expect(typeof parseAssistantEvents(bad), JSON.stringify(bad)).toBe('string')
      expect(parseSettings({ assistantEvents: bad }, DEFAULT_SETTINGS), JSON.stringify(bad)).toMatchObject({ ok: false, error: expect.stringContaining('assistantEvents') })
    }
  })
})

describe('restoring', () => {
  it('reads a stored rule back as it was written, and one that no longer parses as off, never half on', () => {
    const rule = parseAssistantEvents({ enabled: true, idleMin: 20 }) as object
    expect(restoreAssistantEvents(JSON.parse(JSON.stringify(rule)))).toEqual(rule)
    for (const bad of [undefined, null, 7, 'x', { enabled: 'yes' }, { enabled: true, idleMin: 0 }, { enabled: true, nope: 1 }]) expect(restoreAssistantEvents(bad), JSON.stringify(bad)).toBeUndefined()
  })

  it('is read from the stored settings, and an older file without it is read as before', () => {
    expect(parseStoredSettings({ assistantEvents: { enabled: true, idleMin: 20 } })).toMatchObject({ ok: true, settings: { assistantEvents: { enabled: true, idleMin: 20, pile: 3 } } })
    const older = parseStoredSettings({})
    expect(older.ok && older.settings.assistantEvents).toBeUndefined()
    const broken = parseStoredSettings({ assistantEvents: { enabled: true, idleMin: -5 } })
    expect(broken.ok && broken.settings.assistantEvents).toBeUndefined()
  })
})

describe('who may write it', () => {
  it('is an owner rule, and the browser owner alone may write it', () => {
    expect(touchesRules({ assistantEvents: null })).toBe(true)
    expect(touchesRules({ assistantEvents: { enabled: true } })).toBe(true)
    for (const settings of [{ assistantEvents: null }, { assistantEvents: {} }, { canvas: 'x', assistantEvents: { enabled: true } }]) expect(needsBrowserOwnerAlone(settings), JSON.stringify(settings)).toBe(true)
    for (const settings of [{}, { canvas: 'x' }, { autoApprove: null }, null, 'x', undefined]) expect(needsBrowserOwnerAlone(settings), String(JSON.stringify(settings))).toBe(false)
  })
})

describe('on a host', () => {
  function open(home = mkdtempSync(join(tmpdir(), 'assistant-events-'))) {
    const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : 'superagent-member'
    const host = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer], remote: [] } : undefined,
      logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true, interval: () => () => undefined, sessionName: (id: string) => id,
      now: () => T, presetOf } as never)
    return { host, home, save: (settings: object) => host.saveSettings({ canvas: 'team', router, ...settings }, () => true, presetOf) }
  }
  const file = (home: string) => join(home, 'superagent', 'settings.json')
  const stored = (home: string) => (JSON.parse(readFileSync(file(home), 'utf8')) as { assistantEvents?: object }).assistantEvents

  it('saves it, keeps it across other saves, and clears it with null', async () => {
    const { host, home, save } = open()
    try {
      expect(save({})).toMatchObject({ ok: true })
      expect(host.settings.assistantEvents).toBeUndefined()
      expect(save({ assistantEvents: { enabled: true, quietMin: 30 } })).toMatchObject({ ok: true })
      expect(host.settings.assistantEvents).toEqual({ enabled: true, ...DEFAULT_EVENT_CONFIG, quietMin: 30 })
      expect(stored(home)).toEqual({ enabled: true, ...DEFAULT_EVENT_CONFIG, quietMin: 30 })
      expect(save({ dispatch: 'x' })).toMatchObject({ ok: true })
      expect(host.settings.assistantEvents).toMatchObject({ enabled: true, quietMin: 30 })
      expect(save({ assistantEvents: null })).toMatchObject({ ok: true })
      expect(host.settings.assistantEvents).toBeUndefined()
      expect(stored(home)).toBeUndefined()
    } finally { await host.stop() }
  })

  it('refuses a bad rule and changes nothing', async () => {
    const { host, home, save } = open()
    try {
      expect(save({ assistantEvents: { enabled: true } })).toMatchObject({ ok: true })
      const before = readFileSync(file(home), 'utf8')
      for (const bad of [{ enabled: true, idleMin: 0 }, { enabled: 'yes' }, { enabled: true, on: ['NOPE'] }]) expect(save({ assistantEvents: bad }), JSON.stringify(bad)).toMatchObject({ ok: false })
      expect(readFileSync(file(home), 'utf8')).toBe(before)
    } finally { await host.stop() }
  })

  it('comes back after a restart, and a file with a bad rule comes back off', async () => {
    const first = open()
    try { expect(first.save({ assistantEvents: { enabled: true, pile: 7 } })).toMatchObject({ ok: true }) } finally { await first.host.stop() }
    const again = open(first.home)
    try { expect(again.host.settings.assistantEvents).toMatchObject({ enabled: true, pile: 7 }) } finally { await again.host.stop() }
    const text = JSON.parse(readFileSync(file(first.home), 'utf8')) as { assistantEvents: { pile: number } }
    text.assistantEvents.pile = 0
    writeFileSync(file(first.home), JSON.stringify(text))
    const broken = open(first.home)
    try { expect(broken.host.settings.assistantEvents).toBeUndefined() } finally { await broken.host.stop() }
  })
})
