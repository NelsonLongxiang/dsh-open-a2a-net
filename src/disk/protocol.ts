/** #1789. A member is derived from the verified origin, never a wire argument. */
import { DiskError, isCommit, isHandoff, pieceName, type Refusal } from './address.ts'

const fields = {
  look: ['at', 'find', 'check'],
  write: ['at', 'text', 'ifVersion', 'message'],
  open: ['piece', 'from', 'ifVersion'],
  save: ['work', 'message'],
  close: ['work'],
  publish: ['piece', 'version'],
  review: ['proposal', 'view', 'cursor'],
  accept: ['proposal'],
  reject: ['proposal', 'reason'],
  restore: ['version', 'ifVersion'],
}
type Header = { team: string; requestId: string }
export type MainAction =
  | { act: 'publish'; piece: string; version: string }
  | { act: 'review'; proposal?: string; view?: 'history'; cursor?: string }
  | { act: 'accept'; proposal: string }
  | { act: 'reject'; proposal: string; reason: string }
  | { act: 'restore'; version: string; ifVersion: string }
export type Action = Header & (
  | MainAction
  | { act: 'look'; at?: string; find?: string; check?: string }
  | { act: 'write'; at: string; text: string; ifVersion: string | null; message?: string }
  | { act: 'open'; piece: string; from?: string; ifVersion?: string | null }
  | { act: 'save'; work: string; message?: string }
  | { act: 'close'; work: string }
)
export type Principal = { handle: string; publicKey: string; home?: string; site?: string }
export type Response = { ok: true; act: Action['act']; team: string; requestId: string; caller: string; [field: string]: unknown }
  | { ok: false; code: Failure; next: string; requestId?: string; check?: string; pending?: boolean; paths?: string[]; last?: string; attempt?: string
      kept?: { at: string; version: string }; pendingId?: string; delivery?: 'waiting' | 'uncertain' }

// The size of one signed JSON request. Larger files are edited in the real folder.
export const requestBytes = 256 * 1024

type Failure = Refusal | 'duplicate' | 'too-large'
const help: Record<Failure, string> = {
  'not-found': 'Check the team, membership, published identity and disk address.',
  invalid: 'Check the action arguments. Do not supply an author, executable or filesystem path.',
  blocked: 'Move the listed files outside the shared folder first.',
  dirty: 'Save the listed changes or move them to a safe place before closing.',
  conflict: 'Look up the current version. Keep the local draft or save its contents separately.',
  busy: 'Keep the folder open and check active editors.',
  unavailable: 'Check the drive and service on the host. Keep the old folder and look up the last saved version.',
  unresolved: 'Keep the original request ID and attempt. For write or save, use look with check set to the original request ID. Never repeat the edit under a new ID, even if no file is visible.',
  duplicate: 'That request ID was already reserved. Check its result before making a new request.',
  'too-large': 'Use a smaller request or edit the file in a real folder.',
  oversize: 'Keep the draft. The signed transfer is larger than this trial supports.',
  pending: 'Edits are waiting on this machine. Keep the draft and use the original save ID after reconnecting.',
  'owner-unverified': '这位现在还核不了。The host cannot verify the named project owner.',
  'approval-required': 'A deletion requires the named project owner’s approval for this proposal, change list and current main version.',
  quota: 'The team disk has reached its space budget. Keep the draft. Ask the owner to check disk usage and the team limit.',
}
export function refused(code: Failure, requestId?: string, error?: DiskError): Response {
  return { ok: false, code, next: help[code], ...(requestId && { requestId }),
    ...(error?.last && { last: error.last }), ...(error?.attempt && { attempt: error.attempt }),
    ...(error?.paths.length && { paths: error.paths }) }
}

const uuid = (id: unknown) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
const reviewId = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
const validVersion = (s: unknown) => s === null || isCommit(s)
const text = (s: unknown): s is string => typeof s === 'string' && !!s && !s.includes('\0')
export function parseAction(data: unknown): Action | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  const row = data as Record<string, unknown>
  const { act, team, requestId } = row
  if (!text(team) || !text(act) || !Object.hasOwn(fields, act) || !uuid(requestId)) return
  const allowed = ['team', 'act', 'requestId', ...fields[act as keyof typeof fields]]
  if (Object.keys(row).some(k => !allowed.includes(k))) return
  if (row.message !== undefined && !text(row.message)) return
  switch (act) {
    case 'look':
      if (row.check !== undefined && (!uuid(row.check) || row.at !== undefined || row.find !== undefined)) return
      if ((row.at !== undefined && !text(row.at)) || (row.find !== undefined && (!text(row.find) || !text(row.at)))) return
      break
    case 'write':
      if (!text(row.at) || typeof row.text !== 'string' || !validVersion(row.ifVersion)) return
      break
    case 'open':
      if (row.from !== undefined && !text(row.from)) return
      if (row.ifVersion !== undefined && !validVersion(row.ifVersion)) return
      try { pieceName(row.piece as string) } catch { return }
      break
    case 'save':
    case 'close':
      if (!text(row.work) || (!/^[a-f0-9]{32}$/.test(row.work) && !isHandoff(row.work))) return
      break
    case 'publish':
      try { pieceName(row.piece as string) } catch { return }
      if (!isCommit(row.version)) return
      break
    case 'review':
      if (row.view !== undefined && (row.view !== 'history' || row.proposal !== undefined)) return
      if (row.proposal !== undefined && !reviewId(row.proposal)) return
      if (row.cursor !== undefined && !reviewId(row.cursor)) return
      break
    case 'accept':
      if (!reviewId(row.proposal)) return
      break
    case 'reject':
      if (!reviewId(row.proposal) || !text(row.reason) || !row.reason.trim() || row.reason.length > 1024) return
      break
    case 'restore':
      if (!isCommit(row.version) || !isCommit(row.ifVersion) || row.version === row.ifVersion) return
      break
    default: return
  }
  return data as Action
}
