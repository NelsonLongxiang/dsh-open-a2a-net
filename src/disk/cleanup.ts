/**
 * Only the host that owns a mounted editor may accept its final release.
 * The user request has one durable answer. The queue observes that same
 * volume independently and never submits another save or user request.
 */
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, isCommit, type Piece } from './address.ts'
import { ensure, identity, names, record } from './catalog.ts'
import { createRecord, nonce, savedHere, type Lease } from './history.ts'
import type { Holder } from './layerfs.ts'
import { digest } from './outbox.ts'
import { parseAction } from './protocol.ts'

export interface CloseOwner { requestId: string; requestedAt: number; running(): boolean }
export interface Cleanup extends Piece {
  team: string; work: string; workspace: string; stamp: string; version: string
  state: 'queued' | 'closing' | 'changed' | 'unknown' | 'closed'
  requestId: string; requestedAt: number; heldBy: Holder; confirmedAt: number | null
  nextAt: number; delay: number
}
const first = 2000
const maximum = 30_000
const holder = new Set(['root-directory', 'directory', 'file', 'unknown'])
const workFile = /^[a-f0-9]{32}\.json$/
const terminalFile = /^([a-f0-9]{32})\.([a-f0-9-]{36})\.json$/
const active = (root: string) => join(root, 'cleanup')
const history = (root: string) => join(active(root), 'finished')

function checked(row: Cleanup, work: string, team: string) {
  ensure(row?.team === team && row.work === work && /^[a-f0-9]{32}$/.test(work))
  ensure(parseAction({ team, act: 'close', requestId: row.requestId, work }))
  identity(row)
  ensure(isCommit(row.version) && /^host:[a-f0-9]{64}$/.test(row.workspace) && /^[a-f0-9]{168}$/.test(row.stamp))
  ensure(holder.has(row.heldBy) && ['queued', 'closing', 'changed', 'unknown', 'closed'].includes(row.state))
  ensure(Number.isSafeInteger(row.requestedAt) && row.requestedAt > 0 && Number.isSafeInteger(row.nextAt))
  ensure(Number.isSafeInteger(row.delay) && row.delay >= first && row.delay <= maximum)
  ensure(row.state === 'closed' ? Number.isSafeInteger(row.confirmedAt) && row.confirmedAt! >= row.requestedAt : row.confirmedAt === null)
  return row
}

async function read(path: string, work: string, team: string): Promise<Cleanup> {
  const { row, hash } = await record(path, 16 * 1024)
  ensure(hash === digest(row))
  return checked(row, work, team)
}

async function folder(path: string, create = false) {
  if (create) await mkdir(path, { recursive: true })
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return false
  ensure(info.isDirectory() && !info.isSymbolicLink())
  return true
}

export async function pendingCleanup(root: string, team: string, work: string) {
  ensure(/^[0-9a-f]{32}$/.test(work))
  if (!await folder(active(root))) return
  try { return await read(join(active(root), work + '.json'), work, team) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
}

export function owns(row: Cleanup, draft: Lease) {
  return !draft.copy && draft.member === row.member && draft.piece === row.piece &&
    draft.drive.workspace === row.workspace && draft.drive.branch === 'work-' + row.work && !draft.drive.readOnly &&
    draft.seen === row.version && savedHere(row.work, draft)
}

export async function enqueue(root: string, team: string, work: string, draft: Lease, stamp: string, heldBy: Holder, owner: CloseOwner) {
  const { member, piece, drive, saved } = draft
  const { requestedAt, requestId } = owner
  const row = checked({ team, work, member, piece, workspace: drive.workspace, stamp, version: saved.commit,
    state: 'queued', requestId, requestedAt, heldBy, confirmedAt: null, nextAt: Date.now() + first, delay: first }, work, team)
  ensure(owns(row, draft) && owner.running())
  ensure(await folder(active(root), true))
  if (!owner.running()) throw new DiskError('unavailable')
  await createRecord(join(active(root), work + '.json'), { row, hash: digest(row) })
  if (!owner.running()) throw new DiskError('unresolved')
  return { state: 'queued' as const, requestId, heldBy, requestedAt }
}

// Each team has one owner, with the same per-directory admission as foreground
// operations. Do not overwrite an unrelated record, including a newer close.
export async function transition(root: string, job: Cleanup, state: Cleanup['state'], heldBy = job.heldBy) {
  const path = join(active(root), job.work + '.json')
  const now = Date.now()
  const delay = state === 'queued' ? Math.min(job.delay * 2, maximum) : job.delay
  const row = checked({ ...job, state, heldBy, delay, nextAt: now + delay,
    confirmedAt: state === 'closed' ? now : null }, job.work, job.team)
  const part = path + '.' + nonce() + '.part'
  ensure(await folder(active(root)))
  ensure(digest(await read(path, job.work, job.team)) === digest(job))
  await writeFile(part, JSON.stringify({ row, hash: digest(row) }), { flag: 'wx', mode: 0o600, flush: true })
  await rename(part, path)
  return row
}

export async function archive(root: string, job: Cleanup) {
  ensure(job.state === 'closed' || job.state === 'changed')
  ensure(await folder(active(root)))
  ensure(await folder(history(root), true))
  const src = join(active(root), job.work + '.json')
  const to = join(history(root), job.work + '.' + job.requestId + '.json')
  ensure(digest(await read(src, job.work, job.team)) === digest(job))
  const exists = await lstat(to).catch(error => { if (error.code !== 'ENOENT') throw error })
  ensure(!exists)
  await rename(src, to)
}

export async function* openCleanups(root: string, team: string, strict = true) {
  for (const name of await names(active(root), true)) {
    if (!workFile.test(name)) continue
    try { yield await read(join(active(root), name), name.slice(0, 32), team) }
    catch (error) {
      // A finished job may have moved between enumeration and opening.
      // Inspection also visits the archive. Absence never proves closure.
      if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

export function evidence(row: Cleanup, now = Date.now()) {
  const { requestId, version, heldBy, requestedAt, confirmedAt } = row
  const elapsedMs = Math.max(0, (confirmedAt ?? now) - requestedAt)
  return { requestId, version, state: row.state === 'closing' ? 'unknown' : row.state, heldBy,
    requestedAt, confirmedAt, elapsedMs, overdue: confirmedAt === null && elapsedMs >= 600_000 }
}

export async function inspectCleanup(root: string) {
  ensure(await folder(root))
  const { team, format, cache } = await record(join(root, 'team.json'), 65536)
  ensure(typeof team === 'string' && team.length > 0 && format === 1 && cache === undefined)
  const rows = new Map<string, ReturnType<typeof evidence>>()
  for await (const row of openCleanups(root, team)) rows.set(row.work + row.requestId, evidence(row))
  for (const name of await names(history(root), true)) {
    const match = terminalFile.exec(name)
    if (!match) continue
    const row = await read(join(history(root), name), match[1]!, team)
    ensure(row.requestId === match[2] && (row.state === 'closed' || row.state === 'changed'))
    rows.set(row.work + row.requestId, evidence(row))
  }
  return [...rows.values()].sort((a, b) => a.requestedAt - b.requestedAt)
}
