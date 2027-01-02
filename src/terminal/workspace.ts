/** In-process bridge to the authority's disk. No lease, source ID or proof comes from the terminal wire. */
import { originBodySha256 } from '../origin-claim.ts'
import { hideSecrets } from '../session-templates.ts'
import type { Principal } from './service.ts'
import type { End } from './ledger.ts'

export const workspaceNotice = '接手的人能把这里的内容存成他自己的一版'
export const notClean = '终端还没停干净'
export type Transfer =
  | { via: 'named'; nominee: string }
  | { via: 'idle'; idleMs: number; requiredMs: number }
export interface StopRef { address: string; requestId: string }
export type WorkspaceEnd = StopRef & Transfer & {
  work: string; opener: string; by: Principal; hand: Principal; epoch: number
  reason: End['reason']; leftovers: NonNullable<End['leftovers']>
  /** Recheck while pinning the draft. Invalid as soon as the disk callback settles. */
  current(): boolean
}

interface FolderLease {
  readonly root: string
  /** A public piece name supplied by the disk, never a directory or a private workspace number. */
  readonly piece?: string
  verify(actor: Principal): Promise<boolean>
  release(): void
}
export interface TerminalLease extends FolderLease {
  readonly notice: string
  bindTerminal(address: string): void
  stopped(event: WorkspaceEnd): unknown
}

/** A local folder-only lease pins the mount but has no transfer rights. The network face requires the full lease. */
export type DiskLease = TerminalLease | (FolderLease & { notice?: never; bindTerminal?: never; stopped?: never })

export interface TerminalWorkspaces {
  attach(team: string, opener: Principal, work: string): Promise<TerminalLease>
  stopReceipt(team: string, who: Principal, ref: StopRef): Promise<unknown>
}

/** A plug-in may be unloaded or replaced independently of an open terminal. Always keep its original lease. */
export function workspaceAccess(provider: () => TerminalWorkspaces | undefined) {
  return {
    provider,
    async attach(team: string, who: Principal, work: string) {
      const disk = provider()
      if (!disk) throw Error()
      const lease = await disk.attach(team, who, work)
      if (lease.notice !== workspaceNotice || typeof lease.bindTerminal !== 'function' || typeof lease.stopped !== 'function') {
        lease.release()
        throw Error()
      }
      return lease
    },
    async stopReceipt(team: string, who: Principal, ref: StopRef) { return provider()?.stopReceipt(team, who, ref) },
  }
}

export type Grant = { ok: true; work: string; piece: string; openedFrom: string }
  | { ok: false; code: 'not-found' | 'unresolved' | 'quota' | 'oversize' }
export const unresolved = (): Grant => ({ ok: false, code: 'unresolved' })

/** Copy only the three public-to-the-signer fields. Never serialize a provider's error, pathname or source. */
export function privateGrant(value: unknown): Grant {
  if (!value || typeof value !== 'object') return unresolved()
  const { ok, work, piece, openedFrom, code } = value as Record<string, unknown>
  if (ok === true && typeof work === 'string' && /^h-[a-f0-9]{32}$/.test(work)
    && typeof piece === 'string' && /^held-[a-f0-9]{15}$/.test(piece)
    && typeof openedFrom === 'string' && /^[a-f0-9]{66}$/.test(openedFrom)) return { ok, work, piece, openedFrom }
  if (ok === false && (code === 'not-found' || code === 'quota' || code === 'oversize')) return { ok, code }
  return unresolved()
}

/** The ledger stores only this private equality check. The disk, not the terminal, persists the grant. */
export function signer(who: Principal) {
  return originBodySha256(JSON.stringify([who.handle, who.publicKey, who.via?.home, who.via?.pairId]))
}

const snapshot = ({ handle, publicKey, via }: Principal): Principal =>
  ({ handle, publicKey, ...(via ? { via: { home: via.home, pairId: via.pairId } } : {}) })

export function bindWorkspace(lease: DiskLease, opener: string, work: string, active: () => boolean) {
  const piece = lease.piece
  // Same alphabet and length as the disk's pieceName. Older providers do not carry this label.
  const displayPiece = typeof piece === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/.test(piece)
    && piece !== work && hideSecrets(piece) === piece ? piece : null
  let last: { hand: Principal; epoch: number; transfer: Transfer } | undefined
  let released = false
  const current = () => !released && active()
  const verify = async (actor: Principal) => {
    try { return current() && await lease.verify(snapshot(actor)) === true && current() }
    catch { return false }
  }
  return {
    work, root: lease.root, notice: lease.notice, piece: displayPiece, verify, current,
    bind(address: string) { lease.bindTerminal?.(address) },
    release() {
      if (released) return
      released = true
      lease.release()
    },
    taken(who: Principal, epoch: number, transfer?: Transfer) {
      // Any real change of hand replaces the previous proof, including overrides and early departures.
      last = transfer && who.handle !== opener ? { hand: snapshot(who), epoch, transfer } : undefined
    },
    async finish(ref: StopRef, end: End, stopper: Principal, epoch: number, authorized: () => boolean,
      remember: (fingerprint: string) => void): Promise<Grant | undefined> {
      const take = last
      if (!lease.stopped || !take || epoch !== take.epoch || signer(take.hand) !== signer(stopper)) return
      const clean = end.reason === 'closed' && !end.leftovers?.length
      if (!authorized() || !await verify(stopper) || !authorized()) return clean ? { ok: false, code: 'not-found' } : undefined
      if (clean) remember(signer(stopper))
      let valid = clean
      try {
        const result = lease.stopped({
          ...ref, work, opener, by: snapshot(stopper), hand: snapshot(take.hand), epoch, ...take.transfer,
          reason: end.reason, leftovers: end.leftovers ?? [],
          current: () => valid && current() && authorized(),
        })
        // A synchronous callback must not leave a grant active for a queued microtask.
        const reply = typeof (result as PromiseLike<unknown> | undefined)?.then === 'function' ? await result : result
        if (clean && current() && authorized()) return privateGrant(reply)
      } finally { valid = false }
    },
  }
}
