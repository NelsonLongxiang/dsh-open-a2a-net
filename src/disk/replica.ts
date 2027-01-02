/** A remote folder uses an uncommitted local volume. Only the team's other node can publish. */
import { existsSync } from 'node:fs'
import { DiskError, isCommit, isHandoff, missing } from './address.ts'
import { type ChangeSet } from './changes.ts'
import { differences, scan } from './files.ts'
import { type Binding, type Shipment } from './node.ts'
import { Outbox, digest } from './outbox.ts'
import { refused, type Action, type Principal, type Response } from './protocol.ts'
import { indexClosedCopy, once } from './requests.ts'
import { TeamDisk } from './team.ts'
import { recoverRecordParts } from './record-recovery.ts'
import { Capacity, type CapacityScope } from './capacity.ts'

type Config = Binding & { authority: string; admitted(): boolean }
export type Transfer = { inspect: string } | { shipment: Shipment }
export type Send = (transfer?: Transfer) => Promise<Response>

export class Replica {
  readonly #ready = new Map<string, Promise<void>>()
  readonly #capacity: Capacity
  constructor(capacity = new Capacity()) { this.#capacity = capacity }

  async request(config: Config, who: Principal, action: Action, send: Send): Promise<Response> {
    if (!config.admitted()) return refused('not-found')
    // A handed-off work ID names storage on the authority alone.
    if ((action.act !== 'open' && action.act !== 'save' && action.act !== 'close') ||
        (action.act !== 'open' && isHandoff(action.work))) {
      try { return await send() } catch (error) {
        return error instanceof DiskError ? refused(error.code, action.requestId, error)
          : refused(action.act === 'look' || action.act === 'review' ? 'unavailable' : 'unresolved', action.requestId)
      }
    }
    return this.#capacity.run(action.team, config, async scope => {
      const answer = await this.#local(config, who, action, send, scope)
      await scope.measure()
      return answer
    })
  }

  async #local(config: Config, who: Principal, action: Extract<Action, { act: 'open' | 'save' | 'close' }>, send: Send, scope: CapacityScope): Promise<Response> {
    const { directory, executable, authority, admitted } = config
    const { team, act, requestId } = action
    const member = who.handle
    try {
      if (!admitted()) missing()
      const options = { directory, executable, team, cache: authority, members: [member], admitted }
      const key = directory.toLowerCase()
      if (!this.#ready.has(key) && !existsSync(directory)) {
        if (act !== 'open') missing()
        await scope.allow('open')
        if (!admitted()) missing()
        this.#ready.set(key, TeamDisk.create(options).then(() => undefined))
      }
      await this.#ready.get(key)
      const disk = await TeamDisk.connect(options)
      if (!this.#ready.has(key)) {
        await recoverRecordParts(directory, team, () => { if (!admitted()) missing() }, authority)
        this.#ready.set(key, Promise.resolve())
      }
      if (action.act === 'save') {
        return await disk.withCopy(member, action.work, async path => {
          const box = await Outbox.read(directory, team, authority, who, action.work)
          const edit = await box.reserve(action, path, bytes => scope.allow('write', bytes))
          if ('ok' in edit) return edit
          if ('inspect' in edit) {
            const prior = await send(edit)
            return prior.ok && prior.unseen ? refused('unresolved', requestId) : prior
          }
          // A second invocation with the same ID asks the owner first. It can never send
          // an edit twice, including after a crash between sending and recording the answer.
          if (!admitted()) missing()
          let reply: Response
          try {
            reply = await send({ inspect: digest(edit.payload) })
            if (reply.ok && reply.unseen === true) {
              if (edit.sent) return box.waiting(requestId)
              if (!admitted()) missing()
              await box.sending()
              reply = await send({ shipment: edit.payload })
              if (!reply.ok && reply.code === 'quota' && reply.requestId === requestId) await box.noSpace(requestId)
            }
          } catch (error) {
            if (error instanceof DiskError) throw error
            return box.waiting(requestId)
          }
          if (reply.ok || (reply.code === 'conflict' && reply.kept)) {
            await box.complete(reply)
          }
          return reply
        })
      }
      let recordClose: (() => Promise<void>) | undefined
      const result = await once(directory, who, action, async reserve => {
        if (action.act === 'open') {
          const result = await send()
          if (!result.ok) return result
          const { work, version, openedFrom, files, baseMain } = result
          if (baseMain !== undefined && !isCommit(baseMain)) throw new DiskError('unresolved')
          if (typeof work !== 'string' || !isCommit(openedFrom) || (version !== null && !isCommit(version))) {
            throw new DiskError('unresolved')
          }
          if (!admitted()) missing()
          await scope.allow('write', Buffer.byteLength(JSON.stringify(files)))
          const { path } = await disk.importCopy(member, action.piece, work, files as ChangeSet, base =>
            Outbox.start(directory, team, authority, who, work, base, version))
          return { ok: true, team, caller: member, requestId, act, work, version, openedFrom, path, ...(baseMain && { baseMain }) }
        }
        return disk.withCopy(member, action.work, async (path, close) => {
          const box = await Outbox.read(directory, team, authority, who, action.work)
          if (box.pending) return box.waiting(requestId)
          const dirty = async () => {
            const paths = differences(box.base, await scan(path))
            if (paths.length) throw new DiskError('dirty', { paths, last: box.version ?? undefined })
          }
          await dirty()
          if (reserve) { await reserve(); if (!admitted()) missing() }
          const answer = await send()
          if (!answer.ok) return answer
          if (answer.closed !== true || answer.team !== team || answer.caller !== member ||
              answer.requestId !== requestId || answer.act !== 'close') throw new DiskError('unresolved')
          await dirty()
          await close()
          const reply = { ...answer, version: box.version }
          // Never index a replay, an unconfirmed remote retirement or a failed local unmount.
          recordClose = () => indexClosedCopy(directory, authority, who, action, box.stateDigest, reply)
          return reply
        })
      }, async (work, path) => {
        await Outbox.read(directory, team, authority, who, work)
        await disk.verifyOpen(member, work, path)
      }, undefined, () => send({ inspect: '' }), async () => {
        if (action.act === 'open') await scope.allow('open')
        const state = action.act === 'close' ? (await scope.measure()).quotaState : undefined
        if (!admitted()) missing()
        if (state === 'full' || state === 'unknown') return 'release-only'
      })
      // Give the actual close receipt priority at capacity. Losing the optional
      // index keeps drafts incomplete, without changing a confirmed result.
      if (result.ok && recordClose) {
        try { await recordClose() } catch { /* the unindexed journal stays visible as incomplete */ }
      }
      return result
    } catch (error) {
      return error instanceof DiskError ? refused(error.code, requestId, error)
        : refused('unresolved', requestId)
    }
  }
}
