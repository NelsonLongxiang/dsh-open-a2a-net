/** Shared report limits for both the host and the reporting client before compression. */
import type { MachineReport, ReportedSession } from './machine-reports.ts'

export const REPORT_BODY_MAX_BYTES = 2 * 1024 * 1024
export const SESSIONS_MAX = 200

/** Keep existing windows, held sessions and metadata intact; take one row per indexed source in turn. */
export function additionalSessions(base: MachineReport, sources: readonly (readonly ReportedSession[])[]): ReportedSession[] {
  const take: ReportedSession[] = []
  const room = SESSIONS_MAX - base.sessions.length
  if (room <= 0 || !sources.some(rows => rows.length)) return take
  let bytes = REPORT_BODY_MAX_BYTES - Buffer.byteLength(JSON.stringify(base))
  const longest = Math.max(...sources.map(rows => rows.length))
  for (let i = 0; i < longest && bytes > 0; i++) {
    for (const rows of sources) {
      const row = rows[i]
      if (!row) continue
      const size = Buffer.byteLength(JSON.stringify(row)) + (base.sessions.length || take.length ? 1 : 0)
      if (size > bytes) continue
      take.push(row)
      if (take.length >= room) return take
      bytes -= size
    }
  }
  return take
}
