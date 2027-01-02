// @vitest-environment node
/** Who is in the teams of a host, as its owner reads it (`GET /__dsh_a2a/user/teams`). With real hosts, and the shipped client where a CLI is a member. */
import { mkdirSync, readFileSync, renameSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { bootNode, reservePort } from './harness.ts'
import { ASKS, HAS, host } from './owner-sessions.ts'
import { far, FAR, lab, ONE, post, TWO, type Row } from './team-lab.ts'

const LAPTOP = { id: '0123456789ab', name: 'laptop' }, WAIT = { timeout: 20_000, interval: 50 }

describe('who is in the teams of a host', () => {
  it('stands there in the order they came, each with the id it has on the list of sessions as soon as that is known; roots are left out', async () => {
    const h = await lab({ beside: true }), ops = await h.seat('ops', 'claude-code', { CLAUDE_CODE_SESSION_ID: 'one' }), plain = await h.seat('plain', 'script'); await h.add(ops.handle, FAR.handle, plain.handle)
    const here = { harness: 'dsh', joined: true, live: true }, member = (at: Row): Row => { const { machine: _its, ...rest } = at; return rest }
    // The first look already tells of the other host as it is now.
    const [team, ...others] = await h.teams(); expect(others).toEqual([]); expect({ ...team, members: team!.members.map(member) }).toEqual({ name: 'team', team: 'dsh/canvas/team', members: [
      { ...ONE, session: ASKS, ...here }, { ...TWO, session: HAS, ...here }, { handle: ops.handle, name: 'ops', harness: 'claude-code', joined: true, live: true }, { ...FAR, harness: 'dsh', joined: true, live: true }, { handle: plain.handle, name: 'plain', harness: 'script', joined: true, live: true },
    ] })
    // Where the owner's list has that session it is told with it, and with the machine it runs on.
    await h.call('POST', 'user/sessions', { machine: LAPTOP, home: 'aabbccddeeff', sessions: [{ id: 'claude-code:one', name: 'writes the docs', harness: 'claude-code', state: 'idle' }] }, h.token('session.report'))
    expect((await h.teams())[0]!.members[2]).toEqual({ handle: ops.handle, name: 'ops', session: 'claude-code:one', machine: LAPTOP, harness: 'claude-code', joined: true, live: true })
    // One that sleeps, one whose host is gone, one that has signed off; a label; an empty team; and a root, which is no team of its own.
    h.unload(); await far.splice(0)[0]!.dispose(); await ops.run('revoke'); expect(await h.call('POST', 'canvas', { action: 'set-label', name: 'team', label: 'The boxes' })).toMatchObject({ ok: true }); for (const body of [{ action: 'create', name: 'empty' }, { action: 'create', name: 'all' }, { action: 'set-root', name: 'all', root: true }]) expect(await post(h.node, 'canvas', body)).toMatchObject({ ok: true })
    await vi.waitFor(async () => { const teams = await h.teams(); expect(teams.map(({ name, label, members }) => [name, label, members.map((one: Row) => [one.name, one.joined, one.live])])).toEqual([['team', 'The boxes', [[ONE.name, true, true], [TWO.name, true, false], [ops.handle, false, false], [FAR.name, true, false], ['plain', true, true]]], ['empty', undefined, []]]) }, WAIT)
  }, 60_000)

  it('is told though another host does not answer, after three seconds at most', async () => {
    const silent = createServer(() => {}); await new Promise<void>(go => { silent.listen(0, '127.0.0.1', go) })
    try { const h = await host({ peers: [`http://127.0.0.1:${String((silent.address() as { port: number }).port)}`], teamScope: false }), from = Date.now(); expect((await h.call('GET', 'user/teams')).teams).toMatchObject([{ name: 'team' }]); expect(Date.now() - from).toBeGreaterThan(2_900); expect(Date.now() - from).toBeLessThan(6_000) } finally { silent.closeAllConnections(); silent.close() }
  }, 30_000)

  it('tells that a CLI, here or of another host, has not signed in again', async () => {
    const h = await lab({ beside: true }), ops = await h.seat('ops', 'codex'), jay = await h.seat('jay', 'codex', {}, { base: far[0]!.baseUrl }); await h.add(ops.handle); expect(await post(h.node, 'canvas', { action: 'add-member', name: 'team', id: jay.handle, home: far[0]!.baseUrl })).toMatchObject({ ok: true })
    const live = async (): Promise<unknown> => (await h.teams())[0]!.members.slice(2).map((one: Row) => [one.name, one.joined, one.live]); expect(await live()).toEqual([['ops', true, true], ['jay', true, true]])
    const now = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 5 * 3_600_000); try { expect(await live()).toEqual([['ops', true, false], ['jay', true, false]]) } finally { vi.restoreAllMocks() }
  }, 60_000)

  it('is only looked at: a CLI whose time is over is told as away, and the book of deposits stays as it was', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'); await h.add(ops.handle); await h.teams(); const book = (): string => readFileSync(join(h.home, 'a2a', 'cli-deposits.json'), 'utf8'), before = book(), now = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 5 * 3_600_000); try { expect((await h.teams())[0]!.members[2]).toMatchObject({ name: 'ops', joined: true, live: false }); expect(book()).toBe(before) } finally { vi.restoreAllMocks() }
  }, 60_000)

  it('tells of a CLI what its own home says, also when another host has one of the same address', async () => {
    const own = await reservePort(), peers = [`http://127.0.0.1:${String(own)}`]; for (const [name, team] of [['X', 'xray'], ['Y', 'yoke']] as const) far.push(await bootNode({ name, session: name.toLowerCase(), team, port: await reservePort(), peers, sessionNodes: true, teamScope: false }))
    const h = await lab({ port: own }), id = '0123456789abcdef', at = async (base: string, harness: string) => { const its = await h.seat('jay', harness, {}, { base, publishes: false }); await its.run('init', 'jay', '--uuid', id, '--force', '--harness', harness, '--home', base); await its.run('publish'); return its }
    const [x, y] = far.map(({ baseUrl }) => baseUrl) as [string, string], real = await at(y, 'codex'); await at(x, 'script'); expect(await post(h.node, 'canvas', { action: 'add-member', name: 'team', id: `jay/${id}`, home: y })).toMatchObject({ ok: true })
    const jay = async (): Promise<Row> => (await h.teams())[0]!.members[2]; expect(await jay()).toEqual({ handle: `jay/${id}`, name: 'jay', harness: 'codex', joined: true, live: true }); await real.run('revoke'); await vi.waitFor(async () => { expect(await jay()).toEqual({ handle: `jay/${id}`, name: `jay/${id}`, joined: false, live: false }) }, WAIT)
  }, 60_000)

  it('tells of a CLI whose home the team does not say; whose key a card has is not told in the state', async () => {
    const own = await reservePort(), off = await reservePort(); far.push(await bootNode({ name: 'Y', session: 'y', team: 'yoke', port: await reservePort(), peers: [`http://127.0.0.1:${String(own)}`], sessionNodes: true, teamScope: false })); await post(far[0]!, 'join', { id: 'session-0123456789abcdef' })
    // While a linked host is away nobody can say that it has none of that address: then no home is kept.
    const h = await lab({ port: own, peers: [far[0]!.baseUrl, `http://127.0.0.1:${String(off)}`] }), jay = await h.seat('jay', 'codex', {}, { base: far[0]!.baseUrl }); await h.add(jay.handle)
    expect((await h.teams())[0]!.members.slice(2)).toEqual([{ handle: jay.handle, name: 'jay', harness: 'codex', joined: true, live: true }])
    const state = JSON.stringify(await h.call('GET', 'state')); expect(state).toContain('yoke/01234567'); expect(state).not.toContain('ownerRef')
  }, 60_000)

  it('names no machine for a session that two of them tell of', async () => {
    const h = await lab(), ops = await h.seat('ops', 'claude-code', { CLAUDE_CODE_SESSION_ID: 'one' }); await h.add(ops.handle)
    for (const n of ['0', '1']) await h.call('POST', 'user/sessions', { machine: { id: `${n}123456789ab`, name: `m${n}` }, home: `${n}abbccddeeff`, sessions: [{ id: 'claude-code:one', name: 'x', harness: 'claude-code', state: 'idle' }] }, h.token('session.report'))
    expect((await h.teams())[0]!.members[2]).toEqual({ handle: ops.handle, name: 'ops', harness: 'claude-code', joined: true, live: true })
  }, 60_000)

  it('is not told of the team of a superagent', async () => {
    const h = await host({ superagent: true }), names = async (): Promise<string[]> => ((await h.call('GET', 'user/teams')).teams as Row[]).map(({ name }) => name as string)
    for (const body of [{ action: 'remove-member', name: 'team', id: ASKS }, { action: 'create', name: 'two' }, { action: 'add-member', name: 'two', id: ASKS }]) expect(await post(h.node, 'canvas', body)).toMatchObject({ ok: true })
    expect(await names()).toEqual(['team', 'two']); expect(await h.call('POST', 'superagent/teams', { canvas: 'two', router: ASKS })).toMatchObject({ ok: true }); expect(await names()).toEqual(['team'])
  }, 30_000)

  it('is for the owner, and for a delegate that may see the list; each look is written down, and without that nothing is told', async () => {
    const h = await lab(); expect((await h.teams(h.token('session.list'))).map(({ name }) => name)).toEqual(['team']); expect(await h.call('GET', 'user/teams', undefined, h.token('session.read'))).toMatchObject({ status: 403 })
    expect(await h.call('POST', 'user/teams', {})).toMatchObject({ status: 405, ok: false, code: 'method' }); const bare = await fetch(`${h.node.baseUrl}/__dsh_a2a/user/teams`); expect(bare.status).toBeGreaterThan(400); expect(Object.keys(await bare.json() as object).sort()).toEqual(['code', 'error', 'next', 'ok'])
    expect(h.audit().map(({ action }) => action)).toEqual(['teams']); const lines = join(h.home, 'a2a', 'owner-delegates-audit.jsonl'); renameSync(lines, `${lines}.kept`); mkdirSync(lines)
    const told = await h.call('GET', 'user/teams'); expect(told).toMatchObject({ status: 503, ok: false, code: 'audit' }); expect(told.next).toMatch(/\S/); expect(told).not.toHaveProperty('teams')
  }, 30_000)
})
