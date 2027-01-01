// @vitest-environment node
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agyPasted, inPieces, sayer } from '../../cli/say.mjs'
import { AcpSessions } from '../../src/acp-sessions.ts'
import type { AcpHarness } from '../../src/acp-harnesses.ts'
import { MachineReports, readMachineReport, type SessionElsewhere } from '../../src/machine-reports.ts'
import { IMAGE_FLIGHT_MS, IMAGE_WAIT_MS, refusedThere, SayFlights, sayInWindow } from '../../src/machine-say.ts'
import { eventsPageOf, queuedOn, wordSteps } from '../../src/session-events-page.ts'
import { detectImageType, IMAGE_MAX_BYTES, IMAGE_PIECE_BYTES, SessionImages, validateImagesField } from '../../src/session-images.ts'
import { AGENT_ENDS, formatWindowWithPictures, FROM_PAGE, PICTURE_EXPIRED_NOTE, PICTURE_TTL_MS, pictureFileName, savePicture, splitImageExtensions, stripWindowPictures, sweepPictures } from '../../src/session-pictures.ts'
import { listUserSessions } from '../../src/user-sessions.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20])
const makePng = (tag: string, padBytes = 0): Buffer => Buffer.concat([PNG, Buffer.from(tag), Buffer.alloc(padBytes, 0x41)])
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

describe('session-images store and validation', () => {
  it('detects PNG, JPEG, and WebP strictly by magic bytes and rejects other payloads', () => {
    expect(detectImageType(PNG)).toBe('image/png')
    expect(detectImageType(JPEG)).toBe('image/jpeg')
    expect(detectImageType(WEBP)).toBe('image/webp')
    expect(detectImageType(Buffer.from('not an image'))).toBeUndefined()
    expect(detectImageType(Buffer.alloc(0))).toBeUndefined()
    // RIFF without WEBP signature is rejected
    expect(detectImageType(Buffer.from('RIFF1234WAVE'))).toBeUndefined()
  })

  it('validates the images field on prompt (form and count 1..4)', () => {
    const id = 'a'.repeat(32)
    expect(validateImagesField(undefined)).toEqual({ ok: true, ids: undefined })
    expect(validateImagesField([id])).toEqual({ ok: true, ids: [id] })
    expect(validateImagesField([id, id, id, id])).toEqual({ ok: true, ids: [id, id, id, id] })
    expect(validateImagesField('not-array')).toMatchObject({ ok: false, why: 'form' })
    expect(validateImagesField([])).toMatchObject({ ok: false, why: 'number' })
    expect(validateImagesField([id, id, id, id, id])).toMatchObject({ ok: false, why: 'number' })
    expect(validateImagesField(['too-short'])).toMatchObject({ ok: false, why: 'form' })
    expect(validateImagesField(['A'.repeat(32)])).toMatchObject({ ok: false, why: 'form' })
  })

  it('stores by content hash, refreshes 10m sliding TTL, evicts LRU unpinned over 40MB, and protects pinned images', () => {
    let now = 1_000_000
    const store = new SessionImages(() => now, { maxBytes: 1000, ttlMs: 10 * 60_000, itemMaxBytes: 600 })

    // Size and type refusals
    expect(store.put(Buffer.concat([PNG, Buffer.alloc(600)]))).toMatchObject({ ok: false, code: 'images', why: 'size' })
    expect(store.put(Buffer.from('hello world'))).toMatchObject({ ok: false, code: 'images', why: 'type' })

    // beforeKeep returning false stores nothing
    const denied = store.put(makePng('deny', 50), () => false)
    expect(denied).toEqual({ ok: false, code: 'audit' })
    expect(store.sizeBytes()).toBe(0)

    // Content-addressed dedup + sliding TTL
    const a = makePng('a', 350)
    const p1 = store.put(a)
    expect(p1.ok).toBe(true)
    if (!p1.ok) throw new Error('expected ok')
    expect(p1.image).toBe(sha(a).slice(0, 32))
    const p1Again = store.put(a)
    expect(p1Again).toEqual(p1)

    now += 6 * 60_000
    // Re-uploading refreshes the 10m sliding TTL
    expect(store.put(a)).toEqual(p1)
    now += 6 * 60_000 // 12m since original put, 6m since re-upload -> still alive!
    const touch = store.pin([p1.image])
    expect(touch.ok).toBe(true)
    now += 6 * 60_000 // release refreshes TTL again from 18m
    if (touch.ok) touch.release()

    now += 6 * 60_000 // 24m since original put, 6m since release -> still alive!
    const stillThere = store.pin([p1.image])
    expect(stillThere.ok).toBe(true)
    if (!stillThere.ok) throw new Error('expected still pinned')

    // Put b (400B) while a (367B) is pinned -> fits (767 <= 1000)
    const b = makePng('b', 383)
    const p2 = store.put(b)
    expect(p2.ok).toBe(true)
    if (!p2.ok) throw new Error('expected b ok')

    // Put c (400B): total would be 1167 > 1000. a is older BUT pinned, so b (unpinned) MUST be evicted, a stays!
    now += 1000
    const c = makePng('c', 383)
    const p3 = store.put(c)
    expect(p3.ok).toBe(true)
    expect(store.pin([p2.image])).toEqual({ ok: false, missing: [p2.image] })
    stillThere.release()

    // Expire unpinned entries after 10m
    now += 10 * 60_000
    expect(store.pin([p1.image])).toEqual({ ok: false, missing: [p1.image] })
    expect(store.sizeBytes()).toBe(0)
  })

  it('lets go of what nobody asks for again, by itself, and of everything when its host goes', () => {
    vi.useFakeTimers()
    const store = new SessionImages(); expect(vi.getTimerCount()).toBe(0); store.put(PNG); store.put(JPEG); expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(9 * 60_000); expect(vi.getTimerCount()).toBe(1); vi.advanceTimersByTime(2 * 60_000); expect(vi.getTimerCount()).toBe(0)
    store.put(PNG); expect(vi.getTimerCount()).toBe(1); store.clear(); expect(vi.getTimerCount()).toBe(0)
  })

  it('takes no more while those on their way fill it, and writes nothing down then', () => {
    const store = new SessionImages(() => 0, { maxBytes: 500 }), first = store.put(makePng('a', 400)), writes = vi.fn(() => true); if (!first.ok) throw new Error('put')
    const held = store.pin([first.image]); expect(store.put(makePng('b', 400), writes)).toMatchObject({ ok: false, code: 'image-gone' }); expect(writes).not.toHaveBeenCalled()
    if (held.ok) held.release(); expect(store.put(makePng('b', 400), writes)).toMatchObject({ ok: true }); expect(writes).toHaveBeenCalledTimes(1)
  })

  it('gives a picture piece by piece to the computer that was asked with it alone, and knows by what that asks for how much has come there', () => {
    const store = new SessionImages(), a = makePng('one', 100), b = makePng('two', IMAGE_PIECE_BYTES + 200), pa = store.put(a), pb = store.put(b), other = store.put(makePng('three', 100))
    if (!pa.ok || !pb.ok || !other.ok) throw new Error('put failed')
    expect(store.piece('rep-A', pa.image, 0)).toBeUndefined()

    const grant = store.grant('rep-A', [pa.image, pb.image, pa.image]), total = a.length + b.length
    expect(grant.progress()).toEqual({ sent: 0, total })
    expect(store.piece('rep-B', pa.image, 0)).toBeUndefined()
    expect(store.piece('rep-A', other.image, 0)).toBeUndefined()

    // What has left here says nothing: the first piece is on its way until the next is asked for.
    expect(store.piece('rep-A', pa.image, 0)).toEqual(a); expect(grant.progress()).toEqual({ sent: 0, total })
    const first = store.piece('rep-A', pb.image, 0)!; expect(first).toEqual(b.subarray(0, IMAGE_PIECE_BYTES)); expect(grant.progress()).toEqual({ sent: a.length, total })
    expect(store.piece('rep-A', pb.image, first.length)).toEqual(b.subarray(first.length)); expect(grant.progress()).toEqual({ sent: a.length + first.length, total })

    // Another delivery fetches the first one from its beginning: this one is as far as it was. Nobody can have more of a picture than there is of it.
    const beside = store.grant('rep-A', [pa.image]); expect(store.piece('rep-A', pa.image, 0)).toEqual(a); expect(grant.progress()).toEqual({ sent: a.length + first.length, total })
    expect(store.piece('rep-A', pa.image, a.length + 50)).toHaveLength(0); expect(beside.progress()).toEqual({ sent: a.length, total: a.length }); beside.revoke()

    grant.revoke()
    expect(store.piece('rep-A', pa.image, 0)).toBeUndefined()
  })
})

