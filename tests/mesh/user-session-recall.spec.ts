// @vitest-environment node
/**
 * Owner queued-message recall on DSH host (`POST /__dsh_a2a/user/session/recall`, `GET /__dsh_a2a/user/session` `queued`,
 * row `can: ['recall']` / `cannot.recall`). Covers happy path, order preservation, duplicate identical texts, sleeping
 * kept-words, read-vs-recall race, idempotency, adversarial callers/delegates, and zero plaintext/hash in API & audit.
 */
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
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

  // The session is loaded anew: what waits in it stays as it is
  h.has.agent.session.events.push({ type: 'session/end-seed', time: Date.now(), data: {} })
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

it('recalls an owner saying kept for a sleeping DSH session without waking it unnecessarily, and replays recalled:true on repeat or after host restart', async () => {
  const voiceMsg = (delegateId: string) => ({
    id: 'a2a-owner-voice-kept-sleep', role: 'user',
    content: [{ type: 'text', text: 'sleep-secret' }],
    source: { kind: 'user', speaker: OWNER, delegateName: 'voice', delegateId, requestId: 'r-sleep' },
  })
  const h = await asleep({ kept: [] })
  const voice = h.token('session.owner-voice'), otherVoice = h.token('session.owner-voice'), read = h.token('session.read')
  // Discover voice's delegate id from owner-delegates.json and seed kept-words.json on disk while session stays asleep
  const delegates = JSON.parse(readFileSync(join(h.home, 'a2a', 'owner-delegates.json'), 'utf8')).delegates as Array<{ id: string; sha256: string }>
  const voiceId = delegates.find(d => d.sha256 === createHash('sha256').update(voice).digest('hex'))!.id
  writeFileSync(join(h.home, 'a2a', 'kept-words.json'), JSON.stringify({ [HAS]: [voiceMsg(voiceId)] }))
  const h1 = await host({ home: h.home, stored: { queued: [], steered: [] } })
  h1.controller.resolveAgent.mockRejectedValue(new Error('must stay asleep'))

  const page = await h1.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, read)
  expect(page.queued).toEqual([{ text: 'sleep-secret', at: expect.any(Number), request_id: 'r-sleep', said: 'r-sleep' }])

  // First recall removes from kept-words.json without waking the session
  const rec = await h1.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep' }, voice)
  expect(rec).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-sleep' })
  expect(h1.controller.resolveAgent).not.toHaveBeenCalled()
  const after = await h1.call('GET', `user/session?id=${HAS}&format=events&limit=10`, undefined, read)
  expect(after.queued).toEqual([])

  // Second recall of the same sleeping-kept saying (same and fresh request_id) must return recalled:true, replayed:true (NOT gone)
  expect(await h1.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-sleep' })
  expect(await h1.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep-2' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-sleep-2' })
  // Another delegate still gets gone (never leaks replayed)
  expect(await h1.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep-other' }, otherVoice)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-sleep-other' })

  // After a host restart while the session is still asleep, re-recall still returns recalled:true, replayed:true (and kept-recalled.json holds no plaintext or hash)
  const recalledDisk = readFileSync(join(h.home, 'a2a', 'kept-recalled.json'), 'utf8')
  expect(recalledDisk).not.toContain('sleep-secret')
  expect(recalledDisk).not.toContain(createHash('sha256').update('sleep-secret').digest('hex'))
  const h2 = await host({ home: h.home, stored: { queued: [], steered: [] } })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep-restart' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-sleep-restart' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-sleep', speaker: OWNER, request_id: 'rc-sleep-restart-other' }, otherVoice)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-sleep-restart-other' })
})

