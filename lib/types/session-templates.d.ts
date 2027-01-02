/** One template. With `redacted` or `cut` its text is not whole. */
export interface SessionTemplate {
    readonly id: string;
    readonly title: string;
    readonly scope: 'global' | 'session';
    readonly category?: string;
    readonly text: string;
    readonly redacted?: true;
    readonly cut?: true;
}
export declare const hideSecrets: (text: string) => string;
/**
 * The templates of one session, out of what the plugin hands its own panel (every session's), in its order.
 * @param items - the plugin's rows.
 * @param id - the session.
 * @returns the rows it may use; `cut` when there are more than go out at a time.
 */
export declare function templatesOf(items: readonly unknown[], id: string): {
    readonly templates: readonly SessionTemplate[];
    readonly cut?: true;
};
/**
 * Ask the plugin for them.
 * @param ask - asks an address of this host.
 * @param id - the session.
 * @returns what the owner's page is answered.
 */
export declare function sessionTemplates(ask: (path: string) => Promise<Response>, id: string): Promise<{
    readonly status: number;
    readonly response: Record<string, unknown>;
}>;
