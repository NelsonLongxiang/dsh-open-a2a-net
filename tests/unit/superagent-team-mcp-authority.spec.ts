/**
 * #690 re-review R1: a team MCP call's authority — the calling member, its running ticket and assignment, its seat, and its
 * team still offering the tool — is checked again after every wait and right before anything is sent. Real SuperagentHost,
 * real registered tool wrapper; generated node key, fake market and MCP transport.
 */
import { generateKeyPairSync, sign as edSign } from 'node:crypto'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { SeatSigner } from '../../src/superagent/host/seat-token.ts'
import { parseMcpServers, type McpTransport } from '../../src/superagent/host/team-mcp.ts'
import { TeamMcpTools } from '../../src/superagent/host/team-mcp-tools.ts'

const MARKET = 'https://market.example'
const pilotServer = { name: 'm', url: MARKET + '/mcp', marketYgl: { prefix: 'ygla', scope: 'bench:team-a' } }
const compatProperties = Object.fromEntries(['domain', 'action', 'query', 'name', 'body', 'scope'].map(key => [key, { type: 'string' }]))
const compatTools = ['ygla__read', 'ygla__write', 'ygla__trees', 'ygla__verify', 'other__read'].map(name => ({ name, inputSchema: { type: 'object', properties: compatProperties } }))
const { privateKey } = generateKeyPairSync('ed25519')
const signer: SeatSigner = { root: () => 'https://host.example', host: () => 'a1b2c3d4', sign: text => edSign(undefined, Buffer.from(text, 'utf8'), privateKey).toString('base64') }
type Def = { name: string; execute: (args: unknown, exec: { agent?: { id: unknown } }) => Promise<Record<string, unknown>> }

