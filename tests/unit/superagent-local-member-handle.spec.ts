// @vitest-environment node
/** #921: local handles are aliases only inside the host's existing dispatch pool. */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem, splitRequest } from '../../src/superagent/host/tools.ts'
import { shortSessionId as id8 } from '../../src/session-short-id.ts'

const R = 'session-00000000-0000-4000-8000-000000000000'
const A = 'session-aaaa1111-0000-4000-8000-000000000001'
const B = 'session-bbbb2222-0000-4000-8000-000000000002'
const TWIN = 'session-aaaa1111-0000-4000-8000-000000000003'
const OUT = 'session-cccc3333-0000-4000-8000-000000000004'
const IMP = 'import-5630a8ab-0000-4000-8000-000000000005'
const ASKED = 'Please split this into two independent parts'
async function team(options: { members?: string[]; names?: Record<string, string>; zone?: string; formatter?: boolean; remote?: boolean; observer?: boolean } = {}) {
  const members = options.members ?? [A, B], names = { [A]: 'Developer', [B]: 'Reviewer', ...options.names }
  const remote = options.remote ? [{ ref: 'dsh/cccc3333@12345678', key: 'MCowBQYDK2VwAyEA' + 'B'.repeat(44), url: 'http://127.0.0.1:9' }] : []
  const h = new SuperagentHost({
    home: mkdtempSync(join(tmpdir(), 'sa-handle-')), logger: { info() {}, warn() {} },
    canvasTeam: () => ({ local: [R, ...members], remote }),
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true,
    memberTurn: () => ({ quiet: true, text: '' }), bootSettled: () => true,
    sessionName: (id: string) => names[id] ?? id,
    ...(options.formatter === false ? {} : { handleOf: (id: string) => (options.zone ?? 'lab') + '/' + id8(id) }),
    // Global discovery can see this stranger; a local member selector must never consult it.
    localSessionOf: (handle: string) => [...members, OUT].find(id => (options.zone ?? 'lab') + '/' + id8(id) === handle.toLowerCase()),
    presetOf: (id: string) => options.observer && id === OUT ? 'superagent-observer' : undefined,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: R, profiles: Object.fromEntries(members.map(id => [id, { role: 'worker' }])) }, () => true)).toMatchObject({ ok: true })
  return h
}
const ask = (h: SuperagentHost, text = 'A bounded task') => { const t = h.request(text) as { triggerId: string }; h.pass(); return t.triggerId }
const accept = (h: SuperagentHost, member: string) => routeItem(h, { trigger_id: ask(h), kind: 'accept', title: 'Task', scope: 'bounded', reason: 'explicit', member })

