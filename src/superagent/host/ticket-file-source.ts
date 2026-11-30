/** #983: read only this held ticket's artifact namespace inside a host-known project workspace. */
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { BLOB_FILE_MAX, sanitizeBlobName } from '../../blob-store.ts'

export interface TicketFileSource { readonly bytes: Uint8Array; readonly sha256: string; readonly name: string; readonly size: number; readonly project: string }
export class TicketFileSourceError extends Error { constructor(readonly code: string) { super(code) } }
const inside = (path: string, root: string): boolean => { const r = relative(root, path); return r !== '' && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep) }
const marker = (root: string): boolean => ['.git', 'package.json'].some(name => { try { return existsSync(join(root, name)) && !lstatSync(join(root, name)).isSymbolicLink() } catch { return false } })
const protectedPart = (part: string): boolean => part.startsWith('.') || ['data', 'home', 'state', 'credentials', 'secrets', 'node_modules', 'a2a-inbox', 'feedback'].includes(part.toLowerCase()) || /\.(?:db|sqlite|sqlite3|key|pem|p12|pfx|kdbx)$/i.test(part)

/** All paths are checked and read before the caller creates any grant. No scans or ambient system homes. */
export function readTicketFileSources(workspace: string, ticketId: string, paths: readonly string[], repo?: string): TicketFileSource[] {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(ticketId) || !isAbsolute(workspace)) throw new TicketFileSourceError('project-root-unknown')
  if (paths.length < 1 || paths.length > 16 || paths.some(p => typeof p !== 'string' || p.length > 2048 || /[\u0000-\u001f]/.test(p))) throw new TicketFileSourceError('files')
  let cwd: string
  try { cwd = realpathSync(workspace); if (cwd !== resolve(workspace)) throw new TicketFileSourceError('source-path-denied') } catch { throw new TicketFileSourceError('project-root-unknown') }
  const seen = new Set<string>()
  return paths.map(p => {
    const abs = resolve(cwd, p)
    if (!inside(abs, cwd)) throw new TicketFileSourceError('source-path-denied')
    const first = relative(cwd, abs).split(sep)[0]!
    const rootedProject = marker(cwd)
    if (!rootedProject && protectedPart(first)) throw new TicketFileSourceError('source-path-denied')
    const project = rootedProject ? cwd : join(cwd, first)
    if (!marker(project)) throw new TicketFileSourceError('project-root-unknown')
    const repoName = repo?.split('/').at(-1)
    const projectName = basename(project) === ticketId && basename(resolve(project, '..')) === '.worktrees' ? basename(resolve(project, '../..')) : basename(project)
    if (repoName && projectName !== repoName) throw new TicketFileSourceError('source-project-mismatch')
    const bases = [join(project, 'tmp', ticketId), join(project, '.worktrees', ticketId, 'tmp', ticketId)]
    const base = bases.find(root => inside(abs, root))
    if (!base || relative(base, abs).split(sep).some(protectedPart)) throw new TicketFileSourceError('source-path-denied')
    let fd: number | undefined
    try {
      if (realpathSync(project) !== project || realpathSync(base) !== base || realpathSync(abs) !== abs || seen.has(abs)) throw new TicketFileSourceError('source-path-denied')
      const before = lstatSync(abs)
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new TicketFileSourceError('source-path-denied')
      if (before.size > BLOB_FILE_MAX) throw new TicketFileSourceError('too-large')
      fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const opened = fstatSync(fd)
      if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile()) throw new TicketFileSourceError('source-changed')
      const bytes = readFileSync(fd), after = fstatSync(fd)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || bytes.byteLength !== before.size) throw new TicketFileSourceError('source-changed')
      seen.add(abs)
      return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), name: sanitizeBlobName(basename(abs)), size: bytes.byteLength, project }
    } catch (error) { if (error instanceof TicketFileSourceError) throw error; throw new TicketFileSourceError('source-unavailable') }
    finally { if (fd !== undefined) closeSync(fd) }
  })
}
