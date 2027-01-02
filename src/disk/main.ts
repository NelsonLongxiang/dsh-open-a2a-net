/** Main is a host-owned sequence of immutable LayerFS snapshots. A member
 * only gets a private fork and cannot submit a main branch name or a patch. */
import { DiskError, invalid, missing } from './address.ts'
import { fingerprint } from './changes.ts'
import { allowText, scan } from './files.ts'
import type { History, Saved } from './history.ts'
import type { Pin } from './layerfs.ts'
import { assertTree, compareTrees, mergedTree, overlaps, removesFile, visible } from './main-delta.ts'
import { accepted, describe, MainLog, rejection, type Acceptance, type Anchor, type Proposal } from './main-log.ts'
import { MainRoles, seat, type MainAuthority, type OwnerAction, type OwnerPreview, type Seat } from './main-roles.ts'
import { digest } from './outbox.ts'
import type { Action, MainAction, Principal } from './protocol.ts'
import { stageReviewed, type Summary } from './publication.ts'

type Request = Extract<Action, MainAction>
export interface Installation {
  log: MainLog
  accepted: Acceptance
  check(): void
}
interface Ports {
  members: History
  read<T>(pin: Pin, use: (dir: string) => Promise<T>): Promise<T>
  commit(base: Pin, decision: Installation, fill: (dir: string, full: boolean) => Promise<Summary>): Promise<Saved>
  admit(): void
  enrolled(handle: string): boolean
  budget(bytes: number): Promise<void>
}

function page<T>(scope: unknown, values: T[], cursor?: string) {
  const token = (i: number) => digest([scope, i])
  const start = cursor === undefined ? 0 : values.findIndex((_, i) => token(i) === cursor) + 1
  if (cursor !== undefined && !start) invalid()
  const items = values.slice(start, start + 64)
  return { items, nextCursor: start + items.length < values.length ? token(start + items.length - 1) : null }
}

export class MainDesk {
  readonly roles: MainRoles
  constructor(readonly log: MainLog, authority: MainAuthority, private readonly ports: Ports) {
    this.roles = new MainRoles(log.root, log.team, authority, () => ports.admit())
  }

  async initialize() {
    this.roles.roster()
    this.ports.admit()
    await this.log.prepare()
    await this.roles.initialize()
  }

  /** The browser owner sees only the holder and the deletion being considered, never file data. */
  async preview(action: OwnerPreview) {
    const current = await this.roles.current()
    const holder = current?.holder ?? this.roles.roster().lead ?? null
    const { anchor } = await this.log.head()
    const info = { holder, revision: current?.revision ?? 0, expectedMain: anchor.version }
    if (!action.proposal) return info
    const p = await this.log.proposal(action.proposal)
    if (!removesFile(p.changes) || await this.log.outcome(p, await this.log.revisions())) missing()
    return { ...info, ...describe(p),
      ...page([action.team, anchor.version, p.changeDigest], p.changes.map(visible), action.cursor) }
  }

  async decide(action: OwnerAction, person: string) {
    if (action.team !== this.log.team || !person || this.roles.roster().projectOwner !== person) missing()
    this.ports.admit()
    if (action.act === 'set-holder') return this.roles.assign(action, person)
    await this.initialize()
    if ((await this.log.history.pending()).length) throw new DiskError('unresolved')
    const p = await this.log.proposal(action.proposal)
    const { anchor } = await this.log.head()
    if (action.expectedMain !== anchor.version || action.changeDigest !== p.changeDigest || !removesFile(p.changes) ||
        await this.log.outcome(p, await this.log.revisions())) throw new DiskError('conflict', { last: anchor.version })
    this.ports.admit()
    await this.roles.approval(action, person)
    return { proposal: p.proposal, state: 'approved', expectedMain: anchor.version, changeDigest: p.changeDigest }
  }

