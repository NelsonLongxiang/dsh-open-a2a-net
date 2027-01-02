import { type ImageMime } from './session-images.ts';
export declare const PICTURE_TTL_MS: number;
export declare const PICTURE_SWEEP_MS = 3600000;
export declare const PICTURE_EXPIRED_NOTE = "\u6709\u4E00\u5F20\u56FE\u8FC7\u4E86 24 \u5C0F\u65F6\uFF0C\u5DF2\u7ECF\u5220\u4E86";
/** Opaque filename derived only from session id, request id, and 1-based slot index. */
export declare function pictureFileName(session: string, requestId: string, index: number, type: ImageMime): string;
/** Save verified image bytes under `<folder>/pictures/` (dir 0700, file 0600) atomically. */
export declare function savePicture(folder: string, session: string, requestId: string, index: number, type: ImageMime, data: Buffer): string;
/** Delete files in `<folder>/pictures/` whose mtime is at least `maxAgeMs` old. Returns removed count. */
export declare function sweepPictures(folder: string, now?: number, maxAgeMs?: number): number;
/** Words as they go into a window: behind them a line of this program's own, if there is to be one (`last`), and then where each picture lies. */
export declare function formatWindowWithPictures(said: string, paths: readonly string[], last?: string): string;
/** Stands behind words that go into a console of Windows, so that whoever looks at that window, and the session itself, see which way they came. */
export declare const FROM_PAGE = "\uFF08\u672C\u4EBA\u4ECE\u7F51\u9875\u53D1\u6765\uFF09";
/** Stands behind an agent's words in a window: its program may take up several sayings as one, and what comes behind this is not the agent's. */
export declare const AGENT_ENDS = "\uFF08\u667A\u80FD\u4F53\u7684\u8BDD\u5230\u8FD9\u91CC\u4E3A\u6B62\u3002\uFF09";
/** The words without those notes, and how many pictures came with them. Of those that went in with a line of this program's own behind them (`lined`) also without that one. */
export declare function stripWindowPictures(all: string, lined?: boolean): {
    readonly text: string;
    readonly images: number;
};
export declare function splitImageExtensions(text: string): string[];
