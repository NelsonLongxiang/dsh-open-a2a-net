/** Narrow projections for the owner. Never expose CLI receipts, a work ID, the input stream or a disk path. */
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { hideSecrets } from '../session-templates.ts'
import { addressOf, teamOf } from './protocol.ts'
import type { Screen } from './service.ts'

const maxBytes = 32 * 1024
const hidden = '〔已遮住〕'

/** The verified starting folder relative to its root. Never resolve a path on a subsequent web request. */
export function ownerFolder(root: string, folder: string, disk: boolean): string | null {
  try {
    const base = disk ? realpathSync(root) : realpathSync.native(root)
    const path = relative(base, folder)
    if (!path) return '.'
    if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) return null
    const label = path.split(sep).join('/')
    if (/[\0-\x1f\x7f:\\]|[a-f0-9]{32}/iu.test(label) || hideSecrets(label) !== label) return null
    return label
  } catch { return null }
}

/** Only plain text. Remove terminal escapes before looking for secrets, and redact before clipping. */
export function ownerScreenText(page: Screen) {
  const clean = stripVTControlCharacters(page.text)
    .replace(/\r\n/g, '\n').replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, '')
  // Temporarily distinguish an existing literal marker from a redaction added by this view.
  let text = hideSecrets(clean.replaceAll(hidden, '\0'))
    // The PTY may have scrolled the opening delimiter of a private key out of the viewport.
    .replace(/^[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gu, hidden)
    .replace(/(?:h-)?\b[a-f0-9]{32}\b/giu, hidden)
  const count = text.split(hidden).length - 1
  text = text.replaceAll('\0', hidden)
  const rows = text.split('\n')
  let truncated = page.truncated || page.totalLines > 40 || rows.length > 40
  if (rows.length > 40) text = rows.slice(-40).join('\n')
  const utf8 = Buffer.from(text)
  if (utf8.length > maxBytes) {
    let start = utf8.length - maxBytes
    while ((utf8[start]! & 0xc0) === 0x80) start++
    text = utf8.toString('utf8', start)
    truncated = true
  }
  return { text, truncated, ...(count && { hidden: count }) }
}

type Target = { team: string; address?: string }
export type OwnerQuery = { view: 'list'; team?: string } | { view: 'screen'; team: string; address: string }
  | ({ view: 'ledger'; before: number; limit: number } & Target)

function number(value: string | null, fallback: number): number {
  if (value === null) return fallback
  return /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0
}

/** Addresses are the same canonical values as for signed members. No host selection or CLI check here. */
export function ownerQuery(view: OwnerQuery['view'], params: URLSearchParams): OwnerQuery | undefined {
  const allowed = view === 'list' ? ['team'] : view === 'screen' ? ['address'] : ['address', 'team', 'limit', 'cursor']
  for (const key of params.keys()) {
    if ((!allowed.includes(key) && key !== 'api_key') || params.getAll(key).length !== 1) return
  }
  const address = params.get('address')
  const team = params.get('team')
  if (team !== null && (!team || team.length > 256 || /[\0-\x1f\x7f\ufffd]/u.test(team))) return
  if (view === 'list') return team === null ? { view } : { view, team }
  if ((address === null) === (team === null)) return
  const name = address !== null ? teamOf(address) : team
  if (!name) return
  if (view === 'screen') return address ? { view, team: name, address } : undefined
  const limit = number(params.get('limit'), 25)
  const before = number(params.get('cursor'), Number.MAX_SAFE_INTEGER)
  if (limit && limit <= 100 && before) return { view, team: name, ...(address && { address }), before, limit }
}

/** Descending, stable operation IDs. Open an existing DB read-only, including after a host restart. */
export function ownerLedger(path: string, query: Extract<OwnerQuery, { view: 'ledger' }>) {
  const { team, address, before, limit } = query
  const empty = { items: [], nextCursor: null }
  if (!existsSync(path)) return address ? undefined : empty
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    if (address && !db.prepare("SELECT 1 FROM operations WHERE address = ? AND act = 'start' AND outcome = 'started' LIMIT 1").get(address)) return
    // Do not match an encoded team with LIKE. Its percent signs and underscores are literal.
    const where = address ? 'o.address = ?' : 'instr(o.address, ?) = 1'
    const rows = db.prepare(
      'SELECT o.id, o.address, o.at, o.actor, o.act, o.outcome, o.fromHand, o.toHand, e.reason ' +
      'FROM operations o LEFT JOIN endings e ON e.address = o.address ' +
      'WHERE o.id < ? AND ' + where + ' ORDER BY o.id DESC LIMIT ?'
    ).all(before, address ?? addressOf(team, ''), limit + 1)
    const items = rows.slice(0, limit).map(({ address, at, actor, act, outcome, fromHand, toHand, reason }) =>
      ({ address, at, actor, act, outcome, ...(act === 'take' && outcome === 'taken' ? { fromHand, toHand } : {}),
        ...(reason === null ? {} : { reason }) }))
    return { items, nextCursor: rows.length > limit ? String(rows[limit - 1]!.id) : null }
  } finally { db.close() }
}
