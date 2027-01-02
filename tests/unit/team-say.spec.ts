// @vitest-environment node
/** What is kept of one sentence to several, and who gets it when it is asked for again. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { further, lookFor, SAID_KEEP_MAX, SAID_KEEP_MS, SaidBook, SayingNow, sayToSeveral, standsAt, wentIn, type Outcome, type SaidToSeveral, type SayAsked, type SayDeps } from '../../src/team-say.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const place = (): string => { const dir = mkdtempSync(join(tmpdir(), 'team-say-')); dirs.push(dir); return join(dir, 'team-say.json') }

const member = (handle: string, session?: string) => ({ handle, name: handle, harness: 'codex', joined: true, live: true, ...(session === undefined ? {} : { session }) })
const asked = (more: Partial<SayAsked> = {}): SayAsked => ({ by: 'Morgan', team: { name: 'team', team: 'dsh/team', members: [member('dsh/one', 'session-1'), member('dsh/two', 'codex:2'), member('dsh/cli')] } as never, to: ['dsh/one', 'dsh/two', 'dsh/cli'], text: 'count the lids', mode: undefined, requestId: 'r-1', delegate: null, ...more })
const deps = (path = place(), now = (): number => 1_000) => {
  const session = vi.fn(async (_session: string, _task: string): Promise<Outcome> => ({ state: 'sent' })), mail = vi.fn(async (_handle: string, _task: string): Promise<Outcome> => ({ state: 'sent' }))
  return { path, book: new SaidBook(path, message => { throw new Error(message) }, now), session, mail, deposited: (handle: string) => handle === 'dsh/cli', speaks: () => true, homeOf: async () => undefined, now } satisfies SayDeps & { path: string }
}
const states = (said: unknown): string[] => (said as SaidToSeveral).members.map(one => one.state)

describe('one sentence to several', () => {
  it('goes again only to those it did not reach, and never to one that may have it', async () => {
    const d = deps(), running: SayingNow = new SayingNow()
    d.session.mockResolvedValueOnce({ state: 'failed', code: 'machine-silent' }).mockRejectedValueOnce(new Error('cut off'))
    const first = await sayToSeveral(d, running, asked()) as SaidToSeveral; expect(states(first)).toEqual(['failed', 'unsure', 'sent']); expect(running.size).toBe(0)
    const again = await sayToSeveral(d, running, asked()) as SaidToSeveral; expect(states(again)).toEqual(['sent', 'unsure', 'sent']); expect(again.id).toBe(first.id)
    // Under the number it had.
    expect(d.session.mock.calls.map(([session]) => session)).toEqual(['session-1', 'codex:2', 'session-1']); expect(d.session.mock.calls[2]![1]).toBe(d.session.mock.calls[0]![1]); expect(d.mail).toHaveBeenCalledTimes(1)
    await sayToSeveral(d, running, asked()); expect(d.session).toHaveBeenCalledTimes(3)
    // Two at once are one, and both hear what came of it.
    const both = await Promise.all([1, 2].map(async () => await sayToSeveral(d, running, asked({ requestId: 'r-2', to: ['dsh/one', 'dsh/cli'] })))); expect(both.map(states)).toEqual([['sent', 'sent'], ['sent', 'sent']]); expect(d.session).toHaveBeenCalledTimes(4)
    // The same number of somebody else is another sentence.
    expect((await sayToSeveral(d, running, asked({ delegate: 'other' })) as SaidToSeveral).id).not.toBe(first.id)
  })

  it('has each down as one that may have it before the first is told, so that a host that ends then sends it to none twice', async () => {
    const d = deps(); let seen: string[] = []
    d.session.mockImplementation(async () => { seen = Object.values(JSON.parse(readFileSync(d.path, 'utf8')) as Record<string, unknown>).flatMap(states); return { state: 'sent' } })
    await sayToSeveral(d, new SayingNow(), asked({ to: ['dsh/one'] })); expect(seen).toEqual(['unsure'])
    writeFileSync(d.path, readFileSync(d.path, 'utf8').replace('"state":"sent"', '"state":"unsure"')); const next = deps(d.path)
    expect(states(await sayToSeveral(next, new SayingNow(), asked({ to: ['dsh/one'] })))).toEqual(['unsure']); expect(next.session).not.toHaveBeenCalled()
  })

  it('forgets a sentence after three days and keeps the newest ones, and takes nothing from a file that is none', async () => {
    let now = 1_000; const d = deps(place(), () => now), say = async (n: number): Promise<SaidToSeveral> => await sayToSeveral(d, new SayingNow(), asked({ to: ['dsh/cli'], requestId: `r-${String(n)}` })) as SaidToSeveral
    const first = await say(0); expect(d.book.talk('team')).toHaveLength(1); expect(d.book.talk('other')).toEqual([])
    now += SAID_KEEP_MS; expect(d.book.get(first.id)).toBeUndefined(); expect(d.book.talk('team')).toEqual([]); await say(1); expect(readFileSync(d.path, 'utf8')).not.toContain(first.id)
    for (let n = 2; n <= SAID_KEEP_MAX + 1; n++) await say(n); expect(d.book.talk('team')).toHaveLength(SAID_KEEP_MAX); expect((await say(SAID_KEEP_MAX + 1)).members[0]!.state).toBe('sent'); expect(d.mail).toHaveBeenCalledTimes(SAID_KEEP_MAX + 2)
    writeFileSync(d.path, JSON.stringify({ a: { id: 'a' }, b: null })); expect(new SaidBook(d.path, () => undefined).talk('team')).toEqual([])
  })

  it('is told to nobody when it cannot be written down who is, and may be sent once more then', async () => {
    const path = place(), d = { ...deps(path), book: new SaidBook(path, () => undefined, () => 1_000) }; mkdirSync(`${path}.tmp-${String(process.pid)}`)
    expect(await sayToSeveral(d, new SayingNow(), asked())).toMatchObject({ status: 503, code: 'not-kept', next: expect.stringMatching(/\S/) as string }); expect(d.session).not.toHaveBeenCalled(); expect(d.mail).not.toHaveBeenCalled(); expect(d.book.talk('team')).toEqual([])
    rmSync(`${path}.tmp-${String(process.pid)}`, { recursive: true }); expect(states(await sayToSeveral(d, new SayingNow(), asked()))).toEqual(['sent', 'sent', 'sent'])
  })

  it('sent once more to one leaves what became of the others meanwhile, and of that one', async () => {
    const d = deps(), over = { over: { at: 5, why: 'cancelled' as const } }; d.session.mockResolvedValueOnce({ state: 'failed', code: 'window', why: 'draft', confirm: 'ABCD' }); const first = await sayToSeveral(d, new SayingNow(), asked({ to: ['dsh/one', 'dsh/cli'] })) as SaidToSeveral; expect(first.members[0]).toMatchObject({ why: 'draft', confirm: 'ABCD' })
    d.session.mockImplementation(async () => { d.book.went(first.id, 'dsh/cli', over); d.book.went(first.id, 'dsh/one', { taken_at: 7 }); return { state: 'sent' } })
    for (const said of [await sayToSeveral(d, new SayingNow(), asked({ to: ['dsh/one', 'dsh/cli'] })) as SaidToSeveral, d.book.get(first.id)!, new SaidBook(d.path, () => undefined, d.now).get(first.id)!]) { expect(states(said)).toEqual(['sent', 'sent']); expect(said.members[0]).toMatchObject({ went: { taken_at: 7 } }); expect(said.members[0]).not.toHaveProperty('why') }
    expect(d.book.talk('team').map(one => one.state).sort()).toEqual(['dead', 'taken'])
  })

  it('is new to whoever reads on from the moment this host learnt of a change, not from when that was', async () => {
    let now = 1_000; const d = deps(place(), () => now); d.session.mockResolvedValueOnce({ state: 'failed' }); const { id } = await sayToSeveral(d, new SayingNow(), asked()) as SaidToSeveral, seqs = (): unknown[] => d.book.talk('team').map(({ to, seq, state }) => [to.handle, seq, state]); expect(seqs()).toEqual([['dsh/one', 1_000, 'dead'], ['dsh/two', 1_000, 'waiting'], ['dsh/cli', 1_000, 'waiting']]); expect(d.book.talk('team')[0]).toMatchObject({ why: 'failed' })
    now = 9_000; d.book.went(id, 'dsh/two', { taken_at: 2_000, done_at: 3_000 }); now = 9_500; d.book.went(id, 'dsh/two', { taken_at: 2_000, done_at: 3_000 }); await sayToSeveral(d, new SayingNow(), asked())
    expect(seqs()).toEqual([['dsh/one', 9_500, 'waiting'], ['dsh/two', 9_000, 'done'], ['dsh/cli', 1_000, 'waiting']])
  })

  it('goes out of the file by itself, and a look leaves that as it is', async () => {
    let now = 1_000; const d = deps(place(), () => now); await sayToSeveral(d, new SayingNow(), asked()); now += SAID_KEEP_MS; expect(d.book.talk('team')).toEqual([]); expect(readFileSync(d.path, 'utf8')).toContain('count the lids'); d.book.tidy(); expect(readFileSync(d.path, 'utf8')).toBe('{}')
    now = 1_000; await sayToSeveral(d, new SayingNow(), asked()); now += SAID_KEEP_MS; new SaidBook(d.path, () => undefined, () => now); expect(readFileSync(d.path, 'utf8')).toBe('{}')
  })

  it('is looked for in a session back to when it was said, and nobody knows where it stands on no page', async () => {
    const MIN = 60_000, T = 100 * MIN, user = (request_id: string, time: number) => ({ type: 'user/message', time, data: { source: { request_id } } }), end = { type: 'turn/end', time: T + 2, data: {} }, pages: Record<string, object> = { newest: { events: [user('later', T + 9)], next: 50, queued: [] }, 50: { events: [user('t', T + 1), end], next: 20 }, 20: { events: [user('old', T - 11 * MIN)], next: 10 }, 10: { events: [], next: 5 } }
    const page = vi.fn(async (before?: number) => pages[before ?? 'newest'] as never); expect(await lookFor(page, 't', T, 9)).toEqual({ taken_at: T + 1, done_at: T + 2 }); expect(page.mock.calls).toEqual([[undefined], [50]])
    page.mockClear(); expect(await lookFor(page, 'gone', T, 9)).toEqual({ unsure: true }); expect(page.mock.calls).toEqual([[undefined], [50], [20]])
    // One that cannot be read now says nothing of it, and a log without end is not read for ever.
    expect(await lookFor(async before => before === undefined ? pages.newest as never : undefined, 't', T, 9)).toBeUndefined(); const long = vi.fn(async () => ({ events: [user('x', T)], next: 1 }) as never); expect(await lookFor(long, 't', T, 9)).toEqual({ unsure: true }); expect(long).toHaveBeenCalledTimes(20)
  })

  it('goes only forward: a look that found less, or ended later than a newer one, takes nothing back', async () => {
    const d = deps(), { id } = await sayToSeveral(d, new SayingNow(), asked()) as SaidToSeveral, over = { over: { at: 5, why: 'cancelled' as const } }, done = { taken_at: 1, done_at: 2 }
    for (const [was, now, left] of [[over, {}, over], [over, { unsure: true }, over], [done, { taken_at: 1 }, done], [{ taken_at: 1 }, { unsure: true }, { taken_at: 1 }], [{ taken_at: 1 }, {}, { taken_at: 1 }], [{ taken_at: 1 }, done, done], [{ unsure: true }, {}, {}], [{}, { unsure: true }, { unsure: true }], [{}, over, over], [undefined, { taken_at: 1 }, { taken_at: 1 }]] as const) expect(further(was, now), JSON.stringify([was, now])).toEqual(left)
    expect(d.book.went(id, 'dsh/two', over)).toEqual(over); expect(d.book.went(id, 'dsh/two', {})).toEqual(over); expect(d.book.talk('team').find(one => one.to.handle === 'dsh/two')).toMatchObject({ state: 'dead', why: 'cancelled' })
  })

  it('tells by the newest page of a session how far it came there', () => {
    const user = (request_id: string, time: number) => ({ type: 'user/message', time, data: { source: { request_id } } }), page = (events: object[], more: object = {}) => ({ events, ...more }) as never, words = { type: 'assistant/message', time: 30, data: {} }
    expect(wentIn(page([]), 't', 99)).toBeUndefined(); expect(wentIn(page([], { queued: [{ said: 't' }] }), 't', 99)).toEqual({}); expect(wentIn(page([user('other', 1), words]), 't', 99)).toBeUndefined()
    expect(wentIn(page([user('t', 10), words], { now: { state: 'working' } }), 't', 99)).toEqual({ taken_at: 10 }); expect(wentIn(page([user('t', 10), words], { now: { state: 'idle' } }), 't', 99)).toEqual({ taken_at: 10, done_at: 30 })
    expect(wentIn(page([user('t', 10), words, { type: 'turn/end', time: 40, data: {} }, user('later', 50)]), 't', 99)).toEqual({ taken_at: 10, done_at: 40 })
    expect([{ unsure: true as const }, {}, { taken_at: 1, unsure: true as const }, { over: { at: 2, why: 'cancelled' as const } }, { taken_at: 1, done_at: 2 }].map(went => standsAt(went).state)).toEqual(['unsure', 'waiting', 'taken', 'dead', 'done'])
  })
})
