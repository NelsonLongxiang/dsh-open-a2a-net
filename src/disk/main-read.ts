/** Owner-only projections. Neither permission to accept nor a signed decision is available here. */
import { join } from 'node:path'
import { hideSecrets } from '../session-templates.ts'
import { isCommit, missing } from './address.ts'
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

async function proposals(log: MainLog, query: Selection, chain: Chain) {
  // Check the directories before opening records. A missing rejection log must not resurrect a proposal.
  const rejected = new Set(await names(join(log.root, 'rejected')))
  const files = await names(join(log.root, 'proposals'))
  const items = []
  let incomplete = false
  for (const name of files) {
    if (query.proposal && name !== query.proposal + '.json') continue
    let p
    try {
      ensure(/^[a-f0-9]{64}\.json$/.test(name))
      const id = name.slice(0, -5)
      if (chain.proposals.has(id)) {
        incomplete ||= rejected.has(name)
        continue
      }
      p = await log.proposal(id)
      if (rejected.has(name)) {
        ensure((await log.outcome(p, []))?.state === 'rejected')
        continue
      }
      validate(p)
    } catch {
      incomplete = true
      continue
    }
    const { summary, conflicts, hidden } = assessment(p, chain)
    if (query.proposal) return detail(query, chain, summary, p.changes, conflicts)
    items.push(summary)
    incomplete ||= hidden
  }
  if (query.proposal) missing()
  items.sort((a, b) => b.proposedAt - a.proposedAt || a.proposal.localeCompare(b.proposal))
  return part(query, chain, items, incomplete)
}

export async function mainRead(directory: string, seed: Pin, query: Selection) {
  const log = new MainLog(directory, query.team, seed)
  const chain = await mainChain(log)
  return query.section === 'main-history' ? history(log, query, chain) : proposals(log, query, chain)
}
