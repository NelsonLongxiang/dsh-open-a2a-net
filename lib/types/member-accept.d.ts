export declare const MEMBER_ACCEPT_REFUSAL = "This member has turned off new work. Only owner user/GUI prompts are accepted. Ask the owner to enable acceptance with a2a-net user member accept on <session id>, or choose an accepting member.";
/** Host-local preference, independent of team membership and existing inbox contents. */
export declare class MemberAcceptBook {
    private readonly path;
    private off;
    private readable;
    constructor(path: string);
    accepting(id: string): boolean;
    set(id: string, accepting: boolean): void;
}