it('handles corrupt/malformed kept-recalled.json, unwritable dir, >200 eviction cap, and sleeping recall alongside a >2 MiB log', async () => {
  // 1. Corrupt / malformed kept-recalled.json (non-array value, null/bad elements alongside valid entry) must NEVER 500
  const homeMalformed = known()
  mkdirSync(join(homeMalformed, 'a2a'), { recursive: true })
  const hProbe = await host({ home: homeMalformed })
  const voice = hProbe.token('session.owner-voice')
  expect(await hProbe.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'probe', speaker: OWNER, request_id: 'r-probe-m' }, voice)).toMatchObject({ ok: true })
  const delegateId = ((hProbe.has.agent.inbox.nextTurn[0] as unknown as { source?: { delegateId?: string } })?.source?.delegateId) ?? null
  expect(delegateId).toBeTruthy()
  writeFileSync(join(homeMalformed, 'a2a', 'kept-recalled.json'), JSON.stringify({
    [HAS]: [null, 42, {}, { said: 123 }, { said: 'r-valid-kept', delegateId }],
    'session-bad-1': null,
    'session-bad-2': 'not-an-array',
  }), { mode: 0o600 })
  const hMalformed = await host({ home: homeMalformed, stored: { queued: [], steered: [] } })
  // Must NOT throw 500 on null/malformed items; valid entry still replays and unknown returns gone
  expect(await hMalformed.call('POST', 'user/session/recall', { id: HAS, said: 'r-valid-kept', speaker: OWNER, request_id: 'rc-m1' }, voice))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-m1' })
  expect(await hMalformed.call('POST', 'user/session/recall', { id: HAS, said: 'r-missing-kept', speaker: OWNER, request_id: 'rc-m2' }, voice))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-m2' })

  // 2. Corrupt JSON syntax in kept-recalled.json is tolerated cleanly
  const homeSyntax = known()
  mkdirSync(join(homeSyntax, 'a2a'), { recursive: true })
  writeFileSync(join(homeSyntax, 'a2a', 'kept-recalled.json'), '{broken json', { mode: 0o600 })
  const hSyntax = await host({ home: homeSyntax, stored: { queued: [], steered: [] } })
  const vSyntax = hSyntax.token('session.owner-voice')
  expect(await hSyntax.call('POST', 'user/session/recall', { id: HAS, said: 'r-any', speaker: OWNER, request_id: 'rc-syn' }, vSyntax))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-syn' })

  // 3. Per-session >200 cap evicts oldest head + unwritable dir warns and still works in memory + sleeping recall works alongside >2 MiB log
  const hInit = await asleep({ kept: [] })
  const homeCap = hInit.home
  const vCap = hInit.token('session.owner-voice')
  const delegates = JSON.parse(readFileSync(join(homeCap, 'a2a', 'owner-delegates.json'), 'utf8')).delegates as Array<{ id: string; sha256: string }>
  const vCapId = delegates.find(d => d.sha256 === createHash('sha256').update(vCap).digest('hex'))!.id
  // Seed a >2.3 MiB on-disk log for HAS alongside kept-words.json so sleeping recall does NOT depend on log tail
  const capLogDir = join(homeCap, 'sessions', 'ws-1', HAS)
  mkdirSync(capLogDir, { recursive: true })
  const filler = JSON.stringify({ type: 'assistant/text', time: 1_700_000_000_100, data: { text: 'x'.repeat(4000) } })
  writeFileSync(join(capLogDir, 'session.v1.jsonl'), [JSON.stringify({ type: 'session/header', id: HAS }), ...Array.from({ length: 620 }, () => filler)].join('\n') + '\n', 'utf8')
  const keptMsgs = Array.from({ length: 205 }, (_, i) => ({
    id: `a2a-kept-${String(i)}`, role: 'user', content: [{ type: 'text', text: `m-${String(i)}` }],
    source: { kind: 'user', speaker: OWNER, delegateName: 'voice', delegateId: vCapId, requestId: `r-cap-${String(i)}` },
  }))
  writeFileSync(join(homeCap, 'a2a', 'kept-words.json'), JSON.stringify({ [HAS]: keptMsgs }))
  const hCap = await host({ home: homeCap, stored: { queued: [], steered: [] } })
  for (let i = 0; i < 205; i++) {
    const sid = `r-cap-${String(i)}`
    expect(await hCap.call('POST', 'user/session/recall', { id: HAS, said: sid, speaker: OWNER, request_id: `rc-${String(i)}` }, vCap))
      .toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: `rc-${String(i)}` })
  }
  const saved = JSON.parse(readFileSync(join(homeCap, 'a2a', 'kept-recalled.json'), 'utf8')) as Record<string, Array<{ said: string }>>
  expect(saved[HAS]).toHaveLength(200)
  expect(saved[HAS]![0]!.said).toBe('r-cap-5')
  expect(saved[HAS]![199]!.said).toBe('r-cap-204')
  // Restart with >2 MiB log on disk: newest 200 replay from kept-recalled.json, evicted oldest 5 return gone
  const hCap2 = await host({ home: homeCap, stored: { queued: [], steered: [] } })
  expect(await hCap2.call('POST', 'user/session/recall', { id: HAS, said: 'r-cap-204', speaker: OWNER, request_id: 'rc-cap-new' }, vCap))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-cap-new' })
  expect(await hCap2.call('POST', 'user/session/recall', { id: HAS, said: 'r-cap-0', speaker: OWNER, request_id: 'rc-cap-old' }, vCap))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-cap-old' })

  // Unwritable a2a directory: falls back to in-memory kept-recalled without throwing
  const a2aDir = join(homeCap, 'a2a')
  writeFileSync(join(a2aDir, 'kept-words.json'), JSON.stringify({
    [HAS]: [{ id: 'a2a-kept-ro', role: 'user', content: [{ type: 'text', text: 'ro-msg' }], source: { kind: 'user', speaker: OWNER, delegateName: 'voice', delegateId: vCapId, requestId: 'r-ro-1' } }],
  }))
  const hRo = await host({ home: homeCap, stored: { queued: [], steered: [] } })
  chmodSync(a2aDir, 0o500)
  try {
    expect(await hRo.call('POST', 'user/session/recall', { id: HAS, said: 'r-ro-1', speaker: OWNER, request_id: 'rc-ro-1' }, vCap))
      .toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-ro-1' })
    expect(await hRo.call('POST', 'user/session/recall', { id: HAS, said: 'r-ro-1', speaker: OWNER, request_id: 'rc-ro-2' }, vCap))
      .toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-ro-2' })
  } finally {
    chmodSync(a2aDir, 0o700)
  }
})

