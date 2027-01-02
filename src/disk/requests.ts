/** Host-only request reservations. Never send a second mutation to LayerFS after a lost reply. */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { address, isCommit, missing, uri } from './address.ts'
import { createRecord, History, type Intent } from './history.ts'
import { refused, type Action, type Principal, type Response } from './protocol.ts'

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export interface PeerCall { site: string; fingerprint?: string; inspect?: boolean }
export type Reserve = () => Promise<void>
export type Admission = () => Promise<void | 'release-only'>

function ticket(directory: string, team: string, who: Principal, id: string, peer?: PeerCall) {
  const home = join(directory, 'requests')
  const slot = digest([team, who.handle, id])
  const by = digest([slot, who.publicKey, peer?.site])
  return { home, by, slot, pending: join(home, slot + '.intent'), receipt: join(home, slot + '.json'), target: join(home, slot + '.attempt') }
}

function requestMatch(who: Principal, action: Action, peer?: PeerCall) {
  const entries = Object.entries(action).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return digest(peer ? [who.publicKey, entries, peer.site, peer.fingerprint] : [who.publicKey, entries])
}

// A retained .copy is indistinguishable from a lost lease without the exact
// local close receipt. Keep only two hashes here, not another copy of its data.
export function copyCloseIndex(directory: string, work: string) {
  return join(directory, 'requests', digest(['copy-close', work]) + '.closed')
}
export function copyCloseStamp(work: string, authority: string, state: string, match: string, reply: Response) {
  return digest([work, authority, state, match, reply])
}

export async function indexClosedCopy(directory: string, authority: string, who: Principal,
  action: Extract<Action, { act: 'close' }>, state: string, reply: Response) {
  const { slot } = ticket(directory, action.team, who, action.requestId)
  const stamp = copyCloseStamp(action.work, authority, state, requestMatch(who, action), reply)
  await createRecord(copyCloseIndex(directory, action.work), { slot, stamp })
}

// Called by the host after the request was reserved, before the private branch's Commit.
// No file body, signing key, draft ID, drive path or credentials in this pointer.
export function trackEdit(directory: string, who: Principal, action: Action, peer?: PeerCall) {
  if (action.act !== 'write' && action.act !== 'save') return
  const { target, by } = ticket(directory, action.team, who, action.requestId, peer)
  return async ({ member, piece, order, attempt, previous }: Intent) => {
    if (member !== who.handle) missing()
    const path = action.act === 'write' ? address(action.team, member, action.at).path : ''
    await createRecord(target, { by, member, piece, order, attempt, previous, path })
  }
}

async function optional(file: string) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/** Only published metadata can complete an ambiguous result. No write, mount or recovery here. */
export async function inspectEdit(directory: string, who: Principal, team: string, id: string, peer?: PeerCall): Promise<Response> {
  const { by, pending, receipt, target } = ticket(directory, team, who, id, peer)
  const intent = await optional(pending)
  if (intent?.by !== by || (intent.act !== 'write' && intent.act !== 'save')) missing()
  const caller = who.handle
  const { act } = intent
  const answer: Response | undefined = await optional(receipt)
  if (answer && answer.requestId !== id) return refused('unresolved', id)
  if (answer?.ok) {
    if (answer.team !== team || answer.caller !== caller || answer.act !== act || !isCommit(answer.version) ||
        typeof answer.at !== 'string') return refused('unresolved', id)
    return answer
  }
  if (answer && answer.code !== 'unresolved') return answer
  const ref = await optional(target)
  if (!ref || ref.by !== by || ref.member !== caller || typeof ref.path !== 'string' ||
      typeof ref.piece !== 'string' || (answer?.attempt && answer.attempt !== ref.attempt)) return refused('unresolved', id)
  const result = await new History(directory).outcome(ref)
  const { attempt } = ref
  if (result.state === 'conflict') return { ...refused('conflict', id), attempt, last: result.last }
  if (result.state === 'unresolved') return { ...refused('unresolved', id), attempt, pending: result.pending }
  const { row } = result
  const at = uri(team, row, row.commit, ref.path)
  const divergent = row.publication?.divergent
  if (divergent) return { ...refused('conflict', id), attempt, last: divergent.left, kept: { at, version: row.commit } }
  return { ok: true, act, requestId: id, caller, team, member: row.member, piece: row.piece, at, version: row.commit, attempt }
}

