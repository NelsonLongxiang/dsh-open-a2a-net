/**
 * The files of a session's working folder, for its owner to look at: nothing is written, and nothing outside the folder is told.
 * A path may stand as the session wrote it: from its folder on, whole, or from the home folder on (`~/…`). No link is followed.
 * A file the session itself handed over may lie anywhere, for whoever the owner allowed that.
 * @module @nelsonlongxiang/dsh-open-a2a-net/workspace-files
 */
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, realpathSync, type Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream'
import type { PageEvent } from './session-events-page.ts'

/** How many names of a folder are listed, and how many bytes of a file go out at a time. */
const NAMES_MOST = 500
export const BYTES_MOST = 64 * 1024 * 1024
/** A file of another machine comes in pieces of this size. */
export const FILE_PIECE_BYTES = 256 * 1024

export class FileRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly more: object = {}) { super(message) }
}

const SEALED_FOLDERS: ReadonlySet<string> = new Set(['.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube'])
const SEALED_KINDS: ReadonlySet<string> = new Set(['pem', 'key', 'p8', 'p12', 'pfx', 'jks', 'keystore', 'ppk', 'kdbx', 'env', 'ovpn', 'tfstate', 'tfvars'])
const SEALED_NAMES = /^(?:\.env.*|\.npmrc|\.netrc|\.pypirc|\.dockercfg|\.pgpass|\.my\.cnf|kubeconfig.*|cli\.json|auth\.json|oauth_creds\.json|owner-delegates\.json|service-account.*\.json|keys?\.(?:txt|json|ya?ml|csv|xlsx?)|id_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub$).*)$/
/** Words that speak of a secret wherever they stand in a name, `dbPassword2.txt` too; and those that do so in a file's name only. */
const SECRET = /credential|creds(?![a-z])|passw(?:or)?d|passcode|passphrase|pwd|secret(?!ar)|(?:api|access|priv(?:ate)?|root|auth|(?<!de)sign(?:ing)?|encryption|master|deploy|ssh)[^a-z]?keys?(?![a-z])|密码|口令|密钥|秘钥|私钥|凭据|(?:登录|登陆|访问)凭证|授权码|助记词/
const SPEAKS_OF_SECRETS = /token(?!i[sz])|cookie|(?:recovery|backup)[^a-z]?codes?|令牌/
/** Styles, pages, scripts, pictures, fonts and public keys: these may well be named after such a thing. */
const NAMED_FREELY = /\.(?:css|scss|sass|less|html?|[cm]?js|tsx?|jsx|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|pub)$/
/**
 * Whether a file is not to be read from here, by its name or a folder it is in: `path` is the real one, from the session's folder `root` on. With a `/` at its end, whether nothing in that folder is.
 * A folder such as `.ssh` counts wherever it stands, around the session's own too; a word from that one on, or nothing could be seen of a project named after passwords.
 */
export function sealed(path: string, root = ''): boolean {
  const folders = path.toLowerCase().split('/'), name = folders.pop()!, [, ...endings] = name.split('.')
  return [...root.toLowerCase().split(sep), ...folders].some(folder => SEALED_FOLDERS.has(folder)) || folders.some(folder => SECRET.test(folder)) || SEALED_NAMES.test(name)
    || (!NAMED_FREELY.test(name) && (endings.some(ending => SEALED_KINDS.has(ending)) || SECRET.test(name) || SPEAKS_OF_SECRETS.test(name)))
}

