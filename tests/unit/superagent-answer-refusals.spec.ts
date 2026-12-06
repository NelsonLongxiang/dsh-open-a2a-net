// @vitest-environment node
/**
 * #929 gap page (comment 7462999173, cases 8–10): the three refusals of `answer()` that had code but no test of their own.
 *  8. a ticket with no open question takes the owner's text as a note and refuses an option or files (`no-question`);
 *  9. a ticket that has ended, or does not exist, is refused (`ticket`);
 * 10. text longer than 20000 characters is refused (`text`).
 * Every refusal leaves the ticket untouched, and each has a control case that passes, so a check that always refuses cannot pass.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ticketCardId, type DecisionSpec } from '../../src/superagent/host/decisions.ts'

const spec = (): DecisionSpec => ({ level: 'P1', options: ['甲', '乙'], recommended: '甲' })

async function team() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-929-refusals-'))
  const presetOf = (id: string) => id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const deliveries: string[] = []
  const deps = {
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined, home, logger: { info: () => {}, warn: () => {} },
    presetOf, sessionLoaded: () => true, bootSettled: () => true,
    deliverToSession: (_session: string, text: string) => { deliveries.push(text); return true },
    interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  }
  const h = new SuperagentHost(deps as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('做事') as { triggerId: string }
  h.pass()
  const id = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(h.executor.bindingOf('session-m')?.ticketId).toBe(id) })
  /** What a refusal must not change: the inputs the ticket holds, its open question, and what was delivered to a session. */
  const snapshot = () => JSON.stringify({ inputs: h.store.tickets.get(id)!.inputs.length, attention: h.store.tickets.get(id)!.attention?.id ?? null, delivered: deliveries.length })
  return { h, id, snapshot }
}

describe('#929 case 8: a ticket with no open question takes a note, never an option or files', () => {
  it.each([
    ['an option by id', 'o1', undefined],
    ['an option by text', '甲', undefined],
    ['an option by number', '2', undefined],
    ['an option with words', 'o1', '我选这个'],
  ])('%s is refused as no-question and changes nothing', async (_label, option, words) => {
    const { h, id, snapshot } = await team()
    try {
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
      const before = snapshot()
      expect(h.answer(id, words ?? '', option)).toMatchObject({ ok: false, code: 'no-question', error: expect.stringContaining('send the text alone') })
      expect(snapshot()).toBe(before)
    } finally { await h.stop() }
  })

  it.each([
    ['a list of files', [{ name: 'a.txt', sha256: 'f'.repeat(64), size: 1 }]],
    ['a file name as a string', 'a.txt'],
  ])('%s is refused as no-question and changes nothing', async (_label, files) => {
    const { h, id, snapshot } = await team()
    try {
      const before = snapshot()
      expect(h.answer(id, '附件见此', undefined, files)).toMatchObject({ ok: false, code: 'no-question', error: expect.stringContaining('attachments are not accepted') })
      expect(h.answer(id, '', undefined, files)).toMatchObject({ ok: false, code: 'no-question' })
      expect(h.answer(id, '', 'o1', files)).toMatchObject({ ok: false, code: 'no-question' })
      expect(snapshot()).toBe(before)
    } finally { await h.stop() }
  })

  it('an empty file list and a blank file string do not count as files', async () => {
    const { h, id } = await team()
    try {
      expect(h.answer(id, '只有文字', undefined, [])).toMatchObject({ ok: true, noted: true })
      expect(h.answer(id, '还是文字', undefined, '  ')).toMatchObject({ ok: true, noted: true })
    } finally { await h.stop() }
  })

  it('control: the same ticket takes the text alone as a note for its holder', async () => {
    const { h, id } = await team()
    try {
      const inputs = h.store.tickets.get(id)!.inputs.length
      expect(h.answer(id, '先按这个来')).toMatchObject({ ok: true, noted: true, ticketId: id })
      expect(h.store.tickets.get(id)!.inputs.length).toBeGreaterThan(inputs)
    } finally { await h.stop() }
  })

  it('control: once the ticket has an open question the same option is taken', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec() }, id)
      expect(h.store.tickets.get(id)!.attention).toBeDefined()
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: true, card: ticketCardId(id, '用哪个？') })
    } finally { await h.stop() }
  })
})

describe('#929 case 9: a ticket that has ended or does not exist is refused', () => {
  it('an ended ticket is refused as ticket for text, an option and files alike, and nothing is delivered', async () => {
    const { h, id, snapshot } = await team()
    try {
      h.engine.stopTicket(id, 'stopped for the test')
      h.pass()
      expect(h.store.tickets.get(id)?.ended).toBeDefined()
      const delivered = snapshot()
      for (const args of [['还有话说'], ['', 'o1'], ['文字', undefined, [{ name: 'a.txt', sha256: 'f'.repeat(64), size: 1 }]]] as const) {
        expect(h.answer(id, ...(args as [string, string?, unknown?]))).toMatchObject({ ok: false, code: 'ticket', error: 'no open ticket has that id' })
      }
      expect(snapshot()).toBe(delivered)
    } finally { await h.stop() }
  })

  it('an id that names no ticket is refused as ticket', async () => {
    const { h } = await team()
    try {
      expect(h.answer('no-such-ticket', '有人吗')).toMatchObject({ ok: false, code: 'ticket' })
      expect(h.answer('no-such-ticket', '', 'o1')).toMatchObject({ ok: false, code: 'ticket' })
    } finally { await h.stop() }
  })

  it('control: the same text on the same ticket before it ended was taken', async () => {
    const { h, id } = await team()
    try {
      expect(h.answer(id, '还有话说')).toMatchObject({ ok: true, noted: true })
    } finally { await h.stop() }
  })
})

describe('#929 case 10: text longer than 20000 characters is refused', () => {
  const long = (n: number) => 'x'.repeat(n)

  it('20001 characters are refused as text and change nothing', async () => {
    const { h, id, snapshot } = await team()
    try {
      const before = snapshot()
      expect(h.answer(id, long(20_001))).toMatchObject({ ok: false, code: 'text', error: 'text is at most 20000 characters' })
      expect(h.answer(id, long(20_001), 'o1')).toMatchObject({ ok: false, code: 'text' })
      expect(snapshot()).toBe(before)
    } finally { await h.stop() }
  })

  it('the length is checked before the ticket is looked up, so an unknown id gets the text refusal', async () => {
    const { h } = await team()
    try {
      expect(h.answer('no-such-ticket', long(20_001))).toMatchObject({ ok: false, code: 'text' })
    } finally { await h.stop() }
  })

  it('a question with options refuses an over-long answer too, and its question stays open', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec() }, id)
      expect(h.answer(id, long(20_001), 'o1')).toMatchObject({ ok: false, code: 'text' })
      expect(h.store.tickets.get(id)!.attention).toBeDefined()
    } finally { await h.stop() }
  })

  it('control: exactly 20000 characters are taken, and surrounding blanks are not counted', async () => {
    const { h, id } = await team()
    try {
      expect(h.answer(id, long(20_000))).toMatchObject({ ok: true, noted: true })
      expect(h.answer(id, '  ' + long(20_000) + '  ')).toMatchObject({ ok: true, noted: true })
    } finally { await h.stop() }
  })

  it('no text, no option and no files is refused as text (the empty case beside the long one)', async () => {
    const { h, id } = await team()
    try {
      expect(h.answer(id, '   ')).toMatchObject({ ok: false, code: 'text', error: expect.stringContaining('text is required') })
    } finally { await h.stop() }
  })
})
