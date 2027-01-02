/** Host-assigned identities are opaque. Only a validated path below a piece can name files. */
export interface Piece { member: string; piece: string }
export interface Address extends Piece { path: string; version?: string }

export type Refusal = 'not-found' | 'invalid' | 'conflict' | 'dirty' | 'blocked' | 'unavailable' | 'unresolved' | 'busy' | 'oversize' | 'pending' | 'quota' | 'approval-required' | 'owner-unverified'
export class DiskError extends Error {
  readonly code: Refusal
  readonly paths: string[]
  readonly last?: string
  readonly attempt?: string
  constructor(code: Refusal, fields: { paths?: string[]; last?: string; attempt?: string } = {}) {
    super(code)
    this.name = 'DiskError'
    this.code = code
    this.paths = fields.paths ?? []
    this.last = fields.last
    this.attempt = fields.attempt
  }
}
export function missing(): never { throw new DiskError('not-found') }
export function invalid(): never { throw new DiskError('invalid') }
export function keys(input: object, allowed: string[]): void {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k))) invalid()
}

export const isHandoff = (work: string) => typeof work === 'string' && /^h-[a-f0-9]{32}$/.test(work)
export function isCommit(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{66}$/.test(id)
}
export function pieceName(name: string): string {
  if (typeof name !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/.test(name)) invalid()
  return name
}

const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
export function leaf(s: string): string {
  if (!s || /[\ud800-\udfff]/u.test(s) || /[\\/:*?"<>|\x00-\x1f\x7f]|[. ]$/u.test(s) || device.test(s)) invalid()
  return s
}
function decode(text: string): string {
  try { return decodeURIComponent(text) } catch { return invalid() }
}

// Never run untrusted addresses through URL or path normalization. It would erase "..".
export function address(team: string, self: string, at: string): Address {
  if (typeof at !== 'string') invalid()
  const [where, version, ...extra] = at.split('@')
  const parts = where!.split('/')
  let member = self
  if (at.startsWith('a2a://')) {
    parts.splice(0, 2)
    if (decode(parts.shift() ?? '') !== team) missing()
    member = decode(parts.shift() ?? '')
    if (!member) missing()
  }
  if (extra.length || (version !== undefined && !isCommit(version))) invalid()
  const piece = pieceName(parts.shift() ?? '')
  return { member, piece, version, path: parts.map(p => leaf(decode(p))).join('/') }
}

export function uri(team: string, ref: Piece, version: string, path = ''): string {
  const names = [team, ref.member, ref.piece, ...(path ? path.split('/') : [])]
  return 'a2a://' + names.map(encodeURIComponent).join('/') + '@' + version
}
