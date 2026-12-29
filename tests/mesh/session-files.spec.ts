// @vitest-environment node
/** The owner looks at the files a session made: over the host's address, by login or a delegate that names it. */
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MockGuiConnection, mockGuiLogin, tmpHome, warned } from './harness.ts'
import { ASKS, HAS, host } from './owner-sessions.ts'

const APART = 'session-cccccccc55556666', NOWHERE = 'session-dddddddd77778888'
/** A host whose sessions have a folder each: one that is loaded, one that sleeps, one that never joined. */
async function made() {
  const h = await host({ stored: {} }), base = tmpHome(), apart = h.begin(APART), folders = { [ASKS]: join(base, 'asks'), [HAS]: join(base, 'sleeps'), [APART]: join(base, 'apart') }
  for (const [id, folder] of Object.entries(folders)) { mkdirSync(join(folder, 'pages'), { recursive: true }); writeFileSync(join(folder, 'pages', 'one.html'), `<h1>of ${id}</h1>`) }
  h.asks.agent.session.header.cwd = folders[ASKS]!; apart.agent.session.header.cwd = folders[APART]!
  const moved: Record<string, string | null> = {}, list = vi.fn(async () => ({ items: [{ sessionId: HAS, cwd: folders[HAS], projections: { values: { workingDirectory: moved[HAS] } } }] })); Object.assign(h.controller, { list })
  const token = h.token('session.files')
  const get = (what: 'files' | 'file', id: string, path = '', { by = token, range, had, at }: { by?: string; range?: string; had?: string; at?: number | string } = {}): Promise<Response> =>
    fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/${what}?${new URLSearchParams({ id, path, ...(at === undefined ? {} : { at: String(at) }) }).toString()}`, { headers: { 'x-dsh-owner-delegate': by, ...(range === undefined ? {} : { range }), ...(had === undefined ? {} : { 'if-range': had }) } })
  const lines = (): Array<Record<string, unknown>> => h.audit().filter(({ action }) => action === 'files' || action === 'file')
  return { ...h, folders, folder: folders[ASKS]!, moved, list, get, lines, refusal: async (answer: Promise<Response>): Promise<unknown[]> => { const res = await answer, { code, next } = await res.json() as { code?: string; next?: string }; expect(next?.length, code).toBeGreaterThan(20); return [res.status, code] } }
}

describe('the files of a session', () => {
  it('are shown of one that is loaded, one that sleeps and one that never joined, and none is loaded for it', async () => {
    const h = await made()
    for (const id of [ASKS, HAS, APART]) {
      expect(await (await h.get('files', id)).json(), id).toEqual({ ok: true, id, folder: expect.stringContaining(h.folders[id]!), path: '', kind: 'folder', entries: [{ name: 'pages', kind: 'folder', mtimeMs: expect.any(Number) }] })
      expect(await (await h.get('files', id, 'pages/one.html')).json(), id).toMatchObject({ path: 'pages/one.html', kind: 'file', bytes: 36, type: 'text/html; charset=utf-8' })
      expect(await (await h.get('file', id, join(h.folders[id]!, 'pages', 'one.html'))).text(), id).toBe(`<h1>of ${id}</h1>`)
    }
    expect(h.controller.resolveAgent).not.toHaveBeenCalled()
    expect(h.lines().map(({ action, target, file, outcome }) => [action, target, file, outcome])).toEqual([ASKS, HAS, APART].flatMap(id => [['files', id, '', 'ok'], ['files', id, 'pages/one.html', 'ok'], ['file', id, 'pages/one.html', 'ok']]))
    expect(h.lines()[0]).toMatchObject({ path: '/__dsh_a2a/user/session/files', request_id: expect.any(String) })
    // One of another machine, one this host does not know, and one whose folder is not known or gone.
    expect(await h.refusal(h.get('files', 'claude-code:abc'))).toEqual([404, 'unknown-session']); expect(await h.refusal(h.get('file', NOWHERE, 'x'))).toEqual([404, 'unknown-session']); expect(await h.refusal(h.get('files', 'nobody'))).toEqual([400, 'id'])
    h.asks.agent.session.header.cwd = ''; expect(await h.refusal(h.get('files', ASKS))).toEqual([404, 'no-folder']); h.asks.agent.session.header.cwd = join(h.folder, 'gone'); expect(await h.refusal(h.get('files', ASKS))).toEqual([404, 'no-folder'])
  })

  it('are those of the folder it works in now, when it went on to another than the one it began in', async () => {
    const h = await made(), next = join(h.folder, '..', 'next'); mkdirSync(join(next, 'pages'), { recursive: true }); writeFileSync(join(next, 'pages', 'one.html'), 'the new one')
    const both = async (id: string): Promise<unknown[]> => [(await (await h.get('files', id)).json() as { folder: string }).folder.split('/').at(-1), await (await h.get('file', id, 'pages/one.html')).text()]
    const asked = (id: string, folder: string): unknown[] => [folder, `<h1>of ${id}</h1>`], now = ['next', 'the new one']
    // One that sleeps goes nowhere: the host's list is read once, and again when it was loaded meanwhile.
    h.moved[HAS] = null; for (let n = 0; n < 3; n++) expect(await both(HAS)).toEqual(asked(HAS, 'sleeps')); expect(h.list).toHaveBeenCalledTimes(1)
    h.load(); h.moved[HAS] = next; h.unload(); expect(await both(HAS)).toEqual(now); expect(h.list).toHaveBeenCalledTimes(2)
    // Of one that is loaded the host says it at once; one that says nothing of it is still where it began.
    expect(await both(ASKS)).toEqual(asked(ASKS, 'asks')); const at = { [ASKS]: next, [APART]: null } as Record<string, string | null>
    h.node.ctx.provide('sessionProjections' as never, { snapshot: (session: unknown, keys: readonly string[]) => ({ values: keys.includes('workingDirectory') ? { workingDirectory: at[session === h.asks.agent.session ? ASKS : APART] } : {} }) } as never)
    expect(await both(ASKS)).toEqual(now); expect(await both(APART)).toEqual(asked(APART, 'apart'))
    // A subagent is loaded as well, though it is no session of its own.
    const agents = h.node.agents as unknown as { get(id: string): unknown }, others = agents.get; agents.get = id => id === NOWHERE ? { session: { header: { cwd: h.folders[APART] } } } : others(id); expect(await both(NOWHERE)).toEqual(asked(APART, 'apart'))
  })

  it('are asked for again when the host cannot say just now which sessions it has', async () => {
    const h = await made(); h.list.mockRejectedValueOnce(new Error('busy'))
    const now = await h.get('files', HAS); expect(now.status).toBe(500); expect(await now.json()).toMatchObject({ code: 'unreadable', next: expect.stringContaining('try again') }); expect((await h.get('files', HAS)).status).toBe(200)
  })

  it('are for whom the owner said so: not for a delegate without a scope, nor for one that may read what is said', async () => {
    const h = await made(); await h.node.ctx.plugin(MockGuiConnection)
    for (const what of ['files', 'file'] as const) {
      for (const by of [h.token(), h.token('session.read', 'session.list'), 'dshod_made-up']) expect((await h.get(what, ASKS, 'pages/one.html', { by })).status, by).toBe(403)
      expect((await h.get(what, ASKS, 'pages/one.html', { by: h.token('session.read', 'session.files') })).status).toBe(200)
      expect((await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/${what}?id=${ASKS}`)).status).toBe(401)
      expect((await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/${what}?id=${ASKS}`, { method: 'POST', headers: { 'x-dsh-owner-delegate': h.token('session.files') } })).status).toBe(405)
    }
    // Who may not look is refused at the door, and stands in the record of those; the other one has the two looks that were allowed.
    const door = readFileSync(join(h.home, 'a2a', 'owner-refusals-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(door.map(({ status, code, path }) => [status, code, path])).toEqual(['files', 'file'].flatMap(what => ['owner-delegate-scope', 'owner-delegate-scope', 'owner-delegate', 'owner-proof'].map(code => [code === 'owner-proof' ? 401 : 403, code, `/__dsh_a2a/user/session/${what}`])))
    expect(h.lines().map(({ action, outcome }) => [action, outcome])).toEqual([['files', 'ok'], ['file', 'ok']])
  })

  it('go out as they are on the disk, and nothing a session wrote runs where they are opened', async () => {
    const h = await made(), name = "周报 '26 (1).pdf"; writeFileSync(join(h.folder, name), '%PDF-1.4 more')
    const whole = await h.get('file', ASKS, name); expect(whole.status).toBe(200)
    expect(Object.fromEntries(['content-type', 'content-length', 'accept-ranges', 'content-range', 'x-content-type-options', 'content-security-policy', 'cache-control', 'content-disposition'].map(header => [header, whole.headers.get(header)]))).toEqual({
      'content-type': 'application/pdf', 'content-length': '13', 'accept-ranges': 'bytes', 'content-range': null, 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox', 'cache-control': 'private, no-store',
      'content-disposition': "attachment; filename*=UTF-8''%E5%91%A8%E6%8A%A5%20%2726%20%281%29.pdf",
    })
    expect(new Date(whole.headers.get('last-modified')!).getTime()).toBeGreaterThan(Date.now() - 60_000); expect(await whole.text()).toBe('%PDF-1.4 more')
    const part = await h.get('file', ASKS, name, { range: 'bytes=1-3' }); expect([part.status, part.headers.get('content-range'), part.headers.get('content-length'), await part.text()]).toEqual([206, 'bytes 1-3/13', '3', 'PDF'])
    // Whoever goes on with one that was changed since gets the whole of the new one, not the end of another.
    for (const [had, status, words] of [[whole.headers.get('last-modified')!, 206, 'PDF'], [whole.headers.get('etag')!, 206, 'PDF'], ['"1-13"', 200, '%PDF-1.4 more'], ['Thu, 01 Jan 2026 00:00:00 GMT', 200, '%PDF-1.4 more']] as const) { const rest = await h.get('file', ASKS, name, { range: 'bytes=1-3', had }); expect([rest.status, await rest.text()]).toEqual([status, words]) }
    const none = await h.get('file', ASKS, name, { range: 'bytes=13-' }); expect([none.status, none.headers.get('content-range')]).toEqual([416, 'bytes */13']); expect(await none.json()).toMatchObject({ ok: false, code: 'range', bytes: 13 })
    writeFileSync(join(h.folder, 'empty.txt'), ''); const empty = await h.get('file', ASKS, 'empty.txt'); expect([empty.status, empty.headers.get('content-length'), await empty.text()]).toEqual([200, '0', ''])
  })

  it('have a limit to what goes out at a time, and a part of a longer one can be asked for', async () => {
    const h = await made(), most = 64 * 1024 * 1024, path = join(h.folder, 'long.bin'); writeFileSync(path, ''); truncateSync(path, most); appendFileSync(path, 'end')
    const all = await h.get('file', ASKS, 'long.bin'); expect(all.status).toBe(413); expect(await all.json()).toEqual({ ok: false, code: 'too-large', error: expect.any(String), bytes: most + 3, most, next: expect.stringContaining('Range') })
    expect(await (await h.get('file', ASKS, 'long.bin', { range: 'bytes=-3' })).text()).toBe('end')
    const part = await h.get('file', ASKS, 'long.bin', { range: `bytes=0-${String(most - 1)}` }); expect(part.status).toBe(206); let bytes = 0; for await (const piece of part.body!) bytes += piece.length; expect(bytes).toBe(most)
  })

  it('stay where they are when they lie elsewhere or are none, while .env and dotfiles in the folder are read normally', async () => {
    const h = await made(), beside = join(h.folder, '..', 'beside.txt'); writeFileSync(beside, 'not its own'); writeFileSync(join(h.folder, '.env'), 'FAKE_KEY=demo'); symlinkSync(beside, join(h.folder, 'way-out'))
    const listed = await (await h.get('files', ASKS)).json() as { entries: Record<string, unknown>[] }
    expect(listed).toMatchObject({ entries: [{ name: 'pages' }, { name: '.env', kind: 'file', bytes: 13 }, { name: 'way-out', kind: 'other' }] })
    expect(listed.entries.every(entry => !('sealed' in entry))).toBe(true)
    const envRes = await h.get('file', ASKS, '.env')
    expect([envRes.status, envRes.headers.get('cache-control'), envRes.headers.get('content-disposition'), await envRes.text()]).toEqual([200, 'private, no-store', "attachment; filename*=UTF-8''.env", 'FAKE_KEY=demo'])
    for (const [path, ...told] of [['../beside.txt', 403, 'outside'], [beside, 403, 'outside'], ['way-out', 403, 'outside'], ['pages', 409, 'not-a-file'], ['', 409, 'not-a-file'], ['none', 404, 'not-found'], ['a\nb', 400, 'path']] as const) expect(await h.refusal(h.get('file', ASKS, path)), path).toEqual(told)
    expect(h.lines().filter(({ outcome }) => outcome === 'refused').map(({ action, target, code }) => [action, target, code])).toEqual(['outside', 'outside', 'outside', 'not-a-file', 'not-a-file', 'not-found', 'path'].map(code => ['file', ASKS, code]))
    expect(JSON.stringify(h.lines())).not.toMatch(/FAKE_KEY|not its own/)
  })

  it('are given from elsewhere as well when the session itself handed one over, for a delegate the owner allowed that', async () => {
    const h = await made(), base = join(h.folder, '..'), beside = join(base, 'beside.md'), pictured = join(base, 'one.png'), keys = join(base, '.env'), by = h.token('session.files', 'session.handed')
    for (const [path, words] of [[beside, '# 周报'], [pictured, 'PNG'], [keys, 'KEY=mine']] as const) writeFileSync(path, words)
    const text = (words: string): object => ({ type: 'text', text: words }), answered = (...content: object[]): object => ({ type: 'assistant/message', data: { message: { role: 'assistant', content } } })
    const rows = [
      { type: 'user/message', data: { content: [text(`write ${beside}`)], source: { kind: 'user' } } }, answered({ type: 'reasoning', text: `into ${beside}` }, { type: 'tool-call', id: 'c1', name: 'write', arguments: beside }),
      answered(text(`在这里：[周报](${encodeURI(beside)})，口令在 ${keys}`)), { type: 'deliverables/presented', data: { turn: 1, callId: 'c2', files: [{ path: pictured, description: '图' }] } }, answered(text(`${'说明'.repeat(3000)} 见 pages/one.html 和 ../beside.md`)),
    ].map((row, seq) => JSON.stringify({ ...row, seq, time: 1000 + seq }) + '\n').join('')
    // One that is loaded and one that sleeps alike.
    for (const id of [ASKS, HAS]) { const at = join(h.home, 'sessions', '--work--', id); mkdirSync(at, { recursive: true }); writeFileSync(join(at, 'session.v4.jsonl'), rows) }
    for (const id of [ASKS, HAS]) {
      const seen = await (await h.get('files', id, beside, { by, at: 2 })).json() as { version: string }
      expect(seen, id).toEqual({ ok: true, id, folder: expect.any(String), path: 'beside.md', kind: 'file', bytes: 8, mtimeMs: expect.any(Number), type: 'text/markdown; charset=utf-8', absolutePath: expect.stringMatching(/beside\.md$/), version: expect.any(String) })
      const bytes = await h.get('file', id, beside, { by, at: 2 }); expect([bytes.status, await bytes.text(), bytes.headers.get('etag')]).toEqual([200, '# 周报', `"${seen.version}"`])
      expect(await (await h.get('file', id, pictured, { by, at: 3 })).text()).toBe('PNG'); expect(await (await h.get('file', id, '../beside.md', { by, at: 4 })).text()).toBe('# 周报')
      // What lies in its folder needs no place, and any will do.
      for (const at of [undefined, 0, 4]) expect((await h.get('file', id, 'pages/one.html', { by, ...(at === undefined ? {} : { at }) })).status).toBe(200)
    }
    const looked = h.lines().filter(({ outcome }) => outcome === 'ok').map(({ file }) => String(file)); expect(looked.slice(0, 5)).toEqual([beside, beside, pictured, beside, 'pages/one.html'].map(path => expect.stringMatching(new RegExp(`${path.split('/').at(-1)!}$`))))
    expect(looked[0]!.startsWith('/')).toBe(true)
    // Nothing that a person said, that it thought or gave to a tool, nothing without a place or at another; a handed-over .env is read like any other file.
    for (const [path, at, ...told] of [[beside, undefined, 403, 'outside'], [beside, 0, 403, 'outside'], [beside, 1, 403, 'outside'], [beside, 3, 403, 'outside'], ['../beside.md', 99, 403, 'outside'], [pictured, 2, 403, 'outside'], [base, 2, 403, 'outside'], [beside, 'x', 400, 'at'], [beside, -1, 400, 'at']] as const)
      expect(await h.refusal(h.get('file', ASKS, path, { by, ...(at === undefined ? {} : { at }) })), `${path} ${String(at)}`).toEqual(told)
    const seenKeys = await (await h.get('files', ASKS, keys, { by, at: 2 })).json() as Record<string, unknown>
    expect(seenKeys).toMatchObject({ kind: 'file' }); expect(seenKeys).not.toHaveProperty('sealed')
    expect(await (await h.get('file', ASKS, keys, { by, at: 2 })).text()).toBe('KEY=mine')
    // Whoever may look into the folder alone is told what is missing, and so is a browser that is signed in here.
    await h.node.ctx.plugin(MockGuiConnection); const asked = `${h.node.baseUrl}/__dsh_a2a/user/session/file?${new URLSearchParams({ id: ASKS, path: beside, at: '2' }).toString()}`
    for (const headers of [{ 'x-dsh-owner-delegate': h.token('session.files') }, mockGuiLogin()]) { const none = await fetch(asked, { headers }); expect(none.status).toBe(403); expect(await none.json()).toMatchObject({ code: 'outside', needs: 'session.handed' }) }
    expect(await h.refusal(h.get('file', ASKS, beside, { by: h.token('session.handed'), at: 2 }))).toEqual([403, 'owner-delegate-scope'])
    // The log cannot be read: that is said, and nothing given.
    writeFileSync(join(h.home, 'sessions', '--work--', ASKS, 'session.v4.jsonl'), ''); expect(await h.refusal(h.get('file', ASKS, beside, { by, at: 2 }))).toEqual([403, 'outside'])
    rmSync(join(h.home, 'sessions', '--work--', ASKS), { recursive: true }); expect(await h.refusal(h.get('file', ASKS, beside, { by, at: 2 }))).toEqual([404, 'no-log'])
    // One whose folder is gone still has what it handed over.
    rmSync(h.folders[HAS]!, { recursive: true }); expect(await (await h.get('file', HAS, beside, { by, at: 2 })).text()).toBe('# 周报'); expect(await h.refusal(h.get('file', HAS, 'pages/one.html', { by, at: 4 }))).toEqual([404, 'not-found'])
    for (const who of [{}, { by }]) expect(await h.refusal(h.get('files', HAS, 'pages/one.html', who))).toEqual([404, 'no-folder'])
  })

  it('are not given when the host cannot read one, or cannot write down that it was asked for; what was opened is closed', async () => {
    const h = await made(), audit = join(h.home, 'a2a', 'owner-delegates-audit.jsonl'), shut = join(h.folder, 'shut.txt'); writeFileSync(shut, 'x'); chmodSync(shut, 0)
    expect(await h.refusal(h.get('file', ASKS, 'shut.txt'))).toEqual([500, 'unreadable']); expect(await h.refusal(h.get('files', ASKS, 'pages&request_id=no%20number'))).toEqual([404, 'not-found'])
    for (const what of ['files', 'file']) expect(await h.refusal(fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/${what}?id=${ASKS}&request_id=no%20number`, { headers: { 'x-dsh-owner-delegate': h.token('session.files') } })), what).toEqual([400, 'request-id'])
    const open = (): number => readdirSync('/dev/fd').length, before = open(); for (let n = 0; n < 20; n++) expect((await h.get('file', ASKS, 'pages/one.html', { range: 'bytes=99-' })).status).toBe(416)
    const said = warned(h.node.ctx); rmSync(audit); mkdirSync(audit); for (const what of ['files', 'file'] as const) for (let n = 0; n < 10; n++) expect(await h.refusal(h.get(what, ASKS, 'pages/one.html')), what).toEqual([503, 'audit'])
    expect(open()).toBeLessThan(before + 10); expect(said.join('\n')).not.toContain('control route failed')
  })
})
