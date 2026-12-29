// @vitest-environment node
/**
 * Owner queued-message recall on DSH host (`POST /__dsh_a2a/user/session/recall`, `GET /__dsh_a2a/user/session` `queued`,
 * row `can: ['recall']` / `cannot.recall`). Covers happy path, order preservation, duplicate identical texts, sleeping
 * kept-words, read-vs-recall race, idempotency, adversarial callers/delegates, and zero plaintext/hash in API & audit.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { asleep, HAS, host, known, words } from './owner-sessions.ts'

const OWNER = { kind: 'owner', id: 'u-1', name: 'Owner' } as const
const DEPUTY = { kind: 'owner', id: 'u-1', name: 'Owner', via: { id: 'dep-1', name: 'Deputy' } } as const

it('lists owner and non-owner unread sayings in FIFO order (non-owner with from and no said), recalls only owner by said, preserves order & handles duplicates', async () => {
  const h = await host({ home: known() })
  const voice = h.token('session.owner-voice'), read = h.token('session.read'), list = h.token('session.list')

  // Row advertises recall in can
  const row = (await h.call('GET', 'user/sessions', undefined, list)).sessions.find((s: { id: string }) => s.id === HAS)
  expect(row.can).toContain('recall')
  expect(row.cannot).toBeUndefined()

  // Seed non-owner items (must appear with `from`, without `said`, and must NOT be recallable) + native DSH UI item
  h.has.put('next-turn', words('native-1', 'typed in DSH', 'user'))
  h.has.put('next-turn', words('relay-1', '[A2A direct] (task t-1) do work', 'a2a-relay'))
  h.has.put('next-step', words('sched-1', '[SCHEDULE CHANGE]', 'schedule'))

  // Send proxy message, deputy message, and three owner messages (two with identical secret text)
  const proxy = h.token('session.prompt'), deputy = h.token('session.owner-deputy')
  const secret1 = 'top-secret-duplicate-line-alpha'
  const secret2 = 'top-secret-unique-line-beta'
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'proxy-msg', request_id: 'r-proxy' }, proxy)).toMatchObject({ ok: true, delivered: 'queued' })
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'deputy-msg', speaker: DEPUTY, request_id: 'r-deputy' }, deputy)).toMatchObject({ ok: true, delivered: 'queued' })
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: secret1, speaker: OWNER, request_id: 'r-dup-1' }, voice)).toMatchObject({ ok: true, delivered: 'queued' })
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: secret2, speaker: OWNER, request_id: 'r-mid' }, voice)).toMatchObject({ ok: true, delivered: 'queued' })
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: secret1, speaker: OWNER, request_id: 'r-dup-2' }, voice)).toMatchObject({ ok: true, delivered: 'queued' })

  const expectedInitial = [
    { text: '[SCHEDULE CHANGE]', at: expect.any(Number), from: { kind: 'schedule' } },
    { text: '[A2A direct] (task t-1) do work', at: expect.any(Number), from: { kind: 'a2a' } },
    { text: expect.stringContaining('proxy-msg'), at: expect.any(Number), from: { kind: 'agent', name: expect.any(String) } },
    { text: expect.stringContaining('deputy-msg'), at: expect.any(Number), from: { kind: 'deputy', name: 'Deputy' } },
    { text: secret1, at: expect.any(Number), request_id: 'r-dup-1', said: 'r-dup-1' },
    { text: secret2, at: expect.any(Number), request_id: 'r-mid', said: 'r-mid' },
    { text: secret1, at: expect.any(Number), request_id: 'r-dup-2', said: 'r-dup-2' },
  ]
  // GET /user/session (both plain and format=events) returns non-owner (with from, no said) and owner (unchanged) in FIFO order
  const plain = await h.call('GET', `user/session?id=${HAS}`, undefined, read)
  expect(plain.queued).toEqual(expectedInitial)
  const page = await h.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, read)
  expect(page.queued).toEqual(expectedInitial)
  for (const item of page.queued) {
    if (item.from !== undefined) {
      expect(item.said).toBeUndefined()
      expect(item.request_id).toBeUndefined()
    }
  }
  const shortPage = await h.call('GET', `user/session?id=${HAS}&format=events&limit=10&chars=10`, undefined, read)
  expect(shortPage.queued.find((q: { said?: string }) => q.said === 'r-dup-1')).toEqual({ text: secret1.slice(0, 10), at: expect.any(Number), request_id: 'r-dup-1', said: 'r-dup-1', cut: true })

  // Older page (with before=) omits queued
  expect(await h.call('GET', `user/session?id=${HAS}&format=events&before=1&limit=10`, undefined, read)).not.toHaveProperty('queued')

  // Recall the first duplicate (r-dup-1): removes ONLY r-dup-1, leaving all other items in exact order
  const r1 = await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-dup-1', speaker: OWNER, request_id: 'rc-1' }, voice)
  expect(r1).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-1' })

  const page2 = await h.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, read)
  expect(page2.queued.filter((q: { said?: string }) => q.said !== undefined)).toEqual([
    { text: secret2, at: expect.any(Number), request_id: 'r-mid', said: 'r-mid' },
    { text: secret1, at: expect.any(Number), request_id: 'r-dup-2', said: 'r-dup-2' },
  ])

  // Re-sending recall for already-recalled r-dup-1 (double-click with same or fresh request_id) returns recalled: true, replayed: true
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-dup-1', speaker: OWNER, request_id: 'rc-1' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-1', replayed: true })
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-dup-1', speaker: OWNER, request_id: 'rc-2' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-2', replayed: true })

  // Reusing the same request_id for a different `said` is NOT a conflict: it recalls the named `said`
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-mid', speaker: OWNER, request_id: 'rc-1' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-1' })

  // Truly unknown `said` returns recalled: false, why: 'gone'
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-never-sent', speaker: OWNER, request_id: 'rc-3' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-3' })

  // Audit lines for recall contain ZERO message text and ZERO content hash
  const recallAudit = JSON.stringify(h.audit().filter(line => line.action === 'recall'))
  expect(recallAudit).not.toContain(secret1)
  expect(recallAudit).not.toContain(secret2)
  expect(recallAudit).not.toContain(createHash('sha256').update(secret1).digest('hex'))
  expect(recallAudit).not.toContain(createHash('sha256').update(secret2).digest('hex'))
})

it('enforces adversarial boundaries: proxy, deputy, A2A relay, non-voice scope, and another owner-voice delegate cannot recall', async () => {
  const h = await host()
  const voiceA = h.token('session.owner-voice'), voiceB = h.token('session.owner-voice')
  const proxy = h.token('session.prompt'), deputy = h.token('session.owner-deputy'), read = h.token('session.read'), queueTok = h.token('session.queue')

  // Seed proxy, deputy, relay, and voiceA messages
  h.has.put('next-turn', words('relay-1', '[A2A direct] (task t-9) work', 'a2a-relay'))
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'proxy-only', request_id: 'r-p1' }, proxy)).toMatchObject({ ok: true })
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'deputy-only', speaker: DEPUTY, request_id: 'r-d1' }, deputy)).toMatchObject({ ok: true })
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'owner-A-msg', speaker: OWNER, request_id: 'r-a1' }, voiceA)).toMatchObject({ ok: true })

  // Wrong scopes / deputy speaker refused 403
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-a1', speaker: OWNER, request_id: 'rc-p' }, proxy)).toMatchObject({ status: 403, code: 'owner-voice-required' })
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-a1', speaker: OWNER, request_id: 'rc-r' }, read)).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-a1', speaker: OWNER, request_id: 'rc-q' }, queueTok)).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-a1', speaker: DEPUTY, request_id: 'rc-dep' }, voiceA)).toMatchObject({ status: 403, code: 'owner-voice-required' })

  // Another owner-voice delegate (voiceB) CANNOT recall voiceA's message
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-a1', speaker: OWNER, request_id: 'rc-b' }, voiceB)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-b' })

  // voiceA CANNOT recall proxy, deputy, or A2A relay messages
  for (const targetSaid of ['r-p1', 'r-d1', 'relay-1', 't-9']) {
    expect(await h.call('POST', 'user/session/recall', { id: HAS, said: targetSaid, speaker: OWNER, request_id: `rc-${targetSaid}` }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: `rc-${targetSaid}` })
  }

  // All 4 messages are still intact in the inbox; only voiceA can recall r-a1
  expect(h.has.heard()).toHaveLength(4)
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-a1', speaker: OWNER, request_id: 'rc-a-ok' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-a-ok' })
  expect(h.has.heard()).toHaveLength(3)
})

it('handles recall vs read race atomically: never reports recalled:true when session claimed the message, returns why:read', async () => {
  const h = await host()
  const voice = h.token('session.owner-voice')
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'race-msg', speaker: OWNER, request_id: 'r-race' }, voice)).toMatchObject({ ok: true })

  // Simulate session claiming the message right as updateQueue runs (claimed splice has NO outcome:'canceled')
  h.controller.updateQueue.mockImplementationOnce(async ({ itemId }: { itemId: string }) => {
    const idx = h.has.agent.inbox.nextTurn.findIndex((m: { id: string }) => m.id === itemId)
    const claimed = idx >= 0 ? h.has.agent.inbox.nextTurn[idx] : undefined
    if (idx >= 0) h.has.splice('next-turn', idx, 1)
    if (claimed) h.has.agent.session.events.push({ type: 'user/message', time: Date.now(), data: claimed })
    throw Object.assign(new Error('claimed during removal'), { code: 'session/queue-item-not-found' })
  })

  const res = await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-race', speaker: OWNER, request_id: 'rc-race' }, voice)
  expect(res).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'read', request_id: 'rc-race' })

  // Unexpected host failure returns 503 recall-unconfirmed (and does NOT drop the message)
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'err-msg', speaker: OWNER, request_id: 'r-err' }, voice)).toMatchObject({ ok: true })
  h.controller.updateQueue.mockImplementationOnce(async () => { throw new Error('host busy') })
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-err', speaker: OWNER, request_id: 'rc-err' }, voice)).toMatchObject({ status: 503, code: 'recall-unconfirmed' })
  expect(h.has.heard()).toContain('err-msg')
})

it('recalls an owner saying kept for a sleeping DSH session without waking it unnecessarily', async () => {
  const h = await host({ home: known() })
  const voice = h.token('session.owner-voice'), read = h.token('session.read')
  h.unload()
  expect(await h.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'sleep-secret', speaker: OWNER, request_id: 'r-sleep' }, voice)).toMatchObject({ ok: true, delivered: 'queued' })
  const page = await h.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, read)
  expect(page.queued).toEqual([{ text: 'sleep-secret', at: expect.any(Number), request_id: 'r-sleep', said: 'r-sleep' }])

  const rec = await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep' }, voice)
  expect(rec).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-sleep' })
  const after = await h.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, read)
  expect(after.queued).toEqual([])
})

it('shows kept-words from disk for an unloaded asleep session', async () => {
  const voiceOwner = { kind: 'owner', id: 'u-1', name: 'Owner' } as const
  const msg = {
    id: 'a2a-owner-voice-kept-1', role: 'user',
    content: [{ type: 'text', text: 'sleep-disk-secret' }],
    source: { kind: 'user', speaker: voiceOwner, delegateName: 'voice', delegateId: 'kept-voice-id', requestId: 'r-sleep-disk' },
  }
  const h = await asleep({ kept: [msg as never] })
  const page = await h.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, h.token('session.read'))
  expect(page.queued).toEqual([{ text: 'sleep-disk-secret', at: expect.any(Number), request_id: 'r-sleep-disk', said: 'r-sleep-disk' }])
})

it('returns recalled:true replayed:true after host restart from durable DSH canceled log, and checks delegateId offline for read/canceled', async () => {
  const homeDir = known()
  const h1 = await host({ home: homeDir })
  const voiceA = h1.token('session.owner-voice')
  const voiceB = h1.token('session.owner-voice')

  // Queue and recall r-persist-1 on host 1
  expect(await h1.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'persist-cancel-msg', speaker: OWNER, request_id: 'r-persist-1' }, voiceA)).toMatchObject({ ok: true, delivered: 'queued' })
  expect(await h1.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-p1' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-p1' })

  // Queue r-read-1 and mark it read in session events
  expect(await h1.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'persist-read-msg', speaker: OWNER, request_id: 'r-read-1' }, voiceA)).toMatchObject({ ok: true, delivered: 'queued' })
  const readMsg = h1.has.agent.inbox.nextTurn.pop()!
  h1.has.agent.session.events.push({ type: 'user/message', time: Date.now(), data: readMsg })

  // Persist the session's event log to disk where findSessionLogPath finds it (<home>/sessions/<ws>/<id>/session.v1.jsonl), then start a brand-new host (cold/unloaded session)
  const sessionsDir = join(homeDir, 'sessions', 'ws-1', HAS)
  mkdirSync(sessionsDir, { recursive: true })
  const logLines = [
    JSON.stringify({ type: 'session/header', id: HAS }),
    ...(h1.has.agent.session.events as unknown[]).map(ev => JSON.stringify(ev)),
  ]
  writeFileSync(join(sessionsDir, 'session.v1.jsonl'), logLines.join('\n') + '\n', 'utf8')

  const h2 = await host({ home: homeDir, stored: { queued: [], steered: [] } })
  // Re-sending recall after host restart (same request_id and new request_id) returns recalled:true, replayed:true
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-p1' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-p1' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-p1-again' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-p1-again' })

  // Another delegate (voiceB) gets gone for BOTH canceled and offline-read messages (never leaks replayed or read)
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-b1' }, voiceB)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-b1' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-read-1', speaker: OWNER, request_id: 'rc-b2' }, voiceB)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-b2' })

  // Original delegate (voiceA) gets why:'read' from the offline disk log
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-read-1', speaker: OWNER, request_id: 'rc-a-read' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'read', request_id: 'rc-a-read' })
})
