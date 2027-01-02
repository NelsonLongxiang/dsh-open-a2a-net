export type Contents = Map<string, string>;
export declare function allowText(path: string, text: string): void;
export declare function scan(root: string, path?: string): Promise<Contents>;
export declare function differences(a: Contents, b: Contents): string[];
export declare function stage(source: string, target: string): Promise<void>;
export declare function allowFile(path: string, text: string): void;
export declare function put(root: string, path: string, text: string): Promise<void>;
export declare function look(root: string, path: string, find?: string): Promise<{
    kind: "file";
    bytes: NonSharedBuffer;
    entries?: undefined;
    matches?: undefined;
} | {
    kind: "folder";
    entries: string[];
    bytes?: undefined;
    matches?: undefined;
} | {
    kind: "matches";
    matches: {
        path: string;
        line: number;
        text: string;
    }[];
    bytes?: undefined;
    entries?: undefined;
}>;
