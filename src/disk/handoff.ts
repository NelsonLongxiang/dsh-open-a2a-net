/** Authority-local work issued by the exact lease that a terminal opened. No network grant operation. */
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { teamOf, uuid } from '../terminal/protocol.ts'
import { DiskError, isCommit, isHandoff, missing, type Piece } from './address.ts'
import type { ChangeSet } from './changes.ts'
import { createRecord, nonce } from './history.ts'
import type { Pin } from './layerfs.ts'
import { digest } from './outbox.ts'
import { refused, type Principal } from './protocol.ts'

export const diskNotice = '接手的人能把这里的内容存成他自己的一版'

// A trusted, in-process stop result, never deserialized from a client request. The terminal
// supplies its *last successful* take under its queue, not the nominated or last verified user.
type Transfer =
  | { via: 'named'; nominee: string }
  | { via: 'idle'; idleMs: number; requiredMs: number }

export interface StopRef { address: string; requestId: string }

export type StopResult = StopRef & Transfer & {
  work: string
  opener: string
  by: Principal
  hand: Principal
  epoch: number
  reason: string
  leftovers?: readonly unknown[]
}

function eligible(stop: StopResult, actor: Principal) {
  if (stop.via === 'named') return stop.nominee === actor.handle
  return stop.via === 'idle' && Number.isSafeInteger(stop.requiredMs) && stop.requiredMs > 0
    && Number.isSafeInteger(stop.idleMs) && stop.idleMs >= stop.requiredMs
}

interface Frozen extends Piece {
  baseMain?: import('./main-log.ts').Anchor
  work: string
  holder: string
  saved: Pin
  delta: ChangeSet
}

function owner(team: string, person: Principal) {
  return digest([team, person.handle, person.publicKey, person.home, person.site])
}

/** A failed cleanup leaves the original lease pinned. Only a new explicit, clean stop may finish it. */
export function stopHandler(team: string, opener: string, original: string,
  verify: (actor: Principal) => Promise<boolean>,
  capture: (actor: Principal, current: () => boolean) => Promise<{ work: string; piece: string; openedFrom: string }>,
  remember: (actor: Principal, ref: StopRef, work: string) => Promise<void>) {
  // The same mounted work can outlive several terminals. Bind once, at start, never on stop.
  let address: string | undefined
  let used = false
  function bindTerminal(value: string) {
    if (address !== undefined || typeof value !== 'string' || teamOf(value) !== team) missing()
    address = value
  }
  async function stopped(stop: StopResult, current: () => boolean = () => true) {
    try {
      if (used || !address || stop.address !== address || stop.work !== original || stop.opener !== opener) missing()
      if (stop.reason !== 'closed' ||
        (stop.leftovers !== undefined && (!Array.isArray(stop.leftovers) || stop.leftovers.length !== 0))) {
        return { ok: false as const, code: 'cleanup-unconfirmed' as const, next: '终端还没停干净' }
      }
      used = true
      const actor = { ...stop.by }
      const ref = { address, requestId: stop.requestId }
      if (typeof ref.requestId !== 'string' || !uuid.test(ref.requestId)) missing()
      if (!actor.handle || !actor.publicKey || actor.handle === opener || !Number.isSafeInteger(stop.epoch) ||
        stop.epoch < 2 || !eligible(stop, actor) ||
        owner(team, actor) !== owner(team, stop.hand) || !current() || !await verify(actor) || !current()) missing()
      const draft = await capture(actor, current)
      if (!current() || !await verify(actor) || !current()) missing()
      await remember(actor, ref, draft.work)
      if (!current() || !await verify(actor) || !current()) missing()
      return { ok: true as const, ...draft }
    } catch (error) {
      return error instanceof DiskError ? refused(error.code, undefined, error) : refused('unresolved')
    }
  }
  return { bindTerminal, stopped }
}

/** Store a private delta, not a mutable path. Only a later, explicit save can publish it. */
export class Handoffs {
  readonly #path: string
  readonly #receipts: string
  readonly #team: string
  constructor(directory: string, team: string) {
    this.#path = join(directory, 'handoffs')
    this.#receipts = join(directory, 'stop-receipts')
    this.#team = team
  }

  async issue(actor: Principal, base: Pin, delta: ChangeSet, allowed: () => boolean, baseMain?: Frozen['baseMain']) {
    const work = 'h-' + nonce()
    const piece = 'held-' + nonce().slice(0, 15)
    const saved = { branch: base.branch, commit: base.commit }
    const record: Frozen = { work, piece, member: actor.handle, holder: owner(this.#team, actor), saved, delta, ...(baseMain && { baseMain }) }
    await mkdir(this.#path, { recursive: true })
    if (!allowed()) missing()
    await createRecord(join(this.#path, work + '.json'), { record, hash: digest(record) })
    return { work, piece, openedFrom: saved.commit }
  }

  #slot(actor: Principal, { address, requestId }: StopRef) {
    if (typeof address !== 'string' || teamOf(address) !== this.#team
      || typeof requestId !== 'string' || !uuid.test(requestId)) missing()
    return digest([owner(this.#team, actor), address, requestId])
  }

  // Persist only a private pointer. A repeated, authenticated stop can never take another snapshot.
  async remember(actor: Principal, ref: StopRef, work: string) {
    const slot = this.#slot(actor, ref)
    if (!isHandoff(work)) missing()
    await mkdir(this.#receipts, { recursive: true })
    await createRecord(join(this.#receipts, slot + '.json'), { work, hash: digest([slot, work]) })
  }

  async receipt(actor: Principal, ref: StopRef) {
    const slot = this.#slot(actor, ref)
    const raw = await readFile(join(this.#receipts, slot + '.json'), 'utf8').catch(() => missing())
    const { work, hash } = JSON.parse(raw)
    if (!isHandoff(work) || hash !== digest([slot, work])) missing()
    const { record } = await this.open(actor, work)
    // The durable attempt fence also covers a commit whose answer is still unknown.
    const attempt = await lstat(join(this.#path, work + '.json.attempt')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (attempt) missing()
    return { work, piece: record.piece, openedFrom: record.saved.commit }
  }

  async open(actor: Principal, work: string) {
    if (!isHandoff(work)) missing()
    const file = join(this.#path, work + '.json')
    const raw = await readFile(file, 'utf8').catch(() => missing())
    const { record, hash }: { record: Frozen; hash: string } = JSON.parse(raw)
    if (record?.holder !== owner(this.#team, actor) || record.member !== actor.handle || record.work !== work) missing()
    if (hash !== digest(record) || !/^held-[a-f0-9]{15}$/.test(record.piece) || !isCommit(record.saved.commit)
      || !/^(?:seed|v-[a-f0-9]{32})$/.test(record.saved.branch)) throw new DiskError('unresolved')
    return {
      record,
      async reserve(attempt: string) {
        try { await createRecord(file + '.attempt', { attempt }) } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new DiskError('unresolved')
          throw error
        }
      },
      close: () => unlink(file),
    }
  }
}
