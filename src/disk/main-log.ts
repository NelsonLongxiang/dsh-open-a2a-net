/** Only the authority owns these append-only records. An acceptance lives
 * inside its main revision, so one publication installs both facts. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, invalid, isCommit, missing } from './address.ts'
import { names, record } from './catalog.ts'
import { createRecord, History, type Saved } from './history.ts'
import type { Pin } from './layerfs.ts'
import { removesFile, type ChangeList } from './main-delta.ts'
import { digest } from './outbox.ts'

export const mainRef = { member: 'internal', piece: 'main' } as const
export interface Anchor { version: string; order: number }
export interface Source { member: string; piece: string; version: string }
export interface Proposal {
  proposal: string
  team: string
  proposedBy: string
  proposer: string
  proposedAt: number
  base: Anchor
  source: Source
  sourceTree: string
  changes: ChangeList
  operation: 'publish' | 'restore'
  changeDigest: string
}
export interface Acceptance {
  request: string
  proposal: string
  proposedBy: string
  source: Source
  acceptedBy: string
  acceptedBySeat: string
  approvedBy?: string
  restoredFrom?: string
  changeDigest: string
  changes: ChangeList
}
export interface Rejection {
  request: string
  proposal: string
  state: 'rejected'
  decidedBy: string
  decidedAt: number
  currentMain: string
  reason: string
  paths?: string[]
}
/** The private request binding never needs to leave the ledger. */
export function rejection(row: Rejection) {
  const { proposal, state, decidedBy, decidedAt, currentMain, reason, paths } = row
  return { proposal, state, decidedBy, decidedAt, currentMain, reason,
    ...(paths && { paths: paths.slice(0, 64), conflictCount: paths.length }) }
}
export function describe(p: Proposal) {
  return { proposal: p.proposal, proposedBy: p.proposedBy, proposedAt: p.proposedAt, operation: p.operation,
    baseMain: p.base.version, source: p.source, changeCount: p.changes.length,
    changeDigest: p.changeDigest, needsApproval: removesFile(p.changes) }
}
export function accepted(row: Saved) {
  const decision = row.publication?.accepted
  if (!decision || !isCommit(row.publication?.basedOn) || !decision.proposal || !decision.acceptedBy ||
      !decision.proposedBy || !Array.isArray(decision.changes) || !isCommit(decision.source?.version) ||
      (removesFile(decision.changes) && !decision.approvedBy)) throw new DiskError('unresolved')
  return { state: 'accepted' as const, proposal: decision.proposal, version: row.commit, previous: row.publication.basedOn,
    source: decision.source, proposedBy: decision.proposedBy, acceptedBy: decision.acceptedBy,
    order: row.order, acceptedAt: row.savedAt, changeDigest: decision.changeDigest,
    ...(decision.approvedBy && { approvedBy: decision.approvedBy }),
    ...(decision.restoredFrom && { restoredFrom: decision.restoredFrom }) }
}
function id(value: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) invalid()
  return value + '.json'
}
async function optional(file: string) {
  return record(file, Number.MAX_SAFE_INTEGER).catch(err => {
    if (err.code !== 'ENOENT') throw err
  })
}

export class MainLog {
  readonly root: string
  readonly history: History
  constructor(directory: string, readonly team: string, readonly seed: Pin) {
    this.root = join(directory, 'main')
    this.history = new History(this.root)
  }

  async prepare() {
    for (const name of ['versions', 'pending', 'conflicts', 'proposals', 'rejected']) {
      const dir = join(this.root, name)
      await mkdir(dir, { recursive: true })
    }
  }

  async head() {
    const last = await this.history.latest(mainRef)
    if (last) accepted(last)
    return { pin: last ?? this.seed, anchor: { order: last?.order ?? 0, version: last?.commit ?? this.seed.commit } }
  }

  async pin(anchor: Anchor): Promise<Pin> {
    const target = anchor.order === 0 ? this.seed : await this.history.number(mainRef, anchor.order)
    if (anchor.version !== target.commit) throw new DiskError('unresolved')
    return target
  }

  async target(version: string) {
    return version === this.seed.commit ? this.seed : this.history.at(mainRef, version)
  }

  async revisions() {
    const result: Saved[] = []
    if (!await this.history.latest(mainRef)) return result
    for await (const row of this.history.versions()) {
      const applied = accepted(row)
      if (row.member !== mainRef.member || row.piece !== mainRef.piece ||
          applied.previous !== (row.previous ?? this.seed.commit)) throw new DiskError('unresolved')
      result.push(row)
    }
    return result
  }

  async add(fields: Omit<Proposal, 'changeDigest'>): Promise<Proposal> {
    if (!fields.changes.length) invalid()
    const value = { ...fields, changeDigest: digest(fields) }
    await createRecord(join(this.root, 'proposals', id(fields.proposal)), value)
    return value
  }

  async proposal(proposal: string): Promise<Proposal> {
    const result: Proposal = await optional(join(this.root, 'proposals', id(proposal))) ?? missing()
    const { changeDigest, ...details } = result
    if (result.proposal !== proposal || result.team !== this.team || digest(details) !== changeDigest ||
        !Array.isArray(result.changes) || !result.changes.length) throw new DiskError('unresolved')
    return result
  }

  async list() {
    const list: Proposal[] = []
    for (const name of await names(join(this.root, 'proposals'), true)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new DiskError('unresolved')
      list.push(await this.proposal(name.slice(0, -5)))
    }
    return list.sort((a, b) => b.proposedAt - a.proposedAt || a.proposal.localeCompare(b.proposal))
  }

  async outcome(p: Proposal, rows: Saved[]) {
    const done = rows.filter(r => r.publication?.accepted?.proposal === p.proposal)
    const no: Rejection | undefined = await optional(join(this.root, 'rejected', id(p.proposal)))
    if (done.length > 1 || (no && (no.state !== 'rejected' || !no.reason || no.proposal !== p.proposal || done.length))) {
      throw new DiskError('unresolved')
    }
    if (!done[0]) return no
    const result = accepted(done[0])
    if (result.changeDigest !== p.changeDigest) throw new DiskError('unresolved')
    return result
  }

  async reject(request: string, proposal: string, decidedBy: string, currentMain: string, reason: string, paths?: string[]) {
    const row: Rejection = { request, proposal, state: 'rejected', decidedBy, decidedAt: Date.now(), currentMain,
      reason, ...(paths && { paths }) }
    await createRecord(join(this.root, 'rejected', id(proposal)), row)
    return rejection(row)
  }
}
