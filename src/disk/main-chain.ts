/** Read isolated main records without invoking the writer's recovery or treating a gap as an empty disk. */
import { join } from 'node:path'
import { isCommit, missing } from './address.ts'
import { ensure, identity, names, record } from './catalog.ts'
import { fingerprint } from './changes.ts'
import { allowFile, type Contents } from './files.ts'
import { checkedVersion, slot, type Saved } from './history.ts'
import { compareTrees, type ChangeList } from './main-delta.ts'
import { accepted, mainRef, type MainLog } from './main-log.ts'

export const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const entry = (value: unknown) => value === null || value === 'dir' || hash(value)

export function checkChanges(changes: ChangeList) {
  ensure(Array.isArray(changes) && changes.length)
  const seen = new Set<string>()
  for (const { path, before, after } of changes) {
    ensure(typeof path === 'string' && !seen.has(path) && before !== after && entry(before) && entry(after))
    allowFile(path, '')
    seen.add(path)
  }
}

function revision(row: Saved, seed: string) {
  const a = accepted(row)
  ensure(row.member === mainRef.member && row.piece === mainRef.piece &&
    (row.order === 1 ? row.previous === null : isCommit(row.previous)) &&
    a.previous === (row.previous ?? seed) && hash(a.proposal) && hash(a.changeDigest) &&
    hash(row.publication!.tree) && typeof a.acceptedAt === 'number' && Number.isSafeInteger(a.acceptedAt) &&
    a.acceptedAt > 0 && (a.restoredFrom === undefined || a.restoredFrom === a.source.version))
  identity({ member: a.proposedBy, piece: 'main' })
  identity({ member: a.acceptedBy, piece: 'main' })
  const { order, version, previous, proposedBy, acceptedBy, acceptedAt, restoredFrom } = a
  const changes = row.publication!.accepted!.changes
  checkChanges(changes)
  return { proposal: a.proposal, tree: row.publication!.tree, changes,
    item: { order, version, previous, proposedBy, acceptedBy, acceptedAt, ...(restoredFrom && { restoredFrom }) } }
}

/** Never iterate up to a file-supplied order. Read each present slot at most once.
 * An unreadable last slot has no known head, even if an older row was valid. */
export async function mainChain(log: MainLog) {
  const root = await names(log.root, true)
  if (!root.length) missing()
  const dir = join(log.root, 'versions')
  const key = slot(mainRef)
  const pieces = await names(dir, true)
  const files = await names(join(dir, key), true)
  const orders = files.filter(file => /^[1-9]\d*\.json$/.test(file))
    .map(file => Number.parseInt(file, 10)).filter(Number.isSafeInteger).sort((a, b) => a - b)
  const ambiguous = !root.includes('versions') || pieces.some(name => name !== key) || files.length !== orders.length
  let brokenAt: number | null = ambiguous ? 1 : null
  const rows: ReturnType<typeof revision>[] = []
  const versions = new Map<string, number>([[log.seed.commit, 0]])
  const proposals = new Set<string>()
  let expected = 1
  for (const order of orders) {
    if (order !== expected) brokenAt ??= expected
    expected = order + 1
    try {
      const row = checkedVersion(await record(join(dir, key, order + '.json'), Number.MAX_SAFE_INTEGER), key, order)
      const entry = revision(row, log.seed.commit)
      ensure(!versions.has(row.commit) && !proposals.has(entry.proposal))
      if (order > 1 && row.previous !== rows.at(-1)?.item.version) brokenAt ??= order
      proposals.add(entry.proposal)
      versions.set(row.commit, order)
      rows.push(entry)
    } catch { brokenAt ??= order }
  }
  const last = rows.at(-1)?.item
  const known = !ambiguous && orders.at(-1) === last?.order
  const currentMain = known ? last?.version ?? log.seed.commit : null
  const unsettled = !root.includes('pending') || (await names(join(log.root, 'pending'))).length > 0
  const status = { currentMain, revision: known ? last?.order ?? 0 : null, brokenAt, unsettled }
  return { status, rows, versions, proposals }
}
export type Chain = Awaited<ReturnType<typeof mainChain>>

/** Main starts with an empty files/ directory. Accepted deltas contain the entire reviewed
 * change set, unlike the bounded file summary. A shared folder can already exist after a merge. */
export function rollback(rows: Chain['rows'], order: number) {
  const files: Contents = new Map()
  let target: Contents = new Map()
  for (const row of rows) {
    for (const { path, before, after } of row.changes) {
      const prior = files.get(path) ?? null
      if (prior === 'dir' && before === null && after === 'dir') continue
      ensure(prior === before)
      if (after === null) files.delete(path)
      else files.set(path, after)
    }
    if (row.item.order === order || row === rows.at(-1)) ensure(fingerprint(files) === row.tree)
    if (row.item.order === order) target = new Map(files)
  }
  return compareTrees(files, target)
}
