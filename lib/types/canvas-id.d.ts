/** First 8 hex of sha256 over the base64 SPKI DER public key; '' when there is no key. */
export declare function canvasOwnerFingerprint(publicKey: string | undefined): string;
/** Split `<zone>/canvas/<name>@<fp8>` into the plain team and the owner fingerprint. */
export declare function splitCanvasOwner(team: string): {
    team: string;
    owner?: string;
};
/** Match the home delivery face: only this host's owner-qualified canvas has a bare local target. */
export declare function homeCanvasTeam(team: string, ownFingerprint: string): string;
/** The display/routing id of a canvas team owned by the card holding `publicKey`. */
export declare function qualifiedCanvasId(team: string, publicKey: string | undefined): string;
/**
 * #282 S2: the one step for a canvas refused as ambiguous. A bare name is settled by choosing its owner; an id that
 * already names one cannot be narrowed by the sender.
 * @param team - the target as the sender addressed it.
 * @returns the step to take.
 */
export declare function ambiguousCanvasNext(team: string): string;
