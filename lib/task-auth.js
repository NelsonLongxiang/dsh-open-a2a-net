/**
 * Task authorization (gh#114, design docs/design/114-task-authorization.md).
 *
 * S1: the inbound admission rules as ONE pure decision over this host's own
 * records. It answers not only "is this caller admissible?" (the refusal text
 * the faces have always shown, byte for byte) but also WHICH rule admitted it
 * and on which shared teams — the facts the immutable per-task authorization
 * record (S2) freezes at birth. The host's closures (`a2aCallerRefusal`,
 * `joinedFaceAdmissionRefusal`) are thin wrappers over this module, so the
 * faces and the record can never disagree.
 *
 * Also here, as the single implementation: the allowlist version hash (§2.3).
 * @module @nelsonlongxiang/dsh-open-a2a-net/task-auth
 */
import { createHash } from 'node:crypto';
import { CLI_HANDLE_RE } from "./cli-deposit.js";
import { cliHomeOrigin } from "./cli-home.js";
import { activeDelegationHolder } from "./task-delegation.js";
/** Every rule's basis — the mapping the authorization record stores beside the rule. */
export const VIA_OF = {
    'scope-off': 'open',
    'host-face': 'host-face',
    'local-exempt': 'host-face',
    'roster-shared': 'joined-session',
    'canvas-shared': 'canvas-member',
    'remote-ref-samezone': 'canvas-member',
    'remote-ref-foreign': 'canvas-member',
    'remote-ref-cli': 'canvas-member',
    'peer-org': 'peer-org',
    'node-fact': 'joined-session',
    'cli-deposit': 'cli-deposit',
    'superagent-intake': 'peer-org',
    'request-recovery': 'peer-org',
};
/** The refusal text of a decision, or undefined when admitted — the shape the faces have always read. */
export const refusalOf = (admission) => (admission.ok ? undefined : admission.refusal);
const admitted = (rule, basis = []) => ({ ok: true, via: VIA_OF[rule], rule, basis });
/** #282 S1: a refusal may carry the one step the caller (or this host's operator) can take next. */
const refused = (refusal, next) => ({ ok: false, refusal, ...(next !== undefined ? { next } : {}) });
/** The next step of a refused decision, or undefined. */
export const nextOf = (a) => (a.ok ? undefined : a.next);
const linkNext = (caller, target) => `ask this host's operator to put ${caller} in a canvas team${target !== undefined ? ` with ${target}` : ''} in the A2A workbench, or route through a member of a team you already share`;
/** The canvas teams whose operator linked this remote CLI handle: as a remote member or as a requester (S5). */
export function remoteCliBasis(r, caller) {
    return r.canvasNames().filter(name => r.canvasRemoteMembersOf(name).includes(caller) || (r.canvasRequestersOf?.(name) ?? []).includes(caller)).map(name => r.canvasTeamOf(name));
}
const ZONE_ID8 = /^[a-z0-9-]+\/[0-9a-f]{8}$/i;
const teamlessText = (caller) => `caller "${caller}" declares no team membership on this host — a teamless node has no network (S3 phase-3 admission). Put both ends in one canvas team, or route through a teamed member.`;
/**
 * W1/W2 shared-team admission core: a same-zone zone/id8 caller passes when
 * it holds a team this host's records also hold. The caller's basis is its
 * canvas memberships (W2②); a handle that
 * resolves to no local session is a cross-host member whose basis is this
 * host's remote member refs (#43) and the warm cache's two-way canvasOrg
 * (gh#71 ②). F5: with a target, the intersection is at target level, where a
 * team on a listed peer's card that names both ends counts for a local caller too.
 */
