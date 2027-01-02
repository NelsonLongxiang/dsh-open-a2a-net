/** Roster facts come from the host. No member method accepts a role, owner proof or key. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, invalid, isCommit, missing } from './address.ts'
import { names, record } from './catalog.ts'
import { createRecord } from './history.ts'
import { digest } from './outbox.ts'
import type { Principal } from './protocol.ts'

export interface Seat { handle: string; binding: string }
export function seat(who: Principal): Seat {
  return { handle: who.handle, binding: digest([who.handle, who.publicKey, who.home ?? null, who.site ?? null]) }
}

export interface MainRoster {
  /** Snapshot of the explicitly designated lead, even while offline. Never infer from list order. */
  lead?: Seat
  projectOwner?: string
}
export type OwnerAction = { team: string } & (
  | { act: 'approve-delete'; proposal: string; expectedMain: string; changeDigest: string }
  | { act: 'set-holder'; holder: Seat; expectedHolder: Seat | null; revision: number }
)
export interface OwnerPreview { act: 'inspect'; team: string; proposal?: string; cursor?: string }
export type OwnerInput = OwnerAction | OwnerPreview

export interface MainAuthority {
  roster(team: string): MainRoster | undefined
  /** Host-only: prove a specific person's fresh consent to this exact operation. */
  confirm?(request: Readonly<OwnerInput>, evidence: unknown): Promise<string | undefined>
  /** Optional host check at the decision boundary, including any wait in the capacity lane. */
  present?(request: Readonly<OwnerInput>, evidence: unknown): boolean
  canVerify?(person: string): boolean
  /** Verify the exact current roster entry (including the pinned identity) before assigning it. */
  enrolled?(team: string, holder: Seat): boolean
}
interface Holder { team: string; revision: number; holder: Seat; changedBy?: string }
const exact = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function valid(candidate: Seat | undefined): candidate is Seat {
  return !!candidate && typeof candidate.handle === 'string' && !!candidate.handle && exact(candidate.binding)
}

export class MainRoles {
  constructor(readonly root: string, readonly team: string, readonly authority: MainAuthority,
    private readonly admit: () => void) {}

  roster() { return this.authority.roster(this.team) ?? missing() }

  async current(): Promise<Holder | undefined> {
    const dir = join(this.root, 'holders')
    const files = await names(dir, true)
    if (files.some(k => !/^[1-9]\d*\.json$/.test(k) || Number.parseInt(k, 10) > files.length)) throw new DiskError('unresolved')
    if (files.length === 0) return
    const last: Holder = await record(join(dir, files.length + '.json'))
    if (last.team !== this.team || last.revision !== files.length || !valid(last.holder)) throw new DiskError('unresolved')
    return last
  }

  // Pin the first designated session. Disconnection, priority changes and a
  // later roster reordering cannot give another session this capability.
  async initialize() {
    const lead = this.roster().lead
    if (!valid(lead) || await this.current()) return
    const dir = join(this.root, 'holders')
    await mkdir(dir, { recursive: true })
    this.admit()
    if (this.roster().lead?.binding !== lead.binding) missing()
    await createRecord(join(dir, '1.json'), { team: this.team, revision: 1, holder: lead })
  }

  async holds(who: Seat) {
    const current = (await this.current())?.holder ?? this.roster().lead
    return current?.handle === who.handle && current.binding === who.binding
  }

  async assign(request: Extract<OwnerAction, { act: 'set-holder' }>, person: string) {
    const current = await this.current()
    const old = current?.holder ?? this.roster().lead ?? null
    if (request.team !== this.team || !valid(request.holder) ||
        !this.authority.enrolled?.(this.team, request.holder) || !person || this.roster().projectOwner !== person) missing()
    if (request.revision !== (current?.revision ?? 0) || request.expectedHolder?.handle !== old?.handle ||
        request.expectedHolder?.binding !== old?.binding || (old === null && request.expectedHolder !== null)) {
      throw new DiskError('conflict')
    }
    const dir = join(this.root, 'holders')
    await mkdir(dir, { recursive: true })
    const revision = request.revision + 1
    this.admit()
    if (!current && this.roster().lead?.binding !== old?.binding) throw new DiskError('conflict')
    if (this.roster().projectOwner !== person || !this.authority.enrolled?.(this.team, request.holder)) missing()
    await createRecord(join(dir, revision + '.json'), { team: this.team, revision, holder: request.holder, changedBy: person })
    return { revision, holder: request.holder.handle }
  }

  async approval(request: Extract<OwnerAction, { act: 'approve-delete' }>, person?: string): Promise<string | undefined> {
    const owner = this.roster().projectOwner
    if (!owner || !owner.trim() || (person !== undefined && person !== owner)) throw new DiskError('approval-required')
    if (this.authority.canVerify?.(owner) === false) throw new DiskError('owner-unverified')
    const { team, proposal, expectedMain, changeDigest } = request
    if (team !== this.team || !exact(proposal) || !exact(changeDigest) || !isCommit(expectedMain)) invalid()
    const value = { team, proposal, expectedMain, changeDigest, owner }
    const dir = join(this.root, 'approvals')
    const path = join(dir, digest(value) + '.json')
    if (person !== undefined) {
      await mkdir(dir, { recursive: true })
      this.admit()
      if (this.roster().projectOwner !== owner) missing()
      try { await createRecord(path, value) } catch (error) {
        // A previously recorded approval is valid only for these exact immutable fields.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const proof = await record(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (proof === undefined) return
    if (digest(proof) !== digest(value) || this.roster().projectOwner !== owner) throw new DiskError('unresolved')
    return owner
  }
}
