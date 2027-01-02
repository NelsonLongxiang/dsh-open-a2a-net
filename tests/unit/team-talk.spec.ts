/** What a team's members said to one another, put together from the books of this host (`src/team-talk.ts`). */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CliMail } from '../../src/cli-deposit.ts'
import type { TaskBody } from '../../src/task-bodies.ts'
import type { ArchivedRecord, TaskRecord } from '../../src/task-ledger-rows.ts'
import { FarWords, fromBodies, fromMail, TALK_KEEP_MAX, TALK_KEEP_MS, talkOf, talkPage, type FarMessage, type Said, type TalkSources } from '../../src/team-talk.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const HERE = { id: '112233445566', name: 'laptop' }, TEAM = 'lab/canvas/report', T = 1_760_000_000_000, MIN = 60_000
/** A session of this host, a CLI that is deposited here, and a session of another host. */
const DOVE = 'lab/aaaaaaaa', FINCH = 'finch/bbbbbbbbbbbbbbbb', WREN = 'far/cccccccc', STRANGER = 'far/dddddddd'
const team = { name: 'report', team: TEAM, members: [
  { handle: DOVE, name: 'Dove', session: 's-dove', harness: 'dsh', machine: HERE, joined: true, live: true }, { handle: FINCH, name: 'Finch', harness: 'codex', joined: true, live: true }, { handle: WREN, name: 'Wren', joined: true, live: true },
] }
const row = (more: Partial<TaskRecord> = {}): TaskRecord => ({ taskId: 't', team: FINCH, peer: 'local', startedAt: T, direction: 'outbound', brief: 'count the boxes', sender: { kind: 'session', id: DOVE }, status: 'pending', ...more })
const old = (more: Partial<ArchivedRecord> = {}): ArchivedRecord => ({ taskId: 't', team: FINCH, peer: 'local', startedAt: T, direction: 'outbound', brief: 'count the boxes', sender: { kind: 'session', id: DOVE }, resolvedAt: T + 5 * MIN, ...more })
const body = (more: Partial<TaskBody> = {}): TaskBody => ({ taskId: 't', receiver: 's-dove', from: FINCH, text: 'count the boxes\nand the lids', truncated: false, at: T, expiresAt: T + TALK_KEEP_MS, ...more })
const mail = (more: Partial<CliMail> = {}): CliMail => ({ at: T, from: DOVE, text: 'count the boxes\nand the lids', seq: 1, task_id: 't', proof: 'in-process', ...more })
const sent = (more: Partial<FarMessage> = {}): FarMessage => ({ task: 't', at: T, from: DOVE, team: WREN, to: WREN, text: 'count the boxes\nand the lids', peer: 'http://far.example', ...more })
interface Books extends Partial<Omit<TalkSources, 'kept'>> { readonly bodies?: readonly TaskBody[]; readonly mail?: readonly CliMail[]; readonly far?: readonly FarMessage[] }
const talk = ({ bodies = [], mail: box = [], far = [], ...more }: Books = {}): Said[] => talkOf(team, { rows: [], archived: [], delivery: () => undefined, ...more, kept: [...fromBodies(bodies), ...fromMail(FINCH, box), ...far] })
const only = (more: Books): Said | undefined => { const all = talk(more); expect(all.length).toBeLessThan(2); return all[0] }

