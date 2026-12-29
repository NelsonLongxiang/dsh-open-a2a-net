/**
 * The files of a session on another machine, for its owner to look at from here. The report program there reads them (`a2a-net user report --files`),
 * by the rules this host has for its own sessions (`workspace-files.ts`), and brings them in pieces. They pass through this host's memory and are kept nowhere.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-files
 */
import type { ServerResponse } from 'node:http'
import { pipeline, Readable } from 'node:stream'
import type { MachineAsks } from './machine-asks.ts'
import { FILE_PIECE_BYTES, FileRefusal, partAsked, typeOf, type AboutFile, type Entry } from './workspace-files.ts'

/** How much of a file goes out at a time: the line of a machine may be a slow one. */
export const AWAY_BYTES_MOST = 20 * 1024 * 1024
/** How long a machine has for each answer, once it is asked: a piece of a file may be some seconds on its way, and others with it. */
const ANSWER_MS = 30_000
/** A machine is asked for so many pieces at once, whichever files they are of: over a long line the next is asked for before one has arrived, and more of them would only make each other late. */
const AT_ONCE = 3
const UNREADABLE = 'that machine could not read it'

/** What a machine is asked of a file: what there is (`look`); or its head and the first piece of what a request wants (`range`, `had`); or a further piece (`from`, `to`, `version`). */
export interface FileAsked {
  readonly path: string
  /** Where in its log the session handed the file over, as the page of the session has it. */
  readonly at?: number
  /** Whether whoever asks may have what a session handed over from elsewhere, too. */
  readonly beyond: boolean
  readonly look?: true
  readonly range?: string
  readonly had?: string
  readonly from?: number
  readonly to?: number
  readonly version?: string
}
/** @property gone - whether whoever asks has gone away meanwhile. */
export interface Away { readonly asks: MachineAsks; readonly reporter: string; readonly machine: string; readonly session: string; readonly file: Pick<FileAsked, 'path' | 'at' | 'beyond'>; gone(): boolean }

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const line = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
const size = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
/** A date can say no more than that. */
const time = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 8.64e15
const REFUSALS: ReadonlyMap<unknown, number> = new Map([['path', 400], ['outside', 403], ['sealed', 403], ['no-folder', 404], ['not-found', 404], ['not-a-file', 409], ['unreadable', 500]])

// What a machine brings is built anew from the fields that are known: it ends up in the head of an answer and on the owner's page.
function aboutOf(value: unknown): AboutFile | undefined {
  const { path, absolutePath, bytes, mtimeMs, version } = object(value)
  if (!line(path) || !line(absolutePath) || !size(bytes) || !time(mtimeMs) || typeof version !== 'string' || !/^[\d.]{1,40}-\d{1,20}$/.test(version)) return undefined
  const name = absolutePath.split(/[\\/]/).at(-1)!
  return { path, name, absolutePath, bytes, mtimeMs, version, type: typeOf(name) }
}
/** An older report program may still mark a file or folder `sealed: true` and refuse with 403 `sealed`. */
type AwayEntry = Entry & { readonly sealed?: true }
export type AwayShown = { readonly folder: string; readonly path: string } & (
  | { readonly kind: 'folder'; readonly entries: readonly AwayEntry[]; readonly cut?: true }
  | { readonly kind: 'file'; readonly bytes: number; readonly mtimeMs: number; readonly type: string; readonly absolutePath: string; readonly version: string; readonly sealed?: true }
  | { readonly kind: 'other' }
)

function shownOf(value: unknown): AwayShown | undefined {
  const { folder, path, kind, entries, cut, sealed } = object(value)
  if (!line(folder) || !line(path)) return undefined
  if (kind === 'other') return { folder, path, kind }
  if (kind === 'file') {
    const about = aboutOf(value)
    if (about === undefined) return undefined
    const { name: _name, ...known } = about
    return { folder, kind, ...known, ...(sealed === true ? { sealed } : {}) }
  }
  if (kind !== 'folder' || !Array.isArray(entries)) return undefined
  return {
    folder, path, kind, ...(cut === true ? { cut } : {}),
    entries: entries.slice(0, 500).map(object).flatMap(({ name, kind: what, bytes, mtimeMs, sealed: closed }) => line(name) && (what === 'file' || what === 'folder' || what === 'other')
      ? [{ name, kind: what, ...(size(bytes) ? { bytes } : {}), ...(time(mtimeMs) ? { mtimeMs } : {}), ...(closed === true ? { sealed: closed } : {}) }] : []),
  }
}

