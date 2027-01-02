/**
 * What the members of a team said to one another, for its owner to read: `GET /__dsh_a2a/user/team`.
 *
 * It is put together from what this host keeps of a message anyway: the ledger (who, when, how it ended), the kept words of
 * a delivery (`task-bodies.ts`) and the mailbox of a CLI, where it also stands when it was read and what was answered.
 * Only the words that went to a member on another host are kept here for it ({@link FarWords}).
 * @module @nelsonlongxiang/dsh-open-a2a-net/team-talk
 */
import { splitCanvasOwner } from './canvas-id.ts'
import { splitQualifiedMember } from './canvas-member.ts'
import type { CliMail } from './cli-deposit.ts'
import { answerIn, answerOf, words, type Answer } from './kept-answer.ts'
import { SessionFile } from './session-file.ts'
import { TRUSTED_PROOFS } from './superagent/a2a-watch.ts'
import type { TaskBody } from './task-bodies.ts'
import { TASK_DELIVERY_RETENTION_MS, type TaskDelivery } from './task-delivery.ts'
import { ARCHIVE_CAP, archivedEndedBy, SUMMARY_CAP, type ArchivedRecord, type TaskRecord } from './task-ledger-rows.ts'
import type { TeamMember } from './team-roster.ts'

/** The most of one message that is told, in characters. */
export const TALK_TEXT_MAX = 16_000
/** So long, and so many, words for other hosts are kept: as long as those of a delivery here. */
export const TALK_KEEP_MS = 72 * 60 * 60_000
export const TALK_KEEP_MAX = 256
/** So many messages one page holds at most, and when none is asked for. */
export const TALK_PAGE_MAX = 128
export const TALK_PAGE = 50

/** A message as one of the stores holds it. `to`: who has it, a session's id or a handle; `team`: the address it was sent to, when that is another. */
export interface Message {
  readonly task: string
  readonly at: number
  readonly from: string
  readonly to: string
  readonly team?: string
  readonly text: string
  readonly cut?: true
  readonly read?: number
  readonly answer?: Answer
  /** When it was put down here, if that was later than `at`. */
  readonly kept?: number
  /** It came over the wire, and nothing proved that `from` sent it. */
  readonly unproved?: true
}
/** One for a member on another host, and which host took it: whose receipt for it counts. */
export interface FarMessage extends Message { readonly peer: string; readonly peerKey?: string; readonly peerHost?: string }

const object = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
/** One as the file holds it; of what is none nothing is taken. */
const farIn = (value: unknown): FarMessage | undefined => {
  const { task, at, from, to, team, text, cut, answer, kept, peer, peerKey, peerHost } = object(value)
  return typeof task === 'string' && typeof at === 'number' && Number.isSafeInteger(at) && typeof from === 'string' && typeof to === 'string' && typeof text === 'string' && typeof peer === 'string' ? {
    task, at, from, to, peer, ...words(text, TALK_TEXT_MAX, cut === true), ...answerIn(answer),
    ...(typeof team === 'string' ? { team } : {}), ...(typeof kept === 'number' && Number.isSafeInteger(kept) ? { kept } : {}), ...(typeof peerKey === 'string' ? { peerKey } : {}), ...(typeof peerHost === 'string' ? { peerHost } : {}),
  } : undefined
}

/** The words that members of teams here sent to members on other hosts: of those the ledger has one line. */
export class FarWords {
  private readonly file: SessionFile<FarMessage>

  /**
   * @param path - the file, readable for this host's user only: it holds what members said.
   * @param warn - told of a file that could not be read or written, without a word of what it holds.
   */
  constructor(path: string, warn: (message: string) => void, private readonly now: () => number = () => Date.now()) {
    this.file = new SessionFile<FarMessage>({ path, what: 'what teams said', warn, read: farIn })
    this.tidy()
  }

  /**
   * One that arrived there, or may have. The first under a number stays, for the day in which the number means that one.
   * @param answer - what came back at once; under a number that is another's it is left out.
   */
  sent({ text, ...message }: Omit<FarMessage, 'cut' | 'answer' | 'read' | 'kept'>, answer?: string): void {
    const before = this.get(message.task)
    if (before === undefined || this.now() - before.at >= TASK_DELIVERY_RETENTION_MS) this.file.replace([...this.lasting().filter(([task]) => task !== message.task), [message.task, { ...message, ...words(text, TALK_TEXT_MAX), kept: this.now() }] as const].slice(-TALK_KEEP_MAX))
    const kept = this.get(message.task)
    if (answer !== undefined && kept?.from === message.from && kept.peer === message.peer) this.answered(message.task, answer)
  }