describe('session-pictures storage, window note formatting/stripping, and paste lift fix', () => {
  it('saves pictures under 0700 dir and 0600 opaque file, and sweeps files >= 24h old', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-pics-'))
    const name = pictureFileName('claude-code:s1', 'req-1', 0, 'image/png')
    expect(name).toMatch(/^[0-9a-f]{24}-1\.png$/)
    expect(name).not.toContain('secret')

    const saved = savePicture(dir, 'claude-code:s1', 'req-1', 0, 'image/png', PNG)
    expect(statSync(join(dir, 'pictures')).mode & 0o777).toBe(0o700)
    expect(statSync(saved).mode & 0o777).toBe(0o600)
    expect(readFileSync(saved)).toEqual(PNG)

    const now = Date.now()
    // Fresh file is kept
    expect(sweepPictures(dir, now)).toBe(0)
    expect(existsSync(saved)).toBe(true)

    // File aged 24h is deleted
    const oldSec = (now - PICTURE_TTL_MS - 1_000) / 1000
    utimesSync(saved, oldSec, oldSec)
    expect(sweepPictures(dir, now)).toBe(1)
    expect(existsSync(saved)).toBe(false)
  })

  it('formats and strips single and multi-image window notes without leaking paths', () => {
    const p1 = `/fake/home/pictures/${'a'.repeat(24)}-1.png`
    const p2 = `/fake/home/pictures/${'a'.repeat(24)}-2.jpg`

    const singleWithText = formatWindowWithPictures('看看这个报错', [p1])
    expect(singleWithText).toBe(`看看这个报错\n\n（随这句话来的图，请先打开看：${p1}）`)
    expect(stripWindowPictures(singleWithText)).toEqual({ text: '看看这个报错', images: 1 })
    // Behind words that go into a console of Windows stands one more line, before the pictures', and so it does behind an agent's.
    expect([FROM_PAGE, AGENT_ENDS]).toEqual(['（本人从网页发来）', '（智能体的话到这里为止。）'])
    for (const last of [FROM_PAGE, AGENT_ENDS]) for (const [said, files] of [['看看', []], ['看看\n第二行', [`/x/pictures/${'a'.repeat(24)}-1.png`]], ['', [`/x/pictures/${'a'.repeat(24)}-1.png`]]] as const) { const all = formatWindowWithPictures(said, files, last); expect(all).toContain(said === '' ? last : `${said}\n${last}`); for (const one of [all, all.replaceAll('\n', '\r')]) expect(stripWindowPictures(one, true).text.replaceAll('\r', '\n')).toBe(said); expect(stripWindowPictures(all, true).images).toBe(files.length) }
    // Only that one line goes, and only from words that came that way: whatever else says the same is somebody's own.
    const line = FROM_PAGE; for (const own of [line, `说明：\n${line}`, `请看这行：\n${line}\n别删`]) { expect(stripWindowPictures(own)).toEqual({ text: own, images: 0 }); for (const last of [FROM_PAGE, AGENT_ENDS]) expect(stripWindowPictures(formatWindowWithPictures(own, [], last), true)).toEqual({ text: own, images: 0 }) }
    expect(stripWindowPictures(`请看这行：\n${line}\n别删`, true).text).toBe(`请看这行：\n${line}\n别删`); expect(stripWindowPictures(`${line}\n第二句\n\n（随这句话来的图，请先打开看：/x/pictures/${'a'.repeat(24)}-1.png）`)).toEqual({ text: `${line}\n第二句`, images: 1 })
    expect(stripWindowPictures('他说（本人从网页发来）了')).toEqual({ text: '他说（本人从网页发来）了', images: 0 }); expect(formatWindowWithPictures('看看', [])).toBe('看看'); expect(formatWindowWithPictures('', [p1], line)).toBe(`${line}\n\n（随这句话来的图，请先打开看：${p1}）`)

    const singleEmpty = formatWindowWithPictures('', [p1])
    expect(singleEmpty).toBe(`（随这句话来的图，请先打开看：${p1}）`)
    expect(stripWindowPictures(singleEmpty)).toEqual({ text: '', images: 1 })

    const multiWithText = formatWindowWithPictures('对比两张图', [p1, p2])
    expect(multiWithText).toBe(`对比两张图\n\n（随这句话来的图，请先打开看）\n图 1：${p1}\n图 2：${p2}`)
    expect(stripWindowPictures(multiWithText)).toEqual({ text: '对比两张图', images: 2 })

    const multiEmpty = formatWindowWithPictures('', [p1, p2])
    expect(stripWindowPictures(multiEmpty)).toEqual({ text: '', images: 2 })

    expect(stripWindowPictures('普通消息没有图')).toEqual({ text: '普通消息没有图', images: 0 })
    // Several sayings that were taken up as one: each note stands after its own words.
    expect(stripWindowPictures(`${singleWithText}\n第二句\n${multiWithText}\n第四句`)).toEqual({ text: '看看这个报错\n第二句\n对比两张图\n第四句', images: 3 })
    expect(stripWindowPictures(singleWithText.replaceAll('\n', '\r'))).toEqual({ text: '看看这个报错', images: 1 })
    expect(stripWindowPictures(`${singleEmpty}\n第二句`)).toEqual({ text: '第二句', images: 1 })
    expect(stripWindowPictures(`${singleEmpty}\n${singleEmpty}`)).toEqual({ text: '', images: 2 })
  })

  it('leaves a line of the owner\'s own that only looks like such a note', () => {
    const file = `/fake/home/pictures/${'a'.repeat(24)}-1.png`
    for (const text of ['（随这句话来的图，请先打开看：路径写在这里）', `（随这句话来的图，请先打开看：${file.replace('/pictures/', '/other/')}）`, '（随这句话来的图，请先打开看：/fake/home/pictures/shot.png）', '（随这句话来的图，请先打开看）\n图 1：不是路径', `（随这句话来的图，请先打开看）\n图 5：${file}`]) {
      expect(stripWindowPictures(`这一行怎么写？\n${text}`)).toEqual({ text: `这一行怎么写？\n${text}`, images: 0 })
    }
  })

  it('pastes no name of a picture whole, nor its ending alone, for both Claude Code and Antigravity', () => {
    expect(splitImageExtensions('/work/shot.png')).toEqual(['/work/shot.p', 'ng'])
    expect(splitImageExtensions('"/work/shot.jpeg" and a.WEBP.')).toEqual(['"/work/shot.jp', 'eg" and a.WE', 'BP.'])
    expect(splitImageExtensions('plain text')).toEqual(['plain text'])
    for (const kind of ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'avif', 'svg', 'ico']) for (const piece of splitImageExtensions(`/work/shot.${kind}`)) expect(piece).not.toMatch(new RegExp(`\\.${kind}$`))

    expect(inPieces('看图\n\n/work/shot.png')).toBe('\u001b[200~看图\u001b[201~\n\n\u001b[200~/work/shot.p\u001b[201~\u001b[200~ng\u001b[201~')
    expect(agyPasted('file:///work/shot.png')).toBe('\u001b[200~file:///work/shot.p\u001b[201~\u001b[200~ng\u001b[201~')
  })

  it('shows a picture instead of the note about it, with who said it, and leaves the note out of what waits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-ev-'))
    const logPath = join(dir, 's1.jsonl')
    const picPath = `/fake/pictures/${'a'.repeat(24)}-1.png`
    const fullText = formatWindowWithPictures('看这个图', [picPath])
    const t = Date.parse('2026-06-01T10:00:00Z')
    writeFileSync(logPath, `${JSON.stringify({ type: 'user', timestamp: new Date(t).toISOString(), origin: { kind: 'human' }, message: { content: fullText } })}\n`)

    const page = eventsPageOf['claude-code']!(logPath, {
      limit: 10,
      chars: 4000,
      whose: place => place === 0 ? { speaker: { kind: 'owner', id: 'u1', name: 'Owner' }, request_id: 'req-img-1' } : undefined,
    })
    // Returned page strips the path and emits { type: 'image' }
    expect(page.events).toHaveLength(1)
    expect(page.events[0]!.data).toEqual({
      content: [{ type: 'text', text: '看这个图' }, { type: 'image' }],
      source: { kind: 'user', speaker: { kind: 'owner', id: 'u1', name: 'Owner' }, request_id: 'req-img-1' },
    })
    expect(JSON.stringify(page)).not.toContain(picPath)

    // Image-only message is still preserved on steps=none (said: true) pages
    const imgOnlyLog = join(dir, 's2.jsonl')
    writeFileSync(imgOnlyLog, `${JSON.stringify({ type: 'user', timestamp: new Date(t).toISOString(), origin: { kind: 'human' }, message: { content: formatWindowWithPictures('', [picPath]) } })}\n`)
    const saidOnlyPage = eventsPageOf['claude-code']!(imgOnlyLog, { limit: 10, chars: 4000, said: true })
    expect(saidOnlyPage.events).toHaveLength(1)
    expect(saidOnlyPage.events[0]!.data).toEqual({ content: [{ type: 'image' }], source: { kind: 'user' } })

    const q = queuedOn([{ text: fullText, at: t, request_id: 'req-img-1' }], { limit: 10, chars: 4000 })
    expect(q).toEqual([{ text: '看这个图', at: t, request_id: 'req-img-1' }])
    expect(JSON.stringify(q)).not.toContain(picPath)
  })
})

