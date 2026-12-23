/**
 * Owner-settings persistence (gh#34): the three unlock knobs a remote
 * build-out needs — teamScope / announce / seatNames — written
 * into the HOME patch layer (DSH_HOME/cordis.patch.yml), the authoritative
 * config surface (the 3081 lesson: the home-level patch wins over the
 * profile layer). It sets exactly the keys it is given and leaves the rest of
 * the file as it stands; where that cannot be done line by line, a new a2a row
 * comes at the end. The host's own reader has read every text that is written.
 * @module @nelsonlongxiang/dsh-open-a2a-net/owner-settings
 */

import { isDeepStrictEqual } from 'node:util'
import { parseDisplayLabel } from './display-label.ts'

export { parseDisplayLabel } from './display-label.ts'

export interface OwnerSettings {
  /** One switch for routing and information scope (owner ruling 2026-11-18); legacy per-half keys are gone (#282 T1). */
  teamScope?: boolean
  announce?: boolean
  seatNames?: Record<string, string>
  /** #808 P2: network keys the home-layer writer sets, hot since #838 H: peers, originClaimUrl, originClaimAudiences, originClaimByPeer, originClaimPinnedKeys. */
  network?: Partial<Record<NetworkKey, unknown>>
}

/** #808 P2: the network keys the home-layer writer may set besides the owner keys. Never credentials. */
export const NETWORK_KEYS = ['peers', 'originClaimUrl', 'originClaimAudiences', 'originClaimByPeer', 'originClaimPinnedKeys'] as const
export type NetworkKey = typeof NETWORK_KEYS[number]

/** Validated single-item `network.peers` change for `/__dsh_a2a/owner-settings` (#951 S4). */
export interface OwnerNetworkPeersOp {
  readonly action: 'network.peer.add' | 'network.peer.remove'
  readonly url: string
  readonly nextPeers: string[]
}

export type ParseOwnerNetworkPeersResult =
  | { readonly ok: true; readonly op: OwnerNetworkPeersOp }
  | { readonly ok: false; readonly status: 400 | 409; readonly code: 'network-peers' | 'peer-exists' | 'peer-missing' | 'peer-in-use'; readonly error: string }

function isHttpPeerUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value.trim() !== value) return false
  try {
    const u = new URL(value)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === ''
  } catch { return false }
}

/**
 * #951 S4: parse and validate a single-item `network.peers` add/remove request for `/__dsh_a2a/owner-settings`.
 * Never accepts whole-list replacement, embedded URL credentials, or extra keys under `network`.
 */
export function parseOwnerNetworkPeersOp(
  rawNetwork: unknown,
  currentPeers: readonly string[],
  currentOriginClaimByPeer: Readonly<Record<string, unknown>> = {},
): ParseOwnerNetworkPeersResult {
  if (rawNetwork === null || typeof rawNetwork !== 'object' || Array.isArray(rawNetwork)) {
    return { ok: false, status: 400, code: 'network-peers', error: 'network must be an object with only { peers: { add: url } | { remove: url } }' }
  }
  const netKeys = Object.keys(rawNetwork)
  if (netKeys.length !== 1 || netKeys[0] !== 'peers') {
    return { ok: false, status: 400, code: 'network-peers', error: 'network accepts one key: peers ({ add: url } or { remove: url }) or originClaimPinnedKeys (true or false)' }
  }
  const rawPeers = (rawNetwork as Record<string, unknown>).peers
  if (rawPeers === null || typeof rawPeers !== 'object' || Array.isArray(rawPeers)) {
    return { ok: false, status: 400, code: 'network-peers', error: 'network.peers only accepts single-item { add: url } or { remove: url } (whole-list replacement is not allowed)' }
  }
  const peerKeys = Object.keys(rawPeers)
  if (peerKeys.length !== 1 || (peerKeys[0] !== 'add' && peerKeys[0] !== 'remove')) {
    return { ok: false, status: 400, code: 'network-peers', error: 'network.peers must specify exactly one of add or remove' }
  }
  const mode = peerKeys[0]
  const url = (rawPeers as Record<string, unknown>)[mode]
  if (!isHttpPeerUrl(url)) {
    return { ok: false, status: 400, code: 'network-peers', error: 'network.peers url must be a plain http(s) URL (max 200 chars, no embedded credentials)' }
  }
  if (mode === 'add') {
    if (currentPeers.includes(url)) {
      return { ok: false, status: 409, code: 'peer-exists', error: `peers has ${url} already` }
    }
    return { ok: true, op: { action: 'network.peer.add', url, nextPeers: [...currentPeers, url] } }
  }
  if (!currentPeers.includes(url)) {
    return { ok: false, status: 409, code: 'peer-missing', error: `peers has no ${url}` }
  }
  if (Object.hasOwn(currentOriginClaimByPeer, url)) {
    return { ok: false, status: 409, code: 'peer-in-use', error: `originClaimByPeer has an entry for ${url}: remove it first` }
  }
  return { ok: true, op: { action: 'network.peer.remove', url, nextPeers: currentPeers.filter(x => x !== url) } }
}