  /** What was answered to it. The last one counts. */
  answered(task: string, text: string): void {
    const message = this.get(task)
    if (message !== undefined) this.file.set(task, { ...message, answer: answerOf(text, this.now()) })
  }

  get(task: string): FarMessage | undefined { const message = this.file.get(task); return message !== undefined && this.lasts(message) ? message : undefined }
  all(): readonly FarMessage[] { return this.lasting().map(([, message]) => message) }

  /** Takes out what is over: called now and then, never by a look. */
  tidy(): void { const left = this.lasting(); if (left.length < this.file.size) this.file.replace(left) }

  private lasts({ at }: FarMessage): boolean { return this.now() - at < TALK_KEEP_MS }
  private lasting(): Array<readonly [string, FarMessage]> { return [...this.file].filter(([, message]) => this.lasts(message)) }
}

/** A message in a team, and what became of it. */
export interface Said {
  /** When anything of it changed last: what comes later than the last one somebody has read is new to them. */
  readonly seq: number
  readonly task: string
  /** One sentence of the owner's to several members: the same at each of them. */
  readonly said?: string
  readonly at: number
  /** `host`: from the workbench of a host, or a script there. `unproved`: it only says it is `name`, and nothing proved it. */
  readonly from: { readonly handle?: string; readonly name: string; readonly kind: 'agent' | 'host' | 'owner'; readonly unproved?: true }
  readonly to: { readonly handle: string; readonly name: string }
  readonly text: string
  readonly cut?: true
  /** `waiting` until it was read, then `taken`; `done` with its receipt; `dead`: nothing comes of it any more, `why` says how that came; `unsure`, of what the owner said to several: nobody can tell now. */
  readonly state: 'waiting' | 'taken' | 'done' | 'dead' | 'unsure'
  readonly why?: 'cancelled' | 'abandoned' | 'evicted' | 'failed' | 'no-receipt'
  readonly taken_at?: number
  readonly done_at?: number
  readonly receipt?: Answer
}

export interface TalkSources {
  /** The open rows of the ledger, and those of its archive. */
  readonly rows: readonly TaskRecord[]
  readonly archived: readonly ArchivedRecord[]
  /** What the stores hold, each store's oldest first. */
  readonly kept: readonly Message[]
  /** What is known of the delivery of a task into a session here. */
  readonly delivery: (task: string) => Pick<TaskDelivery, 'state' | 'sessionId' | 'changedAt'> | undefined
}

/** The line in front of what comes to a mailbox from another host: to which address it was sent stands there, too. */
const HEADER = /^\[A2A direct\] \(task [^)\n]*\)[^\n]*\(routed to ([^)\n]*)\) sent:\n\n?/
const HANDLE = /^[^/\s]+\/[0-9a-f]{8}(?:[0-9a-f]{8})?$/i
const plain = (label: string): string => splitQualifiedMember(label)?.handle ?? label

export const fromBodies = (bodies: readonly TaskBody[]): Message[] => bodies.map(({ taskId: task, receiver: to, truncated, at, from, text, team, unproved, read, answer }) => ({
  task, at, from, to, ...words(text, TALK_TEXT_MAX, truncated), ...(team !== undefined ? { team } : {}), ...(unproved === true ? { unproved } : {}), ...(read !== undefined ? { read } : {}), ...(answer !== undefined ? { answer } : {}),
}))
/** A mailbox gives its newest first. What came from the workbench to this one alone is nobody's in the team, and a receipt is no message. */
export const fromMail = (handle: string, mail: readonly CliMail[]): Message[] => mail.toReversed().flatMap(({ task_id: task, receipt_for: receipt, host, at, from, text, truncated, proof, read_at: read, answer }) => {
  if (task === undefined || receipt !== undefined || host === true) return []
  // Only what came over the wire has that line; in the words of a member here it would be the member's own.
  const head = proof === 'in-process' ? null : HEADER.exec(text)
  return [{ task, at, from, to: handle, ...words(text.slice(head?.[0].length ?? 0), TALK_TEXT_MAX, truncated === true), ...(head?.[1] !== undefined ? { team: head[1] } : {}), ...(proof !== undefined && !TRUSTED_PROOFS.has(proof) ? { unproved: true as const } : {}), ...(read !== undefined ? { read } : {}), ...(answer !== undefined ? { answer } : {}) }]
})