describe('sayInWindow with images and SayFlights lifecycle', () => {
  const speaker = { kind: 'owner' as const, id: 'u1', name: 'Owner' }
  const browser = { id: 'b'.repeat(32), name: 'Browser' }
  const baseRow = (more: Partial<SessionElsewhere> = {}): SessionElsewhere => ({
    id: 'claude-code:s1', name: 's1', harness: 'claude-code', state: 'idle', say: true, images: true,
    machine: { id: '0123456789ab', name: 'Box', seenAt: Date.now() }, reporter: '0123456789ab-ba9876543210', ...more,
  })
  const baseInput = (overrides: Record<string, unknown> = {}) => ({
    id: 'claude-code:s1', mode: 'steer', text: '', requestId: 'req-1', speaker, browser,
    callerTaint: '', delegate: { id: null, name: 'browser-owner' }, ...overrides,
  })

  it('refuses old reporter without images capability with 409 no-images and never calls ask()', async () => {
    const store = new SessionImages(), flights = new SayFlights()
    const put = store.put(PNG); if (!put.ok) throw new Error('put')
    const ask = vi.fn()
    const res = await sayInWindow({
      row: () => baseRow({ images: undefined }), hears: () => true, ask, commit: () => true, images: store, flights,
    }, baseInput({ text: 'hi', images: [put.image] }))
    expect(res.status).toBe(409)
    expect(res.response.code).toBe('no-images')
    expect(ask).not.toHaveBeenCalled()
  })

  it('refuses Codex images with "Codex 收不了图", accepts Pi Web nativeImages, and rejects old Pi Web reporter', async () => {
    const store = new SessionImages(), flights = new SayFlights()
    const put = store.put(PNG); if (!put.ok) throw new Error('put')
    const ask = vi.fn(async () => ({ said: { delivered: 'steered' } }))

    const codexRes = await sayInWindow({
      row: () => baseRow({ id: 'codex:019b67d2-1071-70a6-b254-0123456789ab', harness: 'codex', delivery: 'native' }),
      hears: () => true, ask, commit: () => true, images: store, flights,
    }, baseInput({ id: 'codex:019b67d2-1071-70a6-b254-0123456789ab', text: 'look', images: [put.image] }))
    expect(codexRes.status).toBe(409)
    expect(codexRes.response).toMatchObject({ code: 'no-images', error: 'Codex 收不了图' })
    expect(ask).not.toHaveBeenCalled()

    const oldPiRes = await sayInWindow({
      row: () => baseRow({ id: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab', harness: 'pi-web', delivery: 'native' }),
      hears: () => true, ask, commit: () => true, images: store, flights,
    }, baseInput({ id: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab', text: 'look', images: [put.image] }))
    expect(oldPiRes.status).toBe(409)
    expect(oldPiRes.response.code).toBe('no-images')
    expect(ask).not.toHaveBeenCalled()

    const newPiRes = await sayInWindow({
      row: () => baseRow({ id: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab', harness: 'pi-web', delivery: 'native', nativeImages: true } as Partial<SessionElsewhere>),
      hears: () => true, ask, commit: () => true, images: store, flights,
    }, baseInput({ id: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab', text: 'look', images: [put.image] }))
    expect(newPiRes.status).toBe(200)
    expect(newPiRes.response).toMatchObject({ ok: true, delivered: 'steered' })
    expect(ask).toHaveBeenCalledTimes(1)

    // refusedThere maps reporter-originated `no-images` to 409 (not 504 machine-silent)
    expect(refusedThere('no-images', undefined)).toMatchObject({ status: 409, code: 'no-images' })

    // MachineReports preserves nativeImages across host restart (disk reload)
    const repFile = join(mkdtempSync(join(tmpdir(), 'a2a-rep-img-')), 'machine-reports.json')
    const now = Date.now()
    const reports1 = new MachineReports(repFile, () => now)
    const parsedReport = readMachineReport({
      machine: { id: '0123456789ab', name: 'Box' },
      home: 'ba9876543210',
      images: true,
      sessions: [
        { id: 'pi-web:019b67d2-1071-70a6-b254-0123456789ab', name: 'pi', harness: 'pi-web', state: 'idle', say: true, delivery: 'native', images: true },
        { id: 'codex:019b67d2-1071-70a6-b254-0123456789ac', name: 'cx', harness: 'codex', state: 'idle', say: true, delivery: 'native' },
      ],
    })
    if (typeof parsedReport === 'string') throw new Error(parsedReport)
    expect(reports1.take(parsedReport.report, 'del-1')).toBe(true)
    const reloaded = new MachineReports(repFile, () => now).sessions()
    expect(reloaded.find(r => r.harness === 'pi-web')?.nativeImages).toBe(true)
    expect(reloaded.find(r => r.harness === 'codex')?.nativeImages).toBeUndefined()
  })

  it('reads back Pi Web user messages with image blocks (text+image and image-only)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-pi-img-'))
    const logPath = join(dir, 'pi.jsonl')
    const t1 = Date.parse('2026-06-01T10:00:00Z'), t2 = t1 + 1000
    writeFileSync(logPath, [
      JSON.stringify({ type: 'session', id: '019b67d2-1071-70a6-b254-0123456789ab', timestamp: new Date(t1).toISOString() }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: new Date(t1).toISOString(), message: { role: 'user', timestamp: t1, content: [{ type: 'text', text: '看看这个图' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }] } }),
      JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date(t2).toISOString(), message: { role: 'user', timestamp: t2, content: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }] } }),
    ].join('\n') + '\n')
    const page = eventsPageOf['pi-web']!(logPath, { limit: 10, chars: 4000 })
    expect(page.events.map(e => e.data)).toEqual([
      { content: [{ type: 'text', text: '看看这个图' }, { type: 'image' }], source: { kind: 'user' } },
      { content: [{ type: 'image' }], source: { kind: 'user' } },
    ])
    const saidOnly = eventsPageOf['pi-web']!(logPath, { limit: 10, chars: 4000, said: true })
    expect(saidOnly.events).toHaveLength(2)
  })

  it('delivers base64 images via Pi Web native route and held-queue flush, cleans pictures on success/failure/recall/expiry, and blocks unapproved browser / deputy / Codex', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-pi-say-img-'))
    const logPath = join(dir, 'pi.jsonl')
    writeFileSync(logPath, '')
    const pics = (): string[] => existsSync(join(dir, 'pictures')) ? readdirSync(join(dir, 'pictures')) : []
    const sent: Array<{ text: string; images?: unknown[]; mode?: string }> = []
    let nextResult: { delivered?: 'steered' | 'queued'; code?: string; why?: string; untouched?: boolean } = { delivered: 'steered' }
    let callBegun = true
    const piSend = Object.assign(
      async (text: string, helpers: { mode?: string; images?: unknown[]; begun(size: number, row: object): void }) => {
        if (callBegun) helpers.begun(0, { state: 'idle', mtimeMs: 0 })
        sent.push({ text, images: helpers.images, mode: helpers.mode })
        return nextResult
      },
      { images: true },
    )
    const codexSend = vi.fn()
    let failImageId: string | undefined
    const fetchImage = vi.fn(async (id: string) => id === failImageId ? undefined : { data: PNG })
    const allowedMark = 'a'.repeat(64)
    const letIn = Object.assign(
      (b: { mark?: string }) => b?.mark === allowedMark ? undefined : { code: 'browser-asks', confirm: 'ABCD' },
      { knows: (b: { mark?: string }) => b?.mark === allowedMark },
    )
    let now = 1_700_000_000_000
    const say = sayer(dir, dir, vi.fn(), {
      letIn,
      says: false,
      now: () => now,
      fetchImage,
      logOf: () => logPath,
      native: (id: string) => id.startsWith('pi-web:') ? piSend : id.startsWith('codex:') ? codexSend : undefined,
    })
    const piId = 'pi-web:019b67d2-1071-70a6-b254-0123456789aa'
    const codexId = 'codex:019b67d2-1071-70a6-b254-0123456789bb'
    const imgMeta = { image: '1'.repeat(32), type: 'image/png', bytes: PNG.length, sha256: createHash('sha256').update(PNG).digest('hex') }
    const imgMeta2 = { image: '2'.repeat(32), type: 'image/png', bytes: PNG.length, sha256: createHash('sha256').update(PNG).digest('hex') }
    const okBrowser = { name: 'Allowed', mark: allowedMark }
    const stranger = { name: 'Stranger', mark: 'c'.repeat(64) }

    // Adversarial: Codex native route rejects images without fetching.
    expect(await say({ session: codexId, text: 'hi', images: [imgMeta], request_id: 'c-img-1', browser: okBrowser, speaker })).toEqual({ code: 'no-images' })
    // Adversarial: unapproved browser rejected BEFORE fetching image.
    expect(await say({ session: piId, text: 'hi', images: [imgMeta], request_id: 'p-adv-1', browser: stranger, speaker })).toMatchObject({ code: 'browser-asks' })
    // Adversarial: deputy speaker AND missing speaker rejected BEFORE fetching image.
    expect(await say({ session: piId, text: 'hi', images: [imgMeta], request_id: 'p-adv-2', browser: okBrowser, speaker: { ...speaker, via: { id: 'bot', name: 'Bot' } } })).toMatchObject({ code: 'owner-voice-required' })
    expect(await say({ session: piId, text: 'hi', images: [imgMeta], request_id: 'p-adv-3', browser: okBrowser, speaker: undefined })).toMatchObject({ code: 'owner-voice-required' })
    expect(fetchImage).not.toHaveBeenCalled()
    expect(codexSend).not.toHaveBeenCalled()

    // Direct Pi Web send with image + empty text -> deletes local temp picture immediately; said.jsonl contains ZERO base64
    expect(await say({ session: piId, text: '', images: [imgMeta], request_id: 'p-img-1', browser: okBrowser, speaker, mode: 'steer' })).toEqual({ delivered: 'steered' })
    expect(sent).toEqual([{ text: '', mode: 'steer', images: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] }])
    expect(pics()).toEqual([])
    expect(readFileSync(join(dir, 'said.jsonl'), 'utf8')).not.toContain(PNG.toString('base64'))

    // Direct Pi Web send failure (refused untouched) -> deletes local temp picture immediately
    callBegun = false; nextResult = { code: 'failed', untouched: true }
    expect(await say({ session: piId, text: 'fail direct', images: [imgMeta], request_id: 'p-img-fail', browser: okBrowser, speaker, mode: 'steer' })).toEqual({ code: 'failed' })
    expect(pics()).toEqual([])
    callBegun = true; nextResult = { delivered: 'steered' }

    // Multi-image with 1 failed/corrupt download -> sends NOTHING and cleans the good image too
    failImageId = imgMeta2.image
    const sentBeforeBad = sent.length
    expect(await say({ session: piId, text: 'two pics', images: [imgMeta, imgMeta2], request_id: 'p-img-bad', browser: okBrowser, speaker, mode: 'steer' })).toMatchObject({ code: 'image-lost' })
    expect(sent).toHaveLength(sentBeforeBad)
    expect(pics()).toEqual([])
    failImageId = undefined

    // Uncertain / timeout result after begun -> cleans picture AND replay does NOT re-send!
    nextResult = { code: 'window', why: 'unsent' }
    const sentBeforeUncertain = sent.length
    expect(await say({ session: piId, text: 'timeout pic', images: [imgMeta], request_id: 'p-img-uncertain', browser: okBrowser, speaker, mode: 'steer' })).toEqual({ code: 'window', why: 'unsent' })
    expect(sent).toHaveLength(sentBeforeUncertain + 1)
    expect(pics()).toEqual([])
    nextResult = { delivered: 'steered' }
    expect(await say({ session: piId, text: 'timeout pic', images: [imgMeta], request_id: 'p-img-uncertain', browser: okBrowser, speaker, mode: 'steer' })).toMatchObject({ code: 'window', why: 'unsent', replayed: true })
    expect(sent).toHaveLength(sentBeforeUncertain + 1)

    // Queued Pi Web message with image is held in held-queue (NO base64 stored) and flushed with base64 images once idle, then picture is DELETED!
    const sentBeforeQueue = sent.length
    expect(await say({ session: piId, text: '排着发图', images: [imgMeta], request_id: 'p-img-2', browser: okBrowser, speaker, by: 'del-1', mode: 'queue' })).toEqual({ delivered: 'queued', until: 'turn' })
    expect(sent).toHaveLength(sentBeforeQueue)
    expect(pics()).toHaveLength(1)
    expect(readFileSync(join(dir, 'held-queue.json'), 'utf8')).not.toContain(PNG.toString('base64'))
    say.flushHeld([{ id: piId, harness: 'pi-web', state: 'idle' }])
    await vi.waitFor(() => { expect(sent).toHaveLength(sentBeforeQueue + 1) })
    expect(sent.at(-1)).toEqual({ text: '排着发图', mode: 'queue', images: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] })
    expect(pics()).toEqual([])

    // Recalling a held Pi Web image deletes its local temp file immediately
    expect(await say({ session: piId, text: '撤回这张图', images: [imgMeta], request_id: 'p-img-recall', browser: okBrowser, speaker, by: 'del-1', mode: 'queue' })).toEqual({ delivered: 'queued', until: 'turn' })
    expect(pics()).toHaveLength(1)
    expect(await say.recallHeld(piId, 'p-img-recall', 'del-1')).toEqual({ ok: true, recalled: true })
    expect(pics()).toEqual([])

    // Missing file on disk during readInlineImages -> fails closed (never sends partial message)
    expect(await say({ session: piId, text: '失图不发', images: [imgMeta], request_id: 'p-img-missing', browser: okBrowser, speaker, by: 'del-1', mode: 'queue' })).toEqual({ delivered: 'queued', until: 'turn' })
    for (const f of pics()) unlinkSync(join(dir, 'pictures', f))
    const sentBeforeMissing = sent.length
    await Promise.all(say.flushHeld([{ id: piId, harness: 'pi-web', state: 'idle' }]))
    expect(sent).toHaveLength(sentBeforeMissing)
    expect(say.heldQueued(piId)).toEqual([expect.objectContaining({ said: 'p-img-missing', lost: 'unsure' })])
    await say.recallHeld(piId, 'p-img-missing', 'del-1')
    expect(say.heldQueued(piId)).toEqual([])

    // 24h expiry of a held Pi Web image deletes its local temp file immediately
    expect(await say({ session: piId, text: '24h 过期图', images: [imgMeta], request_id: 'p-img-expire', browser: okBrowser, speaker, by: 'del-1', mode: 'queue' })).toEqual({ delivered: 'queued', until: 'turn' })
    expect(pics()).toHaveLength(1)
    now += 24 * 60 * 60_000 + 1
    expect(say.heldQueued(piId)).toEqual([expect.objectContaining({ said: 'p-img-expire', lost: 'busy' })])
    expect(pics()).toEqual([])
  })

  it('returns 409 image-gone with missing ids when image is absent, and 403 for deputy speaker.via', async () => {
    const store = new SessionImages(), flights = new SayFlights()
    const missingId = 'f'.repeat(32)
    const gone = await sayInWindow({
      row: () => baseRow(), hears: () => true, ask: vi.fn(), commit: () => true, images: store, flights,
    }, baseInput({ images: [missingId] }))
    expect(gone.status).toBe(409)
    expect(gone.response).toMatchObject({ code: 'image-gone', images: [missingId] })

    const dep = await sayInWindow({
      row: () => baseRow(), hears: () => true, ask: vi.fn(), commit: () => true, images: store, flights,
    }, baseInput({ delegate: { id: 'd1', name: 'dep' }, scope: ['session.owner-deputy'], speaker: { kind: 'owner', id: 'u1', name: 'Owner', via: { id: 'a1', name: 'Bot' } }, images: [missingId] }))
    expect(dep.status).toBe(403)
    expect(dep.response.code).toBe('owner-deputy-not-open')
  })

  it('keeps a single ask alive across 25s image-sending polls, replays after delivery, and retries from scratch after image-lost', async () => {
    vi.useFakeTimers()
    const store = new SessionImages(), flights = new SayFlights()
    const put = store.put(makePng('slow', 400)); if (!put.ok) throw new Error('put')
    const audits: Array<Record<string, unknown>> = []
    let resolveAsk!: (v: object | undefined) => void
    let askCount = 0
    let row: SessionElsewhere | undefined = baseRow()
    const deps = {
      row: () => row,
      hears: () => true,
      ask: (_rep: string, _id: string, payload: Record<string, unknown>, ms: number) => {
        askCount += 1
        expect(ms).toBe(IMAGE_FLIGHT_MS)
        // Ask carries metadata only, never raw image Buffer
        expect(payload.images).toEqual([{ image: put.image, type: 'image/png', bytes: put.bytes, sha256: put.sha256 }])
        return new Promise<object | undefined>(r => { resolveAsk = r })
      },
      commit: (line: Record<string, unknown>) => { audits.push(line); return true },
      images: store, flights,
    }

    // Request 1 starts the ask and hits 25s -> 409 image-sending with sent/total
    const p1 = sayInWindow(deps, baseInput({ text: 'check', images: [put.image], requestId: 'r-slow' }))
    // Simulate partial download while in flight
    expect(store.piece('0123456789ab-ba9876543210', put.image, 120)).toHaveLength(put.bytes - 120)
    await vi.advanceTimersByTimeAsync(IMAGE_WAIT_MS)
    const r1 = await p1
    expect(r1.status).toBe(409)
    expect(r1.response).toMatchObject({ code: 'image-sending', sent: 120, total: put.bytes })
    expect(askCount).toBe(1)

    // Conflicting request_id rejected with 409 request-id-conflict
    const conflict = await sayInWindow(deps, baseInput({ text: 'different', images: [put.image], requestId: 'r-slow' }))
    expect(conflict.status).toBe(409)
    expect(conflict.response.code).toBe('request-id-conflict')

    // Request 2 with same request_id attaches to the SAME ask (no second ask) and gets 200 when Mac replies
    const p2 = sayInWindow(deps, baseInput({ text: 'check', images: [put.image], requestId: 'r-slow' }))
    resolveAsk({ said: { delivered: 'steered' } })
    const r2 = await p2
    expect(r2.status).toBe(200)
    expect(r2.response).toMatchObject({ ok: true, delivered: 'steered', request_id: 'r-slow' })
    expect(askCount).toBe(1)
    // Grant revoked after finish
    expect(store.piece('0123456789ab-ba9876543210', put.image, 0)).toBeUndefined()

    // Request 3 with same request_id returns replayed: true without calling ask
    const r3 = await sayInWindow(deps, baseInput({ text: 'check', images: [put.image], requestId: 'r-slow' }))
    expect(r3.status).toBe(200)
    expect(r3.response).toMatchObject({ ok: true, delivered: 'steered', replayed: true })
    expect(askCount).toBe(1)

    // Its window was closed since, its computer runs an older program, or tells of it no more: what went in did go in. Other words are refused as before.
    const again = (more: Record<string, unknown> = {}) => sayInWindow(deps, baseInput({ text: 'check', images: [put.image], requestId: 'r-slow', ...more }))
    for (const [now, code] of [[baseRow({ mute: 'exited' }), 'window'], [baseRow({ images: false }), 'no-images'], [undefined, 'unknown-session']] as const) {
      row = now; expect((await again()).response).toMatchObject({ ok: true, delivered: 'steered', replayed: true }); expect((await again({ requestId: 'r-other' })).response.code).toBe(code)
    }
    row = baseRow()
    // The same number without the pictures is another saying.
    expect((await again({ images: undefined })).response.code).toBe('request-id-conflict'); expect(askCount).toBe(1)

    // Failure case: image-lost after poll -> next poll sees 502 image-lost, and following send starts fresh
    const pFail1 = sayInWindow(deps, baseInput({ text: 'try', images: [put.image], requestId: 'r-fail' }))
    await vi.advanceTimersByTimeAsync(IMAGE_WAIT_MS)
    expect((await pFail1).response.code).toBe('image-sending')
    // Machine fails between polls
    resolveAsk({ said: { code: 'image-lost' } })
    await Promise.resolve()
    await Promise.resolve()
    const pFail2 = await sayInWindow(deps, baseInput({ text: 'try', images: [put.image], requestId: 'r-fail' }))
    expect(pFail2.status).toBe(502)
    expect(pFail2.response.code).toBe('image-lost')
    // Next send with same request_id starts fresh from scratch
    const pRetry = sayInWindow(deps, baseInput({ text: 'try', images: [put.image], requestId: 'r-fail' }))
    resolveAsk({ said: { delivered: 'queued' } })
    expect((await pRetry).status).toBe(200)
    expect(askCount).toBe(3)

    // Audit never contains raw image bytes or file paths
    expect(audits.some(a => a.imageCount === 1 && a.imageBytes === put.bytes)).toBe(true)
    expect(JSON.stringify(audits)).not.toContain('pictures/')
  })

  /** A machine that says nothing until its time is over, and what a request is told after so long. */
  const silentMachine = () => {
    const store = new SessionImages(), flights = new SayFlights(), put = store.put(PNG), asked: number[] = []; if (!put.ok) throw new Error('put')
    const deps = { row: () => baseRow(), hears: () => true, commit: () => true, images: store, flights, ask: (_reporter: string, _id: string, _words: object, ms: number) => { asked.push(ms); return new Promise<undefined>(go => { setTimeout(() => { go(undefined) }, ms) }) } }
    return { asked, send: async (after: number): Promise<unknown> => { const answer = sayInWindow(deps, baseInput({ text: 'look', images: [put.image] })); await vi.advanceTimersByTimeAsync(after); return (await answer).response.code } }
  }
  it('says when five minutes are over that nobody knows whether they were typed: to whoever waits for it then, or else to the next one, and after that the machine is asked anew', async () => {
    vi.useFakeTimers(); const { asked, send } = silentMachine()
    expect(await send(IMAGE_WAIT_MS)).toBe('image-sending'); await vi.advanceTimersByTimeAsync(IMAGE_FLIGHT_MS - IMAGE_WAIT_MS); expect(asked).toEqual([IMAGE_FLIGHT_MS])
    expect(await send(0)).toBe('machine-silent'); expect(asked).toHaveLength(1); expect(await send(IMAGE_WAIT_MS)).toBe('image-sending'); expect(asked).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(IMAGE_FLIGHT_MS - IMAGE_WAIT_MS - 10_000); expect(await send(10_000)).toBe('machine-silent'); expect(asked).toHaveLength(2); expect(await send(IMAGE_WAIT_MS)).toBe('image-sending'); expect(asked).toHaveLength(3)
    // A minute later that is no news any more.
    await vi.advanceTimersByTimeAsync(IMAGE_FLIGHT_MS + 60_000); expect(await send(IMAGE_WAIT_MS)).toBe('image-sending'); expect(asked).toHaveLength(4)
  })
  it('names of what is gone at the machine only what was asked for', async () => {
    const store = new SessionImages(), [one, two] = [store.put(PNG), store.put(JPEG)]; if (!one.ok || !two.ok) throw new Error('put')
    const told = await sayInWindow({ row: () => baseRow(), hears: () => true, commit: () => true, images: store, flights: new SayFlights(), ask: async () => ({ said: { code: 'image-gone', images: ['elsewhere', two.image, 7] } }) }, baseInput({ images: [one.image, two.image] }))
    expect(told).toEqual({ status: 409, response: { ok: false, code: 'image-gone', error: expect.any(String), images: [two.image] } })
  })

  it('exposes "image" in listUserSessions can[] only when reporter advertises images and session can say', () => {
    const parsedNew = readMachineReport({ machine: { id: '0123456789ab', name: 'New' }, home: 'ba9876543210', images: true, sessions: [{ id: 'claude-code:a', name: 'a', harness: 'claude-code', state: 'idle', say: true }] })
    const parsedOld = readMachineReport({ machine: { id: '0123456789ac', name: 'Old' }, home: 'ba9876543210', sessions: [{ id: 'claude-code:b', name: 'b', harness: 'claude-code', state: 'idle', say: true }] })
    expect(typeof parsedNew).not.toBe('string')
    expect(typeof parsedOld).not.toBe('string')
    const listed = listUserSessions({
      ids: () => [], live: () => false, joined: () => false, archived: () => false, agent: () => undefined,
      role: () => null, name: () => '', team: () => null, mtimeMs: () => undefined,
      reported: () => [
        baseRow({ id: 'claude-code:a', images: true, say: true }),
        baseRow({ id: 'claude-code:b', images: undefined, say: true }),
        baseRow({ id: 'claude-code:c', images: true, say: undefined, mute: 'window' }),
      ],
      reads: () => true, says: () => true,
    })
    const canOf = (id: string) => listed.sessions.find(s => s.id === id)?.can
    expect(canOf('claude-code:a')).toContain('image')
    expect(canOf('claude-code:b')).not.toContain('image')
    expect(canOf('claude-code:c')).not.toContain('image')
  })
})