/**
 * #1477 C-min (O5 A): `network: { originClaimPinnedKeys: true | false }` turns pinned-key verification on or off.
 * @param rawNetwork - the request's `network` value.
 * @returns the requested value; undefined for any other network change, which parseOwnerNetworkPeersOp then answers.
 */
export function pinnedKeysSwitchOf(rawNetwork: unknown): boolean | undefined {
  if (rawNetwork === null || typeof rawNetwork !== 'object' || Array.isArray(rawNetwork)) return undefined
  const keys = Object.keys(rawNetwork)
  const value = (rawNetwork as Record<string, unknown>).originClaimPinnedKeys
  return keys.length === 1 && keys[0] === 'originClaimPinnedKeys' && typeof value === 'boolean' ? value : undefined
}

export type OwnerSettingsRefusalCode =
  | 'method' | 'owner-proof' | 'owner-auth-unavailable' | 'owner-delegate' | 'owner-delegate-scope' | 'on-behalf-of'
  | 'seat-names' | 'network-peers' | 'peer-exists' | 'peer-missing' | 'peer-in-use'
  | 'no-recognized-keys' | 'credentials' | 'layout' | 'no-reader' | 'audit' | 'write-failed'

/**
 * #282 S1 R2e: one next step for each refusal `/__dsh_a2a/owner-settings` writes after the shared control gate.
 * Fixed text: names no token, path or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export function ownerSettingsRefusalNext(code: OwnerSettingsRefusalCode): string {
  switch (code) {
    case 'method': return 'read the settings with GET, change them with POST'
    case 'owner-proof': return 'log in as the DSH browser owner at this host\'s own address, or present an owner delegate token; nothing was changed'
    case 'owner-auth-unavailable': return 'restore or upgrade the host DSH browser owner auth service, then retry; nothing was changed'
    case 'owner-delegate': return 'the owner delegate token presented here was not accepted: send a valid one, or drop that header and use the logged-in browser owner session'
    case 'owner-delegate-scope': return 'a scoped owner delegate token cannot be used here (no delegate scope covers owner settings): use the logged-in browser owner session'
    case 'on-behalf-of': return 'send a valid on-behalf-of header carrying both id and name, or drop it, then retry'
    case 'seat-names': return 'send seatNames (not seatName) as a map from full local session ids to display names; leave an id out to clear its name; nothing was written'
    case 'network-peers': return 'send network as {"peers":{"add":URL}} or {"peers":{"remove":URL}} with one plain http(s) URL; nothing was written'
    case 'peer-exists': return 'there is nothing to add: GET lists this URL under network.peers already'
    case 'peer-missing': return 'read network.peers with GET and send the URL to remove exactly as it is listed there'
    case 'peer-in-use': return 'first take that URL out of originClaimByPeer in this host\'s a2a config and have the host load the change, then send the remove again'
    case 'no-recognized-keys': return 'send at least one of teamScope, announce, seatNames or network with the type GET shows; nothing was written'
    case 'credentials': return 'add the a2a config, with the keys the error names, to the home patch layer by hand first, then send the change again; nothing was written'
    case 'layout': return 'change that file by hand, as a list with one row under the other, each from the first column on (`- id: ...`); nothing was written'
    case 'no-reader': return 'change them by hand: a standalone node (a2a-net serve) has its settings in its node.json, a DSH host in the file the error names; then restart it; nothing was written'
    case 'audit': return 'nothing was done: restore the host\'s owner audit log so it can be written, then retry; a new token or login will not help'
    case 'write-failed': return 'clear what the error names, read the settings with GET to see what is in effect, then send what is still missing'
  }
}

/** Shared validation for boot config and owner POST; labels are plain text, never handles or authority. */
export function parseSeatNames(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 1024) return undefined
  const entries = Object.entries(value)
  if (entries.some(([id, name]) => !/^session-[a-zA-Z0-9-]{8,128}$/.test(id) || parseDisplayLabel(name) === undefined)) return undefined
  return Object.fromEntries(entries.map(([id, name]) => [id, (name as string).trim()]))
}