/** How many questions each machine has now, and who waits for their turn. */
const lanes = new WeakMap<MachineAsks, Map<string, { out: number; readonly waits: Array<() => void> }>>()
async function inTurn<Got>(asks: MachineAsks, reporter: string, work: () => Promise<Got>): Promise<Got> {
  const all = lanes.get(asks) ?? new Map<string, { out: number; waits: Array<() => void> }>(), lane = all.get(reporter) ?? { out: 0, waits: [] }
  lanes.set(asks, all.set(reporter, lane))
  if (lane.out < AT_ONCE) lane.out++; else await new Promise<void>(go => { lane.waits.push(go) })
  try { return await work() } finally {
    const next = lane.waits.shift()
    if (next !== undefined) next(); else if (--lane.out === 0) all.delete(reporter)
  }
}

/** Put a question to the machine. Undefined when nobody wants to know any more at its turn; throws what the machine refuses with, or that it said nothing. */
async function brought({ asks, reporter, machine, session, file, gone }: Away, more: Omit<FileAsked, 'path' | 'at' | 'beyond'>): Promise<Record<string, unknown> | undefined> {
  const came = await inTurn(asks, reporter, async () => gone() ? 'gone' : await asks.ask(reporter, session, { file: { ...file, ...more } }, 'file', ANSWER_MS))
  if (came === 'gone') return undefined
  if (came === undefined) throw new FileRefusal(504, 'machine-silent', `${machine} did not answer in time`)
  const { code, error, needs, why } = object(object(came).refused), status = REFUSALS.get(code)
  if (status !== undefined) throw new FileRefusal(status, code as string, line(error) ? error : UNREADABLE, {
    ...(needs === 'session.handed' ? { needs } : {}),
    ...(why === 'asks' ? { why, next: 'somebody at that computer answers the question on its screen, once for this folder; or have the session put a copy into its own folder' } : {}),
  })
  return object(came)
}

/** What there is at a path, on that machine; undefined when whoever asked is gone. */
export async function lookAway(away: Away): Promise<{ readonly got: AwayShown; readonly beyond: boolean } | undefined> {
  const came = await brought(away, { look: true }), got = shownOf(came?.shown)
  if (came === undefined) return undefined
  if (got === undefined) throw new Error(UNREADABLE)
  return { got, beyond: came.beyond === true }
}

type Part = Exclude<ReturnType<typeof partAsked>, undefined>
/** A file on that machine: what is known of it, and its bytes, the first of which have come with that; undefined when whoever asked is gone. */
export async function openAway(away: Away, range: string | undefined, had: string | undefined): Promise<{ readonly file: AboutFile; readonly beyond: boolean; send(part: Part, res: ServerResponse): void } | undefined> {
  const came = await brought(away, { ...(range !== undefined ? { range } : {}), ...(had !== undefined ? { had } : {}) }), file = aboutOf(came?.file)
  if (came === undefined) return undefined
  if (file === undefined) throw new Error(UNREADABLE)
  const bytesOf = (data: unknown): Buffer => typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.alloc(0)
  return {
    file, beyond: came.beyond === true,
    /** Send these bytes as the answer's body. The connection is cut when one of the pieces does not come, or the file was changed meanwhile: what came is not to be taken for the whole. */
    send(part, res) {
      const piece = async (from: number, to: number): Promise<Buffer | undefined> => {
        // One that got lost on the way is asked for once more.
        for (let tries = 0; tries < 2; tries++) {
          const bytes = bytesOf((await brought(away, { from, to, version: file.version }).catch(() => undefined))?.data)
          if (bytes.length === to - from) return bytes
        }
        return undefined
      }
      const pieces = async function* (): AsyncGenerator<Buffer> {
        const first = came.from === part.from ? bytesOf(came.data).subarray(0, part.to - part.from) : Buffer.alloc(0), coming: Array<Promise<Buffer | undefined>> = []
        let next = part.from + first.length
        if (first.length > 0) yield first
        while (next < part.to || coming.length > 0) {
          while (next < part.to && coming.length < AT_ONCE) { const to = Math.min(next + FILE_PIECE_BYTES, part.to); coming.push(piece(next, to)); next = to }
          const bytes = await coming.shift()
          if (bytes === undefined) throw new Error('a piece of the file did not come')
          yield bytes
        }
      }
      pipeline(Readable.from(pieces(), { objectMode: false }), res, () => { /* It is all sent, or it was cut, or whoever asked is gone. */ })
    },
  }
}
