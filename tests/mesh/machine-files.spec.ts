// @vitest-environment node
/**
 * The owner looks at a file of a session on another machine: the question waits at the host until the report program there comes for it
 * (`a2a-net user report --files`), and the file comes in pieces. The machine is played first; at the end the program itself runs.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { partAsked } from '../../src/workspace-files.ts'
import { codexAt, THREAD } from '../codex.ts'
import { deskWith } from '../desk.ts'
import { MockGuiConnection, mockGuiLogin } from './harness.ts'
import { host } from './owner-sessions.ts'

const ID = '0123456789ab', HOME = 'ba9876543210', A = 'claude-code:a', PIECE = 256 * 1024
type Asked = { path: string; at?: number; beyond: boolean; look?: true; range?: string; had?: string; from?: number; to?: number; version?: string }

/** A host with a machine that tells of its sessions, and whoever may look at files of theirs. */
async function between(...rows: object[]) {
  const h = await host(), reports = h.token('session.report'), looks = h.token('session.files', 'session.handed'), asked: Asked[] = []
  const row = (id: string, more: object = { files: true }): object => ({ id: `claude-code:${id}`, name: id, harness: 'claude-code', state: 'idle', ...more })
  const report = (all: object[], home = HOME): Promise<Record<string, any>> => h.call('POST', 'user/sessions', { machine: { id: ID, name: 'a small box' }, home, sessions: all }, reports)
  expect(await report(rows.length > 0 ? rows : [row('a')])).toMatchObject({ ok: true })
  const can = async (id = A): Promise<string[]> => { const { can, files } = (await h.call('GET', 'user/sessions')).sessions.find((one: { id: string }) => one.id === id); expect(files).toBeUndefined(); return can }
  /** It comes for questions, more at once than it is ever asked, and brings what `answer` gives for each; nothing when it gives nothing. */
  const serves = async (answer: (file: Asked) => object | undefined | Promise<object>, home = HOME, session = A): Promise<void> => {
    let over = false; onTestFinished(() => { over = true })
    const lane = async (): Promise<void> => {
      while (!over) {
        const { ask } = await h.call('GET', `user/sessions/asked?machine=${ID}&home=${home}&for=file`, undefined, reports).catch(() => ({ ask: undefined }))
        if (ask === undefined) { await new Promise(go => { setTimeout(go, 5) }); continue }
        asked.push(ask.file); expect(ask.session).toBe(session); const body = await answer(ask.file); if (body !== undefined) await h.call('POST', 'user/sessions/asked', { ask: ask.id, ...body }, reports).catch(() => undefined)
      }
    }
    for (let n = 0; n < 5; n++) void lane()
    await vi.waitFor(async () => { expect(await can(session)).toEqual(['files']) })
  }
  const get = (what: 'files' | 'file', path: string, { id = A, by = looks, range, had, at }: { id?: string; by?: string; range?: string; had?: string; at?: number | string } = {}): Promise<Response> =>
    fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/${what}?${new URLSearchParams({ id, path, ...(at === undefined ? {} : { at: String(at) }) }).toString()}`, { headers: { 'x-dsh-owner-delegate': by, ...(range === undefined ? {} : { range }), ...(had === undefined ? {} : { 'if-range': had }) } })
  return {
    ...h, reports, row, report, can, serves, asked, get,
    lines: () => h.audit().filter(({ action }) => action === 'files' || action === 'file').map(({ target, action, file, outcome, code }) => [target, action, file ?? code, outcome]),
    refusal: async (answer: Promise<Response>): Promise<Record<string, any>> => { const res = await answer, told = await res.json() as Record<string, any>; expect(told.next?.length, told.code).toBeGreaterThan(20); return { status: res.status, ...told } },
  }
}
/** A file as the machine tells of it, with more than this host knows of; and the machine that gives it. */
function picture(bytes = randomBytes(700_000)) {
  const about = { path: 'out/图.png', absolutePath: '/work/out/图.png', bytes: bytes.length, mtimeMs: 1_700_000_000_000.5, version: `1700000000000.5-${String(bytes.length)}` }
  const told = { ...about, name: 'other.html', type: 'text/html', fd: 7 }
  const gives = ({ look, range, had, from, to }: Asked): object => {
    if (look) return { shown: { ...told, folder: '/work', kind: 'file' }, beyond: false }
    const part = from === undefined ? partAsked(range, had, told) : { from, to: to! }
    return part === undefined ? { file: told, beyond: false } : { file: told, beyond: false, from: part.from, data: bytes.subarray(part.from, Math.min(part.to, part.from + PIECE)).toString('base64') }
  }
  return { bytes, about, told, gives }
}

describe('a file of a session on another machine', () => {
  it('is asked for there, comes whole or in part, and what is told of it is built here from what is known', async () => {
    const b = await between(), { bytes, about, gives } = picture(); expect(await b.can()).toEqual([]); await b.serves(gives)
    expect(await (await b.get('files', 'out/图.png', { at: 7 })).json()).toEqual({ ok: true, id: A, folder: '/work', kind: 'file', type: 'image/png', ...about })
    const whole = await b.get('file', 'out/图.png', { at: 7 }); expect([whole.status, ...['content-type', 'content-length', 'etag', 'content-disposition', 'content-security-policy', 'cache-control'].map(name => whole.headers.get(name))]).toEqual([200, 'image/png', '700000', `"${about.version}"`, "attachment; filename*=UTF-8''%E5%9B%BE.png", 'sandbox', 'private, no-store'])
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true); const { path, version } = about
    expect(b.asked).toEqual([{ path, at: 7, beyond: true, look: true }, { path, at: 7, beyond: true }, { path, at: 7, beyond: true, from: PIECE, to: 2 * PIECE, version }, { path, at: 7, beyond: true, from: 2 * PIECE, to: 700_000, version }])
    const part = await b.get('file', path, { range: 'bytes=300000-699998', had: `"${version}"` }); expect([part.status, part.headers.get('content-range')]).toEqual([206, 'bytes 300000-699998/700000']); expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(300_000, 699_999))).toBe(true)
    // The machine gives the first piece of that part with its first answer.
    expect(b.asked.slice(4)).toEqual([{ path, beyond: true, range: 'bytes=300000-699998', had: `"${version}"` }, { path, beyond: true, from: 300_000 + PIECE, to: 699_999, version }])
    // It was changed since: all of the new one. And none of these bytes are there.
    const anew = await b.get('file', path, { range: 'bytes=1-3', had: '"1-1"' }); expect([anew.status, (await anew.arrayBuffer()).byteLength]).toEqual([200, 700_000])
    expect(await b.refusal(b.get('file', path, { range: 'bytes=700000-' }))).toMatchObject({ status: 416, code: 'range', bytes: 700_000 })
    expect(b.lines()).toEqual([[A, 'files', path, 'ok'], [A, 'file', path, 'ok'], [A, 'file', path, 'ok'], [A, 'file', path, 'ok'], [A, 'file', 'range', 'refused']])
  })

  it('may be a folder, or lie elsewhere when whoever asks may have what a session handed over: the machine is told whether they may', async () => {
    const b = await between(), entry = { name: 'a.md', kind: 'file', bytes: 3, mtimeMs: 5 }, { told } = picture(Buffer.from('PNG'))
    await b.serves(({ path, look }) => path === '' ? { shown: { folder: '/work', path: '', kind: 'folder', cut: true, entries: [entry, { name: 'b', kind: 'folder', sealed: true, more: 'x' }, { name: 'c\n', kind: 'file' }, { name: 'd', kind: 'door' }, 7, ...Array.from({ length: 600 }, () => entry)] } }
      : path === 'pipe' ? { shown: { folder: '/work', path, kind: 'other', bytes: 1 } } : look ? { shown: { ...told, kind: 'file', folder: '/work/out', sealed: true }, beyond: true } : { file: told, beyond: true, from: 0, data: Buffer.from('PNG').toString('base64') })
    const seen = await (await b.get('files', '')).json() as { entries: unknown[] }; expect(seen).toMatchObject({ ok: true, id: A, folder: '/work', path: '', kind: 'folder', cut: true }); expect(seen.entries.slice(0, 3)).toEqual([entry, { name: 'b', kind: 'folder', sealed: true }, entry]); expect(seen.entries).toHaveLength(497)
    expect(await (await b.get('files', 'pipe')).json()).toEqual({ ok: true, id: A, folder: '/work', path: 'pipe', kind: 'other' }); expect(await (await b.get('files', '/work/out/图.png', { at: 7 })).json()).toMatchObject({ sealed: true })
    expect(await (await b.get('file', '/work/out/图.png', { at: 7, by: b.token('session.files') })).text()).toBe('PNG'); expect(b.asked.map(({ beyond }) => beyond)).toEqual([true, true, true, false])
    // Which file it was stands in the record whole when it lies elsewhere.
    expect(b.lines()).toEqual([[A, 'files', '', 'ok'], [A, 'files', 'pipe', 'ok'], [A, 'files', '/work/out/图.png', 'ok'], [A, 'file', '/work/out/图.png', 'ok']])
  })

  it('is refused in the machine\'s words where these are known, and otherwise it could not be read', async () => {
    const b = await between(), { told } = picture(); let says: object = {}; await b.serves(() => says)
    for (const [refused, answer] of [
      ...([['path', 400], ['outside', 403], ['sealed', 403], ['no-folder', 404], ['not-found', 404], ['not-a-file', 409], ['unreadable', 500]] as const).map(([code, status]) => [{ code, error: 'why', more: 'x' }, { status, code, error: 'why' }] as const),
      [{ code: 'outside', error: 'a\nb', needs: 'session.handed' }, { status: 403, code: 'outside', error: 'that machine could not read it', needs: 'session.handed' }], [{ code: 'outside', needs: 'all' }, { status: 403, code: 'outside' }],
      [{ code: 'unreadable', error: 'it asks', why: 'asks' }, { status: 500, code: 'unreadable', error: 'it asks', why: 'asks', next: expect.stringContaining('on its screen') }], [{ code: 'unreadable', why: 'else' }, { status: 500, code: 'unreadable' }], [{ code: 'toString' }, { status: 500, code: 'unreadable' }],
      [{ code: 'outside', error: 'a\u0085b' }, { status: 403, code: 'outside', error: 'that machine could not read it' }],
    ] as ReadonlyArray<readonly [object, Record<string, unknown>]>) for (const what of ['files', 'file'] as const) {
      says = { refused }; const got = await b.refusal(b.get(what, 'x', { at: 1 })); expect(got, JSON.stringify(refused)).toMatchObject({ ok: false, ...answer }); expect(Object.keys(got).filter(key => !['status', 'ok', 'code', 'error', 'next', ...Object.keys(answer)].includes(key)), JSON.stringify(refused)).toEqual([])
    }
    // What is no answer to the question, or tells of a file in a way this host does not hand on.
    for (const odd of [{}, { shown: { ...told, kind: 'file' } }, ...[{ path: 7 }, { absolutePath: 'a\r\nb' }, { bytes: -1 }, { bytes: 1.5 }, { mtimeMs: 'now' }, { mtimeMs: 1e20 }, { version: '1-1"\r\nX: y' }, { version: undefined }].map(more => ({ shown: { ...told, folder: '/work', kind: 'file', ...more }, file: { ...told, ...more } })), { shown: { folder: '/work', path: 'x', kind: 'door' } }, { shown: { folder: '/work', path: 'x', kind: 'folder' } }]) for (const what of ['files', 'file'] as const) {
      says = odd; expect(await b.refusal(b.get(what, 'x')), JSON.stringify(odd)).toMatchObject({ status: 500, code: 'unreadable', error: 'a small box could not read it' })
    }
    expect(new Set(b.lines().map(([, , , outcome]) => outcome))).toEqual(new Set(['refused']))
  })

  it('is for a delegate that names it, of a session one machine tells of and gives files of, while it is there', async () => {
    const b = await between(), silent = await b.refusal(b.get('files', 'x')); expect(silent).toMatchObject({ status: 504, code: 'machine-silent', error: expect.stringContaining('a small box') })
    await b.serves(({ look }) => look ? undefined : {}); await b.node.ctx.plugin(MockGuiConnection)
    for (const id of [A, 'claude-code:none']) { const login = await fetch(`${b.node.baseUrl}/__dsh_a2a/user/session/files?id=${id}`, { headers: mockGuiLogin() }); expect(login.status).toBe(403); expect(await login.json()).toMatchObject({ code: 'owner-delegate-scope', next: expect.stringContaining('session.files') }) }
    for (const by of [b.token(), b.token('session.read'), b.token('session.handed'), b.reports]) expect((await b.get('files', 'x', { by })).status).toBe(403)
    await b.report([b.row('a'), b.row('b', {}), b.row('c', { files: 'yes' })]); expect(await b.can('claude-code:b')).toEqual([]); expect(await b.can('claude-code:c')).toEqual([])
    for (const id of ['claude-code:b', 'claude-code:c']) expect(await b.refusal(b.get('files', 'x', { id }))).toMatchObject({ status: 404, code: 'not-readable', next: expect.stringContaining('--files') })
    expect(await b.refusal(b.get('files', 'x', { id: 'claude-code:none' }))).toMatchObject({ status: 404, code: 'unknown-session' }); expect(await b.refusal(b.get('files', 'x', { id: 'nobody' }))).toMatchObject({ status: 400, code: 'id' }); expect(await b.refusal(b.get('files', 'x', { at: 'z' }))).toMatchObject({ status: 400, code: 'at' })
    // Two tell of the same one: nobody knows whose folder it is.
    for (const id of ['codex:aaaaaaaa-1111-2222-3333-444444444444', 'claude-code:twice', 'antigravity:twice']) {
      const both = { id, name: 'c', harness: id.split(':')[0], state: 'idle', files: true }; await b.report([both]); expect(await b.can(id)).toEqual(['files']); await b.report([both], 'aaaaaaaaaaaa')
      expect(await b.can(id)).toEqual([]); for (const what of ['files', 'file'] as const) expect(await b.refusal(b.get(what, 'x', { id }))).toMatchObject({ status: 404, code: 'not-readable', error: 'more than one report has this session id' })
    }
    expect(b.asked).toEqual([])
  })

  it('goes out as far as 20 MiB at a time', async () => {
    const most = 20 * 1024 * 1024, b = await between(), { told } = picture(Buffer.alloc(0)), long = { ...told, bytes: most + 1, version: `1-${String(most + 1)}` }
    await b.serves(({ range, from, to }) => { const part = from === undefined ? partAsked(range, undefined, long)! : { from, to: to! }; return { file: long, from: part.from, data: Buffer.alloc(Math.min(PIECE, part.to - part.from), 120).toString('base64') } })
    expect(await b.refusal(b.get('file', 'x'))).toMatchObject({ status: 413, code: 'too-large', bytes: most + 1, most, next: expect.stringContaining('Range') })
    const part = await b.get('file', 'x', { range: `bytes=1-${String(most)}` }); expect(part.status).toBe(206); let bytes = 0; for await (const piece of part.body!) bytes += piece.length; expect(bytes).toBe(most)
  })

  it('is asked for once more where a piece got lost, and cut off when that does not come either, or the file was changed meanwhile', async () => {
    const b = await between(), { bytes, about: { version }, gives } = picture(), odd = new Map<number, Array<object | undefined>>(); let first: object = {}
    await b.serves(file => file.from === undefined ? { ...gives(file), ...first } : odd.get(file.from)?.shift() ?? gives(file))
    // Shorter than it was asked for, nothing, and a refusal; the second time it is right. The first piece, too, may be less than it could be.
    odd.set(PIECE, [{ data: 'eA==' }]); odd.set(2 * PIECE, [{ refused: { code: 'not-found' } }]); expect(Buffer.from(await (await b.get('file', 'x')).arrayBuffer()).equals(bytes)).toBe(true); expect(b.asked).toHaveLength(5)
    odd.set(PIECE, [{}, {}]); const cut = await b.get('file', 'x'); expect(cut.status).toBe(200); expect(await Promise.race([cut.arrayBuffer().then(() => 'whole', () => 'cut'), new Promise(go => { setTimeout(go, 3_000, 'waits') })])).toBe('cut')
    // What comes first is from somewhere else in the file, or more than was asked for: no byte of that goes out.
    first = { from: 5, data: bytes.subarray(5, 5 + PIECE).toString('base64') }; expect(Buffer.from(await (await b.get('file', 'x')).arrayBuffer()).equals(bytes)).toBe(true)
    first = { data: bytes.subarray(0, PIECE).toString('base64') }; const { hostname, port } = new URL(b.node.baseUrl), wire = connect(Number(port), hostname), all: Buffer[] = []; wire.on('data', piece => { all.push(piece) })
    wire.write(`GET /__dsh_a2a/user/session/file?id=${A}&path=x HTTP/1.1\r\nHost: ${hostname}:${port}\r\nx-dsh-owner-delegate: ${b.token('session.files')}\r\nRange: bytes=0-2\r\nIf-Range: "${version}"\r\nConnection: close\r\n\r\n`)
    await once(wire, 'close'); const came = Buffer.concat(all); expect(came.toString('latin1')).toContain('Content-Range: bytes 0-2/700000'); expect(came.subarray(came.indexOf('\r\n\r\n') + 4)).toEqual(bytes.subarray(0, 3))
  })

  it('waits for its turn: three pieces are asked for at once, of whichever files, and none for whoever has gone meanwhile', async () => {
    const b = await between(), { bytes, gives } = picture(), held: Array<() => void> = []; let holds = true, out = 0, most = 0
    await b.serves(async file => { most = Math.max(most, ++out); if (holds) await new Promise<void>(go => { held.push(go) }); out--; return gives(file) })
    const whole = async (path: string): Promise<boolean> => Buffer.from(await (await b.get('file', path)).arrayBuffer()).equals(bytes), four = ['1', '2', '3', '4'].map(whole); await vi.waitFor(() => { expect(held).toHaveLength(3) })
    const gone = new AbortController(), left = ['files', 'file'].map(what => fetch(`${b.node.baseUrl}/__dsh_a2a/user/session/${what}?id=${A}&path=gone`, { headers: { 'x-dsh-owner-delegate': b.token('session.files') }, signal: gone.signal }).catch(() => 'left')), last = b.get('files', 'last')
    // Another machine is asked meanwhile.
    await b.report([b.row('z')], 'aaaaaaaaaaaa'); await b.serves(() => ({ shown: { folder: '/z', path: '', kind: 'other' }, beyond: false }), 'aaaaaaaaaaaa', 'claude-code:z'); expect(await (await b.get('files', '', { id: 'claude-code:z' })).json()).toMatchObject({ folder: '/z' })
    await new Promise(go => { setTimeout(go, 200) }); gone.abort(); expect(await Promise.all(left)).toEqual(['left', 'left']); await new Promise(go => { setTimeout(go, 100) }); holds = false; for (const go of held) go()
    expect(await Promise.all(four)).toEqual([true, true, true, true]); expect((await last).status).toBe(200); expect([most, b.asked.map(({ path }) => path).includes('gone')]).toEqual([3, false]); expect(b.lines().filter(([target]) => target === A).map(([, , file]) => file)).toEqual(Array(5).fill('out/图.png'))
    // One that went away in the middle: the rest of it is not asked for.
    const some = new AbortController(), begun = b.asked.length; holds = true; held.length = 0; const middle = fetch(`${b.node.baseUrl}/__dsh_a2a/user/session/file?id=${A}&path=long`, { headers: { 'x-dsh-owner-delegate': b.token('session.files') }, signal: some.signal })
    await vi.waitFor(() => { expect(held).toHaveLength(1) }); held[0]!(); expect((await middle).status).toBe(200); await vi.waitFor(() => { expect(held).toHaveLength(3) }); some.abort(); await new Promise(go => { setTimeout(go, 100) }); holds = false; for (const go of held) go()
    expect((await b.get('files', 'x')).status).toBe(200); expect(b.asked.length - begun).toBe(4)
  })
})

describe('the program itself', () => {
  /** It runs at a made-up desk, where a session works in a folder below the home folder, and reports to a real host. */
  async function runs(desk = deskWith(), ...more: string[]) {
    const b = await between(), cli = join(desk.home, 'cli'), work = join(desk.home, 'work'); mkdirSync(cli); mkdirSync(join(work, 'pages'), { recursive: true }); writeFileSync(join(work, 'pages', 'one.html'), '<h1>one</h1>')
    writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [b.node.baseUrl]: { token: b.reports, id: 'd-1', name: 'fixture' } } })); desk.session({ cwd: work }); let printed = ''
    const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', '--interval', '10', '--home', b.node.baseUrl, ...more], { env: { PATH: desk.path, HOME: desk.home, A2A_CLI_HOME: cli } }), ended = once(program, 'close')
    for (const stream of [program.stdout, program.stderr]) stream.on('data', chunk => { printed += String(chunk) })
    onTestFinished(async () => { program.kill(); await ended })
    const id = desk.id, ready = (what = 'files', one = id): Promise<void> => vi.waitFor(async () => { const { sessions } = await b.call('GET', 'user/sessions'); expect(sessions.find((row: { id: string }) => row.id === one)?.can, printed).toContain(what) }, { timeout: 15_000, interval: 100 })
    /** Its log has one more answer, written while it stood in `cwd` (null: that is not told). @returns the place of that answer. */
    const says = (text: string, cwd: string | null = work): number => { const at = statSync(desk.record).size; desk.log(id.startsWith('claude') ? { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text }] } } : { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: text }); return at }
    return { ...b, id, desk, work: realpathSync.native(work), says, ready, printed: () => printed, look: (path: string, more: object = {}) => b.get('files', path, { id, ...more }), open: (path: string, more: object = {}) => b.get('file', path, { id, ...more }), notes: () => readFileSync(join(cli, 'files.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>) }
  }

  it('gives what lies in the folder of a session, and from elsewhere what that one handed over: as the host does with its own', async () => {
    const r = await runs(undefined, '--files'), beside = join(r.desk.home, 'beside'), bytes = randomBytes(4_000_001); mkdirSync(beside); writeFileSync(join(beside, '图 1.png'), bytes); writeFileSync(join(beside, 'one.html'), 'another'); writeFileSync(join(r.work, '.env'), 'FAKE_KEY=demo'); await r.ready()
    const rootSeen = await (await r.look('')).json() as { entries: Record<string, unknown>[] }
    expect(rootSeen).toMatchObject({ folder: r.work, kind: 'folder', entries: [{ name: 'pages', kind: 'folder' }, { name: '.env', kind: 'file', bytes: 13 }] })
    expect(rootSeen.entries.every(entry => !('sealed' in entry))).toBe(true)
    expect(await (await r.look('pages/one.html')).json()).toMatchObject({ absolutePath: join(r.work, 'pages', 'one.html'), bytes: 12, type: 'text/html; charset=utf-8' }); expect(await (await r.open('~/work/pages/one.html')).text()).toBe('<h1>one</h1>'); expect(await (await r.open('.env')).text()).toBe('FAKE_KEY=demo')
    // The session names one that lies beside its folder, and one by the way from where it stood then: there is another of that name in the folder.
    const at = r.says(`在 [图](${encodeURI(join(beside, '图 1.png'))})`), there = r.says('see `one.html`', beside); writeFileSync(join(r.work, 'one.html'), 'not this one')
    expect(Buffer.from(await (await r.open(join(beside, '图 1.png'), { at })).arrayBuffer()).equals(bytes)).toBe(true); expect(await (await r.open('one.html', { at: there })).text()).toBe('another'); expect(await (await r.open('one.html')).text()).toBe('not this one')
    const only = { by: r.token('session.files') }; for (const [path, more, needs] of [[join(beside, '图 1.png'), { at, ...only }, 'session.handed'], [join(beside, '图 1.png'), {}, undefined], [join(beside, '图 1.png'), { at: there }, undefined], [join(beside, '图 1.png'), { at: at + 1 }, undefined], [join(beside, 'one.html'), { at }, undefined], ['one.html', { at: there, ...only }, 'session.handed']] as const) { const no = await r.refusal(r.open(path, more)); expect([no.status, no.code, no.needs], path).toEqual([403, 'outside', needs]) }
    // Each look that was given is noted there: which file, never what is in it.
    expect(r.notes().map(({ session, look, file }) => [session, look, String(file).slice(r.desk.home.length)])).toEqual(expect.arrayContaining([[r.id, true, expect.any(String)], [r.id, undefined, expect.stringContaining('图 1.png')], [r.id, undefined, expect.stringContaining('.env')]])); expect(r.notes()).toHaveLength(7); expect(await r.refusal(r.open('pages/one.html', { range: 'bytes=100-' }))).toMatchObject({ status: 416, code: 'range', bytes: 12 }); expect(JSON.stringify(r.notes())).not.toContain('FAKE_KEY'); expect(statSync(join(r.desk.home, 'cli', 'files.jsonl')).mode & 0o077).toBe(0); expect(r.printed()).toContain('and gives files')
  })

  it('finds what a session names by the way from where it had stood before, the latest place first, and below its folder only', async () => {
    const r = await runs(undefined, '--files'), beside = join(r.desk.home, 'beside'), [a, b] = ['a', 'b'].map(name => join(r.work, name)) as [string, string]; mkdirSync(join(b, 'deep'), { recursive: true })
    for (const folder of [beside, a, b]) { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'note.md'), folder) } writeFileSync(join(a, 'plan.md'), 'plan'); writeFileSync(join(b, 'deep', 'far.md'), 'far'); writeFileSync(join(beside, 'only.md'), 'beside'); await r.ready()
    const early = r.says('see `pages/one.html`', beside); r.says('one', a); r.says('two', b); r.desk.log({ type: 'user', cwd: b, toolUseResult: { cwd: a } }); r.says('three', beside); r.desk.log({ type: 'summary', cwd: 7 })
    const at = r.says('see `note.md`, `plan.md`, `deep/far.md`, `only.md`'), found = async (path: string, more: object = { at }): Promise<unknown> => { const res = await r.open(path, more); return res.ok ? await res.text() : (await res.json() as { code: string }).code }
    expect([await found('note.md'), await found('plan.md'), await found('deep/far.md'), await found('only.md'), await found('note.md', {}), await found('pages/one.html', { at: early })]).toEqual([b, 'plan', 'far', 'not-found', 'not-found', '<h1>one</h1>'])
    // A guess does not lead out of its folder, neither by `..` nor by a link; and a place it knew by a link is the one that link leads to.
    writeFileSync(join(r.desk.home, 'up.md'), 'above'); symlinkSync(join(r.desk.home, 'up.md'), join(b, 'away.md')); mkdirSync(join(r.work, 'c')); writeFileSync(join(r.work, 'c', 'in.md'), 'c'); symlinkSync(join(r.work, 'c'), join(r.desk.home, 'to-c'))
    r.says('four', join(r.desk.home, 'to-c')); const next = r.says('see `../up.md`, `away.md`, `in.md`', a); expect([await found('../up.md', { at: next }), await found('away.md', { at: next }), await found('in.md', { at: next })]).toEqual(['not-found', 'not-found', 'c'])
    expect(await found('in.md', { at: r.says('see `in.md`', join(r.desk.home, 'to-c')), by: r.token('session.files') })).toBe('c')
    // What it had stood in long before is not looked for.
    r.desk.log({ type: 'attachment', cwd: r.work, data: 'x'.repeat(4 * 1024 * 1024) }); const late = r.says('see `plan.md`'); expect(await found('plan.md', { at: late })).toBe('not-found')
  })

  it('has no folder for a session that was started in the home folder, or above it: only what it handed over is shown', async () => {
    const r = await runs(undefined, '--files'); writeFileSync(join(r.desk.home, 'mine.txt'), 'private'); await r.ready(); const at = r.says('see pages/one.html and ~/mine.txt')
    for (const [name, cwd] of [['at home', r.desk.home], ['above', join(r.desk.home, '..')]] as const) {
      r.desk.session({ cwd, name }); await vi.waitFor(async () => { expect((await r.call('GET', 'user/sessions')).sessions.map((row: { name: string }) => row.name)).toContain(name) }, { timeout: 15_000, interval: 100 })
      expect(await r.refusal(r.look(''))).toMatchObject({ status: 404, code: 'no-folder' }); expect(await r.refusal(r.open('mine.txt'))).toMatchObject({ code: 'no-folder' }); expect(await (await r.open('~/mine.txt', { at })).text()).toBe('private'); expect(await (await r.open('pages/one.html', { at })).text()).toBe('<h1>one</h1>')
    }
  })

  it('takes a guess for no more than that when a session has no folder, or its log does not say where it stood', async () => {
    const r = await runs(undefined, '--files'), beside = join(r.desk.home, 'beside'), by = r.token('session.files'); mkdirSync(beside); writeFileSync(join(beside, 'only.md'), 'beside'); writeFileSync(join(r.desk.home, 'mine.txt'), 'at home')
    r.desk.session({ cwd: r.desk.home, name: 'at home' }); await vi.waitFor(async () => { expect((await r.call('GET', 'user/sessions')).sessions[0]).toMatchObject({ name: 'at home', can: expect.arrayContaining(['files']) }) }, { timeout: 15_000, interval: 100 })
    // It stands where it was started then. Where it had been before is no place it spoke of.
    r.says('one', beside); const at = r.says('see `mine.txt`, `only.md`', null); expect(await (await r.open('mine.txt', { at })).text()).toBe('at home'); expect(await r.refusal(r.open('mine.txt', { at, by }))).toMatchObject({ status: 404, code: 'no-folder' }); expect(await r.refusal(r.open('only.md', { at }))).toMatchObject({ status: 404, code: 'not-found' })
  })

  it('knows the folder of a session of Codex from its record', async () => {
    const desk = deskWith(), codex = codexAt(desk.home, { cwd: join(desk.home, 'work') }), id = `codex:${THREAD}`; codex.starts(); codex.user('make a page'); const r = await runs(desk, '--files', '--sources', 'codex'); await r.ready('files', id)
    expect(await (await r.open('pages/one.html', { id })).text()).toBe('<h1>one</h1>'); writeFileSync(join(desk.home, 'beside.md'), '# beside'); const at = statSync(codex.path).size; codex.says(`see ${join(desk.home, 'beside.md')}`)
    expect(await (await r.open(join(desk.home, 'beside.md'), { id, at })).text()).toBe('# beside'); expect(await r.refusal(r.open(join(desk.home, 'beside.md'), { id }))).toMatchObject({ code: 'outside' })
    const next = statSync(codex.path).size; codex.says('see ../beside.md'); expect(await (await r.open('../beside.md', { id, at: next })).text()).toBe('# beside')
  })

  it('gives of a conversation of Antigravity also what lies in the folder that one keeps for it; nothing of any session when it was started without --files', async () => {
    const desk = deskWith({ harness: 'antigravity' }), own = join(desk.home, '.gemini', 'antigravity-cli', 'brain', 'one'), beside = join(desk.home, 'beside.md'); desk.set({ cwd: join(desk.home, 'work') }); writeFileSync(join(own, 'plan.md'), '# plan'); writeFileSync(beside, '# beside')
    const r = await runs(desk, '--files'), by = r.token('session.files'); await r.ready(); expect(await (await r.open(join(own, 'plan.md'), { by })).text()).toBe('# plan'); expect(await (await r.open('pages/one.html', { by })).text()).toBe('<h1>one</h1>')
    expect(await r.refusal(r.open(beside))).toMatchObject({ code: 'outside' }); const at = r.says(`见 file://${beside}`); expect(await (await r.open(beside, { at })).text()).toBe('# beside')
    // At home it has that one folder. It stands in the other one, so what it names by the way is not beside its conversation.
    mkdirSync(join(own, '..', 'two')); writeFileSync(join(own, '..', 'two', 'plan.md'), 'of another'); desk.set({ cwd: desk.home }); await vi.waitFor(async () => { expect(await r.refusal(r.open('pages/one.html'))).toMatchObject({ code: 'not-found' }) }, { timeout: 15_000, interval: 200 })
    const last = r.says('见 `beside.md`、`plan.md`、`../two/plan.md`'), found = async (path: string): Promise<unknown> => { const res = await r.open(path, { at: last }); return res.ok ? await res.text() : (await res.json() as { code: string }).code }; expect([await found('beside.md'), await found('plan.md'), await found('../two/plan.md')]).toEqual(['# beside', '# plan', 'not-found'])
    const other = await runs(); await other.ready('read'); expect(await other.can('claude-code:one')).toEqual(['read']); expect(await other.refusal(other.look(''))).toMatchObject({ status: 404, code: 'not-readable', next: expect.stringContaining('--files') })
  })
})
