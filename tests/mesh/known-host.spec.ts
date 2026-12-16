// @vitest-environment node
/**
 * What another host may do here by its name (put words into a session, read what sessions said, fetch a file kept for one of
 * its own) is for the hosts this one knows: its owner listed them, paired with them, gave them a key, or confirmed one of
 * their sessions on a canvas. A signature that holds says only that somebody has the key of the card at that address.
 */
import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { bootNode, bootWithRetry, cliEnv, ghostNode, postJson, reservePorts, runContext, tmpHome, type MeshNode } from './harness.ts'
import { nodeConfig, startNode } from '../../cli/serve.mjs'
import { signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.unstubAllGlobals(); for (const close of open.splice(0).reverse()) await close() })

const ID = 'session-aaaaaaaa11112222'
const HERE = 'dsh/aaaaaaaa'
const THERE = 'dsh/bbbbbbbb'
const FILE = 'the file kept for it'
const SAID = 'what was said in the session'

let hosts = 0
/** A host of the same name as this one, as hosts have that nobody named: its key, its card, and what it signs with it. */
async function other(more: { readonly team?: string; readonly names?: readonly string[]; readonly key?: string } = {}) {
  const { privateKey } = generateKeyPairSync('ed25519'), team = more.team ?? 'dsh'
  const card = { ...signCard({ name: 'other', session: `other-${String(++hosts)}`, team, capabilities: { route: true }, expiresAt: Date.now() + 3_600_000 }, privateKey), peers: [] as string[], sessionTeams: [{ team: THERE, name: 'one of its' }] }
  card.peers.push(...more.names ?? [])
  const door = { shut: false }, at = await ghostNode(() => (door.shut ? {} as never : card))
  open.push(() => at.close())
  const ask = async (url: string, body?: object, unbound = false): Promise<{ status: number; text: string }> => {
    const method = body === undefined ? 'GET' : 'POST', text = body === undefined ? {} : { body: JSON.stringify(body) }
    const headers = signOriginClaim({ url, method, ...text }, { caller: team, callerUrl: at.baseUrl, privateKey, unbound, now: Date.now() })
    if (unbound) for (const name of ['X-A2A-Caller-Aud', 'X-A2A-Caller-Sig2', 'X-A2A-Caller-Sig3']) delete headers[name]
    const answer = await fetch(url, { method, headers: { ...headers, ...more.key === undefined ? {} : { 'X-API-Key': more.key } }, ...text })
    return { status: answer.status, text: await answer.text() }
  }
  return { url: at.baseUrl, card, door, ask }
}
type Other = Awaited<ReturnType<typeof other>>

const said = (home: string): void => {
  const folder = join(home, 'sessions', 'work', ID)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'session.v3.jsonl'), `${JSON.stringify({ type: 'user/message', time: 1, data: { content: [{ type: 'text', text: SAID }] } })}\n`)
}
const sha = createHash('sha256').update(FILE).digest('hex')
const keep = async (url: string): Promise<void> => { expect((await fetch(`${url}/__dsh_a2a/blob?to=${encodeURIComponent(THERE)}&name=list.txt`, { method: 'POST', body: FILE })).status).toBe(200) }

/** This host, with a session, what it said, and a file kept for a session of another; both its addresses. */
async function host(peers: readonly string[], more: Record<string, unknown> = {}): Promise<{ n: MeshNode; at: readonly string[] }> {
  const home = tmpHome()
  said(home)
  const { n, own } = await bootWithRetry(async () => {
    const [port, own] = await reservePorts(2) as [number, number]
    return { n: await bootNode({ name: 'A', session: 'hostA', team: 'dsh', agentId: ID, port, home, peers: [...peers], asPlugin: true, sessionNodes: true, teamScope: true, targetQueueCap: 0, cardCacheTtlMs: 80, cardCacheNegativeTtlMs: 80, peerPort: own, peerHost: '127.0.0.1', ...more } as never), own }
  })
  open.push(() => n.dispose())
  await vi.waitFor(async () => { expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: ID })).status).toBe(200) })
  await keep(n.baseUrl)
  return { n, at: [n.baseUrl, `http://127.0.0.1:${String(own)}`] }
}

