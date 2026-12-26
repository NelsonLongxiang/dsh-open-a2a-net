// @vitest-environment node
/**
 * Answering a session's open `ask_user_question` via `POST /__dsh_a2a/user/session/answer`:
 * - `GET /__dsh_a2a/user/sessions` (`waiting[]`) exposes `key`, `questions`, and `until` (for `run_code` asks)
 *   only to callers with `session.read`, never for `approval/request` or `intent.kind === 'approval'`.
 * - Only the browser owner or a `session.owner-voice` delegate with `speaker.kind === 'owner'` may answer.
 * - Races cleanly against DSH's own UI, cancelling the downstream signal without unhandled rejections.
 */
import { getEventListeners } from 'node:events'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { isNeverGetRoute } from '../../src/superagent/host/assistant-api.ts'
import { isNeverWriteRoute } from '../../src/superagent/host/assistant-scope.ts'
import { MockGuiConnection, mockGuiLogin } from './harness.ts'
import { HAS, host } from './owner-sessions.ts'

const OWNER = { kind: 'owner', id: 'u-1', name: 'Morgan' }
const Q1 = [{ id: 'q1', question: 'Which environment?', header: 'Env', detail: 'Pick target', options: [{ label: 'Staging', description: 'Safe' }, { label: 'Prod' }] }]

function makePageTools() {
  let downstreamSignal: AbortSignal | undefined
  let resolvePage!: (value: unknown) => void
  class PageTools extends ToolRuntime {
    constructor(ctx: Context) {
      super(ctx)
      const on = ctx.on.bind(ctx) as unknown as (name: string, fn: (req: { signal?: AbortSignal }) => Promise<unknown>) => void
      for (const name of ['user-questions/request', 'approval/request']) {
        on(name, req => {
          downstreamSignal = req.signal
          return new Promise((resolve, reject) => {
            resolvePage = resolve
            req.signal?.addEventListener('abort', () => { reject(new Error('cancelled by gateway')) }, { once: true })
          })
        })
      }
    }
  }
  return { PageTools: PageTools as typeof ToolRuntime, signal: () => downstreamSignal, resolve: (v: unknown) => resolvePage(v) }
}

const askOn = (h: Awaited<ReturnType<typeof host>>, name: string, request: object): Promise<unknown> =>
  (h.node.ctx as unknown as { waterfall(...args: unknown[]): Promise<unknown> }).waterfall(
    name,
    { agent: h.has.agent, ...request },
    () => Promise.reject(new Error('nobody is there')),
  )

const rowOf = async (h: Awaited<ReturnType<typeof host>>, delegate?: string): Promise<Record<string, any>> =>
  (await h.call('GET', 'user/sessions', undefined, delegate)).sessions.find(({ id }: { id: string }) => id === HAS)

