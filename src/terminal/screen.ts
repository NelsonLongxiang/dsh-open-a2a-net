/** Translate DSH's newest-relative pages to an append cursor. No scrollback copy or client state. */
import { createHmac } from 'node:crypto'
import type { Read } from './protocol.ts'
import type { Screen } from './service.ts'

type FetchPage = (offset: number, count: number) => Promise<Screen | undefined>
type Page = Screen & { cursor?: string; gap?: true; more?: boolean }

function mark(key: Buffer, address: string, line: number, prefix: string): string {
  const mac = createHmac('sha256', key).update(JSON.stringify([address, line, prefix])).digest('base64url')
  return 's1.' + line + '.' + prefix.length + '.' + mac
}

/** The last row may be a prompt or a partially written line. Bind its prefix to this PTY. */
export function checkpoint(key: Buffer, address: string, page: Screen): Page {
  const line = page.totalLines - page.lineBegin
  if (page.truncated || line < 0) return page
  const prefix = page.text.slice(page.text.lastIndexOf('\n') + 1)
  return { ...page, cursor: mark(key, address, line, prefix) }
}

const gap = (page?: Screen): Page => ({
  text: '', truncated: true, gap: true, totalLines: page?.totalLines ?? 0, lineBegin: 0, lineEnd: 0,
  ...(page?.programs ? { programs: page.programs } : {}),
})

/** Read the oldest unseen lines first. If history cannot be proven, never append a guessed tail. */
export async function readScreen(key: Buffer, action: Read, read: FetchPage): Promise<Page | undefined> {
  const { address, after, count = 40 } = action
  if (!after) {
    const page = await read(action.offset ?? 0, count)
    return page && checkpoint(key, address, page)
  }
  const [, row, width] = after.split('.')
  const line = Number(row), length = Number(width)
  let page = await read(0, count + 1)
  // DSH offsets move with the tail. Allow for lines printed between the probe and the fetch,
  // then cut the result at the originally requested absolute row. Never chase a live tail forever.
  for (let attempt = 0; page && attempt < 3; attempt++) {
    const end = page.totalLines - page.lineBegin
    if (end < line) break
    const rows = page.totalLines ? page.text.split('\n') : []
    const start = end - rows.length
    const skip = Math.max(0, end - line - count)
    const missing = line === 0 ? start !== 0 : start >= line
    if (skip && (missing || page.truncated) && attempt < 2) {
      page = await read(page.totalLines - line - count, count + 1 + (attempt ? 128 : 16))
      continue
    }
    if (page.truncated || missing) break
    const at = line === 0 ? 0 : line - start - 1
    const anchor = line === 0 ? '' : rows[at]!
    if (anchor.length < length || mark(key, address, line, anchor.slice(0, length)) !== after) break
    const lines = rows.slice(at, rows.length - skip)
    const text = lines.join('\n'), lineBegin = page.lineBegin + skip
    const cursorPage = { ...page, text, lineBegin, lineEnd: lineBegin + lines.length }
    return { ...checkpoint(key, address, cursorPage), text: text.slice(length), more: lineBegin > 0 }
  }
  return gap(page)
}