describe('what is said in a team', () => {
  it('is told with who said it to whom, and when', () => {
    expect(talk({ rows: [row()], mail: [mail()] })).toEqual([{ seq: T, task: 't', at: T, from: { handle: DOVE, name: 'Dove', kind: 'agent' }, to: { handle: FINCH, name: 'Finch' }, text: 'count the boxes\nand the lids', state: 'waiting' }])
  })

  it('keeps what had ended when somebody who only says it was them uses its number later', () => {
    const ended = old({ team: DOVE, sender: { kind: 'session', id: FINCH }, endedBy: 'receipt', summary: 'twelve' }), first = body(), later = (more: Partial<TaskBody> = {}): TaskBody => body({ text: 'pay them', at: T + 60 * MIN, ...more })
    expect(only({ archived: [ended], bodies: [first, later({ unproved: true })] })).toMatchObject({ text: first.text, state: 'done', receipt: { text: 'twelve' } })
    expect(only({ archived: [ended], bodies: [first, later()] })).toMatchObject({ text: 'pay them', state: 'waiting' })
    // Of what they said only the line in the ledger may be left; nor do the words of the proved one stand for those of the other.
    expect(only({ archived: [ended], bodies: [later({ unproved: true })] })).toMatchObject({ text: 'count the boxes', cut: true, state: 'done', receipt: { text: 'twelve' } })
    expect(only({ rows: [row({ team: DOVE, sender: { kind: 'session', id: FINCH } })], bodies: [later({ unproved: true })] })).toMatchObject({ text: 'count the boxes', cut: true })
  })

  it('has the words of a row that is not proved itself, or does not say, with what they are', () => {
    const inbound = { team: TEAM, deliveredTo: DOVE, peer: `local:${FINCH}`, direction: 'inbound', sender: undefined } as const, words = body({ unproved: true })
    expect(only({ rows: [row(inbound)], bodies: [words] })).toMatchObject({ text: words.text, from: { name: FINCH, unproved: true } })
    expect(only({ rows: [row({ ...inbound, auth: { caller: FINCH, target: TEAM, proof: 'legacy-window' } as TaskRecord['auth'] })], bodies: [words] })).toMatchObject({ text: words.text, from: { name: FINCH, unproved: true } })
  })

  const two = (from: string, to: string): object => ({ from: { handle: from }, to: { handle: to } })
  it.each([
    ['a session here to a CLI here', { rows: [row()] }, two(DOVE, FINCH)],
    ['a CLI here to a session here', { bodies: [body()] }, two(FINCH, DOVE)],
    ['a session here to one of another host', { rows: [row({ team: WREN, peer: 'http://far.example' })] }, two(DOVE, WREN)],
    ['the same, under the name of its owner too', { rows: [row({ team: `${WREN}@0123abcd`, peer: 'http://far.example' })] }, two(DOVE, WREN)],
    ['one of another host to a session here', { rows: [row({ team: DOVE, peer: `local:${WREN}`, direction: 'inbound', sender: undefined })] }, two(WREN, DOVE)],
    ['one of another host whose caller was checked', { rows: [row({ team: DOVE, peer: 'local:far', direction: 'inbound', sender: undefined, auth: { caller: WREN, target: DOVE, proof: 'origin-claim' } as TaskRecord['auth'] })] }, two(WREN, DOVE)],
    ['a member to the team, which one of them took', { rows: [row({ team: TEAM, deliveredTo: FINCH })] }, two(DOVE, FINCH)],
    ['a member to the team, which one of another host took', { far: [sent({ team: TEAM, to: WREN })] }, two(DOVE, WREN)],
    ['a stranger to the team', { rows: [row({ team: TEAM, peer: `local:${STRANGER}`, direction: 'inbound', sender: undefined })], bodies: [body({ from: STRANGER })] }, { from: { handle: STRANGER, name: STRANGER, kind: 'agent' }, to: { handle: DOVE, name: 'Dove' } }],
    ['the same, and nobody was owed a receipt for it', { bodies: [body({ from: STRANGER, team: TEAM })] }, { from: { handle: STRANGER }, to: { handle: DOVE } }],
    ['a member to another team, in which the other one is, too', { bodies: [body({ team: 'lab/canvas/other' })] }, undefined],
    ['a member to a team of the same name on another host', { rows: [row({ team: TEAM, peer: 'http://far.example', deliveredTo: FINCH, forwarded: true })] }, undefined],
    ['the same, and nobody knows who took it', { rows: [row({ team: TEAM, peer: 'http://far.example' })] }, undefined],
    ['a stranger to the team, which a CLI took', { mail: [mail({ from: STRANGER, proof: 'origin-claim', text: `[A2A direct] (task t) 已验证来源 http://far.example ${STRANGER} (routed to ${TEAM}) sent:\n\ncount` })] }, { from: { handle: STRANGER }, to: { handle: FINCH }, text: 'count' }],
    ['a stranger to the team, which one of another host took', { far: [sent({ from: STRANGER, team: TEAM, to: WREN })] }, two(STRANGER, WREN)],
    ['somebody at the workbench to the team', { rows: [row({ team: `${TEAM}@0123abcd`, sender: { kind: 'host', id: 'lab-host', face: DOVE } })], bodies: [body({ from: DOVE })] }, { from: { name: 'lab-host', kind: 'host' }, to: { handle: DOVE } }],
    ['a member to the team, and nobody knows who took it', { rows: [row({ team: TEAM })] }, { to: { handle: TEAM, name: 'report' } }],
    ['a member to the team, and it was one that is none any more', { rows: [row({ team: TEAM, deliveredTo: STRANGER })] }, { to: { handle: STRANGER, name: STRANGER } }],
    ['somebody who only says it is a member, to the team', { bodies: [body({ team: TEAM, unproved: true })] }, { from: { name: FINCH, kind: 'agent', unproved: true }, to: { handle: DOVE } }],
    ['the same, and a row tells of it', { rows: [row({ team: TEAM, deliveredTo: DOVE, peer: `local:${FINCH}`, direction: 'inbound', sender: undefined, auth: { caller: FINCH, proof: 'claim-mismatch' } as TaskRecord['auth'] })] }, { from: { name: FINCH, unproved: true } }],
    ['the same, to a CLI', { mail: [mail({ from: DOVE, proof: 'unbound', text: `[A2A direct] (task t) x (routed to ${TEAM}) sent:\n\ncount` })] }, { from: { name: DOVE, unproved: true } }],
    ['somebody who only says it is a member, to a member', { bodies: [body({ unproved: true })] }, undefined],
    ['the same, to a CLI, which is a member', { mail: [mail({ proof: 'claim-mismatch' })] }, undefined],
    ['a member that proved it', { mail: [mail({ proof: 'origin-claim' })] }, { from: { handle: DOVE } }],
    ['a CLI that proved it', { rows: [row({ team: DOVE, peer: `local:${FINCH}`, direction: 'inbound', sender: undefined, auth: { caller: FINCH, proof: 'cli-identity' } as TaskRecord['auth'] })] }, { from: { handle: FINCH } }],
    ['a member to another team', { rows: [row({ team: 'lab/canvas/other', deliveredTo: FINCH })] }, undefined],
    ['a member to a stranger', { rows: [row({ team: STRANGER })] }, undefined],
    ['a stranger to a member', { mail: [mail({ from: STRANGER })] }, undefined],
    ['somebody at the workbench to a member', { rows: [row({ sender: { kind: 'host', id: 'lab-host', face: DOVE } })] }, undefined],
    ['a bridge of DSH', { rows: [row({ sender: { kind: 'bridge', id: DOVE } })] }, undefined],
    ['somebody at the workbench to a CLI, under the name of a member', { mail: [mail({ host: true })] }, undefined],
    ['one that has no number', { mail: [mail({ task_id: undefined })] }, undefined],
    ['a receipt in a mailbox', { mail: [mail({ receipt_for: 't-0' })] }, undefined],
    ['a row that does not say who sent it', { archived: [old({ sender: undefined })] }, undefined],
    ['the same, to the team', { archived: [old({ sender: undefined, team: TEAM })] }, undefined],
  ] as const)('%s', (_what, more, is) => {
    const said = only(more); if (is === undefined) { expect(said).toBeUndefined(); return }
    expect(said).toMatchObject(is)
    // Under a name that nothing proved there is no address of a member, and of any other nothing is said about that.
    const from = (is as { readonly from?: { readonly unproved?: boolean } }).from; if (from !== undefined) expect('handle' in said!.from && said!.from.unproved === true).toBe(false); if (from?.unproved === true) expect(said!.from).not.toHaveProperty('handle'); else expect(said!.from).not.toHaveProperty('unproved')
  })

  it.each([
    ['as a session here got it', { rows: [row({ team: DOVE, sender: { kind: 'cli', id: FINCH } })], bodies: [body()] }, { text: 'count the boxes\nand the lids' }],
    ['as it left for another host', { rows: [row({ team: WREN, peer: 'http://far.example' })], far: [sent()] }, { text: 'count the boxes\nand the lids' }],
    ['as it lies in a mailbox', { rows: [row()], mail: [mail()] }, { text: 'count the boxes\nand the lids' }],
    ['as it came to a mailbox from another host, without the line that is put in front there', { mail: [mail({ from: WREN, proof: 'origin-claim', text: `[A2A direct] (task t) 已验证来源 http://far.example ${WREN} (routed to ${FINCH}) sent:\n\ncount\n\nthem` })] }, { text: 'count\n\nthem' }],
    ['with such a line of its own, when a member here quotes one', { mail: [mail({ text: `[A2A direct] (task t-0) ${WREN} (routed to ${FINCH}) sent:\n\ncount` })] }, { text: `[A2A direct] (task t-0) ${WREN} (routed to ${FINCH}) sent:\n\ncount` }],
    ['by its first line alone, when nothing else is left, and says so', { rows: [row()] }, { text: 'count the boxes', cut: true }],
    ['and nothing at all, when not even that is', { rows: [row({ brief: undefined })] }, { text: '', cut: true }],
    ['cut where the store has cut it', { bodies: [body({ truncated: true })] }, { text: 'count the boxes\nand the lids', cut: true }],
    ['cut where the mailbox has', { mail: [mail({ truncated: true })] }, { cut: true }],
    ['cut where it was when it left', { far: [sent({ cut: true })] }, { cut: true }],
    ['cut when it is too long, between two characters', { bodies: [body({ text: '🧺'.repeat(16_001) })] }, { text: '🧺'.repeat(16_000), cut: true }],
    ['whole when it just fits', { bodies: [body({ text: '🧺'.repeat(16_000) })] }, { text: '🧺'.repeat(16_000), cut: undefined }],
  ] as const)('its words: %s', (_what, more, is) => { const said = only(more); for (const [key, value] of Object.entries(is)) expect(said?.[key as keyof Said]).toEqual(value) })
})