let words = 0
/** Everything a host may ask by its name. What it got of each, and the answers. */
async function asks(from: Other, url: string, n?: MeshNode): Promise<{ got: string[]; answers: string }> {
  const word = `word ${String(++words)}`
  const direct = await from.ask(`${url}/a2a/direct`, { team: HERE, message: word, caller_session: 'dsh', wait: false, task_id: `direct-known${String(words)}` })
  const list = await from.ask(`${url}/a2a/log?caller_session=dsh`)
  const log = await from.ask(`${url}/a2a/log?caller_session=dsh&id=${ID}`)
  const file = await from.ask(`${url}/a2a/blob?sha256=${sha}&caller_session=${encodeURIComponent(THERE)}`)
  return {
    got: [...(JSON.stringify(n?.steered ?? []).includes(word) ? ['word'] : []), ...(list.text.includes(ID) ? ['list'] : []), ...(log.text.includes(SAID) ? ['log'] : []), ...(file.text.includes(FILE) ? ['file'] : [])],
    answers: [direct, list, log, file].map(answer => `${String(answer.status)} ${answer.text}`).join('\n'),
  }
}
const all = ['word', 'list', 'log', 'file']
const state = async (n: MeshNode): Promise<any> => await (await fetch(`${n.baseUrl}/__dsh_a2a/state`)).json()
const doctor = async (n: MeshNode): Promise<any> => await (await fetch(`${n.baseUrl}/__dsh_a2a/net-doctor`)).json()