/** Boot config degrades entry-by-entry; owner POST remains all-or-nothing. Never echo label contents in warnings. */
export function loadSeatNames(value: unknown, warn: (reason: string) => void): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) { warn('seatNames: ignored invalid map'); return {} }
  const kept: Record<string, string> = {}
  let count = 0
  for (const [id, name] of Object.entries(value)) {
    const entry = parseSeatNames({ [id]: name })
    if (entry === undefined || count >= 1024) { warn('seatNames: ignored invalid or over-cap entry'); continue }
    Object.assign(kept, entry); count += 1
  }
  return kept
}

/** #812: credentials never copied from one patch layer into another. */
export const SECRET_KEYS = ['apiKey', 'linkKeys'] as const

/** A row of a host's settings file, as the host's own reader has it. */
export type PatchRow = Readonly<Record<string, unknown>>

/**
 * What a host takes from its settings file: the rows, and the settings of ours they come to. It passes over some rows:
 * one that names another plugin, one that stands before the entry it is about.
 */
export interface Taken { readonly rows: readonly PatchRow[]; readonly config: unknown }

/** The disk as the home-layer writer uses it (src/home-layer.ts). */
export interface HomeFiles {
  exists(p: string): boolean
  read(p: string): string
  write(p: string, s: string): void
  /** What the host would take from this text at that place (src/home-layer.ts `takesFrom`). */
  takes(p: string, yaml: string): Taken | Error | undefined
}

