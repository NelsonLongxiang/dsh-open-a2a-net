/** One append-only sequence per member and piece. The NTFS link installs a complete record or loses the race. */
import { createHash, randomBytes } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, isCommit, missing, type Piece } from './address.ts'
import type { FileKind } from './file-kind.ts'
import type { Pin, Volume } from './layerfs.ts'
import type { Acceptance, Anchor } from './main-log.ts'

export function nonce(): string { return randomBytes(16).toString('hex') }
export interface Checkout extends Piece {
  baseMain?: Anchor
  peer: string
  seen: string | null
  saved: Pin
  from?: string
}
export interface Lease extends Piece {
  baseMain?: Anchor
  copy?: true
  drive: Volume
  seen: string | null
  saved: Pin & { tree?: string }
  unchanged?: { work: string; workspace: string; version: string }
}

/** A confirmed Save may reuse a pre-existing version. The older version's
 * author, work and creation time still belong to its original publisher. */
export function savedHere(work: string, draft: Lease) {
  const same = draft.unchanged
  return draft.saved.commit === draft.seen && ((draft.saved as Saved).work === work ||
    (same?.work === work && same.workspace === draft.drive.workspace && same.version === draft.seen))
}
export interface FileChange { path: string; kind: 'added' | 'modified' | 'deleted' }
export type FileRow = [path: string, kind: FileKind, sizeBytes: number] | [path: string, kind: 'deleted']
export interface FileIndex { full: boolean; rows: FileRow[] }
/** Only the private staging branch can supply these facts. Old records have no such evidence. */
export interface Publication {
  baseMain?: Anchor
  publisher?: string
  accepted?: Acceptance
  tree: string
  changes: FileChange[]
  changeCount: number
  basedOn: string
  index?: FileIndex
  divergent?: { piece: string; base: string | null; left: string }
}
export interface Intent extends Piece {
  publication?: Publication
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
  publication?: Publication
  savedAt?: number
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
export { create as createRecord }

export function slot({ member, piece }: Piece): string {
  return createHash('sha256').update(JSON.stringify([member, piece])).digest('hex')
}

// The owner can inspect individual slots across a gap without relaxing the writer's strict head checks.
export function checkedVersion(row: Saved, key: string, order: number) {
  if (slot(row) !== key || row.order !== order || !isCommit(row.commit) || !/^[a-f0-9]{32}$/.test(row.attempt)
    || row.branch !== 'v-' + row.attempt) throw new DiskError('unresolved')
  return row
}

export class History {
  readonly #versions: string
  readonly #pending: string
  readonly #open: string
  readonly #conflicts: string
  readonly #exports: string
  constructor(root: string) {
    this.#versions = join(root, 'versions')
    this.#pending = join(root, 'pending')
    this.#open = join(root, 'open')
    this.#conflicts = join(root, 'conflicts')
    this.#exports = join(root, 'checkouts')
  }

