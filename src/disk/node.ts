/** One node owns a disk. A new caller is bound to today's roster for every request. */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DiskError, isHandoff, missing } from './address.ts'
import { refused, type Action, type Principal, type Response } from './protocol.ts'
import { inspectEdit, once, trackEdit, type Admission, type PeerCall, type Reserve } from './requests.ts'
import type { ChangeSet } from './changes.ts'
import { diskNotice, Handoffs, stopHandler, type StopRef } from './handoff.ts'
import { CloseCheck, TeamDisk } from './team.ts'
import { recoverRecordParts } from './record-recovery.ts'
import type { MainAuthority, OwnerInput } from './main-roles.ts'
import { openCleanups } from './cleanup.ts'
import { Capacity, thresholds, type CapacityScope, type DiskLocation } from './capacity.ts'

export interface Shipment { base: string | null; delta: ChangeSet }
export interface Inbound extends PeerCall { shipment?: Shipment }
export interface Binding extends DiskLocation { executable: string }
interface Policy {
  main?: MainAuthority
  binding(team: string): Binding | undefined
  members(team: string, who: Principal): string[] | undefined
}

export function config(file: string) {
  const meta = lstatSync(file)
  if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 64 * 1024) return
  const row = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (row?.on === true && row.teams && typeof row.teams === 'object' && !Array.isArray(row.teams)) return row
}

export function enabled(file: string) {
  try { return process.platform === 'win32' && !!config(file) } catch { return false }
}

function local(path: unknown): path is string {
  return typeof path === 'string' && /^[A-Za-z]:\\/.test(path) && resolve(path) === path && !path.slice(2).includes(':')
}
function exact(path: string) {
  return realpathSync.native(path).toLowerCase() === path.toLowerCase() && !lstatSync(path).isSymbolicLink()
}

/** Only a local operator can choose a directory and an adjacent, matching executable pair. */
export function binding(file: string, team: string): Binding | undefined {
  try {
    const value = config(file)
    if (!value || !Object.hasOwn(value.teams, team)) return
    const { executable, teams } = value
    const directory = teams[team]?.directory
    const quotaMiB = teams[team]?.quotaMiB
    thresholds(quotaMiB)
    if (!local(executable) || !/\\layerfs\.exe$/i.test(executable) || !local(directory) || directory === dirname(directory)) return
    if (!exact(executable) || !exact(join(dirname(executable), 'layerfs-service.exe')) || !exact(dirname(directory))) return
    if (existsSync(directory) && (!exact(directory) || !lstatSync(directory).isDirectory())) return
    return { executable, directory, ...(quotaMiB !== undefined && { quotaMiB }) }
  } catch { return }
}

function errorReply(error: unknown, id: string, attempted: boolean): Response {
  return error instanceof DiskError
    ? refused(error.code, id, error)
    : refused(attempted ? 'unresolved' : 'unavailable', id)
}

function file(bytes: Buffer) {
  if (!bytes.includes(0)) {
    try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } } catch { /* binary */ }
  }
  return { base64: bytes.toString('base64') }
}

export class DiskNode {
  readonly #policy: Policy
  // Keep successful startup. A failed check must not block the next independent mutation.
  readonly #startup = new Map<string, Promise<void>>()
  readonly #closeCheck = new CloseCheck()
  readonly #repaired = new Set<string>()

  readonly capacity: Capacity
  constructor(policy: Policy, capacity = new Capacity()) {
    this.#policy = policy
    this.capacity = capacity
  }

  #running?: () => boolean

  // Caller holds the same per-directory queue as edits and capacity checks.
  // Inspect a pre-existing authority once, before even its first browser read.
  async #prepare(team: string, where: Binding, admitted: () => boolean) {
    const key = where.directory.toLowerCase()
    if (this.#repaired.has(key)) return
    const check = () => { if (!admitted()) missing() }
    await recoverRecordParts(where.directory, team, check)
    check()
    this.#repaired.add(key)
  }

