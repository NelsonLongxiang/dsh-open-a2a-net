interface Config {
    directory: string;
    executable: string;
    team: string;
    members: readonly string[];
}
interface Open {
    piece: string;
    from?: string;
    ifVersion?: string | null;
}
interface Write {
    at: string;
    text: string;
    ifVersion: string | null;
    message?: string;
}
interface Save {
    work: string;
    message?: string;
}
interface Look {
    at?: string;
    find?: string;
}
export declare class TeamDisk {
    #private;
    private constructor();
    static create(config: Config): Promise<TeamDisk>;
    static connect(config: Config): Promise<TeamDisk>;
    recover(): Promise<({
        member: string;
        piece: string;
        message: string;
        version: string;
        at: string;
        attempt: string;
        state: "saved";
        staging: "unmounted" | "not-observed";
        last?: undefined;
    } | {
        attempt: string;
        state: "conflict" | "unresolved";
        member: string;
        piece: string;
        last: string | undefined;
    })[]>;
    forMember(member: string): {
        look: (request?: Look) => Promise<{
            kind: "pieces";
            pieces: {
                member: string;
                piece: string;
                message: string;
                version: string;
                at: string;
            }[];
        } | {
            kind: "file";
            bytes: NonSharedBuffer;
            entries?: undefined;
            matches?: undefined;
            at: string;
            member: string;
            piece: string;
            message: string;
            version: string;
            pieces?: undefined;
        } | {
            kind: "folder";
            entries: string[];
            bytes?: undefined;
            matches?: undefined;
            at: string;
            member: string;
            piece: string;
            message: string;
            version: string;
            pieces?: undefined;
        } | {
            kind: "matches";
            matches: {
                path: string;
                line: number;
                text: string;
            }[];
            bytes?: undefined;
            entries?: undefined;
            at: string;
            member: string;
            piece: string;
            message: string;
            version: string;
            pieces?: undefined;
        }>;
        write: (request: Write) => Promise<{
            at: string;
            member: string;
            piece: string;
            message: string;
            version: string;
        }>;
        open: (request: Open) => Promise<{
            work: string;
            path: string;
            version: string | null;
            openedFrom: string;
        }>;
        save: (request: Save) => Promise<{
            member: string;
            piece: string;
            message: string;
            version: string;
            at: string;
        }>;
        close: (request: {
            work: string;
        }) => Promise<{
            closed: boolean;
            version: string | null;
        }>;
    };
}
export {};
