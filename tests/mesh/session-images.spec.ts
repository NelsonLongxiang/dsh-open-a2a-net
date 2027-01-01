// @vitest-environment node
/**
 * End-to-end HTTP mesh tests for sending images from the owner's page to a remote reporting machine:
 * upload (`POST /__dsh_a2a/user/session/image`), `can: [..., 'image']`, scoped download via `/user/sessions/asked?image=`,
 * prompt delivery with images (including empty text), old-reporter `409 no-images`, and transcript readback without paths.
 */
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reporter } from '../../cli/reporter.mjs'
import { AcpSessions } from '../../src/acp-sessions.ts'
import type { AcpHarness } from '../../src/acp-harnesses.ts'
import { IMAGE_MAX_BYTES } from '../../src/session-images.ts'
import { formatWindowWithPictures } from '../../src/session-pictures.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { bootNode, bootWithRetry, MockGuiConnection, postJson, reservePorts, tmpHome, type MeshNode } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const close of open.splice(0).reverse()) await close()
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xde, 0xad, 0xbe, 0xef])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0x02])
const WEBP = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20])
const LOCAL_SEAT = 'session-aaaaaaaa11112222'
const MACHINE = { id: '0123456789ab', name: 'TestMac' }
const HOME_ID = 'ba9876543210'
const BROWSER = { id: 'b'.repeat(32), name: 'TestBrowser' }
const SPEAKER = { kind: 'owner', id: 'owner-1', name: 'Owner' }

const host = async (): Promise<MeshNode> => await bootWithRetry(async () => {
  const [port] = await reservePorts(1)
  const node = await bootNode({ name: 'H', session: 'img-host', team: 'dsh', agentId: LOCAL_SEAT, sessionNodes: true, port, home: tmpHome(), peers: [] })
  node.ctx.plugin(MockGuiConnection)
  await postJson(node.baseUrl, '/__dsh_a2a/join', { id: LOCAL_SEAT })
  open.push(() => node.dispose())
  return node
})

let seq = 0
const token = (n: MeshNode, ...scope: OwnerAction[]): string => {
  const id = `d${String(++seq)}`
  const io = {
    read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p: string, t: string) => { writeFileSync(p, t) },
    now: () => new Date(),
    random: () => ({ id, token: `dshod_fixture-${id}` }),
  }
  return issueOwnerDelegate(join(n.home, 'a2a', 'owner-delegates.json'), id, 30, io, scope.length === 0 ? undefined : scope).token
}

