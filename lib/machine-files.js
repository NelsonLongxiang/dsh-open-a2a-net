import { pipeline, Readable } from 'node:stream';
import { FILE_PIECE_BYTES, FileRefusal, typeOf } from "./workspace-files.js";
/** How much of a file goes out at a time: the line of a machine may be a slow one. */
export const AWAY_BYTES_MOST = 20 * 1024 * 1024;
/** How long a machine has for each answer, once it is asked: a piece of a file may be some seconds on its way, and others with it. */
const ANSWER_MS = 30_000;
/** A machine is asked for so many pieces at once, whichever files they are of: over a long line the next is asked for before one has arrived, and more of them would only make each other late. */
const AT_ONCE = 3;
const UNREADABLE = 'that machine could not read it';
const object = (value) => value !== null && typeof value === 'object' ? value : {};
const line = (value) => typeof value === 'string' && value.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const size = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** A date can say no more than that. */
const time = (value) => typeof value === 'number' && value >= 0 && value <= 8.64e15;
const REFUSALS = new Map([['path', 400], ['outside', 403], ['sealed', 403], ['no-folder', 404], ['not-found', 404], ['not-a-file', 409], ['unreadable', 500]]);
// What a machine brings is built anew from the fields that are known: it ends up in the head of an answer and on the owner's page.
function aboutOf(value) {
    const { path, absolutePath, bytes, mtimeMs, version } = object(value);
    if (!line(path) || !line(absolutePath) || !size(bytes) || !time(mtimeMs) || typeof version !== 'string' || !/^[\d.]{1,40}-\d{1,20}$/.test(version))
        return undefined;
    const name = absolutePath.split(/[\\/]/).at(-1);
    return { path, name, absolutePath, bytes, mtimeMs, version, type: typeOf(name) };
}
function shownOf(value) {
    const { folder, path, kind, entries, cut, sealed } = object(value);
    if (!line(folder) || !line(path))
        return undefined;
    if (kind === 'other')
        return { folder, path, kind };
    if (kind === 'file') {
        const about = aboutOf(value);
        if (about === undefined)
            return undefined;
        const { name: _name, ...known } = about;
        return { folder, kind, ...known, ...(sealed === true ? { sealed } : {}) };
    }
    if (kind !== 'folder' || !Array.isArray(entries))
        return undefined;
    return {
        folder, path, kind, ...(cut === true ? { cut } : {}),
        entries: entries.slice(0, 500).map(object).flatMap(({ name, kind: what, bytes, mtimeMs, sealed: closed }) => line(name) && (what === 'file' || what === 'folder' || what === 'other')
            ? [{ name, kind: what, ...(size(bytes) ? { bytes } : {}), ...(time(mtimeMs) ? { mtimeMs } : {}), ...(closed === true ? { sealed: closed } : {}) }] : []),
    };
}
/** How many questions each machine has now, and who waits for their turn. */
const lanes = new WeakMap();
async function inTurn(asks, reporter, work) {
    const all = lanes.get(asks) ?? new Map(), lane = all.get(reporter) ?? { out: 0, waits: [] };
    lanes.set(asks, all.set(reporter, lane));
    if (lane.out < AT_ONCE)
        lane.out++;
    else
        await new Promise(go => { lane.waits.push(go); });
    try {
        return await work();
    }
    finally {
        const next = lane.waits.shift();
        if (next !== undefined)
            next();
        else if (--lane.out === 0)
            all.delete(reporter);
    }
}
/** Put a question to the machine. Undefined when nobody wants to know any more at its turn; throws what the machine refuses with, or that it said nothing. */
async function brought({ asks, reporter, machine, session, file, gone }, more) {
    const came = await inTurn(asks, reporter, async () => gone() ? 'gone' : await asks.ask(reporter, session, { file: { ...file, ...more } }, 'file', ANSWER_MS));
    if (came === 'gone')
        return undefined;
    if (came === undefined)
        throw new FileRefusal(504, 'machine-silent', `${machine} did not answer in time`);
    const { code, error, needs, why } = object(object(came).refused), status = REFUSALS.get(code);
    if (status !== undefined)
        throw new FileRefusal(status, code, line(error) ? error : UNREADABLE, {
            ...(needs === 'session.handed' ? { needs } : {}),
            ...(why === 'asks' ? { why, next: 'somebody at that computer answers the question on its screen, once for this folder; or have the session put a copy into its own folder' } : {}),
        });
    return object(came);
}
/** What there is at a path, on that machine; undefined when whoever asked is gone. */
export async function lookAway(away) {
    const came = await brought(away, { look: true }), got = shownOf(came?.shown);
    if (came === undefined)
        return undefined;
    if (got === undefined)
        throw new Error(UNREADABLE);
    return { got, beyond: came.beyond === true };
}
/** A file on that machine: what is known of it, and its bytes, the first of which have come with that; undefined when whoever asked is gone. */
export async function openAway(away, range, had) {
    const came = await brought(away, { ...(range !== undefined ? { range } : {}), ...(had !== undefined ? { had } : {}) }), file = aboutOf(came?.file);
    if (came === undefined)
        return undefined;
    if (file === undefined)
        throw new Error(UNREADABLE);
    const bytesOf = (data) => typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.alloc(0);
    return {
        file, beyond: came.beyond === true,
        /** Send these bytes as the answer's body. The connection is cut when one of the pieces does not come, or the file was changed meanwhile: what came is not to be taken for the whole. */
        send(part, res) {
            const piece = async (from, to) => {
                // One that got lost on the way is asked for once more.
                for (let tries = 0; tries < 2; tries++) {
                    const bytes = bytesOf((await brought(away, { from, to, version: file.version }).catch(() => undefined))?.data);
                    if (bytes.length === to - from)
                        return bytes;
                }
                return undefined;
            };
            const pieces = async function* () {
                const first = came.from === part.from ? bytesOf(came.data).subarray(0, part.to - part.from) : Buffer.alloc(0), coming = [];
                let next = part.from + first.length;
                if (first.length > 0)
                    yield first;
                while (next < part.to || coming.length > 0) {
                    while (next < part.to && coming.length < AT_ONCE) {
                        const to = Math.min(next + FILE_PIECE_BYTES, part.to);
                        coming.push(piece(next, to));
                        next = to;
                    }
                    const bytes = await coming.shift();
                    if (bytes === undefined)
                        throw new Error('a piece of the file did not come');
                    yield bytes;
                }
            };
            pipeline(Readable.from(pieces(), { objectMode: false }), res, () => { });
        },
    };
}