const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', map: 'application/json', txt: 'text/plain', log: 'text/plain', md: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
}
export const typeOf = (name: string): string => { const type = TYPES[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream'; return /^text\/|json$|xml$|yaml$/.test(type) && type !== 'image/svg+xml' ? `${type}; charset=utf-8` : type }

const look = (path: string): Stats | undefined => { try { return lstatSync(path) } catch { return undefined } }
/** The way from a folder to what lies in it; undefined to anything else. */
const below = (folder: string, path: string): string | undefined => { const way = relative(folder, path); return way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way) ? undefined : way }

/** A path from the home folder on. */
const FROM_HOME = /^~(?:$|[\\/])/
/** `anywhere`: a file the session handed over, wherever it lies. The others are for the cases: another home folder and another system than those here. */
export interface Here { readonly anywhere?: boolean; readonly home?: string; readonly platform?: string }
export interface Found { readonly root: string; readonly real: string; readonly way: string; readonly stat: Stats; readonly closed: boolean }
/** What a path leads to in a session's folder: where it really is, its way from the folder on with `/` between the names, and whether it is not to be read. */
export function find(folder: string, path: string, { anywhere = false, home = homedir(), platform = process.platform }: Here = {}): Found {
  // Windows has more than one file under a name: what stands behind a colon.
  if (/[\x00-\x1f\x7f]/.test(path) || (platform === 'win32' && path.replace(/^[a-z]:/i, '').includes(':'))) throw new FileRefusal(400, 'path', 'this is no path of a file')
  const whole = FROM_HOME.test(path) ? join(home, path.slice(1)) : path
  if (anywhere && (folder !== '' || isAbsolute(whole))) return findAnywhere(resolve(folder, whole), path)
  let root: string
  try { root = realpathSync.native(folder) } catch { throw new FileRefusal(404, 'no-folder', 'the folder of the session is not there') }
  // The folder itself may lie behind a link: a whole path of the session's begins with it as the session knows it.
  const way = isAbsolute(whole) ? below(folder, whole) ?? below(root, whole) : below(root, resolve(root, whole))
  if (way === undefined) throw new FileRefusal(403, 'outside', 'this is not in the folder of the session')
  let at = root, stat = look(root)
  for (const name of way.split(sep).filter(Boolean)) {
    at = join(at, name); stat = look(at)
    if (stat?.isSymbolicLink() === true) throw new FileRefusal(403, 'outside', 'a link is not followed')
  }
  if (stat === undefined) throw new FileRefusal(404, 'not-found', 'there is no such file')
  // Its names as they are on the disk, however they were written.
  const real = realpathSync.native(at), named = below(root, real)
  if (named === undefined) throw new FileRefusal(403, 'outside', 'this is not in the folder of the session')
  const said = named.split(sep).join('/')
  return { root, real, way: said, stat, closed: sealed(said, root) }
}
/** The same of a file that lies anywhere: links are followed to where it really is, and all names from the top of the disk on count, not only those in a folder of the session's. */
function findAnywhere(whole: string, path: string): Found {
  // To look at the file of another machine this one would sign in there.
  const near = (way: string): void => { if (/^[\\/]{2}/.test(way)) throw new FileRefusal(403, 'outside', 'the files of another machine are not opened from here') }
  near(path)
  let real: string
  try { real = realpathSync.native(whole) } catch { throw new FileRefusal(404, 'not-found', 'there is no such file') }
  near(real)
  const stat = look(real), { root: top } = parse(real)
  if (stat?.isFile() !== true) throw new FileRefusal(409, 'not-a-file', 'outside its folder a session hands over files only')
  return { root: dirname(real), real, way: basename(real), stat, closed: sealed(relative(top, real).split(sep).join('/'), top) }
}

/** Which state of a file it is: another as soon as it was written again. For whoever reads it in pieces, or asks for what is known of it and for its bytes one after the other. */
const versionOf = ({ mtimeMs, size }: Pick<Stats, 'mtimeMs' | 'size'>): string => `${String(mtimeMs)}-${String(size)}`
/** The pages write every path with this one slash. */
const slashed = (path: string): string => path.replace(/[\\/]+/g, '/')
/** Whether words name a file by this path, whole and not as a part of a longer one. A link may have some signs of it as `%20`. */
export function namesPath(text: string, path: string): boolean {
  const sought = slashed(path), plain = (said: string): string => slashed(said).replace(/file:\/(?=[a-z]:)/gi, ' '), words = plain(text)
  const read = plain(words.replace(/(?:%[0-9a-f]{2})+/gi, signs => { try { return decodeURIComponent(signs) } catch { return signs } }))
  return sought !== '' && [words, read].some(said => {
    for (let at = said.indexOf(sought); at >= 0; at = said.indexOf(sought, at + 1)) {
      if (!/[\w.~%/-]/.test(said.charAt(at - 1)) && !/^(?:[\w~%/-]|\.[\p{L}\p{N}_])/u.test(said.slice(at + sought.length, at + sought.length + 3))) return true
    }
    return false
  })
}
/** Whether a session handed a file over in this event of its log: by naming it in an answer, or as DSH's `present` does it. What it thought or gave to a tool does not count. */
export function handsOver({ type, data }: PageEvent, path: string): boolean {
  if (type === 'deliverables/presented') return (data.files as ReadonlyArray<{ readonly path: string }>).some(file => slashed(file.path) === slashed(path))
  return type === 'assistant/message' && (data.message as { readonly content: ReadonlyArray<{ readonly type?: unknown; readonly text?: unknown }> }).content.some(block => block.type === 'text' && namesPath(String(block.text), path))
}

/**
 * Look at what a session has at a path: in one of its folders, or elsewhere, when whoever asks may have such files (`may`) and the session handed this one over at the place they name.
 * @param get - `lookInto` or `openFile`.
 * @param o.folders - its folders, the one it works in first.
 * @param o.from - where a path that names no folder at its beginning may start: first where the session stood, undefined when nobody knows; then guesses, which count only for what lies in its folders. Without any it starts in each of them.
 * @param o.handed - whether the session handed it over; undefined when no place was named.
 * @returns what `get` found, and whether it lies `beyond` the folders.
 */
export async function ofSession<Got>(
  get: (folder: string, path: string, here?: Here) => Got | Promise<Got>, path: string,
  { folders, from = [], may, handed }: { readonly folders: readonly string[]; readonly from?: Iterable<string | undefined>; readonly may: boolean; readonly handed: (() => boolean | Promise<boolean>) | undefined },
): Promise<{ readonly got: Got; readonly beyond: boolean }> {
  const [first = ''] = folders
  function* ways(): Generator<string | undefined> {
    let any = false
    if (!isAbsolute(path) && !FROM_HOME.test(path)) for (const base of from) { any = true; yield base === undefined ? base : join(base, path) }
    if (!any) yield path
  }
  let missed: FileRefusal | undefined
  for (const way of ways()) {
    let why: FileRefusal | undefined
    if (way !== undefined) for (const folder of folders.length > 0 ? folders : ['']) {
      try { return { got: await get(folder, way), beyond: false } } catch (error) {
        const refusal = error as FileRefusal
        // What is no refusal of ours has none of these codes either.
        if (!['not-found', 'outside', 'no-folder'].includes(refusal.code)) throw error
        if (why?.code !== 'not-found') why = refusal
      }
    }
    // What a guess leads to outside of them the session never spoke of.
    if (missed !== undefined) continue
    if (way !== undefined && why!.code !== 'not-found') {
      if (!may) throw why!.code === 'outside' ? new FileRefusal(403, 'outside', why!.message, { needs: 'session.handed' }) : why!
      if (handed === undefined) throw why!
      if (!await handed()) throw new FileRefusal(403, 'outside', 'this is not in the folder of the session, and the event at this place does not hand it over by this path')
      try { return { got: await get(first, way, { anywhere: true }), beyond: true } } catch (error) {
        why = error as FileRefusal
        if (why.code !== 'not-found') throw error
      }
    }
    // It may have written it from another of its places on.
    missed = why ?? new FileRefusal(404, 'not-found', 'there is no such file')
  }
  throw missed!
}

interface Entry { readonly name: string; readonly kind: 'file' | 'folder' | 'other'; readonly bytes?: number; readonly mtimeMs?: number; readonly sealed?: true }
export type Shown = { readonly folder: string; readonly path: string } & ({ readonly kind: 'folder'; readonly entries: readonly Entry[]; readonly cut?: true } | { readonly kind: 'file'; readonly bytes: number; readonly mtimeMs: number; readonly type: string; readonly absolutePath: string; readonly version: string; readonly sealed?: true } | { readonly kind: 'other' })
/** What there is at a path: of a folder its names, the folders first; of a file what is known without reading it. */
export async function lookInto(folder: string, path: string, here?: Here): Promise<Shown> {
  const { root, real, way, stat, closed } = find(folder, path, here), at = { folder: root, path: way }
  if (stat.isFile()) return { ...at, kind: 'file', bytes: stat.size, mtimeMs: stat.mtimeMs, type: typeOf(real), absolutePath: real, version: versionOf(stat), ...(closed ? { sealed: true } : {}) }
  if (!stat.isDirectory()) return { ...at, kind: 'other' }
  const all = (await readdir(real, { withFileTypes: true })).map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'folder' as const : entry.isFile() ? 'file' as const : 'other' as const }))
  all.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder'))
  // The host goes on meanwhile: the disk may be far away, and then each name takes its time.
  const entries = await Promise.all(all.slice(0, NAMES_MOST).map(async ({ name, kind }): Promise<Entry> => {
    const about = kind === 'other' ? undefined : await lstat(join(real, name)).catch(() => undefined)
    return { name, kind, ...(about === undefined ? {} : { ...(kind === 'file' ? { bytes: about.size } : {}), mtimeMs: about.mtimeMs }), ...(sealed(`${way}/${name}${kind === 'folder' ? '/' : ''}`, root) ? { sealed: true } : {}) }
  }))
  return { ...at, kind: 'folder', entries, ...(all.length > NAMES_MOST ? { cut: true } : {}) }
}