export function sameZoneAdmission(r, caller, targetTeam) {
    // Declared team → the rule that declared it, in first-hit order.
    const declared = new Map();
    const declare = (team, rule) => { if (!declared.has(team))
        declared.set(team, rule); };
    let callerSessionId;
    for (const id of r.callerJoined?.() ?? r.joined()) {
        if (`${r.zone}/${r.id8(id)}` === caller) {
            callerSessionId = id;
            break;
        }
    }
    // Canvas members mix two shapes: a local session sits by session id, but a
    // member added across hosts (gh#41 fleet editing) is stored by its
    // zone/id8 handle even when the session is local here. Match either — the
    // sending side's gate already does (review of PR #129).
    if (callerSessionId !== undefined) {
        for (const name of r.canvasTeamsOf(callerSessionId))
            declare(r.canvasTeamOf(name), 'canvas-shared');
        for (const name of r.canvasNames()) {
            if ((r.callerCanvasMembersOf?.(name) ?? r.canvasMembersOf(name)).includes(caller))
                declare(r.canvasTeamOf(name), 'canvas-shared');
        }
    }
    else {
        for (const name of r.canvasNames()) {
            if (r.canvasRemoteMembersOf(name).includes(caller))
                declare(r.canvasTeamOf(name), 'remote-ref-samezone');
        }
        const ownHandles = new Set([r.zone, ...r.joined().map(id => `${r.zone}/${r.id8(id)}`)]);
        for (const org of r.peerOrgs()) {
            for (const e of org) {
                if (typeof e.team !== 'string' || e.team === '' || !Array.isArray(e.members))
                    continue;
                if (e.members.includes(caller) && e.members.some(m => typeof m === 'string' && ownHandles.has(m)))
                    declare(e.team, 'peer-org');
            }
        }
    }
    // Target links → whether only the warm peer-card cache supplied them.
    const viaCacheOnly = new Map();
    /**
     * Admit on the declared teams that `holds`. A team the decision owes to the
     * peer-card cache alone (declared from a cached org, or linked to the
     * target only by one) is basis `peer-org:<team>`, and an admission that
     * would vanish without the cache is labelled `peer-org` — the record (S2)
     * must re-judge it on every change, since the cache is not in the
     * allowlist version (design §2.3; review of PR #126 P2).
     */
    const pass = (holds) => {
        const hits = [...declared.keys()].filter(holds);
        if (hits.length === 0)
            return undefined;
        const cached = (team) => declared.get(team) === 'peer-org' || viaCacheOnly.get(team) === true;
        const firm = hits.find(team => !cached(team));
        return admitted(firm === undefined ? 'peer-org' : declared.get(firm), hits.map(team => (cached(team) ? `peer-org:${team}` : team)));
    };
    const routable = new Set([r.zone]);
    for (const id of r.joined())
        routable.add(`${r.zone}/${r.id8(id)}`);
    for (const name of r.canvasNames())
        routable.add(r.canvasTeamOf(name));
    if (targetTeam !== undefined && targetTeam !== r.zone) {
        let targetLinks;
        // gh#128: a canvas team (`<zone>/canvas/<name>`) also starts with
        // `<zone>/`. Resolve it as a canvas FIRST — read as a session id8 it
        // matched no session, the canvas branch below was unreachable, and a
        // canvas target fell back to the host-level basis (any shared link
        // opened every canvas team).
        const targetCanvas = r.canvasNames().find(name => r.canvasTeamOf(name) === targetTeam);
        const targetId8 = targetCanvas === undefined && targetTeam.startsWith(`${r.zone}/`) ? targetTeam.slice(r.zone.length + 1) : undefined;
        if (targetId8 !== undefined) {
            const targetSession = r.joined().find(sessionId => r.id8(sessionId) === targetId8);
            if (targetSession !== undefined) {
                targetLinks = new Set();
                for (const name of r.canvasTeamsOf(targetSession))
                    targetLinks.add(r.canvasTeamOf(name));
                for (const name of r.canvasNames()) {
                    if (r.canvasMembersOf(name).includes(targetTeam))
                        targetLinks.add(r.canvasTeamOf(name));
                }
                // A caller that lives here as the target does has not been checked by its host: of those teams only a listed host's counts.
                for (const org of callerSessionId === undefined ? r.peerOrgs() : r.listedPeerOrgs?.() ?? []) {
                    for (const e of org) {
                        if (typeof e.team !== 'string' || e.team === '' || !Array.isArray(e.members))
                            continue;
                        if (!e.members.includes(caller) || !e.members.includes(targetTeam))
                            continue;
                        declare(e.team, 'peer-org');
                        if (!targetLinks.has(e.team)) {
                            targetLinks.add(e.team);
                            viaCacheOnly.set(e.team, true);
                        }
                    }
                }
            }
        }
        else {
            const canvasName = targetCanvas;
            if (canvasName !== undefined) {
                targetLinks = new Set([targetTeam]);
            }
        }
        if (targetLinks !== undefined) {
            const links = targetLinks;
            const hit = pass(t => links.has(t));
            if (hit !== undefined)
                return hit;
            return refused(declared.size === 0
                ? teamlessText(caller)
                : `caller "${caller}" shares no team with target "${targetTeam}" — declared [${[...declared.keys()].join(', ')}], target links [${[...links].join(', ')}] (F5 target-level admission: a host-level link alone does not open every session team).`, linkNext(caller, targetTeam));
        }
    }
    const hit = pass(t => routable.has(t));
    if (hit !== undefined)
        return hit;
    return refused(declared.size === 0
        ? teamlessText(caller)
        : `caller "${caller}" declares teams [${[...declared.keys()].join(', ')}] — none is routable on this node (shared-team admission). Put both ends in one canvas team, or route through a teamed member.`, linkNext(caller, targetTeam));
}
/**
 * W1: the joined-face gate for the LOCAL dispatch candidate — only a
 * zone/id8 label of THIS zone is judged (the shared-team core); every other
 * label is outside this gate.
 */