describe('sayer image download, browser-gate-first, per-session FIFO, and ACP image delivery', () => {
  it('checks browser gate BEFORE downloading images, verifies sha256/bytes/header, and keeps per-session FIFO while not blocking other sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-sayer-'))
    const home = join(dir, 'home'), cliDir = join(dir, 'cli')
    mkdirSync(home, { recursive: true }); mkdirSync(cliDir, { recursive: true })
    const mark = 'a'.repeat(64)
    const browser = { mark, name: 'Chrome' }

    const imgBytes = makePng('payload', 64)
    const imgMeta = { image: sha(imgBytes).slice(0, 32), type: 'image/png', bytes: imgBytes.length, sha256: sha(imgBytes) }

    // 1. Unallowed browser: browser-asks returned immediately, fetchImage NOT called
    let fetches = 0
    const sayGated = sayer(home, cliDir, () => {}, {
      letIn: () => ({ code: 'browser-asks', confirm: 'ABCD' }),
      says: true,
      fetchImage: async () => { fetches += 1; return { ok: true, data: imgBytes } },
      retryMs: 0,
    })
    const gatedRes = await sayGated({ session: 'claude-code:s1', text: 'hi', request_id: 'r-gate', browser, images: [imgMeta] })
    expect(gatedRes).toEqual({ code: 'browser-asks', confirm: 'ABCD' })
    expect(fetches).toBe(0)

    // 2. One that comes as long as it was said and is another picture: not kept, and nothing is typed
    const sayBad = sayer(home, cliDir, () => {}, {
      letIn: () => undefined,
      says: true,
      fetchImage: async () => ({ ok: true, data: makePng('wrong!!', 64) }),
      retryMs: 0,
    })
    const badRes = await sayBad({ session: 'claude-code:s1', text: 'hi', request_id: 'r-bad', browser, images: [imgMeta] })
    expect(badRes).toEqual({ code: 'image-lost' })
    // One that is no picture of the kind it was called is not kept either.
    const html = Buffer.from('<html>'), sayOdd = sayer(home, cliDir, () => {}, { letIn: () => undefined, says: true, fetchImage: async () => ({ ok: true, data: html }), retryMs: 0 })
    expect(await sayOdd({ session: 'claude-code:s1', text: 'hi', request_id: 'r-odd', browser, images: [{ image: sha(html).slice(0, 32), type: 'image/png', bytes: html.length, sha256: sha(html) }] })).toEqual({ code: 'image-lost' })
    expect(existsSync(join(cliDir, 'pictures')) ? readdirSync(join(cliDir, 'pictures')) : []).toEqual([])

    // It comes in pieces: what is here stays when the line breaks, and only three failures in a row end it.
    const long = makePng('long', 1000), about = { image: sha(long).slice(0, 32), type: 'image/png', bytes: long.length, sha256: sha(long) }, asked: number[] = [], fails = [false, true, true, false, true, true, false]
    const sayLong = sayer(home, cliDir, () => {}, { letIn: () => undefined, says: true, retryMs: 0, fetchImage: async (_: string, from: number) => { asked.push(from); if (fails.shift() !== false) throw new Error('the line broke'); return { ok: true, data: long.subarray(from, from + 400) } } })
    expect(await sayLong({ session: 'claude-code:s1', text: 'hi', request_id: 'r-long', browser, images: [about] })).toEqual({ code: 'window', why: 'closed' }); expect(asked).toEqual([0, 400, 400, 400, 800, 800, 800])
    asked.length = 0; expect(await sayLong({ session: 'claude-code:s1', text: 'hi', request_id: 'r-dead', browser, images: [about] })).toEqual({ code: 'image-lost' }); expect(asked).toEqual([0, 0, 0])
    expect(readdirSync(join(cliDir, 'pictures'))).toEqual([])

    // 3. Per-session FIFO + cross-session concurrency (using mock ACP sessions)
    const deliveredOrder: Array<{ session: string; text: string; images?: unknown }> = []
    let releaseSlowFetch!: () => void
    const slowFetch = new Promise<void>(r => { releaseSlowFetch = r })
    const fakeAcp = {
      list: () => [{ id: 'claude-code:A' }, { id: 'claude-code:B' }], logOf: () => undefined, waiting: () => [],
      say: async (session: string, text: string, { images }: { images?: unknown }) => {
        deliveredOrder.push({ session, text, images })
        return 'said'
      },
    }
    const sayConc = sayer(home, cliDir, () => {}, {
      letIn: () => undefined,
      says: true,
      acp: () => fakeAcp,
      fetchImage: async () => { await slowFetch; return { ok: true, data: imgBytes } },
      retryMs: 0,
    })

    // Start slow image prompt on A, then plain text prompt on A, then plain text prompt on B
    const pA1 = sayConc({ session: 'claude-code:A', text: 'A-first', request_id: 'ra-1', browser, images: [imgMeta] })
    const pA2 = sayConc({ session: 'claude-code:A', text: 'A-second', request_id: 'ra-2', browser })
    const pB1 = sayConc({ session: 'claude-code:B', text: 'B-fast', request_id: 'rb-1', browser })

    // B finishes immediately even though A's image download is still blocked!
    expect(await pB1).toEqual({ delivered: 'steered' })
    expect(deliveredOrder.map(d => d.text)).toEqual(['B-fast'])

    // Release A's slow image fetch -> A-first MUST deliver before A-second!
    releaseSlowFetch()
    expect(await pA1).toEqual({ delivered: 'steered' })
    expect(await pA2).toEqual({ delivered: 'steered' })
    expect(deliveredOrder.map(d => d.text)).toEqual(['B-fast', 'A-first', 'A-second'])
    expect(deliveredOrder[1]!.images).toEqual([{ path: expect.stringContaining('/pictures/'), type: 'image/png' }])

    // Same request_id replays without re-delivering
    const replayA1 = await sayConc({ session: 'claude-code:A', text: 'A-first', request_id: 'ra-1', browser, images: [imgMeta] })
    expect(replayA1).toEqual({ delivered: 'steered', replayed: true })
    expect(deliveredOrder).toHaveLength(3)
  })

  it('delivers base64 image blocks over ACP session/prompt and substitutes expiry note if file was deleted before queued turn runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-acp-img-'))
    const work = join(dir, 'work'), acpDir = join(dir, 'acp'), home = join(dir, 'home')
    mkdirSync(work, { recursive: true }); mkdirSync(home, { recursive: true })
    const promptsReceived: Array<Array<Record<string, unknown>>> = []

    // Tiny fake ACP script that echoes prompts and holds the first turn until released via signal file
    const holdFile = join(dir, 'hold')
    writeFileSync(holdFile, '1')
    const fakeBin = join(dir, 'fake-acp.mjs')
    const logOut = join(dir, 'prompts.jsonl')
    writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = o => process.stdout.write(JSON.stringify(o) + '\\n')