export interface AboutFile { readonly path: string; readonly name: string; readonly absolutePath: string; readonly bytes: number; readonly mtimeMs: number; readonly version: string; readonly type: string }
export interface OpenFile extends AboutFile { readonly fd: number }
/** A file, open to be sent. */
export function openFile(folder: string, path: string, here?: Here): OpenFile {
  const { real, way, stat, closed } = find(folder, path, here)
  if (closed) throw new FileRefusal(403, 'sealed', 'what holds passwords or keys is not read from here')
  if (!stat.isFile()) throw new FileRefusal(409, 'not-a-file', 'this is no file with bytes to read')
  // Another one may have been put in its place meanwhile, or a link in the place of its folder; a pipe would hold the whole host up.
  // On Windows some versions of Node know no volume (0) of what is looked at by its path.
  const fd = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)), now = fstatSync(fd)
  // The number of a file that is gone may be given out again at once, to a pipe as well.
  if (!now.isFile() || now.ino !== stat.ino || (now.dev !== stat.dev && stat.dev !== 0)) { closeSync(fd); throw new FileRefusal(404, 'not-found', 'it was just replaced by another') }
  return { fd, path: way, name: basename(real), absolutePath: real, bytes: now.size, mtimeMs: now.mtimeMs, version: versionOf(now), type: typeOf(real) }
}