export async function once(directory: string, who: Principal, action: Action,
  perform: (reserve?: Reserve) => Promise<Response>, verifyOpen: (work: string, path: string) => Promise<void>, peer?: PeerCall,
  replay?: () => Promise<Response>, beforeNew?: Admission, recallDecision?: () => Promise<Response>): Promise<Response> {
  if (action.act === 'look' || action.act === 'review') return perform()
  const { requestId, team } = action
  const { home, pending, receipt, by } = ticket(directory, team, who, requestId, peer)
  const match = requestMatch(who, action, peer)
  const previous = async (): Promise<Response> => {
    let recorded
    try { recorded = JSON.parse(await readFile(pending, 'utf8')) } catch (err) {
      if (peer?.inspect && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, act: action.act, team, requestId, caller: who.handle, unseen: true }
      }
      return refused('unresolved', requestId)
    }
    if (recorded.match !== match) return refused('duplicate', requestId)
    let answer: Response
    try {
      const saved: Response | undefined = await optional(receipt)
      const uncertain = !saved || (!saved.ok && saved.code === 'unresolved')
      if (uncertain && recorded.by === by && (action.act === 'write' || action.act === 'save')) {
        answer = await inspectEdit(directory, who, team, requestId, peer)
      } else if (uncertain && recallDecision) {
        // The original actor and the whole signed request already matched.
        // A decision can be recovered from the authoritative ledger without a second attempt.
        answer = await recallDecision()
      } else answer = saved ?? refused('unresolved', requestId)
    } catch { return refused('unresolved', requestId) }
    if (answer.requestId !== requestId) return refused('unresolved', requestId)
    if (answer.ok) {
      if (replay) {
        const fresh = await replay()
        if (!fresh.ok) return fresh
        if (fresh.unseen || (answer.act === 'open' && fresh.work !== answer.work)) return refused('unresolved', requestId)
      }
      if (answer.team !== team || answer.caller !== who.handle || answer.act !== action.act) return refused('unresolved', requestId)
      if (answer.act === 'open' && !peer) {
        if (typeof answer.work !== 'string' || typeof answer.path !== 'string') return refused('unresolved', requestId)
        await verifyOpen(answer.work, answer.path)
      }
    }
    return answer
  }
  if (peer?.inspect) {
    // Establish the host ledger, never a slot for a query. A first inspection is still unseen.
    await mkdir(home, { recursive: true })
    return previous()
  }
  let defer = false
  if (beforeNew) {
    // A full volume must still answer the same signed request. No directory or intent on refusal.
    const exists = await lstat(pending).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (exists) return previous()
    defer = await beforeNew() === 'release-only'
    if (defer && action.act !== 'close') return refused('quota', requestId)
  }
  // At capacity, guessed IDs and rejected closes cannot create unbounded request records.
  // The release path must still reserve the request before unmounting or contacting a peer.
  let reserved = false
  const reserve = async () => {
    await mkdir(home, { recursive: true })
    const edit = action.act === 'write' || action.act === 'save'
    await createRecord(pending, edit ? { match, by, act: action.act } : { match })
    reserved = true
  }
  if (!defer) {
    try { await reserve() } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return previous()
    }
  }
  const reply = await perform(defer ? reserve : undefined)
  if (!reserved) return reply.ok ? refused('unresolved', requestId) : reply
  // No input text, raw signature or caller key in the ledger. No inspection of filesystem content on replay.
  try { await createRecord(receipt, reply) } catch { return refused('unresolved', requestId) }
  return reply
}
