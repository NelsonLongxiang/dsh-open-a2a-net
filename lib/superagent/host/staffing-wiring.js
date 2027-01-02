/**
 * Staffing changes (S1a): the executor wired to this host's canvas and team routes' own checks. Kept out of index.ts
 * (#570 line ratchet). A team is named by its id; the primary team (id '') is named `primary`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/staffing-wiring
 */
import { StaffingExecutor } from "./staffing.js";
import { isRemoteMemberRef } from "../../canvas-store.js";
import { addCanvasMember } from "../../canvas-member-write.js";
import { linkCanvasRequester } from "../../canvas-root.js";
import { HOME_FILES } from "../../home-layer.js";
import { homeA2aWrittenSinceBoot, writeHomeA2a } from "../../owner-settings.js";
import { Config as ConfigSchema } from "../../config.js";
const idOfRef = (ref) => ref === 'primary' ? '' : ref;
const refOfId = (id) => id === '' ? 'primary' : id;
export function createStaffing(w) {
    const adapt = (team) => ({
        get settings() { return team.settings; },
        saveSettings: (raw, by) => team.saveSettings(raw, w.sessionValid, w.presetOf, by),
        memberOfSeat: seatId => team.named.memberOfSeat(seatId),
        ticketOf: session => team.executor.ticketsOf(session)[0],
        proposeStaffingCard: (changeId, question, reason, level) => team.proposeStaffingCard(changeId, question, reason, level),
        withdrawStaffingCard: cardId => { team.withdrawStaffingCard(cardId); },
        ruleRevision: scope => team.ruleChanges.revision(scope),
        recordRuleChange: (scope, change) => { team.ruleChanges.applied(scope, { at: new Date().toISOString(), by: change.by, reason: change.reason }); },
    });
    return new StaffingExecutor({
        onWithdrawn: w.onWithdrawn,
        onEnded: w.onEnded,
        blueprintAttribution: w.blueprintAttribution,
        path: w.path,
        now: () => new Date().toISOString(),
        logger: w.logger,
        team: ref => { const team = w.teams.get(idOfRef(ref)); return team === undefined || (ref !== 'primary' && idOfRef(ref) === '') ? undefined : adapt(team); },
        teamOfCanvas: canvas => { const team = w.teams.ofCanvas(canvas); const id = team === undefined ? undefined : w.teams.idOf(team); return id === undefined ? undefined : refOfId(id); },
        canvasExists: name => w.canvasStore.hasTeam(name),
        canvasCreate: name => {
            if (w.canvasNameReserved(name))
                return { ok: false, error: `canvas name ${name} is reserved by the roster` };
            return w.canvasStore.create(name) === undefined ? { ok: false, error: 'invalid canvas name, or the team cap is reached' } : { ok: true };
        },
        canvasRemove: name => w.canvasStore.remove(name),
        canvasAddLocal: async (name, session) => {
            if (!w.sessionValid(session))
                return { ok: false, error: `${session} is not a joined session on this host` };
            const proof = await w.memberForWrite(session);
            if (!proof.ok)
                return proof;
            const refusal = w.teamCanvasRefusal(name, proof.member);
            if (refusal !== undefined)
                return { ok: false, error: refusal };
            return w.canvasStore.addMember(name, proof.member, undefined, proof.ownerKey !== undefined ? { ownerKey: proof.ownerKey } : {}) ? { ok: true } : { ok: false, error: `${session} was not added to canvas ${name}` };
        },
        canvasRemoveLocal: (name, session) => w.revokeCanvasMember(session, 'remove', name),
        // #808: plain canvas members through the canvas route's own write.
        canvasAddMember: (name, member, home) => addCanvasMember({ canvasStore: w.canvasStore, canvasNameReserved: w.canvasNameReserved, localMember: w.sessionValid,
            memberForWrite: w.memberForWrite, teamCanvasRefusal: w.teamCanvasRefusal, cliHomeForAdd: w.cliHomeForAdd }, name, member, home !== undefined ? { home } : {}),
        canvasRemoveMember: (name, member) => isRemoteMemberRef(member) ? !w.canvasStore.isSuspended(name, member) && w.canvasStore.removeMember(name, member) : w.revokeCanvasMember(member, 'remove', name),
        canvasMembers: name => w.canvasStore.membersOf(name),
        canvasCliHome: member => w.canvasStore.cliHomeOf(member),
        // #856: external requesters on a superagent team canvas through the shared linkCanvasRequester gate with commit-point ownership re-check.
        canvasAddRequester: (name, handle, home, verifyTarget) => linkCanvasRequester({
            store: w.canvasStore,
            deposited: w.cliDeposited ?? (() => false),
            pinHome: w.cliHomeForAdd,
            verifyTarget: () => {
                if (!w.canvasStore.hasTeam(name))
                    return { ok: false, error: `canvas ${name} no longer exists` };
                if (w.teams.ofCanvas(name) === undefined)
                    return { ok: false, error: `canvas ${name} is not a superagent team's canvas` };
                return verifyTarget !== undefined ? verifyTarget() : { ok: true };
            },
        }, name, handle, home),
        canvasRemoveRequester: (name, handle, verifyTarget) => {
            if (!w.canvasStore.hasTeam(name) || w.teams.ofCanvas(name) === undefined)
                return false;
            if (verifyTarget !== undefined && !verifyTarget().ok)
                return false;
            return w.canvasStore.removeRequester(name, handle);
        },
        canvasRequesters: name => w.canvasStore.requestersOf(name),
        ...(w.hostId !== undefined ? { hostId: w.hostId } : {}),
        ...(w.a2aHome !== undefined && w.a2aConfig !== undefined ? networkDeps(w.a2aHome, w.a2aConfig) : {}),
        ...(w.sessionOps !== undefined ? { sessionJoin: w.sessionOps.join, sessionLeave: w.sessionOps.leave, sessionJoined: w.sessionOps.joined } : {}),
        ...(w.seatNames !== undefined ? { seatNamesRead: w.seatNames.read, seatNamesWrite: w.seatNames.write } : {}),
        ...(w.sessionTitles !== undefined ? { sessionTitleAwaken: w.sessionTitles.awaken, sessionTitleRead: w.sessionTitles.read, sessionTitleRename: w.sessionTitles.rename, sessionTitleReset: w.sessionTitles.reset, ...(w.sessionTitles.available !== undefined ? { sessionTitleAvailable: w.sessionTitles.available } : {}) } : {}),
        teamAdd: (canvas, router) => {
            const out = w.teams.add({ canvas, router }, w.sessionValid, w.presetOf);
            return out.ok ? { ok: true, id: refOfId(out.id) } : out;
        },
        teamUnbind: ref => { const team = w.teams.get(idOfRef(ref)); return team !== undefined && team.saveSettings({ canvas: '', router: '' }, w.sessionValid, w.presetOf, 'staffing').ok; },
    });
}
/** A team's card decision, as the executor names the team. */
export const staffingTeamRef = (teams, team) => { const id = teams.idOf(team); return id === undefined ? undefined : refOfId(id); };
/**
 * #808 P2: network settings for the staffing executor. Reads are the running config overlaid with what this boot wrote to
 * the home layer (so a second blueprint before a restart starts from the first one's result); writes go through the one
 * home-layer writer, which seeds a new block from the lower layers and refuses to copy credentials.
 */