export function joinedFaceAdmission(r, callerSession, targetTeam) {
    if (callerSession === undefined || callerSession === '')
        return undefined;
    if (!ZONE_ID8.test(callerSession))
        return undefined;
    if (callerSession.slice(0, callerSession.indexOf('/')) !== r.zone)
        return undefined;
    return sameZoneAdmission(r, callerSession, targetTeam);
}
/**
 * #139: the admission an in-process dispatch is recorded under (design §2.4):
 * the joined face's shared-team verdict, or `local-exempt` for the callers
 * dispatchLocalCandidate does not gate (the initiator face, a foreign-zone
 * label, an agent-less call). A refused joined face never dispatches.
 */
export function localCandidateAdmission(r, callerSession, targetTeam) {
    return joinedFaceAdmission(r, callerSession, targetTeam) ?? admitted('local-exempt');
}
/** Inbound admission for the peer faces (/a2a/direct, /a2a/log): caller_session is the contract. */
export function callerAdmission(r, caller, targetTeam, cliProof) {
    if (!r.teamScope)
        return admitted('scope-off');
    if (caller === '') {
        return refused('caller_session is required — anonymous deliveries are refused (S3 phase-3b). Pass caller_session as <zone>/<id8>.', 'send caller_session as your <zone>/<id8> handle (a2a-net does this for you)');
    }
    if (caller === r.zone)
        return admitted('host-face');
    if (ZONE_ID8.test(caller)) {
        const callerZone = caller.slice(0, caller.indexOf('/'));
        if (callerZone === r.zone)
            return sameZoneAdmission(r, caller, targetTeam);
        // Foreign-zone handle (N3/N4): only this host's operator-added remote member refs.
        const basis = r.canvasNames().filter(name => r.canvasRemoteMembersOf(name).includes(caller)).map(name => r.canvasTeamOf(name));
        if (basis.length > 0)
            return admitted('remote-ref-foreign', basis);
        return refused(`caller "${caller}" has no operator-established link on this node — cross-host admission requires a canvas remote membership this host's operator added (N3/N4: the caller's own card claims are self-description, not links). Ask this host's operator to add the member in the A2A workbench, or route through a linked member.`, linkNext(caller, targetTeam));
    }
    // A foreign CLI handle is never a free-form node fact: its operator link,
    // pinned home, bound signer, and fresh online row must ALL hold.
    if (CLI_HANDLE_RE.test(caller) && !r.cliDeposited(caller)) {
        const basis = remoteCliBasis(r, caller);
        if (basis.length === 0)
            return refused(`remote CLI ${caller} has no operator-established canvas link`, linkNext(caller, targetTeam));
        const home = r.cliHomeOf?.(caller);
        if (home === undefined)
            return refused(`remote CLI ${caller} home is not pinned`, `ask this host's operator to pin ${caller}'s home host when adding it to the canvas team (workbench member dialog)`);
        if (cliProof?.bound !== true || cliHomeOrigin(cliProof.origin) !== home || cliHomeOrigin(cliProof.viaUrl) !== home)
            return refused(`remote CLI ${caller} signer does not match pinned home`, `send through ${caller}'s pinned home host only`);
        if (cliProof.online !== true)
            return refused(`remote CLI ${caller} is offline or home card could not be read`, 'run `a2a-net publish` on the home host, then send again with a new task id');
        return admitted('remote-ref-cli', basis);
    }
    // Free-form label: only this host's own node facts (V3).
    if (r.joined().includes(caller))
        return admitted('node-fact');
    for (const id of r.joined()) {
        if (`${r.zone}/${r.id8(id)}` === caller)
            return admitted('node-fact');
    }
    if (r.liveNodeIds().includes(caller))
        return admitted('node-fact');
    // gh#45: a deposited CLI handle is a published node fact of this host.
    if (r.cliDeposited(caller))
        return admitted('cli-deposit');
    return refused(`caller_session "${caller}" matches no node fact on this host (joined session id, live node label, or deposited CLI handle) — free-form caller labels are self-description and are not admissible (N3). Pass caller_session as <zone>/<id8> with an operator-established link.`, 'send caller_session as a <zone>/<id8> handle this host has linked; free-form labels are never admitted');
}
/**
 * superagent p1-mail-admission (M-2): the admission `caller` would get delivering to `targetTeam` NOW — the same rules
 * the settlement judge rechecks with (local face: localCandidateAdmission; otherwise callerAdmission). A remote CLI is
 * judged on its operator link and pinned home only, as recheckRemoteCliAuthorization does: being online and the signer
 * binding are facts of one delivery, not of the link.
 */
