/** Why nothing is left to decide on this record, or undefined while the proposal can still be carried out. */
export function deadProposal(record, keepers) {
    if (record.kind === 'blueprint') {
        const staffing = keepers.staffing();
        if (staffing === undefined)
            return undefined;
        const entry = staffing.get(record.proposalId);
        if (entry === undefined)
            return 'the blueprint is no longer on record';
        if (entry.state !== 'awaiting')
            return `the blueprint is ${entry.state}`;
        // Agreed another way (its card, the owner route) and waiting for team cards: there is no click left to wait for.
        return record.status === 'pending' && entry.agreed !== undefined ? 'the blueprint was agreed another way' : undefined;
    }
    if (record.kind === 'issue')
        return keepers.issueDraftOpen(record.proposalId) === false ? 'the issue draft is no longer open' : undefined;
    const teams = keepers.ruleChanges();
    if (teams === undefined)
        return undefined;
    for (const team of teams) {
        const proposal = Object.values(team.view().pending).find(p => p.id === record.proposalId);
        if (proposal !== undefined)
            return team.revision(proposal.scope) === proposal.base ? undefined : 'the rules changed after the proposal';
    }
    return 'the rule proposal was replaced or is gone';
}
