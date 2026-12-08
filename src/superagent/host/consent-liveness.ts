/**
 * #967: whether the proposal behind a consent record can still be carried out. A proposal ends in more ways than being
 * withdrawn (replaced, refused, run through another confirmation, lost with a restart), and none of them is a decision on
 * the record, so it is asked of the proposal's own keeper when the records are looked at rather than hooked on each way out.
 * A keeper that is not there yet answers nothing: its records stay as they are.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/consent-liveness
 */
import type { ConsentRecord } from './consent-gate.ts'
import type { RuleChanges } from './rule-changes.ts'
import type { StaffingExecutor } from './staffing.ts'

export interface ProposalKeepers {
  /** The staffing ledger; undefined until the executor is ready. */
  readonly staffing: () => Pick<StaffingExecutor, 'get'> | undefined
  /** Each superagent team's rule proposals; undefined on a host that runs none. */
  readonly ruleChanges: () => ReadonlyArray<Pick<RuleChanges, 'view' | 'revision'>> | undefined
  /** Whether the builder's issue draft still waits to be filed; undefined until the issue tools are registered. */
  readonly issueDraftOpen: (id: string) => boolean | undefined
}

/** Why nothing is left to decide on this record, or undefined while the proposal can still be carried out. */
export function deadProposal(record: ConsentRecord, keepers: ProposalKeepers): string | undefined {
  if (record.kind === 'blueprint') {
    const staffing = keepers.staffing()
    if (staffing === undefined) return undefined
    const entry = staffing.get(record.proposalId)
    if (entry === undefined) return 'the blueprint is no longer on record'
    if (entry.state !== 'awaiting') return `the blueprint is ${entry.state}`
    // Agreed another way (its card, the owner route) and waiting for team cards: there is no click left to wait for.
    return record.status === 'pending' && entry.agreed !== undefined ? 'the blueprint was agreed another way' : undefined
  }
  if (record.kind === 'issue') return keepers.issueDraftOpen(record.proposalId) === false ? 'the issue draft is no longer open' : undefined
  const teams = keepers.ruleChanges()
  if (teams === undefined) return undefined
  for (const team of teams) {
    const proposal = Object.values(team.view().pending).find(p => p.id === record.proposalId)
    if (proposal !== undefined) return team.revision(proposal.scope) === proposal.base ? undefined : 'the rules changed after the proposal'
  }
  return 'the rule proposal was replaced or is gone'
}