describe('POST /__dsh_a2a/user/session/answer', () => {
  it('exposes key, questions, and run_code until on list, answers in place, cancels DSH UI signal, replays request_id, and never logs content', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const page = makePageTools()
      const h = await host({ Tools: page.PageTools })
      const voice = h.token('session.owner-voice')
      const listOnly = h.token('session.list')
      h.node.ctx.provide('ptcRuntime' as never, { timeout: { defaultMs: 120_000, maxMs: 600_000 } } as never)
      h.has.agent.session.events.push(
        { type: 'turn/start', time: 1000 },
        { type: 'tool/call', time: 5000, data: { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ timeoutMs: 45_000 }) } },
        { type: 'tool/ptc-dispatch-start', time: 5100, data: { rootCallId: 'rc1', subCallId: 'sub1', name: 'ask_user_question' } },
      )

      const turn = new AbortController()
      const pending = askOn(h, 'user-questions/request', { signal: turn.signal, questions: Q1 })

      const row = await rowOf(h)
      expect(row).toMatchObject({ state: 'stopped', why: 'dialog' })
      expect(row.waiting).toHaveLength(1)
      const ask = row.waiting[0]
      expect(ask).toMatchObject({
        what: 'Which environment?',
        key: expect.stringMatching(/^[0-9a-f-]{36}$/),
        until: 50_000,
        questions: [{ id: 'q1', question: 'Which environment?', header: 'Env', detail: 'Pick target', options: [{ label: 'Staging', description: 'Safe' }, { label: 'Prod' }] }],
      })
      expect(await rowOf(h, listOnly)).not.toHaveProperty('waiting')

      const ans = await h.call('POST', 'user/session/answer', {
        id: HAS, key: ask.key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER, request_id: 'ans-1',
      }, voice)
      expect(ans).toMatchObject({ status: 200, ok: true, id: HAS, key: ask.key, taken: true, speaker: OWNER, request_id: 'ans-1' })
      expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['Staging'] }] })
      expect(page.signal()?.aborted).toBe(true)

      // Replay and conflict
      expect(await h.call('POST', 'user/session/answer', {
        id: HAS, key: ask.key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER, request_id: 'ans-1',
      }, voice)).toMatchObject({ status: 200, ok: true, id: HAS, key: ask.key, taken: true, replayed: true })
      expect(await h.call('POST', 'user/session/answer', {
        id: HAS, key: ask.key, answers: [{ id: 'q1', selected: ['Prod'] }], speaker: OWNER, request_id: 'ans-1',
      }, voice)).toMatchObject({ status: 409, code: 'request-id-conflict' })

      // Audit logs who/target/key/count, never question or answer text
      expect(h.audit().find(line => line.action === 'answer' && line.outcome === 'taken')).toMatchObject({ target: HAS, key: ask.key, count: 1, speaker: OWNER, request_id: 'ans-1' })
      expect(JSON.stringify(h.audit())).not.toContain('Which environment')
      expect(JSON.stringify(h.audit())).not.toContain('Staging')

      await new Promise(resolve => setTimeout(resolve, 15))
      expect(unhandled).toEqual([])
      expect(getEventListeners(turn.signal, 'abort')).toEqual([])
      expect((await rowOf(h)).waiting).toBeUndefined()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('races two concurrent pages so strictly one succeeds and the other gets 409 gone, and refuses late/expired/stale keys', async () => {
    const page = makePageTools()
    const h = await host({ Tools: page.PageTools })
    const voice = h.token('session.owner-voice')

    // Two concurrent pages answering
    const pConc = askOn(h, 'user-questions/request', { questions: Q1 })
    const kConc = (await rowOf(h)).waiting[0].key as string
    const [a, b] = await Promise.all([
      h.call('POST', 'user/session/answer', { id: HAS, key: kConc, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER, request_id: 'tab-a' }, voice),
      h.call('POST', 'user/session/answer', { id: HAS, key: kConc, answers: [{ id: 'q1', selected: ['Prod'] }], speaker: OWNER, request_id: 'tab-b' }, voice),
    ])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409])
    expect(a.status === 409 ? a : b).toMatchObject({ ok: false, code: 'gone', next: expect.stringContaining('GET /__dsh_a2a/user/sessions') })
    expect(await pConc).toEqual({ answers: [{ id: 'q1', selected: [a.status === 200 ? 'Staging' : 'Prod'] }] })

    // DSH UI wins first -> web gets 409 gone
    const pUi = askOn(h, 'user-questions/request', { questions: Q1 })
    const kUi = (await rowOf(h)).waiting[0].key as string
    page.resolve({ answers: [{ id: 'q1', selected: ['Prod'] }] })
    expect(await pUi).toEqual({ answers: [{ id: 'q1', selected: ['Prod'] }] })
    expect(await h.call('POST', 'user/session/answer', { id: HAS, key: kUi, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER }, voice)).toMatchObject({ status: 409, code: 'gone' })

    // Expired/aborted -> late answer gets 409 gone
    const exp = new AbortController()
    const pExp = askOn(h, 'user-questions/request', { signal: exp.signal, questions: Q1 })
    const kExp = (await rowOf(h)).waiting[0].key as string
    exp.abort(Object.assign(new Error('timed out'), { code: 'ASK_TIMED_OUT' }))
    await expect(pExp).rejects.toThrow()
    expect(await h.call('POST', 'user/session/answer', { id: HAS, key: kExp, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER }, voice)).toMatchObject({ status: 409, code: 'gone' })

    // Two consecutive asks -> old key cannot answer Q2
    const p2 = askOn(h, 'user-questions/request', { questions: [{ id: 'q2', question: 'Second?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] })
    const k2 = (await rowOf(h)).waiting[0].key as string
    expect(await h.call('POST', 'user/session/answer', { id: HAS, key: kConc, answers: [{ id: 'q2', selected: ['Alpha'] }], speaker: OWNER }, voice)).toMatchObject({ status: 409, code: 'gone' })
    expect(await h.call('POST', 'user/session/answer', { id: HAS, key: k2, answers: [{ id: 'q2', selected: ['Beta'] }], speaker: OWNER }, voice)).toMatchObject({ status: 200, ok: true, key: k2, taken: true })
    expect(await p2).toEqual({ answers: [{ id: 'q2', selected: ['Beta'] }] })
  })

  it('enforces owner-voice auth strictly, excludes approval asks, validates answers, and never delivers on audit failure', async () => {
    const page = makePageTools()
    const h = await host({ Tools: page.PageTools })
    await h.node.ctx.plugin(MockGuiConnection)
    const voice = h.token('session.owner-voice')
    const pending = askOn(h, 'user-questions/request', { questions: Q1 })
    const key = (await rowOf(h)).waiting[0].key as string

    for (const badToken of [h.token(), h.token('session.prompt')]) {
      expect(await h.call('POST', 'user/session/answer', { id: HAS, key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER }, badToken)).toMatchObject({ status: 403, code: 'owner-voice-required', next: expect.stringContaining('only the owner answers') })
    }
    expect(await h.call('POST', 'user/session/answer', { id: HAS, key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER }, h.token('session.read'))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    for (const speaker of [undefined, { kind: 'agent' }, { kind: 'colleague', id: 'c-1', name: 'Robin' }]) {
      expect(await h.call('POST', 'user/session/answer', { id: HAS, key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker }, voice)).toMatchObject({ status: 403, code: 'owner-voice-required', next: expect.stringContaining('only the owner answers') })
    }
    const browserCall = async (body: object) => {
      const res = await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/answer`, {
        method: 'POST', headers: { ...mockGuiLogin(), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      return { status: res.status, ...await res.json() as object }
    }
    expect(await browserCall({ id: HAS, key, answers: [{ id: 'q1', selected: ['Staging'] }] })).toMatchObject({ status: 403, code: 'owner-voice-required' })

    expect(isNeverWriteRoute('/__dsh_a2a/user/session/answer')).toBe(true)
    expect(isNeverGetRoute('/__dsh_a2a/user/session/answer')).toBe(true)

    for (const answers of [[], [{ id: 'q1', selected: ['Wrong'] }], [{ id: 'q1', selected: ['Staging'], custom: 'extra' }], [{ id: 'q1', selected: ['Staging'] }, { id: 'q2', selected: [] }]]) {
      expect(await h.call('POST', 'user/session/answer', { id: HAS, key, answers, speaker: OWNER }, voice)).toMatchObject({ status: 400, code: 'answers' })
    }

    // approval/request and approval-intent user-questions/request never get a key
    const appStop = new AbortController()
    const hold = (): Promise<unknown> => new Promise((_res, rej) => { appStop.signal.addEventListener('abort', () => rej(new Error('stopped')), { once: true }) })
    ;(h.node.ctx as unknown as { waterfall(...args: unknown[]): Promise<unknown> }).waterfall(
      'approval/request', { agent: h.has.agent, toolName: 'bash', callId: 'c-bash', reason: 'net', signal: appStop.signal }, hold,
    ).catch(() => {})
    ;(h.node.ctx as unknown as { waterfall(...args: unknown[]): Promise<unknown> }).waterfall(
      'user-questions/request', { agent: h.has.agent, signal: appStop.signal, questions: [{ id: 'ap1', question: 'Allow?', detail: 'ls', options: [{ label: 'Allow' }], intent: { kind: 'approval', callId: 'c-app-intent' } }] }, hold,
    ).catch(() => {})
    const waitingNow = (await rowOf(h)).waiting as Array<Record<string, unknown>>
    for (const call of ['c-bash', 'c-app-intent']) {
      const found = waitingNow.find(w => w.call === call)
      expect(found, call).toBeDefined()
      expect(found, call).not.toHaveProperty('key')
    }
    appStop.abort()

    // Audit failure -> 503 audit, question stays open
    const auditPath = join(h.home, 'a2a', 'owner-delegates-audit.jsonl')
    chmodSync(auditPath, 0o444)
    try {
      expect(await browserCall({ id: HAS, key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER })).toMatchObject({ status: 503, code: 'audit' })
    } finally {
      chmodSync(auditPath, 0o600)
    }
    expect((await rowOf(h)).waiting[0].key).toBe(key)

    expect(await browserCall({ id: HAS, key, answers: [{ id: 'q1', selected: ['Staging'] }], speaker: OWNER })).toMatchObject({ status: 200, ok: true, key, taken: true })
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['Staging'] }] })
  })
})

describe('unanswered marker on GET /__dsh_a2a/user/sessions (02-unanswered)', () => {
  it('surfaces unanswered on sleeping/restarted sessions, strips it without session.read, and clears when a person speaks', async () => {
    const { appendFileSync, utimesSync, writeFileSync } = await import('node:fs')
    const { asleep } = await import('./owner-sessions.ts')
    const h = await asleep({})
    const logPath = join(h.home, 'sessions', 'x', HAS, 'session.jsonl')
    const rows = [
      { type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } } },
      { type: 'turn/start', seq: 2, time: 1010, data: {} },
      { type: 'tool/ptc-dispatch', seq: 3, time: 1030, data: { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'rc1:ptc:1', name: 'ask_user_question', arguments: { questions: [{ id: 'q1', question: 'Confirm release?' }] }, isError: true, error: { name: 'UserQuestionError', code: 'ASK_ABORTED' }, content: [{ type: 'text', text: 'Error: ask_user_question was aborted before the user answered' }] } },
      { type: 'assistant/message', seq: 4, time: 1040, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Proceeded without answer' }] } } },
      { type: 'turn/end', seq: 5, time: 1050, data: { reason: { kind: 'completed' } } },
    ]
    writeFileSync(logPath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`)

    expect(await h.row()).toMatchObject({ live: false, unanswered: { what: 'Confirm release?', at: 1030 } })
    const hidden = (await h.call('GET', 'user/sessions', undefined, h.token('session.list'))).sessions.find(({ id }: { id: string }) => id === HAS)
    expect(hidden).not.toHaveProperty('unanswered')

    appendFileSync(logPath, `${JSON.stringify({ type: 'user/message', seq: 6, time: 2000, data: { content: [{ type: 'text', text: 'thanks' }], source: { kind: 'user' } } })}\n`)
    const future = new Date(Date.now() + 2000)
    utimesSync(logPath, future, future)
    expect(await h.row()).not.toHaveProperty('unanswered')
  })
})
