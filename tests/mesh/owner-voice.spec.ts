// @vitest-environment node
/** What the owner types on a page of another program reaches a session as their own words: from whoever may bring them, and from nobody else. */
import { describe, expect, it } from 'vitest'
import { MockGuiConnection, mockGuiLogin } from './harness.ts'
import { HAS, host } from './owner-sessions.ts'

type Host = Awaited<ReturnType<typeof host>>
const OWNER = { kind: 'owner', id: 'u-1', name: 'Morgan' }, TEXT = ' go on\n  with the second list '
const say = (h: Host, more: object = {}, delegate?: string) => h.call('POST', 'user/session/prompt', { id: HAS, mode: 'steer', text: TEXT, speaker: OWNER, ...more }, delegate)
const idOf = (token: string): string => token.slice(token.indexOf('-') + 1)

describe('the owner\'s own words', () => {
  it.each([['steer', 'nextStep', 'steered'], ['queue', 'nextTurn', 'queued'], ['trigger', 'nextStep', 'steered']] as const)('go in as DSH puts in what a person types there, with who spoke beside them (%s)', async (mode, queue, delivered) => {
    const h = await host(), voice = h.token('session.owner-voice')
    if (mode === 'trigger') h.has.agent.status = 'idle'
    expect(await say(h, { mode, time_zone: 'asia/shanghai', request_id: 'r-1' }, voice)).toMatchObject({ ok: true, id: HAS, mode, delivered, speaker: OWNER })
    expect(h.has.agent.inbox[queue]).toStrictEqual([{
      id: expect.stringMatching(/^a2a-owner-voice-/), role: 'user', content: [{ type: 'text', text: TEXT }],
      source: { kind: 'user', clientTimeZone: 'Asia/Shanghai', speaker: OWNER, delegateName: idOf(voice), delegateId: idOf(voice), requestId: 'r-1' },
    }])
    expect(h.has.heard()).toHaveLength(1)
    expect(h.audit().at(-1)).toMatchObject({ id: idOf(voice), action: `prompt-${mode}`, target: HAS, phase: 'accepted', outcome: delivered, speaker: OWNER }); expect(JSON.stringify(h.audit())).not.toContain('second list')
    expect((await h.queue()).items).toMatchObject([{ text: TEXT, source: { kind: 'user', speaker: OWNER, request_id: 'r-1' } }])
  })

  it('come from the owner signed in to this host too, when the request says that they are theirs', async () => {
    const h = await host(), speak = async (more: object): Promise<unknown> => (await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/prompt`, {
      method: 'POST', headers: { ...mockGuiLogin(), 'Content-Type': 'application/json' }, body: JSON.stringify({ id: HAS, mode: 'queue', text: TEXT, ...more }),
    })).json()
    await h.node.ctx.plugin(MockGuiConnection)
    expect(await speak({ speaker: OWNER })).toMatchObject({ ok: true, speaker: OWNER }); expect(await speak({})).toMatchObject({ ok: true })
    expect(h.has.agent.inbox.nextTurn.map(({ source, content }) => [source, content[0]!.text])).toStrictEqual([
      [{ kind: 'user', speaker: OWNER, delegateName: 'browser-owner' }, TEXT],
      [{ kind: 'a2a-owner-proxy', delegateName: 'browser-owner', mode: 'queue' }, `[来源：属主浏览器登录 · browser-owner · queue]\n${TEXT}`],
    ])
  })

  it('come from nobody else, and are not delivered as an agent\'s instead', async () => {
    const h = await host(), voice = h.token('session.owner-voice')
    // A delegate without a scope has all the owner's rights but this one.
    for (const other of [h.token(), h.token('session.prompt')]) expect(await say(h, {}, other)).toMatchObject({ status: 403, ok: false, code: 'owner-voice-required', next: expect.stringMatching(/^leave speaker out unless the owner typed/) })
    expect(await say(h, {}, h.token('session.read'))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    // And one that may bring the owner's words brings nobody else's.
    for (const speaker of [undefined, { kind: 'agent' }]) expect(await say(h, { speaker }, voice)).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    expect(h.audit().filter(line => line.action === 'prompt-steer').map(line => [line.outcome, line.code])).toEqual([...['owner-voice-required', 'owner-voice-required', 'owner-delegate-scope', 'owner-delegate-scope'].map(code => ['refused', code])])
    // The right is taken back alone.
    expect(await h.call('POST', 'owner-delegates', { action: 'revoke', id: idOf(voice) })).toMatchObject({ status: 200, ok: true })
    expect(await say(h, {}, voice)).toMatchObject({ status: 403, code: 'owner-delegate' }); expect(await say(h, { speaker: undefined, text: 'as before' })).toMatchObject({ ok: true })
    expect(h.has.heard()).toEqual([expect.stringMatching(/\nas before$/)])
  })

  it('are delivered once however often they are sent; another speaker or place under their number is refused', async () => {
    const h = await host(), both = h.token('session.prompt', 'session.owner-voice'), once = { request_id: 'press-1', time_zone: 'Asia/Shanghai' }
    expect((await say(h, once, both)).replayed).toBeUndefined(); expect(await say(h, once, both)).toMatchObject({ ok: true, replayed: true, speaker: OWNER })
    for (const other of [{ speaker: undefined }, { speaker: { ...OWNER, name: 'Robin' } }, { time_zone: 'Europe/Berlin' }, { time_zone: undefined }]) {
      expect(await say(h, { ...once, ...other }, both), JSON.stringify(other)).toMatchObject({ status: 409, code: 'request-id-conflict' })
    }
    expect(h.has.heard()).toEqual([TEXT])
  })

  describe('that begin with /goal', () => {
    const DONE = { kind: 'success', text: 'Goal resumed' }
    /** A host with its goal command: what it was given, and what it says. */
    const withGoals = async (says: () => Promise<unknown> = () => Promise.resolve({ result: DONE })) => {
      const h = await host(), ran: unknown[] = [], commands = { says, has: true }
      h.node.ctx.provide('commands' as never, {
        find: (agent: unknown, name: string) => commands.has && agent === h.has.agent && name === 'goal' ? {} : undefined,
        execute: (agent: unknown, line: string, attachments: unknown, signal: AbortSignal) => { ran.push([agent === h.has.agent, line, attachments, signal.aborted]); return commands.says() },
      } as never)
      return { h, ran, commands, voice: h.token('session.owner-voice') }
    }

    it('are done by the host itself, at work or not, and its answer comes back', async () => {
      const { h, ran, voice } = await withGoals(), once = { mode: 'trigger', text: ' /goal   resume ', request_id: 'press-2' }
      expect(await say(h, once, voice)).toMatchObject({ ok: true, delivered: 'command', result: DONE, speaker: OWNER })
      expect(ran).toStrictEqual([[true, '/goal resume', [], false]])
      expect(h.audit().at(-1)).toMatchObject({ action: 'prompt-trigger', target: HAS, phase: 'accepted', outcome: 'command', speaker: OWNER, request_id: 'press-2' })
      expect(await say(h, once, voice)).toMatchObject({ ok: true, delivered: 'command', result: DONE, replayed: true }); expect(ran).toHaveLength(1)
      for (const [text, line] of [['/goal', '/goal '], ['/目标　pause', '/goal pause'], ['/goal edit count\n the boxes', '/goal edit count\n the boxes']]) { expect(await say(h, { text }, voice)).toMatchObject({ delivered: 'command' }); expect((ran.at(-1) as unknown[])[1]).toBe(line) }
      expect(h.has.heard()).toEqual([])
    })

    it('are words like any others from an agent, with anything else in front, or where the host has no such command', async () => {
      const { h, ran, voice, commands } = await withGoals(), others = ['/goals resume', '/goal-resume', 'now /goal resume', '/permission danger-full-access', '/compact']
      expect(await say(h, { speaker: undefined, text: '/goal resume' }, h.token('session.prompt'))).toMatchObject({ ok: true, delivered: 'steered' })
      for (const text of others) expect(await say(h, { text }, voice), text).toMatchObject({ ok: true, delivered: 'steered' })
      expect(ran).toEqual([]); expect(h.has.heard()).toEqual([expect.stringMatching(/\n\/goal resume$/), ...others])
      commands.has = false; expect(await say(h, { text: '/goal resume' }, voice)).toMatchObject({ ok: true, delivered: 'steered' }); expect(ran).toEqual([])
      const plain = await host(); expect(await say(plain, { text: '/goal resume' }, plain.token('session.owner-voice'))).toMatchObject({ ok: true, delivered: 'steered' })
    })

    it('can be sent again under the same number when the host failed at them, and say so when it has lost the command', async () => {
      const { h, ran, voice, commands } = await withGoals(() => Promise.reject(new Error('its state is broken'))), again = { text: '/goal resume', request_id: 'press-3' }
      expect(await say(h, again, voice)).toMatchObject({ status: 500, ok: false, code: 'deliver-failed', error: 'delivery failed: its state is broken' })
      expect(h.audit().at(-1)).toMatchObject({ action: 'prompt-steer', phase: 'delivery-failed', code: 'deliver-failed' })
      commands.says = () => Promise.resolve({ result: { kind: 'error', text: 'No goal is currently set' } })
      const answer = await say(h, again, voice); expect(answer).toMatchObject({ ok: true, result: { kind: 'error', text: 'No goal is currently set' } }); expect(answer.replayed).toBeUndefined(); expect(ran).toHaveLength(2)
      commands.says = () => Promise.resolve(undefined); expect(await say(h, { text: '/goal' }, voice)).toMatchObject({ ok: true, result: { kind: 'error', text: expect.stringContaining('/goal') } })
    })
  })
})

it('keeps what an agent says an agent\'s, and says which one spoke', async () => {
  const h = await host(), agent = { kind: 'agent', id: 'a-1', name: 'helper' }, prompts = h.token('session.prompt')
  expect(await say(h, { speaker: agent, mode: 'queue', time_zone: 'Asia/Shanghai' }, prompts)).toMatchObject({ ok: true, speaker: agent })
  expect(h.has.agent.inbox.nextTurn).toStrictEqual([{
    id: expect.stringMatching(/^a2a-owner-proxy-/), role: 'user', content: [{ type: 'text', text: `[来源：属主授权的运维 CLI · ${idOf(prompts)} · queue]\n${TEXT}` }],
    source: { kind: 'a2a-owner-proxy', delegateName: idOf(prompts), delegateId: idOf(prompts), mode: 'queue', speaker: agent },
  }])
  expect((await h.queue()).items).toMatchObject([{ source: { kind: 'a2a-owner-proxy', speaker: agent } }])
  expect(await say(h, { speaker: { kind: 'agent' } }, prompts)).toMatchObject({ ok: true, speaker: { kind: 'agent' } }); expect(await say(h, { speaker: undefined }, prompts)).not.toHaveProperty('speaker')
})

it('knows a colleague\'s words for what they are and does not take them yet, whoever brings them', async () => {
  const h = await host(), speaker = { kind: 'colleague', id: 'u-2', name: 'Robin' }
  for (const scope of [[], ['session.prompt'], ['session.owner-voice']] as const) expect(await say(h, { speaker }, h.token(...scope))).toMatchObject({ status: 403, code: 'speaker-not-open' })
  expect(h.has.heard()).toEqual([])
})

it('has no speaker in words armed for later: they are said by whoever armed them', async () => {
  const h = await host(), arm = (more: object = {}) => h.call('POST', 'user/session/release', { action: 'arm', id: HAS, text: TEXT, then: 'queue', when: 'idle:10', ...more })
  for (const speaker of [OWNER, { kind: 'agent' }]) expect(await arm({ speaker })).toMatchObject({ status: 400, ok: false, code: 'speaker', next: expect.stringMatching(/^leave speaker out;/) })
  expect(await h.call('GET', 'user/session/releases')).toMatchObject({ ok: true, releases: [] })
  expect(await arm()).toMatchObject({ ok: true, id: HAS, state: 'armed' })
})

it('refuses a speaker or a time zone it cannot read, and delivers nothing', async () => {
  const h = await host(), voice = h.token('session.owner-voice'), long = (length: number): string => 'x'.repeat(length)
  for (const speaker of [null, 'owner', [], {}, { ...OWNER, kind: 'boss' }, { kind: 'owner' }, { kind: 'owner', id: 'u-1' }, { ...OWNER, name: ' \n' }, { ...OWNER, id: 1 }, { ...OWNER, id: long(65) }, { ...OWNER, name: long(33) }, { kind: 'agent', name: 'helper' }]) {
    expect(await say(h, { speaker }, voice), JSON.stringify(speaker)).toMatchObject({ status: 400, code: 'speaker' })
  }
  for (const time_zone of [null, '', 'here', '+08:00', 'Asia/Nowhere', ['UTC'], 8]) expect(await say(h, { time_zone }, voice), JSON.stringify(time_zone)).toMatchObject({ status: 400, code: 'time-zone' })
  expect(h.has.heard()).toEqual([])
  expect(await say(h, { speaker: { ...OWNER, id: long(64), name: long(32) }, time_zone: 'GMT' }, voice)).toMatchObject({ ok: true })
  expect(h.has.agent.inbox.nextStep[0]!.source).toMatchObject({ clientTimeZone: 'UTC', speaker: { id: long(64), name: long(32) } })
})
