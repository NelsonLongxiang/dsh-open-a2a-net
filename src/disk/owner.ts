/** One host's owner read model. It has no member identity, peer transport or mutation handler. */
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { Machine } from '../machine.ts'
import { hideSecrets } from '../session-templates.ts'
import { DiskError, address, invalid, isCommit, missing, uri } from './address.ts'
import { admit, thresholds, type Capacity, type Usage } from './capacity.ts'
import { currentFiles, ensure, folderPrefix, ledger, page, record, type Selection } from './catalog.ts'
import { drafts } from './drafts.ts'
import { allowFile } from './files.ts'
import { History } from './history.ts'
import { LayerFS } from './layerfs.ts'
import { owner } from './links.ts'
import { mainRead } from './main-read.ts'
import { binding, config } from './node.ts'
import { digest } from './outbox.ts'
import { preview, type RequestedBytes } from './preview.ts'
import { folder } from './team.ts'

export type DiskQuery = { view: 'disks' } | ({ view: 'disk' } & Selection) |
  { view: 'disk/file'; team: string; at: string }

function observation(sample: Usage) {
  const { measuredAt, since, changedAt, ...usage } = sample
  return { ...usage, measuredAt: Date.parse(measuredAt), since: since === null ? null : Date.parse(since),
    changedAt: changedAt === null ? null : Date.parse(changedAt) }
}

function unavailable(quotaMiB: unknown) {
  let bounds
  try { bounds = thresholds(quotaMiB) } catch { bounds = { limitBytes: null, warningBytes: null, pauseBytes: null } }
  return { ...bounds, state: 'unknown', quotaState: 'unknown', level: 'unknown', measuredAt: Date.now(), usedBytes: null,
    breakdown: null, growthBytes: null, since: null, changedAt: null }
}

function label(team: string) {
  return !!team && !/[\x00-\x1f\x7f\\]/.test(team) && team === hideSecrets(team)
}

/** Only a full canonical public address can select one version. URL normalization must never erase traversal. */
export function fileAt(team: string, at: string) {
  const ref = address(team, '', at)
  if (!ref.version || !ref.path || !ref.member || uri(team, ref, ref.version, ref.path) !== at ||
    !label(ref.member) || hideSecrets(ref.path) !== ref.path) missing()
  allowFile(ref.path, '')
  return { ...ref, version: ref.version }
}

export class OwnerDisks {
  constructor(readonly file: string, readonly capacity: Capacity) {}

  // Capture only one host's explicit consent. A reconfigured or revoked host cannot release an in-flight reply.
  session(machine: Machine | undefined) {
    const current = () => { try { return config(this.file) } catch { return undefined } }
    const snapshot = current()
    if (!snapshot) missing()
    const mark = digest(snapshot)
    const allowed = Object.keys(snapshot.teams).filter(team => label(team) && snapshot.teams[team]?.ownerRead === true)
    const host = machine ? { id: machine.id, name: machine.name } : null
    // Windows may let the signed-in user mount a disk but refuse the board query.
    // A display name is still useful. It is not an identity for merging two reports.
    const hostName = host?.name ?? hostname()
    const check = () => {
      const next = current()
      if (!next || digest(next) !== mark) missing()
    }
    const summary = async (team: string) => {
      const base = { team, host, hostName, scope: 'local', softLimit: true }
      check()
      const local = binding(this.file, team)
      try {
        if (!local) missing()
        const cache = owner(this.file, team)
        const sample = await this.capacity.inspect(team, local)
        const state = sample.quotaState === 'unknown' ? 'unknown' :
          !existsSync(local.directory) ? 'empty' : cache ? 'cache' : 'authority'
        return { ...base, ...observation(sample), state, level: sample.quotaState }
      } catch { return { ...base, ...unavailable(snapshot.teams[team].quotaMiB) } }
    }
    const read = async (query: DiskQuery, range?: RequestedBytes) => {
      check()
      if (query.view === 'disks') {
        const items = []
        for (const team of allowed) items.push(await summary(team))
        return { items, asOf: Date.now() }
      }
      const { team } = query
      if (!allowed.includes(team)) missing()
      const local = binding(this.file, team) ?? missing()
      const directory = local.directory
      const endpoint = owner(this.file, team)
      if (endpoint && (query.view !== 'disk' || query.section !== 'drafts')) missing()
      const ref = query.view === 'disk/file' ? fileAt(team, query.at) : undefined
      const prefix = query.view === 'disk' && query.section === 'files' ? folderPrefix(query.prefix) : ''
      return this.capacity.run(team, local, async scope => {
        check()
        if (!existsSync(directory)) {
          if (query.view === 'disk/file' || query.section === 'proposals' || query.section === 'main-history') missing()
          return { ...page([], query), asOf: Date.now(), incomplete: false, team, host, hostName, section: query.section }
        }
        const usage = await scope.measure()
        if (usage.quotaState === 'unknown') throw new DiskError('unavailable')
        const marker = await record(join(directory, 'team.json'), 65536)
        ensure(marker.team === team && marker.format === 1 && marker.seed?.branch === 'seed' && isCommit(marker.seed.commit)
          && marker.cache === (endpoint ? digest(endpoint) : undefined))
        check()
        if (query.view === 'disk' && (query.section === 'proposals' || query.section === 'main-history')) {
          const result = await mainRead(directory, marker.seed, query)
          check()
          return { ...result, asOf: Date.now(), team, host, hostName, section: query.section }
        }
        const store = new LayerFS(local.executable, join(directory, 'root'))
        if (query.view === 'disk') {
          const { entries, incomplete } = query.section === 'drafts'
            // A live status call appends to the LayerFS trace. Do not grow it on every refresh at the limit.
            ? await drafts(directory, host, !!endpoint, usage.quotaState === 'full' ? undefined : store)
            : query.section === 'files' ? await currentFiles(directory, team, prefix)
            : await ledger(directory, team, query.section === 'conflicts')
          return { ...page(entries, query), asOf: Date.now(), incomplete, team, host, hostName, section: query.section }
        }
        if (!ref) invalid()
        const pin = await new History(directory).at(ref, ref.version)
        // Even a read-only mount costs a launch receipt. Never bypass admission or create a disk on first read.
        admit(usage, 'mount')
        check()
        const drive = await store.internal(pin, true)
        try {
          check()
          return { at: query.at, version: ref.version, ...await preview(await folder(drive), ref.path,
            { ...range, version: digest(query.at), savedAt: pin.savedAt }) }
        } finally { await store.unmount(drive) }
      })
    }
    return { read, check }
  }
}