  // Reconstruct a lost response from immutable, signed-request-bound records.
  // This path must not mount a volume, apply a change, or send another Commit.
  async recall(who: Principal, action: Exclude<Request, { act: 'review' }>) {
    this.ports.admit()
    this.roles.roster()
    const actor = seat(who)
    const request = digest([action.team, actor.binding, action.requestId])
    const named = action.act === 'publish' || action.act === 'restore' ? request : action.proposal
    const p = await this.log.proposal(named)
    if (action.act === 'publish' || action.act === 'restore') {
      if (p.proposer !== actor.binding || p.operation !== action.act || p.source.version !== action.version) missing()
      if (action.act === 'publish') return { ...describe(p), state: 'pending' }
      if (removesFile(p.changes)) return { ...describe(p), state: 'pending', expectedMain: p.base.version }
    }
    const rows = await this.log.revisions()
    const decision = await this.log.outcome(p, rows)
    if (!decision) throw new DiskError('unresolved')
    if (decision.state === 'accepted') {
      const row = rows.find(item => item.commit === decision.version)
      const receipt = row?.publication?.accepted
      if (!receipt || receipt.acceptedBySeat !== actor.binding || receipt.request !== request) missing()
      return decision
    }
    if (decision.request !== request || decision.decidedBy !== actor.handle) missing()
    return rejection(decision)
  }

