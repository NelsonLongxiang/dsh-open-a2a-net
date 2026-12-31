/** Observe only the subprocess family of one DSH PTY. Never send signals to PIDs from a process listing. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type { ProcessInfo } from './protocol.ts'

const run = promisify(execFile)
interface Row extends ProcessInfo { parent: number; birth: string; rss: number }

export async function processSnapshot(): Promise<string> {
  // comm is the executable, not the argument list. Use the same date representation on BSD and Linux.
  return (await run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,lstart=,comm='], {
    timeout: 1500, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
  })).stdout
}

export class ProcessFamily {
  private readonly seen = new Map<number, string>()
  private first = true

  constructor(private readonly root: number) {}

  observe(snapshot: string): { bytes: number; alive: ProcessInfo[] } {
    const rows = new Map<number, Row>()
    const children = new Map<number, number[]>()
    for (const line of snapshot.split('\n')) {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/.exec(line)
      if (!row) continue
      const pid = Number(row[1]), parent = Number(row[2])
      rows.set(pid, { pid, parent, birth: row[4]!, name: basename(row[5]!).slice(0, 128), rss: Number(row[3]) * 1024 })
      const list = children.get(parent) ?? []
      list.push(pid)
      children.set(parent, list)
    }
    if (!rows.size) throw Error()
    if (this.first) {
      const root = rows.get(this.root)
      if (!root) throw Error()
      this.seen.set(this.root, root.birth)
      this.first = false
    }
    // A descendant can outlive its parent or leave its process group. Keep checking it by birth time.
    for (const [pid, birth] of this.seen) if (rows.get(pid)?.birth !== birth) this.seen.delete(pid)
    let bytes = 0
    const alive: ProcessInfo[] = []
    for (const pid of this.seen.keys()) {
      const row = rows.get(pid)!
      bytes += row.rss
      alive.push({ pid, name: row.name })
      for (const child of children.get(pid) ?? []) this.seen.set(child, rows.get(child)!.birth)
    }
    return { bytes, alive }
  }
}