const first = (...times: ReadonlyArray<number | undefined>): number | undefined => { const all = times.filter(time => time !== undefined); return all.length === 0 ? undefined : Math.min(...all) }

/**
 * What was said in a team: everything sent to the team itself, whoever sent it, and what one member sent to another.
 * A message from one member to another that are both on other hosts never passes this one.
 */
export function talkOf(team: { readonly name: string; readonly team: string; readonly members: readonly TeamMember[] }, { rows, archived, kept, delivery }: TalkSources): Said[] {
  const members = new Map(team.members.flatMap(one => [one.handle, ...(one.session === undefined ? [] : [one.session])].map(id => [id, one] as const)))
  const open = new Map(rows.map(row => [row.taskId, row])), ended = new Map(archived.map(old => [old.taskId, old])), texts = new Map<string, Message[]>()
  for (const one of kept) { const all = texts.get(one.task); if (all === undefined) texts.set(one.task, [one]); else all.push(one) }
  // How one ended that is older than what a full archive begins with may have been told there, and is not any more.
  const reaches = archived.length < ARCHIVE_CAP ? 0 : Math.min(...archived.map(({ resolvedAt }) => resolvedAt))

  return [...new Set([...open.keys(), ...ended.keys(), ...texts.keys()])].flatMap((task): Said[] => {
    const row = open.get(task), past = row === undefined ? ended.get(task) : undefined, known = row ?? past, inbound = known?.direction === 'inbound'
    // What a bridge of DSH's own teams carried is not A2A's.
    if (known?.sender?.kind === 'bridge') return []
    // A number is the sender's to choose, and may be used again: the ledger says whose counts and when that was. What they said under it after that had ended is another message, of which it knows nothing.
    const names = known === undefined ? undefined : (inbound ? [known.auth?.caller ?? known.peer.replace(/^local:/, '')] : [known.sender?.id, known.sender?.face]).flatMap(name => name === undefined || name === '' ? [] : [plain(name)]), doubted = known?.auth !== undefined && !TRUSTED_PROOFS.has(known.auth.proof)
    // Nor is it theirs what somebody who only says it was them sent under it: the words count that are as well proved as the row.
    const like = ({ unproved }: Message): boolean => known === undefined || inbound && known.auth === undefined || (unproved === true) === doubted
    const mine = (texts.get(task) ?? []).filter(one => (names === undefined || names.includes(plain(one.from))) && like(one)).sort((a, b) => a.at - b.at), again = past && mine.findLast(({ at }) => at > past.resolvedAt)
    const old = again === undefined ? past : undefined, one = row ?? old
    // Where the ledger says nothing the first under a number has it, and of what that one said the last counts.
    const its = again ?? (one === undefined ? mine.findLast(({ from, unproved }) => from === mine[0]!.from && unproved === mine[0]!.unproved) : mine.sort((a, b) => Math.abs(a.at - one.startedAt) - Math.abs(b.at - one.startedAt))[0])
    const at = first(one?.startedAt, its?.at), label = names?.[0] ?? (its && plain(its.from))
    if (at === undefined || label === undefined || label === '' || one === undefined && its?.answer === undefined && at < reaches) return []
    const host = !inbound && one?.sender?.kind === 'host', unproved = !host && (one?.auth !== undefined ? !TRUSTED_PROOFS.has(one.auth.proof) : its?.unproved === true)
    // Whoever only says it is a member is none: what it says to one of them is not the team's, and what it says to the team is told as such.
    const by = host || unproved ? undefined : members.get(label), agent = !host && (by !== undefined || HANDLE.test(label))

    const address = splitCanvasOwner(one?.team ?? its?.team ?? '').team, toTeam = address.includes('/canvas/')
    // Another host may have a team of the same name: what went there stayed there.
    if (toTeam && (address !== team.team || one?.direction === 'outbound' && one.peer !== 'local' && (one.forwarded === true || one.deliveredTo === undefined))) return []
    const places = [its?.to, one?.deliveredTo, ...(toTeam ? [] : [address])].flatMap(place => place === undefined || place === '' ? [] : [plain(place)])
    const member = places.map(place => members.get(place)).find(found => found !== undefined)
    if (!toTeam && (by === undefined || member === undefined)) return []
    const handle = places.find(place => HANDLE.test(place)), to = member !== undefined ? { handle: member.handle, name: member.name } : handle !== undefined ? { handle, name: handle } : { handle: team.team, name: team.name }

    const sent = delivery(task), lost = sent !== undefined && (sent.state === 'cancelled' || sent.state === 'failed') && (members.get(sent.sessionId) === member && member !== undefined || places.includes(sent.sessionId)) ? sent.state : undefined
    const owed = one !== undefined && one.receiptExpected !== false, end = old && archivedEndedBy(old)
    // Whoever sent it has taken it back: what comes after that does not change it. A row that nobody waited for is put away in the same way.
    const over = end === 'cancelled' || end === 'abandoned' && owed ? end : undefined
    const accepted = old !== undefined && (end === 'receipt' || end === 'echo' || end === 'evicted' && old.lateReceiptAt === old.resolvedAt) ? old : undefined
    // For what only showed that it was done the ledger has words of its own, which nobody said.
    const booked = accepted?.summary && end !== 'echo' ? { at: accepted.resolvedAt, ...words(accepted.summary, SUMMARY_CAP, accepted.summary.length >= SUMMARY_CAP) } : undefined
    // Where a receipt is owed the ledger alone says whether it came; else the later of both counts, as an answer may come at once and its receipt after it.
    const answer = owed ? undefined : its?.answer, receipt = over !== undefined ? undefined : answer !== undefined && answer.at > (booked?.at ?? -1) ? answer : booked
    const done = over !== undefined ? undefined : receipt?.at ?? accepted?.resolvedAt
    const why = done !== undefined ? undefined : over ?? lost ?? (!owed ? undefined : end === 'evicted' ? old?.outcome === 'expired' ? 'no-receipt' : end : row?.status === 'dead' ? 'no-receipt' : undefined)
    const taken = first(its?.read, one?.acknowledgedAt)
    return [{
      seq: Math.max(...[at, its?.kept, taken, done, row?.deadAt, old?.resolvedAt, lost === undefined ? undefined : sent?.changedAt].filter(time => time !== undefined)),
      task, at,
      from: unproved ? { name: label, kind: 'agent', unproved } : agent ? { handle: by?.handle ?? label, name: by?.name ?? label, kind: 'agent' } : { name: label, kind: 'host' },
      to,
      // The line of the ledger is the last choice: nobody knows whether there was more.
      ...(its !== undefined ? { text: its.text, ...(its.cut === true ? { cut: true as const } : {}) } : words(one?.brief ?? '', TALK_TEXT_MAX, true)),
      state: done !== undefined ? 'done' : why !== undefined ? 'dead' : taken !== undefined || row?.consumed === true ? 'taken' : 'waiting',
      ...(why !== undefined ? { why } : {}),
      ...(taken !== undefined ? { taken_at: taken } : {}),
      ...(done !== undefined ? { done_at: done } : {}),
      ...(receipt !== undefined ? { receipt } : {}),
    }]
  })
}

/**
 * One page of it, the oldest change first.
 * @param after - what was read up to: everything that changed later, `limit` of it at most, and never one of two that changed in the same moment. Left out, or from a clock that is ahead of this one: the newest.
 * @returns the messages, and what to ask with next. One that changed just now comes once more.
 */
export function talkPage(all: readonly Said[], { after, limit, now }: { readonly after?: number; readonly limit: number; readonly now: number }): { seq: number; messages: Said[] } {
  const from = after !== undefined && after <= now ? after : undefined
  const due = all.filter(({ seq }) => from === undefined || seq > from).sort((a, b) => a.seq - b.seq || a.at - b.at)
  if (from === undefined) { const messages = due.slice(-limit); return { seq: Math.max(0, Math.min(messages.at(-1)?.seq ?? 0, now - 1)), messages } }
  const last = due[limit - 1]?.seq, messages = last === undefined ? due : due.filter(({ seq }) => seq <= last)
  return { seq: Math.max(from, Math.min(messages.at(-1)?.seq ?? from, now - 1)), messages }
}
