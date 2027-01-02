/**
 * @param config - the effective a2a config, unknown keys included.
 * @param teamsPath - where roster declarations were kept (`<home>/a2a/teams.json`).
 * @returns one warning per retired input this host still carries; none for a host without them.
 */
export declare function retiredRosterWarnings(config: Readonly<Record<string, unknown>>, teamsPath: string): string[];
