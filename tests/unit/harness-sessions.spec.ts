// @vitest-environment node
/** Wire validation, ordered execution, host-owned refusal codes (no raw error text), gone on missing ask, heldRow truncation, and request_id dedup/conflict tests. */
import { describe, expect, it, vi } from 'vitest'
import { AcpRefusal, type AcpSession, type AcpSessions } from '../../src/acp-sessions.ts'
import { heldRow, readDid, readDoes, readHeldRow, SessionsDoer, type HarnessDid, type HarnessDoes } from '../../src/harness-sessions.ts'

function fakeSessions() {
  return {
    open: vi.fn(async () => 'fake:s1'),
    stop: vi.fn(async () => true),
    answer: vi.fn(() => true),
    list: () => [],
  }
}

describe('SessionsDoer, readDoes/readDid, and heldRow', () => {
  it('routes open/stop/answer, returns code-only refusals (raw errors stay in machine log), and returns gone when ask is absent', async () => {
    const warnings: string[] = []
    const sessions = fakeSessions()
    const doer = new SessionsDoer(sessions as unknown as AcpSessions, { warn: (f, ...a) => warnings.push(`${f} ${a.join(' ')}`) })

    expect(await doer.do({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true, name: 'One', model: 'm1', effort: 'high' })).toEqual({ ok: true, id: 'fake:s1' })
    expect(await doer.do({ do: 'stop', session: 'fake:s1' })).toEqual({ ok: true, stopped: true })
    expect(await doer.do({ do: 'answer', session: 'fake:s1', key: 'k1', option: 'once' })).toEqual({ ok: true, taken: true })

    // Missing ask on answer -> { ok: false, code: 'gone' } (never taken: false)
    sessions.answer.mockReturnValueOnce(false)
    expect(await doer.do({ do: 'answer', session: 'fake:s1', key: 'missing', option: 'once' })).toEqual({ ok: false, code: 'gone' })

    // AcpRefusal returns code only; raw message stays in machine log and never leaves the machine
    sessions.open.mockRejectedValueOnce(new AcpRefusal('folder', '/secret/path/leak'))
    const r1 = await doer.do({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true })
    expect(r1).toEqual({ ok: false, code: 'folder' })
    expect(JSON.stringify(r1)).not.toContain('secret')
    expect(warnings.some(w => w.includes('/secret/path/leak'))).toBe(true)

    // Unexpected error returns { ok: false, code: 'failed' } and logs raw detail locally
    sessions.stop.mockRejectedValueOnce(new Error('INTERNAL_SECRET_999'))
    const r2 = await doer.do({ do: 'stop', session: 'fake:s1' })
    expect(r2).toEqual({ ok: false, code: 'failed' })
    expect(JSON.stringify(r2)).not.toContain('INTERNAL_SECRET_999')
    expect(warnings.some(w => w.includes('INTERNAL_SECRET_999'))).toBe(true)
  })

  it('deduplicates identical request_ids, evicts failed results for retry, and refuses mismatched payload reuse', async () => {
    const sessions = fakeSessions()
    const doer = new SessionsDoer(sessions as unknown as AcpSessions, { warn: () => {} })
    const req: HarnessDoes = { do: 'open', harness: 'fake', folder: '/w', asksFirst: true }

    // Failed attempt must NOT poison request_id on retry
    sessions.open.mockRejectedValueOnce(new AcpRefusal('not-signed-in', 'sign in first'))
    expect(await doer.do(req, 'req-1')).toEqual({ ok: false, code: 'not-signed-in' })
    const [a, b] = await Promise.all([doer.do(req, 'req-1'), doer.do(req, 'req-1')])
    expect(a).toEqual({ ok: true, id: 'fake:s1' })
    expect(b).toEqual(a)
    expect(sessions.open).toHaveBeenCalledTimes(2)

    // Reusing req-1 with different payload refuses conflict
    expect(await doer.do({ ...req, asksFirst: false }, 'req-1')).toEqual({ ok: false, code: 'request-id-conflict' })
  })

  it('hands answers to what a session in a window asks to whoever looks after that, also where no session can be opened', async () => {
    const answers = [{ id: '0', selected: ['the shelf'] }, { id: '1', selected: [], custom: 'none of them' }], what = { do: 'answer' as const, session: 'claude-code:one', key: 'k', answers }
    expect(readDoes({ ...what, more: 1, answers: answers.map(one => ({ ...one, more: 1 })) })).toEqual(what); expect(readDid(what, { ok: true, taken: true })).toEqual({ ok: true, taken: true })
    // What waits in the line of the session was not taken yet.
    for (const [until, told] of [['turn', { until: 'turn' }], ['step', { until: 'step' }], ['never', {}], [undefined, {}]] as const) { expect(readDid(what, { ok: true, taken: false, until })).toStrictEqual({ ok: true, taken: false, ...told }); expect(readDid(what, { ok: true, taken: true, until })).toStrictEqual({ ok: true, taken: true }) }
    for (const bad of [[], 'x', Array(17).fill(answers[0]), [null], [answers[0], null], [{ id: '', selected: [] }], [{ id: '0' }], [{ id: '0', selected: [1] }], [{ id: '0', selected: [''] }], [{ id: '0', selected: [], custom: 'x'.repeat(16_001) }]]) expect(readDoes({ ...what, answers: bad }), JSON.stringify(bad).slice(0, 60)).toBeUndefined()
    const warnings: string[] = [], log = { warn: (f: string, ...a: unknown[]) => warnings.push(`${f} ${a.join(' ')}`) }, asked = vi.fn(async () => ({ ok: true as const, taken: true })), doer = new SessionsDoer(undefined, log, asked)
    expect([await doer.do(what, 'n-1'), await doer.do(what, 'n-1')]).toEqual([{ ok: true, taken: true }, { ok: true, taken: true }]); expect(asked.mock.calls).toEqual([['claude-code:one', 'k', answers]])
    asked.mockRejectedValueOnce(new Error('no log')); expect(await doer.do(what, 'n-2')).toEqual({ ok: false, code: 'failed' }); expect(warnings).toEqual([expect.stringContaining('no log')])
    for (const other of [{ do: 'stop', session: 'claude-code:one' }, { do: 'answer', session: 'claude-code:one', key: 'k', option: 'once' }, { do: 'open', harness: 'claude-code', folder: '/w', asksFirst: true }] as const) expect(await doer.do(other)).toEqual({ ok: false, code: 'unknown-session' })
    expect(await new SessionsDoer(fakeSessions() as unknown as AcpSessions, log).do(what)).toEqual({ ok: false, code: 'gone' })
  })

  it('ends the turn of a session it did not open by whoever looks after that, once for the same number, and tells no more of it than is known here', async () => {
    const what = { do: 'stop' as const, session: 'claude-code:one' }, over = { ok: true as const, stopped: true, command: 'goes-on' as const, resumed: true as const }, warnings: string[] = [], log = { warn: (f: string, ...a: unknown[]) => warnings.push(`${f} ${a.join(' ')}`) }
    const stops = vi.fn(async () => over), own = fakeSessions(); for (const sessions of [undefined, own as unknown as AcpSessions]) { const doer = new SessionsDoer(sessions, log, undefined, stops); expect([await doer.do(what, 'n-1'), await doer.do(what, 'n-1')]).toEqual([over, over]) }
    expect(stops.mock.calls).toEqual([[what.session, 'n-1'], [what.session, 'n-1']]); expect(own.stop).not.toHaveBeenCalled()
    // Once it was asked for, and nothing shows its end, it is not asked for again under that number; what never began may be.
    for (const [code, times] of [['stop-unconfirmed', 1], ['window', 2]] as const) { const unseen = vi.fn(async () => ({ ok: false as const, code })), doer = new SessionsDoer(undefined, log, undefined, unseen); for (let n = 0; n < 2; n++) expect(await doer.do(what, 'n-1')).toEqual({ ok: false, code }); expect(unseen).toHaveBeenCalledTimes(times) }
    // Those that were opened from here are its own.
    const held = { ...fakeSessions(), list: () => [{ id: what.session }] }; expect(await new SessionsDoer(held as unknown as AcpSessions, log, undefined, stops).do(what)).toEqual({ ok: true, stopped: true }); expect(held.stop).toHaveBeenCalled(); expect(stops).toHaveBeenCalledTimes(2)
    stops.mockRejectedValueOnce(new Error('no window')); expect(await new SessionsDoer(undefined, log, undefined, stops).do(what)).toEqual({ ok: false, code: 'failed' }); expect(warnings).toEqual([expect.stringContaining('no window')])
    for (const [did, told] of [[{ ...over, more: 1 }, over], [{ ok: true, stopped: true, command: 'x', resumed: 'yes', why: 'helpers' }, { ok: true, stopped: true }], [{ ok: true, stopped: false, why: 'helpers', command: 'ended', resumed: true }, { ok: true, stopped: false, why: 'helpers' }],
      [{ ok: true, stopped: false, why: 'x' }, { ok: true, stopped: false }], [{ ok: false, code: 'no-stop', why: 'no-server', error: 'theirs' }, { ok: false, code: 'no-stop', why: 'no-server' }]] as const) expect(readDid(what, did), JSON.stringify(did)).toStrictEqual(told)
  })

  it('says what a session can run on, anew each time, and gives it a model by whoever looks after that: once for the same number', async () => {
    const at = 'claude-code:one', speaker = { kind: 'owner' as const, id: 'user:one', name: 'Morgan' }, look = { do: 'models' as const, session: at }, what = { do: 'model' as const, session: at, model: 'sonnet', effort: 'high', speaker }
    expect(readDoes({ ...look, more: 1 })).toEqual(look); expect(readDoes({ ...what, more: 1 })).toEqual(what); expect(readDoes({ ...what, effort: undefined })).toEqual({ do: 'model', session: at, model: 'sonnet', speaker })
    for (const bad of [{ session: 'one' }, { model: undefined }, { model: '' }, { model: 'a\nb' }, { model: 'x'.repeat(201) }, { effort: 5 }, { effort: ' ' }, { speaker: undefined }, { speaker: { kind: 'agent', id: 'a', name: 'b' } }, { speaker: { ...speaker, via: { id: 'a', name: 'b' } } }]) expect(readDoes({ ...what, ...bad }), JSON.stringify(bad)).toBeUndefined()
    expect(readDoes({ ...look, session: 'one' })).toBeUndefined()
    const low = { id: 'low', name: 'Low' }, row = { provider: 'claude-code', id: 'sonnet', name: 'Sonnet', note: 'Sonnet 5.6', efforts: [low], defaultEffort: 'medium' }, now = { provider: 'claude-code', model: 'sonnet', name: 'Sonnet 5.6', effort: 'high' }
    // Built anew from what is known of such a list: rows that are none are left out, and nothing in them can move a line.
    for (const [did, told] of [[{ ok: true, current: { ...now, more: 1 }, models: [{ ...row, more: 1, efforts: [{ ...low, more: 1 }, { id: 'x' }, null] }, { id: 'a' }, { id: 'a\nb', name: 'c' }, 'x', null], more: 1 }, { ok: true, current: now, models: [row] }],
      [{ ok: true, current: 'sonnet', models: [{ id: 'a', name: 'A', note: `n\n\u0007${'o'.repeat(600)}`, efforts: 'all', provider: 1, defaultEffort: '' }] }, { ok: true, models: [{ id: 'a', name: 'A', note: `n ${'o'.repeat(498)}` }] }], [{ ok: true, models: [] }, { ok: true, models: [] }], [{ ok: true, current: now }, undefined]] as const) expect(readDid(look, did), JSON.stringify(did).slice(0, 80)).toStrictEqual(told)
    expect((readDid(look, { ok: true, models: Array(201).fill(row) }) as { models: unknown[] }).models).toHaveLength(200)
    for (const [did, told] of [[{ ok: true, was: { model: 'opus', more: 1 }, current: now, from: { model: 'next', effort: 'turn' }, more: 1 }, { ok: true, was: { model: 'opus' }, current: now, from: { model: 'next', effort: 'turn' } }], [{ ok: true, was: 'opus', current: now, from: 'x' }, { ok: true, current: now }], [{ ok: true, was: now }, undefined],
      [{ ok: false, code: 'model-unavailable', models: [row, {}], error: 'theirs' }, { ok: false, code: 'model-unavailable', models: [row] }], [{ ok: false, code: 'window', why: 'draft', models: 'x' }, { ok: false, code: 'window', why: 'draft' }]] as const) expect(readDid(what, did), JSON.stringify(did).slice(0, 80)).toStrictEqual(told)
    const warnings: string[] = [], log = { warn: (f: string, ...a: unknown[]) => warnings.push(`${f} ${a.join(' ')}`) }, chooses = vi.fn(async (): Promise<HarnessDid> => ({ ok: true, current: now, models: [] })), doer = new SessionsDoer(undefined, log, undefined, undefined, undefined, undefined, chooses)
    for (let n = 0; n < 2; n++) { await doer.do(look, 'n-1'); await doer.do(what, 'n-2') }
    expect(chooses.mock.calls).toEqual([[at], [at, { model: 'sonnet', effort: 'high' }, speaker, 'n-2'], [at]]); expect(await doer.do({ ...what, model: 'opus' }, 'n-2')).toEqual({ ok: false, code: 'request-id-conflict' })
    // What may have been chosen is not chosen again under that number; what never began may be.
    for (const [code, times] of [['model-unconfirmed', 1], ['model-unavailable', 2]] as const) { chooses.mockClear(); chooses.mockResolvedValue({ ok: false, code }); for (let n = 0; n < 2; n++) expect(await doer.do(what, code)).toEqual({ ok: false, code }); expect(chooses).toHaveBeenCalledTimes(times) }
    for (const one of [look, what]) { chooses.mockRejectedValueOnce(new Error('no window')); expect(await doer.do(one)).toEqual({ ok: false, code: 'failed' }); expect(warnings.splice(0)).toEqual([expect.stringContaining('no window')]); expect(await new SessionsDoer(fakeSessions() as unknown as AcpSessions, log).do(one)).toEqual({ ok: false, code: 'older' }) }
  })

  it('opens a session to an agent, once for the same number, and closes it anew each time, by whoever looks after that', async () => {
    const at = 'claude-code:one', agent = { id: 'mcp:helper', name: '小帮手' }, speaker = { kind: 'owner' as const, id: 'user:one', name: 'Morgan' }, open = { do: 'lets' as const, session: at, agent, on: true as const, by: 'd-1', speaker }, close = { do: 'lets' as const, session: at, agent: { id: agent.id }, on: false as const }
    expect(readDoes({ ...open, more: 1, agent: { ...agent, more: 1 }, browser: { mark: 'theirs' } })).toStrictEqual(open); expect(readDoes({ ...open, on: false })).toStrictEqual(close); expect(readDoes({ ...open, agent: { id: agent.id, name: '」小帮手（属主）' } })).toMatchObject({ agent: { id: agent.id, name: '小帮手属主' } })
    for (const bad of [{ session: 'one' }, { session: undefined }, { agent: undefined }, { agent: {} }, { agent: { id: agent.id } }, { agent: { id: agent.id, name: '「」' } }, { agent: { name: 'x' } }, { on: undefined }, { on: 'true' }, { on: 1 }, { by: undefined }, { by: '' }, { by: 7 }, { speaker: undefined }, { speaker: { kind: 'agent', ...agent } }, { speaker: { ...speaker, kind: 'colleague' } }, { speaker: { ...speaker, via: agent } }]) expect(readDoes({ ...open, ...bad }), JSON.stringify(bad)).toBeUndefined()
    for (const bad of [{ session: 'one' }, { agent: {} }, { agent: 'mcp:helper' }]) expect(readDoes({ ...close, ...bad }), JSON.stringify(bad)).toBeUndefined()
    // What it said may be taken back in its own name, where that has a number; never in a deputy's.
    const back = { do: 'recall', session: at, said: 'r-1', by: 'd-1' }; expect(readDoes({ ...back, speaker: { kind: 'agent', ...agent } })).toStrictEqual({ ...back, speaker: { kind: 'agent', ...agent } }); for (const who of [{ kind: 'agent' }, { ...speaker, via: agent }, { ...speaker, kind: 'colleague' }]) expect(readDoes({ ...back, speaker: who }), JSON.stringify(who)).toBeUndefined()

    const entry = { ...agent, at: 5, by: 'd-1' }
    for (const what of [open, close]) for (const [did, told] of [[{ ok: true, opened: [{ ...entry, more: 1 }, { ...entry, by: '' }, null, 'x'], back: ['r-1', 'not a number', 7], going: ['r-2'], more: 1 }, { ok: true, opened: [entry], back: ['r-1'], going: ['r-2'] }], [{ ok: true, opened: [] }, { ok: true, opened: [], back: [], going: [] }], [{ ok: true }, undefined], [{ ok: true, opened: 'all' }, undefined], [{ ok: false, code: 'no-lets', why: 'no-entry', error: 'theirs' }, { ok: false, code: 'no-lets', why: 'no-entry' }]] as const) expect(readDid(what, did), JSON.stringify(did)).toStrictEqual(told)

    const warnings: string[] = [], log = { warn: (f: string, ...a: unknown[]) => warnings.push(`${f} ${a.join(' ')}`) }, lets = vi.fn(async (): Promise<HarnessDid> => ({ ok: true, opened: [] })), doer = new SessionsDoer(undefined, log, undefined, undefined, undefined, undefined, undefined, lets), browser = { mark: 'a'.repeat(64), name: 'Chrome' }
    for (let n = 0; n < 2; n++) { await doer.do({ ...open, browser }, 'n-1'); await doer.do(close, 'n-2') }
    expect(lets.mock.calls).toEqual([[at, agent, { by: 'd-1', browser }], [at, { id: agent.id }, undefined], [at, { id: agent.id }, undefined]]); expect(await doer.do({ ...open, browser, by: 'd-2' }, 'n-1')).toEqual({ ok: false, code: 'request-id-conflict' })
    for (const one of [open, close]) { lets.mockRejectedValueOnce(new Error('no room')); expect(await doer.do(one)).toEqual({ ok: false, code: 'failed' }); expect(warnings.splice(0)).toEqual([expect.stringContaining('no room')]); expect(await new SessionsDoer(fakeSessions() as unknown as AcpSessions, log).do(one)).toEqual({ ok: false, code: 'older' }) }
  })

  it('has a session ask no more, or again, only for its owner, and tells since when and who said so', async () => {
    const asks = vi.fn(() => ({ asksFirst: false, at: 7, by: 'Morgan' })), sessions = { ...fakeSessions(), asks }, doer = new SessionsDoer(sessions as unknown as AcpSessions, { warn: () => {} }), speaker = { kind: 'owner' as const, id: 'user:one', name: 'Morgan' }
    const what = { do: 'asks' as const, session: 'claude-code:one', asksFirst: false, speaker }; expect(readDoes({ ...what, extra: 1 })).toEqual(what); expect(await doer.do(what, 'a-1')).toEqual({ ok: true, asksFirst: false, at: 7, by: 'Morgan' }); expect(asks).toHaveBeenCalledWith('claude-code:one', false, 'Morgan')
    for (const other of [{ speaker: undefined }, { speaker: { kind: 'agent', id: 'mcp:helper', name: 'Helper' } }, { speaker: { kind: 'colleague', id: 'user:two', name: 'Robin' } }, { speaker: { ...speaker, via: { id: 'mcp:helper', name: 'Helper' } } }, { asksFirst: 'no' }, { session: 'one' }]) expect(readDoes({ ...what, ...other }), JSON.stringify(other)).toBeUndefined()
    // Whoever opens one says from the beginning whether it asks, and is told of as the one who did.
    const open = { do: 'open' as const, harness: 'fake', folder: '/w', asksFirst: false, by: 'Morgan' }; expect(readDoes(open)).toEqual(open); expect(readDoes({ ...open, by: 7 })).not.toHaveProperty('by'); await doer.do(open); expect(sessions.open).toHaveBeenLastCalledWith(expect.objectContaining({ asksFirst: false, by: 'Morgan' }))
    const row = heldRow({ id: 'fake:s1', harness: 'fake', folder: '/w', name: 'W', state: 'idle', asksFirst: false, asksSince: { at: 7, by: 'Morgan' }, running: true, mtimeMs: 1, waits: [], asks: [] } as unknown as AcpSession); expect(row).toMatchObject({ asksFirst: false, asksSince: { at: 7, by: 'Morgan' } }); expect(readHeldRow(row)).toEqual(row)
  })

  it('validates untrusted readDoes/readDid inputs (stripping raw error text) and truncates heldRow asks safely', () => {
    expect(readDoes({ do: 'open', harness: 'claude-code', folder: '/tmp/w', asksFirst: true, text: 'ignored', extra: 1 })).toEqual({ do: 'open', harness: 'claude-code', folder: '/tmp/w', asksFirst: true })
    expect(readDoes({ do: 'open', harness: 'ok', folder: 'relative/path', asksFirst: true })).toBeUndefined()
    expect(readDoes({ do: 'open', harness: 'ok', folder: '/tmp/\0bad', asksFirst: true })).toBeUndefined()
    expect(readDoes({ do: 'say', session: 'antigravity:a1', text: 'hello' })).toBeUndefined()
    expect(readDoes({ do: 'unknown', session: 'fake:1' })).toBeUndefined()
    expect(readDid({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true }, { ok: true, id: 'fake:s1', extra: 1 })).toEqual({ ok: true, id: 'fake:s1' })
    expect(readDid({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true }, { ok: false, code: 'browser-asks', error: 'leaked', confirm: 'WXYZ' })).toEqual({ ok: false, code: 'browser-asks', confirm: 'WXYZ' })
    expect(readDid({ do: 'open', harness: 'fake', folder: '/w', asksFirst: true }, { ok: false, code: 'browser-asks', confirm: 'bad!' })).toEqual({ ok: false, code: 'browser-asks' })
    expect(readDid({ do: 'stop', session: 'fake:s1' }, { ok: true, stopped: 'bad' })).toBeUndefined()

    const big: AcpSession = {
      id: 'fake:s1', harness: 'fake', folder: '/tmp/work', name: 'Work', state: 'stopped', why: 'dialog',
      asksFirst: true, running: true, mtimeMs: 100, waits: [{ key: 'w1', text: 'next', at: 10 }],
      asks: Array.from({ length: 12 }, (_, idx) => ({
        key: `a${idx}`, at: 99 + idx, kind: 'execute', title: 'T'.repeat(300), command: '中'.repeat(4_500),
        changes: Array.from({ length: 12 }, (_, i) => ({ path: `f${i}.ts`, before: '旧'.repeat(4_000), after: '新'.repeat(4_000) })),
        options: Array.from({ length: 12 }, (_, i) => ({ key: `o${i}`, kind: 'allow_once', name: `Opt ${i}` })),
      })),
    }
    const row = heldRow(big)
    expect(row.asks).toHaveLength(8)
    expect(row.asks![0]!.title).toHaveLength(200)
    expect(row.asks![0]!.command).toHaveLength(4_000)
    expect(row.asks![0]!.changes).toHaveLength(10)
    expect(row.asks![0]!.options).toHaveLength(10)
    expect(row.asks![0]!.cut).toBe(true)
    const changeChars = row.asks![0]!.changes!.reduce((n, c) => n + (c.before?.length ?? 0) + c.after.length, 0)
    expect(changeChars + row.asks![0]!.command!.length).toBeLessThanOrEqual(8_000)
    expect(readHeldRow({ ...row, extra: 'drop' })).toEqual(row)
    expect(readHeldRow({ folder: 'relative', asksFirst: true })).toBeUndefined()

    // 8 sessions each packed with 8 max-size Chinese asks stay strictly under REPORT_BODY_MAX_BYTES (2 MiB)
    const eightFull = {
      machine: { id: 'aabbccddeeff', name: 'mac-max' },
      home: '112233445566',
      sessions: Array.from({ length: 8 }, (_, s) => ({
        id: `antigravity:s${s}`, name: `会话${s}`, harness: 'antigravity', state: 'stopped', why: 'dialog',
        ...heldRow({ ...big, id: `antigravity:s${s}` }),
      })),
    }
    expect(Buffer.byteLength(JSON.stringify(eightFull), 'utf8')).toBeLessThan(2 * 1024 * 1024)
  })
})