describe('#921 local member handle dispatch', () => {
  it('accept and assign canonical local handles to the same full member ids', async () => {
    const h = await team()
    try {
      const result = accept(h, 'lab/aaaa1111')
      expect(result).toMatchObject({ ok: true, decision: 'accept' })
      const ticket = result.ticket_id as string
      expect(h.executor.memberOfTicket(ticket)?.member).toBe(A)
      expect(h.assignTicket(ticket, 'lab/bbbb2222')).toMatchObject({ ok: true })
      expect(h.executor.memberOfTicket(ticket)?.member).toBe(B)
    } finally { await h.stop() }
  })

  it('split resolves both handles and leaves the profiled coordinating parent held', async () => {
    const h = await team()
    try {
      const result = splitRequest(h, { trigger_id: ask(h, ASKED), title: 'Both', scope: 'bounded', reason: 'requested', asked: ASKED,
        parts: [{ title: 'First', scope: 'one', member: 'lab/aaaa1111' }, { title: 'Second', scope: 'two', member: 'lab/bbbb2222' }] })
      expect(result).toMatchObject({ ok: true })
      const children = result.parts as string[]
      expect(children).toHaveLength(2)
      expect(children.map(id => h.executor.memberOfTicket(id)?.member).sort()).toEqual([A, B].sort())
      expect(h.executor.list().some(row => row.ticketId === result.ticket_id)).toBe(false)
    } finally { await h.stop() }
  })

  it('uses the configured local zone and retains id, bare id8 and shown-name inputs', async () => {
    const h = await team({ zone: 'custom-zone' })
    try {
      expect(h.resolveMember(' CUSTOM-ZONE/AAAA1111 ')).toBe(A)
      expect(h.resolveMember('lab/aaaa1111')).toBeUndefined()
      for (const input of [A, A.slice('session-'.length), 'aaaa1111', 'Developer']) expect(h.resolveMember(input)).toBe(A)
    } finally { await h.stop() }
  })

  it('refuses strangers, foreign zones, malformed handles and global-discovery results', async () => {
    const h = await team()
    try {
      for (const input of ['other/aaaa1111', 'lab/cccc3333', 'lab/aaaa111', 'lab/aaaa11111', 'lab/aaaa1111/extra', 'lab/aaaa1111@wrong']) {
        expect(h.resolveMember(input), input).toBeUndefined()
      }
      expect(accept(h, 'lab/cccc3333')).toMatchObject({ ok: false, code: 'member' })
      expect(h.store.tickets.list()).toHaveLength(0)
    } finally { await h.stop() }
  })

  it('refuses empty, whitespace, empty or non-hex id8 and a reserved dsh/ prefix for a local member', async () => {
    const h = await team()
    try {
      for (const input of ['', '   ', 'lab/', 'lab/zzzzzzzz', 'dsh/aaaa1111', '/aaaa1111']) expect(h.resolveMember(input), JSON.stringify(input)).toBeUndefined()
      expect(h.memberListLine()).toContain('[lab/aaaa1111]')
    } finally { await h.stop() }
  })

  it('reaches an imported member by its import-<8hex> handle, and its seat name drops that suffix (#1554)', async () => {
    const h = await team({ members: [A, IMP], names: { [IMP]: 'Importer (import-5630a8ab)' } })
    try {
      expect(h.memberListLine()).toContain('[lab/import-5630a8ab]')
      expect(h.resolveMember('lab/import-5630a8ab')).toBe(IMP)
      const ticket = accept(h, 'lab/import-5630a8ab').ticket_id as string
      expect(h.executor.memberOfTicket(ticket)?.member).toBe(IMP)
      expect(h.seatOf(ticket)).toMatchObject({ seat: 'lab/import-5630a8ab', name: 'Importer' })
    } finally { await h.stop() }
  })

  it('matches a handle case-insensitively, including an uppercase id8 copied from a status card', async () => {
    const h = await team()
    try {
      expect(h.resolveMember('LAB/AAAA1111')).toBe(A)
      expect(h.resolveMember('lab/AAAA1111')).toBe(A)
    } finally { await h.stop() }
  })

  it('refuses a split whose later part names an unknown member before any ticket exists', async () => {
    const h = await team()
    try {
      const result = splitRequest(h, { trigger_id: ask(h, ASKED), title: 'Both', scope: 'bounded', reason: 'requested', asked: ASKED,
        parts: [{ title: 'First', scope: 'one', member: 'lab/aaaa1111' }, { title: 'Second', scope: 'two', member: 'lab/ffff9999' }] })
      expect(result).toMatchObject({ ok: false, code: 'member' })
      expect(h.store.tickets.list()).toHaveLength(0)
    } finally { await h.stop() }
  })

  it('assign refuses an ambiguous or foreign handle and keeps the member it already has', async () => {
    const h = await team({ members: [A, TWIN, B] })
    try {
      const ticket = accept(h, 'lab/bbbb2222').ticket_id as string
      expect(h.assignTicket(ticket, 'lab/aaaa1111')).toMatchObject({ ok: false })
      expect(h.executor.memberOfTicket(ticket)?.member).toBe(B)
      expect(h.assignTicket(ticket, 'other/bbbb2222')).toMatchObject({ ok: false })
      expect(h.executor.memberOfTicket(ticket)?.member).toBe(B)
    } finally { await h.stop() }
  })

  it('does not reinterpret a foreign handle as a member name', async () => {
    const h = await team({ names: { [B]: 'other/aaaa1111' } })
    try { expect(h.resolveMember('other/aaaa1111')).toBeUndefined() } finally { await h.stop() }
  })

  it('a canonical handle names its id even when another member uses that text as a name', async () => {
    const h = await team({ names: { [B]: 'lab/aaaa1111' } })
    try { expect(h.resolveMember('lab/aaaa1111')).toBe(A) } finally { await h.stop() }
  })

  it('refuses a colliding local id8 and keeps each full id usable', async () => {
    const h = await team({ members: [A, TWIN] })
    try {
      expect(h.resolveMember('lab/aaaa1111')).toBeUndefined()
      expect(accept(h, 'lab/aaaa1111')).toMatchObject({ ok: false, code: 'member' })
      expect(h.resolveMember(A)).toBe(A)
      expect(h.resolveMember(TWIN)).toBe(TWIN)
    } finally { await h.stop() }
  })

  it('fails closed for qualified aliases when the host cannot provide its local handle', async () => {
    const h = await team({ formatter: false })
    try {
      expect(h.resolveMember('lab/aaaa1111')).toBeUndefined()
      expect(h.resolveMember(A)).toBe(A)
    } finally { await h.stop() }
  })

  it('preserves an approved remote full ref without adding a local/short remote alias', async () => {
    const h = await team({ remote: true })
    try {
      expect(h.resolveMember('dsh/cccc3333@12345678')).toBe('dsh/cccc3333@12345678')
      expect(h.resolveMember('dsh/cccc3333')).toBeUndefined()
      expect(h.resolveMember('lab/cccc3333')).toBeUndefined()
    } finally { await h.stop() }
  })

  it('a local observer stays outside the worker pool even when its handle is known', async () => {
    const h = await team({ members: [A, B, OUT], observer: true })
    try {
      expect(h.resolveMember('lab/cccc3333')).toBeUndefined()
      expect(accept(h, 'lab/cccc3333')).toMatchObject({ ok: false, code: 'member' })
      expect(h.memberListLine()).not.toContain(OUT)
    } finally { await h.stop() }
  })

  it('a refusal gives only this pool full ids, names and a member-field next step that works', async () => {
    const h = await team()
    try {
      const result = accept(h, 'missing')
      expect(result).toMatchObject({ ok: false, code: 'member' })
      const message = result.error as string
      expect(message).toContain(A)
      expect(message).toContain(B)
      expect(message).toContain('Developer')
      expect(message).toContain('member')
      expect(message).not.toContain(OUT)
      expect(accept(h, A)).toMatchObject({ ok: true })
    } finally { await h.stop() }
  })
})
