// @vitest-environment node
/**
 * Deputy prompts (`speaker.via` with `session.owner-deputy`):
 * - Host prepends its own lead block naming `via.name` (plus configured `ownerDeputyNeedsOwner` items) before the untouched body.
 * - Only delegates whose scope explicitly names `session.owner-deputy` may send `via`; browser logins, unscoped delegates, and
 *   `session.owner-voice` / `session.prompt` delegates are refused 403; a `session.owner-deputy`-only delegate without `via` is also 403.
 * - `via` is carried in the reply, audit line, `source.speaker`, and `format=events`; changing `via` on the same `request_id` is 409.
 * - `can` adds `'via'` only for callers with `session.owner-deputy` on this host's sessions; remote windows and `session/answer` refuse `via`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ownerDeputyLead, speakerRefusal } from '../../src/user-sessions.ts'
import { MockGuiConnection, mockGuiLogin } from './harness.ts'
import { HAS, host } from './owner-sessions.ts'

const OWNER = { kind: 'owner' as const, id: 'u-1', name: 'Owner' }
const VIA = { id: 'dep-1', name: 'SystemDesign' }
const DEPUTY_SPEAKER = { ...OWNER, via: VIA }
const TEXT = '  keep every character\nline two  '

const idOf = (token: string): string => token.replace(/^dshod_queue-/, '')
const say = (h: Awaited<ReturnType<typeof host>>, more: object = {}, delegate?: string) =>
  h.call('POST', 'user/session/prompt', { id: HAS, mode: 'steer', text: TEXT, speaker: DEPUTY_SPEAKER, ...more }, delegate)

describe('speaker.via and session.owner-deputy', () => {
  it('prepends the host-written lead block before the untouched body, records via everywhere, and renders it in format=events', async () => {
    const h = await host()
    const deputy = h.token('session.owner-deputy', 'session.read')
    const reply = await say(h, { request_id: 'dep-req-1', time_zone: 'Asia/Shanghai' }, deputy)
    expect(reply).toMatchObject({ ok: true, id: HAS, delivered: 'steered', speaker: DEPUTY_SPEAKER, request_id: 'dep-req-1' })

    expect(h.has.agent.inbox.nextStep).toStrictEqual([{
      id: expect.stringMatching(/^a2a-owner-voice-/),
      role: 'user',
      content: [
        { type: 'text', text: '下一段由 SystemDesign 替属主发出。可以照它开工、建目标、恢复目标。\n\n' },
        { type: 'text', text: TEXT },
      ],
      source: {
        kind: 'user',
        clientTimeZone: 'Asia/Shanghai',
        speaker: DEPUTY_SPEAKER,
        requestId: 'dep-req-1',
        delegateName: idOf(deputy),
        delegateId: idOf(deputy),
      },
    }])
    expect(h.audit().at(-1)).toMatchObject({ action: 'prompt-steer', target: HAS, speaker: DEPUTY_SPEAKER, request_id: 'dep-req-1' })

    // Persist the exact delivered message into the session log and read it back via format=events (both full and steps=none).
    const logDir = join(h.home, 'sessions', 'b1', HAS)
    mkdirSync(logDir, { recursive: true })
    const delivered = h.has.agent.inbox.nextStep[0]!
    writeFileSync(join(logDir, 'session.jsonl'), `${JSON.stringify({ type: 'user/message', seq: 1, time: 1000, data: delivered })}\n`)
    for (const query of [`user/session?id=${HAS}&format=events`, `user/session?id=${HAS}&format=events&steps=none`]) {
      const page = await h.call('GET', query, undefined, deputy)
      expect(page.status, query).toBe(200)
      expect(page.events).toMatchObject([{
        type: 'user/message',
        seq: 1,
        data: {
          content: [
            { type: 'text', text: '下一段由 SystemDesign 替属主发出。可以照它开工、建目标、恢复目标。\n\n' },
            { type: 'text', text: TEXT },
          ],
          source: { kind: 'user', speaker: DEPUTY_SPEAKER },
        },
      }])
    }
  })

  it('appends configured ownerDeputyNeedsOwner items to the host lead and keeps default clean when empty', async () => {
    const h = await host({ ownerDeputyNeedsOwner: ['写外部库', ' ', '对外发送'] } as never)
    const deputy = h.token('session.owner-deputy')
    expect(await say(h, {}, deputy)).toMatchObject({ ok: true, delivered: 'steered', speaker: DEPUTY_SPEAKER })
    expect(h.has.agent.inbox.nextStep[0]!.content).toEqual([
      { type: 'text', text: '下一段由 SystemDesign 替属主发出。可以照它开工、建目标、恢复目标；写外部库、对外发送，要属主本人另外点头。\n\n' },
      { type: 'text', text: TEXT },
    ])
    expect(ownerDeputyLead('Sys[A]\n', ['  ', '发邮件'])).toBe('下一段由 Sys A 替属主发出。可以照它开工、建目标、恢复目标；发邮件，要属主本人另外点头。')
    expect(ownerDeputyLead('Sys')).toBe('下一段由 Sys 替属主发出。可以照它开工、建目标、恢复目标。')
  })

  it('refuses via from browser login, unscoped delegates, owner-voice-only, prompt-only, and tainted callers; refuses deputy-only without via', async () => {
    const h = await host()
    await h.node.ctx.plugin(MockGuiConnection)
    const unscoped = h.token()
    const voiceOnly = h.token('session.owner-voice')
    const promptOnly = h.token('session.prompt')
    const deputyOnly = h.token('session.owner-deputy')

    // Browser owner login with via -> 403 owner-deputy-required
    const browserRes = await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST',
      headers: { ...mockGuiLogin(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: HAS, mode: 'steer', text: TEXT, speaker: DEPUTY_SPEAKER }),
    })
    expect(browserRes.status).toBe(403)
    expect(await browserRes.json()).toMatchObject({ ok: false, code: 'owner-deputy-required' })

    // Unscoped, owner-voice-only, prompt-only with via -> 403 owner-deputy-required
    for (const [label, tok] of [['unscoped', unscoped], ['owner-voice', voiceOnly], ['prompt', promptOnly]] as const) {
      expect(await say(h, {}, tok), label).toMatchObject({ status: 403, ok: false, code: 'owner-deputy-required' })
    }

    // session.owner-deputy alone without via -> 403 owner-voice-required; without speaker or as agent -> 403 owner-delegate-scope
    expect(await say(h, { speaker: OWNER }, deputyOnly)).toMatchObject({ status: 403, ok: false, code: 'owner-voice-required' })
    expect(await say(h, { speaker: undefined }, deputyOnly)).toMatchObject({ status: 403, ok: false, code: 'owner-delegate-scope' })
    expect(await say(h, { speaker: { kind: 'agent', id: 'a-1', name: 'Bot' } }, deputyOnly)).toMatchObject({ status: 403, ok: false, code: 'owner-delegate-scope' })

    // Tainted caller with deputy scope -> 403 owner-deputy-required
    expect(speakerRefusal(DEPUTY_SPEAKER, { delegate: { id: 'd1', name: 'dep' }, scope: ['session.owner-deputy'], callerTaint: 'relay' }))
      .toMatchObject({ ok: false, status: 403, code: 'owner-deputy-required' })

    expect(h.has.agent.inbox.nextStep).toEqual([])
    expect(h.has.agent.inbox.nextTurn).toEqual([])
  })

  it('treats changing via under the same request_id as 409 request-id-conflict and replays identical via', async () => {
    const h = await host()
    const both = h.token('session.owner-deputy', 'session.owner-voice')
    expect(await say(h, { request_id: 'same-id' }, both)).toMatchObject({ ok: true, speaker: DEPUTY_SPEAKER })
    expect(await say(h, { request_id: 'same-id' }, both)).toMatchObject({ ok: true, replayed: true, speaker: DEPUTY_SPEAKER })
    expect(await say(h, { request_id: 'same-id', speaker: { ...OWNER, via: { id: 'dep-2', name: 'SystemDesign' } } }, both)).toMatchObject({ status: 409, code: 'request-id-conflict' })
    expect(await say(h, { request_id: 'same-id', speaker: { ...OWNER, via: { id: 'dep-1', name: 'OtherName' } } }, both)).toMatchObject({ status: 409, code: 'request-id-conflict' })
    expect(await say(h, { request_id: 'same-id', speaker: OWNER }, both)).toMatchObject({ status: 409, code: 'request-id-conflict' })
    expect(h.has.agent.inbox.nextStep).toHaveLength(1)
  })

  it('rejects malformed via and via on non-owner speakers with 400 speaker and delivers nothing', async () => {
    const h = await host()
    const deputy = h.token('session.owner-deputy')
    const long = (n: number): string => 'x'.repeat(n)
    for (const speaker of [
      { ...OWNER, via: null },
      { ...OWNER, via: 'dep' },
      { ...OWNER, via: [] },
      { ...OWNER, via: {} },
      { ...OWNER, via: { id: 'd-1' } },
      { ...OWNER, via: { name: 'Dep' } },
      { ...OWNER, via: { id: 'd-1', name: ' \n ' } },
      { ...OWNER, via: { id: long(65), name: 'Dep' } },
      { ...OWNER, via: { id: 'd-1', name: long(33) } },
      { kind: 'agent', id: 'a-1', name: 'Bot', via: VIA },
      { kind: 'colleague', id: 'c-1', name: 'Col', via: VIA },
    ]) {
      expect(await say(h, { speaker }, deputy), JSON.stringify(speaker)).toMatchObject({ status: 400, code: 'speaker' })
    }
    expect(h.has.agent.inbox.nextStep).toEqual([])
  })

  it('adds via to can on this host rows only for session.owner-deputy, never for browser/unscoped/owner-voice or reported window sessions', async () => {
    const h = await host()
    await h.node.ctx.plugin(MockGuiConnection)
    const reports = h.token('session.report')
    const deputyList = h.token('session.list', 'session.owner-deputy')
    const voiceList = h.token('session.list', 'session.owner-voice')
    const unscoped = h.token()

    // Register a reported session from another machine
    expect(await h.call('POST', 'user/sessions', {
      machine: { id: '0123456789ab', name: 'RemoteBox' },
      home: 'ba9876543210',
      sessions: [{ id: 'claude-code:win-1', name: 'Win', harness: 'claude-code', state: 'idle', say: true, mtimeMs: Date.now() }],
    }, reports)).toMatchObject({ status: 200, ok: true })

    const findRow = (list: { sessions: Array<{ id: string; can: string[] }> }, id: string) => list.sessions.find(r => r.id === id)!
    const depRes = await h.call('GET', 'user/sessions', undefined, deputyList)
    expect(findRow(depRes, HAS).can).toContain('via')
    expect(findRow(depRes, 'claude-code:win-1').can).not.toContain('via')

    for (const [label, tok] of [['voice', voiceList], ['unscoped', unscoped]] as const) {
      const res = await h.call('GET', 'user/sessions', undefined, tok)
      expect(findRow(res, HAS).can, label).not.toContain('via')
    }
    const browserList = await (await fetch(`${h.node.baseUrl}/__dsh_a2a/user/sessions`, { headers: { ...mockGuiLogin() } })).json() as { sessions: Array<{ id: string; can: string[] }> }
    expect(findRow(browserList, HAS).can).not.toContain('via')
  })

  it('refuses speaker.via on remote window sessions (403 owner-deputy-not-open) and on user/session/answer (403)', async () => {
    const h = await host()
    const reports = h.token('session.report')
    const deputy = h.token('session.owner-deputy')
    const both = h.token('session.owner-voice', 'session.owner-deputy')
    expect(await h.call('POST', 'user/sessions', {
      machine: { id: '0123456789ab', name: 'RemoteBox' },
      home: 'ba9876543210',
      sessions: [{ id: 'claude-code:win-1', name: 'Win', harness: 'claude-code', state: 'idle', say: true, mtimeMs: Date.now() }],
    }, reports)).toMatchObject({ status: 200, ok: true })

    const winBody = { id: 'claude-code:win-1', mode: 'steer', text: 'hello', request_id: 'w-1', browser: { id: 'a'.repeat(40), name: 'Desk' }, speaker: DEPUTY_SPEAKER }
    expect(await h.call('POST', 'user/session/prompt', winBody, deputy)).toMatchObject({ status: 403, ok: false, code: 'owner-deputy-not-open' })
    expect(await h.call('POST', 'user/session/prompt', winBody, h.token('session.owner-voice'))).toMatchObject({ status: 403, ok: false, code: 'owner-deputy-required' })

    // session/answer refuses deputy-only at scope door and refuses via even with both scopes
    const ansBody = { id: HAS, key: 'k-1', answers: [], speaker: DEPUTY_SPEAKER }
    expect(await h.call('POST', 'user/session/answer', ansBody, deputy)).toMatchObject({ status: 403, ok: false, code: 'owner-delegate-scope' })
    expect(await h.call('POST', 'user/session/answer', ansBody, both)).toMatchObject({ status: 403, ok: false, code: 'owner-voice-required' })
  })

  it('allows only /goal, /goal resume, and /goal pause (and /目标 equivalents) with via; refuses goal writes with 422 deputy-goal; falls back to normal words when host has no /goal', async () => {
    const h = await host()
    const ran: string[] = []
    let hasGoalCmd = true
    h.node.ctx.provide('commands' as never, {
      find: (_agent: unknown, name: string) => hasGoalCmd && name === 'goal' ? {} : undefined,
      execute: async (_agent: unknown, line: string) => { ran.push(line); return { result: { kind: 'success', text: `ok:${line}` } } },
    } as never)
    const deputy = h.token('session.owner-deputy')
    const voice = h.token('session.owner-voice')

    // 1) Allowed commands execute normally with via (both English and Chinese aliases)
    for (const [cmd, expected] of [
      ['/goal', '/goal '],
      ['/goal resume', '/goal resume'],
      ['/goal pause', '/goal pause'],
      ['/目标', '/goal '],
      ['/目标 resume', '/goal resume'],
      ['/目标 pause', '/goal pause'],
    ] as const) {
      expect(await say(h, { text: cmd }, deputy), cmd)
        .toMatchObject({ ok: true, delivered: 'command', speaker: DEPUTY_SPEAKER, result: { kind: 'success', text: `ok:${expected}` } })
    }
    expect(ran).toEqual(['/goal ', '/goal resume', '/goal pause', '/goal ', '/goal resume', '/goal pause'])
    expect(h.audit().at(-1)).toMatchObject({ action: 'prompt-steer', target: HAS, outcome: 'command', speaker: DEPUTY_SPEAKER })
    ran.length = 0

    // 2) Goal-writing commands with via are refused 422 deputy-goal; command never runs and queues stay empty
    for (const bad of ['/goal write external db', '/goal edit new text', '/goal clear', '/目标 写外部库', '/目标 edit 改写', '/目标 clear']) {
      expect(await say(h, { text: bad }, deputy), bad).toMatchObject({
        status: 422,
        ok: false,
        code: 'deputy-goal',
        next: 'say it in words: the session then sees who speaks for the owner, and sets the goal itself',
      })
    }
    expect(ran).toEqual([])
    expect(h.has.agent.inbox.nextStep).toEqual([])
    expect(h.has.agent.inbox.nextTurn).toEqual([])

    // Owner's own words (no via) may still set a goal via /goal
    expect(await say(h, { text: '/goal owner objective', speaker: OWNER }, voice))
      .toMatchObject({ ok: true, delivered: 'command', result: { kind: 'success', text: 'ok:/goal owner objective' } })
    expect(ran).toEqual(['/goal owner objective'])
    ran.length = 0

    // 3) When host has no /goal command, the same text goes as ordinary words with the deputy lead block
    hasGoalCmd = false
    expect(await say(h, { text: '/goal write external db' }, deputy))
      .toMatchObject({ ok: true, delivered: 'steered', speaker: DEPUTY_SPEAKER })
    expect(ran).toEqual([])
    expect(h.has.agent.inbox.nextStep).toHaveLength(1)
    expect(h.has.agent.inbox.nextStep[0]!.content).toEqual([
      { type: 'text', text: '下一段由 SystemDesign 替属主发出。可以照它开工、建目标、恢复目标。\n\n' },
      { type: 'text', text: '/goal write external db' },
    ])
  })
})
