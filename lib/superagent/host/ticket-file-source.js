/** #983: read only this held ticket's artifact namespace inside a host-known project workspace. */
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { BLOB_FILE_MAX, sanitizeBlobName } from "../../blob-store.js";
export class TicketFileSourceError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
const inside = (path, root) => { const r = relative(root, path); return r !== '' && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep); };
const marker = (root) => ['.git', 'package.json'].some(name => { try {
    return existsSync(join(root, name)) && !lstatSync(join(root, name)).isSymbolicLink();
}
catch {
    return false;
} });
/** #1420 A: a ticket's own directory in the member's workspace, a2a-tickets/<yyyy-mm>/<ticket id> (executor.ts TICKET_DIR_FOLDER). */
export const TICKET_DIR_FOLDER = 'a2a-tickets';
const MONTH = /^\d{4}-\d{2}$/;
const protectedPart = (part) => part.startsWith('.') || ['data', 'home', 'state', 'credentials', 'secrets', 'node_modules', 'a2a-inbox', 'feedback'].includes(part.toLowerCase()) || /\.(?:db|sqlite|sqlite3|key|pem|p12|pfx|kdbx)$/i.test(part);
/** Resolve a Host-known cwd spelling against the immutable assignment root, without following source-file links. */
export function resolveTicketFilePaths(workspace, cwd, paths) {
    const absolute = paths.map(path => resolve(cwd, path));
    try {
        const root = realpathSync(workspace), physicalCwd = realpathSync(cwd);
        const spelling = resolve(cwd, relative(physicalCwd, root));
        if (lstatSync(spelling).isSymbolicLink() || realpathSync(spelling) !== root)
            return absolute;
        return absolute.map(path => inside(path, spelling) ? resolve(root, relative(spelling, path)) : path);
    }
    catch {
        return absolute;
    } // Unproven aliases keep their original spelling for the reader's strict scope checks.
}
/** All paths are checked and read before the caller creates any grant. No scans or ambient system homes. */
export function readTicketFileSources(workspace, ticketId, paths, repo) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(ticketId) || !isAbsolute(workspace))
        throw new TicketFileSourceError('project-root-unknown');
    if (paths.length < 1 || paths.length > 16 || paths.some(p => typeof p !== 'string' || p.length > 2048 || /[\u0000-\u001f]/.test(p)))
        throw new TicketFileSourceError('files');
    const workspacePath = resolve(workspace);
    let cwd;
    try {
        if (lstatSync(workspacePath).isSymbolicLink())
            throw new TicketFileSourceError('source-path-denied');
        cwd = realpathSync(workspacePath);
    }
    catch (error) {
        if (error instanceof TicketFileSourceError)
            throw error;
        throw new TicketFileSourceError('project-root-unknown');
    }
    const seen = new Set();
    return paths.map(p => {
        // Rebase only the host-known workspace spelling; links within it remain subject to the checks below.
        const workspaceAbs = resolve(workspacePath, p);
        const abs = inside(workspaceAbs, workspacePath) ? resolve(cwd, relative(workspacePath, workspaceAbs)) : workspaceAbs;
        if (!inside(abs, cwd))
            throw new TicketFileSourceError('source-path-denied');
        const parts = relative(cwd, abs).split(sep);
        const first = parts[0];
        let project, base;
        if (first === TICKET_DIR_FOLDER && MONTH.test(parts[1] ?? '') && parts.length > 3) {
            // #1420 A: a ticket's directory in the workspace. This ticket's own is read whichever repository the ticket names;
            // another ticket's is not this one's to share.
            if (parts[2] !== ticketId)
                throw new TicketFileSourceError('source-ticket-mismatch');
            project = base = join(cwd, TICKET_DIR_FOLDER, parts[1], ticketId);
        }
        else {
            const rootedProject = marker(cwd);
            if (!rootedProject && protectedPart(first))
                throw new TicketFileSourceError('source-path-denied');
            project = rootedProject ? cwd : join(cwd, first);
            if (!marker(project))
                throw new TicketFileSourceError('project-root-unknown');
            const repoName = repo?.split('/').at(-1);
            const projectName = basename(project) === ticketId && basename(resolve(project, '..')) === '.worktrees' ? basename(resolve(project, '../..')) : basename(project);
            if (repoName && projectName !== repoName)
                throw new TicketFileSourceError('source-project-mismatch');
            const bases = [join(project, 'tmp', ticketId), join(project, '.worktrees', ticketId, 'tmp', ticketId)];
            base = bases.find(root => inside(abs, root));
        }
        if (!base || relative(base, abs).split(sep).some(protectedPart))
            throw new TicketFileSourceError('source-path-denied');
        let fd;
        try {
            if (realpathSync(project) !== project || realpathSync(base) !== base || realpathSync(abs) !== abs || seen.has(abs))
                throw new TicketFileSourceError('source-path-denied');
            const before = lstatSync(abs);
            if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
                throw new TicketFileSourceError('source-path-denied');
            if (before.size > BLOB_FILE_MAX)
                throw new TicketFileSourceError('too-large');
            fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            const opened = fstatSync(fd);
            if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile())
                throw new TicketFileSourceError('source-changed');
            const bytes = readFileSync(fd), after = fstatSync(fd);
            if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || bytes.byteLength !== before.size)
                throw new TicketFileSourceError('source-changed');
            seen.add(abs);
            return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), name: sanitizeBlobName(basename(abs)), size: bytes.byteLength, project };
        }
        catch (error) {
            if (error instanceof TicketFileSourceError)
                throw error;
            throw new TicketFileSourceError('source-unavailable');
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    });
}
