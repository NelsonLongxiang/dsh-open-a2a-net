export function builderDiffWiring(d) {
    const teamRules = (ref) => {
        if (ref === '')
            return undefined;
        const team = d.teamOf(ref === 'primary' ? '' : ref);
        if (team === undefined)
            return undefined;
        const s = team.settings;
        const memberRules = {};
        for (const session of s.members) {
            const rules = s.profiles[session]?.rules ?? [];
            memberRules[session] = rules;
            const seat = team.named.seatIdOf(session);
            if (seat !== undefined)
                memberRules[seat] = rules;
        }
        return {
            ...(s.canvas !== undefined ? { canvas: s.canvas } : {}),
            rules: s.rules,
            dispatch: s.dispatch,
            approvers: s.approvers ?? [],
            settings: { sources: { a2a: s.sources.a2a === true }, progressOff: s.progressOff === true, decisionPush: s.decisionPush === true, reviewer: s.reviewer ?? null },
            memberRules,
        };
    };
    const diffContext = () => {
        const teamCanvases = new Set(d.teamCanvasNames());
        const canvases = {};
        for (const name of d.canvasNames()) {
            if (!teamCanvases.has(name))
                canvases[name] = d.canvasMembers(name);
        }
        const sessions = {};
        for (const session of new Set(d.sessionIds())) {
            const title = d.titleOf(session);
            const seatName = d.seatNameOf(session);
            sessions[session] = {
                joined: d.joined(session),
                ...(title.title !== undefined ? { title: title.title } : {}),
                ...(title.pinned !== undefined ? { titlePinned: title.pinned } : {}),
                ...(seatName !== undefined ? { seatName } : {}),
            };
        }
        return { canvases, sessions, nameOf: d.nameOf };
    };
    return { teamRules, diffContext };
}
/** The wiring the host hands to both consumers (#1040): a session is known when it is loaded or remembered as joined. */
export function hostDiffWiring(s) {
    return builderDiffWiring({
        teamOf: id => s.teams.get(id),
        teamCanvasNames: () => s.teams.all().map(team => team.settings.canvas).filter((c) => c !== undefined),
        canvasNames: () => s.canvases.list(),
        canvasMembers: name => s.canvases.membersOf(name),
        sessionIds: () => [...s.liveSessionIds(), ...s.joined.list()],
        joined: id => s.joined.has(id),
        titleOf: s.titleOf,
        seatNameOf: id => s.seatNames()[id],
        nameOf: s.nameOf,
    });
}