export function recheckCallerAdmission(r, caller, targetTeam, local) {
    if (local)
        return localCandidateAdmission(r, caller, targetTeam);
    if (r.teamScope && CLI_HANDLE_RE.test(caller) && !r.cliDeposited(caller)) {
        const basis = remoteCliBasis(r, caller);
        if (basis.length === 0)
            return refused(`remote CLI ${caller} has no operator-established canvas link`);
        if (r.cliHomeOf?.(caller) === undefined)
            return refused(`remote CLI ${caller} home is not pinned`);
        return admitted('remote-ref-cli', basis);
    }
    return callerAdmission(r, caller, targetTeam);
}
/** Revalidate only mutable operator authority, not already-verified birth-time identity or liveness. */
export function recheckRemoteCliAuthorization(r, auth) {
    if (!r.teamScope)
        return admitted('scope-off');
    const basis = remoteCliBasis(r, auth.caller);
    if (basis.length === 0)
        return refused(`remote CLI ${auth.caller} has no operator-established canvas link`);
    const home = r.cliHomeOf?.(auth.caller);
    if (home === undefined || home !== cliHomeOrigin(auth.carrier_url))
        return refused(`remote CLI ${auth.caller} pinned home changed`);
    return admitted('remote-ref-cli', basis);
}
const sortedUnique = (values) => [...new Set(values)].sort();
const pairKey = (pair) => JSON.stringify(pair);
/**
 * The canonical JSON the version hashes: fixed key order, arrays sorted and
 * deduplicated, no whitespace. Strings sort by UTF-16 code unit (JavaScript's
 * default `sort`) and are NOT Unicode-normalized: another implementation must
 * do the same to reproduce a version.
 */