/** The bytes a `Range` asks for, from the first up to and without the last: all when it asks for none in particular; undefined when the file has none of them. */
export function partOf(range: string | undefined, bytes: number): { readonly from: number; readonly to: number; readonly part: boolean } | undefined {
  const [, first = '', last = ''] = /^bytes=(\d*)-(\d*)$/.exec(range?.trim() ?? '') ?? []
  if (first + last === '' || (first !== '' && last !== '' && Number(last) < Number(first))) return { from: 0, to: bytes, part: false }
  const from = first !== '' ? Number(first) : Math.max(0, bytes - Number(last)), to = first !== '' && last !== '' ? Math.min(Number(last) + 1, bytes) : bytes
  return from < to ? { from, to, part: true } : undefined
}
/** The same of a request for a file: one that goes on (`If-Range`) with a file that was changed since gets all of the new one. */
export const partAsked = (range: string | undefined, had: string | undefined, { bytes, mtimeMs, version }: AboutFile): ReturnType<typeof partOf> =>
  partOf(had === undefined || had === new Date(mtimeMs).toUTCString() || had === `"${version}"` ? range : undefined, bytes)

/** Send these bytes of an open file as the answer's body, and close it. The connection is cut when there are not so many any more: what came is not to be taken for the whole. */
export function sendPart(fd: number, { from, to }: { readonly from: number; readonly to: number }, res: ServerResponse): void {
  if (from === to) { closeSync(fd); res.end(); return }
  pipeline(createReadStream('', { fd, start: from, end: to - 1 }), async function* (pieces: AsyncIterable<Buffer>) {
    let left = to - from
    for await (const piece of pieces) { left -= piece.length; yield piece }
    if (left > 0) throw new Error('the file became shorter')
  }, res, () => { /* It is all sent, or whoever asked is gone: both ends are closed. */ })
}
