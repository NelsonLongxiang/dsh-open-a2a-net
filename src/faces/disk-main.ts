/** Sole adapter between the Canvas roster, a local browser owner and host-side disk decisions. */
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { CanvasStore } from '../canvas-store.ts'
import type { CliDepositStore } from '../cli-deposit.ts'
import { DiskError, invalid, isCommit, keys, missing } from '../disk/address.ts'
import { guest, owner } from '../disk/links.ts'
import { seat, type MainAuthority, type OwnerInput, type Seat } from '../disk/main-roles.ts'
import type { DiskNode } from '../disk/node.ts'
import { digest } from '../disk/outbox.ts'
import { bringsDelegate } from '../superagent/host/owner-proof.ts'

type Canvas = {
  home: string
  canvas(team: string): string | undefined
  members: Pick<CanvasStore, 'membersOf' | 'seatKeyOf' | 'cliHomeOf' | 'rolesOf'>
  deposits: Pick<CliDepositStore, 'heldKey'>
}
type Desk = Pick<DiskNode, 'decideMain'>
export type DiskOwnerAction = (req: IncomingMessage, body: unknown) => Promise<object>

// The host can attest its own signed-in human only. This public identifier does
// not grant a role. A team has to list it explicitly as its projectOwner.
export function localOwnerId(hostPublicKey: string) {
  if (!hostPublicKey) invalid()
  return 'dsh-owner:' + createHash('sha256').update(hostPublicKey).digest('hex')
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function parseSeat(value: unknown): Seat {
  const s = value as Seat
  keys(s, ['handle', 'binding'])
  if (typeof s.handle !== 'string' || !s.handle || !hash(s.binding)) invalid()
  return { handle: s.handle, binding: s.binding }
}

function parse(body: unknown): OwnerInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid()
  const row = body as Record<string, unknown>
  const { team, act, proposal, cursor, revision, expectedMain, changeDigest } = row
  if (row.action !== 'disk-main' || typeof team !== 'string' || !team) invalid()
  const base = ['action', 'team', 'act']
  if (act === 'inspect') {
    keys(row, [...base, 'proposal', 'cursor'])
    if ((proposal !== undefined && !hash(proposal)) || (cursor !== undefined && (!proposal || !hash(cursor)))) invalid()
    return { team, act, ...(proposal && { proposal }), ...(cursor && { cursor }) }
  }
  if (row.confirm !== true) invalid()
  if (act === 'set-holder') {
    keys(row, [...base, 'confirm', 'holder', 'expectedHolder', 'revision'])
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) invalid()
    return { team, act, revision, holder: parseSeat(row.holder),
      expectedHolder: row.expectedHolder === null ? null : parseSeat(row.expectedHolder) }
  }
  if (act === 'approve-delete') {
    keys(row, [...base, 'confirm', 'proposal', 'expectedMain', 'changeDigest'])
    if (!hash(proposal) || !isCommit(expectedMain) || !hash(changeDigest)) invalid()
    return { team, act, proposal, expectedMain, changeDigest }
  }
  return invalid()
}

export function diskMainOwner(canvas: Canvas, hostPublicKey: string, signedIn: (req: IncomingMessage) => boolean) {
  const file = join(canvas.home, 'a2a', 'shared-disks.json')
  const identity = localOwnerId(hostPublicKey)

  // A name is not a seat. Resolve the same full identity that the signed disk
  // route admits. A pinned, offline holder never falls through to the next member.
  function member(team: string, handle: string) {
    const name = canvas.canvas(team)
    if (!name || !canvas.members.membersOf(name).includes(handle)) return
    const local = canvas.deposits.heldKey(handle)
    const pinned = canvas.members.seatKeyOf(handle)
    const home = canvas.members.cliHomeOf(handle)
    if (!home) return local && (pinned === undefined || pinned === local) ? seat({ handle, publicKey: local }) : undefined
    const peer = guest(file, team, home)
    if (local || !peer || !Object.hasOwn(peer.members, handle)) return
    const key = peer.members[handle]
    if (key && (pinned === undefined || pinned === key)) return seat({ handle, publicKey: key, home, site: digest([home, peer.key, key]) })
  }

  const proofs = new WeakMap<object, { digest: string; req: IncomingMessage }>()
  function authenticated(req: IncomingMessage) {
    return req.method === 'POST' && /^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '') &&
      !bringsDelegate(req) && signedIn(req)
  }
  function present(action: OwnerInput, evidence: unknown) {
    const proof = evidence !== null && typeof evidence === 'object' ? proofs.get(evidence) : undefined
    return !!proof && proof.digest === digest(action) && authenticated(proof.req)
  }
  const authority: MainAuthority = {
    roster(team) {
      const name = canvas.canvas(team)
      if (!name || owner(file, team)) return
      const record = canvas.members.rolesOf(name)
      if (record) return { lead: record.lead ? member(team, record.lead) : undefined, projectOwner: record.projectOwner }
    },
    enrolled: (team, target) => member(team, target.handle)?.binding === target.binding,
    canVerify: who => who === identity,
    present,
    async confirm(action, evidence) {
      if (present(action, evidence)) return identity
    },
  }

  function control(disk: Desk): DiskOwnerAction {
    return async (req, body) => {
      const token = {}
      try {
        if (!authenticated(req)) return { ok: false, code: 'owner-proof', error: '请由宿主已登录的主人亲自确认。' }
        const action = parse(body)
        const team = action.team
        const roster = authority.roster(team) ?? missing()
        if (!roster.projectOwner) return { ok: false, code: 'approval-required', localOwner: identity,
          error: '团队名单尚未指定项目负责人。' }
        if (roster.projectOwner !== identity) return { ok: false, code: 'owner-unverified', error: '这位现在还核不了' }
        proofs.set(token, { digest: digest(action), req })
        const result = await disk.decideMain(action, token)
        if (action.act !== 'inspect') return { ok: true, ...result }
        const name = canvas.canvas(team) ?? missing()
        const candidates = canvas.members.membersOf(name).flatMap(handle => member(team, handle) ?? [])
        return { ok: true, localOwner: identity, candidates, ...result }
      } catch (error) {
        return { ok: false, code: error instanceof DiskError ? error.code : 'unresolved' }
      } finally {
        proofs.delete(token)
      }
    }
  }
  return { authority, control }
}