it('tells from the end of a >2 MiB log (plain .jsonl and .jsonl.zstd) what was queued there and is taken back or read, and nothing of what was queued before', async () => {
  const homeDir = known()
  const h1 = await host({ home: homeDir })
  const voiceA = h1.token('session.owner-voice')
  expect(await h1.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'probe-id', speaker: OWNER, request_id: 'r-probe-id' }, voiceA)).toMatchObject({ ok: true })
  const delegateId = ((h1.has.agent.inbox.nextTurn[0] as unknown as { source?: { delegateId?: string } })?.source?.delegateId) ?? null
  expect(delegateId).toBeTruthy()

  const ownerMsg = (id: string, said: string, text: string) => ({
    id, role: 'user', content: [{ type: 'text', text }],
    source: { kind: 'user', speaker: OWNER, delegateId, delegateName: 'voice', requestId: said },
  })
  const earlyCancel = ownerMsg('m-early', 'r-early-cancel', 'early owner msg')
  const preTailResidual = { id: 'm-residual', role: 'user', content: [{ type: 'text', text: 'residual before 2MiB' }], source: { kind: 'a2a-relay' } }
  const tailUncanceled = ownerMsg('m-tail', 'r-tail-not-canceled', 'tail owner msg')
  const tailRead = ownerMsg('m-read', 'r-tail-read', 'read owner msg')
  const padLine = JSON.stringify({ type: 'assistant/text', time: 1_700_000_000_100, data: { text: 'p'.repeat(4000) } })

  // 1) Plain >2.5 MiB .jsonl log with pre-tail queue residuals
  const lines: string[] = [
    JSON.stringify({ type: 'session/header', id: HAS }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_001, data: { target: 'next-turn', start: 0, inserted: [earlyCancel, preTailResidual] } }),
  ]
  for (let i = 0; i < 620; i++) lines.push(padLine) // ~2.5 MiB > 2 MiB
  lines.push(
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_500, data: { target: 'next-turn', start: 2, inserted: [tailUncanceled] } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_501, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_502, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_503, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }),
    JSON.stringify({ type: 'user/message', time: 1_700_000_000_504, data: tailRead }),
  )
  const sessionsDir = join(homeDir, 'sessions', 'ws-1', HAS)
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(join(sessionsDir, 'session.v1.jsonl'), lines.join('\n') + '\n', 'utf8')

  const h2 = await host({ home: homeDir, stored: { queued: [], steered: [] } })
  // Neither `r-tail-not-canceled` nor `r-early-cancel` is guessed as canceled -> both return why:'gone'
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-tail-not-canceled', speaker: OWNER, request_id: 'rc-tail' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-tail' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-early-cancel', speaker: OWNER, request_id: 'rc-early' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-early' })
  // A `user/message` seen in the tail IS still recognized as why:'read'
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-tail-read', speaker: OWNER, request_id: 'rc-read' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'read', request_id: 'rc-read' })

  // What is queued there is found again by its place, over a load of the session too: what is taken back from in front of it is not it.
  const later = ownerMsg('m-later', 'r-later', 'queued behind what is not known')
  lines.push(
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_600, data: { target: 'next-turn', start: 1, inserted: [later] } }),
    JSON.stringify({ type: 'session/end-seed', time: 1_700_000_000_601, data: {} }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_602, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }),
  )
  writeFileSync(join(sessionsDir, 'session.v1.jsonl'), lines.join('\n') + '\n', 'utf8')
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-later', speaker: OWNER, request_id: 'rc-later' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-later' })
  lines.push(JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_603, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }))
  writeFileSync(join(sessionsDir, 'session.v1.jsonl'), lines.join('\n') + '\n', 'utf8')
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-later', speaker: OWNER, request_id: 'rc-later-2' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-later-2' })
  // What goes into the turn at hand waits in a line of its own, with places of its own.
  lines.push(
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_610, data: { target: 'next-step', start: 0, inserted: [ownerMsg('m-step', 'r-step', 'for the turn at hand')] } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_611, data: { target: 'next-turn', start: 0, inserted: [preTailResidual] } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_612, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }),
  )
  writeFileSync(join(sessionsDir, 'session.v1.jsonl'), lines.join('\n') + '\n', 'utf8')
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-step', speaker: OWNER, request_id: 'rc-step' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-step' })

  // 2) Compressed .jsonl.zstd log with >4096 frames:
  //    MUST NOT mis-attribute `r-tail-not-canceled` as canceled, and MUST still recognize `r-tail-read` as read!
  rmSync(join(sessionsDir, 'session.v1.jsonl'), { force: true })
  const headFrame = zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'session/header', id: HAS }) + '\n'
    + JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_001, data: { target: 'next-turn', start: 0, inserted: [earlyCancel, preTailResidual] } }) + '\n',
    'utf8',
  ))
  const padFrame = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'assistant/text', time: 1_700_000_000_100, data: { text: 'z' } }) + '\n', 'utf8'))
  const tailFrame = zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_500, data: { target: 'next-turn', start: 2, inserted: [tailUncanceled] } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_501, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_502, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }),
    JSON.stringify({ type: 'agent/inbox/spliced', time: 1_700_000_000_503, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }),
    JSON.stringify({ type: 'user/message', time: 1_700_000_000_504, data: tailRead }),
  ].join('\n') + '\n', 'utf8'))
  const zstdParts: Buffer[] = [headFrame]
  for (let i = 0; i < 4120; i++) zstdParts.push(padFrame) // > 4096 retained frames!
  zstdParts.push(tailFrame)
  writeFileSync(join(sessionsDir, 'session.v1.jsonl.zstd'), Buffer.concat(zstdParts))

  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-tail-not-canceled', speaker: OWNER, request_id: 'rc-z-tail' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-z-tail' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-early-cancel', speaker: OWNER, request_id: 'rc-z-early' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-z-early' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-tail-read', speaker: OWNER, request_id: 'rc-z-read' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'read', request_id: 'rc-z-read' })

  // 3) Corrupt/unreadable .jsonl.zstd log falls back cleanly to why:'gone'
  writeFileSync(join(sessionsDir, 'session.v1.jsonl.zstd'), Buffer.from('not-a-valid-zstd-stream'))
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-tail-read', speaker: OWNER, request_id: 'rc-z-corrupt' }, voiceA))
    .toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-z-corrupt' })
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
  // It was loaded anew after each of them. Of the last one another's was taken back in front of it, it was replaced in its place, and then a round took it, which has not begun yet.
  const LOADED = JSON.stringify({ type: 'session/end-seed', time: Date.now(), data: {} }), taken = { ...readMsg, id: 'm-taken', source: { ...(readMsg as unknown as { source: object }).source, requestId: 'r-taken' } }
  const spliced = (data: object): object => ({ type: 'agent/inbox/spliced', time: Date.now(), data: { target: 'next-turn', inserted: [], ...data } })
  const logLines = [
    JSON.stringify({ type: 'session/header', id: HAS }),
    ...[
      ...h1.has.agent.session.events as unknown[],
      spliced({ start: 0, inserted: [words('m-front', 'in front', 'a2a-relay')] }), spliced({ start: 1, inserted: [taken] }), spliced({ start: 0, removedCount: 1, outcome: 'canceled' }),
      spliced({ start: 0, removedCount: 1, inserted: [taken], outcome: 'canceled' }), spliced({ start: 0, removedCount: 1 }),
    ].flatMap(ev => [JSON.stringify(ev), LOADED]),
  ]
  writeFileSync(join(sessionsDir, 'session.v1.jsonl'), logLines.join('\n') + '\n', 'utf8')

  const h2 = await host({ home: homeDir, stored: { queued: [], steered: [] } })
  // Re-sending recall after host restart (same request_id and new request_id) returns recalled:true, replayed:true
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-p1' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-p1' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-p1-again' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-p1-again' })

  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-taken', speaker: OWNER, request_id: 'rc-taken' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-taken' })

  // Another delegate (voiceB) gets gone for BOTH canceled and offline-read messages (never leaks replayed or read)
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-persist-1', speaker: OWNER, request_id: 'rc-b1' }, voiceB)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-b1' })
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-read-1', speaker: OWNER, request_id: 'rc-b2' }, voiceB)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'gone', request_id: 'rc-b2' })

  // Original delegate (voiceA) gets why:'read' from the offline disk log
  expect(await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-read-1', speaker: OWNER, request_id: 'rc-a-read' }, voiceA)).toEqual({ status: 200, ok: true, id: HAS, recalled: false, why: 'read', request_id: 'rc-a-read' })
})