describe('a host that this one does not know', () => {
  it.each([['with team scope on', { teamScope: true }], ['with team scope off', { teamScope: false }]])('gets nothing by its name at either address, and the owner sees that it asked, %s', async (_title, more) => {
    const from = await other(), { n, at } = await host([], more)
    for (const url of at) {
      const { got, answers } = await asks(from, url, n)
      expect(got, url).toEqual([])
      expect(answers.split(`is signed by the host at ${from.url}, which the receiving host does not know. Sending again changes nothing: the owner of the receiving host has to list that address in its \`peers\``), url).toHaveLength(5)
      expect(answers.match(/ask [^"]*to list (your|this) host in its `peers`, or to pair the two hosts/g), url).toHaveLength(4)
    }
    // Kept as a refused claim, with the address it gave. Not among the callers a canvas would let in: that is not what is missing.
    expect((await state(n)).claimRejectsRecent).toEqual([expect.objectContaining({ caller: 'dsh', callerUrl: from.url, reason: 'unknown-host', count: 8 })])
    const { findings, verifiedUnadmitted } = await doctor(n)
    expect(findings).toContainEqual(expect.objectContaining({ code: 'peer-rejected:unknown-host', about: 'this-host', message: expect.stringMatching(new RegExp(`8x and got nothing: dsh at ${from.url}\\. Its signature holds, .*list that address in \`peers\` here`)) }))
    expect(verifiedUnadmitted).toEqual([])
  }, 40_000)

  it('is not made known by one of the listed hosts naming it', async () => {
    const from = await other(), listed = await other({ names: [from.url] }), { n, at } = await host([listed.url])
    await vi.waitFor(async () => {
      await n.ctx.tools.get('a2a_teams')!.execute({ query: 'dsh' }, runContext())
      expect((await state(n)).peers.map((peer: any) => peer.url)).toContain(from.url)
    }, { timeout: 8_000 })
    expect((await asks(from, at[0]!, n)).got).toEqual([])
    expect((await asks(listed, at[0]!, n)).got).toEqual(all)
  }, 40_000)

  it('gets no log of a node of its own kind either: that one shows the sessions stored in its DSH home', async () => {
    const home = tmpHome(), from = await other(), known = await other()
    said(home)
    const node = await startNode(nodeConfig({ team: 'dsh', peers: [known.url] }, { port: '0', home }), async (what: string) => what.startsWith('file:') ? await import('../../src/index.ts') : await import(what))
    open.push(() => node.close())
    await keep(node.url)
    expect((await asks(known, node.url)).got).toEqual(['list', 'log', 'file'])
    expect((await asks(from, node.url)).got).toEqual([])
  }, 40_000)
})

describe('between two hosts and a third', () => {
  const node = async (name: string, more: Record<string, unknown>, joined = true): Promise<MeshNode> => {
    const n = await bootWithRetry(async () => { const [port] = await reservePorts(1) as [number]; return await bootNode({ name, session: `host-${name}`, team: name, agentId: `session-${name}`, port, home: tmpHome(), sessionNodes: true, teamScope: false, targetQueueCap: 0, cardCacheTtlMs: 80, cardCacheNegativeTtlMs: 80, asPlugin: true, ...more } as never) })
    open.push(() => n.dispose())
    // In a host, the session whose own turn calls a tool is the one that started it.
    if (!joined) (n.agents as any).requireInitiator = () => n.agents.agent
    else await vi.waitFor(async () => { expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: `session-${name}` })).status).toBe(200) })
    return n
  }
  const route = async (n: MeshNode, team: string, message: string): Promise<any> => await n.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(n.agents.agent as Agent))
  const read = async (url: string, body?: object): Promise<string> => await (await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).text()

  const client = async (home: string, ...args: string[]): Promise<string> => await new Promise(resolve => { execFile(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), ...args], { env: cliEnv(home) }, (_error, out, err) => { resolve(out + err) }) })

  it('whoever sent to one that does not know its host reads who has to do what: a session, a client, the page, the page of a log', async () => {
    const there = await node('cccc3333', {}), here = await node('dddd4444', { peers: [there.baseUrl] }), team = 'cccc3333'
    const step = `is signed by the host at ${here.baseUrl}, which the receiving host does not know. Sending again changes nothing: the owner of the receiving host has to list that address in its \`peers\`, or to pair the two hosts`
    const answer = await route(here, team, 'hello'); expect(answer.ok).toBe(false); expect(answer.error).toContain(step)
    const home = tmpHome()
    for (const args of [['init', 'ops', '--home', here.baseUrl], ['publish']]) await client(home, ...args)
    expect(await client(home, 'route', team, 'hello')).toContain(step)
    expect(JSON.parse(await read(`${here.baseUrl}/__dsh_a2a/dispatch`, { team, message: 'hello' }))).toMatchObject({ ok: false, error: expect.stringContaining(step) })
    expect(JSON.parse(await read(`${here.baseUrl}/__dsh_a2a/remote-session-log?peer=${encodeURIComponent(there.baseUrl)}&id=session-cccc3333`))).toMatchObject({ ok: false, error: expect.stringContaining(step) })
    expect(there.steered).toEqual([])
  }, 40_000)

  it.each([['a session that joined', true], ['one that has not and goes by the name of its host', false]])('work sent by a name that a listed host delegates comes back answered, and its answer is all the third one may send: to %s', async (_who, joined) => {
    const [port] = await reservePorts(1) as [number], third = await node('cccc3333', { peers: [`http://127.0.0.1:${String(port)}`], silent: true })
    const { publicKey } = await (await fetch(`${third.baseUrl}/.well-known/agent-card.json`)).json() as { publicKey: string }
    const listed = await node('bbbb2222', { delegates: [{ name: 'cargo', url: third.baseUrl, publicKey }, { name: 'cccc3333', url: third.baseUrl, publicKey }] })
    const here = await node('dddd4444', { port, peers: [listed.baseUrl] }, joined), asker = joined ? 'dddd4444/dddd4444' : 'dddd4444'
    const sent = await route(here, 'cccc3333', 'count the boxes'), answer = `[A2A receipt] task ${String(sent.task_id)} twelve`; expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(JSON.stringify(third.steered)).toContain('count the boxes') })
    // While the work is open, signed with the key it was given to.
    const privateKey = createPrivateKey(readFileSync(join(third.home, 'a2a', 'node-key.pem'))), url = `${here.baseUrl}/a2a/direct`
    const say = async (message: string, more: object = {}): Promise<string> => {
      const body = JSON.stringify({ team: asker, message, caller_session: 'cccc3333/cccc3333', wait: false, task_id: `direct-known${String(++words)}`, ...more })
      return await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signOriginClaim({ url, method: 'POST', body }, { caller: 'cccc3333', callerUrl: third.baseUrl, privateKey, unbound: false, now: Date.now() }) }, body })).text()
    }
    for (const [message, more] of [[`about ${String(sent.task_id)}: and another thing`, {}], ['[A2A receipt] task direct-00000000 twelve', {}], [answer, { team: 'dddd4444/eeee5555' }], [answer, { wait: true }]] as const) {
      expect(await say(message, more), JSON.stringify([message, more])).toContain('which the receiving host does not know')
    }
    expect(here.steered).toEqual([])
    const back = await route(third, asker, answer); expect(back, JSON.stringify(back)).toMatchObject({ ok: true })
    expect((JSON.parse(await read(`${here.baseUrl}/__dsh_a2a/state`)).archived as any[]).filter(row => row.taskId === sent.task_id)).toEqual([expect.objectContaining({ endedBy: 'receipt' })])
    expect(JSON.stringify(here.steered)).toContain(answer)
    const before = here.steered.length
    const word = await route(third, 'dddd4444', 'and another thing'); expect(word.ok).toBe(false); expect(word.error).toContain('which the receiving host does not know')
    expect(here.steered).toHaveLength(before)
  }, 40_000)
})

