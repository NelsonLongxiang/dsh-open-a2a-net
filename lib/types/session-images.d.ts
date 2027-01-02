export declare const IMAGE_MAX_BYTES: number;
export declare const IMAGE_STORE_MAX_BYTES: number;
export declare const IMAGE_TTL_MS: number;
export declare const IMAGE_COUNT_MAX = 4;
/** What one request of the other computer brings of a picture. */
export declare const IMAGE_PIECE_BYTES: number;
export declare const IMAGE_ID_SHAPE: RegExp;
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';
export declare const IMAGE_EXT: Readonly<Record<ImageMime, string>>;
export interface ImageMeta {
    readonly image: string;
    readonly type: ImageMime;
    readonly bytes: number;
    readonly sha256: string;
}
/** What the audit says of the images that came with words: number, size and hash. */
export declare const imageAuditFields: (items: readonly ImageMeta[]) => Readonly<Record<string, unknown>>;
/** What a picture is, by its own first bytes: what it is said to be does not count. */
export declare function detectImageType(data: Uint8Array): ImageMime | undefined;
/** The numbers of the pictures that go with the words of `POST /__dsh_a2a/user/session/prompt`. */
export declare function validateImagesField(raw: unknown): {
    readonly ok: true;
    readonly ids: readonly string[] | undefined;
} | {
    readonly ok: false;
    readonly why: 'form' | 'number';
    readonly error: string;
};
export interface ImageGrant {
    progress(): {
        readonly sent: number;
        readonly total: number;
    };
    revoke(): void;
}
export type PutImageResult = {
    readonly ok: true;
    readonly image: string;
    readonly type: ImageMime;
    readonly bytes: number;
    readonly sha256: string;
} | {
    readonly ok: false;
    readonly code: 'images';
    readonly why: 'type' | 'size';
    readonly error: string;
} | {
    readonly ok: false;
    readonly code: 'image-gone';
    readonly error: string;
};
export declare class SessionImages {
    private readonly now;
    private readonly opts;
    private readonly items;
    private readonly grants;
    private totalBytes;
    private sweeping;
    constructor(now?: () => number, opts?: {
        readonly maxBytes?: number;
        readonly ttlMs?: number;
        readonly itemMaxBytes?: number;
    });
    private get maxBytes();
    private get ttlMs();
    private get itemMaxBytes();
    private prune;
    private evictFor;
    /** Keep a picture. Its number goes by what is in it: the same one again has the same number. */
    put(data: Buffer, beforeKeep?: (meta: ImageMeta) => boolean): PutImageResult | {
        readonly ok: false;
        readonly code: 'audit';
    };
    /** Hold these while they are on their way. When some are gone none is held, and those are named. */
    pin(ids: readonly string[]): {
        readonly ok: true;
        readonly items: readonly ImageMeta[];
        release(): void;
    } | {
        readonly ok: false;
        readonly missing: readonly string[];
    };
    /** Let one computer fetch these, until it is taken back. */
    grant(reporter: string, ids: readonly string[]): ImageGrant;
    /**
     * A picture from so many bytes on, one piece of it, for a computer that may fetch it now. What that asks for says how much has come there. What has left here does
     * not: something on the way may take it all at once.
     */
    piece(reporter: string, imageId: string, from: number): Buffer | undefined;
    /** What is in a picture. One that is not held may be gone. */
    dataOf(id: string): Buffer | undefined;
    /** How much is kept, without those whose time is over. */
    sizeBytes(): number;
    private rest;
    /** This host goes away. */
    clear(): void;
}
