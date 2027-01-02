/**
 * The host runs the programs of a session (`run_code`) in environments of their own. When it ends one and cannot see its processes gone, it refuses the session's
 * later programs and never looks again: the session goes on, round after round, and can run nothing. Here the host is asked to look once more. When it still
 * cannot tell, that environment is forgotten, and the session's next program begins in a new one.
 * @module @nelsonlongxiang/dsh-open-a2a-net/stuck-programs
 */
/** What is read of the host's runtime for programs: all its environments, and which one is kept for the next program of an agent. */
export interface ProgramRuntime {
    readonly execution?: {
        readonly workers?: unknown;
        readonly owners?: unknown;
    };
}
/** `cleaned`: their processes are gone now. `forgotten`: that cannot be told, and the next program begins anew. Undefined when nothing was stuck. */
export declare function freePrograms(runtime: ProgramRuntime | undefined, sessionId: string, agent: object): Promise<'cleaned' | 'forgotten' | undefined>;
