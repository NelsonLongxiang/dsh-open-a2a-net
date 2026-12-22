// @vitest-environment node
/** #931 R3a-2b: the assistant events on a real host — what it reads of the team, whom it tells, what it keeps, when it is quiet. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { ASSISTANT_EVENTS_BEAT_MS } from '../../src/superagent/host/assistant-events-runner.ts'

const router = 'session-router', worker = 'session-member', other = 'session-member-2', observer = 'session-observer', assistant = 'session-assistant'
const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const MIN = 60_000

interface World { minute: number; asleep: Set<string>; busy: Map<string, boolean | undefined>; queued: Map<string, number>; steered: Map<string, number>; unknownQueues: Set<string>; loaded: Map<string, boolean>; told: Array<{ session: string; text: string }>; takes: boolean; booting: boolean; noSeatSource: boolean }

function open(opts: { home?: string; state?: object; noSeatSource?: boolean; world?: World; remote?: Array<{ ref: string; key: string; url: string }> } = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'assistant-events-host-'))
  if (opts.state !== undefined) { mkdirSync(join(home, 'superagent'), { recursive: true }); writeFileSync(join(home, 'superagent', 'state.json'), JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets: [], decisions: [], outbox: [], ...opts.state })) }
  const world: World = opts.world ?? { minute: 0, asleep: new Set(), busy: new Map(), queued: new Map(), steered: new Map(), unknownQueues: new Set(), loaded: new Map(), told: [], takes: true, booting: false, noSeatSource: opts.noSeatSource === true }
  const timers: Array<{ fn: () => void; ms: number }> = []
  const stopped: number[] = []
  const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : id === assistant ? 'personal-assistant' : 'superagent-member'
  const host = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, other, observer, assistant], remote: opts.remote ?? [] } : undefined,
    logger: { info: () => undefined, warn: () => undefined }, deliverToSession: (session: string, text: string) => { if (!world.takes) return false; world.told.push({ session, text }); return true },
    interval: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return () => { stopped.push(ms) } }, sessionName: (id: string) => id, now: () => new Date(T0 + world.minute * MIN).toISOString(), presetOf,
    decisionTeamId: 'team-id', ...(world.noSeatSource ? {} : { sessionLoaded: (id: string) => world.loaded.get(id) ?? true }),
    idleReleased: (id: string) => world.asleep.has(id), sessionBusy: (id: string) => world.busy.has(id) ? world.busy.get(id) : true, seatQueues: (id: string) => world.unknownQueues.has(id) ? undefined : ({ queued: world.queued.get(id) ?? 0, steered: world.steered.get(id) ?? 0 }), bootSettled: () => !world.booting } as never)
  const save = (settings: object) => host.saveSettings({ canvas: 'team', router, ...settings }, () => true, presetOf)
  const at = (minute: number) => { world.minute = minute; host.assistantEventsTick() }
  return { host, home, world, timers, stopped, save, at, file: join(home, 'superagent', 'assistant-events.json') }
}
const on = { assistantEvents: { enabled: true } }
const TOKEN = / \[助理事件 [0-9a-f]{8}\]/g
/** What was told, without the settlement tokens (they are checked on their own). */
const texts = (world: World) => world.told.map(row => row.text.replace(TOKEN, ''))