describe('what became of it', () => {
  const far = { team: WREN, peer: 'http://far.example' } as const, READ = T + MIN, ACK = T + 2 * MIN, END = T + 5 * MIN
  const answer = { at: END, text: 'twelve' }, receipt = { text: 'twelve', at: END }
  it.each<[string, Books, object]>([
    ['nobody has read it', { rows: [row()], mail: [mail()] }, { state: 'waiting', seq: T }],
    ['it lies in a mailbox, and no row tells of it', { mail: [mail()] }, { state: 'waiting' }],
    ['it waits for the end of a turn', { rows: [row({ team: DOVE, sender: { kind: 'cli', id: FINCH }, receiptExpected: false })], bodies: [body()], delivery: () => ({ state: 'enqueued', sessionId: 's-dove' }) }, { state: 'waiting' }],
    ['it is being handed over', { bodies: [body()], delivery: () => ({ state: 'reserved', sessionId: 's-dove' }) }, { state: 'waiting' }],
    ['its host has it, the session not yet', { rows: [row({ ...far, receiptExpected: false, consumed: false })] }, { state: 'waiting' }],
    ['it was read', { rows: [row()], mail: [mail({ read_at: READ })] }, { state: 'taken', taken_at: READ, seq: READ }],
    ['a session took it up', { rows: [row({ team: DOVE, sender: { kind: 'cli', id: FINCH } })], bodies: [body({ read: READ })], delivery: () => ({ state: 'claimed', sessionId: 's-dove' }) }, { state: 'taken', taken_at: READ, seq: READ }],
    ['a session of another host took it up', { rows: [row({ ...far, consumed: true })] }, { state: 'taken' }],
    ['a session has it, and it is not known to have read it', { bodies: [body()], delivery: () => ({ state: 'claimed', sessionId: 's-dove' }) }, { state: 'waiting' }],
    ['it was acknowledged', { rows: [row({ ...far, acknowledgedAt: ACK })] }, { state: 'taken', taken_at: ACK, seq: ACK }],
    ['it was answered, and the receipt is on its way', { rows: [row({ ...far, answeredAt: END, acknowledgedAt: ACK })] }, { state: 'taken', taken_at: ACK, seq: ACK }],
    ['nobody waits for a receipt', { rows: [row({ ...far, receiptExpected: false })] }, { state: 'waiting', taken_at: undefined }],
    ['nobody waited for one, and its row was put away', { archived: [old({ ...far, receiptExpected: false, endedBy: 'abandoned', summary: 'caller-abandoned: tidied' })] }, { state: 'waiting', why: undefined, receipt: undefined }],
    ['the receipt came', { archived: [old({ endedBy: 'receipt', summary: 'twelve', acknowledgedAt: ACK })] }, { state: 'done', taken_at: ACK, done_at: END, receipt, seq: END }],
    ['the receipt came and is as long as the ledger keeps one', { archived: [old({ endedBy: 'receipt', summary: 'x'.repeat(200) })] }, { state: 'done', receipt: { text: 'x'.repeat(200), cut: true, at: END } }],
    ['the receipt came without a word', { archived: [old({ endedBy: 'receipt' })] }, { state: 'done', done_at: END, receipt: undefined }],
    ['a receipt came again, which the ledger did not take', { archived: [old({ endedBy: 'receipt', summary: 'twelve', lateReceiptAt: END + MIN })] }, { state: 'done', done_at: END, receipt, seq: END }],
    ['what came back shows that it was done', { archived: [old({ endedBy: 'echo', summary: '(settled by content echo)' })] }, { state: 'done', done_at: END, receipt: undefined }],
    ['it was answered at once', { bodies: [body({ answer })] }, { state: 'done', done_at: END, receipt, seq: END }],
    ['it was answered at once on another host', { far: [sent({ answer: { ...answer, cut: true } })] }, { state: 'done', receipt: { ...receipt, cut: true } }],
    ['it was answered though none was owed', { mail: [mail({ read_at: READ, answer })] }, { state: 'done', taken_at: READ, done_at: END, receipt }],
    ['it was answered at once, and the receipt that is owed is not there', { rows: [row()], mail: [mail({ answer })] }, { state: 'waiting', receipt: undefined }],
    ['it was answered at once, and its receipt came later', { archived: [old({ receiptExpected: false, endedBy: 'receipt', summary: 'thirteen', resolvedAt: END + MIN })], mail: [mail({ answer })] }, { state: 'done', done_at: END + MIN, receipt: { text: 'thirteen', at: END + MIN } }],
    ['it was taken back', { archived: [old({ endedBy: 'cancelled', summary: 'caller-cancelled' })] }, { state: 'dead', why: 'cancelled', receipt: undefined, seq: END }],
    ['it was taken back and answered all the same', { archived: [old({ endedBy: 'cancelled', summary: 'caller-cancelled', lateReceiptAt: END + MIN })], mail: [mail({ answer })] }, { state: 'dead', why: 'cancelled', done_at: undefined, receipt: undefined, seq: END }],
    ['it was taken back, and read after that', { archived: [old({ endedBy: 'cancelled', summary: 'caller-cancelled', answeredAt: READ })], mail: [mail({ read_at: END + MIN })] }, { state: 'dead', why: 'cancelled', taken_at: END + MIN, seq: END + MIN }],
    ['the same, and nobody was owed a receipt', { archived: [old({ receiptExpected: false, endedBy: 'cancelled', summary: 'caller-cancelled' })], mail: [mail({ answer })] }, { state: 'dead', why: 'cancelled', receipt: undefined }],
    ['whoever sent it waits no more', { archived: [old({ endedBy: 'abandoned', summary: 'caller-abandoned: too late' })] }, { state: 'dead', why: 'abandoned', receipt: undefined }],
    ['there were too many', { archived: [old({ endedBy: 'evicted' })] }, { state: 'dead', why: 'evicted' }],
    ['there were too many, and the receipt came', { archived: [old({ endedBy: 'evicted', summary: 'twelve', lateReceiptAt: END })] }, { state: 'done', why: undefined, receipt }],
    ['there were too many, and the ledger refused the receipt', { archived: [old({ endedBy: 'evicted', summary: 'mailbox-evicted', lateReceiptAt: END + MIN })] }, { state: 'dead', why: 'evicted', receipt: undefined, seq: END }],
    ['there were too many of those whose time was over', { archived: [old({ endedBy: 'evicted', outcome: 'expired' })] }, { state: 'dead', why: 'no-receipt' }],
    ['it was taken out of the line', { rows: [row({ team: DOVE, sender: { kind: 'cli', id: FINCH } })], bodies: [body()], delivery: () => ({ state: 'cancelled', sessionId: 's-dove' }) }, { state: 'dead', why: 'cancelled' }],
    ['it could not be handed over', { bodies: [body()], delivery: () => ({ state: 'failed', sessionId: 's-dove' }) }, { state: 'dead', why: 'failed' }],
    ['it was given up later', { bodies: [body()], delivery: () => ({ state: 'failed', sessionId: 's-dove', changedAt: END }) }, { state: 'dead', why: 'failed', seq: END }],
    ['its delivery changed, and nothing came of that', { bodies: [body()], delivery: () => ({ state: 'enqueued', sessionId: 's-dove', changedAt: END }) }, { state: 'waiting', seq: T }],
    ['it was put down here only when the other host had answered, or not', { far: [sent({ kept: END })] }, { state: 'waiting', at: T, seq: END }],
    ['another one of the same number could not be handed over, to somebody else', { bodies: [body()], delivery: () => ({ state: 'failed', sessionId: 's-other' }) }, { state: 'waiting', why: undefined }],
    ['no receipt ever came', { rows: [row({ status: 'dead', deadAt: END })] }, { state: 'dead', why: 'no-receipt', seq: END }],
    ['none ever came where nobody waited', { rows: [row({ status: 'dead', deadAt: END, receiptExpected: false })] }, { state: 'waiting', why: undefined }],
  ])('%s', (_what, more, is) => { const said = only(more); for (const [key, value] of Object.entries(is)) expect([key, said?.[key as keyof Said]]).toEqual([key, value]) })

  it('is left out where the ledger reaches back no more so far, unless something else knows it', () => {
    // A full archive has put away what ended before its first one: whether that was one of these nobody knows.
    const full = Array.from({ length: 64 }, (_, n) => old({ taskId: `o-${String(n)}`, resolvedAt: T + MIN + n })), gone = (more: Books): string[] => talk(more).map(({ task }) => task).filter(task => task === 't')
    for (const more of [{ bodies: [body()] }, { mail: [mail()] }, { far: [sent()] }, { mail: [mail({ read_at: READ })] }]) { expect(gone({ archived: full, ...more })).toEqual([]); expect(gone({ archived: full.slice(1), ...more })).toEqual(['t']) }
    expect(gone({ archived: full, bodies: [body({ at: T + MIN })] })).toEqual(['t']); expect(gone({ archived: full, bodies: [body({ answer })] })).toEqual(['t']); expect(gone({ archived: full, rows: [row()] })).toEqual(['t'])
  })

  it('is that of the one the ledger tells of, when somebody else took the same number', () => {
    const mine = mail({ seq: 1 }), other = mail({ seq: 2, from: STRANGER, text: 'mine', read_at: READ, answer }), is = { text: 'count the boxes\nand the lids', state: 'waiting' }
    // A mailbox gives its newest first. Without a row it is the one that was there before.
    for (const books of [{ rows: [row()], mail: [other, mine] }, { rows: [row()], mail: [{ ...mine, at: T + MIN }, { ...other, at: T }] }, { rows: [row()], mail: [mine, mail({ at: T - 30 * 60 * MIN, text: 'of yesterday', answer })] }, { mail: [{ ...other, at: T + MIN }, mine] }]) expect(only(books)).toMatchObject(is)
  })
})

