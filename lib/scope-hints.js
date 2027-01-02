/**
 * Owner-board scope hints (production feedback 2026-11-14). Two hosts each own their own canvases and nothing syncs
 * them: a peer's canvas can hold one of this host's sessions beside its own session while this host declares nothing
 * about that session. Routing out already works (outboundScope reads the peer's canvas) and the agent tools list the
 * session [shared via] that canvas, but this host's admission still has no link for the peer session calling in, and
 * nobody is told. A hint names each such pair so the owner can declare the other side with one click on the board
 * (canvas add-member under the session's key-pinned reference), or join the local session first when it is not on the
 * network. Hints are suggestions on the owner's GUI face only; nothing here changes membership.
 * @module scope-hints
 */
import { qualifiedSessionMember } from "./canvas-member.js";
import { advertisedCanvasTeams } from "./peer-directory.js";
/** Bounded: a board shows a handful of suggestions, never a fleet census. */
export const SCOPE_HINT_CAP = 64;
export function scopeHints(input) {
    const hints = [];
    const seen = new Set();
    for (const { url, card } of input.cards) {
        const sessions = new Map((card.sessionTeams ?? []).map(entry => [entry.team, entry.name]));
        for (const canvas of advertisedCanvasTeams(card)) {
            const local = new Map();
            for (const ref of canvas.members) {
                const id = input.resolveLocal(ref);
                if (id === undefined || local.has(id))
                    continue;
                local.set(id, { id, handle: input.handleOf(id), joined: input.joined(id), canvases: [...input.canvasesOf(id)] });
            }
            if (local.size === 0)
                continue;
            for (const [remote, name] of sessions) {
                const memberRef = qualifiedSessionMember(remote, card.publicKey);
                if (!canvas.members.some(ref => ref === remote || (memberRef !== undefined && ref === memberRef)))
                    continue;
                if (input.declared(remote) || (memberRef !== undefined && input.declared(memberRef)))
                    continue;
                const key = `${url}\u0000${canvas.team}\u0000${remote}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                hints.push({ peer: url, peerCanvas: canvas.team, remote, ...(memberRef !== undefined ? { memberRef } : {}), name, local: [...local.values()] });
                if (hints.length >= SCOPE_HINT_CAP)
                    return hints;
            }
        }
    }
    return hints;
}