export function canonicalAllowlist(inputs) {
    // A canvas team listed twice is one team: union its members, so input order never matters.
    const members = new Map();
    for (const [team, list] of inputs.canvas)
        members.set(team, [...(members.get(team) ?? []), ...list]);
    const canvas = [...members.entries()].map(([team, list]) => [team, sortedUnique(list)])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify({
        zone: inputs.zone,
        scope: [inputs.scope[0], inputs.scope[1]],
        joined: sortedUnique(inputs.joined),
        // Roster teams are removed (#282); the empty key stays so a host that never had one keeps its version.
        roster: [],
        canvas,
        cli: sortedUnique(inputs.cli),
        ...(inputs.cliHome !== undefined && inputs.cliHome.length > 0 ? { cliHome: [...new Map(inputs.cliHome.map(p => [JSON.stringify(p), p])).values()].sort((a, b) => pairKey(a) < pairKey(b) ? -1 : pairKey(a) > pairKey(b) ? 1 : 0) } : {}),
        links: sortedUnique(inputs.links),
    });
}
/** `al1:` + the first 16 hex of sha256 over the canonical inputs. */
export function allowlistVersion(inputs) {
    return `al1:${createHash('sha256').update(canonicalAllowlist(inputs)).digest('hex').slice(0, 16)}`;
}
/** Bounds a persisted record must respect; anything outside them is malformed, not truncated. */
export const AUTH_STRING_CAP = 256;
export const AUTH_BASIS_CAP = 64;
const PROOFS = ['origin-claim', 'claim-mismatch', 'legacy-window', 'unbound', 'cli-identity', 'in-process', 'none'];
const RULES = Object.keys(VIA_OF);
/** Rules that admit on shared teams: their basis lists at least one, each once. Every other rule has an empty basis. */
const SHARED_RULES = ['roster-shared', 'canvas-shared', 'remote-ref-samezone', 'remote-ref-foreign', 'remote-ref-cli', 'peer-org', 'request-recovery'];
/** A record born more than this far in the future is a forgery or a broken clock, not a birth. */
export const AUTH_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
/** Does a verified claim's signed zone cover the judged caller (the same name, or `<zone>/…`)? */
export const claimCovers = (caller, claimCaller) => claimCaller !== '' && (caller === claimCaller || caller.startsWith(`${claimCaller}/`));
/** The one constructor of a record: from an admitted decision and the delivery's facts. Frozen. */
export function buildAuthorization(admission, facts) {
    return Object.freeze({
        v: 1,
        caller: facts.caller,
        proof: facts.proof,
        ...(facts.claim !== undefined ? { claim: Object.freeze({ caller: facts.claim.caller, origin: facts.claim.origin }) } : {}),
        ingress: facts.ingress,
        via: admission.via,
        ...(facts.carrierUrl !== undefined ? { carrier_url: facts.carrierUrl } : {}),
        ...(facts.carrierKey !== undefined ? { carrier_key: facts.carrierKey } : {}),
        ...(facts.callerKey !== undefined ? { caller_key: facts.callerKey } : {}),
        admission_rule: admission.rule,
        basis: Object.freeze([...admission.basis]),
        allowlist_version: facts.allowlistVersion,
        target: facts.target,
        receipt_target: facts.receiptTarget,
        received_at: facts.receivedAt,
        ...(facts.targetBusy === true ? { target_busy: true } : {}),
    });
}
/**
 * #114 S5: the canonical JSON of one authorization record — the single
 * implementation `authRef` hashes. Fixed key order (the {@link
 * TaskAuthorization} declaration order), absent optional fields omitted,
 * `basis` sorted and deduplicated (it is a set: the order admission found its
 * teams in is not part of the authority), no whitespace. Persisted key order
 * never matters, so a restored record yields the same ref as its original.
 */
export function canonicalAuthorization(auth) {
    return JSON.stringify({
        v: auth.v,
        caller: auth.caller,
        proof: auth.proof,
        ...(auth.claim !== undefined ? { claim: { caller: auth.claim.caller, origin: auth.claim.origin } } : {}),
        ingress: auth.ingress,
        via: auth.via,
        ...(auth.carrier_url !== undefined ? { carrier_url: auth.carrier_url } : {}),
        ...(auth.carrier_key !== undefined ? { carrier_key: auth.carrier_key } : {}),
        ...(auth.caller_key !== undefined ? { caller_key: auth.caller_key } : {}),
        admission_rule: auth.admission_rule,
        basis: sortedUnique(auth.basis),
        allowlist_version: auth.allowlist_version,
        target: auth.target,
        receipt_target: auth.receipt_target,
        received_at: auth.received_at,
        ...(auth.target_busy === true ? { target_busy: true } : {}),
    });
}
/**
 * #114 S5: the auto-receipt envelope's `authRef` — the first 16 hex of
 * sha256 over {@link canonicalAuthorization}. Pins which inbound record a
 * host-synthesized receipt answers; recorded for audit, judged by S4.
 */
