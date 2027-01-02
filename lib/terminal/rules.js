/**
 * Shared terminals: who may do what with a terminal that lives in this network (docs/design/shared-terminal.md).
 * Only the rules, without a host, a file or a process: whatever holds the terminals asks here before each act, on the machine where the terminal runs.
 * The caller comes from a verified signature, never from what a request says about itself.
 * @module @nelsonlongxiang/dsh-open-a2a-net/terminal/rules
 */
/** Why the caller may not start a terminal for `team` on this machine; undefined when they may. */
export function startRefusal(machine, caller, team) {
    if (!machine.on)
        return 'off';
    if (caller.owner)
        return undefined;
    if (!caller.teams.has(team))
        return 'not-found';
    return machine.sandboxed || machine.trusted.has(caller.handle) ? undefined : 'not-trusted';
}
/** Why the caller may not do this with a terminal; undefined when they may. A terminal that does not exist is passed as undefined. */
export function terminalRefusal(act, machine, caller, terminal) {
    if (terminal === undefined || (!caller.owner && !caller.teams.has(terminal.team)))
        return 'not-found';
    // Turning them off must not leave behind one that nobody can end or look at.
    if (act === 'read')
        return undefined;
    const mine = caller.owner || caller.handle === terminal.opener || caller.handle === terminal.hand;
    if (act === 'stop')
        return mine ? undefined : 'not-your-turn';
    if (!machine.on)
        return 'off';
    if (terminal.over)
        return 'over';
    if (!caller.owner && !machine.sandboxed && !machine.trusted.has(caller.handle))
        return 'not-trusted';
    if (act === 'type')
        return caller.handle === terminal.hand ? undefined : 'not-your-turn';
    return mine || caller.handle === terminal.next || terminal.handAway ? undefined : 'not-your-turn';
}
/**
 * Keys are numbered from 1 by whoever types, so that what is sent again after a broken line goes in once. A new hand begins at 1 again.
 * `again`: it went in before, answer as then. `gap`: something before it is missing, nothing goes in.
 */
export function keysTurn(last, number) {
    if (!Number.isSafeInteger(number) || number < 1 || number > last + 1)
        return 'gap';
    return number <= last ? 'again' : 'next';
}