describe('the beat on a host', () => {
  it('is registered once a minute and does the beat when the timer fires, and cleared when the host stops', async () => {
    const h = open()
    h.host.start()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      const beat = () => { for (const timer of h.timers.filter(item => item.ms === ASSISTANT_EVENTS_BEAT_MS)) timer.fn() }
      beat()
      h.world.queued.set(worker, 5); h.world.minute = 1
      beat()
      expect(texts(h.world).join('\n')).toContain('- PILE session-member')
    } finally { await h.host.stop() }
    expect(h.stopped.filter(ms => ms === ASSISTANT_EVENTS_BEAT_MS).length).toBe(h.timers.filter(timer => timer.ms === ASSISTANT_EVENTS_BEAT_MS).length)
    expect(h.stopped).toHaveLength(h.timers.length)
  })

  it('says nothing and keeps nothing unless the owner has turned it on', async () => {
    const h = open()
    try {
      expect(h.save({})).toMatchObject({ ok: true })
      h.world.queued.set(worker, 9)
      h.at(0); h.at(1); h.at(30)
      expect(h.world.told).toEqual([]); expect(existsSync(h.file)).toBe(false)
      expect(h.save({ assistantEvents: { enabled: false } })).toMatchObject({ ok: true })
      h.at(31)
      expect(h.world.told).toEqual([]); expect(existsSync(h.file)).toBe(false)
    } finally { await h.host.stop() }
  })

  it('tells the observer, once, when a seat piles up, and not the router, the members or the personal assistant', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      h.world.queued.set(worker, 4)
      h.at(1)
      expect(h.world.told.map(row => row.session)).toEqual([observer])
      expect(texts(h.world)[0]).toContain('- PILE session-member: 4 messages are waiting for a seat')
      h.at(2); h.at(20)
      expect(h.world.told).toHaveLength(1)
      h.world.queued.set(worker, 0)
      h.at(21)
      expect(texts(h.world).at(-1)).toContain('- BACK session-member: PILE is over')
    } finally { await h.host.stop() }
  })

  it('sees the whole team idle, and the team moving again', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      for (const id of [router, worker]) h.world.busy.set(id, false)
      // The third sleeps: the host unloaded it for being idle, so nothing says whether it is in a turn.
      h.world.asleep.add(other); h.world.busy.set(other, undefined)
      h.at(1); h.at(5)
      expect(texts(h.world).join('\n')).not.toContain('HALT')
      h.at(6)
      expect(texts(h.world).join('\n')).toContain('- HALT: the whole team has stood idle with nothing waiting (3 seat(s))')
      h.world.busy.set(worker, true)
      h.at(7)
      expect(texts(h.world).at(-1)).toContain('- MOVE: HALT is over')
    } finally { await h.host.stop() }
  })

  it('sees nothing change on any ticket for long enough', async () => {
    const stale = new Date(T0 - 60 * MIN).toISOString()
    const ticket = { id: 't1', title: 't', mandate: { scope: 'x' }, channels: [], origin: { triggerId: 'wb-x' }, assignments: [], inputs: [], undelivered: [], createdAt: stale, updatedAt: stale }
    const h = open({ state: { tickets: [ticket] } })
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      expect(texts(h.world)).toEqual([])
      h.at(30)
      expect(texts(h.world)).toEqual([])
      // It was already so when the host came up: told once, a cooldown after, as carried over.
      h.at(60)
      expect(texts(h.world)).toHaveLength(1)
      expect(texts(h.world)[0]).toContain('- QUIET: nothing on any ticket has changed for 120 minutes (it was already so when the host started)')
      h.at(90)
      expect(texts(h.world)).toHaveLength(1)
    } finally { await h.host.stop() }
  })

  it('takes the newest change on any ticket as the team\'s last activity', async () => {
    const at = (minutes: number) => new Date(T0 + minutes * MIN).toISOString()
    const ticket = (id: string, updatedAt: string) => ({ id, title: id, mandate: { scope: 'x' }, channels: [], origin: { triggerId: 'wb-x' }, assignments: [], inputs: [], undelivered: [], createdAt: updatedAt, updatedAt })
    const h = open({ state: { tickets: [ticket('old', at(-300)), ticket('recent', at(50))] } })
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0); h.at(60); h.at(64)
      expect(texts(h.world)).toEqual([])
      h.at(66)
      expect(texts(h.world).join('\n')).toContain('- QUIET: nothing on any ticket has changed for 16 minutes')
    } finally { await h.host.stop() }
  })

  it('sees a card the observer can handle', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.world.busy.set(router, true)
      h.at(0)
      h.world.minute = 1
      const made = h.host.decisions.propose({ source: 'health', by: 'credential:session-member', question: 'q', reason: 'r', at: new Date(T0 + MIN).toISOString(),
        observerTarget: { kind: 'credential-ack', supervised: worker, optionIndex: 0, preview: 'p' }, spec: { level: 'P1', options: ['知道了', '停掉这个会话的工单'], recommended: '知道了' } })
      expect(made.ok).toBe(true)
      h.at(1)
      expect(texts(h.world).at(-1)).toContain('- CARD ')
      expect(texts(h.world).at(-1)).toContain('a new card is waiting')
      h.at(17)
      expect(texts(h.world).at(-1)).toContain('a card has been waiting 16 minutes')
    } finally { await h.host.stop() }
  })

  it('reads the idleness of a seat that is not loaded or not known as unknown, so it is neither idle nor stuck', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.world.busy.set(router, true)
      h.at(0)
      h.world.busy.set(worker, undefined); h.world.loaded.set(other, false)
      h.at(1); h.at(10); h.at(30)
      expect(texts(h.world).join('\n')).not.toMatch(/HALT|FREE/)
    } finally { await h.host.stop() }
  })

  it('is quiet while the team is paused, while the host has just started, and when it has no seat source', async () => {
    const paused = open()
    try {
      expect(paused.save({ ...on, paused: true })).toMatchObject({ ok: true })
      paused.at(0)
      paused.world.queued.set(worker, 9)
      paused.at(1); paused.at(2)
      expect(paused.world.told).toEqual([])
      expect(existsSync(paused.file)).toBe(false)
    } finally { await paused.host.stop() }
    const booting = open()
    try {
      expect(booting.save(on)).toMatchObject({ ok: true })
      booting.world.booting = true
      booting.at(0); booting.world.queued.set(worker, 9); booting.at(1)
      expect(booting.world.told).toEqual([])
      expect(existsSync(booting.file)).toBe(false)
    } finally { await booting.host.stop() }
    const blind = open({ noSeatSource: true })
    try {
      expect(blind.save(on)).toMatchObject({ ok: true })
      blind.at(0)
      blind.world.queued.set(worker, 9)
      blind.at(1); blind.at(2)
      expect(blind.world.told).toEqual([])
      expect(existsSync(blind.file)).toBe(false)
    } finally { await blind.host.stop() }
  })

  it('is quiet for a host that is not bound to a team', async () => {
    const h = open()
    try {
      expect(h.host.saveSettings({ assistantEvents: { enabled: true } }, () => true, (id: string) => id === router ? 'superagent-router' : 'superagent-member')).toMatchObject({ ok: true })
      expect(h.host.settings.assistantEvents).toMatchObject({ enabled: true })
      h.at(0); h.world.queued.set(worker, 9); h.at(1); h.at(2)
      expect(h.world.told).toEqual([])
    } finally { await h.host.stop() }
  })

  it('counts messages steered to a seat as waiting, and a seat whose queue cannot be read as having none', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      h.world.steered.set(worker, 4)
      h.at(1)
      expect(texts(h.world).at(-1)).toContain('- PILE session-member: 4 messages are waiting for a seat')
      const unknown = open()
      expect(unknown.save(on)).toMatchObject({ ok: true })
      unknown.at(0)
      unknown.world.unknownQueues.add(worker)
      unknown.at(1); unknown.at(2)
      expect(unknown.world.told).toEqual([])
      await unknown.host.stop()
    } finally { await h.host.stop() }
  })

  it('leaves out a remote member: the host cannot see it work, so it must not block the team from standing idle', async () => {
    const h = open({ remote: [{ ref: 'node/aaaaaaaa@bbbbbbbb', key: 'k'.repeat(32), url: 'https://peer.example/a2a' }] })
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      expect(h.host.membersView().members.some(row => row.remote === true)).toBe(true)
      h.world.busy.set(router, true)
      h.at(0)
      for (const id of [router, worker, other]) h.world.busy.set(id, false)
      h.world.busy.set('node/aaaaaaaa@bbbbbbbb', undefined)
      h.at(1); h.at(7)
      expect(texts(h.world).join('\n')).toContain('- HALT: the whole team has stood idle with nothing waiting (3 seat(s))')
    } finally { await h.host.stop() }
  })

  it('does not take a card with nobody to act on it as one the assistant waits for', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      h.world.minute = 1
      expect(h.host.decisions.propose({ source: 'health', by: 'health:x', question: 'q', reason: 'r', at: new Date(T0 + MIN).toISOString(), spec: { level: 'P2', options: ['a', 'b'], recommended: 'a' } }).ok).toBe(true)
      h.at(1); h.at(30)
      expect(h.world.told).toEqual([])
    } finally { await h.host.stop() }
  })

  it('keeps what it has told in a file only the host reads, and a restart tells nothing twice', async () => {
    const first = open()
    try {
      expect(first.save(on)).toMatchObject({ ok: true })
      first.at(0)
      first.world.queued.set(worker, 5)
      first.at(1)
      expect(first.world.told).toHaveLength(1)
      expect((statSync(first.file).mode & 0o777).toString(8)).toBe('600')
      expect(JSON.parse(readFileSync(first.file, 'utf8'))).toMatchObject({ v: 1, baselined: true })
    } finally { await first.host.stop() }
    const again = open({ home: first.home, world: { ...first.world, told: [] } })
    try {
      again.at(2); again.at(3); again.at(40)
      expect(again.world.told).toEqual([])
    } finally { await again.host.stop() }
  })

  it('does not keep an event as told when the observer was not reached, and tells it on a later beat', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      h.world.queued.set(worker, 5); h.world.takes = false
      h.at(1); h.at(2)
      expect(h.world.told).toEqual([])
      h.world.takes = true
      h.at(3)
      expect(h.world.told).toHaveLength(1)
    } finally { await h.host.stop() }
  })

  it('forgets what it kept when it is turned off', async () => {
    const h = open()
    try {
      expect(h.save(on)).toMatchObject({ ok: true })
      h.at(0)
      expect(existsSync(h.file)).toBe(true)
      expect(h.save({ assistantEvents: null })).toMatchObject({ ok: true })
      h.at(1)
      expect(existsSync(h.file)).toBe(false)
    } finally { await h.host.stop() }
  })
})
