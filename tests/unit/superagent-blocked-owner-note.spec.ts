// @vitest-environment node
/**
 * #929 gap 1b: when a ticket is `blocked` or `failed` with no open question (`ticket.attention === undefined`),
 * `user answer` leaves an owner note for the holding seat as a new delivery — lifting `waitsForPerson` and
 * waking the parked holder directly without going through the router.
 *
 * Non-owner notes (observer/router) remain held back while `waitsForPerson` is true.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ticketStage, waitsForPerson } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

async function makeTeam(opts: { readonly withObserver?: boolean; readonly now?: () => string } = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-929-blocked-'))
  const sent: Array<[string, string]> = []
  const presetOf = (id: string) => id === 'session-o' ? 'superagent-observer' : id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const host = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', ...(opts.withObserver ? ['session-o'] : [])], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    presetOf,
    sessionLoaded: () => true,
    bootSettled: () => true,
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  host.start()
  const asked = host.request('修复节点阻塞') as { triggerId: string }
  host.pass()
  const ticketId = (routeItem(host, { trigger_id: asked.triggerId, kind: 'accept', title: '修复节点阻塞', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(host.executor.bindingOf('session-m')?.ticketId).toBe(ticketId) })
  return { host, ticketId, sent }
}

describe('#929 gap 1b: owner note via answer() on blocked/failed tickets with no open question', () => {
  it('delivers the owner recovery note to the parked holder on a blocked ticket and lifts waitsForPerson', async () => {
    const { host, ticketId, sent } = await makeTeam()
    try {
      expect(host.report('session-m', { state: 'blocked', summary: '缺少环境配置，无法继续' }, ticketId)).toMatchObject({ ok: true })
      host.memberIdle('session-m')
      const before = host.store.tickets.get(ticketId)!
      expect(before.attention).toBeUndefined()
      expect(waitsForPerson(before)).toBe(true)
      expect(ticketStage(before)).toEqual({ stage: 'person', action: 'blocked' })
      expect(host.executor.bindingOf('session-m')).toBeUndefined()

      // --option is still refused when there is no open question, and does not lift waitsForPerson.
      expect(host.answer(ticketId, '', '1')).toMatchObject({ ok: false, code: 'no-question' })
      expect(waitsForPerson(host.store.tickets.get(ticketId)!)).toBe(true)

      const routerCountBefore = sent.filter(([id]) => id === 'session-r').length
      const res = host.answer(ticketId, '已补齐配置，请直接重试构建')
      expect(res).toMatchObject({ ok: true, noted: true, ticketId })

      const after = host.store.tickets.get(ticketId)!
      expect(waitsForPerson(after)).toBe(false)
      expect(ticketStage(after)).toEqual({ stage: 'working' })

      await vi.waitFor(() => {
        expect(sent.some(([id, text]) => id === 'session-m' && text.includes('[属主留言] 已补齐配置，请直接重试构建'))).toBe(true)
      })
      expect(host.executor.bindingOf('session-m')?.ticketId).toBe(ticketId)
      // Delivered directly to the holding seat without routing through the router.
      expect(sent.filter(([id]) => id === 'session-r').length).toBe(routerCountBefore)
    } finally {
      await host.stop()
    }
  })

  it('also wakes a failed ticket with no open question even when owner answer lands in the same millisecond as the report', async () => {
    const fixedNow = '2026-12-04T12:00:00.000Z'
    const { host, ticketId, sent } = await makeTeam({ now: () => fixedNow })
    try {
      expect(host.report('session-m', { state: 'failed', summary: '依赖安装超时' }, ticketId)).toMatchObject({ ok: true })
      expect(waitsForPerson(host.store.tickets.get(ticketId)!)).toBe(true)
      expect(ticketStage(host.store.tickets.get(ticketId)!)).toEqual({ stage: 'person', action: 'failed' })

      expect(host.answer(ticketId, '已切换镜像源，请重新运行')).toMatchObject({ ok: true, noted: true, ticketId })

      const after = host.store.tickets.get(ticketId)!
      expect(waitsForPerson(after)).toBe(false)
      expect(ticketStage(after)).toEqual({ stage: 'working' })
      await vi.waitFor(() => {
        expect(sent.some(([id, text]) => id === 'session-m' && text.includes('[属主留言] 已切换镜像源，请重新运行'))).toBe(true)
      })
    } finally {
      await host.stop()
    }
  })

  it('keeps non-owner notes (observer/router) held back while a blocked ticket waits for a person', async () => {
    const { host, ticketId, sent } = await makeTeam({ withObserver: true })
    try {
      expect(host.report('session-m', { state: 'blocked', summary: '等待人工放行' }, ticketId)).toMatchObject({ ok: true })
      host.memberIdle('session-m')
      expect(waitsForPerson(host.store.tickets.get(ticketId)!)).toBe(true)
      expect(host.executor.bindingOf('session-m')).toBeUndefined()
      const memberCountBefore = sent.filter(([id]) => id === 'session-m').length

      expect(host.observerNote('session-o', ticketId, '观察者补充背景')).toMatchObject({ ok: true })
      host.noteAs(ticketId, '总工补充背景', 'router')
      host.pass()

      const mid = host.store.tickets.get(ticketId)!
      expect(waitsForPerson(mid)).toBe(true)
      expect(ticketStage(mid)).toEqual({ stage: 'person', action: 'blocked' })
      expect(host.executor.bindingOf('session-m')).toBeUndefined()
      expect(sent.filter(([id]) => id === 'session-m').length).toBe(memberCountBefore)
    } finally {
      await host.stop()
    }
  })
})
