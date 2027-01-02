/**
 * Persisted canvas teams: user-composed multi-member routing groups under
 * the a2a home (`a2a/canvas.json`). A canvas team is a named set of member
 * references in one of two shapes: a local session id (a joined session
 * node on this host) or a remote team handle (`<zone>/<id8>`, a session
 * node published by a peer — one member may sit in many teams). Routing to
 * `<team>/canvas/<name>` resolves the first live local member, wakes the
 * first cold local one, then falls through to the remote members in order
 * (the directory resolves their handles; remote nodes never wake from
 * here). The dispatching session itself is exempt from the local tiers
 * (issue #41: the self-route rule extends to canvas — an initiator
 * occupying a member slot never captures its own dispatch, which would
 * only echo home; the seam lives in the dispatch layer, the store stays
 * pure). Membership order is the routing priority (member list order),
 * preserved verbatim on disk. Plain JSON, one writer (the control routes),
 * read fresh by the state route.
 * @module @nelsonlongxiang/dsh-open-a2a-net/canvas-store
 */
import { parseDisplayLabel } from "./owner-settings.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { CLI_HANDLE_RE } from "./cli-deposit.js";
import { splitQualifiedMember, validMemberOwner, memberProvenance, splitTeamRef, validTeamOwner } from "./canvas-member.js";
import { shortSessionId } from "./session-short-id.js";
/** A bare session handle is not a CLI identity or a qualified owner selector. */
export function legacyBareMember(id) {
    return isRemoteMemberRef(id) && !CLI_HANDLE_RE.test(id) && !/@[0-9a-f]{8}$/.test(id);
}
const PAIR_GRANT_ID_RE = /^pair_[0-9a-f]{16}$/;
/** A child's slots: 1 to 16, 3 unless the owner sets it. */
export const CHILD_SLOTS_DEFAULT = 3;
export const CHILD_SLOTS_MAX = 16;
/** Whether a stored snapshot holds the handle as some team's member or requester. */
const linkedIn = (snapshot, handle) => (snapshot.teams ?? []).some(t => t.members.includes(handle)) || Object.values(snapshot.requesters ?? {}).some(list => Array.isArray(list) && list.includes(handle));
const validSlots = (n) => Number.isInteger(n) && n >= 1 && n <= CHILD_SLOTS_MAX;
/** Upper bounds: a canvas taxonomy, not a database. */
export const CANVAS_TEAM_CAP = 64;
export const CANVAS_MEMBER_CAP = 32;
/** Longest accepted team name (same budget as group names). */
export const CANVAS_NAME_MAX = 40;
/**
 * Whether one member entry references a remote node rather than a local
 * session id. Remote refs are zone-qualified team handles (`<zone>/<id8>`),
 * so the '/'-test is deterministic: local session ids (`session-<uuid>`,
 * `import-<uuid>`) never contain one, and canvas team names — the only other
 * strings in a member slot — are barred from '/' at creation.
 */
export function isRemoteMemberRef(id) {
    return id.includes('/');
}
/**
 * Shape-gate for a remote member reference at the control-route seam: at
 * least one '/'-delimited segment on each side, no whitespace. The registry
 * cross-check lives in the UI (the picker offers discovered rows only);
 * this gate keeps malformed strings out of the persisted file.
 */
export function validRemoteMemberRef(id) {
    const trimmed = id.trim();
    return trimmed === id && isRemoteMemberRef(id) && !/\s/.test(id)
        && !id.startsWith('/') && !id.endsWith('/') && !id.includes('//');
}
function validName(raw) {
    const clean = raw.trim();
    if (clean === '' || clean.length > CANVAS_NAME_MAX)
        return undefined;
    // '/' would nest the wire namespace (<team>/canvas/a/b); pure digits would
    // reorder under JSON.parse's integer-like key ordering if the store ever
    // migrated to a keyed map — both stay out now.
    if (clean.includes('/') || /^\d+$/.test(clean))
        return undefined;
    return clean;
}
/** A NEW canvas name: `@<8 lowercase hex>` at the end is the owner-fingerprint suffix of a routing id (#282 S2), never part of a name.
 *  An existing canvas with such a name still loads; it is reached by its full id `<zone>/canvas/<name>@<own fp8>`. */
function validNewName(raw) {
    const clean = validName(raw);
    return clean === undefined || /@[0-9a-f]{8}$/.test(clean) ? undefined : clean;
}
/**
 * Bounded canvas-team store with last-write-wins persistence. Pure of any
 * registry knowledge: callers validate join state and resolve members.
 */
