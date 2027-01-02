/**
 * #967: whether the proposal behind a consent record can still be carried out. A proposal ends in more ways than being
 * withdrawn (replaced, refused, run through another confirmation, lost with a restart), and none of them is a decision on
 * the record, so it is asked of the proposal's own keeper when the records are looked at rather than hooked on each way out.
 * A keeper that is not there yet answers nothing: its records stay as they are.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/consent-liveness
 */
import type { ConsentRecord } from './consent-gate.ts';
import type { RuleChanges } from './rule-changes.ts';
import type { StaffingExecutor } from './staffing.ts';
export interface ProposalKeepers {
    /** The staffing ledger; undefined until the executor is ready. */
    readonly staffing: () => Pick<StaffingExecutor, 'get'> | undefined;
    /** Each superagent team's rule proposals; undefined on a host that runs none. */
    readonly ruleChanges: () => ReadonlyArray<Pick<RuleChanges, 'view' | 'revision'>> | undefined;
    /** Whether the builder's issue draft still waits to be filed; undefined until the issue tools are registered. */
    readonly issueDraftOpen: (id: string) => boolean | undefined;
}
/** Why nothing is left to decide on this record, or undefined while the proposal can still be carried out. */
export declare function deadProposal(record: ConsentRecord, keepers: ProposalKeepers): string | undefined;
