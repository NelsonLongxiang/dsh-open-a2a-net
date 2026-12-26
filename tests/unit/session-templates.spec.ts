/** Which prompt templates a session can use, and what does not leave the host with them. */
import { describe, expect, it } from 'vitest'
import { sessionTemplates, templatesOf } from '../../src/session-templates.ts'

const ID = 'session-aaaaaaaa11112222', OTHER = 'session-bbbbbbbb33334444'
/** A row as the plugin hands it to its own panel. */
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 't1', name: '开工', content: '先读状态，再动手。', scope: 'global', session_id: null, description: null, position: 0, category: null, inject_enabled: false, inject_every: null,
  mode: 'inject', version: null, created_at: '2026-12-01T08:00:00', updated_at: '2026-12-01T08:00:00', ...over,
})
const shown = (text: string): unknown => { const { templates: [one] } = templatesOf([row({ content: text })], ID); return [one!.text, one!.redacted] }

describe('the prompt templates of a session', () => {
  it('are those for every session and its own, in the order the plugin gives, with what a page shows of them', () => {
    const rows = [row({ id: 'own', name: '收尾', content: '一\n  二 {{date}}', scope: 'session', session_id: ID, category: '体会' }), row({ id: 'far', scope: 'session', session_id: OTHER }), null, 'odd', row({ id: 7 }), row({ name: undefined }), row({ content: null }), row()]
    expect(templatesOf(rows, ID)).toStrictEqual({ templates: [
      { id: 'own', title: '收尾', scope: 'session', category: '体会', text: '一\n  二 {{date}}' },
      { id: 't1', title: '开工', scope: 'global', text: '先读状态，再动手。' },
    ] })
  })

  const HIDDEN = '〔已遮住〕'
  it.each([
    ['登录用 dshod_abcDEF012345678 就行', `登录用 ${HIDDEN} 就行`],
    ['git: ghp_0123456789abcdefABCD', `git: ${HIDDEN}`],
    ['STRIPE=sk_live_abcDEFghiJKLmno', `STRIPE=${HIDDEN}`],
    ['用 ASIAABCDEFGHIJKLMNOP 这一把', `用 ${HIDDEN} 这一把`],
    [`npm_${'aB'.repeat(18)}`, HIDDEN],
    [`hf_${'aB'.repeat(17)}`, HIDDEN],
    ['curl -H "Authorization: Bearer abc.def-12345"', `curl -H "Authorization: Bearer ${HIDDEN}"`],
    ['连 postgres://app:hunter2@10.20.30.10/db', `连 postgres://app:${HIDDEN}@10.20.30.10/db`],
    ['密码：abc12345，别外传', `密码：${HIDDEN}，别外传`],
    ['口令是 246810', `口令是 ${HIDDEN}`],
    ['{"password": "p@ss-w0rd"}', `{"password": "${HIDDEN}"}`],
    ['SECRET_KEY=abc123def', `SECRET_KEY=${HIDDEN}`],
    ['client_secret = x9!kk22', `client_secret = ${HIDDEN}`],
    ['API key: 0a1b2c3d', `API key: ${HIDDEN}`],
    ['token: 0a1b2c3d4e5f', `token: ${HIDDEN}`],
    ['cookie: sid=0a1b2c3d; theme=dark', `cookie: ${HIDDEN}; theme=dark`],
    ['前\n-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----\n后', `前\n${HIDDEN}\n后`],
    ['-----BEGIN PRIVATE KEY-----\nMIIB and nothing after', HIDDEN],
  ])('do not carry a secret out of the host: %s', (text, instead) => {
    expect(shown(text)).toStrictEqual([instead, true])
  })
  it('do not carry one out in a title either', () => {
    expect(templatesOf([row({ name: '密码：abc12345' })], ID).templates).toStrictEqual([{ id: 't1', title: `密码：${HIDDEN}`, scope: 'global', text: '先读状态，再动手。', redacted: true }])
  })

  it.each([
    '密码是由属主给的，第 3 条写了怎么要', '密钥：见附件 2', '不要把 token、口令写进日志', 'token：1200000 以内', 'tokens_per_min_2000', 'password=$PASSWORD1', 'Authorization: Bearer <token1>',
    'ASIAPACIFICREGIONCUSTOMERS', 'password: required', '走 Bearer authentication', 'api_key: ${KEY_1}', '打开 http://127.0.0.1:3080/a@b', 'http://127.0.0.1:3080?mail=ops@example.com', 'http://127.0.0.1:3080#to=ops@example.com', 'npm_config_verify_deps_before_run', 'ASIA-PACIFIC-REGION-2026', 'task-force-coordination-2026', 'basic 2026 plan', 'the secretary: room 1234567',
  ])('are whole when they only speak of such things: %s', text => {
    expect(shown(text)).toStrictEqual([text, undefined])
  })

  it('are cut when they are long, and what the cut left open is not shown either', () => {
    expect(templatesOf([row({ content: 'x'.repeat(20_000) })], ID).templates[0]).toStrictEqual({ id: 't1', title: '开工', scope: 'global', text: 'x'.repeat(20_000) })
    expect(templatesOf([row({ content: 'x'.repeat(20_001) })], ID).templates[0]).toStrictEqual({ id: 't1', title: '开工', scope: 'global', text: `${'x'.repeat(20_000)}…`, cut: true })
    const key = `${'x'.repeat(19_950)}\n-----BEGIN PRIVATE KEY-----\n${'M'.repeat(200)}\n-----END PRIVATE KEY-----`
    expect(templatesOf([row({ content: key })], ID).templates[0]).toStrictEqual({ id: 't1', title: '开工', scope: 'global', text: `${'x'.repeat(19_950)}\n${HIDDEN}`, redacted: true, cut: true })
  })

  it('go out up to half a million characters, and the list says when there are more', () => {
    const many = (count: number, each: number) => { const { templates, ...rest } = templatesOf(Array.from({ length: count }, (_, n) => row({ id: String(n), name: '名', content: 'x'.repeat(each) })), ID); return [templates.length, rest] }
    expect(many(25, 19_999)).toStrictEqual([25, {}]); expect(many(26, 19_999)).toStrictEqual([25, { cut: true }]); expect(many(25, 20_000)).toStrictEqual([24, { cut: true }])
  })
})

describe('asking the plugin for them', () => {
  const ask = (answer: () => Response | Promise<Response>) => { const asked: string[] = []; return sessionTemplates(async path => { asked.push(path); return answer() }, ID).then(out => ({ ...out, asked })) }
  it('hands on what it gives', async () => {
    expect(await ask(() => Response.json({ items: [row()] }))).toStrictEqual({ status: 200, response: { ok: true, id: ID, templates: [{ id: 't1', title: '开工', scope: 'global', text: '先读状态，再动手。' }] }, asked: ['/plugins/dsh-prompt-templates/templates'] })
    expect((await ask(() => Response.json({ items: [] }))).response).toStrictEqual({ ok: true, id: ID, templates: [] })
  })
  it('says when the host has none, and when it did not get them', async () => {
    expect(await ask(() => new Response(null, { status: 404 }))).toMatchObject({ status: 501, response: { ok: false, code: 'no-template-plugin' } })
    for (const answer of [() => new Response('unauthorized', { status: 401 }), () => Response.json({ error: { code: 'store-error' } }, { status: 500 }), () => Response.json(null), () => Response.json({ items: {} }), () => Promise.reject(new TypeError('fetch failed'))])
      expect(await ask(answer)).toMatchObject({ status: 500, response: { ok: false, code: 'unreadable', next: expect.stringContaining('its panel for prompt templates opens') } })
  })
})