export class CanvasStore {
    options;
    /** Team entries in creation order; members in add order (routing priority). */
    teams = [];
    cliHome = {};
    cliHomeCleared = new Set();
    suspended = [];
    revision = 0;
    committed = '';
    memberOwners = {};
    roots = new Set();
    children = {};
    requesters = {};
    seatKeys = {};
    /** #953: display labels by team name; the name stays the address. */
    labels = new Map();
    /** #838 S2b: memberships granted solely by host pairing (`team -> { member -> pairId }`). */
    pairGrants = {};
    /** #838 S2c: external CLI requester links granted solely by host pairing (`team -> { requester -> pairId }`). */
    requesterPairGrants = {};
    disk;
    readOnlyReason = '';
    lastWriteError = '';
    lastWriteReplaced = false;
    failedSuspension = false;
    path;
    listeners = new Set();
    /**
     * @param path - the snapshot file; an empty path keeps the store in memory.
     */
    constructor(path, options = {}) {
        this.options = options;
        this.path = path;
        this.restore();
        this.committed = this.serialize();
    }
    /**
     * Observe changes: the listener runs after every write that changed the
     * store (never on restore). A throwing listener cannot break the write.
     * @param listener - called with no arguments.
     * @returns the unsubscribe function.
     */
    onChange(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
    /** Load a persisted snapshot, if present and well-formed. */
    restore() {
        if (this.path === '' || !existsSync(this.path))
            return;
        try {
            this.disk = readFileSync(this.path, 'utf8');
            const snapshot = JSON.parse(this.disk);
            if (snapshot?.formatVersion !== undefined && snapshot.formatVersion !== 2) {
                this.readOnlyReason = 'unsupported canvas formatVersion';
                return;
            }
            if (snapshot?.memberOwners && typeof snapshot.memberOwners === 'object' && !Array.isArray(snapshot.memberOwners))
                this.memberOwners = { ...snapshot.memberOwners };
            if (snapshot?.formatVersion === 2) {
                if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !Array.isArray(snapshot.suspendedMembers) || !Array.isArray(snapshot.teams) || snapshot.teams.length > CANVAS_TEAM_CAP)
                    throw Error('incomplete or oversized canvas v2 snapshot');
                const names = new Set();
                for (const entry of snapshot.teams) {
                    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || validName(entry.name) !== entry.name || names.has(entry.name) || !Array.isArray(entry.members) || entry.members.length > CANVAS_MEMBER_CAP)
                        throw Error('invalid canvas v2 team');
                    names.add(entry.name);
                    const members = new Set();
                    for (const member of entry.members) {
                        if (typeof member !== 'string' || member === '' || /[\x00-\x1f\x7f]/.test(member) || members.has(member))
                            throw Error('invalid canvas v2 member');
                        members.add(member);
                    }
                }
                if (snapshot.memberOwners !== undefined && (snapshot.memberOwners === null || typeof snapshot.memberOwners !== 'object' || Array.isArray(snapshot.memberOwners) || Object.entries(snapshot.memberOwners).some(([ref, key]) => typeof key !== 'string' || !validMemberOwner(ref, key))))
                    throw Error('invalid canvas v2 owners');
                const fpKeys = new Map();
                for (const [ref, key] of Object.entries(snapshot.memberOwners ?? {})) {
                    const fp = splitQualifiedMember(ref).fingerprint;
                    if (fpKeys.has(fp) && fpKeys.get(fp) !== key)
                        throw Error('conflicting canvas member fingerprints');
                    fpKeys.set(fp, key);
                }
                if (snapshot.cliHome !== undefined && (snapshot.cliHome === null || typeof snapshot.cliHome !== 'object' || Array.isArray(snapshot.cliHome) || Object.entries(snapshot.cliHome).some(([handle, home]) => !CLI_HANDLE_RE.test(handle) || typeof home !== 'string' || !validHomeOrigin(home) || !linkedIn(snapshot, handle))))
                    throw Error('invalid canvas v2 CLI homes');
                if (snapshot.cliHomeCleared !== undefined && (!Array.isArray(snapshot.cliHomeCleared) || new Set(snapshot.cliHomeCleared).size !== snapshot.cliHomeCleared.length || snapshot.cliHomeCleared.some(handle => typeof handle !== 'string' || !CLI_HANDLE_RE.test(handle) || !linkedIn(snapshot, handle))))
                    throw Error('invalid canvas v2 cleared homes');
                if (snapshot.pairGrants !== undefined) {
                    if (snapshot.pairGrants === null || typeof snapshot.pairGrants !== 'object' || Array.isArray(snapshot.pairGrants))
                        throw Error('invalid canvas v2 pairGrants');
                    for (const [teamName, grants] of Object.entries(snapshot.pairGrants)) {
                        const team = snapshot.teams.find(t => t.name === teamName);
                        if (team === undefined || grants === null || typeof grants !== 'object' || Array.isArray(grants))
                            throw Error('invalid canvas v2 pairGrants');
                        for (const [member, pairId] of Object.entries(grants)) {
                            if (!team.members.includes(member) || typeof pairId !== 'string' || !PAIR_GRANT_ID_RE.test(pairId))
                                throw Error('invalid canvas v2 pairGrants');
                        }
                    }
                }
                if (snapshot.requesterPairGrants !== undefined) {
                    if (snapshot.requesterPairGrants === null || typeof snapshot.requesterPairGrants !== 'object' || Array.isArray(snapshot.requesterPairGrants))
                        throw Error('invalid canvas v2 requesterPairGrants');
                    const reqMap = snapshot.requesters && typeof snapshot.requesters === 'object' && !Array.isArray(snapshot.requesters) ? snapshot.requesters : undefined;
                    for (const [teamName, grants] of Object.entries(snapshot.requesterPairGrants)) {
                        const list = reqMap?.[teamName];
                        if (!Array.isArray(list) || grants === null || typeof grants !== 'object' || Array.isArray(grants))
                            throw Error('invalid canvas v2 requesterPairGrants');
                        for (const [handle, pairId] of Object.entries(grants)) {
                            if (!CLI_HANDLE_RE.test(handle) || !list.includes(handle) || typeof pairId !== 'string' || !PAIR_GRANT_ID_RE.test(pairId))
                                throw Error('invalid canvas v2 requesterPairGrants');
                        }
                    }
                }
            }
            this.revision = Number.isSafeInteger(snapshot?.revision) && snapshot.revision >= 0 ? snapshot.revision : 0;
            if (snapshot?.suspendedMembers !== undefined) {
                if (!Array.isArray(snapshot.suspendedMembers))
                    throw Error('invalid suspension records');
                const seen = new Set();
                for (const row of snapshot.suspendedMembers) {
                    if (!row || typeof row.team !== 'string' || typeof row.member !== 'string' || typeof row.localSessionId !== 'string' || !['leave', 'archive', 'remove'].includes(row.reason) || typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at)) || typeof row.token !== 'string' || !row.token)
                        throw Error('invalid suspension record');
                    if (snapshot.formatVersion === 2 && !snapshot.teams?.some(t => t.name === row.team && t.members.includes(row.member)))
                        throw Error('orphan suspension record');
                    const key = JSON.stringify([row.team, row.member, row.reason, row.localSessionId]);
                    if (seen.has(key))
                        throw Error('duplicate suspension record');
                    seen.add(key);
                    this.suspended.push({ ...row });
                }
            }
            if (!Array.isArray(snapshot?.teams))
                return;
            const kept = [];
            for (const entry of snapshot.teams) {
                if (entry === null || typeof entry !== 'object')
                    continue;
                if (validName(String(entry.name)) === undefined)
                    continue;
                const members = Array.isArray(entry.members)
                    ? entry.members.filter((id) => typeof id === 'string' && id !== '').slice(0, CANVAS_MEMBER_CAP)
                    : [];
                if (kept.some(t => t.name === entry.name))
                    continue;
                kept.push({ name: String(entry.name), members });
            }
            this.teams = kept.slice(0, CANVAS_TEAM_CAP);
            this.restoreRequesters(snapshot);
            this.restoreSeatKeys(snapshot);
            this.restoreLabels(snapshot);
            this.restorePairGrants(snapshot);
            this.restoreRequesterPairGrants(snapshot);
            if (snapshot.cliHome !== null && typeof snapshot.cliHome === 'object' && !Array.isArray(snapshot.cliHome)) {
                for (const [handle, home] of Object.entries(snapshot.cliHome)) {
                    if (CLI_HANDLE_RE.test(handle) && typeof home === 'string' && validHomeOrigin(home) && this.linked(handle))
                        this.cliHome[handle] = home;
                }
            }
            this.restoreRoots(snapshot);
            if (Array.isArray(snapshot.cliHomeCleared))
                for (const handle of snapshot.cliHomeCleared) {
                    if (typeof handle === 'string' && CLI_HANDLE_RE.test(handle) && this.cliHome[handle] === undefined && this.linked(handle))
                        this.cliHomeCleared.add(handle);
                }
        }
        catch {
            this.teams = [];
            this.suspended = [];
            this.requesters = {};
            this.pairGrants = {};
            this.requesterPairGrants = {};
            // A malformed v2 suspension must never silently reactivate members.
            if (this.disk?.includes('suspendedMembers') || this.disk?.includes('formatVersion'))
                this.readOnlyReason = 'invalid canvas v2 snapshot';
        }
    }
    /** R7: roots must be existing teams; a child is a well-formed team ref under its own key; malformed entries are dropped. */
    restoreRoots(snapshot) {
        this.roots = new Set((Array.isArray(snapshot.roots) ? snapshot.roots : []).filter((name) => typeof name === 'string' && this.teams.some(t => t.name === name)));
        this.children = {};
        const raw = snapshot.children;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            return;
        for (const [name, list] of Object.entries(raw)) {
            if (!this.roots.has(name) || !Array.isArray(list))
                continue;
            const kept = [];
            for (const row of list) {
                const child = row;
                if (typeof child?.ref !== 'string' || typeof child.key !== 'string' || !validTeamOwner(child.ref, child.key) || !validSlots(child.slots) || kept.some(k => k.ref === child.ref))
                    continue;
                kept.push({ ref: child.ref, key: child.key, slots: child.slots, ...(typeof child.identity === 'string' && CLI_HANDLE_RE.test(child.identity) ? { identity: child.identity } : {}) });
            }
            if (kept.length > 0)
                this.children[name] = kept.slice(0, CANVAS_MEMBER_CAP);
        }
    }
    /** S5: requesters of existing teams, CLI handles only, each once and never also a member of that team. */
    restoreRequesters(snapshot) {
        this.requesters = {};
        const raw = snapshot.requesters;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            return;
        for (const [name, list] of Object.entries(raw)) {
            const team = this.teams.find(t => t.name === name);
            if (team === undefined || !Array.isArray(list))
                continue;
            const kept = [...new Set(list.filter((h) => typeof h === 'string' && CLI_HANDLE_RE.test(h) && !team.members.includes(h)))].slice(0, CANVAS_MEMBER_CAP);
            if (kept.length > 0)
                this.requesters[name] = kept;
        }
    }
    /** #953: a label survives a restart only for a team that exists and only if it still passes the label rules. */
    restoreLabels(snapshot) {
        this.labels.clear();
        const raw = snapshot.labels;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            return;
        for (const [name, label] of Object.entries(raw)) {
            const clean = parseDisplayLabel(label);
            if (clean !== undefined && this.hasTeam(name))
                this.labels.set(name, clean);
        }
    }
    /** #838 S2b: pair-granted memberships survive restart only for existing team members with valid pairIds. */
    restorePairGrants(snapshot) {
        this.pairGrants = {};
        const raw = snapshot.pairGrants;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            return;
        for (const [name, grants] of Object.entries(raw)) {
            const team = this.teams.find(t => t.name === name);
            if (team === undefined || grants === null || typeof grants !== 'object' || Array.isArray(grants))
                continue;
            const kept = {};
            for (const [member, pairId] of Object.entries(grants)) {
                if (team.members.includes(member) && typeof pairId === 'string' && PAIR_GRANT_ID_RE.test(pairId))
                    kept[member] = pairId;
            }
            if (Object.keys(kept).length > 0)
                this.pairGrants[name] = kept;
        }
    }
    setPairGrant(team, member, pairId) {
        const map = this.pairGrants[team] ?? {};
        map[member] = pairId;
        this.pairGrants[team] = map;
    }
    clearPairGrant(team, member) {
        const map = this.pairGrants[team];
        if (map === undefined || !Object.hasOwn(map, member))
            return false;
        delete map[member];
        if (Object.keys(map).length === 0)
            delete this.pairGrants[team];
        return true;
    }
    /** #838 S2b: the pairId that solely granted `(name, member)`, or undefined when independently authorized. */
    pairGrantOf(name, member) { return this.pairGrants[name]?.[member]; }
    /** #838 S2c: pair-granted external CLI requester links survive restart only for existing team requesters with valid pairIds. */
    restoreRequesterPairGrants(snapshot) {
        this.requesterPairGrants = {};
        const raw = snapshot.requesterPairGrants;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            return;
        for (const [name, grants] of Object.entries(raw)) {
            const list = this.requesters[name];
            if (list === undefined || grants === null || typeof grants !== 'object' || Array.isArray(grants))
                continue;
            const kept = {};
            for (const [handle, pairId] of Object.entries(grants)) {
                if (CLI_HANDLE_RE.test(handle) && list.includes(handle) && typeof pairId === 'string' && PAIR_GRANT_ID_RE.test(pairId))
                    kept[handle] = pairId;
            }
            if (Object.keys(kept).length > 0)
                this.requesterPairGrants[name] = kept;
        }
    }
    setRequesterPairGrant(team, handle, pairId) {
        const map = this.requesterPairGrants[team] ?? {};
        map[handle] = pairId;
        this.requesterPairGrants[team] = map;
    }
    clearRequesterPairGrant(team, handle) {
        const map = this.requesterPairGrants[team];
        if (map === undefined || !Object.hasOwn(map, handle))
            return false;
        delete map[handle];
        if (Object.keys(map).length === 0)
            delete this.requesterPairGrants[team];
        return true;
    }
    /** #838 S2c: the pairId that solely granted external requester `(name, handle)`, or undefined when independently authorized. */
    requesterPairGrantOf(name, handle) { return this.requesterPairGrants[name]?.[handle]; }
    /** Pi platform P2: pinned seat keys of CLI handles that are still members somewhere; anything else is dropped. */
    restoreSeatKeys(snapshot) {
        this.seatKeys = {};
        const raw = snapshot.seatKeys;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            return;
        for (const [handle, key] of Object.entries(raw)) {
            if (CLI_HANDLE_RE.test(handle) && typeof key === 'string' && key !== '' && key.length <= 200 && this.teams.some(t => t.members.includes(handle)))
                this.seatKeys[handle] = key;
        }
    }
    /** Pi platform P2: the key pinned for a Pi seat, or undefined for any other member. */
    seatKeyOf(handle) { return this.seatKeys[handle]; }
    /** Whether some team holds the handle as a member or a requester (a pinned home lives only that long). */
    linked(handle) {
        return this.teams.some(t => t.members.includes(handle)) || Object.values(this.requesters).some(list => list.includes(handle));
    }
    /** Persist the current snapshot (no-op without a path), then tell the listeners. */
    persist() {
        try {
            this.write();
            this.committed = this.serialize();
            this.lastWriteError = '';
        }
        catch (error) {
            this.lastWriteError = String(error);
            if (!this.lastWriteReplaced) {
                const previous = JSON.parse(this.committed);
                this.teams = previous.teams.map(t => ({ name: t.name, members: [...t.members] }));
                this.suspended = [...previous.suspendedMembers ?? []];
                this.memberOwners = { ...previous.memberOwners };
                this.cliHome = { ...previous.cliHome };
                this.cliHomeCleared = new Set(previous.cliHomeCleared);
                this.roots = new Set(previous.roots ?? []);
                this.children = Object.fromEntries(Object.entries(previous.children ?? {}).map(([name, list]) => [name, list.map(c => ({ ...c }))]));
                this.requesters = Object.fromEntries(Object.entries(previous.requesters ?? {}).map(([name, list]) => [name, [...list]]));
                this.seatKeys = { ...previous.seatKeys };
                this.labels = new Map(Object.entries(previous.labels ?? {}));
                this.pairGrants = Object.fromEntries(Object.entries(previous.pairGrants ?? {}).map(([name, grants]) => [name, { ...grants }]));
                this.requesterPairGrants = Object.fromEntries(Object.entries(previous.requesterPairGrants ?? {}).map(([name, grants]) => [name, { ...grants }]));
                this.revision = previous.revision ?? 0;
            }
            else if (!this.readOnlyReason) {
                // The file on disk was already replaced: keep memory aligned with committed disk state and fail closed.
                this.readOnlyReason = 'canvas persistence failed after rename: ' + String(error);
            }
            throw error;
        }
        for (const listener of this.listeners) {
            try {
                listener();
            }
            catch { /* a listener's failure is its own */ }
        }
    }
    serialize() {
        return JSON.stringify({ teams: this.teams, memberOwners: this.memberOwners, suspendedMembers: this.suspended, cliHome: this.cliHome, cliHomeCleared: [...this.cliHomeCleared], roots: [...this.roots], children: this.children, requesters: this.requesters, seatKeys: this.seatKeys, labels: Object.fromEntries(this.labels), pairGrants: this.pairGrants, requesterPairGrants: this.requesterPairGrants, revision: this.revision });
    }
    write() {
        this.lastWriteReplaced = false;
        if (this.readOnlyReason)
            throw Error(this.readOnlyReason);
        const revision = this.revision + 1;
        const snapshot = { formatVersion: 2, revision,
            teams: this.teams.map(t => ({ name: t.name, members: [...t.members] })),
            suspendedMembers: this.suspended.map(r => ({ ...r })),
            ...(Object.keys(this.memberOwners).length ? { memberOwners: this.memberOwners } : {}),
            ...(Object.keys(this.cliHome).length ? { cliHome: { ...this.cliHome } } : {}),
            ...(this.cliHomeCleared.size ? { cliHomeCleared: [...this.cliHomeCleared] } : {}),
            ...(this.roots.size ? { roots: [...this.roots] } : {}),
            ...(Object.keys(this.children).length ? { children: Object.fromEntries(Object.entries(this.children).map(([name, list]) => [name, list.map(c => ({ ...c }))])) } : {}),
            ...(Object.keys(this.requesters).length ? { requesters: Object.fromEntries(Object.entries(this.requesters).map(([name, list]) => [name, [...list]])) } : {}),
            ...(Object.keys(this.seatKeys).length ? { seatKeys: { ...this.seatKeys } } : {}),
            ...(this.labels.size > 0 ? { labels: Object.fromEntries(this.labels) } : {}),
            ...(Object.keys(this.pairGrants).length ? { pairGrants: Object.fromEntries(Object.entries(this.pairGrants).map(([name, grants]) => [name, { ...grants }])) } : {}),
            ...(Object.keys(this.requesterPairGrants).length ? { requesterPairGrants: Object.fromEntries(Object.entries(this.requesterPairGrants).map(([name, grants]) => [name, { ...grants }])) } : {}) };
        const bytes = JSON.stringify(snapshot);
        if (this.path !== '') {
            mkdirSync(dirname(this.path), { recursive: true });
            const lock = this.path + '.lock';
            // Never steal another writer's lock. Diagnostics do not authorize removal.
            try {
                mkdirSync(lock);
            }
            catch (error) {
                throw Error('canvas lock held at ' + lock + ': ' + JSON.stringify(this.lockInfo()) + ' (' + String(error) + ')');
            }
            let hasPrimaryError = false;
            try {
                writeFileSync(lock + '/owner.json', JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
                const current = existsSync(this.path) ? readFileSync(this.path, 'utf8') : undefined;
                if (current !== this.disk)
                    throw Error('canvas snapshot changed externally; reload before writing');
                let oldVersion;
                try {
                    oldVersion = current === undefined ? undefined : JSON.parse(current)?.formatVersion;
                }
                catch { /* back up malformed legacy data too */ }
                if (current !== undefined && oldVersion !== 2) {
                    const backup = this.path + '.pre-v2';
                    if (existsSync(backup)) {
                        if (readFileSync(backup, 'utf8') !== current)
                            throw Error('canvas pre-v2 backup differs; inspect before migration: ' + backup);
                    }
                    else
                        this.replaceFile(backup, current);
                }
                this.replaceFile(this.path, bytes, () => {
                    // Rename of canvas.json just committed on disk: advance disk/revision/committed immediately so any
                    // post-rename failure (directory fsync or lock cleanup) keeps memory aligned with the actual file on disk.
                    this.lastWriteReplaced = true;
                    this.disk = bytes;
                    this.revision = revision;
                    this.committed = this.serialize();
                });
            }
            catch (error) {
                hasPrimaryError = true;
                throw error;
            }
            finally {
                try {
                    rmSync(lock, { recursive: true });
                }
                catch (lockError) {
                    if (this.lastWriteReplaced && !this.readOnlyReason) {
                        this.readOnlyReason = 'canvas lock cleanup failed after rename: ' + String(lockError);
                    }
                    if (!hasPrimaryError)
                        throw lockError;
                }
            }
        }
        else {
            this.revision = revision;
        }
    }
    replaceFile(target, bytes, onReplaced) {
        const temporary = target + '.tmp-' + randomUUID();
        let renamed = false;
        let hasPrimaryError = false;
        try {
            writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
            const fd = openSync(temporary, 'r+');
            try {
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            renameSync(temporary, target);
            renamed = true;
            onReplaced?.();
            if (process.platform !== 'win32') {
                try {
                    const dir = openSync(dirname(target), 'r');
                    try {
                        fsyncSync(dir);
                    }
                    finally {
                        closeSync(dir);
                    }
                }
                catch (error) {
                    // Rename already committed: rolled-back memory must not be used as active state.
                    this.readOnlyReason = 'canvas directory fsync failed after rename: ' + String(error);
                    throw error;
                }
            }
        }
        catch (error) {
            hasPrimaryError = true;
            throw error;
        }
        finally {
            try {
                rmSync(temporary, { force: true });
            }
            catch (cleanupError) {
                if (renamed && !this.readOnlyReason) {
                    this.readOnlyReason = 'canvas post-rename cleanup failed: ' + String(cleanupError);
                }
                if (!hasPrimaryError)
                    throw cleanupError;
            }
        }
    }
    lockInfo() {
        const path = this.path + '.lock';
        if (this.path === '' || !existsSync(path))
            return undefined;
        try {
            return { path, owner: JSON.parse(readFileSync(path + '/owner.json', 'utf8')) };
        }
        catch (error) {
            return { path, error: 'owner metadata unavailable: ' + String(error) };
        }
    }
    /** Every team name, in creation order. */
    list() {
        return this.teams.map(t => t.name);
    }
    /** Whether the named team exists. */
    hasTeam(name) {
        return this.teams.some(t => t.name === name);
    }
    /** The named team's member ids in routing-priority order (a copy). */
    membersOf(name) {
        const entry = this.teams.find(t => t.name === name);
        if (this.readOnlyReason || this.failedSuspension)
            return [];
        return entry === undefined ? [] : entry.members.filter(id => {
            if (this.isSuspended(name, id) || (this.options.legacyBareMembers === false && legacyBareMember(id)))
                return false;
            const grantPairId = this.pairGrants[name]?.[id];
            if (grantPairId !== undefined && this.options.isPairActive !== undefined && !this.options.isPairActive(grantPairId))
                return false;
            if (this.options.ownPublicKey && id.includes('@') && !CLI_HANDLE_RE.test(id)) {
                const provenance = memberProvenance(id, this.memberOwners[id], this.options.ownPublicKey);
                return provenance === 'confirmed-local' || provenance === 'confirmed-remote';
            }
            return true;
        });
    }
    /** Inspection only: never use raw rows for routing, authorization or counts. */
    rawMembersOf(name) { return [...(this.teams.find(t => t.name === name)?.members ?? [])]; }
    isSuspended(name, member) { return this.suspended.some(r => r.team === name && r.member === member); }
    suspensionOf(name, member) { return this.suspended.filter(r => r.team === name && r.member === member).map(r => ({ ...r })); }
    state() {
        return { revision: this.revision, suspendedMembers: this.suspended.map(r => ({ ...r })),
            directoryFsync: process.platform === 'win32' ? 'unavailable on Windows; file fsync and atomic rename only' : 'required after rename',
            ...(this.lockInfo() ? { lock: this.lockInfo() } : {}),
            ...(this.readOnlyReason || this.failedSuspension || this.lastWriteError ? { error: this.readOnlyReason || (this.failedSuspension ? 'canvas suspension persistence failed; restart after repair' : this.lastWriteError) } : {}) };
    }
    ownerKeyOf(member) { return this.memberOwners[member]; }
    ownerConflict(member, key) {
        const fp = splitQualifiedMember(member)?.fingerprint;
        return Object.entries(this.memberOwners).some(([ref, pinned]) => (ref === member || splitQualifiedMember(ref)?.fingerprint === fp) && pinned !== key);
    }
    /** Owner control only: CAS the complete slot and preserve suspension plus routing priority. */
    confirmMember(team, member, replacement, ownerKey, revision, expectedOwner) {
        if (this.readOnlyReason || this.failedSuspension)
            return { ok: false, error: this.state().error };
        const entry = this.teams.find(t => t.name === team), index = entry?.members.indexOf(member) ?? -1;
        if (!entry || index < 0 || revision !== this.revision || expectedOwner !== (this.memberOwners[member] ?? null))
            return { ok: false, error: 'canvas version, member slot or owner changed; refresh first' };
        const originalHandle = splitQualifiedMember(member)?.handle ?? member;
        const replacementHandle = splitQualifiedMember(replacement)?.handle ?? replacement;
        if (member.includes('/') && (replacement.includes('/') ? originalHandle !== replacementHandle : !originalHandle.endsWith('/' + shortSessionId(replacement))))
            return { ok: false, error: 'confirmation must identify the same original session handle' };
        if (!member.includes('/') || !replacement || CLI_HANDLE_RE.test(member) || CLI_HANDLE_RE.test(replacement))
            return { ok: false, error: 'session provenance confirmation only; CLI homes use their own controls' };
        const qualified = splitQualifiedMember(replacement);
        if ((replacement.includes('/') && !qualified) || (qualified && (!ownerKey || !validMemberOwner(replacement, ownerKey) || this.ownerConflict(replacement, ownerKey))))
            return { ok: false, error: 'owner key/fingerprint conflict or unproved member' };
        if (this.memberOwners[member] !== undefined && (replacement !== member || ownerKey !== this.memberOwners[member]))
            return { ok: false, error: 'confirmed owner cannot be silently replaced' };
        const equivalent = entry.members.indexOf(replacement);
        if (equivalent >= 0 && equivalent !== index && this.suspensionOf(team, member).some(row => this.suspensionOf(team, replacement).some(other => other.reason === row.reason && other.localSessionId === row.localSessionId)))
            return { ok: false, error: 'both slots have independent matching suspension reasons; handle them explicitly before merging' };
        if (equivalent >= 0 && equivalent !== index)
            entry.members.splice(index, 1);
        else
            entry.members[index] = replacement;
        this.suspended = this.suspended.map(row => row.team === team && row.member === member ? { ...row, member: replacement } : row)
            .filter((row, i, all) => all.findIndex(other => other.team === row.team && other.member === row.member && other.reason === row.reason && other.localSessionId === row.localSessionId) === i);
        if (qualified)
            this.memberOwners[replacement] = ownerKey;
        this.clearPairGrant(team, member);
        this.clearPairGrant(team, replacement);
        try {
            this.persist();
            return { ok: true };
        }
        catch (error) {
            return { ok: false, error: String(error) };
        }
    }
    /** #1408: snapshot membership and suspension state before a two-store leave so a downstream joined.json failure can roll back. */
    captureRevokeRollback() {
        return {
            teams: this.teams.map(entry => ({ name: entry.name, members: [...entry.members] })),
            suspended: this.suspended.map(row => ({ ...row })),
        };
    }
    /** #1408: restore membership and suspension state captured by {@link captureRevokeRollback} and persist it back to disk.
     *  On pre-rename failure, persist() restores memory back to the committed (revoked) disk state and we lock read-only.
     *  On post-rename failure (directory fsync or lock cleanup after rename), persist() keeps memory aligned with the newly
     *  committed (restored) disk state and locks read-only. In both cases the error is rethrown for callers to surface. */
    restoreRevokeRollback(snap) {
        this.teams = snap.teams.map(entry => ({ name: entry.name, members: [...entry.members] }));
        this.suspended = snap.suspended.map(row => ({ ...row }));
        try {
            this.persist();
        }
        catch (error) {
            if (!this.lastWriteReplaced) {
                this.readOnlyReason = `canvas leave rollback persistence failed: ${String(error)}`;
            }
            else if (!this.readOnlyReason) {
                this.readOnlyReason = `canvas leave rollback post-rename failed: ${String(error)}`;
            }
            throw error;
        }
    }
    /** Durably revoke canvas consent BEFORE join/agent state is removed. */
    revokeLocal(id, ownQualified, inferredBare, reason, team) {
        if (this.readOnlyReason || this.failedSuspension)
            throw Error(this.state().error);
        let changed = false;
        for (const entry of this.teams) {
            if (team !== undefined && entry.name !== team)
                continue;
            if (inferredBare !== undefined && entry.members.includes(inferredBare) && !this.suspended.some(r => r.team === entry.name && r.member === inferredBare && r.localSessionId === id && r.reason === reason)) {
                this.suspended.push({ team: entry.name, member: inferredBare, localSessionId: id, reason, at: new Date().toISOString(), token: randomUUID() });
                changed = true;
            }
            const kept = entry.members.filter(m => (m !== id && m !== ownQualified) || this.isSuspended(entry.name, m));
            if (kept.length !== entry.members.length) {
                entry.members = kept;
                changed = true;
            }
        }
        if (changed) {
            try {
                this.persist();
            }
            catch (error) {
                this.failedSuspension = true;
                throw error;
            }
        }
        return changed;
    }
    /** Owner-only CAS. The caller supplies the exact slot and the complete current suspension records. */
    regulateSuspended(action, team, member, revision, expected) {
        if (this.readOnlyReason || this.failedSuspension)
            return { ok: false, error: this.state().error };
        const records = this.suspensionOf(team, member);
        if (revision !== this.revision || !records.length || !this.rawMembersOf(team).includes(member) || JSON.stringify(expected) !== JSON.stringify(records))
            return { ok: false, error: 'canvas version, member slot or suspension records changed; refresh first' };
        const entry = this.teams.find(t => t.name === team);
        this.suspended = this.suspended.filter(r => r.team !== team || r.member !== member);
        if (action === 'delete') {
            entry.members = entry.members.filter(m => m !== member);
            this.clearPairGrant(team, member);
        }
        try {
            this.persist();
            return { ok: true };
        }
        catch (error) {
            return { ok: false, error: String(error) };
        }
    }
    /** Frozen, operator-linked CLI home; undefined means unknown or ambiguous. */
    cliHomeOf(handle) { return this.cliHome[handle]; }
    pinnedCliHomes() { return Object.entries(this.cliHome); }
    wasCliHomeCleared(handle) { return this.cliHomeCleared.has(handle); }
    clearCliHomeForLocal(handle) {
        if (this.cliHome[handle] === undefined)
            return false;
        delete this.cliHome[handle];
        this.cliHomeCleared.add(handle);
        this.persist();
        return true;
    }
    /**
     * The named team's remote member refs (zone-qualified team handles) in
     * routing-priority order — the failover tier after the local live/cold
     * tiers miss. Shape test only: whether the handle currently resolves is
     * the directory's question at route time, not the store's.
     */
    remoteMembersOf(name) {
        return this.membersOf(name).filter(isRemoteMemberRef);
    }
    /** S5: the CLI identities on other hosts that send the named team requests (each pinned to its home). Pair-granted links fail closed when inactive. */
    requestersOf(name) {
        if (this.readOnlyReason || this.failedSuspension)
            return [];
        const list = this.requesters[name] ?? [];
        return list.filter(handle => {
            const grantPairId = this.requesterPairGrants[name]?.[handle];
            return grantPairId === undefined || this.options.isPairActive === undefined || this.options.isPairActive(grantPairId);
        });
    }
    /**
     * S5: the owner lets a CLI identity on another host send the named team requests: a requester link pinned to its home
     * host, which the wire admission counts as an operator-established link. Not a member: it takes no work. False when the
     * team is missing, the handle or home is malformed, the handle is a member of the team, or it is pinned to another home.
     */
    addRequester(name, handle, home, options = {}) {
        if (options.pairId !== undefined && !PAIR_GRANT_ID_RE.test(options.pairId))
            return false;
        const team = this.teams.find(t => t.name === name);
        if (team === undefined || !CLI_HANDLE_RE.test(handle) || !validHomeOrigin(home) || team.members.includes(handle))
            return false;
        if (this.cliHome[handle] !== undefined && this.cliHome[handle] !== home)
            return false;
        const list = this.requesters[name] ?? [];
        if (list.includes(handle)) {
            let dirty = false;
            if (this.cliHome[handle] !== home) {
                this.cliHome[handle] = home;
                this.cliHomeCleared.delete(handle);
                dirty = true;
            }
            const existingGrant = this.requesterPairGrants[name]?.[handle];
            if (options.pairId === undefined) {
                // Independent owner authorization promotes any pair-granted requester slot so revoking the pairing preserves it.
                if (existingGrant !== undefined && this.clearRequesterPairGrant(name, handle))
                    dirty = true;
            }
            else if (existingGrant !== undefined && this.options.isPairActive !== undefined && !this.options.isPairActive(existingGrant)) {
                // Re-bind only a stale inactive pair grant; never overwrite an independent authorization.
                this.setRequesterPairGrant(name, handle, options.pairId);
                dirty = true;
            }
            if (dirty)
                this.persist();
            return true;
        }
        if (list.length >= CANVAS_MEMBER_CAP)
            return false;
        this.requesters[name] = [...list, handle];
        this.cliHome[handle] = home;
        this.cliHomeCleared.delete(handle);
        if (options.pairId !== undefined)
            this.setRequesterPairGrant(name, handle, options.pairId);
        this.persist();
        return true;
    }
    /** S5: drop a requester link (a no-op when absent); its pinned home goes with the last link. */
    removeRequester(name, handle) {
        const list = this.requesters[name];
        if (list === undefined || !list.includes(handle))
            return false;
        const rest = list.filter(h => h !== handle);
        if (rest.length > 0)
            this.requesters[name] = rest;
        else
            delete this.requesters[name];
        this.clearRequesterPairGrant(name, handle);
        this.forgetUnusedHome(handle);
        this.persist();
        return true;
    }
    /** Every team name the id is a member of, in team creation order. */
    teamsOf(id) {
        return this.teams.filter(t => this.membersOf(t.name).includes(id)).map(t => t.name);
    }
    /**
     * Create a named team; whitespace trims, duplicates are idempotent, and
     * the cap rejects a team beyond {@link CANVAS_TEAM_CAP}.
     * #650: with `requireNew` a team of that name already here is refused instead, so a caller that composes a root
     * from it knows the team is its own (two owners racing for one name: exactly one gets it).
     * @param name - the raw user-supplied name.
     * @param opts - `requireNew`: refuse an existing team rather than return it.
     * @returns the stored name, or undefined when rejected.
     */
    create(name, opts = {}) {
        const clean = validNewName(name);
        if (clean === undefined)
            return undefined;
        if (this.hasTeam(clean))
            return opts.requireNew === true ? undefined : clean;
        if (this.teams.length >= CANVAS_TEAM_CAP)
            return undefined;
        this.teams.push({ name: clean, members: [] });
        this.persist();
        return clean;
    }
    /**
     * Delete a team (with its memberships).
     * @param name - the team name.
     */
    remove(name) {
        const index = this.teams.findIndex(t => t.name === name);
        if (index < 0)
            return false;
        if (this.suspended.some(r => r.team === name))
            return false;
        const [removed] = this.teams.splice(index, 1);
        const requesters = Object.hasOwn(this.requesters, name) ? this.requesters[name] : [];
        delete this.requesters[name];
        for (const id of [...removed.members, ...requesters])
            this.forgetUnusedHome(id);
        this.roots.delete(name);
        Reflect.deleteProperty(this.children, name);
        this.labels.delete(name);
        delete this.pairGrants[name];
        delete this.requesterPairGrants[name];
        this.persist();
        return true;
    }
    /** #953: the team's display label, or undefined when it shows by its name. */
    labelOf(name) { return this.labels.get(name); }
    /**
     * #953: set a team's display label, or clear it (undefined, null or ''). Display only: the name, which is the routable
     * address, never changes, so members, bindings and remote references are untouched.
     * @param name - the existing team.
     * @param label - the new label, or nothing to clear.
     * @returns ok, or the code and reason; a write that cannot be persisted throws like every other store write and leaves the old label.
     */
    setLabel(name, label) {
        if (this.readOnlyReason || this.failedSuspension)
            return { ok: false, code: 'read-only', error: this.state().error ?? 'canvas store is read-only' };
        if (!this.hasTeam(name))
            return { ok: false, code: 'no-team', error: 'no such canvas team' };
        if (label === undefined || label === null || label === '') {
            if (this.labels.delete(name))
                this.persist();
            return { ok: true };
        }
        const clean = parseDisplayLabel(label);
        if (clean === undefined)
            return { ok: false, code: 'label', error: 'a label is plain text of 1 to 64 characters: no control characters, and not shaped like an address (a/b)' };
        if (this.labels.get(name) === clean)
            return { ok: true };
        this.labels.set(name, clean);
        this.persist();
        return { ok: true };
    }
    // ── R7: roots and their child teams ──
    /** Whether the named team is a root. */
    isRoot(name) { return this.roots.has(name); }
    /** Every root, in creation order of its team. */
    rootNames() { return this.teams.filter(t => this.roots.has(t.name)).map(t => t.name); }
    /** A root's child teams (a copy). */
    childrenOf(name) { return (this.children[name] ?? []).map(c => ({ ...c })); }
    /** Mark a team as a root, or a root back as a plain team (only once it has no child left). */
    setRoot(name, root) {
        if (!this.hasTeam(name))
            return { ok: false, error: `no canvas team ${name}` };
        if (root === this.roots.has(name))
            return { ok: true };
        if (!root && (this.children[name]?.length ?? 0) > 0)
            return { ok: false, error: `${name} still has child teams: remove them first` };
        if (root)
            this.roots.add(name);
        else
            this.roots.delete(name);
        this.persist();
        return { ok: true };
    }
    /** Add a child team to a root, under the key of the host that owns it (proved by the caller). Idempotent for the same ref and key. */
    addChild(name, ref, key, slots = CHILD_SLOTS_DEFAULT, identity) {
        if (!this.roots.has(name))
            return { ok: false, error: `${name} is not a root team` };
        if (!validTeamOwner(ref, key))
            return { ok: false, error: `${ref} is not a team address under that key` };
        if (!validSlots(slots))
            return { ok: false, error: `slots must be 1 to ${String(CHILD_SLOTS_MAX)}` };
        const list = this.children[name] ?? [];
        const existing = list.find(c => c.ref === ref);
        if (existing !== undefined) {
            if (existing.key !== key)
                return { ok: false, error: `${ref} is already a child under another key` };
            if (identity !== undefined && existing.identity !== identity) {
                this.children[name] = list.map(c => c === existing ? { ...c, identity } : c);
                this.persist();
            }
            return { ok: true };
        }
        if (list.length >= CANVAS_MEMBER_CAP)
            return { ok: false, error: `a root holds at most ${String(CANVAS_MEMBER_CAP)} child teams` };
        const fingerprint = splitTeamRef(ref).fingerprint;
        const clash = Object.entries(this.memberOwners).some(([member, owner]) => splitQualifiedMember(member)?.fingerprint === fingerprint && owner !== key)
            || Object.values(this.children).some(rows => rows.some(c => splitTeamRef(c.ref)?.fingerprint === fingerprint && c.key !== key));
        if (clash)
            return { ok: false, error: `another key is already pinned for fingerprint ${fingerprint}` };
        this.children[name] = [...list, { ref, key, slots, ...(identity !== undefined ? { identity } : {}) }];
        this.persist();
        return { ok: true };
    }
    removeChild(name, ref) {
        const list = this.children[name];
        if (list === undefined || !list.some(c => c.ref === ref))
            return false;
        const kept = list.filter(c => c.ref !== ref);
        if (kept.length > 0)
            this.children[name] = kept;
        else
            Reflect.deleteProperty(this.children, name);
        this.persist();
        return true;
    }
    setChildSlots(name, ref, slots) {
        if (!validSlots(slots))
            return { ok: false, error: `slots must be 1 to ${String(CHILD_SLOTS_MAX)}` };
        const list = this.children[name];
        const index = list?.findIndex(c => c.ref === ref) ?? -1;
        if (list === undefined || index < 0)
            return { ok: false, error: `${ref} is not a child of ${name}` };
        if (list[index].slots === slots)
            return { ok: true };
        list[index] = { ...list[index], slots };
        this.persist();
        return { ok: true };
    }
    /**
     * Add one member (idempotent; duplicates keep the original priority slot).
     * The team must exist — callers create it first so the cap applies once.
     * @param name - the existing team name.
     * @param id - the member session id.
     */
    addMember(name, id, home, options = {}) {
        if (id === '' || (home !== undefined && (!CLI_HANDLE_RE.test(id) || !validHomeOrigin(home))))
            return false;
        if (options.pairId !== undefined && !PAIR_GRANT_ID_RE.test(options.pairId))
            return false;
        if (home !== undefined && this.cliHome[id] !== undefined && this.cliHome[id] !== home && options.replaceHome !== true)
            return false;
        const qualified = splitQualifiedMember(id);
        if (qualified && (!options.ownerKey || !validMemberOwner(id, options.ownerKey) || this.ownerConflict(id, options.ownerKey)))
            return false;
        const entry = this.teams.find(t => t.name === name);
        if (entry === undefined)
            return false;
        // Pi platform P2: a CLI handle added with a key is a Pi seat; a key already pinned is never replaced by a re-add (remove it
        // and add it again to pin a new key).
        const seatKey = !qualified && CLI_HANDLE_RE.test(id) && options.ownerKey !== undefined ? options.ownerKey : undefined;
        if (entry.members.includes(id)) {
            if (qualified && this.memberOwners[id] === undefined)
                return false; // Existing unknown slots require explicit confirmation, not re-add.
            let dirty = false;
            if (seatKey !== undefined && this.seatKeys[id] === undefined) {
                this.seatKeys[id] = seatKey;
                dirty = true;
            }
            if (home !== undefined && this.cliHome[id] !== home) {
                this.cliHome[id] = home;
                this.cliHomeCleared.delete(id);
                dirty = true;
            }
            const existingGrant = this.pairGrants[name]?.[id];
            if (options.pairId === undefined) {
                // Independent owner authorization promotes any pair-granted slot so revoking the pairing preserves it.
                if (existingGrant !== undefined && this.clearPairGrant(name, id))
                    dirty = true;
            }
            else if (existingGrant !== undefined && this.options.isPairActive !== undefined && !this.options.isPairActive(existingGrant)) {
                // Re-bind only a stale inactive pair grant; never overwrite an independent authorization.
                this.setPairGrant(name, id, options.pairId);
                dirty = true;
            }
            if (dirty)
                this.persist();
            return true;
        }
        if (entry.members.length >= CANVAS_MEMBER_CAP)
            return false;
        entry.members.push(id);
        if (qualified)
            this.memberOwners[id] = options.ownerKey;
        if (options.pairId !== undefined)
            this.setPairGrant(name, id, options.pairId);
        if (seatKey !== undefined && this.seatKeys[id] === undefined)
            this.seatKeys[id] = seatKey;
        if (home !== undefined) {
            this.cliHome[id] = home;
            this.cliHomeCleared.delete(id);
        }
        this.persist();
        return true;
    }
    /**
     * #838 S2b / S2c: immediately revoke every canvas membership and external requester link granted solely by `pairId`.
     * Independent authorizations (slots without a matching `pairGrants` / `requesterPairGrants` entry) are preserved untouched.
     */
    revokePairGrants(pairId) {
        if (!PAIR_GRANT_ID_RE.test(pairId))
            return [];
        const revoked = [];
        for (const [name, grants] of Object.entries(this.pairGrants)) {
            const entry = this.teams.find(t => t.name === name);
            for (const [member, grantedBy] of Object.entries(grants)) {
                if (grantedBy !== pairId)
                    continue;
                if (entry !== undefined && !this.isSuspended(name, member)) {
                    const idx = entry.members.indexOf(member);
                    if (idx >= 0)
                        entry.members.splice(idx, 1);
                }
                this.clearPairGrant(name, member);
                revoked.push({ canvas: name, member });
            }
        }
        for (const [name, grants] of Object.entries(this.requesterPairGrants)) {
            for (const [requester, grantedBy] of Object.entries(grants)) {
                if (grantedBy !== pairId)
                    continue;
                const list = this.requesters[name];
                if (list !== undefined) {
                    const rest = list.filter(h => h !== requester);
                    if (rest.length > 0)
                        this.requesters[name] = rest;
                    else
                        delete this.requesters[name];
                }
                this.clearRequesterPairGrant(name, requester);
                revoked.push({ canvas: name, requester });
            }
        }
        if (revoked.length > 0) {
            for (const item of revoked) {
                if ('member' in item) {
                    this.forgetUnusedHome(item.member);
                    if (!this.teams.some(t => t.members.includes(item.member)))
                        delete this.memberOwners[item.member];
                }
                else {
                    this.forgetUnusedHome(item.requester);
                }
            }
            this.persist();
        }
        return revoked;
    }
    /**
     * Remove one member from one team (a no-op when absent).
     */
    removeMember(name, id) {
        const entry = this.teams.find(t => t.name === name);
        if (entry === undefined)
            return false;
        // Suspended slots require owner CAS, never a peer remove/readd round trip.
        if (this.isSuspended(name, id))
            return false;
        const index = entry.members.indexOf(id);
        if (index < 0)
            return false;
        entry.members.splice(index, 1);
        this.clearPairGrant(name, id);
        this.forgetUnusedHome(id);
        this.persist();
        return true;
    }
    forgetUnusedHome(id) {
        if (!this.linked(id)) {
            delete this.cliHome[id];
            this.cliHomeCleared.delete(id);
        }
        if (!this.teams.some(t => t.members.includes(id)))
            delete this.seatKeys[id];
    }
    /**
     * Drop one id from every team — the leave and archive paths: a session
     * leaving the network keeps no canvas membership anywhere.
     * @param id - the departing session id.
     */
    dropMember(id) {
        let dirty = false;
        for (const entry of this.teams) {
            const index = entry.members.indexOf(id);
            if (index >= 0 && !this.isSuspended(entry.name, id)) {
                entry.members.splice(index, 1);
                this.clearPairGrant(entry.name, id);
                dirty = true;
            }
        }
        if (dirty) {
            this.forgetUnusedHome(id);
            this.persist();
        }
    }
}
/** One policy predicate for local and signed-remote canvas creation. */
export function canvasNameReserved(raw) {
    // Roster teams are removed (#282); the prefix stays reserved because saved board layouts still key old frames by it.
    return raw.trim().startsWith('roster:');
}
function validHomeOrigin(raw) {
    try {
        const url = new URL(raw);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === raw;
    }
    catch {
        return false;
    }
}