it('says taken back only of words that wait nowhere any more, whatever happened to the queues', async () => {
  const home = known(), h1 = await host({ home }), voice = h1.token('session.owner-voice'), dir = join(home, 'sessions', 'ws-1', HAS), log = join(dir, 'session.v1.jsonl')
  expect(await h1.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'the words', speaker: OWNER, request_id: 'r-1' }, voice)).toMatchObject({ ok: true })
  const its = h1.has.agent.inbox.nextTurn[0]!, again = { ...its, id: 'm-again' }, other = words('m-other', 'other', 'user'), another = words('m-another', 'another', 'user'), C = 'canceled', T = 'next-turn', S = 'next-step'
  const BACK = { recalled: true, replayed: true }, NOT = { recalled: false, why: 'gone' }
  type Splice = readonly [target: string, start: number, removed: number, inserted: readonly object[], outcome?: string]
  const courses: ReadonlyArray<readonly [what: string, told: object, ...splices: Splice[]]> = [
    ['another is put in front of it and is taken back', NOT, [T, 0, 0, [its]], [T, 0, 0, [other]], [T, 0, 1, [], C]],
    ['another is put in front of it, and it is taken back', BACK, [T, 0, 0, [its]], [T, 0, 0, [other]], [T, 1, 1, [], C]],
    ['another is put behind it and is taken back', NOT, [T, 0, 0, [its]], [T, 1, 0, [other]], [T, 1, 1, [], C]],
    ['it stands second, and all are taken back at once', BACK, [T, 0, 0, [other]], [T, 1, 0, [its]], [T, 0, 2, [], C]],
    ['it stands second, and a round takes both', NOT, [T, 0, 0, [other]], [T, 1, 0, [its]], [T, 0, 2, []]],
    ['it comes as the second of two, and the first is taken back', NOT, [T, 0, 0, [other, its]], [T, 0, 1, [], C]],
    ['it comes as the second of two and is taken back', BACK, [T, 0, 0, [other, its]], [T, 1, 1, [], C]],
    ['a round took it, and another in its place is taken back', NOT, [T, 0, 0, [its]], [T, 0, 1, []], [T, 0, 0, [other]], [T, 0, 1, [], C]],
    ['it was taken back, and a round takes another in its place', BACK, [T, 0, 0, [its]], [T, 0, 1, [], C], [T, 0, 0, [other]], [T, 0, 1, []]],
    ['a round took it, and the one behind it is taken back', NOT, [T, 0, 0, [its]], [T, 1, 0, [other]], [T, 0, 1, []], [T, 0, 1, [], C]],
    ['it was taken back, and a round takes the one behind it', BACK, [T, 0, 0, [its]], [T, 1, 0, [other]], [T, 0, 1, [], C], [T, 0, 1, []]],
    ['what stands in front of it is replaced', NOT, [T, 0, 0, [other]], [T, 1, 0, [its]], [T, 0, 1, [another], C]],
    ['it is replaced in its place and still waits', NOT, [T, 0, 0, [its]], [T, 0, 1, [its], C]],
    ['it goes over into the turn at hand and still waits', NOT, [T, 0, 0, [its]], [T, 0, 1, [], C], [S, 0, 0, [its]]],
    ['it goes over into the turn at hand and is taken back there', BACK, [T, 0, 0, [its]], [T, 0, 1, [], C], [S, 0, 0, [its]], [S, 0, 1, [], C]],
    ['it is taken out and queued anew', NOT, [T, 0, 0, [its]], [T, 0, 1, [], C], [T, 0, 0, [its]]],
    ['a round took it and gives it back', NOT, [T, 0, 0, [its]], [T, 0, 1, []], [T, 0, 0, [its]]],
    ['a round took it and gives it back, and it is taken back', BACK, [T, 0, 0, [its]], [T, 0, 1, []], [T, 0, 0, [its]], [T, 0, 1, [], C]],
    ['it stands in both queues, and is taken back in one', NOT, [T, 0, 0, [its]], [S, 0, 0, [its]], [T, 0, 1, [], C]],
    ['it was queued twice, and the first is taken back', NOT, [T, 0, 0, [its]], [T, 1, 0, [again]], [T, 0, 1, [], C]],
    ['it was queued twice, and the second is taken back', NOT, [T, 0, 0, [its]], [T, 1, 0, [again]], [T, 1, 1, [], C]],
    ['it was queued twice, a round took the first, and the second is taken back', NOT, [T, 0, 0, [its]], [T, 1, 0, [again]], [T, 0, 1, []], [T, 0, 1, [], C]],
    ['it was queued twice, and one after the other is taken back', BACK, [T, 0, 0, [its]], [T, 1, 0, [again]], [T, 1, 1, [], C], [T, 0, 1, [], C]],
    ['it comes twice at once, and the first is taken back', NOT, [T, 0, 0, [its, again]], [T, 0, 1, [], C]],
  ]
  // The list of a host does not always tell what waits in a session that it has not loaded.
  const h2 = await host({ home, stored: {} }), recall = async (request_id: string): Promise<object> => await h2.call('POST', 'user/session/recall', { id: HAS, said: 'r-1', speaker: OWNER, request_id }, voice)
  const rowsOf = (splices: readonly Splice[]): string => [{ type: 'session/header', id: HAS }, ...splices.map(([target, start, removed, inserted, outcome]) => ({ type: 'agent/inbox/spliced', time: 1, data: { target, start, ...(removed > 0 ? { removedCount: removed } : {}), inserted, ...(outcome === undefined ? {} : { outcome }) } }))].map(row => JSON.stringify(row)).join('\n') + '\n'
  mkdirSync(dir, { recursive: true })
  for (const [i, [what, told, ...splices]] of courses.entries()) {
    writeFileSync(log, rowsOf(splices))
    expect(await recall(`rc-${String(i)}`), what).toEqual({ status: 200, ok: true, id: HAS, request_id: `rc-${String(i)}`, ...told })
  }
  // A log that cannot be read tells nothing.
  rmSync(log); mkdirSync(log)
  expect(await recall('rc-broken')).toMatchObject({ status: 200, ...NOT })
}, 20_000)