  /** Installed only for the lifetime of the real host. Opening a client or
   * inspecting a receipt cannot create a background owner. */
  startCleanup(teams: () => string[]) {
    if (this.#running) throw new DiskError('busy')
    const running = (): boolean => this.#running === running
    this.#running = running
    const checking = new Set<string>()
    const observe = async (team: string, location: Binding) => {
      const key = location.directory.toLowerCase()
      if (checking.has(key)) return
      checking.add(key)
      try {
        const admitted = () => {
          const current = this.#policy.binding(team)
          return running() && current?.directory === location.directory && current.executable === location.executable
        }
        for await (const job of openCleanups(location.directory, team, false)) {
          if (!admitted()) return
          if (job.state === 'unknown' || job.state === 'closing' || (job.state === 'queued' && job.nextAt > Date.now())) continue
          try {
            await this.capacity.run(team, location, async () => {
              if (!admitted()) return
              const disk = await TeamDisk.connect({ ...location, team, members: [], admitted })
              await disk.collect(job)
            })
          } catch { /* Keep this entry and let other volumes proceed independently. */ }
        }
      } finally { checking.delete(key) }
    }
    const tick = (startup = false) => {
      if (!running()) return
      try {
        for (const team of teams()) {
          const where = this.#policy.binding(team)
          if (!where) continue
          if (startup && existsSync(join(where.directory, 'team.json'))) {
            void this.capacity.run(team, where, () => this.#prepare(team, where, () => {
              const current = this.#policy.binding(team)
              return running() && current?.directory === where.directory && current.executable === where.executable &&
                current.quotaMiB === where.quotaMiB
            })).catch(() => { /* Leave unverified links in place. Reads and admission still verify them. */ })
          }
          if (existsSync(join(where.directory, 'cleanup'))) void observe(team, where).catch(() => {})
        }
      } catch { /* An unreadable configuration grants no release authority. */ }
    }
    const timer = setInterval(tick, 1000)
    timer.unref()
    tick(true)
    return () => {
      if (running()) this.#running = undefined
      clearInterval(timer)
    }
  }

  /** Keep the original work private. A clean takeover may create separate frozen work on this host. */
  async attachTerminal(team: string, who: Principal, work: string) {
    const binding = this.#policy.binding(team)
    const members = this.#policy.members(team, who)
    if (!binding || !members?.includes(who.handle)) missing()
    const same = () => {
      const current = this.#policy.binding(team)
      return current?.executable === binding.executable && current.directory === binding.directory
    }
    const admitted = () => same() && !!this.#policy.members(team, who)?.includes(who.handle)
    if (!existsSync(binding.directory)) missing()
    await this.#startup.get(binding.directory.toLowerCase())
    await this.capacity.run(team, binding, scope => scope.allow('open'))
    const disk = await TeamDisk.connect({ ...binding, team, members, admitted })
    if (!admitted()) missing()
    const lease = await disk.attachTerminal(who.handle, work)
    const receipts = new Handoffs(binding.directory, team)
    const allowed = (actor: Principal) => {
      const current = this.#policy.members(team, actor)
      return same() && !!current?.includes(who.handle) && current.includes(actor.handle)
    }
    const verify = async (actor: Principal) => allowed(actor) && await lease.verify() && allowed(actor)
    return {
      root: lease.root, piece: lease.piece, notice: diskNotice, verify, release: lease.release,
      ...stopHandler(team, who.handle, work, verify, async (actor, current) => {
        const location = this.#policy.binding(team)
        if (!location || !same()) missing()
        return this.capacity.run(team, location, async scope => {
          const active = () => current() && allowed(actor) && this.#policy.binding(team)?.quotaMiB === location.quotaMiB
          if (!active()) missing()
          await scope.allow('mount')
          try {
            return await lease.capture(actor, active, bytes => scope.allow('write', bytes))
          } finally { await scope.measure() }
        })
      }, (actor, ref, id) => receipts.remember(actor, ref, id)),
    }
  }

  /** Host only, after the terminal verified the signed, already closed stop in its own ledger. */
  async stopReceipt(team: string, who: Principal, ref: StopRef) {
    try {
      const binding = this.#policy.binding(team)
      if (!binding || !this.#policy.members(team, who)?.includes(who.handle)) missing()
      const receipt = await new Handoffs(binding.directory, team).receipt(who, ref)
      const current = this.#policy.binding(team)
      if (current?.directory !== binding.directory || current.executable !== binding.executable ||
        !this.#policy.members(team, who)?.includes(who.handle)) missing()
      return { ok: true as const, ...receipt }
    } catch (error) {
      return refused(error instanceof DiskError ? error.code : 'unresolved')
    }
  }

  // Host-only. The signed member actions and the read-only owner surface
  // have no route to this entry. The verifier must bind the whole decision.
  async decideMain(input: OwnerInput, evidence: unknown) {
    const main = this.#policy.main ?? missing()
    const action = structuredClone(input)
    const team = action.team
    const person = await main.confirm?.(structuredClone(action), evidence)
    if (!person || main.roster(team)?.projectOwner !== person) missing()
    const location = this.#policy.binding(team) ?? missing()
    return this.capacity.run(team, location, async scope => {
      const admitted = () => {
        const binding = this.#policy.binding(team)
        return main.present?.(action, evidence) !== false &&
          main.roster(team)?.projectOwner === person && binding?.directory === location.directory &&
          binding.executable === location.executable && binding.quotaMiB === location.quotaMiB
      }
      if (!admitted()) missing()
      if (action.act !== 'inspect') await scope.allow('write', Buffer.byteLength(JSON.stringify(action)))
      const disk = await TeamDisk.connect({ ...location, main, team, members: [], admitted })
      const desk = disk.main(bytes => scope.allow('write', bytes), () => false)
      if (!admitted()) missing()
      if (action.act === 'inspect') {
        const preview = await desk.preview(action)
        if (!admitted()) missing()
        return preview
      }
      const result = await desk.decide(action, person)
      await scope.measure()
      return result
    })
  }

  async request(who: Principal, action: Action, inbound?: Inbound): Promise<Response> {
    const { team, act, requestId } = action
    const requestedAt = Date.now()
    try {
      if (!this.#policy.members(team, who)?.includes(who.handle)) missing()
      const location = this.#policy.binding(team)
      if (!location) missing()
      return await this.capacity.run(team, location, async scope => {
        const result = await this.#execute(who, action, location, scope, requestedAt, inbound)
        if (!inbound?.inspect && (result.ok || !['not-found', 'quota'].includes(result.code))) await scope.measure()
        return result
      })
    } catch (error) { return errorReply(error, requestId, act !== 'look' && act !== 'review') }
  }

  async #execute(who: Principal, action: Action, location: Binding, scope: CapacityScope, requestedAt: number, inbound?: Inbound): Promise<Response> {
    const { team, act, requestId } = action
    const caller = who.handle
    const ok = (payload: object): Response => ({ ok: true, team, act, requestId, caller, ...payload })
    try {
      const members = this.#policy.members(team, who)
      if (!members?.includes(caller)) missing()
      const binding = this.#policy.binding(team)
      if (!binding || binding.directory !== location.directory || binding.executable !== location.executable ||
          binding.quotaMiB !== location.quotaMiB) missing()
      const { directory, executable } = binding
      const main = this.#policy.main?.roster(team) ? this.#policy.main : undefined
      if (!main && (act === 'publish' || act === 'accept' || act === 'reject' || act === 'restore' || act === 'review')) missing()
      if (!main && (act === 'open' || act === 'write' || act === 'save') && existsSync(join(directory, 'main'))) missing()
      const admitted = () => {
        const current = this.#policy.binding(team)
        return current?.directory === directory && current.executable === executable && current.quotaMiB === location.quotaMiB
          && (!main || !!main.roster(team)) && !!this.#policy.members(team, who)?.includes(caller)
      }
      const args = { team, members, admitted, main, publisher: who, track: trackEdit(directory, who, action, inbound), ...binding }
      const key = directory.toLowerCase()
      let ready = this.#startup.get(key)
      if (!ready) {
        const exists = existsSync(directory)
        if (act === 'look' && !exists) {
          if (action.act === 'look' && (action.at || action.check)) missing()
          return ok({ kind: 'pieces', pieces: [] })
        }
        if (!exists && act !== 'write' && act !== 'open') missing()
        if (!exists && inbound?.inspect) missing()
        if (act !== 'look' && act !== 'review' && !inbound?.inspect) {
          if (!exists) await scope.allow(act === 'open' ? 'open' : 'write')
          ready = (async () => {
            if (!admitted()) missing()
            if (exists) {
              const disk = await TeamDisk.connect(args)
              await this.#prepare(team, binding, admitted)
              await disk.recover()
            } else await TeamDisk.create(args)
          })()
          this.#startup.set(key, ready)
        }
      }
      try { await ready } catch (error) {
        if (this.#startup.get(key) === ready) this.#startup.delete(key)
        throw error
      }
      const disk = await TeamDisk.connect(args)
      const member = disk.forMember(caller)
      const remote = inbound && disk.authority(caller, inbound.site)
      if (!admitted()) missing()
      const run = async (release?: Reserve): Promise<Response> => {
        try {
          if ((action.act === 'save' || action.act === 'close') && isHandoff(action.work)) {
            if (inbound?.site !== who.site || inbound?.shipment) missing()
            return ok(await disk.fromTerminal(who, action, release))
          }
          const desk = () => disk.main(bytes => scope.allow('write', bytes),
            handle => !!this.#policy.members(team, who)?.includes(handle))
          if (main && (action.act === 'open' || action.act === 'write')) await desk().initialize()
          switch (action.act) {
            case 'publish':
            case 'accept':
            case 'reject':
            case 'restore':
            case 'review':
              return ok(await desk().run(who, action))
            case 'look': {
              if (action.check !== undefined) {
                const check = action.check
                const result = await inspectEdit(directory, who, team, check, inbound)
                if (!admitted()) missing()
                if (!result.ok) return { ...result, requestId, check }
                const { at, version, member, piece, attempt } = result
                return ok({ kind: 'receipt', check, at, version, member, piece, ...(typeof attempt === 'string' && { attempt }) })
              }
              if (action.at) await scope.allow('mount')
              const result = await member.look({ at: action.at, find: action.find })
              const current = this.#policy.members(team, who)
              if (!current || !admitted()) missing()
              if (result.kind === 'pieces') return ok({ kind: result.kind, pieces: result.pieces.filter(p => current.includes(p.member)) })
              if (!current.includes(result.member)) missing()
              if (result.kind !== 'file') return ok(result)
              const { bytes, ...rest } = result
              return ok({ ...rest, ...file(bytes) })
            }
            case 'open':
              return ok(await (remote?.checkout ?? member.open)({ piece: action.piece, from: action.from, ifVersion: action.ifVersion }))
            case 'close':
              if (remote) return ok(await remote.retire(action.work, release))
              return ok(await member.close({ work: action.work }, release, release ? this.#closeCheck : undefined,
                this.#running && { requestId, requestedAt, running: this.#running }))
            case 'save':
            case 'write': {
              if (remote && action.act === 'save') {
                if (!inbound?.shipment) missing()
                const { base, delta } = inbound.shipment
                const result = await remote.receive({ work: action.work, message: action.message }, base, delta)
                if (result.conflict) return { ...refused('conflict', requestId), last: result.last,
                  kept: { at: result.at, version: result.version } }
                return ok({ at: result.at, version: result.version, member: result.member, piece: result.piece })
              }
              const result = action.act === 'write'
                ? await member.write({ at: action.at, text: action.text, ifVersion: action.ifVersion, message: action.message })
                : await member.save({ work: action.work, message: action.message })
              return ok({ at: result.at, version: result.version, member: result.member, piece: result.piece })
            }
          }
        } catch (err) { return errorReply(err, requestId, act !== 'look' && act !== 'review') }
      }
      const allowNew: Admission = async () => {
        if (action.act === 'publish' || action.act === 'restore' || action.act === 'accept' || action.act === 'reject') {
          await scope.allow('write', Buffer.byteLength(JSON.stringify(action)))
        }
        if (action.act === 'open') await scope.allow('open')
        if (action.act === 'write') await scope.allow('write', Buffer.byteLength(action.text))
        if (action.act === 'save') {
          const extra = inbound?.shipment ? Buffer.byteLength(JSON.stringify(inbound.shipment)) : 0
          await scope.allow('write', extra)
        }
        const state = action.act === 'close' ? (await scope.measure()).quotaState : undefined
        if (!admitted() || this.#policy.binding(team)?.quotaMiB !== location.quotaMiB) missing()
        if (state === 'full' || state === 'unknown') return 'release-only'
      }
      const recall = main && (action.act === 'publish' || action.act === 'accept' || action.act === 'reject' || action.act === 'restore')
        ? async () => ok(await disk.main(async () => missing(), () => false).recall(who, action)) : undefined
      const response = await once(directory, who, action, run, (work, path) => disk.verifyOpen(caller, work, path),
        inbound, undefined, allowNew, recall)
      if (!admitted()) missing()
      if (inbound?.inspect && response.ok && response.unseen && act === 'save') await scope.allow('write')
      if (remote && !inbound?.inspect && action.act === 'open' && response.ok) {
        if (typeof response.work !== 'string') missing()
        await scope.allow('mount')
        const files = await remote.snapshot(response.work)
        if (!admitted()) missing()
        return { ...response, files }
      }
      return response
    } catch (err) { return errorReply(err, requestId, act !== 'look' && act !== 'review') }
  }
}