export function authorizationRef(auth) {
    return createHash('sha256').update(canonicalAuthorization(auth)).digest('hex').slice(0, 16);
}
const boundedString = (v, allowEmpty = false) => typeof v === 'string' && (allowEmpty || v !== '') && v.length <= AUTH_STRING_CAP;
const validCarrierUrl = (v) => {
    if (!boundedString(v))
        return false;
    try {
        const url = new URL(v);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === v;
    }
    catch {
        return false;
    }
};
/**
 * Restore-side allowlist for one persisted record (design §2.5): all of it or
 * none of it — a record with any field outside its closed set or bounds, or
 * any combination admission could never have produced, is dropped whole (the
 * row is kept, as a pre-S2 row), never partially adopted. Later slices (S4
 * settlement) trust what survives, so a corrupt or hand-edited tasks.json
 * must not be able to plant a plausible record.
 * @param now - the restore clock, for the future-birth bound.
 */
export function parseAuthorization(raw, now = Date.now()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const r = raw;
    if (r.v !== 1)
        return undefined;
    // Admission always refuses an anonymous caller, and a receipt is always owed to someone.
    if (!boundedString(r.caller) || !boundedString(r.target) || !boundedString(r.receipt_target))
        return undefined;
    if (typeof r.proof !== 'string' || !PROOFS.includes(r.proof))
        return undefined;
    if (r.ingress !== 'wire' && r.ingress !== 'local')
        return undefined;
    if (typeof r.admission_rule !== 'string' || !RULES.includes(r.admission_rule))
        return undefined;
    const rule = r.admission_rule;
    if (r.via !== VIA_OF[rule])
        return undefined;
    if (rule === 'remote-ref-cli' || rule === 'request-recovery' ? !validCarrierUrl(r.carrier_url) : r.carrier_url !== undefined)
        return undefined;
    if (r.caller_key !== undefined && (!CLI_HANDLE_RE.test(String(r.caller)) || typeof r.caller_key !== 'string' || r.caller_key.length === 0 || r.caller_key.length > 512))
        return undefined;
    if (r.carrier_key !== undefined && (rule !== 'remote-ref-cli' || r.ingress !== 'wire' || r.caller_key === undefined || r.receipt_target !== r.caller || !r.target.includes('/canvas/') || !boundedString(r.carrier_key) || r.carrier_key === r.caller_key))
        return undefined;
    if (!Array.isArray(r.basis) || r.basis.length > AUTH_BASIS_CAP || !r.basis.every(b => boundedString(b)))
        return undefined;
    if (new Set(r.basis).size !== r.basis.length)
        return undefined;
    if (SHARED_RULES.includes(rule) ? r.basis.length === 0 : r.basis.length !== 0)
        return undefined;
    // The wire proves identity by envelope or not at all; an in-process birth is local, and local-exempt only exists there.
    if (r.ingress === 'wire' ? !['origin-claim', 'claim-mismatch', 'legacy-window', 'unbound', 'cli-identity'].includes(r.proof) : r.proof !== 'in-process')
        return undefined;
    if (rule === 'local-exempt' && r.ingress !== 'local')
        return undefined;
    if (typeof r.allowlist_version !== 'string' || !/^al1:[0-9a-f]{16}$/.test(r.allowlist_version))
        return undefined;
    if (typeof r.received_at !== 'number' || !Number.isInteger(r.received_at) || r.received_at < 0 || r.received_at > now + AUTH_CLOCK_SKEW_MS)
        return undefined;
    if (r.target_busy !== undefined && r.target_busy !== true)
        return undefined;
    let claim;
    if (r.claim !== undefined) {
        const c = r.claim;
        if (c === null || typeof c !== 'object' || !boundedString(c.caller) || !boundedString(c.origin))
            return undefined;
        claim = { caller: c.caller, origin: c.origin };
    }
    // Unbound and deposited-CLI proofs retain their key/card claim for audit, but do not assert origin.
    const claimProof = ['origin-claim', 'claim-mismatch', 'unbound', 'cli-identity'].includes(r.proof);
    if ((claim !== undefined) !== claimProof)
        return undefined;
    if (claim !== undefined && r.proof === 'origin-claim' && (rule === 'remote-ref-cli' || rule === 'request-recovery' ? claim.origin !== r.carrier_url : !claimCovers(r.caller, claim.caller)))
        return undefined;
    if ((rule === 'remote-ref-cli' || rule === 'request-recovery') && (r.proof !== 'origin-claim' || claim === undefined))
        return undefined;
    return buildAuthorization({ ok: true, via: VIA_OF[rule], rule, basis: r.basis }, {
        caller: r.caller, proof: r.proof, ...(claim !== undefined ? { claim } : {}),
        ...(rule === 'remote-ref-cli' || rule === 'request-recovery' ? { carrierUrl: r.carrier_url } : {}),
        ...(r.caller_key !== undefined ? { callerKey: r.caller_key } : {}),
        ...(r.carrier_key !== undefined ? { carrierKey: r.carrier_key } : {}),
        ingress: r.ingress, allowlistVersion: r.allowlist_version, target: r.target,
        receiptTarget: r.receipt_target, receivedAt: r.received_at, targetBusy: r.target_busy === true,
    });
}
const originOfUrl = (url) => {
    try {
        return new URL(url).origin;
    }
    catch {
        return undefined;
    }
};
/**
 * Is this settler on the task's authorization chain? Pure. The chain:
 * - `target`: the settler IS the team the task went to (an inbound row: its
 *   record's target). Where that target lives decides how it may speak: a
 *   LOCAL row's target (an inbound row, or an outbound row delivered on this
 *   host) lives here, so it settles in-process only; a REMOTE row's target
 *   settles over the wire with an OriginClaim that covers it AND comes from
 *   the row's peer origin (a zone name alone is self-signable — review of
 *   PR #140 P1-1/P1-3);
 * - `target-member`: the team is a canvas and the settler the member that
 *   received the task (`deliveredTo`, #139) — one of its current members for
 *   a row born before the field — under the same where-it-lives rule;
 * - `host-face`: the target's host settling on its behalf — an envelope
 *   `onBehalfOf` naming the target (a member, or for a bare zone team one of
 *   that zone's faces — the one that received it once `deliveredTo` is
 *   known), carried locally by THIS host's process label, or across hosts by
 *   the peer's process label (its card's session once recorded) with a
 *   verified claim from the row's peer: its origin, or its card key (#139);
 * - `compat`: an older host's auto-receipt (no onBehalfOf, its process label —
 *   never a session face) with a verified claim from the row's peer origin
 *   (design §6);
 * - `legacy`: an inbound row born before S2 (no record) — allowed, counted.
 * A remote target or member without a covering claim is `settler-unverified`;
 * an onBehalfOf for someone else is `on-behalf-mismatch`; anything else is
 * off-chain (`echo-off-chain` for an echo match).
 */