describe('a page of it', () => {
  const said = (task: string, seq: number, at = seq): Said => ({ seq, task, at, from: { name: 'x', kind: 'host' }, to: { handle: DOVE, name: 'Dove' }, text: task, state: 'waiting' }), NOW = 1_000
  const all = [said('d', 40), said('a', 10), said('c', 20, 12), said('b', 20, 11), said('e', 50)], page = (limit: number, after?: number, of = all): [number, string] => { const { seq, messages } = talkPage(of, { limit, now: NOW, ...(after === undefined ? {} : { after }) }); return [seq, messages.map(({ task }) => task).join('')] }
  it('begins with the newest, and goes on behind the last one read', () => {
    expect(page(2)).toEqual([50, 'de']); expect(page(9)).toEqual([50, 'abcde']); expect(page(9, 40)).toEqual([50, 'e']); expect(page(9, 50)).toEqual([50, '']); expect(page(9, 0)).toEqual([50, 'abcde']); expect(page(9, NOW)).toEqual([NOW, '']); expect(page(3, undefined, [])).toEqual([0, '']); expect(page(3, 7, [])).toEqual([7, ''])
  })
  it('never parts two that changed in the same moment: who goes on behind it would miss the second', () => {
    expect(page(2, 0)).toEqual([20, 'abc']); expect(page(1, 10)).toEqual([20, 'bc']); expect(page(1, 20)).toEqual([40, 'd']); expect(page(3, 0)).toEqual([20, 'abc'])
  })
  it('tells once more what changed just now: something else may change in the same moment', () => {
    const now = [...all, said('f', NOW)]; expect(page(9, 50, now)).toEqual([NOW - 1, 'f']); expect(page(9, NOW - 1, now)).toEqual([NOW - 1, 'f']); expect(page(9, undefined, now)).toEqual([NOW - 1, 'abcdef']); expect(page(1, 40, now)).toEqual([50, 'e'])
  })
  it('begins anew for one who read it by a clock that is ahead', () => { expect(page(2, NOW + 1)).toEqual([50, 'de']) })
})