let n = 0
rl.on('line', async line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  if (m.method === 'session/new') return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-acp-1' } })
  if (m.method === 'session/prompt') {
    appendFileSync(${JSON.stringify(logOut)}, JSON.stringify(m.params.prompt) + '\\n')
    n += 1
    if (n === 1) {
      while (existsSync(${JSON.stringify(holdFile)})) await new Promise(r => setTimeout(r, 20))
    }
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`)
    chmodSync(fakeBin, 0o755)
    const harness: AcpHarness = { id: 'antigravity', file: () => fakeBin, args: () => [] }
    const acp = await AcpSessions.at({ dir: acpDir, home, harnesses: [harness], validateFolder: () => work, log: { warn: () => {} } })
    cleanups.push(() => acp.end())

    const sid = await acp.open({ harness: 'antigravity', folder: work, asksFirst: true })
    const pic1 = savePicture(dir, sid, 'q1', 0, 'image/png', PNG)
    const pic2 = savePicture(dir, sid, 'q2', 0, 'image/jpeg', JPEG)

    // Turn 1: live image + empty text -> sent as { type: 'image', mimeType, data }
    expect(await acp.say(sid, '', { images: [{ path: pic1, type: 'image/png' }] })).toBe('said')
    // Turn 2: queued while Turn 1 is held; delete pic2 BEFORE Turn 1 finishes (simulating 24h sweep)
    expect(await acp.say(sid, '看第二张', { images: [{ path: pic2, type: 'image/jpeg' }] })).toBe('waits')
    // Verify sessions.json persists only path+type, NEVER base64 data, and list().waits leaks no local paths
    const storedRaw = readFileSync(join(acpDir, 'sessions.json'), 'utf8')
    expect(storedRaw).toContain(pic2)
    expect(storedRaw).not.toContain(JPEG.toString('base64'))
    expect(JSON.stringify(acp.list()[0]!.waits)).not.toContain(pic2)

    unlinkSync(pic2)
    unlinkSync(holdFile)

    // Wait for both prompts to finish
    for (let i = 0; i < 100 && (!existsSync(logOut) || readFileSync(logOut, 'utf8').trim().split('\n').length < 2); i++) {
      await new Promise(r => setTimeout(r, 30))
    }
    for (const line of readFileSync(logOut, 'utf8').trim().split('\n')) promptsReceived.push(JSON.parse(line))
    expect(promptsReceived).toHaveLength(2)
    expect(promptsReceived[0]).toEqual([{ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') }])
    expect(promptsReceived[1]).toEqual([{ type: 'text', text: '看第二张' }, { type: 'text', text: PICTURE_EXPIRED_NOTE }])
  })
})

describe('words for one session, with pictures among them', () => {
  const browser = { mark: 'a'.repeat(64), name: 'Chrome' }, about = (data: Buffer) => ({ image: sha(data).slice(0, 32), type: 'image/png', bytes: data.length, sha256: sha(data) })
  const one = makePng('one'), gone = makePng('gone'), A = 'claude-code:A'
  /** The program with a session it holds itself, and the pictures of a home whose line is slow until `arrive`. */
  const at = ({ says = true, takes }: { says?: boolean; takes?: () => Promise<string> } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-sayer-')), told: string[] = [], here = new Set([A]), fetched: string[] = []; let arrive!: () => void, n = 0; const slow = new Promise<void>(go => { arrive = go })
    const record = join(dir, 'log.jsonl'), log = (...content: object[]): void => { appendFileSync(record, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), origin: { kind: 'human' }, message: { content } })}\n`) }
    const acp = { list: () => [...here].map(id => ({ id })), logOf: () => existsSync(record) ? record : undefined, waiting: () => [], say: async (_: string, text: string, { images, request_id }: { images: object[]; request_id: string }) => { told.push(text); program.handed(A, { text, request_id }); log(...(text === '' ? [] : [{ type: 'text', text }]), ...images.map(() => ({ type: 'image' }))); return await (takes?.() ?? 'said') } }
    const fetchImage = async (image: string) => { fetched.push(image); if (image === about(gone).image) return { code: 'image-gone' }; await slow; return { ok: true, data: one } }
    const begin = () => sayer(dir, dir, () => {}, { letIn: () => undefined, says, acp: () => acp, fetchImage, retryMs: 0 }); let program = begin()
    return { told, here, fetched, arrive, log, startAgain: () => { program = begin() }, kept: () => existsSync(join(dir, 'pictures')) ? readdirSync(join(dir, 'pictures')) : [],
      say: (text: string, images: Buffer[] = [], request_id = `r-${String(++n)}`): Promise<object> => program({ session: A, text, request_id, browser, ...(images.length === 0 ? {} : { images: images.map(about) }) }), numbers: () => wordSteps('claude-code', record, 0).steps.map(({ place }) => program.whose(A, place)?.request_id) }
  }
  it('go in in the order they came, also when some in between fail at once', async () => {
    const d = at(), all = [d.say('one', [one]), d.say('two', [gone]), d.say('three')]; await new Promise(done => setTimeout(done, 30)); expect(d.told).toEqual([]); d.arrive()
    expect(await Promise.all(all)).toEqual([{ delivered: 'steered' }, { code: 'image-gone', images: [about(gone).image] }, { delivered: 'steered' }]); expect(d.told).toEqual(['one', 'three'])
  })
  it('stand in the session\'s own line while it is only being taken up, and the next ones do not wait for that', async () => {
    let up!: () => void; const taken = new Promise<string>(go => { up = () => { go('waits') } }), d = at({ takes: () => taken }), both = [d.say('one'), d.say('two')]
    await vi.waitFor(() => { expect(d.told).toEqual(['one', 'two']) }); up(); expect(await Promise.all(both)).toEqual([{ delivered: 'queued', until: 'turn' }, { delivered: 'queued', until: 'turn' }])
  })
  it('are looked at once more when their pictures are here: the session may have gone into a window', async () => {
    for (const [says, text, no] of [[false, 'look', { code: 'window', why: 'off' }], [true, '/look', { code: 'command' }]] as const) {
      const d = at({ says }), said = d.say(text, [one], 'r-1'); d.here.clear(); d.arrive(); expect(await said).toEqual(no); expect(d.told).toEqual([]); expect(d.kept()).toEqual([])
      d.here.add(A); expect(await d.say(text, [one], 'r-1')).toEqual({ delivered: 'steered' })
    }
  })
  it('are known on the page by their own row, not by the same words that came there while their pictures were on their way; a picture alone too', async () => {
    const d = at(), all = [d.say('look', [one]), d.say('', [one])]; d.log({ type: 'text', text: 'look' }); d.log({ type: 'text', text: 'and\n\nthe lids' }); d.arrive()
    expect(await Promise.all(all)).toEqual([{ delivered: 'steered' }, { delivered: 'steered' }]); d.log({ type: 'text', text: 'and\n\nthe lids' }); expect(d.numbers()).toEqual([undefined, undefined, 'r-1', 'r-2', undefined])
    const later = d.say('', [one]); d.log({ type: 'text', text: 'one\n\ntwo' }); expect(await later).toEqual({ delivered: 'steered' }); expect(d.numbers().slice(-2)).toEqual([undefined, 'r-3'])
  })
  it('go in once under one number, also after the program was started again; with another picture it is not the same', async () => {
    const d = at(); d.arrive(); expect(await d.say('look', [one, one], 'r-1')).toEqual({ delivered: 'steered' }); expect(d.fetched).toHaveLength(1); expect(d.kept()).toHaveLength(2)
    for (let n = 0; n < 2; n++) { expect(await d.say('look', [one, one], 'r-1')).toEqual({ delivered: 'steered', replayed: true }); expect(await d.say('look', [one], 'r-1')).toEqual({ code: 'request-id-conflict' }); d.startAgain() }
    expect(d.told).toEqual(['look'])
  })
})