  async initialize(): Promise<void> {
    await mkdir(this.#versions)
    await mkdir(this.#pending)
    await mkdir(this.#open)
    await mkdir(this.#conflicts)
  }

  // Authority-issued references outlive a disconnect. Never accept a branch, base or author from a guest.
  async issue(work: string, record: Checkout) {
    await mkdir(this.#exports, { recursive: true })
    const { branch, commit } = record.saved
    await create(join(this.#exports, work + '.json'), { ...record, saved: { branch, commit } })
  }

  async recall(member: string, peer: string, work: string): Promise<Checkout> {
    if (!/^[0-9a-f]{32}$/.test(work)) missing()
    const file = join(this.#exports, work + '.json')
    const record: Checkout = JSON.parse(await readFile(file, 'utf8').catch(() => missing()))
    if (record.member !== member || record.peer !== peer) missing()
    try { await readFile(file + '.closed') } catch (err) {
      if (code(err) === 'ENOENT') return record
      throw err
    }
    missing()
  }

  async retire(member: string, peer: string, work: string) {
    await this.recall(member, peer, work)
    await create(join(this.#exports, work + '.json.closed'), { closed: true })
  }

  async remember(work: string, lease: Lease): Promise<void> {
    // Keep the pin and the comparison digest, not another copy of the version's file list and message.
    const { branch, commit } = lease.saved
    const tree = (lease.saved as Saved).publication?.tree
    await create(join(this.#open, work + '.json'), { ...lease, saved: { branch, commit, tree } })
  }

  // Called under the original editor's admission only after an explicit
  // unchanged Save. Update its private lease in place of creating history.
  async unchanged(work: string, draft: Lease, version: Saved) {
    if (draft.copy || version.commit !== draft.seen || version.member !== draft.member || version.piece !== draft.piece ||
      draft.drive.branch !== 'work-' + work || !/^[0-9a-f]{32}$/.test(work)) missing()
    if (savedHere(work, draft)) return
    const path = join(this.#open, work + '.json')
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) missing()
    const current: Lease = JSON.parse(await readFile(path, 'utf8'))
    if (current.copy || current.drive.workspace !== draft.drive.workspace || current.drive.path !== draft.drive.path ||
      current.drive.branch !== draft.drive.branch || current.drive.readOnly !== false || current.drive.commit !== draft.drive.commit ||
      current.member !== version.member || current.piece !== version.piece || current.seen !== version.commit) missing()
    current.saved = { branch: version.branch, commit: version.commit, tree: version.publication?.tree }
    current.unchanged = { work, workspace: draft.drive.workspace, version: version.commit }
    const part = path + '.' + nonce() + '.part'
    await writeFile(part, JSON.stringify(current), { flag: 'wx', mode: 0o600, flush: true })
    await rename(part, path)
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
    return checkedVersion(row, key, order)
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

  async *versions() {
    for (const head of await this.list()) {
      let row = head
      while (true) {
        yield row
        if (row.order === 1) {
          if (row.previous !== null) throw new DiskError('unresolved')
          break
        }
        const before = await this.#read(slot(head), row.order - 1)
        if (before.commit !== row.previous) throw new DiskError('unresolved')
        row = before
      }
    }
  }

  async latest(ref: Piece): Promise<Saved | undefined> { return this.#head(slot(ref)) }

  async number(ref: Piece, order: number): Promise<Saved> {
    if (!Number.isSafeInteger(order) || order < 1) missing()
    return this.#read(slot(ref), order)
  }

  async first(ref: Piece) {
    if (await this.latest(ref)) return this.#read(slot(ref), 1)
  }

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

  // A signed caller may have lost its reply after committing but before publication.
  // Use only the attempt's own slot. A matching head, path or file contents are insufficient.
  async outcome(ref: Pick<Intent, 'attempt' | 'member' | 'piece' | 'order' | 'previous'>) {
    const { attempt, member, piece, order, previous } = ref
    if (!/^[a-f0-9]{32}$/.test(attempt) || !Number.isSafeInteger(order) || order < 1 ||
        (previous !== null && !isCommit(previous))) throw new DiskError('unresolved')
    const same = (row: Intent | Saved) => row.member === member && row.piece === piece && row.order === order &&
      row.attempt === attempt && row.branch === 'v-' + attempt && row.previous === previous
    const entry = async (dir: string) => {
      try { return JSON.parse(await readFile(join(dir, attempt + '.json'), 'utf8')) } catch (err) {
        if (code(err) !== 'ENOENT') throw err
      }
    }
    const pending = await entry(this.#pending)
    if (pending && !same(pending)) throw new DiskError('unresolved')
    const head = await this.latest(ref)
    const row = head && head.order >= order ? await this.number(ref, order) : undefined
    const kept = await entry(this.#conflicts)
    if (kept) {
      if (!same(kept) || !isCommit(kept.commit) || !row || row.attempt === attempt) throw new DiskError('unresolved')
      return { state: 'conflict' as const, last: head!.commit }
    }
    if (row && same(row)) return { state: 'saved' as const, row }
    return { state: 'unresolved' as const, pending: !!pending }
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
    const row: Saved = { member, piece, order, previous, attempt, message, branch, commit, work,
      ...(intent.publication && { publication: intent.publication, savedAt: Date.now() }) }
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