describe('mesh HTTP session images', () => {
  it('enforces upload scope, format, size, and session capability, and gates downloads to the active asked reporter', async () => {
    const n = await host()
    const reportTok = token(n, 'session.report')
    const voiceTok = token(n, 'session.owner-voice', 'session.list', 'session.read')
    const promptOnlyTok = token(n, 'session.prompt')
    const unscopedTok = token(n)

    // Report one new-client session (images: true) and one old-client session (no images field)
    await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': reportTok },
      body: JSON.stringify({ machine: MACHINE, home: HOME_ID, images: true, sessions: [{ id: 'claude-code:new-1', name: 'new', harness: 'claude-code', state: 'idle', say: true }] }),
    })
    await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': reportTok },
      body: JSON.stringify({ machine: { id: '0123456789ac', name: 'OldMac' }, home: HOME_ID, sessions: [{ id: 'claude-code:old-1', name: 'old', harness: 'claude-code', state: 'idle', say: true }] }),
    })

    // Start a say long-poll from TestMac so `asks.hears(reporter, 'say')` is true
    const ac = new AbortController()
    const poll1 = fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&for=say`, {
      headers: { 'X-DSH-Owner-Delegate': reportTok }, signal: ac.signal,
    }).catch(() => undefined)
    const acOld = new AbortController()
    const pollOld = fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=0123456789ac&home=${HOME_ID}&for=say`, {
      headers: { 'X-DSH-Owner-Delegate': reportTok }, signal: acOld.signal,
    }).catch(() => undefined)
    open.push(async () => { ac.abort(); acOld.abort(); await poll1; await pollOld })
    await new Promise(r => setTimeout(r, 80))

    // List sessions: `can` has `image` ONLY on claude-code:new-1 (not old-1, not local DSH seat)
    const listRes = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, { headers: { 'X-DSH-Owner-Delegate': voiceTok } })
    const listJson = await listRes.json() as { sessions: Array<{ id: string; can: string[] }> }
    expect(listJson.sessions.find(s => s.id === 'claude-code:new-1')?.can).toContain('image')
    expect(listJson.sessions.find(s => s.id === 'claude-code:old-1')?.can).not.toContain('image')
    expect(listJson.sessions.find(s => s.id === LOCAL_SEAT)?.can).not.toContain('image')

    // Scope refusals: prompt-only & unscoped delegates refused 403 owner-voice-required
    for (const badTok of [promptOnlyTok, unscopedTok]) {
      const r = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, {
        method: 'POST', headers: { 'X-DSH-Owner-Delegate': badTok }, body: PNG,
      })
      expect(r.status).toBe(403)
      expect((await r.json() as Record<string, unknown>).code).toBe('owner-voice-required')
    }

    // Session refusals: unknown -> 404, local DSH -> 409 no-images, old reporter -> 409 no-images
    const rUnknown = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:none`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG })
    expect(rUnknown.status).toBe(404)
    expect((await rUnknown.json() as Record<string, unknown>).code).toBe('unknown-session')

    const rLocal = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${LOCAL_SEAT}`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG })
    expect(rLocal.status).toBe(409)
    expect((await rLocal.json() as Record<string, unknown>).code).toBe('no-images')

    const rOld = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:old-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG })
    expect(rOld.status).toBe(409)
    expect((await rOld.json() as Record<string, unknown>).code).toBe('no-images')

    // Type & size refusals
    const rBadType = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: Buffer.from('plain text') })
    expect(rBadType.status).toBe(400)
    expect(await rBadType.json()).toMatchObject({ code: 'images', why: 'type' })

    const rTooBig = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, {
      method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]),
    })
    expect(rTooBig.status).toBe(400)
    expect(await rTooBig.json()).toMatchObject({ code: 'images', why: 'size' })

    // One that does not say how long it is, and goes on: told as soon as it is too much, not when it is over.
    const going = request(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok } }), told = once(going, 'response') as Promise<[IncomingMessage]>; going.on('error', () => {}); going.write(Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)])); expect((await told)[0].statusCode).toBe(400); going.destroy()
    // One whose line breaks in the middle is not kept, and the host goes on.
    const cut = request(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok, 'Content-Length': PNG.length } }); cut.on('error', () => {}); cut.write(PNG.subarray(0, 12)); await new Promise(r => setTimeout(r, 100)); cut.destroy()

    // Valid uploads: PNG, JPEG, WebP + dedup
    const upPng = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG })).json() as { ok: boolean; image: string; bytes: number }
    const upPng2 = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG })).json() as { ok: boolean; image: string; bytes: number }
    const upJpeg = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: JPEG })).json() as { ok: boolean; image: string; bytes: number }
    const upWebp = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=claude-code:new-1`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: WEBP })).json() as { ok: boolean; image: string; bytes: number }
    expect(upPng).toMatchObject({ ok: true, bytes: PNG.length })
    expect(upPng2.image).toBe(upPng.image)
    expect(upJpeg).toMatchObject({ ok: true, bytes: JPEG.length })
    expect(upWebp).toMatchObject({ ok: true, bytes: WEBP.length })

    // Prompt with images to local DSH session or old reporter -> 409 no-images
    const pLocal = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: LOCAL_SEAT, mode: 'steer', text: '', images: [upPng.image], speaker: SPEAKER, request_id: 'loc-1' }),
    })
    expect(pLocal.status).toBe(409)
    expect((await pLocal.json() as Record<string, unknown>).code).toBe('no-images')

    const pOld = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: 'claude-code:old-1', mode: 'steer', text: 'hi', images: [upPng.image], speaker: SPEAKER, browser: BROWSER, request_id: 'old-1' }),
    })
    expect(pOld.status).toBe(409)
    expect((await pOld.json() as Record<string, unknown>).code).toBe('no-images')

    // Before prompt starts, reporter CANNOT download the uploaded image
    const preDl = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&image=${upPng.image}`, { headers: { 'X-DSH-Owner-Delegate': reportTok } })
    expect(preDl.status).toBe(404)

    // Send prompt with PNG + empty text: poll1 wakes up with the ask metadata (no raw bytes)
    const promptPromise = fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: 'claude-code:new-1', mode: 'steer', text: '', images: [upPng.image], speaker: SPEAKER, browser: BROWSER, request_id: 'img-ok-1' }),
    })
    const askedRes = await poll1
    expect(askedRes).toBeDefined()
    const { ask } = await askedRes!.json() as { ask: { id: string; text: string; images: Array<{ image: string; type: string; bytes: number; sha256: string }> } }
    expect(ask.text).toBe('')
    expect(ask.images).toHaveLength(1)
    expect(ask.images[0]!.image).toBe(upPng.image)

    // While ask is active: wrong reporter gets 404, un-named JPEG gets 404, right reporter gets exact PNG bytes
    expect((await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=0123456789ac&home=${HOME_ID}&image=${upPng.image}`, { headers: { 'X-DSH-Owner-Delegate': reportTok } })).status).toBe(404)
    expect((await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&image=${upJpeg.image}`, { headers: { 'X-DSH-Owner-Delegate': reportTok } })).status).toBe(404)
    const dlRes = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&image=${upPng.image}`, { headers: { 'X-DSH-Owner-Delegate': reportTok } })
    expect(dlRes.status).toBe(200)
    expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(PNG)
    const rest = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&image=${upPng.image}&from=10`, { headers: { 'X-DSH-Owner-Delegate': reportTok } })
    expect(Buffer.from(await rest.arrayBuffer())).toEqual(PNG.subarray(10))
    // The next piece is asked for on a connection of its own: this one may be closed by the time a slow line has brought it.
    expect(rest.headers.get('connection')).toBe('close')

    // Reporter finishes the ask
    await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': reportTok },
      body: JSON.stringify({ ask: ask.id, said: { delivered: 'steered' } }),
    })
    const promptRes = await promptPromise
    expect(promptRes.status).toBe(200)
    expect(await promptRes.json()).toMatchObject({ ok: true, id: 'claude-code:new-1', delivered: 'steered', request_id: 'img-ok-1' })

    // Once ask finished, download grant is immediately revoked!
    const postDl = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&image=${upPng.image}`, { headers: { 'X-DSH-Owner-Delegate': reportTok } })
    expect(postDl.status).toBe(404)

    // Host audit records imageCount/bytes/sha256, never raw PNG bytes or file paths
    const auditText = readFileSync(join(n.home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8')
    expect(auditText).toContain('"action":"image"')
    expect(auditText).toContain('"imageCount":1')
    expect(auditText).not.toContain('pictures/')
  })

  it('strips window picture notes into { type: "image" } blocks when reading back via GET /__dsh_a2a/user/session?format=events', async () => {
    const n = await host()
    const reportTok = token(n, 'session.report')
    const voiceTok = token(n, 'session.owner-voice', 'session.list', 'session.read')

    const dir = mkdtempSync(join(tmpdir(), 'a2a-rep-img-'))
    const files = join(dir, 'home'), cliDir = join(dir, 'cli')
    mkdirSync(join(files, '.claude', 'sessions'), { recursive: true })
    mkdirSync(join(files, '.claude', 'projects', '-work'), { recursive: true })
    mkdirSync(cliDir, { recursive: true })

    const picPath = join(cliDir, 'pictures', '0123456789abcdef01234567-1.png')
    const fullTyped = formatWindowWithPictures('请看这张截图', [picPath])
    const t = Date.now()
    writeFileSync(join(files, '.claude', 'sessions', '1.json'), JSON.stringify({ pid: process.pid, sessionId: 'win-1', name: 'win-1', cwd: '/work', status: 'idle', statusUpdatedAt: t }))
    writeFileSync(join(files, '.claude', 'projects', '-work', 'win-1.jsonl'), `${JSON.stringify({ type: 'user', timestamp: new Date(t).toISOString(), origin: { kind: 'human' }, message: { content: fullTyped } })}\n`)

    const reportedBodies: Array<Record<string, unknown>> = []
    const call = async (method: string, path: string, body: unknown, _ms: number, headers: Record<string, string> = {}, signal?: AbortSignal) => {
      const res = await fetch(`${n.baseUrl}${path}`, {
        method, signal,
        headers: { 'X-DSH-Owner-Delegate': reportTok, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}),
      })
      if (method === 'POST' && path === '/__dsh_a2a/user/sessions' && body !== undefined) {
        const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
        reportedBodies.push(JSON.parse(raw) as Record<string, unknown>)
      }
      return await res.json()
    }
    const rep = reporter({ call, fails: (m: string) => { throw new Error(m) }, homeName: n.baseUrl, machine: MACHINE, home: HOME_ID, files, folder: cliDir, says: true })
    const onPromise = rep.on(60)
    // Real reporter advertises images: true in its report payload
    await vi.waitFor(() => { expect(reportedBodies.some(b => b.images === true)).toBe(true) }, { timeout: 10_000 })

    // Read events via host -> note stripped, { type: 'image' } present, NO local path
    // The first report is in a moment before the program listens for what is asked: until then the host answers 404 not-readable.
    const evRes = await vi.waitFor(async () => { const res = await fetch(`${n.baseUrl}/__dsh_a2a/user/session?id=claude-code:win-1&format=events&limit=10`, { headers: { 'X-DSH-Owner-Delegate': voiceTok } }); expect(res.status).toBe(200); return res }, { timeout: 10_000 })
    const evJson = await evRes.json() as { events: Array<{ data: { content: unknown[] } }> }
    expect(evJson.events).toHaveLength(1)
    expect(evJson.events[0]!.data.content).toEqual([{ type: 'text', text: '请看这张截图' }, { type: 'image' }])
    expect(JSON.stringify(evJson)).not.toContain(picPath)

    // Cleanly stop reporter (abort via host dispose)
    void onPromise
  })

  it('accepts images on a local DSH session when the host provides attachments and returns { type: "image" } on readback', async () => {
    const n = await host()
    const voiceTok = token(n, 'session.owner-voice', 'session.list', 'session.read')
    const admittedCalls: Array<readonly unknown[]> = []
    n.ctx.provide('attachments' as never, {
      imageLimits: { maxImageBytes: 50 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 50 * 1024 * 1024, maxImagePixels: 33_177_600, maxImageDimension: 8192, mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
      admitPromptContent: async (parts: readonly unknown[]) => {
        admittedCalls.push(parts)
        return parts.map((p, idx) => (p as { type: string }).type === 'image'
          ? { type: 'image', attachment: { attachmentId: `att_mesh_${String(idx)}`, mediaType: (p as { mediaType: string }).mediaType, bytes: Buffer.from(String((p as { data: string }).data), 'base64').length, width: 8, height: 8 } }
          : p)
      },
      isAttachmentError: () => false,
    } as never)

    // `can` now includes `image` on the local DSH session
    const listJson = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, { headers: { 'X-DSH-Owner-Delegate': voiceTok } })).json() as { sessions: Array<{ id: string; can: string[] }> }
    expect(listJson.sessions.find(s => s.id === LOCAL_SEAT)?.can).toContain('image')

    // Upload 2 images for the local DSH session
    const up1 = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${LOCAL_SEAT}`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG })).json() as { ok: boolean; image: string; bytes: number }
    const up2 = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${LOCAL_SEAT}`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: JPEG })).json() as { ok: boolean; image: string; bytes: number }
    expect(up1).toMatchObject({ ok: true, bytes: PNG.length })
    expect(up2).toMatchObject({ ok: true, bytes: JPEG.length })

    // Deliver text + 2 images, then replay same request_id
    const p1 = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: LOCAL_SEAT, mode: 'steer', text: 'two pictures', images: [up1.image, up2.image], speaker: SPEAKER, request_id: 'dsh-mesh-1' }),
    })
    expect(p1.status).toBe(200)
    expect(await p1.json()).toMatchObject({ ok: true, id: LOCAL_SEAT, delivered: 'steered', request_id: 'dsh-mesh-1' })
    expect(admittedCalls).toHaveLength(1)

    const p1Replay = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: LOCAL_SEAT, mode: 'steer', text: 'two pictures', images: [up1.image, up2.image], speaker: SPEAKER, request_id: 'dsh-mesh-1' }),
    })
    expect(p1Replay.status).toBe(200)
    expect(await p1Replay.json()).toMatchObject({ ok: true, replayed: true })
    expect(admittedCalls).toHaveLength(1)

    // Deliver image-only (empty text) via queue
    const p2 = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: LOCAL_SEAT, mode: 'queue', text: '', images: [up1.image], speaker: SPEAKER, request_id: 'dsh-mesh-2' }),
    })
    expect(p2.status).toBe(200)
    expect(await p2.json()).toMatchObject({ ok: true, id: LOCAL_SEAT, delivered: 'queued', request_id: 'dsh-mesh-2' })
    expect(admittedCalls).toHaveLength(2)
  })

  it('accepts images on Pi Web sessions, refuses Codex with "Codex 收不了图", keeps old Pi Web reporter safe, and enforces adversarial gates', async () => {
    const n = await host()
    const reportTok = token(n, 'session.report')
    const voiceTok = token(n, 'session.owner-voice', 'session.list', 'session.read')
    const promptOnlyTok = token(n, 'session.prompt')
    const piNew = 'pi-web:019b67d2-1071-70a6-b254-0123456789aa'
    const codexNew = 'codex:019b67d2-1071-70a6-b254-0123456789bb'
    const piOld = 'pi-web:019b67d2-1071-70a6-b254-0123456789cc'

    // New reporter advertises images: true on Pi Web row, while Codex stays native without row images.
    await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': reportTok },
      body: JSON.stringify({
        machine: MACHINE, home: HOME_ID, images: true,
        sessions: [
          { id: piNew, name: 'pi-new', harness: 'pi-web', state: 'idle', say: true, delivery: 'native', images: true },
          { id: codexNew, name: 'codex-new', harness: 'codex', state: 'idle', say: true, delivery: 'native' },
        ],
      }),
    })
    // Old 0.8.44 reporter sends report-level images: true without per-session images on Pi Web.
    await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': reportTok },
      body: JSON.stringify({
        machine: { id: '0123456789ad', name: 'OldBox' }, home: HOME_ID, images: true,
        sessions: [{ id: piOld, name: 'pi-old', harness: 'pi-web', state: 'idle', say: true, delivery: 'native' }],
      }),
    })

    const acNew = new AbortController(), acOld = new AbortController()
    const pollNew = fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${MACHINE.id}&home=${HOME_ID}&for=say`, {
      headers: { 'X-DSH-Owner-Delegate': reportTok }, signal: acNew.signal,
    }).catch(() => undefined)
    const pollOld = fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=0123456789ad&home=${HOME_ID}&for=say`, {
      headers: { 'X-DSH-Owner-Delegate': reportTok }, signal: acOld.signal,
    }).catch(() => undefined)
    open.push(async () => { acNew.abort(); acOld.abort(); await pollNew; await pollOld })
    await new Promise(r => setTimeout(r, 80))

    // List capabilities: only piNew gets 'image'; codexNew and piOld do NOT.
    const listJson = await (await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, { headers: { 'X-DSH-Owner-Delegate': voiceTok } })).json() as { sessions: Array<{ id: string; can: string[] }> }
    expect(listJson.sessions.find(s => s.id === piNew)?.can).toContain('image')
    expect(listJson.sessions.find(s => s.id === codexNew)?.can).not.toContain('image')
    expect(listJson.sessions.find(s => s.id === piOld)?.can).not.toContain('image')

    // Codex upload & prompt with image both refuse 409 no-images with "Codex 收不了图".
    const rCodexUp = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${encodeURIComponent(codexNew)}`, {
      method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG,
    })
    expect(rCodexUp.status).toBe(409)
    expect(await rCodexUp.json()).toMatchObject({ code: 'no-images', error: 'Codex 收不了图' })

    // Old Pi Web reporter upload refuses 409 no-images (backward-compatible).
    const rOldUp = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${encodeURIComponent(piOld)}`, {
      method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG,
    })
    expect(rOldUp.status).toBe(409)
    expect(await rOldUp.json()).toMatchObject({ code: 'no-images' })

    // Adversarial: non-owner-voice delegate refused on Pi Web upload.
    const rBadTok = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${encodeURIComponent(piNew)}`, {
      method: 'POST', headers: { 'X-DSH-Owner-Delegate': promptOnlyTok }, body: PNG,
    })
    expect(rBadTok.status).toBe(403)
    expect(await rBadTok.json()).toMatchObject({ code: 'owner-voice-required' })

    // Valid upload on new Pi Web succeeds; using that image id on Codex prompt still refuses with "Codex 收不了图".
    const upPi = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/image?id=${encodeURIComponent(piNew)}`, {
      method: 'POST', headers: { 'X-DSH-Owner-Delegate': voiceTok }, body: PNG,
    })
    expect(upPi.status).toBe(200)
    const { image } = await upPi.json() as { image: string }

    const rCodexPrompt = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: codexNew, mode: 'steer', text: 'pic for codex', images: [image], speaker: SPEAKER, browser: BROWSER, request_id: 'codex-img-refuse' }),
    })
    expect(rCodexPrompt.status).toBe(409)
    expect(await rCodexPrompt.json()).toMatchObject({ code: 'no-images', error: 'Codex 收不了图' })

    // Adversarial: deputy speaker.via refused 403 owner-deputy-required, non-owner speaker refused 403 owner-voice-required.
    const rDeputy = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: piNew, mode: 'steer', text: 'pic from deputy', images: [image], speaker: { ...SPEAKER, via: { id: 'bot-1', name: 'Bot' } }, browser: BROWSER, request_id: 'pi-img-deputy' }),
    })
    expect(rDeputy.status).toBe(403)
    expect(await rDeputy.json()).toMatchObject({ code: 'owner-deputy-required' })

    const rOther = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voiceTok },
      body: JSON.stringify({ id: piNew, mode: 'steer', text: 'pic from agent', images: [image], speaker: { kind: 'agent', id: 'a-1', name: 'OtherAgent' }, browser: BROWSER, request_id: 'pi-img-agent' }),
    })
    expect(rOther.status).toBe(403)
    expect(await rOther.json()).toMatchObject({ code: 'owner-voice-required' })

    // Reporter started with ONLY `--send-to pi-web` (without `--say` or `--open`) sweeps >24h stale pictures on startup.
    const piCliDir = mkdtempSync(join(tmpdir(), 'a2a-pi-sweep-cli-'))
    const piFilesDir = mkdtempSync(join(tmpdir(), 'a2a-pi-sweep-home-'))
    const stalePic = join(piCliDir, 'pictures', 'stale-24h.png')
    mkdirSync(join(piCliDir, 'pictures'), { recursive: true })
    writeFileSync(stalePic, PNG)
    const oldSec = (Date.now() - 25 * 60 * 60_000) / 1000
    utimesSync(stalePic, oldSec, oldSec)
    const beforeListeners = new Map(['SIGTERM', 'SIGINT', 'SIGHUP'].map(s => [s, process.listeners(s as NodeJS.Signals).slice()]))
    const sweepCall = async (_m: string, p: string, _b?: unknown, _t?: number, _h?: unknown, signal?: AbortSignal) => {
      if (p.includes('/asked')) return await new Promise<object>(r => { signal?.addEventListener('abort', () => r({}), { once: true }) })
      return { ok: true }
    }
    const piRep = reporter({
      call: sweepCall,
      fails: () => undefined,
      homeName: 'home',
      machine: MACHINE,
      home: HOME_ID,
      files: piFilesDir,
      folder: piCliDir,
      says: false,
      sources: ['pi-web'],
      sendTo: ['pi-web'],
      detectOs: async () => ({ os: 'darwin', arch: 'arm64' }) as never,
      makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, dispose: () => {} }) as never,
    })
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    void piRep.on(60)
    try {
      await vi.waitFor(() => { expect(existsSync(stalePic)).toBe(false) }, { timeout: 5_000 })
    } finally {
      for (const [sig, prev] of beforeListeners) {
        for (const fn of process.listeners(sig as NodeJS.Signals)) {
          if (!prev.includes(fn)) {
            if (sig === 'SIGTERM') (fn as () => void)()
            process.removeListener(sig as NodeJS.Signals, fn)
          }
        }
      }
      await new Promise(r => setTimeout(r, 20))
      exitSpy.mockRestore()
    }
  })
})