async function harness(members: string[] = ['session-a'], pilot?: { catalog?: typeof compatTools }) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  let local = ['session-r', ...members]
  // Tokens live 200 s (under the 5-minute refresh margin), so every call exchanges again: the exchange is where we hold it.
  let hold: Promise<void> | undefined
  let holdAfterCall = false
  let enteredHold: (() => void) | undefined
  let exchanges = 0
  const tokenFetch = async (_url: string, init: { body: string }) => {
    const req = JSON.parse(init.body) as { host: string; seat_id: string }
    exchanges++
    if (hold !== undefined && (!holdAfterCall || sent.some(s => s.method === 'tools/call'))) { enteredHold?.(); await hold }
    return { status: 200, headers: { get: () => null }, json: async () => ({ token: `tok-${String(exchanges)}`, token_type: 'Bearer', expires_in: 200, seat: { host: req.host, seat_id: req.seat_id } }) }
  }
  const sent: Array<{ method: string; tool?: string | undefined; args?: unknown; seat?: string | undefined }> = []
  const notes = new Map<string, string>()
  let refusedCalls = 0
  const transport: McpTransport = async (_url, headers, body) => {
    const req = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; arguments?: unknown } }
    sent.push({ method: req.method, tool: req.params?.name, args: req.params?.arguments, seat: headers['x-team-seat'] })
    if (req.method === 'tools/call' && refusedCalls > 0) { refusedCalls--; return { status: 401, headers: { get: () => null }, text: async () => '' } }
    let result: unknown = {}
    if (req.method === 'tools/list') {
      result = { tools: pilot === undefined ? [{ name: 'remove_record', inputSchema: { type: 'object', properties: {} } }] : pilot.catalog ?? compatTools }
    } else if (req.method === 'tools/call') {
      const args = req.params?.arguments as { scope?: string; body?: string } | undefined
      let text = 'removed'
      if (req.params?.name === 'ygla__write' && args?.scope !== undefined && args.body !== undefined) notes.set(args.scope, args.body)
      if (req.params?.name === 'ygla__read') text = notes.get(args?.scope ?? '') ?? 'no notes'
      result = { content: [{ type: 'text', text }] }
    }
    return { status: 200, headers: { get: (n: string) => n === 'mcp-session-id' ? 'sess-1' : n === 'content-type' ? 'application/json' : null }, text: async () => JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) }
  }
  const h = new SuperagentHost({
    home: mkdtempSync(join(tmpdir(), 'sa-mcp-auth-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
    canvasTeam: name => name === 'ops' ? { local, remote: [] } : undefined,
    seatSigner: signer, seatTokenFetch: tokenFetch as never, mcpTransport: transport,
  })
  const server = pilot === undefined ? { name: 'm', url: `${MARKET}/mcp`, transport: 'streamable-http' } : pilotServer
  expect(h.saveSettings({ canvas: 'ops', router: 'session-r', mcp: [server] }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('一件事') as { triggerId: string }
  expect(routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r' })).toMatchObject({ ok: true })
  await new Promise(r => setTimeout(r, 30))
  const running = h.executor.list()[0]!
  await h.mcp.refreshTools('m')
  const defs = new Map<string, Def>()
  const ctx = { tools: { register: (def: Def) => { defs.set(def.name, def); return () => { defs.delete(def.name) } } } }
  const teams = [h]
  const tools = new TeamMcpTools(ctx as never, id => teams.find(team => team.roleOf(id) !== undefined), () => teams, { warn: () => {} })
  tools.refresh()
  const def = defs.get('team__m__remove_record')!
  if (pilot === undefined) expect(def).toBeDefined()
  let release: (() => void) | undefined
  return {
    h, def, defs, running, sent, teams,
    held: (afterCall = false) => { holdAfterCall = afterCall; hold = new Promise<void>(r => { release = r }); return new Promise<void>(r => { enteredHold = r }) },
    release: () => { const r = release; hold = undefined; enteredHold = undefined; r?.() },
    refuseNextCall: (count = 1) => { refusedCalls = count },
    setLocal: (next: string[]) => { local = next },
    toolCalls: () => sent.filter(s => s.method === 'tools/call').length,
  }
}

describe('team MCP calling authority at dispatch (#690 re-review R1)', () => {
  it('same authority throughout: the call goes through (the success path stays)', async () => {
    const t = await harness()
    try {
      t.held()
      const pending = t.def.execute({}, { agent: { id: t.running.member } })
      t.release()
      expect(await pending).toMatchObject({ ok: true, result: expect.stringContaining('removed') })
      expect(t.toolCalls()).toBe(1)
    } finally { void t.h.stop() }
  })

  it('the ticket ends while the call waits for its seat token: refused, and no tools/call is sent', async () => {
    const t = await harness()
    try {
      t.held()
      const pending = t.def.execute({}, { agent: { id: t.running.member } })
      await new Promise(r => setTimeout(r, 5))
      // The member's own dropped report ends the ticket: it has no running binding any more.
      expect(t.h.report(t.running.member, { state: 'dropped', summary: '不做了' })).toMatchObject({ ok: true })
      t.h.pass()
      await new Promise(r => setTimeout(r, 10))
      expect(t.h.executor.bindingOf(t.running.member)).toBeUndefined()
      t.release()
      expect(await pending).toMatchObject({ ok: false, code: 'authority', error: expect.stringContaining('no-ticket') })
      expect(t.toolCalls()).toBe(0)
      expect(t.h.mcp.calls().at(-1)).toMatchObject({ outcome: 'refused' })
    } finally { void t.h.stop() }
  })

  it('the member is removed from the team while the call waits: refused, no tools/call', async () => {
    const t = await harness()
    try {
      t.held()
      const pending = t.def.execute({}, { agent: { id: t.running.member } })
      await new Promise(r => setTimeout(r, 5))
      t.setLocal(['session-r'])
      t.h.poolChanged()
      t.release()
      expect(await pending).toMatchObject({ ok: false, code: 'authority' })
      expect(t.toolCalls()).toBe(0)
    } finally { void t.h.stop() }
  })

  it('the member\'s seat moves to another member while the call waits: refused, no tools/call', async () => {
    const t = await harness(['session-a', 'session-b'])
    try {
      const seat = t.h.mcpSeatOf(t.running.member)!
      const other = t.running.member === 'session-a' ? 'session-b' : 'session-a'
      t.held()
      const pending = t.def.execute({}, { agent: { id: t.running.member } })
      await new Promise(r => setTimeout(r, 5))
      expect(t.h.named.moveSeat(seat, other)).toMatchObject({ ok: true })
      t.release()
      expect(await pending).toMatchObject({ ok: false, code: 'authority', error: expect.stringContaining('seat-changed') })
      expect(t.toolCalls()).toBe(0)
    } finally { void t.h.stop() }
  })

  it('a 401 on the call, then the ticket ends while the token is exchanged again: the retry is not sent', async () => {
    const t = await harness()
    try {
      t.refuseNextCall()
      // Hold only the retry's exchange: the one after the first tools/call was refused.
      t.held(true)
      const pending = t.def.execute({}, { agent: { id: t.running.member } })
      await new Promise(r => setTimeout(r, 5))
      expect(t.toolCalls()).toBe(1)
      expect(t.h.report(t.running.member, { state: 'dropped', summary: '不做了' })).toMatchObject({ ok: true })
      t.h.pass()
      await new Promise(r => setTimeout(r, 10))
      t.release()
      expect(await pending).toMatchObject({ ok: false, code: 'authority' })
      expect(t.toolCalls()).toBe(1)
    } finally { void t.h.stop() }
  })
})

describe('explicit market ygl pilot', () => {
  const readTool = 'team__m__ygla__read'
  const writeTool = 'team__m__ygla__write'
  const search = { domain: 'kb', action: 'search', query: 'example' }
  const add = { domain: 'kb', action: 'add', name: 'Example', body: 'Synthetic note' }

  it.each([['scope', false], ['scope', true], ['prefix', false], ['prefix', true]] as const)('rechecks the market %s after a pending token exchange (changed=%s)', async (field, changed) => {
    const t = await harness(undefined, {})
    try {
      const write = t.defs.get(writeTool)!, enteredTokenWait = t.held()
      const pending = write.execute(add, { agent: { id: t.running.member } })
      await enteredTokenWait
      expect(t.toolCalls()).toBe(0)
      const marketYgl = { ...pilotServer.marketYgl }
      if (changed) {
        if (field === 'scope') marketYgl.scope = 'bench:team-b'
        else marketYgl.prefix = 'yglb'
      }
      expect(t.h.saveSettings({ mcp: [{ ...pilotServer, marketYgl }] }, () => true)).toMatchObject({ ok: true })
      t.release()
      const out = await pending
      if (changed) {
        expect(out).toMatchObject({ ok: false, code: 'changed' })
        expect(t.toolCalls()).toBe(0)
        expect(t.h.mcp.calls().at(-1)).toMatchObject({ outcome: 'refused' })
      } else {
        expect(out).toMatchObject({ ok: true })
        expect(t.sent.filter(row => row.method === 'tools/call')).toEqual([
          expect.objectContaining({ tool: 'ygla__write', args: { ...add, scope: 'bench:team-a' }, seat: t.h.mcpSeatOf(t.running.member) }),
        ])
      }
    } finally { t.release(); await t.h.stop() }
  })

  it('uses separate seat authority and a fixed scope, and restricts the router to the compatibility read tool', async () => {
    const t = await harness(undefined, {})
    try {
      expect([...t.defs.keys()].sort()).toEqual([readTool, writeTool])
      const router = { agent: { id: 'session-r' } }
      const member = { agent: { id: t.running.member } }
      const read = t.defs.get(readTool)!
      const write = t.defs.get(writeTool)!
      expect(await read.execute(search, router)).toMatchObject({ ok: false })
      expect(t.h.saveSettings({ extraTools: { router: [readTool, writeTool] } }, () => true)).toMatchObject({ ok: true })
      expect(await write.execute(add, router)).toMatchObject({ ok: false, code: 'not-member' })
      expect(await read.execute(search, router)).toMatchObject({ ok: true, result: expect.stringContaining('no notes') })
      expect(await write.execute(add, member)).toMatchObject({ ok: true })
      expect(await read.execute(search, member)).toMatchObject({ ok: true, result: expect.stringContaining(add.body) })
      expect(t.sent.filter(row => row.method === 'tools/call')).toEqual([
        expect.objectContaining({ tool: 'ygla__read', args: { ...search, scope: 'bench:team-a' }, seat: t.h.mcpSeatOf('session-r') }),
        expect.objectContaining({ tool: 'ygla__write', args: { ...add, scope: 'bench:team-a' }, seat: t.h.mcpSeatOf(t.running.member) }),
        expect.objectContaining({ tool: 'ygla__read', args: { ...search, scope: 'bench:team-a' }, seat: t.h.mcpSeatOf(t.running.member) }),
      ])
      expect(t.h.mcpSeatOf('session-r')).not.toBe(t.h.mcpSeatOf(t.running.member))
    } finally { await t.h.stop() }
  })

  it('rejects caller scope, project, file and other actions before HTTP, including for a retained tool after the pilot is removed', async () => {
    const t = await harness(undefined, {})
    try {
      const member = { agent: { id: t.running.member } }
      const write = t.defs.get(writeTool)!
      for (const args of [{ ...add, scope: 'bench:team-b' }, { ...add, project: 'other' }, { ...add, file: 'private.md' }]) {
        expect(await write.execute(args, member)).toMatchObject({ ok: false, code: 'market-ygl-arguments' })
      }
      await expect(write.execute({ ...add, action: 'ingest' }, member)).rejects.toThrow('invalid arguments')
      expect(t.h.saveSettings({ mcp: null }, () => true)).toMatchObject({ ok: true })
      expect(await write.execute(add, member)).toMatchObject({ ok: false })
      expect(t.toolCalls()).toBe(0)
    } finally { await t.h.stop() }
  })

  it('lets a bound observer read, and applies the owner block to the pilot', async () => {
    const t = await harness(undefined, {})
    try {
      vi.spyOn(t.h, 'toolRoleOf').mockReturnValue('observer')
      const caller = { agent: { id: t.running.member } }
      const read = t.defs.get(readTool)!
      const write = t.defs.get(writeTool)!
      expect(await write.execute(add, caller)).toMatchObject({ ok: false, code: 'not-allowed' })
      expect(await read.execute(search, caller)).toMatchObject({ ok: true })
      expect(t.h.saveSettings({ blockedTools: [readTool] }, () => true)).toMatchObject({ ok: true })
      expect(await read.execute(search, caller)).toMatchObject({ ok: false, code: 'not-allowed' })
      expect(t.toolCalls()).toBe(1)
    } finally { await t.h.stop() }
  })

  it('accepts an explicit team scope and rejects wildcard, personal, and malformed pilot settings', () => {
    expect(parseMcpServers([pilotServer])).toMatchObject({ ok: true, servers: [pilotServer] })
    expect(parseMcpServers([{ name: 'plain', url: MARKET }])).toEqual({ ok: true, servers: [{ name: 'plain', url: MARKET + '/', transport: 'streamable-http' }] })
    for (const scope of ['*', '', 'restricted', 'bench:']) {
      expect(parseMcpServers([{ ...pilotServer, marketYgl: { prefix: 'ygla', scope } }])).toMatchObject({ ok: false })
    }
    expect(parseMcpServers([pilotServer, { ...pilotServer, name: 'second' }])).toMatchObject({ ok: false })
  })

  it('rechecks the router grant before sending and honors market token rejection', async () => {
    const t = await harness(undefined, {})
    try {
      const router = { agent: { id: 'session-r' } }
      const read = t.defs.get(readTool)!
      expect(t.h.saveSettings({ extraTools: { router: [readTool] } }, () => true)).toMatchObject({ ok: true })
      t.held()
      const pending = read.execute(search, router)
      expect(t.h.saveSettings({ extraTools: { router: [] } }, () => true)).toMatchObject({ ok: true })
      t.release()
      expect(await pending).toMatchObject({ ok: false, code: 'authority' })
      expect(t.toolCalls()).toBe(0)
      expect(t.h.saveSettings({ extraTools: { router: [readTool] } }, () => true)).toMatchObject({ ok: true })
      t.refuseNextCall(2)
      expect(await read.execute(search, router)).toMatchObject({ ok: false, code: 'token-refused' })
      expect(t.sent.filter(row => row.method === 'tools/call').map(row => row.seat)).toEqual([t.h.mcpSeatOf('session-r'), t.h.mcpSeatOf('session-r')])
    } finally { await t.h.stop() }
  })

  it('offers no pilot tool if the market only provides the mixed tool', async () => {
    const t = await harness(undefined, { catalog: compatTools.filter(tool => tool.name === 'ygla__trees') })
    try {
      expect(t.defs.size).toBe(0)
      expect(t.h.mcp.status()).toEqual([expect.objectContaining({ state: 'unavailable', problem: expect.stringContaining('compatibility read') })])
      expect(t.toolCalls()).toBe(0)
    } finally { await t.h.stop() }
  })

  it('does not expose the team workspace to another team or an unaffiliated session', async () => {
    const t = await harness(undefined, {})
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const other = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'sa-mcp-other-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
      canvasTeam: () => ({ local: ['other-router', 'other-member'], remote: [] }),
    })
    try {
      expect(other.saveSettings({ canvas: 'other', router: 'other-router', extraTools: { router: [readTool] } }, () => true)).toMatchObject({ ok: true })
      t.teams.push(other)
      const read = t.defs.get(readTool)!
      expect(await read.execute(search, { agent: { id: 'other-member' } })).toMatchObject({ ok: false, code: 'not-offered' })
      expect(await read.execute(search, { agent: { id: 'outsider' } })).toMatchObject({ ok: false, code: 'not-team' })
      expect(t.toolCalls()).toBe(0)
    } finally { await other.stop(); await t.h.stop() }
  })
})
