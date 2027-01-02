/** Compare ordinary files by bytes, not timestamps. Never mirror into a member's live folder. */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DiskError, invalid, leaf, missing } from "./address.js";
const privateName = /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ed25519|ecdsa)(?:_sk)?|.+\.(?:pem|p12|pfx|key|ppk|jks|keystore)|credentials(?:\.json)?)$/i;
const dependency = /^(?:node_modules|\.venv|__pycache__)$/i;
const privateKey = /-----BEGIN (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-/i;
const directory = 'dir';
function block(path) { throw new DiskError('blocked', { paths: [path] }); }
function allowed(path) {
    for (const name of path.split('/')) {
        leaf(name);
        if (privateName.test(name) || dependency.test(name))
            block(path);
    }
}
export function allowText(path, text) {
    if (typeof text !== 'string' || /[\ud800-\udfff]/u.test(text))
        invalid();
    if (privateKey.test(text.replaceAll('\0', '')))
        block(path);
}
async function kind(root, path) {
    allowed(path);
    let stat;
    try {
        stat = await lstat(join(root, path));
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return;
        throw err;
    }
    if (stat.isSymbolicLink())
        block(path);
    if (stat.isDirectory())
        return 'dir';
    if (!stat.isFile() || stat.nlink !== 1)
        block(path);
    return 'file';
}
async function fingerprint(root, path) {
    const digest = createHash('sha256');
    let last = '';
    for await (const chunk of createReadStream(join(root, path))) {
        digest.update(chunk);
        // Keep ASCII markers visible in UTF-16 files as well as across stream reads.
        const text = last + chunk.toString('latin1').replaceAll('\0', '');
        if (privateKey.test(text))
            block(path);
        last = text.slice(-128);
    }
    return digest.digest('hex');
}
export async function scan(root, path = '') {
    const tree = new Map();
    async function visit(dir) {
        for (const item of await readdir(join(root, dir))) {
            const name = dir ? dir + '/' + leaf(item) : leaf(item);
            const type = await kind(root, name);
            if (!type)
                throw new DiskError('dirty', { paths: [name] });
            if (type === 'file')
                tree.set(name, await fingerprint(root, name));
            else {
                tree.set(name, directory);
                await visit(name);
            }
        }
    }
    await visit(path);
    return tree;
}
export function differences(a, b) {
    return [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name)).sort();
}
// Compare the unpublished branch with both source scans. This detects observed
// changes during staging, but writers must still stop for a consistent snapshot.
export async function stage(source, target) {
    const desired = await scan(source);
    const existing = await scan(target);
    const delta = differences(existing, desired);
    for (const path of [...delta].reverse()) {
        if (!existing.has(path))
            continue;
        const file = join(target, path);
        if (existing.get(path) === directory)
            await rmdir(file);
        else
            await unlink(file);
    }
    for (const path of delta) {
        if (!desired.has(path))
            continue;
        const file = join(target, path);
        if (desired.get(path) === directory)
            await mkdir(file);
        else {
            if (await kind(source, path) !== 'file')
                throw new DiskError('dirty', { paths: [path] });
            await pipeline(createReadStream(join(source, path)), createWriteStream(file, { flags: 'wx' }));
        }
    }
    const staged = await scan(target);
    const changed = new Set(differences(desired, staged));
    for (const path of differences(staged, await scan(source)))
        changed.add(path);
    if (changed.size)
        throw new DiskError('dirty', { paths: [...changed].sort() });
}
async function walk(root, path, creating) {
    allowed(path);
    let parent = '';
    for (const name of path.split('/').slice(0, -1)) {
        parent = parent ? parent + '/' + name : name;
        const type = await kind(root, parent);
        if (creating && !type)
            await mkdir(join(root, parent));
        else if (type !== 'dir')
            missing();
    }
}
export function allowFile(path, text) {
    allowed(path);
    allowText(path, text);
}
export async function put(root, path, text) {
    allowFile(path, text);
    await walk(root, path, true);
    const type = await kind(root, path);
    if (type === 'dir')
        invalid();
    await writeFile(join(root, path), text, { flag: type ? 'w' : 'wx' });
}
export async function look(root, path, find) {
    if (path)
        await walk(root, path, false);
    const type = path ? await kind(root, path) ?? missing() : 'dir';
    if (find === undefined) {
        if (type === 'file') {
            const bytes = await readFile(join(root, path));
            return { kind: 'file', bytes };
        }
        const entries = await readdir(join(root, path), { withFileTypes: true });
        return { kind: 'folder', entries: entries.map(e => leaf(e.name) + (e.isDirectory() ? '/' : '')).sort() };
    }
    if (typeof find !== 'string' || !find)
        invalid();
    const matches = [];
    const paths = type === 'file' ? [path] : [...await scan(root, path)].filter(([, kind]) => kind !== directory).map(([name]) => name);
    for (const name of paths) {
        const bytes = await readFile(join(root, name));
        if (!bytes.includes(0))
            bytes.toString('utf8').split(/\r?\n/).forEach((text, index) => {
                if (text.includes(find))
                    matches.push({ path: name, line: index + 1, text });
            });
    }
    return { kind: 'matches', matches };
}
