/** One append-only sequence per member and piece. The NTFS link installs a complete record or loses the race. */
import { createHash, randomBytes } from 'node:crypto'
import { link, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, isCommit, missing, type Piece } from './address.ts'
import type { Pin, Volume } from './layerfs.ts'

export function nonce(): string { return randomBytes(16).toString('hex') }
export interface Lease extends Piece {
  drive: Volume
  seen: string | null
  saved: Pin
}
export interface Intent extends Piece {
  work?: string
  order: number
  previous: string | null
  attempt: string
  message: string
  branch: string
  base: string
  workspace: string
}
export interface Saved extends Piece, Pin {
  work?: string
  order: number
  previous: string | null
  attempt: string
  message: string
}

function code(error: unknown): string | undefined { return (error as NodeJS.ErrnoException).code }

async function create(file: string, value: unknown): Promise<void> {
  const part = file + '.' + nonce() + '.part'
  await writeFile(part, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true })
  try { await link(part, file) } finally { await unlink(part) }
}
function slot({ member, piece }: Piece): string {
  return createHash('sha256').update(JSON.stringify([member, piece])).digest('hex')
}

export class History {
  readonly #versions: string
  readonly #pending: string
  readonly #open: string
  readonly #conflicts: string
  constructor(root: string) {
    this.#versions = join(root, 'versions')
    this.#pending = join(root, 'pending')
    this.#open = join(root, 'open')
    this.#conflicts = join(root, 'conflicts')
  }

