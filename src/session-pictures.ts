/**
 * Pictures the owner sent from a page to a session on this machine. Each is a file only its user can read, for a day at most. To a window the words say where
 * it lies, and the session opens it itself; a page never shows that place. Node's own modules alone: the client loads this without a host.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-pictures
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IMAGE_EXT, type ImageMime } from './session-images.ts'

export const PICTURE_TTL_MS = 24 * 3_600_000
export const PICTURE_SWEEP_MS = 3_600_000
export const PICTURE_EXPIRED_NOTE = '有一张图过了 24 小时，已经删了'

/** What stands after the owner's words in a window: `NOTE` names one picture, with several each has a line of its own after `NOTE_OF_SEVERAL`. */
const NOTE = '（随这句话来的图，请先打开看', NOTE_OF_SEVERAL = `${NOTE}）`

/** Opaque filename derived only from session id, request id, and 1-based slot index. */
export function pictureFileName(session: string, requestId: string, index: number, type: ImageMime): string {
  const stem = createHash('sha256').update(`${session}\n${requestId}`).digest('hex').slice(0, 24)
  return `${stem}-${String(index + 1)}${IMAGE_EXT[type]}`
}

/** Save verified image bytes under `<folder>/pictures/` (dir 0700, file 0600) atomically. */
export function savePicture(folder: string, session: string, requestId: string, index: number, type: ImageMime, data: Buffer): string {
  const dir = join(folder, 'pictures')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const filePath = join(dir, pictureFileName(session, requestId, index, type))
  const tmp = `${filePath}.${String(process.pid)}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
  return filePath
}

/** Delete files in `<folder>/pictures/` whose mtime is at least `maxAgeMs` old. Returns removed count. */
export function sweepPictures(folder: string, now = Date.now(), maxAgeMs = PICTURE_TTL_MS): number {
  const dir = join(folder, 'pictures')
  if (!existsSync(dir)) return 0
  let removed = 0
  let names: string[]
  try { names = readdirSync(dir) } catch { return 0 }
  for (const name of names) {
    const p = join(dir, name)
    try {
      const st = statSync(p)
      if (st.isFile() && now - st.mtimeMs >= maxAgeMs) {
        unlinkSync(p)
        removed += 1
      }
    } catch { /* vanished or unreadable */ }
  }
  return removed
}

/** Words as they go into a window: behind them a line of this program's own, if there is to be one (`last`), and then where each picture lies. */
export function formatWindowWithPictures(said: string, paths: readonly string[], last = ''): string {
  const text = [said, last].filter(line => line !== '').join('\n')
  if (paths.length === 0) return text
  const note = paths.length === 1 ? `${NOTE}：${paths[0]!}）` : [NOTE_OF_SEVERAL, ...paths.map((path, n) => `图 ${String(n + 1)}：${path}`)].join('\n')
  return text === '' ? note : `${text}\n\n${note}`
}

/** Stands behind words that go into a console of Windows, so that whoever looks at that window, and the session itself, see which way they came. */
export const FROM_PAGE = '（本人从网页发来）'
/** Stands behind an agent's words in a window: its program may take up several sayings as one, and what comes behind this is not the agent's. */
export const AGENT_ENDS = '（智能体的话到这里为止。）'
const LAST_LINE = new RegExp(`(?:^|\\r\\n?|\\n)(?:${FROM_PAGE}|${AGENT_ENDS})$`)

/** Such a note, also in the middle: a program may take up several sayings as one. It names one to four files of `savePicture`; a line that only looks like it stays. */
const PLACE = '[^\\n]*[/\\\\]pictures[/\\\\][0-9a-f]{24}-[1-4]\\.(?:png|jpg|webp)'
const NOTES = new RegExp(`(?:^|\\n\\n?)(?:${NOTE}：${PLACE}）|${NOTE_OF_SEVERAL}(?:\\n图 [1-4]：${PLACE}){1,4})(?=\\n|$)`, 'g')

/** The words without those notes, and how many pictures came with them. Of those that went in with a line of this program's own behind them (`lined`) also without that one. */
export function stripWindowPictures(all: string, lined = false): { readonly text: string; readonly images: number } {
  let images = 0
  const words = !all.includes(NOTE) ? all : all.replace(/\r\n?/g, '\n').replace(NOTES, note => { images += note.includes(NOTE_OF_SEVERAL) ? note.split('\n图 ').length - 1 : 1; return '' })
  const text = images === 0 ? all : words.replace(/^\n/, '')
  return { text: lined ? text.replace(LAST_LINE, '') : text, images }
}

/**
 * The words in pieces to be pasted one by one, the name of each picture cut two characters before its end. Claude Code and Antigravity's CLI take a paste that is
 * the path of a picture for the picture itself, lift it out of the words and attach it; Claude Code does that to an ending alone (`.png`) as well, and loses it.
 */
const ENDINGS = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif|svg|ico)/gi

export function splitImageExtensions(text: string): string[] {
  const cuts = [...text.matchAll(ENDINGS)].map(ending => ending.index + ending[0].length - 2)
  return [0, ...cuts].map((from, n) => text.slice(from, cuts[n]))
}