export function judgeSettlement(row, settler, facts) {
    const inbound = row.direction === 'inbound';
    if (inbound && row.auth === undefined)
        return { ok: true, role: 'legacy' };
    const target = inbound ? row.auth.target : row.team;
    // #125 P2a: when a valid explicit handoff chain exists, its tail alone is the active delegated holder
    // (single-active-holder enforcement); un-delegated rows keep #139's strict `[deliveredTo]` boundary.
    const delegation = activeDelegationHolder({ team: target, deliveredTo: row.deliveredTo, delegations: row.delegations });
    const delegatedTail = delegation.delegated ? delegation.last : undefined;
    const members = delegatedTail !== undefined
        ? [delegatedTail.to]
        : row.deliveredTo !== undefined ? [row.deliveredTo] : row.forwarded === true ? row.receiverMembers ?? [] : facts.membersOf(target) ?? [];
    const localBirth = inbound || row.peer === 'local' || row.peer.startsWith('local:');
    // #125 P2b: on a creditor row (`!inbound`), a cross-host delegation pinned to `toPeerKey` moves active
    // settlement authority to that remote host even when the task was originally delivered locally.
    const remoteDelegated = !inbound && delegatedTail?.toPeerKey !== undefined;
    const local = localBirth && !remoteDelegated;
    const peerOrigin = localBirth ? undefined : originOfUrl(row.peer);
    // #139: the peer is its signing key, not one spelling of its address — a host
    // bound to 0.0.0.0 signs with its LAN URL while it was dialed over Tailscale.
    const fromPeerOrigin = settler.ingress === 'wire' && peerOrigin !== undefined &&
        (settler.claimOrigin === peerOrigin || (row.peerKey !== undefined && settler.claimKey === row.peerKey));
    // #139 (scope-off residual of N1): across hosts the process label is the
    // peer card's session label when the row recorded it; another bare label
    // on that host (an unjoined session) is not its host face.
    const peerHostLabel = (caller) => !caller.includes('/') && (row.peerHost === undefined || caller === row.peerHost);
    const offChain = () => ({ ok: false, reason: facts.echo === true ? 'echo-off-chain' : 'settler-off-chain' });
    if (facts.onBehalfOf !== undefined) {
        // A bare zone team (the process face) is answered by one of that zone's session faces.
        const forTarget = remoteDelegated
            ? members.includes(facts.onBehalfOf)
            : facts.onBehalfOf === target || members.includes(facts.onBehalfOf) ||
                (row.deliveredTo === undefined && !target.includes('/') && facts.onBehalfOf.startsWith(`${target}/`));
        // Across hosts the peer signs for ALL its sessions with one zone claim, so the
        // origin alone cannot tell its host from another session on it: the host face
        // is a process label, never a session face (review of PR #140 round 2, N1).
        const delegatedHost = remoteDelegated
            ? settler.ingress === 'wire' && settler.proof === 'origin-claim' && settler.claimKey === delegatedTail.toPeerKey && !settler.caller.includes('/') && (delegatedTail.toPeerHost === undefined || settler.caller === delegatedTail.toPeerHost)
            : fromPeerOrigin && peerHostLabel(settler.caller);
        const asHost = local ? settler.ingress === 'local' && settler.caller === facts.hostLabel : delegatedHost;
        if (forTarget && asHost)
            return { ok: true, role: 'host-face' };
        if (!forTarget && asHost)
            return { ok: false, reason: 'on-behalf-mismatch' };
    }
    const isTarget = settler.caller === target;
    const isMember = !isTarget && members.includes(settler.caller);
    if (isTarget || isMember) {
        // Weak content echoes never settle via a delegated handoff chain (#125 P2a).
        if (!isTarget && delegatedTail !== undefined && facts.echo === true)
            return offChain();
        const role = isTarget ? 'target' : delegatedTail !== undefined ? 'delegated-member' : 'target-member';
        if (isTarget ? localBirth : local)
            return settler.ingress === 'local' ? { ok: true, role } : offChain();
        if (settler.ingress !== 'wire')
            return offChain();
        if (settler.proof !== 'origin-claim')
            return { ok: false, reason: 'settler-unverified' };
        if (!isTarget && remoteDelegated) {
            return settler.claimKey === delegatedTail.toPeerKey ? { ok: true, role } : offChain();
        }
        return fromPeerOrigin ? { ok: true, role } : offChain();
    }
    // compat is an older HOST's own auto-receipt: its process label, never a
    // session face (another session on the peer host is not the target).
    if (facts.onBehalfOf === undefined && fromPeerOrigin && peerHostLabel(settler.caller))
        return { ok: true, role: 'compat' };
    return offChain();
}
