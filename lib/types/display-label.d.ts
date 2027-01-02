/**
 * #953: a canvas team's display label, by the seat-name rules: plain text, 1..64 characters, no controls, not shaped like an
 * address. Display only: the team's name stays its routable address.
 * @param value - the candidate.
 * @returns the trimmed label, or undefined when it is not acceptable.
 */
export declare function parseDisplayLabel(value: unknown): string | undefined;