  async initialize(): Promise<void> {
    await mkdir(this.#versions)
    await mkdir(this.#pending)
    await mkdir(this.#open)
    await mkdir(this.#conflicts)
  }

  async remember(work: string, lease: Lease): Promise<void> {
    await create(join(this.#open, work + '.json'), lease)
  }

  // Resume only the original owner's exact workspace. Saved versions from a
  // different editor must never silently rebase this one.
  async resume(member: string, work: string): Promise<Lease> {
    if (typeof work !== 'string' || !/^[0-9a-f]{32}$/.test(work)) missing()
    let lease: Lease
    try { lease = JSON.parse(await readFile(join(this.#open, work + '.json'), 'utf8')) } catch (err) {
      if (code(err) === 'ENOENT') missing()
      throw err
    }
    if (lease.member !== member || lease.drive.branch !== 'work-' + work || lease.drive.readOnly !== false) missing()
    let row = await this.latest(lease)
    while (row && row.commit !== lease.seen) {
      if (row.work === work) return { ...lease, saved: row, seen: row.commit }
      row = row.order > 1 ? await this.#read(slot(lease), row.order - 1) : undefined
    }
    return lease
  }

  async forget(work: string): Promise<void> {
    await unlink(join(this.#open, work + '.json'))
  }

  async #read(key: string, order: number): Promise<Saved> {
    const row: Saved = JSON.parse(await readFile(join(this.#versions, key, order + '.json'), 'utf8'))
    if (slot(row) !== key || row.order !== order || !isCommit(row.commit) || !/^[a-f0-9]{32}$/.test(row.attempt)
      || row.branch !== 'v-' + row.attempt) throw new DiskError('unresolved')
    return row
  }

  async #head(key: string): Promise<Saved | undefined> {
    let files: string[]
    try { files = await readdir(join(this.#versions, key)) } catch (err) {
      if (code(err) === 'ENOENT') return
      throw err
    }
    const complete = files.filter(f => !f.endsWith('.part'))
    if (complete.some(f => !/^[1-9]\d*\.json$/.test(f) || Number.parseInt(f, 10) > complete.length)) {
      throw new DiskError('unresolved')
    }
    return complete.length ? this.#read(key, complete.length) : undefined
  }

  async list(): Promise<Saved[]> {
    const heads: Saved[] = []
    for (const key of await readdir(this.#versions)) {
      if (!/^[0-9a-f]{64}$/.test(key)) throw new DiskError('unresolved')
      const head = await this.#head(key)
      if (head) heads.push(head)
    }
    return heads
  }

  async latest(ref: Piece): Promise<Saved | undefined> { return this.#head(slot(ref)) }

  async at(ref: Piece, version?: string): Promise<Saved> {
    let row = await this.latest(ref) ?? missing()
    while (version !== undefined && row.commit !== version) {
      if (row.order === 1) missing()
      const before = await this.#read(slot(ref), row.order - 1)
      if (row.previous !== before.commit) throw new DiskError('unresolved')
      row = before
    }
    return row
  }

  async expect(ref: Piece, version: string | null): Promise<Saved | undefined> {
    const head = await this.latest(ref)
    if ((head?.commit ?? null) !== version) throw new DiskError('conflict', { last: head?.commit })
    return head
  }

  async begin(record: Intent): Promise<void> {
    // A second save can have the same predecessor and slot as an earlier one
    // whose reply was lost. Record the observed order across process restarts.
    let sequence = 1
    for (const prior of await this.#records(record)) sequence = Math.max(sequence, prior.sequence + 1)
    if (!Number.isSafeInteger(sequence)) throw new DiskError('unresolved')
    await create(join(this.#pending, record.attempt + '.json'), { ...record, sequence })
  }

  async #records(contender?: Intent) {
    const pending: { intent: Intent; sequence: number }[] = []
    for (const file of await readdir(this.#pending)) {
      if (file.endsWith('.part')) continue
      let record: Intent & { sequence?: number }
      try { record = JSON.parse(await readFile(join(this.#pending, file), 'utf8')) } catch (err) {
        // A new save ranks only identifiable contenders. A completed row may
        // disappear after readdir. Recovery still checks every remaining row.
        if (contender && (code(err) === 'ENOENT' || err instanceof SyntaxError)) continue
        throw err
      }
      if (contender && (record?.member !== contender.member || record.piece !== contender.piece || record.order !== contender.order)) continue
      const { sequence = 0, ...intent } = record
      if (!Number.isSafeInteger(sequence) || sequence < 0) throw new DiskError('unresolved')
      if (!/^[a-f0-9]{32}\.json$/.test(file) || file !== intent.attempt + '.json'
        || intent.branch !== 'v-' + intent.attempt || !isCommit(intent.base) || !Number.isSafeInteger(intent.order)
        || intent.order < 1 || !/^host:[a-f0-9]{64}$/.test(intent.workspace)) throw new DiskError('unresolved')
      pending.push({ intent, sequence })
    }
    return pending
  }

  async pending(): Promise<Intent[]> {
    // Recover predecessors first. In a contested slot, try the latest observed
    // save first. Concurrent contenders still have to win the one atomic link.
    const records = await this.#records()
    records.sort((a, b) => a.intent.order - b.intent.order || b.sequence - a.sequence)
    return records.map(row => row.intent)
  }

  async finish(record: Intent): Promise<void> {
    await unlink(join(this.#pending, record.attempt + '.json')).catch(err => {
      if (code(err) !== 'ENOENT') throw err
    })
  }

  async retain(intent: Intent, commit: string): Promise<void> {
    const file = join(this.#conflicts, intent.attempt + '.json')
    const record = { ...intent, commit }
    try { await create(file, record) } catch (err) {
      if (code(err) !== 'EEXIST' || await readFile(file, 'utf8') !== JSON.stringify(record)) throw err
    }
    await this.finish(intent)
  }

  async publish(intent: Intent, commit: string): Promise<Saved> {
    const { member, piece, order, previous, attempt, message, branch, work } = intent
    const row: Saved = { member, piece, order, previous, attempt, message, branch, commit, work }
    const key = slot(row)
    const dir = join(this.#versions, key)
    await mkdir(dir, { recursive: true })
    const current = await this.#head(key)
    if (order > (current?.order ?? 0) + 1 || !isCommit(commit)) throw new DiskError('unresolved')
    if (order === (current?.order ?? 0) + 1 && previous !== (current?.commit ?? null)) {
      throw new DiskError('conflict', { last: current?.commit })
    }
    try { await create(join(dir, order + '.json'), row) } catch (err) {
      if (code(err) !== 'EEXIST') throw err
      const winner = await this.#read(key, order)
      if (winner.attempt !== attempt || winner.commit !== commit) {
        throw new DiskError('conflict', { last: winner.commit, attempt })
      }
      return winner
    }
    return row
  }
}
