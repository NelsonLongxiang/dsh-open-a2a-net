/** How many rows are kept: the recent record a person reads, not an archive. */
export declare const SETTINGS_HISTORY_KEPT = 50;
/** How much of one value is shown. */
export declare const VALUE_CLIP = 160;
/** One changed field, as a person reads it. */
export interface FieldChange {
    readonly field: string;
    readonly from: string;
    readonly to: string;
}
/** One settings save. */
export interface SettingsSave {
    readonly id: string;
    readonly at: string;
    readonly by: string;
    readonly changes: readonly FieldChange[];
}
/** How a value reads in a row: strings as they are, everything else as compact JSON, clipped. */
export declare const valueText: (value: unknown) => string;
/**
 * The settings saves a team keeps, newest first.
 */
export declare class SettingsHistory {
    private readonly path;
    private rows;
    constructor(path: string);
    /** The recent saves, newest first. */
    list(): readonly SettingsSave[];
    /**
     * Record one save: the fields whose serialized value moved, old to new.
     * @param at - when the save happened.
     * @param by - who saved it (the workbench's word for the saver).
     * @param before - the settings as they were.
     * @param after - the settings as they are now.
     */
    record(at: string, by: string, before: Record<string, unknown>, after: Record<string, unknown>): void;
    private save;
}