/** The same request was queued once more after a restart of the host, behind another's words. */
async function queuedTwice() {
  const home = known(), h1 = await host({ home }), voice = h1.token('session.owner-voice'), says = { id: HAS, mode: 'queue', text: 'the words', speaker: OWNER, request_id: 'r-1' }
  expect(await h1.call('POST', 'user/session/prompt', says, voice)).toMatchObject({ ok: true })
  const h = await host({ home }), first = h1.has.agent.inbox.nextTurn[0]!; h.has.put('next-turn', first); h.has.put('next-turn', words('m-other', 'other', 'user'))
  await h.call('POST', 'user/session/prompt', says, voice); expect(h.has.heard()).toEqual(['the words', 'other', 'the words'])
  return { h, first, recall: async (request_id: string): Promise<object> => await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-1', speaker: OWNER, request_id }, voice), told: () => h.audit().filter(({ action }) => action === 'recall').map(({ phase, outcome, why }) => [phase, outcome, why]) }
}

it('takes back all of it when the same request was queued twice', async () => {
  const { h, recall, told } = await queuedTwice()
  expect(await recall('rc-1')).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-1' }); expect(h.has.heard()).toEqual(['other'])
  expect(await recall('rc-2')).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-2' }); expect(told()).toEqual([['accepted', 'recalled', undefined], ['accepted', 'recalled', undefined]])
})

it('of a request that was queued twice says that it is read when the session has had it once, and takes back the other', async () => {
  const { h, first, recall, told } = await queuedTwice(), READ = { status: 200, ok: true, id: HAS, recalled: false, why: 'read' }
  h.has.splice('next-turn', 0, 1); h.has.agent.session.events.push({ type: 'user/message', time: Date.now(), data: first })
  expect(await recall('rc-1')).toEqual({ ...READ, request_id: 'rc-1' }); expect(h.has.heard()).toEqual(['other'])
  expect(await recall('rc-2')).toEqual({ ...READ, request_id: 'rc-2' }); expect(told()).toEqual([['accepted', 'recalled', undefined], ['refused', 'not-recalled', 'read'], ['accepted', 'not-recalled', 'read']])
})

it.each(['before', 'meanwhile'])('of a request that was queued twice takes back the other when a round took the first %s, and does not say that it is taken back', async when => {
  const { h, first, recall, told } = await queuedTwice(), take = h.controller.updateQueue.getMockImplementation()!, GONE = { status: 200, ok: true, id: HAS, recalled: false, why: 'gone' }
  if (when === 'before') h.has.splice('next-turn', 0, 1)
  else h.controller.updateQueue.mockImplementationOnce(async asked => { h.has.splice('next-turn', 0, 1); return await take(asked) })
  expect(await recall('rc-1')).toEqual({ ...GONE, request_id: 'rc-1' }); expect(h.has.heard()).toEqual(['other']); expect(told()).toEqual([['accepted', 'recalled', undefined], ['refused', 'not-recalled', 'gone']])
  // The round ends before it has begun, and gives it back.
  h.has.splice('next-turn', 0, 0, first); expect(await recall('rc-2')).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-2' }); expect(h.has.heard()).toEqual(['other'])
})

it('of a request that was queued twice takes back the first when the other was taken out on the page of DSH in the same moment', async () => {
  const { h, recall } = await queuedTwice(), take = h.controller.updateQueue.getMockImplementation()!
  h.controller.updateQueue.mockImplementationOnce(async asked => { h.has.remove(asked.itemId); return await take(asked) })
  expect(await recall('rc-1')).toEqual({ status: 200, ok: true, id: HAS, recalled: true, replayed: true, request_id: 'rc-1' }); expect(h.has.heard()).toEqual(['other'])
})

it('takes back what is kept for a sleeping session before what waits in it: for that it is loaded, and hears at once what is kept', async () => {
  const home = known(), h1 = await host({ home }), voice = h1.token('session.owner-voice')
  expect(await h1.call('POST', 'user/session/prompt', { id: HAS, mode: 'queue', text: 'the words', speaker: OWNER, request_id: 'r-1' }, voice)).toMatchObject({ ok: true })
  const its = h1.has.agent.inbox.nextTurn[0]!; writeFileSync(join(home, 'a2a', 'kept-words.json'), JSON.stringify({ [HAS]: [{ ...its, id: 'm-kept' }] }))
  const h = await host({ home, stored: { 'next-turn': [its] } }); h.has.put('next-turn', its)
  expect(await h.call('POST', 'user/session/recall', { id: HAS, said: 'r-1', speaker: OWNER, request_id: 'rc-1' }, voice)).toEqual({ status: 200, ok: true, id: HAS, recalled: true, request_id: 'rc-1' })
  expect(h.has.heard()).toEqual([]); expect(JSON.stringify(h.has.agent.session.events)).not.toContain('m-kept')
})
