/** Host-only, per-directory accounting. No mount, contents, permanent report or maintenance call. */
import { lstat, opendir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError } from './address.ts'

const MiB = 1024 * 1024
export const defaultQuotaMiB = 256
export interface DiskLocation { directory: string; quotaMiB?: number }
export function thresholds(quotaMiB: unknown = defaultQuotaMiB) {
  if (typeof quotaMiB !== 'number' || !Number.isSafeInteger(quotaMiB) || quotaMiB < 1 ||
      !Number.isSafeInteger(quotaMiB * MiB)) throw new DiskError('invalid')
  const limitBytes = quotaMiB * MiB
  return { limitBytes, warningBytes: (limitBytes / 4) * 3, pauseBytes: (limitBytes / 8) * 7 }
}

const empty = () => ({ versions: 0, temporary: 0, workspaces: 0, handoffs: 0, outbox: 0,
  receipts: 0, records: 0, traces: 0, other: 0 })
type Breakdown = ReturnType<typeof empty>
type Group = keyof Breakdown
const groups = Object.keys(empty()) as Group[]
type Status = 'normal' | 'warning' | 'paused' | 'full'
export type Usage = ReturnType<typeof thresholds> & {
  measuredAt: string
  growthBytes: Breakdown | null
  since: string | null
  changedAt: string | null
} & (
  | { quotaState: Status; usedBytes: number; breakdown: Breakdown }
  | { quotaState: 'unknown'; usedBytes: null; breakdown: null }
)
export type Notify = (team: string, sample: Usage) => void

function category(name: string): Group {
  if (name.endsWith('.part') || /(?:-wal|-shm|-journal|\.tmp)$/.test(name)) return 'temporary'
  if (name.startsWith('root/home/trace/')) return 'traces'
  if (name.startsWith('root/home/store/') || name.startsWith('versions/') || name.startsWith('main/versions/')) return 'versions'
  if (name.startsWith('root/windows-winfsp/') && name.includes('/runtime/')) return 'workspaces'
  if (name.endsWith('.dpapi') || name.startsWith('requests/') || name.startsWith('stop-receipts/')) return 'receipts'
  if (name.startsWith('handoffs/') && name.endsWith('.json')) return 'handoffs'
  if (name.startsWith('open/') && name.endsWith('.copy')) return 'outbox'
  if (/^(?:open|pending|conflicts|checkouts|handoffs|cleanup|main|root)\//.test(name) || name === 'team.json') return 'records'
  return 'other'
}

// Measure logical bytes, including failed attempts and files unrecognized by this release.
// A missing or changing entry during traversal never becomes a zero-byte estimate.
async function count(directory: string, team: string) {
  const breakdown = empty()
  let usedBytes = 0
  const root = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!root) return { usedBytes, breakdown }
  if (!root.isDirectory() || root.isSymbolicLink()) throw new DiskError('unavailable')
  const marker = join(directory, 'team.json')
  const info = await lstat(marker)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 65536) throw new DiskError('unavailable')
  const record = JSON.parse(await readFile(marker, 'utf8'))
  if (record?.format !== 1 || record.team !== team) throw new DiskError('unavailable')
  async function walk(location: string, prefix: string) {
    for await (const entry of await opendir(location)) {
      const path = join(location, entry.name)
      const stat = await lstat(path)
      const name = prefix + entry.name.toLowerCase()
      if (stat.isSymbolicLink()) throw new DiskError('unavailable')
      if (stat.isDirectory()) { await walk(path, name + '/'); continue }
      if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0) {
        throw new DiskError('unavailable')
      }
      usedBytes += stat.size
      if (!Number.isSafeInteger(usedBytes)) throw new DiskError('unavailable')
      breakdown[category(name)] += stat.size
    }
  }
  await walk(directory, '')
  const end = await lstat(directory)
  if (end.isSymbolicLink() || root.dev !== end.dev || root.ino !== end.ino) throw new DiskError('unavailable')
  return { usedBytes, breakdown }
}

export function admit(usage: Usage, kind: 'open' | 'write' | 'mount', extra = 0) {
  if (usage.quotaState === 'unknown') throw new DiskError('unavailable')
  if (!Number.isSafeInteger(extra) || extra < 0) throw new DiskError('invalid')
  if (usage.quotaState === 'full' || (kind === 'open' && usage.quotaState === 'paused') ||
      extra > usage.limitBytes - usage.usedBytes) throw new DiskError('quota')
}

type Observation = { directory: string; sample: Usage }
type Scope = { measure(): Promise<Usage>; allow(kind: 'open' | 'write' | 'mount', extra?: number): Promise<void> }
export type CapacityScope = Scope

/** One host admits requests for the same root in order. Different teams do not wait for each other.
 * This is a soft admission budget. An already mounted editor can write outside this queue. */
export class Capacity {
  readonly #previous = new Map<string, Observation>()
  readonly #queue = new Map<string, Promise<void>>()
  readonly #notify?: Notify
  constructor(notify?: Notify) { this.#notify = notify }

  async #sample(team: string, where: DiskLocation): Promise<Usage> {
    const { directory } = where
    const bounds = thresholds(where.quotaMiB)
    const earlier = this.#previous.get(team)
    const prior = earlier?.directory === directory ? earlier.sample : undefined
    let sample: Usage
    try {
      const { usedBytes, breakdown } = await count(directory, team)
      const quotaState = usedBytes >= bounds.limitBytes ? 'full' : usedBytes >= bounds.pauseBytes ? 'paused'
        : usedBytes >= bounds.warningBytes ? 'warning' : 'normal'
      const measuredAt = new Date().toISOString()
      let growthBytes = prior?.growthBytes ?? null, since = prior?.since ?? null, changedAt = prior?.changedAt ?? null
      // A dashboard read or a quiet monitoring interval must not erase the last observed change.
      if (prior?.breakdown && groups.some(key => breakdown[key] !== prior.breakdown![key])) {
        growthBytes = empty()
        for (const key of groups) growthBytes[key] = breakdown[key] - prior.breakdown[key]
        since = prior.measuredAt
        changedAt = measuredAt
      }
      sample = { ...bounds, quotaState, usedBytes, breakdown, measuredAt, growthBytes, since, changedAt }
    } catch {
      sample = { ...bounds, quotaState: 'unknown', usedBytes: null, breakdown: null,
        measuredAt: new Date().toISOString(), growthBytes: null, since: null, changedAt: null }
    }
    this.#previous.set(team, { directory, sample })
    if (sample.quotaState !== prior?.quotaState || sample.limitBytes !== prior?.limitBytes) {
      if (sample.quotaState !== 'normal' || (prior && prior.quotaState !== 'normal')) {
        // A notification cannot invalidate an already published commit.
        try { this.#notify?.(team, sample) } catch { /* delivery is best effort */ }
      }
    }
    return sample
  }

  async run<T>(team: string, where: DiskLocation, work: (scope: Scope) => Promise<T>): Promise<T> {
    const key = where.directory.toLowerCase()
    const before = this.#queue.get(key)
    let release!: () => void
    const done = new Promise<void>(resolve => { release = resolve })
    this.#queue.set(key, done)
    try {
      await before
      const measure = () => this.#sample(team, where)
      const allow = async (kind: 'open' | 'write' | 'mount', extra?: number) => admit(await measure(), kind, extra)
      return await work({ measure, allow })
    } finally {
      if (this.#queue.get(key) === done) this.#queue.delete(key)
      release()
    }
  }

  inspect(team: string, where: DiskLocation) {
    return this.run(team, where, scope => scope.measure())
  }
}
