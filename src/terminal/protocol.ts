/** Shared Bash terminals. The wire carries actions, never an identity or a DSH tool/session id. */
import { CLI_HANDLE_RE } from '../cli-deposit.ts'

export const MAX_BODY = 64 * 1024
export const MAX_TEXT = 16 * 1024
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

interface Request { readonly requestId: string }
interface Target extends Request { readonly address: string }
export type Start = Request & { act: 'start'; team: string; folder: string; work?: string; text?: string; next?: string }
export type Keys = Target & { act: 'type'; epoch: number; seq: number; text?: string; submit?: boolean; interrupt?: boolean; next?: string }
export type Read = Target & { act: 'read'; offset?: number; count?: number; after?: string; check?: string }
export type Ledger = Target & { act: 'ledger'; before?: number; limit?: number; member?: string }
export type Action = Start | Keys | Read | Ledger | (Target & { act: 'take'; epoch: number }) | (Target & { act: 'stop' })
export type Reply = { ok: true; [key: string]: unknown } | {
  ok: false; code: string; next: string; leftovers?: ProcessInfo[]; hand?: string; takenAt?: number
}
export interface ProcessInfo { pid: number; name: string }

/** Never distinguish a missing address from a team or membership the caller cannot see. */
export function terminalRefusalNext(code: string): string {
  switch (code) {
    case 'not-found': return 'Check the address and your current team membership with the owner.'
    case 'off': return 'Ask the host owner to enable this team. Existing terminals can still be read and stopped.'
    case 'not-sent': return 'No connection was made. Restore the link and retry the same request ID, epoch and sequence.'
    case 'no-receipt': return 'Delivery unknown. Read the screen with check set to your request ID and inspect the ledger before any retry. Keep the original request ID, epoch and sequence.'
    case 'not-trusted': return 'Ask the host owner to allow your full CLI handle for this team.'
    case 'untrusted-origin': return 'Use your own published CLI identity and home API key. Sign the exact request body.'
    case 'not-your-turn': return 'Read the latest screen. Ask the current hand for a nomination or wait for the idle interval before taking over.'
    case 'gap': case 'stale-hand': case 'conflict': case 'already-applied': case 'uncertain':
      return 'Check read and ledger for the current epoch and sequence before sending anything else.'
    case 'over': return 'Read the final state. Start another terminal in the same team folder to continue.'
    case 'bad-folder': return 'For a disk, first use disk open and pass your own work ID. Omit folder for its root. Other teams require an existing relative folder.'
    case 'cleanup-unconfirmed': return 'Have the host owner check remaining processes before starting another terminal.'
    case 'busy': return 'Wait for pending work to finish and retry with the same request ID.'
    case 'unavailable': return 'Check the ledger and ask the owner to check the live DSH member and Bash backend.'
    default: return 'Check a2a-net terminal arguments and send one bounded, signed JSON POST.'
  }
}
export const refused = (code: string): Reply => ({ ok: false, code, next: terminalRefusalNext(code) })

export function addressOf(team: string, id: string): string {
  return `a2a://${encodeURIComponent(team)}/terminal/${id}`
}

function label(x: unknown, max: number): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= max && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(x)
}

export function teamOf(address: string): string | undefined {
  const parts = /^a2a:\/\/([^/]{1,2304})\/terminal\/([0-9a-f-]{36})$/.exec(address)
  if (!parts || !uuid.test(parts[2]!)) return
  try {
    const team = decodeURIComponent(parts[1]!)
    if (label(team, 256) && addressOf(team, parts[2]!) === address) return team
  } catch { /* non-canonical URL */ }
}

const integer = (v: unknown, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
const handle = (v: unknown) => typeof v === 'string' && CLI_HANDLE_RE.test(v)
const input = (v: unknown) => typeof v === 'string' && Buffer.byteLength(v) <= MAX_TEXT && !/[\0\uD800-\uDFFF]/u.test(v)

/** Strictly separate read actions from writes. Never spread a caller's object into a tool call. */
export function parseAction(value: unknown): Action | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  if (typeof v.requestId !== 'string' || !uuid.test(v.requestId)) return
  const only = (...fields: string[]) => Object.keys(v).every(k => k === 'act' || k === 'requestId' || fields.includes(k))
  if (v.act !== 'start' && (typeof v.address !== 'string' || !teamOf(v.address))) return
  const valid = () => {
    switch (v.act) {
      case 'start':
        return only('team', 'folder', 'work', 'text', 'next') && label(v.team, 256)
          && (label(v.folder, 2048) || (v.folder === undefined && v.work !== undefined))
          && (v.work === undefined || (typeof v.work === 'string' && /^[0-9a-f]{32}$/.test(v.work)))
          && (v.text === undefined || input(v.text)) && (v.next === undefined || handle(v.next))
      case 'read':
        return only('address', 'offset', 'count', 'after', 'check') && (v.offset === undefined || integer(v.offset, 0, 1_000_000))
          && (v.after === undefined || (v.offset === undefined && typeof v.after === 'string'
            && /^s1\.\d{1,7}\.\d{1,5}\.[a-zA-Z0-9_-]{43}$/.test(v.after)))
          && (v.check === undefined || (typeof v.check === 'string' && uuid.test(v.check)))
          && (v.count === undefined || integer(v.count, 1, 200))
      case 'type':
        return only('address', 'epoch', 'seq', 'text', 'interrupt', 'submit', 'next') && integer(v.epoch) && integer(v.seq)
          && (v.next === undefined || handle(v.next))
          && (v.interrupt === true ? v.text === undefined && v.submit === undefined
            : v.interrupt === undefined && input(v.text) && (v.submit === undefined || typeof v.submit === 'boolean'))
      case 'take': return only('address', 'epoch') && integer(v.epoch)
      case 'stop': return only('address')
      case 'ledger':
        return only('address', 'before', 'limit', 'member') && (v.before === undefined || integer(v.before))
          && (v.limit === undefined || integer(v.limit, 1, 100)) && (v.member === undefined || handle(v.member))
      default: return false
    }
  }
  if (!valid()) return
  // The signed body stays intact. Only disk starts can omit the folder.
  const action = value as Action
  return action.act === 'start' && action.folder === undefined ? { ...action, folder: '.' } : action
}
