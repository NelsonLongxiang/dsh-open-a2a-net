// @vitest-environment node
/**
 * Unit & host-route tests for `GET /__dsh_a2a/user/schedules` and `scheduleRow`.
 * Verifies strict field whitelisting (`toStrictEqual`, zero prompt/history/path leakage),
 * `session.owner-voice` / browser-owner gating, refusal codes (`501 no-schedules`, `502 schedules-failed`),
 * sleeping/unjoined/archived session metadata without waking sessions, 200-row cap, and audit hygiene.
 */
import { describe, expect, it, vi } from 'vitest'
import { scheduleRow, USER_SCHEDULES_MAX } from '../../src/user-schedules.ts'
import { userSessionRefusalNext } from '../../src/faces/user-sessions.ts'
import { ASKS, HAS, host, known } from '../mesh/owner-sessions.ts'

const UNJOINED = 'session-cccccccc55556666'
const ARCHIVED = 'session-dddddddd77778888'
const UNKNOWN = 'session-eeeeeeee99990000'

describe('scheduleRow', () => {
  it('rebuilds a realistic host catalog entry strictly from recognized metadata fields and drops prompt, history, involvedSessionIds, and create paths', () => {
    const raw = {
      id: 'schedule-11111111-2222-3333-4444-555555555555',
      kind: 'weekly',
      title: 'Weekly review',
      prompt: 'CONFIDENTIAL_BUSINESS_PROMPT_BODY',
      time: '09:30:00.000',
      timeZone: 'Asia/Shanghai',
      weekdays: [1, 3, 5],
      scheduledAt: '2026-12-28T01:30:00.000Z',
      target: {
        kind: 'new_once',
        sessionId: HAS,
        create: { cwd: '/private/workspace/secret', agentPreset: 'team-router' },
      },
      involvedSessionIds: [ASKS, HAS],
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
      executionActive: true,
      deliveryFloorEndsAt: '2026-12-27T12:01:00.000Z',
      lastDelivery: {
        scheduledAt: '2026-12-26T01:30:00.000Z',
        deliveredAt: '2026-12-26T01:30:02.123Z',
        messageId: 'msg-secret-1',
        targetSessionId: HAS,
      },
      deliveryHistory: {
        records: [{ scheduledAt: '2026-12-26T01:30:00.000Z', deliveredAt: '2026-12-26T01:30:02.123Z', messageId: 'msg-secret-1', targetSessionId: HAS, prompt: 'HISTORY_SECRET' }],
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
      },
      extraHostField: 'should-not-leak',
    }
    const row = scheduleRow(raw, { name: id => (id === HAS ? 'Ops Seat' : undefined), archived: id => id === HAS })
    expect(row).toStrictEqual({
      id: 'schedule-11111111-2222-3333-4444-555555555555',
      title: 'Weekly review',
      status: 'active',
      running: true,
      kind: 'weekly',
      time: '09:30:00.000',
      timeZone: 'Asia/Shanghai',
      weekdays: [1, 3, 5],
      nextAt: '2026-12-28T01:30:00.000Z',
      lastAt: '2026-12-26T01:30:02.123Z',
      lastDue: '2026-12-26T01:30:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
      target: 'new_once',
      session: HAS,
      sessionName: 'Ops Seat',
      archived: true,
    })
  })

  it('omits nextAt for paused and ended rows, preserves flat rule fields across kinds, and omits unknown sessionName', () => {
    const lookup = { name: () => undefined, archived: () => false }
    expect(scheduleRow({
      id: 's-paused', kind: 'every', title: 'Half hour', prompt: 'p', everySeconds: 1800,
      scheduledAt: '2026-12-28T00:00:00.000Z', status: 'paused', updatedAt: '2026-12-27T10:00:00.000Z',
      target: { kind: 'session', sessionId: UNKNOWN },
    }, lookup)).toStrictEqual({
      id: 's-paused', title: 'Half hour', status: 'paused', kind: 'every', everySeconds: 1800,
      updatedAt: '2026-12-27T10:00:00.000Z', target: 'session', session: UNKNOWN,
    })

    expect(scheduleRow({
      id: 's-ended', kind: 'cron', title: 'Cron job', prompt: 'p', expression: '0 9 * * *', timeZone: 'UTC',
      scheduledAt: '2026-12-27T09:00:00.000Z', status: 'ended', target: { kind: 'new', create: { cwd: '/secret' } },
    }, lookup)).toStrictEqual({
      id: 's-ended', title: 'Cron job', status: 'ended', kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC', target: 'new',
    })

    expect(scheduleRow({
      id: 's-rrule', kind: 'rrule', title: 'RRule job', prompt: 'p', rrule: 'DTSTART;TZID=UTC:20261228T090000\nRRULE:FREQ=DAILY',
      scheduledAt: '2026-12-28T09:00:00.000Z', status: 'active', target: { kind: 'session', sessionId: ASKS },
    }, { name: () => 'Live Seat', archived: () => false })).toStrictEqual({
      id: 's-rrule', title: 'RRule job', status: 'active', kind: 'rrule',
      rrule: 'DTSTART;TZID=UTC:20261228T090000\nRRULE:FREQ=DAILY',
      nextAt: '2026-12-28T09:00:00.000Z', target: 'session', session: ASKS, sessionName: 'Live Seat',
    })
  })

  it('skips unrecognized and legacy rows cleanly', () => {
    const lookup = { name: () => 'x', archived: () => false }
    for (const bad of [
      null, 'text', 42, [],
      { kind: 'every', title: 'No id', status: 'active', target: { kind: 'new' } },
      { id: 's1', kind: 'every', title: 'Legacy inactive', status: 'inactive', target: { kind: 'session', sessionId: ASKS } },
      { id: 's2', kind: 'every', title: 'Legacy top-level sessionId', status: 'active', sessionId: ASKS },
      { id: 's3', kind: 'every', title: 'Missing sessionId', status: 'active', target: { kind: 'session' } },
      { id: 's4', kind: 'unknown-kind', title: 'Bad kind', status: 'active', target: { kind: 'new' } },
    ]) {
      expect(scheduleRow(bad, lookup)).toBeUndefined()
    }
  })
})

