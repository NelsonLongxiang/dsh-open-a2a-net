/** Read-only observations, never close decisions. A distant checkout makes no claim about its current contents. */
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Machine } from '../machine.ts'
import { DiskError, isCommit } from './address.ts'
import { ensure, identity, names, record, type Entry } from './catalog.ts'
import { empty, envelopeBytes, fingerprint } from './changes.ts'
import { scan } from './files.ts'
import { History, type Checkout, type Lease, type Saved } from './history.ts'
import type { LayerFS } from './layerfs.ts'
import { digest } from './outbox.ts'
import { copyCloseIndex, copyCloseStamp } from './requests.ts'
import { checkedFolder } from './team.ts'
import { evidence, openCleanups } from './cleanup.ts'

type DraftState = 'dirty' | 'pending' | 'unknown' | 'clean'
const workName = /^[a-f0-9]{32}\.json$/
const hash = /^[a-f0-9]{64}$/
const maxRecord = 2 * envelopeBytes + 1024 * 1024

// Missing a lease by itself proves nothing. Check the immutable request
// reservation and successful local receipt without reopening a volume.
async function retiredCopy(root: string, work: string) {
  try {
    const requests = join(root, 'requests')
    const dir = await lstat(requests)
    ensure(dir.isDirectory() && !dir.isSymbolicLink())
    const { slot, stamp } = await record(copyCloseIndex(root, work), 1024)
    ensure(typeof slot === 'string' && hash.test(slot) && typeof stamp === 'string' && hash.test(stamp))
    const marker = await record(join(root, 'team.json'), 65536)
    ensure(marker.format === 1 && typeof marker.cache === 'string' && hash.test(marker.cache))
    const intent = await record(join(requests, slot + '.intent'))
    const reply = await record(join(requests, slot + '.json'))
    ensure(typeof intent.match === 'string' && hash.test(intent.match) && reply.ok === true && reply.closed === true &&
      reply.act === 'close' && reply.team === marker.team && slot === digest([reply.team, reply.caller, reply.requestId]))
    const state = await record(join(root, 'open', work + '.copy'), maxRecord)
    return state.pending === undefined && state.version === reply.version &&
      stamp === copyCloseStamp(work, marker.cache, digest(state), intent.match, reply)
  } catch { return false }
}

async function observe(root: string, work: string, lease: Lease, cache: boolean, store?: LayerFS): Promise<DraftState> {
  let expected
  if (cache) {
    const local = await record(join(root, 'open', work + '.copy'), maxRecord)
    if (local.pending) return local.pending.sent === false ? 'pending' : 'unknown'
    ensure(Array.isArray(local.files) && (local.version === null || isCommit(local.version)))
    expected = fingerprint(new Map<string, string>(local.files))
  } else {
    const saved = lease.saved as Saved
    expected = saved.branch === 'seed' ? fingerprint(empty()) : lease.saved.tree ?? saved.publication?.tree
  }
  if (!store || !expected || !hash.test(expected)) return 'unknown'
  // Neither a drive letter nor an old lease proves that this volume is still ours. Never mount a new base
  // to answer a draft query. A status failure is unknown, not a clean bill of health or a reason to close.
  const { drive } = lease
  ensure(drive.branch === 'work-' + work && /^host:[a-f0-9]{64}$/.test(drive.workspace)
    && /^[A-Z]:\\$/.test(drive.path) && isCommit(drive.commit) && drive.readOnly === false)
  await store.check(drive)
  let state: DraftState
  try {
    state = fingerprint(await scan(await checkedFolder(drive))) === expected ? 'clean' : 'dirty'
  } catch (err) {
    state = err instanceof DiskError && err.code === 'dirty' ? 'dirty' : 'unknown'
  }
  await store.check(drive)
  return state
}

export async function drafts(root: string, host: Machine | null, cache: boolean, store?: LayerFS) {
  const history = new History(root)
  const entries: Entry[] = []
  let incomplete = false
  const push = (id: string, row: Lease | Checkout | { member: string; piece: string }, state: DraftState,
    source: 'workspace' | 'handoff' | 'checkout' | 'save') => {
    const who = identity(row)
    if (state === 'unknown') incomplete = true
    if (state !== 'clean') entries.push({ id: source + id, when: null, order: 0, item: {
      ...who, host: source === 'checkout' ? null : host, state, observedAt: Date.now(), source,
    } })
  }
  const dir = join(root, 'open')
  const open = new Set(await names(dir))
  for (const name of open) {
    if (!workName.test(name)) {
      const work = name.slice(0, 32)
      if (/^[0-9a-f]{32}\.copy$/.test(name) && !open.has(work + '.json') &&
          (!cache || !await retiredCopy(root, work))) incomplete = true
      if (/^[0-9a-f]{32}\.copy\./.test(name) && !open.has(work + '.copy')) incomplete = true
      continue
    }
    const work = name.slice(0, 32)
    const held: Lease = await record(join(dir, name))
    identity(held)
    ensure(cache === (held.copy === true))
    const lease = await history.resume(held.member, work)
    let state: DraftState
    try { state = await observe(root, work, lease, cache, store) } catch { state = 'unknown' }
    push(work, lease, state, 'workspace')
  }
  if (cache) return { entries, incomplete }
  const team = (await record(join(root, 'team.json'), 65536)).team
  for await (const job of openCleanups(root, team)) {
    const cleanup = evidence(job)
    if (cleanup.state === 'closed' || cleanup.state === 'changed') continue
    if (!cleanup.overdue && cleanup.state !== 'unknown') continue
    const state = cleanup.state === 'unknown' ? 'unknown' : 'pending'
    if (state === 'unknown') incomplete = true
    entries.push({ id: 'cleanup' + job.work, when: job.requestedAt, order: 0, item: {
      ...identity(job), host, state, observedAt: Date.now(), source: 'workspace', cleanup,
    } })
  }
  const handed = join(root, 'handoffs')
  const handoffs = new Set(await names(handed, true))
  for (const name of handoffs) {
    if (!/^h-[a-f0-9]{32}\.json$/.test(name)) continue
    const { record: frozen, hash: mark } = await record(join(handed, name), maxRecord)
    ensure(mark === digest(frozen) && frozen.work + '.json' === name && /^held-[a-f0-9]{15}$/.test(frozen.piece))
    const first = await history.first(identity(frozen))
    if (first?.work === frozen.work) continue
    push(name, frozen, first || handoffs.has(name + '.attempt') ? 'unknown' : 'pending', 'handoff')
  }
  const away = join(root, 'checkouts')
  const checkedOut = new Set(await names(away, true))
  for (const name of checkedOut) {
    if (!workName.test(name) || checkedOut.has(name + '.closed')) continue
    const remote: Checkout = await record(join(away, name))
    push(name, remote, 'unknown', 'checkout')
  }
  for (const intent of await history.pending()) {
    // A previous host may have terminated after publishing but before removing the intent.
    const known = await history.latest(intent)
    if (known && known.order >= intent.order && (await history.number(intent, intent.order)).attempt === intent.attempt) continue
    if (intent.work && (open.has(intent.work + '.json') || handoffs.has(intent.work + '.json'))) { incomplete = true; continue }
    push(intent.attempt, intent, 'unknown', 'save')
  }
  return { entries, incomplete }
}