  #currentAuthor(p: Proposal) {
    return this.ports.enrolled(p.proposedBy) &&
      this.roles.authority.enrolled?.(p.team, { handle: p.proposedBy, binding: p.proposer }) !== false
  }

  async run(who: Principal, action: Request) {
    const actor = seat(who)
    if (action.team !== this.log.team) missing()
    this.roles.roster()
    if (action.act === 'review') return this.#review(actor, action)
    await this.initialize()
    const request = digest([action.team, actor.binding, action.requestId])
    if (action.act === 'publish') {
      const saved = await this.ports.members.at({ member: actor.handle, piece: action.piece }, action.version)
      const base = saved.publication?.baseMain
      if (!base || saved.publication?.publisher !== actor.binding) missing()
      const source = { member: actor.handle, piece: saved.piece, version: saved.commit }
      const p = await this.#prepare(actor, base, source, saved, request, 'publish')
      return { ...describe(p), state: 'pending' }
    }

    if (!await this.roles.holds(actor)) missing()
    const { pin, anchor } = await this.log.head()
    const rows = await this.log.revisions()
    if ((await this.log.history.pending()).length) throw new DiskError('unresolved')
    if (action.act === 'restore') {
      if (action.ifVersion !== anchor.version) throw new DiskError('conflict', { last: anchor.version })
      const restore = await this.log.target(action.version)
      const source = { member: actor.handle, piece: 'main', version: restore.commit }
      const p = await this.#prepare(actor, anchor, source, restore, request, 'restore')
      if (removesFile(p.changes)) return { ...describe(p), state: 'pending', expectedMain: anchor.version }
      return this.#install(actor, p, pin, restore, request)
    }
    const p = await this.log.proposal(action.proposal)
    const result = await this.log.outcome(p, rows)
    if (result) throw new DiskError('conflict', { last: anchor.version })
    if (action.act === 'reject') {
      allowText('reason', action.reason)
      if (!action.reason.trim() || action.reason.length > 1024) invalid()
      this.ports.admit()
      return this.log.reject(request, p.proposal, actor.handle, anchor.version, action.reason.trim())
    }
    await this.log.pin(p.base)
    const conflicts = overlaps(p.changes, rows.filter(r => r.order > p.base.order).map(r => r.publication!.accepted!.changes))
    if (conflicts.length || (p.operation === 'restore' && anchor.version !== p.base.version)) {
      this.ports.admit()
      return this.log.reject(request, p.proposal, actor.handle, anchor.version,
        'Main changed. Reopen from the current main version and save a new version.', conflicts)
    }
    if (!this.#currentAuthor(p)) missing()
    const source = p.operation === 'restore' ? await this.log.target(p.source.version)
      : await this.ports.members.at(p.source, p.source.version)
    if (p.operation === 'publish' && (source as Saved).publication?.publisher !== p.proposer) missing()
    return this.#install(actor, p, pin, source, request)
  }

  async #prepare(actor: Seat, base: Anchor, source: Proposal['source'], pin: Pin, proposal: string, operation: Proposal['operation']) {
    const before = await this.ports.read(await this.log.pin(base), scan)
    const saved = await this.ports.read(pin, scan)
    const changes = compareTrees(before, saved)
    const fields = { proposal, operation, team: this.log.team, proposedBy: actor.handle, proposer: actor.binding,
      proposedAt: Date.now(), source, sourceTree: fingerprint(saved), changes, base }
    await this.ports.budget(Buffer.byteLength(JSON.stringify(fields)) + 128)
    this.ports.admit()
    return this.log.add(fields)
  }

  async #install(actor: Seat, p: Proposal, pin: Pin, source: Pin, request: string) {
    const approvedBy = removesFile(p.changes)
      ? await this.roles.approval({ act: 'approve-delete', team: this.log.team, proposal: p.proposal,
        expectedMain: pin.commit, changeDigest: p.changeDigest }) : undefined
    if (removesFile(p.changes) && !approvedBy) throw new DiskError('approval-required')
    const decision: Acceptance = { request, proposal: p.proposal, changeDigest: p.changeDigest, changes: p.changes,
      proposedBy: p.proposedBy, acceptedBy: actor.handle, acceptedBySeat: actor.binding, source: p.source,
      ...(approvedBy && { approvedBy }), ...(p.operation === 'restore' && { restoredFrom: p.source.version }) }
    const check = () => {
      this.ports.admit()
      const policy = this.roles.roster()
      if (!this.#currentAuthor(p) || (approvedBy && (policy.projectOwner !== approvedBy ||
          this.roles.authority.canVerify?.(approvedBy) === false))) missing()
    }
    await this.ports.budget(Buffer.byteLength(JSON.stringify(decision)))
    if (!await this.roles.holds(actor)) missing()
    check()
    const result = await this.ports.commit(pin, { log: this.log, accepted: decision, check }, async (target, full) => {
      const current = await scan(target)
      return this.ports.read(source, async root => {
        const saved = await scan(root)
        assertTree(saved, p.sourceTree)
        const desired = mergedTree(current, saved, p.changes)
        if (fingerprint(current) === fingerprint(desired)) invalid()
        return stageReviewed(root, target, current, saved, desired, full)
      })
    })
    if (result.publication?.accepted?.proposal !== p.proposal) throw new DiskError('unresolved')
    return accepted(result)
  }

  async #review(actor: Seat, action: Extract<Request, { act: 'review' }>) {
    const { anchor } = await this.log.head()
    const rows = await this.log.revisions()
    const pending = await this.log.history.pending().catch(err => {
      if (err.code !== 'ENOENT' || anchor.order !== 0) throw err
      return []
    })
    const unresolved = new Set(pending.map(item => item.publication?.accepted?.proposal ?? missing()))
    const state = (p: Proposal) => unresolved.has(p.proposal) ? 'unresolved' : 'pending'
    const main = { currentMain: anchor.version, revision: anchor.order, ...(pending.length && { unsettled: true }) }
    if (action.view === 'history') {
      const items: object[] = rows.map(accepted)
      items.push({ order: 0, version: this.log.seed.commit, state: 'initial' })
      return { ...main, ...page([action.team, anchor.version, 'history'], items, action.cursor) }
    }
    const holder = await this.roles.holds(actor)
    const canRead = (p: Proposal) => holder || p.proposer === actor.binding
    if (action.proposal) {
      const p = await this.log.proposal(action.proposal)
      if (!canRead(p)) missing()
      const decision = await this.log.outcome(p, rows)
      const summary = decision?.state === 'rejected' ? rejection(decision) : decision
      const conflicts = new Set(decision?.state === 'rejected' ? decision.paths : [])
      const changes = p.changes.map(change => ({ ...visible(change), ...(conflicts.has(change.path) && { conflict: true }) }))
      return { ...describe(p), state: state(p), ...summary,
        ...(decision?.state === 'rejected' && { rejectedAtMain: decision.currentMain }), ...main,
        ...page([action.team, p.changeDigest, decision?.state ?? state(p)], changes, action.cursor) }
    }
    const items = []
    for (const p of await this.log.list()) {
      if (!canRead(p)) continue
      const done = await this.log.outcome(p, rows)
      if (!done || p.proposer === actor.binding) items.push({ ...describe(p), state: done?.state ?? state(p) })
    }
    return { ...main, ...page([action.team, actor.binding, digest(items)], items, action.cursor) }
  }
}
