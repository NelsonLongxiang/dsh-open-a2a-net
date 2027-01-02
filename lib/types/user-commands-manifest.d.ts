/**
 * #931 R2a (design docs/design/931-team-assistant-remaining-design.md §2.2): the one list of `a2a-net user` commands and what a
 * team assistant's `a2a_user` tool may ever do with each. Declarations only: no tool reads it yet, and nothing behaves
 * differently for it.
 *
 * Fail-closed: a command that is not listed here is `admin-forbidden`. tests/unit/user-commands-manifest.spec.ts holds this
 * list to the commands cli/a2a.mjs really takes, so a new CLI command fails the build until someone files it here.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-commands-manifest
 */
/** `admin-forbidden`: never run for an assistant, whatever a team allows. The others are what a team's scope may allow. */
export type UserCommandCategory = 'read' | 'decide' | 'ticket' | 'session' | 'api' | 'admin-forbidden';
export interface UserCommandSpec {
    /** The canonical name, as the tool will take it. */
    readonly command: string;
    /** The CLI words after `a2a user`; null for a command only the tool has. */
    readonly cliCommand: string | null;
    readonly toolOnly?: true;
    readonly summary: string;
    readonly category: UserCommandCategory;
    /** Whether it can be bound to the caller's own team; one that cannot is never allowed. */
    readonly teamScoped: boolean;
}
export declare const USER_COMMAND_SPECS: readonly UserCommandSpec[];