/** Something that is neither blank nor a comment: those may stand anywhere. */
const SAID = /^\s*[^\s#]/m

/**
 * The file with these settings where ours stand already: `config:` two spaces in, a key four, one to a line, as this module
 * writes them. A guess by the indentation alone: it counts once the host has read it back ({@link writeHomeA2a}).
 * @returns undefined when no row of ours stands there like that.
 */
function setInPlace(yaml: string, settings: Readonly<Record<string, unknown>>): string | undefined {
  const lines = yaml.split('\n'), ending = (i: number): string => lines[i]!.endsWith('\r') ? '\r' : ''
  const at = lines.findLastIndex((line, i) => /^ {2}(["']?)config\1\s*:\s*(?:#.*)?\r?$/.test(line)
    && /^-\s+(["']?)id\1\s*:\s*(["']?)a2a\2\s*(?:#.*)?\r?$/.test(lines.slice(0, i).findLast(before => before.startsWith('-')) ?? ''))
  if (at === -1) return undefined
  for (const [key, value] of Object.entries(settings)) {
    const ours = new RegExp(`^ {4}(["']?)${key}\\1\\s*:(?:\\s|$)`), becomes = `    ${key}: ${JSON.stringify(value)}`
    // Up to the next row: another plugin may have a setting of that name.
    const from = lines.findIndex((line, i) => i > at && (ours.test(line) || line.startsWith('-')))
    if (from === -1 || lines[from]!.startsWith('-')) { lines.splice(at + 1, 0, becomes + ending(at)); continue }
    // To its value belong the lines further in, the items at its own indentation and the bracket that closes it.
    let to = from + 1
    for (let i = to; /^(?: {5}| {4}-\s|\s*(?:[\]}#]|$))/.test(lines[i] ?? 'end'); i += 1) if (SAID.test(lines[i]!)) to = i + 1
    lines.splice(from, to - from, becomes + ending(to - 1))
  }
  return lines.join('\n')
}

/**
 * #812: the a2a keys in effect, to carry into a new home row, which hides the config of the layers and rows before it.
 * Keys equal to the schema default are left out so the home layer does not pin defaults. A credential refuses the write
 * (`blocked`): copying it would spread a secret, dropping it would silently turn auth off.
 */
export function lowerLayerSeed(effective: Readonly<Record<string, unknown>>, defaults: Readonly<Record<string, unknown>>): { ok: true; seed: Record<string, unknown> } | { ok: false; blocked: string[] } {
  const seed: Record<string, unknown> = {}
  const blocked: string[] = []
  for (const [key, value] of Object.entries(effective)) {
    if (value === undefined || typeof value === 'function') continue
    if (key === 'teamScopeRouting' || key === 'teamScopeInfo') continue // removed (#282 T1): all they do is a warning at every start
    if (JSON.stringify(value) === JSON.stringify(defaults[key])) continue
    if ((SECRET_KEYS as readonly string[]).includes(key)) { blocked.push(key); continue }
    seed[key] = value
  }
  return blocked.length > 0 ? { ok: false, blocked } : { ok: true, seed }
}

/**
 * #808 P2 / #812: the one home-layer a2a write, for the owner-settings route and the team builder's network ops alike.
 * Only our keys change: in their place, or else in a new row at the end, which carries what is in effect as well, as it hides
 * it (credentials refuse). The host's own functions decide: nothing is written from which it would not take all that was
 * there and the change, so that no write leaves a file the host does not start with.
 * @param home - the DSH home (the patch file is <home>/cordis.patch.yml).
 * @param effective - the running a2a config.
 * @param defaults - the schema defaults (left out of a seed).
 */
export function writeHomeA2a(home: string, changes: OwnerSettings, effective: Readonly<Record<string, unknown>>, defaults: Readonly<Record<string, unknown>>,
  fs: HomeFiles, options?: { readonly beforeWrite?: () => boolean }): { ok: true; restartNeeded: boolean; path: string } | { ok: false; code: 'credentials' | 'layout' | 'no-reader' | 'audit'; error: string; path: string } {
  const path = home.replace(/\/+$/, '') + '/cordis.patch.yml', refuse = (code: 'credentials' | 'layout' | 'no-reader' | 'audit', error: string) => ({ ok: false, code, path, error } as const)
  const { teamScope, announce, seatNames, network } = changes
  // By way of JSON: it leaves out what is not set.
  const settings = JSON.parse(JSON.stringify({ teamScope, announce, seatNames, ...network })) as Record<string, unknown>
  // Some editors put a mark first; not every host takes it.
  const file = fs.exists(path) ? fs.read(path).replace(/^\uFEFF/, '') : '', was = fs.takes(path, SAID.test(file) ? file : '[]')
  if (was === undefined) return refuse('no-reader', `没有写入：这里拿不到宿主自己的读取程序，写好的内容没法先核一遍。请手工改好再重启：独立节点（a2a-net serve）改它的 node.json，DSH 宿主改 ${path}。`)
  if (was instanceof Error) return refuse('layout', `${path} 没有写入：宿主读不了现在这份文件，下次启动也会停在这里，请先手工改好${was.message === '' ? '' : `：读到第 ${was.message.replace(':', ' 行第 ')} 个字停下的`}。`)
  const gives = (yaml: string, rows: readonly PatchRow[], config: object): boolean => isDeepStrictEqual(fs.takes(path, yaml), { rows, config })
  const had = { ...was.config as object | null | undefined }, next = { ...had, ...settings }, own = was.rows.findLast(row => row.id === 'a2a' && row.config !== undefined)
  let yaml = setInPlace(file, settings)
  if (yaml === undefined || !gives(yaml, was.rows.map(row => row === own ? { ...row, config: next } : row), next)) {
    // What the plugin took since it started is newer than the configuration it started with.
    const lower = lowerLayerSeed({ ...effective, ...WRITTEN_SINCE_BOOT.get(path) }, defaults)
    // One that is named there counts also while it is empty: an environment variable that is not set today.
    const blocked = SECRET_KEYS.filter(key => Object.hasOwn(had, key) || (!lower.ok && lower.blocked.includes(key)))
    if (!lower.ok || blocked.length > 0) return refuse('credentials', `${path} 没有写入：本页没法在里面逐行改 a2a 设置，在末尾另加一段会盖住现在的 ${blocked.join('、')}，密钥又不能由本页抄过去。请先手工写好：「- id: a2a」下面空两格写 config:，再下面空四格一行写一项，连同 ${blocked.join('、')}。`)
    const config = { ...lower.seed, ...settings }, end = file.includes('\r\n') ? '\r\n' : '\n'
    const before = was.rows.length === 0 ? file.replace(/^\[\s*\]/m, '') : file // an empty list written out has no place for a row
    yaml = before + (/(^|\n)$/.test(before) ? '' : end) + ['- id: a2a', '  config:', ...Object.entries(config).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`), ''].join(end)
    if (!gives(yaml, [...was.rows, { id: 'a2a', config }], config)) return refuse('layout', `${path} 没有写入：本页没法在里面逐行改 a2a 设置，在末尾另加一段，宿主读回来又和该有的对不上。请手工改这份文件。`)
  }
  if (options?.beforeWrite !== undefined && !options.beforeWrite()) return refuse('audit', '审计记录写不进去，未执行操作。')
  fs.write(path, yaml)
  // #817 R2: every home-layer a2a write this boot, from the owner panel and from blueprints alike, in one overlay.
  const overlay = WRITTEN_SINCE_BOOT.get(path) ?? {}
  WRITTEN_SINCE_BOOT.set(path, Object.assign(overlay, settings))
  // #838 H: tell the host that owns this home so the hot network keys apply now (a listener failing never fails the write).
  for (const listener of [...(WRITE_LISTENERS.get(path) ?? [])]) { try { listener({ ...overlay }) } catch { /* the file is already written; the host logs its own reload failure */ } }
  return { ok: true, restartNeeded: announce !== undefined, path }
}

const WRITE_LISTENERS = new Map<string, Set<(overlay: Readonly<Record<string, unknown>>) => void>>()

/** #838 H: subscribe to successful home-layer a2a writes of one home; returns the unsubscribe. */
export function onHomeA2aWritten(home: string, listener: (overlay: Readonly<Record<string, unknown>>) => void): () => void {
  const path = home.replace(/\/+$/, '') + '/cordis.patch.yml'
  const set = WRITE_LISTENERS.get(path) ?? new Set()
  set.add(listener); WRITE_LISTENERS.set(path, set)
  return () => { set.delete(listener) }
}

const WRITTEN_SINCE_BOOT = new Map<string, Record<string, unknown>>()

/** The host brought the configuration as its files have it now: this takes the place of what was written before. */
export function homeA2aBrought(home: string, settings: Readonly<Record<string, unknown>>): void {
  WRITTEN_SINCE_BOOT.set(home.replace(/\/+$/, '') + '/cordis.patch.yml', { ...settings })
}

/** #817 R2: the a2a keys written to this home layer since the host last brought the configuration, whoever wrote them. */
export function homeA2aWrittenSinceBoot(home: string): Readonly<Record<string, unknown>> {
  return { ...WRITTEN_SINCE_BOOT.get(home.replace(/\/+$/, '') + '/cordis.patch.yml') }
}
