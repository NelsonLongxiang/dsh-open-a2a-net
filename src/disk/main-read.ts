/** Owner-only projections. Neither permission to accept nor a signed decision is available here. */
import { join } from 'node:path'
import { hideSecrets } from '../session-templates.ts'
import { DiskError, isCommit, missing } from './address.ts'
import { ensure, identity, names, page, type Selection } from './catalog.ts'
import type { Pin } from './layerfs.ts'
import { checkChanges, hash, mainChain, rollback, type Chain } from './main-chain.ts'
import { overlaps, removesFile, visible, type ChangeList } from './main-delta.ts'
import { MainLog, type Proposal } from './main-log.ts'
import { digest } from './outbox.ts'

function part(query: Selection, chain: Chain, values: object[], incomplete = false, extra: object = {}) {
  const summary = { ...chain.status, incomplete: incomplete || chain.status.brokenAt !== null, ...extra }
  const generation = digest([query.proposal, query.version, summary, values])
  const entries = values.map((item, i) => ({ item, id: generation + '/' + i, order: -i, when: null }))
  return { ...summary, ...page(entries, query) }
}

function detail(query: Selection, chain: Chain, summary: object, changes?: ChangeList, conflicts: string[] = []) {
  if (!changes) return part(query, chain, [], true,
    { ...summary, assessment: 'unknown', changeCount: null, needsApproval: null })
  const flags = new Set(conflicts)
  const items = changes.filter(c => hideSecrets(c.path) === c.path)
    .map(c => ({ ...visible(c), ...(flags.has(c.path) && { conflict: true }) }))
  const incomplete = changes.length !== items.length
  return part(query, chain, items, incomplete, { ...summary, changeCount: changes.length,
    needsApproval: removesFile(changes), ...(incomplete && { assessment: 'unknown' }) })
}

function history(log: MainLog, query: Selection, chain: Chain) {
  const { version } = query
  if (version) {
    const order = chain.versions.get(version)
    const target = { version, order: order ?? null }
    if (chain.status.brokenAt !== null || chain.status.unsettled) return detail(query, chain, target)
    if (order === undefined) missing()
    let changes
    try { changes = rollback(chain.rows, order) } catch { return detail(query, chain, target) }
    return detail(query, chain, { ...target, assessment: removesFile(changes) ? 'approval-required' : 'no-conflict' }, changes)
  }
  const items: object[] = chain.rows.map(row => row.item)
  items.unshift({ order: 0, version: log.seed.commit, previous: null })
  return part(query, chain, items.reverse())
}

function assessment(p: Proposal, chain: Chain) {
  const { currentMain, brokenAt, unsettled } = chain.status
  const needsApproval = removesFile(p.changes)
  const hidden = p.changes.some(c => hideSecrets(c.path) !== c.path)
  const unknown = hidden || unsettled || brokenAt !== null || chain.versions.get(p.base.version) !== p.base.order ||
    (p.operation === 'restore' && !chain.versions.has(p.source.version))
  const conflicts = unknown ? [] : overlaps(p.changes,
    chain.rows.filter(r => r.item.order > p.base.order).map(r => r.changes))
  const stale = p.operation === 'restore' && currentMain !== p.base.version
  const assessment = unknown ? 'unknown' : conflicts.length || stale ? 'conflict' :
    needsApproval ? 'approval-required' : 'no-conflict'
  const summary = { proposal: p.proposal, proposedBy: p.proposedBy, proposedAt: p.proposedAt,
    operation: p.operation, baseMain: p.base.version, baseOrder: p.base.order, changeCount: p.changes.length,
    needsApproval, assessment }
  return { summary, conflicts, hidden }
}

function validate(p: Proposal) {
  identity(p.source)
  ensure(Number.isSafeInteger(p.proposedAt) && p.proposedAt > 0 && hash(p.proposer) && hash(p.sourceTree) &&
    (p.operation === 'restore' || p.operation === 'publish') && p.source.member === p.proposedBy &&
    isCommit(p.source.version) && isCommit(p.base.version) && Number.isSafeInteger(p.base.order) && p.base.order >= 0)
  checkChanges(p.changes)
}

// A surviving proposal can witness a missing last revision even if every remaining
// numbered file is contiguous. Never synthesize the missing revision from the proposal.
function observeBase(chain: Chain, p: Proposal) {
  const { revision } = chain.status
  if (revision !== null && Number.isSafeInteger(p.base?.order) && p.base.order > revision && isCommit(p.base.version)) {
    chain.status.brokenAt ??= revision + 1
    chain.status.currentMain = null
    chain.status.revision = null
  }
}

export async function mainRead(directory: string, seed: Pin, query: Selection) {
  const log = new MainLog(directory, query.team, seed)
  const chain = await mainChain(log)
  const historyOnly = query.section === 'main-history'
  if (query.proposal && chain.proposals.has(query.proposal)) missing()
  // A missing rejection log must not resurrect a proposal. The history view needs only the bases.
  const rejected = new Set(historyOnly ? [] : await names(join(log.root, 'rejected')))
  const files = await names(join(log.root, 'proposals'))
  const items: ReturnType<typeof assessment>['summary'][] = []
  let selected: Proposal | undefined
  let incomplete = false
  for (const name of files) {
    const requested = query.proposal !== undefined && name === query.proposal + '.json'
    const baseOnly = historyOnly || (query.proposal !== undefined && !requested)
    if (baseOnly && chain.status.revision === null) continue
    let p
    try {
      ensure(/^[a-f0-9]{64}\.json$/.test(name))
      const id = name.slice(0, -5)
      if (chain.proposals.has(id)) {
        incomplete ||= rejected.has(name)
        continue
      }
      p = await log.proposal(id)
      observeBase(chain, p)
      if (baseOnly) continue
      if (rejected.has(name)) {
        ensure((await log.outcome(p, []))?.state === 'rejected')
        continue
      }
      validate(p)
    } catch (error) {
      if (requested) {
        if (error instanceof DiskError && error.code === 'blocked') missing()
        throw new DiskError('unavailable')
      }
      incomplete = true
      continue
    }
    if (requested) {
      selected = p
      continue
    }
    const { summary, hidden } = assessment(p, chain)
    items.push(summary)
    incomplete ||= hidden
  }
  // A later entry may invalidate an earlier assessment, including one on another page.
  if (historyOnly) return history(log, query, chain)
  if (query.proposal) {
    if (!selected) missing()
    const { summary, conflicts } = assessment(selected, chain)
    return detail(query, chain, summary, selected.changes, conflicts)
  }
  if (chain.status.brokenAt !== null) for (const item of items) item.assessment = 'unknown'
  items.sort((a, b) => b.proposedAt - a.proposedAt || a.proposal.localeCompare(b.proposal))
  return part(query, chain, items, incomplete)
}
