/** A guest's private NTFS outbox. It records an exact pending edit, never a local version number. */
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, missing } from './address.ts'
import { changes, projected } from './changes.ts'
import type { Contents } from './files.ts'
import { createRecord, nonce } from './history.ts'
import type { Shipment } from './node.ts'
import { refused, type Action, type Principal, type Response } from './protocol.ts'

type Save = Extract<Action, { act: 'save' }>
type Pending = { id: string; mark: string; sent: boolean; payload: Shipment }
type State = {
  holder: string
  files: [string, string][]
  version: string | null
  pending?: Pending
  held?: boolean
}

export function digest(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

function holder(team: string, authority: string, who: Principal) {
  return digest([team, authority, who.handle, who.publicKey])
}

export class Outbox {
  readonly #path: string
  readonly #state: State
  private constructor(path: string, state: State) { this.#path = path; this.#state = state }

  static async start(root: string, team: string, authority: string, who: Principal, work: string, files: Contents, version: string | null) {
    if (!/^[0-9a-f]{32}$/.test(work)) missing()
    await createRecord(join(root, 'open', work + '.copy'), {
      holder: holder(team, authority, who), files: [...files], version,
    })
  }

  static async read(root: string, team: string, authority: string, who: Principal, work: string) {
    if (!/^[0-9a-f]{32}$/.test(work)) missing()
    const path = join(root, 'open', work + '.copy')
    const state: State = JSON.parse(await readFile(path, 'utf8').catch(() => missing()))
    if (state.holder !== holder(team, authority, who)) missing()
    return new Outbox(path, state)
  }

  // Caller holds TeamDisk.withCopy. Replace only this checkout's own journal on its private NTFS root.
  async #flush() {
    const tmp = this.#path + '.' + nonce() + '.part'
    await writeFile(tmp, JSON.stringify(this.#state), { flag: 'wx', mode: 0o600, flush: true })
    await rename(tmp, this.#path)
  }

  get version() { return this.#state.version }
  get base() { return new Map(this.#state.files) }
  get pending() { return this.#state.pending }
  get stateDigest() { return digest(this.#state) }

  waiting(requestId: string): Response {
    const pending = this.#state.pending
    if (!pending) throw new DiskError('unresolved')
    return { ...refused('pending', requestId), delivery: pending.sent ? 'uncertain' : 'waiting', pendingId: pending.id,
      ...(this.version && { last: this.version }) }
  }

  async reserve(action: Save, path: string, allow?: (bytes: number) => Promise<void>): Promise<Pending | Response | { inspect: string }> {
    const mark = digest([action.team, action.work, action.requestId, action.message])
    const id = action.requestId
    const { pending, held } = this.#state
    if (pending?.id !== id) {
      const prior = await this.#receipt(id)
      if (prior) return prior.mark === mark ? { inspect: prior.fingerprint } : refused('duplicate', id)
    }
    if (held) return refused('conflict', id)
    if (pending) {
      if (pending.id !== id) return this.waiting(id)
      if (pending.mark !== mark) return refused('duplicate', id)
      return pending
    }
    const payload = { base: this.version, delta: await changes(path, this.base) }
    if (allow) await allow(Buffer.byteLength(JSON.stringify(payload)))
    this.#state.pending = { mark, id, sent: false, payload }
    await this.#flush()
    return this.#state.pending
  }

  async #receipt(id: string): Promise<{ mark: string; fingerprint: string } | undefined> {
    if (!/^[a-f0-9-]{36}$/.test(id)) missing()
    try { return JSON.parse(await readFile(this.#path + '.' + id, 'utf8')) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return
    }
  }

  async sending() {
    if (!this.pending || this.pending.sent) throw new DiskError('unresolved')
    this.pending.sent = true
    await this.#flush()
  }

  // Only the authenticated response to this exact shipment can prove it was refused before admission.
  // Keep the frozen payload. Losing a reply never enters this path and must leave sent=true.
  async noSpace(id: string) {
    if (!this.pending?.sent || this.pending.id !== id) throw new DiskError('unresolved')
    this.pending.sent = false
    await this.#flush()
  }

  async complete(reply: Response) {
    const pending = this.pending
    if (!pending || reply.requestId !== pending.id) throw new DiskError('unresolved')
    const { mark, id, payload } = pending
    const version = reply.ok ? reply.version : reply.kept?.version
    if (typeof version !== 'string' || !/^[0-9a-f]{66}$/.test(version)) throw new DiskError('unresolved')
    this.#state.version = version
    this.#state.files = [...projected(this.base, payload.delta)]
    this.#state.held = !reply.ok
    const fingerprint = digest(payload)
    const prior = await this.#receipt(id)
    if (!prior) await createRecord(this.#path + '.' + id, { mark, fingerprint })
    else if (mark !== prior.mark || fingerprint !== prior.fingerprint) throw new DiskError('unresolved')
    delete this.#state.pending
    await this.#flush()
  }
}