describe('what is kept of the words for other hosts', () => {
  const words = { task: 't', at: T, from: DOVE, team: WREN, to: WREN, text: 'count the boxes', peer: 'http://far.example', peerKey: 'k', peerHost: 'far-host' }
  const bench = () => {
    const path = join(mkdtempSync(join(tmpdir(), 'team-talk-')), 'a2a', 'team-talk.json'), m = { now: T }, warned: string[] = [], opens = (): FarWords => new FarWords(path, message => { warned.push(message) }, () => m.now)
    return { path, m, warned, opens, written: () => statSync(path).mtimeNs, inFile: () => Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object) }
  }
  it('is there after a new start, for this user alone; the first under a number stays, and the last answer counts', () => {
    const b = bench(), far = b.opens(); far.sent(words); far.sent({ ...words, from: STRANGER, text: 'mine' }); b.m.now += MIN; far.answered('t', 'eleven'); b.m.now += MIN; far.answered('t', ' twelve\n'); far.answered('u', 'x')
    const is = [{ ...words, kept: T, answer: { at: T + 2 * MIN, text: 'twelve' } }]; expect(far.all()).toEqual(is); expect(b.opens().all()).toEqual(is); expect(statSync(b.path).mode & 0o777).toBe(0o600); expect(b.warned).toEqual([])
  })
  it('has the answer that came back at once, and not what came back to somebody else who took its number', () => {
    const far = bench().opens(); far.sent(words, 'twelve'); expect(far.get('t')).toMatchObject({ text: words.text, answer: { at: T, text: 'twelve' } })
    for (const other of [{ from: STRANGER }, { peer: 'http://other.example' }]) { far.sent({ ...words, ...other, text: 'mine' }, 'yours'); expect(far.get('t')).toMatchObject({ from: DOVE, text: words.text, answer: { text: 'twelve' } }) }
  })
  it('is there for 72 hours; a look leaves the file as it is, and what is over goes out of it by itself', () => {
    const b = bench(), far = b.opens(); far.sent(words); b.m.now += TALK_KEEP_MS - 1; expect(far.all()).toHaveLength(1); far.tidy(); expect(b.inFile()).toEqual(['t']); b.m.now += 1
    expect(far.all()).toEqual([]); expect(far.get('t')).toBeUndefined(); expect(b.inFile()).toEqual(['t']); far.tidy(); expect(b.inFile()).toEqual([])
    far.sent({ ...words, at: b.m.now }); b.m.now += TALK_KEEP_MS; b.opens(); expect(b.inFile()).toEqual([])
  })
  it('is at most of 256 messages, the oldest go first', () => {
    const b = bench(), far = b.opens(); for (let n = 0; n <= TALK_KEEP_MAX; n++) far.sent({ ...words, task: `t-${String(n)}` })
    const tasks = far.all().map(({ task }) => task); expect(tasks).toHaveLength(256); expect([tasks[0], tasks.at(-1)]).toEqual(['t-1', 't-256'])
  })
  it('holds as much of the words as is told of them', () => {
    const b = bench(), far = b.opens(); far.sent({ ...words, text: 'x'.repeat(16_001) }); far.answered('t', 'y'.repeat(201)); const { text, cut, answer } = far.get('t')!
    expect([text.length, cut, answer?.text.length, answer?.cut]).toEqual([16_000, true, 200, true]); expect(only({ far: [far.get('t')!] })).toMatchObject({ cut: true, receipt: { cut: true } })
  })
  it('of a file that somebody else has written only what is such a message is taken; one that cannot be read is told of, without a word of it', () => {
    const b = bench(); b.opens().sent(words)
    writeFileSync(b.path, JSON.stringify({ t: { ...words, answer: { at: 'x', text: 'y' } }, a: 1, b: null, c: { ...words, at: 'soon' }, d: { ...words, text: 7 }, e: { ...words, peer: undefined } })); expect(b.opens().all()).toEqual([words]); expect(b.warned).toEqual([])
    writeFileSync(b.path, 'the boss said: twelve'); expect(b.opens().all()).toEqual([]); expect(b.warned).toHaveLength(1); expect(b.warned[0]).not.toContain('boss')
  })
})