describe('a host that this one knows', () => {
  it('gets what it asks when its owner listed it, by the address it signs for or by another', async () => {
    const from = await other()
    for (const listed of [from.url, from.url.replace('127.0.0.1', 'localhost')]) {
      // Nothing was read from it before: the first request comes to a host that has just started.
      const { n, at } = await host([listed])
      for (const url of at) expect((await asks(from, url, n)).got, `${listed} at ${url}`).toEqual(all)
      expect((await state(n)).claimRejectsRecent).toEqual([])
    }
  }, 60_000)

  it('also at once after it was gone for a while', async () => {
    const from = await other(), { n, at } = await host([from.url], { cardCacheNegativeTtlMs: 60_000 })
    from.door.shut = true
    await vi.waitFor(async () => {
      await n.ctx.tools.get('a2a_teams')!.execute({ query: 'dsh' }, runContext())
      expect((await state(n)).peers).toEqual([expect.objectContaining({ url: from.url, lastContactOk: false })])
    }, { timeout: 8_000 })
    from.door.shut = false
    expect((await asks(from, at[0]!, n)).got).toEqual(all)
  }, 40_000)

  it('and when a session of its was confirmed on a canvas', async () => {
    const from = await other(), { n, at } = await host([from.url])
    from.card.peers.push(...at)
    for (const step of [{ action: 'create' }, { action: 'add-member', id: THERE, peer: from.url }]) {
      const out = await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { ...step, name: 'ops' })).json()
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true })
    }
    await n.configure({ peers: [] })
    expect((await doctor(n)).rows.find((row: any) => row.key === 'peers').running).toEqual([])
    expect((await asks(from, at[0]!, n)).got).toEqual(all)
    expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { action: 'remove', name: 'ops' })).json()).toMatchObject({ ok: true })
    expect((await asks(from, at[0]!, n)).got).toEqual([])
  }, 40_000)

  it('and when it brings the key this one asks for', async () => {
    const from = await other({ key: 'the key' }), { n, at } = await host([])
    await n.configure({ apiKey: 'the key' })
    for (const url of at) await vi.waitFor(async () => { expect((await asks(from, url, n)).got, url).toEqual(all) }, { timeout: 8_000 })
    expect((await asks(await other(), at[0]!, n)).answers.match(/^401 /gm)).toHaveLength(4)
  }, 40_000)

  it('gets a log only under its own name and for this very request', async () => {
    const from = await other(), market = await other({ team: 'market' }), { at: [url] } = await host([from.url, market.url]), log = `${url!}/a2a/log?caller_session=dsh&id=${ID}`
    expect((await from.ask(log)).text).toContain(SAID)
    expect(JSON.parse((await market.ask(log)).text)).toMatchObject({ ok: false, error: expect.stringContaining('does not prove "dsh" for this request') })
    expect(JSON.parse((await from.ask(log, undefined, true)).text)).toMatchObject({ ok: false, error: expect.stringContaining('unbound-closed') })
  }, 40_000)
})
