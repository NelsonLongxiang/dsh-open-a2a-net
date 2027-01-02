import type { A2aPeerCard } from './types.ts';
import type { DirectoryTeamRow } from './tools/info.ts';
type CanvasEntry = NonNullable<A2aPeerCard['canvasOrg']>[number];
/** Only this card's own valid canvas namespace may name its teams. */
export declare function advertisedCanvasTeams(card: A2aPeerCard): CanvasEntry[];
/** Match a session claim without treating another zone's canvas as a session. */
export declare function sessionCandidateMatches(card: A2aPeerCard, team: string): boolean;
/** Match a scoped caller to this peer's canvas before sending the payload. */
export declare function canvasCandidateMatches(card: A2aPeerCard, team: string, caller?: {
    id: string;
    handle: string;
}, resolveLocal?: (ref: string) => string | undefined): boolean;
/** A naked team string is unsafe when both a canvas and another face claim it. */
export declare function canvasTargetAmbiguous(cards: readonly (A2aPeerCard | undefined)[], team: string, caller: {
    id: string;
    handle: string;
} | undefined, resolveLocal: ((ref: string) => string | undefined) | undefined, hasDelegation: boolean): boolean;
/**
 * Existing peer rows plus optional canvas rows for the model-tool directory.
 * The GUI's remote-node rows call with includeCanvas=false, so a group is
 * never rendered as an extra session node. Membership is carried only as an
 * internal scope hint and stripped before the tool's public result.
 */
export declare function peerDirectoryRows(card: A2aPeerCard, peer: string, includeCanvas: boolean): DirectoryTeamRow[];
/**
 * Whether one caller label can receive network traffic back. Composite
 * `<zone>/<id>` shapes route anywhere (N1); bare zone names resolve to a
 * live initiator per host, so cross-host they would steer whichever node
 * shares the name — treated as unroutable everywhere.
 */
export declare function routableCallerLabel(callerSession: string | undefined): boolean;
/**
 * Why an async route from such a caller cannot expect its receipt: the
 * autosend arm skips it and the steered hint is omitted, so the debt has
 * no paying path — say so at dispatch time instead of silently stranding
 * a pending row.
 */
export declare function unroutableCallerNote(label: string): string;
export {};