describe('GET /__dsh_a2a/user/schedules on a real host', () => {
  it('enforces browser-owner / session.owner-voice auth gate and method guard', async () => {
    const h = await host()
    let browserAdmitted = false
    h.node.ctx.provide('connection' as never, {
      browserPeer: { id: 'owner' },
      admit: () => (browserAdmitted ? { peer: { id: 'owner' } } : { rejection: 401 as const }),
    } as never)
    h.node.ctx.provide('schedule' as never, { catalog: async () => [] } as never)
    const voice = h.token('session.owner-voice')
    const listOnly = h.token('session.list', 'session.read')
    const promptOnly = h.token('session.prompt')
    const legacy = h.token()

    expect(await h.call('POST', 'user/schedules', undefined, voice)).toMatchObject({ status: 405, ok: false, code: 'method' })
    expect(await h.call('GET', 'user/schedules', undefined, listOnly)).toMatchObject({ status: 403, ok: false, code: 'owner-delegate-scope' })
    expect(await h.call('GET', 'user/schedules', undefined, promptOnly)).toMatchObject({ status: 403, ok: false, code: 'owner-voice-required' })
    expect(await h.call('GET', 'user/schedules', undefined, legacy)).toMatchObject({ status: 403, ok: false, code: 'owner-voice-required' })

    const unauth = await fetch(`${h.node.baseUrl}/__dsh_a2a/user/schedules`)
    expect(unauth.status).toBe(401)

    const okVoice = await h.call('GET', 'user/schedules', undefined, voice)
    expect(okVoice).toMatchObject({ status: 200, ok: true, total: 0, schedules: [] })
    expect('unread' in okVoice).toBe(false)
    expect(Number.isNaN(Date.parse(String(okVoice.now)))).toBe(false)

    // Logged-in browser owner (without delegate header) also passes
    browserAdmitted = true
    const browserRes = await fetch(`${h.node.baseUrl}/__dsh_a2a/user/schedules`)
    expect(browserRes.status).toBe(200)
    expect(await browserRes.json()).toMatchObject({ ok: true, total: 0, schedules: [] })
  })

  it('distinguishes absent service, missing catalog, throwing catalog, and non-array catalog without leaking raw errors', async () => {
    const h = await host()
    const voice = h.token('session.owner-voice')

    // 1. No schedule service -> 501 no-schedules (why: absent)
    const absent = await h.call('GET', 'user/schedules', undefined, voice)
    expect(absent).toMatchObject({ status: 501, ok: false, code: 'no-schedules', why: 'absent', next: userSessionRefusalNext('no-schedules', 'absent') })
    expect(absent.schedules).toBeUndefined()

    // 2. Service without catalog() -> 501 no-schedules (why: version)
    let catalogFn: (() => Promise<unknown>) | undefined
    h.node.ctx.provide('schedule' as never, { get catalog() { return catalogFn } } as never)
    const oldVer = await h.call('GET', 'user/schedules', undefined, voice)
    expect(oldVer).toMatchObject({ status: 501, ok: false, code: 'no-schedules', why: 'version', next: userSessionRefusalNext('no-schedules', 'version') })
    expect(oldVer.next).not.toBe(absent.next)

    // 3. catalog() throws -> 502 schedules-failed without leaking error detail
    catalogFn = async () => { throw new Error('INTERNAL_SECRET_DISK_PATH') }
    const boom = await h.call('GET', 'user/schedules', undefined, voice)
    expect(boom).toMatchObject({ status: 502, ok: false, code: 'schedules-failed', next: userSessionRefusalNext('schedules-failed') })
    expect(JSON.stringify(boom)).not.toContain('INTERNAL_SECRET_DISK_PATH')

    // 4. catalog() returns non-array -> 502 schedules-failed
    catalogFn = async () => ({ items: [] })
    const badShape = await h.call('GET', 'user/schedules', undefined, voice)
    expect(badShape).toMatchObject({ status: 502, ok: false, code: 'schedules-failed' })
  })

  it('returns live, sleeping, unjoined, and archived metadata without waking sessions, caps at 200, skips bad rows, and audits without titles', async () => {
    const home = known()
    const h = await host({ home, stored: {} })
    // Override controller.list to return titles for sleeping (HAS) and unjoined (UNJOINED) sessions
    h.controller.list = async () => ({
      items: [
        { sessionId: HAS, projections: { values: { title: 'Sleeping Seat' } } },
        { sessionId: UNJOINED, projections: { values: { title: 'Unjoined Seat' } } },
        { sessionId: ARCHIVED, projections: { values: { title: 'Archived Seat' } } },
      ],
    }) as never
    h.node.ctx.provide('workspaceRegistry' as never, { archivedSessionIds: [ARCHIVED] } as never)
    const filler = Array.from({ length: 202 }, (_, i) => ({
      id: `schedule-fill-${String(i)}`, kind: 'every', title: `Fill ${String(i)}`, prompt: 'SECRET_FILL_PROMPT',
      everySeconds: 3600, scheduledAt: '2026-12-28T03:00:00.000Z', status: 'active', target: { kind: 'new', create: { cwd: '/secret/fill' } },
    }))
    h.node.ctx.provide('schedule' as never, {
      catalog: async () => [
        {
          id: 'schedule-live', kind: 'every', title: 'Live Check', prompt: 'SECRET_PROMPT_LIVE',
          everySeconds: 1800, scheduledAt: '2026-12-28T01:00:00.000Z', status: 'active', executionActive: true,
          updatedAt: '2026-12-27T20:00:00.000Z',
          lastDelivery: { scheduledAt: '2026-12-27T20:00:00.000Z', deliveredAt: '2026-12-27T20:00:01.000Z', messageId: 'm1', targetSessionId: ASKS },
          target: { kind: 'session', sessionId: ASKS }, involvedSessionIds: [ASKS],
        },
        {
          id: 'schedule-sleeping', kind: 'daily', title: 'Sleeping Check', prompt: 'SECRET_PROMPT_SLEEP',
          time: '08:00:00.000', timeZone: 'Asia/Shanghai', scheduledAt: '2026-12-28T00:00:00.000Z', status: 'paused',
          updatedAt: '2026-12-27T18:00:00.000Z', target: { kind: 'session', sessionId: HAS },
        },
        {
          id: 'schedule-unjoined', kind: 'at', title: 'Unjoined Once', prompt: 'SECRET_PROMPT_UNJOINED',
          scheduledAt: '2026-12-29T00:00:00.000Z', status: 'active', target: { kind: 'session', sessionId: UNJOINED },
        },
        {
          id: 'schedule-archived', kind: 'every', title: 'Archived Target', prompt: 'SECRET_PROMPT_ARCHIVED',
          everySeconds: 600, scheduledAt: '2026-12-28T02:00:00.000Z', status: 'active', target: { kind: 'session', sessionId: ARCHIVED },
        },
        { id: 'schedule-legacy', kind: 'every', title: 'Bad Row', status: 'inactive', sessionId: ASKS },
        ...filler,
      ],
    } as never)

    const voice = h.token('session.owner-voice')
    const res = await h.call('GET', 'user/schedules', undefined, voice)
    expect(res.status).toBe(200)
    expect(res.ok).toBe(true)
    expect(res.total).toBe(206)
    expect(res.unread).toBe(1)
    expect(res.schedules).toHaveLength(USER_SCHEDULES_MAX)
    expect(h.controller.resolveAgent).not.toHaveBeenCalled()

    const list = res.schedules as Array<Record<string, unknown>>
    expect(list[0]).toMatchObject({
      id: 'schedule-live', title: 'Live Check', status: 'active', running: true, kind: 'every', everySeconds: 1800,
      nextAt: '2026-12-28T01:00:00.000Z', lastAt: '2026-12-27T20:00:01.000Z', lastDue: '2026-12-27T20:00:00.000Z',
      updatedAt: '2026-12-27T20:00:00.000Z', target: 'session', session: ASKS,
    })
    expect(typeof list[0]!.sessionName).toBe('string')
    expect(list[1]).toStrictEqual({
      id: 'schedule-sleeping', title: 'Sleeping Check', status: 'paused', kind: 'daily', time: '08:00:00.000', timeZone: 'Asia/Shanghai',
      updatedAt: '2026-12-27T18:00:00.000Z', target: 'session', session: HAS, sessionName: 'Sleeping Seat',
    })
    expect(list[2]).toStrictEqual({
      id: 'schedule-unjoined', title: 'Unjoined Once', status: 'active', kind: 'at',
      nextAt: '2026-12-29T00:00:00.000Z', target: 'session', session: UNJOINED, sessionName: 'Unjoined Seat',
    })
    expect(list[3]).toStrictEqual({
      id: 'schedule-archived', title: 'Archived Target', status: 'active', kind: 'every', everySeconds: 600,
      nextAt: '2026-12-28T02:00:00.000Z', target: 'session', session: ARCHIVED, sessionName: 'Archived Seat', archived: true,
    })
    expect(list[4]).toStrictEqual({
      id: 'schedule-fill-0', title: 'Fill 0', status: 'active', kind: 'every', everySeconds: 3600,
      nextAt: '2026-12-28T03:00:00.000Z', target: 'new',
    })
    expect(JSON.stringify(res)).not.toMatch(/SECRET_PROMPT|SECRET_FILL_PROMPT|\/secret\/|involvedSessionIds|deliveryHistory/)

    // Audit line records action: 'schedules' and never any schedule title
    const audit = h.audit().filter(row => row.action === 'schedules')
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0])).not.toMatch(/Live Check|Sleeping Check|Unjoined Once|Archived Target|Fill 0/)
  })

  it('throttles readStored to at most once per minute when a target session name is unknown', async () => {
    const h = await host()
    const listSpy = vi.fn(async () => ({ items: [] }))
    h.controller.list = listSpy as never
    h.node.ctx.provide('schedule' as never, {
      catalog: async () => [{
        id: 'schedule-pending-once', kind: 'daily', title: 'Not created yet', prompt: 'p',
        time: '09:00:00.000', timeZone: 'UTC', scheduledAt: '2026-12-28T09:00:00.000Z', status: 'active',
        target: { kind: 'new_once', sessionId: UNKNOWN, create: {} },
      }],
    } as never)
    const voice = h.token('session.owner-voice')
    let now = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const r1 = await h.call('GET', 'user/schedules', undefined, voice)
      expect(r1).toMatchObject({ status: 200, ok: true, total: 1 })
      expect('unread' in r1).toBe(false)
      expect((r1.schedules as Array<Record<string, unknown>>)[0]).not.toHaveProperty('sessionName')
      expect(listSpy).toHaveBeenCalledTimes(1)

      // Back-to-back read within 60 seconds does not re-list stored sessions
      now += 10_000
      const r2 = await h.call('GET', 'user/schedules', undefined, voice)
      expect(r2).toMatchObject({ status: 200, ok: true, total: 1 })
      expect(listSpy).toHaveBeenCalledTimes(1)

      // After 60 seconds, reads stored sessions once again
      now += 50_000
      const r3 = await h.call('GET', 'user/schedules', undefined, voice)
      expect(r3).toMatchObject({ status: 200, ok: true, total: 1 })
      expect(listSpy).toHaveBeenCalledTimes(2)
    } finally {
      nowSpy.mockRestore()
    }
  })
})