export function networkDeps(home, running) {
    const arr = (v) => Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    const read = () => {
        // #817 R2: the shared overlay, so a workbench change before a restart is the base too (and an undo never overwrites it).
        const at = { ...running, ...homeA2aWrittenSinceBoot(home) };
        const byPeer = at.originClaimByPeer !== null && typeof at.originClaimByPeer === 'object' && !Array.isArray(at.originClaimByPeer) ? at.originClaimByPeer : {};
        return { peers: arr(at.peers), announce: at.announce === true, teamScope: effectiveTeamScope(at), originClaimUrl: typeof at.originClaimUrl === 'string' ? at.originClaimUrl : '', originClaimAudiences: arr(at.originClaimAudiences), originClaimByPeer: { ...byPeer } };
    };
    return {
        networkRead: read,
        networkWrite: changes => {
            const { announce, teamScope, ...network } = changes;
            try {
                const out = writeHomeA2a(home, { ...(announce !== undefined ? { announce } : {}), ...(teamScope !== undefined ? { teamScope } : {}), network }, running, ConfigSchema({}), HOME_FILES);
                if (!out.ok)
                    return { ok: false, error: out.error };
                return { ok: true };
            }
            catch (error) {
                return { ok: false, error: `home-layer write failed: ${error instanceof Error ? error.message : String(error)}` };
            }
        },
    };
}
/** #817 R1: teamScope as the host reads it (src/index.ts): unset defaults to on (#282 T2: the legacy per-half keys are gone). */
export function effectiveTeamScope(at) {
    return at.teamScope !== undefined ? at.teamScope === true : true;
}
