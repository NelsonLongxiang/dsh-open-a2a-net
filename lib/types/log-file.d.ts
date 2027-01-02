import { type Exporter } from '@deepseek-ai/cordis';
/** A file of this size is set aside as `<path>.1`, in place of the one before. */
export declare const LOG_FILE_MAX_BYTES: number;
/**
 * Adds what the logger `name` says to the file at `path`, one line each.
 * @param path - the file; only this user may read it.
 * @param name - the logger; what the others say stays out.
 */
export declare function logFile(path: string, name: string): Exporter;
