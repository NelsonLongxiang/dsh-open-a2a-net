/**
 * What this plugin logs, in a file. The host keeps the lines its plugins log in memory only, the last thousand of them all,
 * and none of its profiles writes them anywhere: after a restart, or a busy hour, nobody could read why something failed.
 * @module @nelsonlongxiang/dsh-open-a2a-net/log-file
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { Logger } from '@deepseek-ai/cordis';
/** A file of this size is set aside as `<path>.1`, in place of the one before. */
export const LOG_FILE_MAX_BYTES = 5 * 1024 * 1024;
/**
 * Adds what the logger `name` says to the file at `path`, one line each.
 * @param path - the file; only this user may read it.
 * @param name - the logger; what the others say stays out.
 */
export function logFile(path, name) {
    const sink = {
        colors: false,
        // Errors are 0, warnings 1 and notes 2; debug lines stay out.
        levels: { default: -1, [name]: 2 },
        export: message => {
            // Whoever logs goes on, whatever becomes of the line.
            try {
                const line = `${new Date(message.ts).toISOString()} ${message.type} ${Logger.format(sink, message).replace(/\p{Cc}+/gu, ' ')}\n`;
                mkdirSync(dirname(path), { recursive: true });
                if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= LOG_FILE_MAX_BYTES)
                    renameSync(path, `${path}.1`);
                appendFileSync(path, line, { mode: 0o600 });
            }
            catch { /* The host has it in memory. */ }
        },
    };
    return sink;
}
