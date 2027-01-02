// @vitest-environment node
/** One sentence of the owner's to some of a team by name: `POST /__dsh_a2a/user/team/say`, `GET …/said` and `POST …/recall`. */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { known } from './owner-sessions.ts'
import { FAR, lab, ONE, TWO, type Row } from './team-lab.ts'

const OWNER = { kind: 'owner', id: 'user:one', name: 'Morgan' }
const waits = (who: { agent: { inbox: { nextStep: readonly unknown[]; nextTurn: readonly unknown[] } } }): Row[] => [...who.agent.inbox.nextStep, ...who.agent.inbox.nextTurn] as Row[]

describe('one sentence to some of a team', () => {
  it('goes to those that are named and to nobody else, under one number for the sentence and one for each; the same again sends nothing twice', async () => {
    const h = await lab({ beside: true, home: known() }), ops = await h.seat('ops', 'codex'), idle = await h.seat('idle', 'codex'); await ops.run('publish', '--owes'); await h.add(ops.handle, idle.handle, FAR.handle); const voice = h.token('session.owner-voice', 'session.read')
    const say = (more: object = {}): Promise<Row> => h.call('POST', 'user/team/say', { team: 'team', to: [TWO.handle, ops.handle], text: 'count the lids\nall of them', request_id: 'r-1', speaker: OWNER, ...more }, voice)
    for (const [more, status, code] of [[{ team: 'other' }, 404, 'unknown-team'], [{ to: [] }, 400, 'to'], [{ to: TWO.handle }, 400, 'to'], [{ text: ' ' }, 400, 'text'], [{ mode: 'stop' }, 400, 'mode'], [{ request_id: undefined }, 400, 'request-id'], [{ speaker: { kind: 'agent', id: 'mcp:helper', name: 'Helper' } }, 403, undefined], [{ speaker: undefined }, undefined, undefined]] as const) {
      const out = await say(more); expect(out.ok, JSON.stringify([more, out])).toBe(false); if (status !== undefined) expect(out.status, JSON.stringify(out)).toBe(status); if (code !== undefined) expect(out.code).toBe(code); expect(out.next, JSON.stringify(out)).toMatch(/\S/)
    }
    // One name that is none of theirs, and nobody hears of it.
    expect(await say({ to: [TWO.handle, 'dsh/99999999'] })).toMatchObject({ status: 409, code: 'not-in-team', unknown: ['dsh/99999999'] }); expect(waits(h.has)).toEqual([]); expect(existsSync(join(h.home, 'a2a', 'team-say.json'))).toBe(false)
    const first = await say(); expect(first).toEqual({ status: 200, ok: true, id: expect.stringMatching(/^said-/), sent: [{ to: TWO.handle, name: TWO.name, task: expect.any(String) }, { to: ops.handle, name: 'ops', task: expect.any(String) }], failed: [] })
    const [two, cli] = first.sent as [Row, Row]; expect(two.task).not.toBe(cli.task)
    const all = waits(h.has); expect(all).toHaveLength(1); expect(JSON.stringify(all[0])).toContain('count the lids\\nall of them'); expect(JSON.stringify(all[0])).toContain(two.task); expect(waits(h.asks)).toEqual([])
    // Twice at once or later, it is the same sentence; with other words or for others it is none.
    expect(await Promise.all([say(), say({ to: [ops.handle, TWO.handle] })])).toMatchObject([{ id: first.id }, { id: first.id }]); expect(waits(h.has)).toHaveLength(1)
    for (const more of [{ text: 'others' }, { to: [TWO.handle] }, { mode: 'queue' }]) expect(await say(more)).toMatchObject({ status: 409, code: 'request-id-conflict' })

    const said = async (id = first.id as string): Promise<Row> => h.call('GET', `user/team/said?id=${id}`, undefined, voice), states = async (): Promise<unknown[]> => ((await said()).members as Row[]).map(one => [one.to, one.state])
    expect(await said()).toMatchObject({ ok: true, id: first.id, team: 'team', at: expect.any(Number), members: [{ to: TWO.handle, name: TWO.name, task: two.task, state: 'waiting' }, { to: ops.handle, name: 'ops', task: cli.task, state: 'waiting' }] })
    await ops.run('inbox'); expect(await states()).toEqual([[TWO.handle, 'waiting'], [ops.handle, 'taken']]); await ops.run('receipt', cli.task as string, 'forty'); expect((await said()).members[1]).toMatchObject({ state: 'done', taken_at: expect.any(Number), receipt: { text: 'forty' } })
    // Its answer is the page's: it goes into nobody's conversation.
    expect(waits(h.asks)).toEqual([]); expect(waits(h.has)).toHaveLength(1)
    // In the team's talk it stands once for each, as the owner's, with the number that they share.
    const talk = (await h.call('GET', 'user/team?name=team')).messages as Row[]; expect(talk).toHaveLength(2); for (const one of talk) expect(one).toMatchObject({ said: first.id, from: { name: 'Morgan', kind: 'owner' }, text: 'count the lids\nall of them' }); expect(talk.find(one => one.task === cli.task)).toMatchObject({ state: 'done', receipt: { text: 'forty' } })

    // Taken back from the one that has not read it, and from nobody else.
    const back = (more: object = {}): Promise<Row> => h.call('POST', 'user/team/recall', { id: first.id, speaker: OWNER, ...more }, voice)
    expect(await back({ to: [ONE.handle] })).toMatchObject({ status: 400, code: 'to' }); expect(await back({ speaker: { kind: 'agent', id: 'mcp:helper', name: 'Helper' } })).toMatchObject({ ok: false }); expect(await back({ id: 'said-0' })).toMatchObject({ status: 404, code: 'unknown-said' }); expect(waits(h.has)).toHaveLength(1)
    for (let i = 0; i < 2; i++) expect((await back()).members).toEqual([{ to: TWO.handle, name: TWO.name, recalled: true }, { to: ops.handle, name: 'ops', recalled: false, why: 'read' }])
    expect(waits(h.has)).toEqual([]); expect((await said()).members[0]).toMatchObject({ state: 'dead', why: 'cancelled' })
    // From a mailbox, too; what is for another host is said there, and a mailbox takes no more than it holds.
    const mixed = await say({ to: [idle.handle, FAR.handle], request_id: 'r-2', text: 'never mind' }); expect(mixed).toMatchObject({ ok: true, sent: [{ to: idle.handle }], failed: [{ to: FAR.handle, code: 'other-host' }] })
    for (let i = 0; i < 2; i++) expect((await back({ id: mixed.id, to: [idle.handle] })).members).toEqual([{ to: idle.handle, name: 'idle', recalled: true }]); expect(JSON.stringify(h.node.ctx.get('a2a') ?? '')).not.toContain('never mind')
    expect(await say({ to: [idle.handle], request_id: 'r-3', text: 'x'.repeat(4001) })).toMatchObject({ ok: true, sent: [], failed: [{ to: idle.handle, code: 'too-long' }] })
    // It is the owner's: kept for this user only, in no state and in no line of the audit.
    const file = join(h.home, 'a2a', 'team-say.json'); expect(statSync(file).mode & 0o777).toBe(0o600); expect(readFileSync(file, 'utf8')).toContain('count the lids'); expect(JSON.stringify(await h.state())).not.toMatch(/count the lids|never mind|forty/); expect(JSON.stringify(h.audit())).not.toContain('count the lids')
  }, 60_000)

  it('is for the owner, and for a delegate that brings their words; whoever may only read sees how far it came of what it said itself', async () => {
    const h = await lab(), reads = h.token('session.read'), voice = h.token('session.owner-voice'), body = { team: 'team', to: [TWO.handle], text: 'hello', request_id: 'r-1', speaker: OWNER }
    expect(await h.call('POST', 'user/team/say', body, reads)).toMatchObject({ status: 403 }); expect(await h.call('POST', 'user/team/recall', { id: 'said-1', speaker: OWNER }, reads)).toMatchObject({ status: 403 }); expect(waits(h.has)).toEqual([])
    const { id } = await h.call('POST', 'user/team/say', body, voice); expect(await h.call('GET', `user/team/said?id=${String(id)}`, undefined, reads)).toMatchObject({ status: 404, code: 'unknown-said' })
    expect(id).toMatch(/^said-/); expect(await h.call('GET', 'user/team/say')).toMatchObject({ status: 405 }); expect(await h.call('POST', 'user/team/said', {})).toMatchObject({ status: 405 })
  }, 30_000)

  it('goes into the window of a member with what brought it; one that was not reached gets it later, one that may have it does not', async () => {
    const h = await lab(), SESSION = '11111111-2222-4333-8444-555555555555', ID = '0123456789ab', HOME = 'ba9876543210', browser = { id: 'k'.repeat(43), name: 'Chrome' }, seat = await h.seat('win', 'claude-code', { CLAUDE_CODE_SESSION_ID: SESSION }), voice = h.token('session.owner-voice', 'session.read'), reports = h.token('session.report'); await h.add(seat.handle)
    const report = (more: object): Promise<Row> => h.call('POST', 'user/sessions', { machine: { id: ID, name: 'a small box' }, home: HOME, sessions: [{ id: `claude-code:${SESSION}`, name: 'win', harness: 'claude-code', state: 'idle', ...more }] }, reports), asks = (): Promise<Row> => h.call('GET', `user/sessions/asked?machine=${ID}&home=${HOME}&for=say`, undefined, reports)
    const say = (request_id: string): Promise<Row> => h.call('POST', 'user/team/say', { team: 'team', to: [seat.handle], text: 'count the lids', request_id, speaker: OWNER, browser }, voice), told = async (request_id: string, said: object): Promise<[Row, Row]> => { const next = asks(); await vi.waitFor(async () => { expect(((await h.call('GET', 'user/sessions')).sessions as Row[]).find(one => one.id === `claude-code:${SESSION}`)?.can).toContain('say') }); const answer = say(request_id), { ask } = await next; await h.call('POST', 'user/sessions/asked', { ask: ask.id, said }, reports); return [await answer, ask as Row] }
    expect(await report({ say: true })).toMatchObject({ ok: true }); expect(await say('r-1')).toMatchObject({ ok: true, sent: [], failed: [{ to: seat.handle, code: 'machine-silent', next: expect.stringMatching(/\S/) as string }] })
    const [came, ask] = await told('r-1', { delivered: 'steered' }); expect(came).toMatchObject({ sent: [{ to: seat.handle }], failed: [] }); expect(came.sent[0]).not.toHaveProperty('state'); expect(ask).toMatchObject({ text: 'count the lids', browser: { name: 'Chrome' }, speaker: OWNER })
    expect((await told('r-2', { code: 'browser-asks', confirm: 'ABCD' }))[0]).toMatchObject({ sent: [], failed: [{ code: 'browser-asks', confirm: 'ABCD' }] }); expect((await told('r-3', { code: 'window', why: 'draft' }))[0]).toMatchObject({ sent: [], failed: [{ code: 'window', why: 'draft' }] })
    for (const [n, said] of [{ code: 'window', why: 'unsent' }, { code: 'failed' }, {}].entries()) { expect((await told(`u-${String(n)}`, said))[0], JSON.stringify(said)).toMatchObject({ sent: [{ to: seat.handle, state: 'unsure' }], failed: [] }); expect(await say(`u-${String(n)}`)).toMatchObject({ sent: [{ state: 'unsure' }] }) }
    // Where nothing can be typed it goes to its mailbox.
    await report({ mute: 'window' }); expect(await say('r-4')).toMatchObject({ sent: [{ to: seat.handle }], failed: [] }); expect(readFileSync(join(h.home, 'a2a', 'cli-deposits.json'), 'utf8')).toContain('count the lids')
  }, 60_000)

  it('is never told of as less than it was, nor as unread where nobody can tell', async () => {
    const h = await lab(), ID = '0123456789ab', HOME = 'ba9876543210', A = 'claude-code:a', browser = { id: 'k'.repeat(43), name: 'Chrome' }, seat = await h.seat('win', 'claude-code', { CLAUDE_CODE_SESSION_ID: 'a' }), box = await h.seat('box', 'codex'); await h.add(seat.handle, box.handle)
    const voice = h.token('session.owner-voice', 'session.read'), reports = h.token('session.report'), asks: Row[] = []; let on = true
    await h.call('POST', 'user/sessions', { machine: { id: ID, name: 'a small box' }, home: HOME, sessions: [{ id: A, name: 'a', harness: 'claude-code', state: 'idle', say: true, ways: { recall: true } }] }, reports)
    const hears = async (what: string): Promise<void> => { while (on) { const { ask, ok } = await h.call('GET', `user/sessions/asked?machine=${ID}&home=${HOME}${what}`, undefined, reports).catch(() => ({} as Row)); if (ask) asks.push(ask as Row); else if (ok !== true) return } }; for (const what of ['', '&for=say', '&for=does']) void hears(what)
    const next = async (is: (ask: Row) => boolean): Promise<Row> => await vi.waitFor(() => { const n = asks.findIndex(is); expect(n).toBeGreaterThanOrEqual(0); return asks.splice(n, 1)[0]! }, { timeout: 8_000 }), brings = (ask: Row, more: object): Promise<Row> => h.call('POST', 'user/sessions/asked', { ask: ask.id, ...more }, reports), page = (ask: Row): boolean => ask.text === undefined && ask.does === undefined
    const say = (request_id: string, to = seat.handle): Promise<Row> => h.call('POST', 'user/team/say', { team: 'team', to: [to], text: 'count the lids', request_id, speaker: OWNER, browser }, voice), said = async (id: unknown): Promise<Row> => (await h.call('GET', `user/team/said?id=${String(id)}`, undefined, voice)).members[0] as Row, back = (id: unknown): Promise<Row> => h.call('POST', 'user/team/recall', { id, speaker: OWNER, browser }, voice), talk = (after = 0): Promise<Row> => h.call('GET', `user/team?name=team&after=${String(after)}`)
    await vi.waitFor(async () => { expect(((await h.call('GET', 'user/sessions')).sessions as Row[]).find(one => one.id === A)?.can).toContain('say') })
    // Whoever reads on saw it on its way, and hears that it did not arrive. Taken back on its way, nobody can tell.
    const first = say('r-1'), way = await next(one => one.text !== undefined), seen = await talk(); expect(seen.messages).toMatchObject([{ state: 'unsure' }])
    const early = back((seen.messages as Row[])[0]!.said); await brings(await next(one => one.does !== undefined), { did: { ok: true, recalled: false, why: 'gone' } }); expect((await early).members).toMatchObject([{ recalled: false, why: 'unsure' }])
    await brings(way, { said: { code: 'window', why: 'draft' } }); expect(await first).toMatchObject({ failed: [{ why: 'draft' }] }); await vi.waitFor(async () => { expect((await talk(seen.seq as number)).messages).toMatchObject([{ state: 'dead', why: 'failed' }]) })
    // A machine that gives no page says nothing of what was read there; then it does.
    const again = say('r-1'); await brings(await next(one => one.text !== undefined), { said: { delivered: 'queued', until: 'turn' } }); const { id, sent } = await again, task = (sent as Row[])[0]!.task, queued = { page: { events: [], queued: [{ at: 1, said: task, request_id: task, text: 'count the lids' }] } }, look = async (answer: object): Promise<Row> => { const out = said(id); await brings(await next(page), answer); return await out }
    expect(await look({})).toMatchObject({ state: 'unsure' }); expect(await look(queued)).toMatchObject({ state: 'waiting' })
    // That page was on its way when it was taken back.
    const late = said(id), old = await next(page), recall = back(id); await brings(await next(one => one.does !== undefined), { did: { ok: true, recalled: true } }); expect((await recall).members).toMatchObject([{ recalled: true }]); await brings(old, queued); expect(await late).toMatchObject({ state: 'dead', why: 'cancelled' }); expect(((await talk()).messages as Row[]).find(one => one.said === id)).toMatchObject({ state: 'dead', why: 'cancelled' })
    // One that was looked for on its way, and was not there yet, is looked for again as soon as it came.
    const fourth = say('r-4'), ride = await next(one => one.text !== undefined), on4 = ((await talk()).messages as Row[]).at(-1)!, early4 = said(on4.said); await brings(await next(page), { page: { events: [], queued: [] } }); expect(await early4).toMatchObject({ state: 'unsure' })
    await brings(ride, { said: { delivered: 'queued', until: 'turn' } }); await fourth; expect(((await talk()).messages as Row[]).at(-1)).toMatchObject({ said: on4.said, state: 'waiting' })
    const there = said(on4.said); await brings(await next(page), { page: { events: [], queued: [{ at: 1, said: on4.task, request_id: on4.task, text: 'count the lids' }] } }); expect(await there).toMatchObject({ state: 'waiting' })
    // Of one that stands nowhere the pages are not gone through again at once.
    const third = say('r-3'); await brings(await next(one => one.text !== undefined), { said: { delivered: 'queued', until: 'turn' } }); const lost = said((await third).id); await brings(await next(page), { page: { events: [], queued: [] } }); expect(await lost).toMatchObject({ state: 'unsure' }); expect(await said((await third).id)).toMatchObject({ state: 'unsure' }); expect(asks.filter(page)).toEqual([]); on = false
    // Read and answered, and then its mailbox had no room for it any more.
    const mail = await say('m', box.handle); await box.run('inbox'); await box.run('receipt', (mail.sent as Row[])[0]!.task as string, 'forty'); for (let n = 0; n < 64; n++) await say(`m-${String(n)}`, box.handle); expect(await said(mail.id)).toMatchObject({ state: 'unsure' })
  }, 90_000)

  it('wakes a session that sleeps, and is not said there when the right to speak ended meanwhile', async () => {
    const h = await lab(), voice = h.token('session.owner-voice', 'session.read'), say = (request_id: string): Promise<Row> => h.call('POST', 'user/team/say', { team: 'team', to: [TWO.handle], text: 'good morning', request_id, speaker: OWNER }, voice), file = join(h.home, 'a2a', 'owner-delegates.json')
    h.unload(); expect(await say('r-1')).toMatchObject({ sent: [{ to: TWO.handle }], failed: [] }); expect(h.controller.resolveAgent).toHaveBeenCalledTimes(1); expect(waits(h.has)).toHaveLength(1)
    h.unload(); h.controller.resolveAgent.mockImplementationOnce(async () => { h.load(); writeFileSync(file, '{"delegates":[]}'); return { agent: h.has.agent } })
    expect(await say('r-2')).toMatchObject({ sent: [], failed: [{ to: TWO.handle, code: 'owner-proof' }] }); expect(waits(h.has)).toHaveLength(1)
  }, 60_000)
})
