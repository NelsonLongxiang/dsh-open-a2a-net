/** Single Windows host, private to the node. The caller binds the roster, never a tool argument. */
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DiskError, address, invalid, isCommit, keys, missing, pieceName, uri, type Piece } from './address.ts'
import { allowFile, allowText, differences, look, scan, type Contents } from './files.ts'
import { stageDraft, stagePacket, writeOne, type Summary } from './publication.ts'
import { changes, empty, fingerprint, populate, type ChangeSet } from './changes.ts'
import { History, nonce, savedHere, type Intent, type Lease, type Publication, type Saved } from './history.ts'
import { Handoffs } from './handoff.ts'
import { archive, enqueue, owns, pendingCleanup, transition, type Cleanup, type CloseOwner } from './cleanup.ts'
import { record } from './catalog.ts'
import type { Principal } from './protocol.ts'
import { MainDesk, type Installation } from './main.ts'
import { MainLog, mainRef, type Anchor } from './main-log.ts'
import { seat, type MainAuthority } from './main-roles.ts'
import { CommitDeclined, LayerFS, type Pin, type Volume } from './layerfs.ts'

// WinFsp can return ENOENT when enumerating an empty volume root. An actual
// subdirectory has ordinary empty-folder semantics. Never convert ENOENT to [].
export async function folder(drive: Volume): Promise<string> {
  const root = join(drive.path, 'files')
  const stat = await lstat(root).catch(() => { throw new DiskError('unavailable') })
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new DiskError('unavailable')
  return root
}

export async function checkedFolder(drive: Volume): Promise<string> {
  const path = await folder(drive)
  const outside = (await readdir(drive.path)).filter(name => name !== 'files')
  if (outside.length) throw new DiskError('dirty', { paths: outside.map(name => '/' + name).sort() })
  return path
}

interface Config {
  directory: string
  executable: string
  team: string
  cache?: string
  members: readonly string[]
  admitted?: () => boolean
  track?: (intent: Intent) => Promise<void>
  main?: MainAuthority
  publisher?: Principal
}
// A single node can have several callers bound to the same disk.
const active = new Set<string>()
const terminals = new Map<string, symbol>()
interface Open { piece: string; from?: string; ifVersion?: string | null }
interface Write { at: string; text: string; ifVersion: string | null; message?: string }
interface Save { work: string; message?: string }
interface Look { at?: string; find?: string }

// A fresh read-only mount leaves a launch receipt. Under pressure remember at most one
// small, immutable file index, scoped to this host. A hit can only refuse a dirty close:
// a release always requires the live volume and a new comparison against its real base.
export class CloseCheck {
  #last?: { team: string; work: string; base: string; files: Contents }
  async reject(team: string, work: string, lease: Lease, read: () => Promise<Contents>) {
    const prior = this.#last
    if (prior?.team !== team || prior.work !== work || prior.base !== lease.saved.commit) return
    const paths = differences(prior.files, await read())
    if (paths.length) throw new DiskError('dirty', { paths, last: lease.seen ?? undefined })
    this.#last = undefined
  }
  remember(team: string, work: string, base: string, files: Contents) {
    let bytes = 0
    for (const [name, hash] of files) {
      bytes += Buffer.byteLength(name) + hash.length + 64
      if (bytes > 1024 * 1024) return
    }
    this.#last = { team, work, base, files }
  }
}

export class TeamDisk {
  readonly #team: string
  readonly #root: string
  readonly #cache: boolean
  readonly #members: Set<string>
  readonly #store: LayerFS
  readonly #history: History
  readonly #handoffs: Handoffs
  readonly #seed: Pin
  readonly #admitted?: () => boolean
  readonly #track?: Config['track']
  readonly #authority?: MainAuthority
  readonly #main?: MainLog
  readonly #publisher?: Principal

  private constructor(config: Config, store: LayerFS, seed: Pin) {
    this.#team = config.team
    this.#root = config.directory
    this.#cache = config.cache !== undefined
    this.#members = new Set(config.members)
    this.#store = store
    this.#history = new History(config.directory)
    this.#handoffs = new Handoffs(config.directory, config.team)
    this.#seed = seed
    this.#admitted = config.admitted
    this.#track = config.track
    if (config.main && !this.#cache) {
      this.#authority = config.main
      this.#publisher = config.publisher
      this.#main = new MainLog(config.directory, config.team, seed)
    }
  }

  // A new directory only. The CLI also checks the current user's private NTFS parent.
  static async create(config: Config): Promise<TeamDisk> {
    const { directory, team, executable } = config
    if (!isAbsolute(directory) || !team) invalid()
    const home = join(directory, 'root')
    const input = join(directory, 'seed')
    const store = new LayerFS(executable, home)
    await mkdir(directory)
    await mkdir(home)
    await mkdir(input)
    await mkdir(join(input, 'files'))
    const seed = await store.fork(await store.initialize(input), 'seed')
    const disk = new TeamDisk(config, store, seed)
    await disk.#history.initialize()
    await writeFile(join(directory, 'team.json'), JSON.stringify({ format: 1, team, seed, cache: config.cache }), { flag: 'wx', mode: 0o600, flush: true })
    return disk
  }

  static async connect(config: Config): Promise<TeamDisk> {
    const store = new LayerFS(config.executable, join(config.directory, 'root'))
    const { format, team, seed, cache } = JSON.parse(await readFile(join(config.directory, 'team.json'), 'utf8'))
    if (format !== 1 || cache !== config.cache || team !== config.team || seed?.branch !== 'seed' || !isCommit(seed.commit)) missing()
    return new TeamDisk(config, store, seed)
  }

  #admit(): void {
    if (this.#admitted && !this.#admitted()) missing()
  }

  main(budget: (bytes: number) => Promise<void>, enrolled: (member: string) => boolean) {
    const log = this.#main ?? missing()
    return new MainDesk(log, this.#authority ?? missing(), {
      members: this.#history, budget, enrolled,
      admit: () => this.#admit(),
      read: (pin, run) => this.#read(pin, run),
      commit: (base, install, fill) => this.#submit(mainRef, base.branch === 'seed' ? null : base.commit, base,
        'team main ' + install.accepted.proposal, fill, { install }),
    })
  }

  #receipt(row: Saved) {
    const { member, piece, message, commit: version } = row
    return { member, piece, message, version, at: uri(this.#team, row, version) }
  }

  async #published(self: string, text: string) {
    const ref = address(this.#team, self, text)
    if (!this.#members.has(ref.member)) missing()
    return { ref, saved: await this.#history.at(ref, ref.version) }
  }

  async #read<T>(pin: Pin, use: (root: string) => Promise<T>): Promise<T> {
    const drive = await this.#store.internal(pin, true)
    try { return await use(await folder(drive)) } finally { await this.#store.unmount(drive) }
  }

  async #look(self: string, request: Look) {
    keys(request, ['at', 'find'])
    const { at, find } = request
    if (at === undefined) {
      if (find !== undefined) invalid()
      const rows = await this.#history.list()
      return { kind: 'pieces' as const, pieces: rows.filter(r => this.#members.has(r.member)).map(r => this.#receipt(r)) }
    }
    const { ref, saved } = await this.#published(self, at)
    const result = await this.#read(saved, root => look(root, ref.path, find))
    return { ...this.#receipt(saved), at: uri(this.#team, ref, saved.commit, ref.path), ...result }
  }

  async #source(member: string, request: Open) {
    keys(request, ['piece', 'from', 'ifVersion'])
    const { from, ifVersion } = request
    const ref = { member, piece: pieceName(request.piece) }
    const head = await this.#history.latest(ref)
    const seen = head?.commit ?? null
    if (ifVersion !== undefined && ifVersion !== seen) throw new DiskError('conflict', { last: head?.commit })
    const main = await this.#main?.head()
    let source: Pin = main?.pin ?? head ?? this.#seed
    let baseMain = main?.anchor
    if (from !== undefined) {
      const other = await this.#published(member, from)
      if (other.ref.path) invalid()
      // Opening an old version of my own piece restores into a draft. Only save advances it.
      if (head && (other.ref.member !== member || other.ref.piece !== ref.piece || ifVersion !== seen)) invalid()
      source = other.saved
      baseMain = other.saved.publication?.baseMain
    }
    return { ref, seen, source, baseMain }
  }

  async #open(member: string, request: Open) {
    const { ref, seen, source, baseMain } = await this.#source(member, request)
    const work = nonce()
    const drive = await this.#store.mount(await this.#store.fork(source, 'work-' + work), false)
    try {
      const path = await folder(drive)
      this.#admit()
      await this.#history.remember(work, { ...ref, drive, seen, saved: source, baseMain })
      return { work, path, version: seen, openedFrom: source.commit, ...(baseMain && { baseMain: baseMain.version }) }
    } catch (error) {
      await this.#store.unmount(drive)
      throw error
    }
  }

  async #withDraft<T>(member: string, work: string, fn: (draft: Lease) => Promise<T>): Promise<T> {
    const draft = await this.#history.resume(member, work)
    if (active.has(work) || terminals.has(work)) throw new DiskError('busy')
    active.add(work)
    try {
      if (!this.#cache && await pendingCleanup(this.#root, this.#team, work)) throw new DiskError('busy')
      try { await this.#store.check(draft.drive) } catch {
        const last = await this.#history.latest(draft)
        throw new DiskError('unavailable', { last: last?.commit })
      }
      return await fn(draft)
    } finally { active.delete(work) }
  }

  // Only the private staging branch is committed. Never overwrite the editor's drive.
  async #submit(ref: Piece, expected: string | null, source: Pin, message: string, fill: (path: string, full: boolean) => Promise<Summary>,
    options: { work?: string; opened?: Pin; reserve?: (attempt: string) => Promise<void>; divergent?: Publication['divergent']
      baseMain?: Anchor; install?: Installation } = {}) {
    const { work, opened, reserve, divergent, baseMain, install } = options
    const history = install?.log.history ?? this.#history
    allowText('message', message)
    if (message.includes('\0')) invalid()
    const head = await history.expect(ref, expected)
    // The authority serializes edits per disk. Keep this check ahead of fork, mount and Commit.
    if ((install || this.#track) && (await history.pending()).some(row => row.member === ref.member &&
        (row.piece === ref.piece || row.publication?.divergent?.piece === ref.piece || (work && row.work === work)))) {
      throw new DiskError('unresolved')
    }
    const attempt = nonce()
    const pin = await this.#store.fork(opened ?? head ?? source, 'v-' + attempt)
    const drive = await this.#store.internal(pin, false)
    const intent: Intent = {
      member: ref.member, piece: ref.piece, order: (head?.order ?? 0) + 1, previous: expected,
      branch: pin.branch, base: pin.commit, attempt, message, workspace: drive.workspace, work,
    }
    let submitted = false
    try {
      let commit: string
      try {
        const summary = await fill(await folder(drive), !head?.publication?.index || head.commit !== pin.commit)
        intent.publication = { ...summary, basedOn: pin.commit, ...(divergent && { divergent }),
          ...(baseMain && this.#publisher && { baseMain, publisher: seat(this.#publisher).binding }),
          ...(install && { accepted: install.accepted }) }
        await history.expect(ref, expected)
        this.#admit()
        if (this.#track && !install) {
          await this.#track(intent)
          this.#admit()
        }
        if (reserve) {
          await reserve(attempt)
          this.#admit()
        }
        install?.check()
        await history.begin(intent)
        submitted = true
        commit = await this.#store.commit(drive, attempt, message)
      } finally { await this.#store.unmount(drive) }
      return await this.#settle(intent, commit, history)
    } catch (err) {
      if (!submitted || (err instanceof DiskError && err.code === 'conflict')) throw err
      // A confirmed refusal and a confirmed staging unmount have both reached
      // us. No result can be published for this attempt. Preserve the proposal,
      // the editor and its signed request receipt, freeing only our pending slot.
      // Member saves and handoffs have separate reservation and outbox semantics.
      if (install && err instanceof CommitDeclined) {
        await history.finish(intent).catch(() => { throw new DiskError('unresolved', { attempt }) })
        throw new DiskError(err.code, { attempt })
      }
      throw new DiskError('unresolved', { last: (await history.latest(ref))?.commit, attempt })
    }
  }

  // The winning slot cannot be replaced. Keep a losing, confirmed commit
  // for inspection without retrying it as an unfinished save on every start.
  async #settle(intent: Intent, commit: string, history = this.#history): Promise<Saved> {
    let saved: Saved
    try {
      saved = intent.previous === commit
        ? await history.expect(intent, commit) ?? missing()
        : await history.publish(intent, commit)
    } catch (error) {
      if (error instanceof DiskError && error.code === 'conflict') {
        await history.retain(intent, commit)
        throw new DiskError('conflict', { last: error.last, attempt: intent.attempt })
      }
      throw error
    }
    await history.finish(intent)
    return saved
  }

  async #write(member: string, request: Write) {
    keys(request, ['at', 'text', 'ifVersion', 'message'])
    const ref = address(this.#team, member, request.at)
    if (ref.member !== member) missing()
    if (!ref.path || (request.ifVersion !== null && !isCommit(request.ifVersion))
      || (ref.version !== undefined && ref.version !== request.ifVersion)) invalid()
    const { text } = request
    allowFile(ref.path, text)
    const main = await this.#main?.head()
    const prior = main && await this.#history.expect(ref, request.ifVersion)
    const saved = await this.#submit(ref, request.ifVersion, main?.pin ?? this.#seed, request.message ?? 'write',
      (dir, full) => writeOne(dir, ref.path, text, full),
      { baseMain: prior ? prior.publication?.baseMain : main?.anchor })
    return { ...this.#receipt(saved), at: uri(this.#team, ref, saved.commit, ref.path) }
  }

  async #save(member: string, request: Save) {
    keys(request, ['work', 'message'])
    const { work, message } = request
    return this.#withDraft(member, work, async draft => {
      if (draft.copy) missing()
      // Compare a newly opened main against that exact version. The personal
      // head is still the write precondition, even when a member intentionally
      // reapplies the exact bytes of a rejected draft after reviewing main.
      const opened = draft.saved.commit === draft.baseMain?.version ? draft.saved : undefined
      const saved = await this.#submit(draft, draft.seen, draft.saved, message ?? 'save',
        async (dir, full) => {
          const result = await stageDraft(await checkedFolder(draft.drive), dir, full)
          await checkedFolder(draft.drive)
          await this.#store.check(draft.drive)
          return result
        }, { work, opened, baseMain: draft.baseMain })
      if (saved.commit === draft.seen) await this.#history.unchanged(work, draft, saved)
      return this.#receipt(saved)
    })
  }

  async #close(member: string, request: { work: string }, reserve?: () => Promise<void>, check?: CloseCheck, owner?: CloseOwner) {
    keys(request, ['work'])
    const { work } = request
    return this.#withDraft(member, work, async draft => {
      if (draft.copy) missing()
      if (check) await check.reject(this.#team, work, draft, async () => scan(await checkedFolder(draft.drive)))
      // A source version alone is not evidence of a save from this editor.
      const observed = owner?.running() ? await this.#store.closePosition(draft.drive) : undefined
      const saved = await this.#read(draft.saved, scan)
      const paths = differences(saved, await scan(await checkedFolder(draft.drive)))
      if (paths.length) {
        check?.remember(this.#team, work, draft.saved.commit, saved)
        throw new DiskError('dirty', { paths, last: draft.seen ?? undefined })
      }
      this.#admit()
      if (reserve) { await reserve(); this.#admit() }
      try { await this.#store.unmount(draft.drive, observed?.stamp) }
      catch (error) {
        if (!owner?.running() || !observed || !savedHere(work, draft) ||
          !(error instanceof DiskError && error.code === 'busy')) throw error
        const after = await this.#store.closePosition(draft.drive)
        if (after.stamp !== observed.stamp) throw new DiskError('dirty', { last: draft.saved.commit })
        const heldBy = after.heldBy === 'none' ? 'unknown' : after.heldBy
        this.#admit()
        const cleanup = await enqueue(this.#root, this.#team, work, draft, observed.stamp, heldBy, owner)
        return { closed: false, version: draft.saved.commit, cleanup }
      }
      await this.#history.forget(work)
      return { closed: true, version: draft.seen }
    })
  }

  /** Run under the same host admission as a foreground request. A departing
   * member need not stay online for the host to finish an authorized close. */
  async collect(job: Cleanup) {
    const { team, work, member } = job
    const root = this.#root
    if (this.#cache || team !== this.#team || active.has(work) || terminals.has(work)) return
    const current = await pendingCleanup(root, team, work)
    if (!current || current.requestId !== job.requestId || current.state !== job.state || current.nextAt !== job.nextAt) return
    if (active.has(work) || terminals.has(work)) return
    active.add(work)
    try {
      this.#admit()
      if (current.state === 'closed') return await this.#retire(current)
      if (current.state === 'changed') return await archive(root, current)
      if (current.state !== 'queued' || current.nextAt > Date.now()) return
      const lease = await this.#history.resume(member, work)
      if (!owns(current, lease)) return await archive(root, await transition(root, current, 'changed'))
      let position
      try { position = await this.#store.closePosition(lease.drive) }
      catch {
        // An unavailable observation authorizes no release. Bound the next
        // inspection just as for a held directory, including across restarts.
        this.#admit()
        await transition(root, current, 'queued', 'unknown')
        return
      }
      this.#admit()
      if (position.stamp !== current.stamp) return await archive(root, await transition(root, current, 'changed'))
      const kind = position.heldBy
      // A directory has a real owner. Delayed mapped reads, on the other
      // hand, may need the dispatcher's existing bounded drain.
      if (kind === 'root-directory' || kind === 'directory') {
        await transition(root, current, 'queued', kind)
        return
      }
      const claimed = await transition(root, current, 'closing', kind === 'none' ? current.heldBy : kind)
      try { await this.#store.unmount(lease.drive, claimed.stamp) }
      catch (error) {
        if (error instanceof DiskError && error.code === 'busy') await transition(root, claimed, 'queued')
        else if (error instanceof DiskError && error.code === 'dirty') await archive(root, await transition(root, claimed, 'changed'))
        else await transition(root, claimed, 'unknown')
        return
      }
      // A crash after this write may finish bookkeeping, never a second unmount.
      await this.#retire(await transition(root, claimed, 'closed'))
    } finally { active.delete(work) }
  }

  async #retire(job: Cleanup) {
    const { work, member } = job
    const present = await record(join(this.#root, 'open', work + '.json')).then(() => true, error => {
      if (error.code !== 'ENOENT') throw error
      return false
    })
    if (present) {
      if (!owns(job, await this.#history.resume(member, work))) missing()
      await this.#history.forget(work)
    }
    await archive(this.#root, job)
  }

  /** A closed terminal's immutable work belongs to exactly one current principal. */
  async fromTerminal(actor: Principal, request: { act: 'close' | 'save'; work: string; message?: string }, release?: () => Promise<void>) {
    const { work, act, message } = request
    if (this.#cache || !this.#members.has(actor.handle)) missing()
    const { record, reserve, close } = await this.#handoffs.open(actor, work)
    if (active.has(work)) throw new DiskError('busy')
    active.add(work)
    try {
      const previous = await this.#history.first(record)
      this.#admit()
      if (act === 'close') {
        if (!previous) throw new DiskError('dirty', { paths: record.delta.entries.map(entry => entry.name) })
        if (previous.work !== work) missing()
        if (release) { await release(); this.#admit() }
        await close()
        return { closed: true, version: previous.commit }
      }
      if (previous) missing()
      const source = record.saved
      const saved = await this.#submit(record, null, source, message ?? 'save',
        (path, full) => stagePacket(path, record.delta, full), { work, opened: source, reserve, baseMain: record.baseMain })
      const { at, version, member, piece } = this.#receipt(saved)
      return { at, version, member, piece }
    } finally { active.delete(work) }
  }

  /** Pin one member's actual volume while Bash owns its current directory. No arbitrary path input. */
  async attachTerminal(member: string, work: string) {
    return this.#withDraft(member, work, async draft => {
      if (this.#cache || draft.copy) missing()
      const { drive, saved } = draft
      const piece = pieceName(draft.piece)
      const root = await folder(drive)
      this.#admit()
      const token = Symbol()
      terminals.set(work, token)
      const held = () => terminals.get(work) === token
      const verify = async () => {
        if (!held()) return false
        try {
          const current = await this.#history.resume(member, work)
          if (current.drive.workspace !== drive.workspace || current.drive.path !== drive.path ||
            current.saved.branch !== saved.branch || current.saved.commit !== saved.commit) return false
          await this.#store.check(drive)
          return await folder(drive) === root && held()
        } catch { return false }
      }
      return {
        root, piece, verify,
        capture: async (actor: Principal, allowed: () => boolean, reserve?: (bytes: number) => Promise<void>) => {
          // The opener may have gone offline. Use the current holder's admission.
          if (!held() || !allowed()) missing()
          const first = await scan(await checkedFolder(drive))
          const base = await this.#read(saved, scan)
          const delta = await changes(await checkedFolder(drive), base)
          if (delta.after !== fingerprint(first) || delta.after !== fingerprint(await scan(await checkedFolder(drive)))) {
            throw new DiskError('dirty')
          }
          if (reserve) await reserve(Buffer.byteLength(JSON.stringify(delta)))
          if (!allowed() || !await verify()) missing()
          return this.#handoffs.issue(actor, saved, delta, () => held() && allowed(), draft.baseMain)
        },
        release() { if (held()) terminals.delete(work) },
      }
    })
  }

  // An old open receipt cannot authorize access to a drive letter that was reused.
  async verifyOpen(member: string, work: string, path: string): Promise<void> {
    await this.#withDraft(member, work, async draft => {
      if (await folder(draft.drive) !== path) missing()
    })
  }

  // Node startup only, after the previous writer stopped. Query, never submit the same save again.
  async recover() {
    const outcomes = await this.#recover(this.#history)
    if (this.#main && await lstat(join(this.#main.root, 'pending')).catch(err => {
      if (err.code !== 'ENOENT') throw err
    })) outcomes.push(...await this.#recover(this.#main.history))
    return outcomes
  }

  async #recover(history: History) {
    const outcomes = []
    for (const intent of await history.pending()) {
      const { attempt, member, piece } = intent
      try {
        const pin = { branch: intent.branch, commit: intent.base }
        const commit = await this.#store.result(pin, attempt)
        const staging = await this.#store.releaseStaging(intent.workspace, { branch: intent.branch, commit })
        const saved = await this.#settle(intent, commit, history)
        outcomes.push({ attempt, state: 'saved' as const, staging, ...this.#receipt(saved) })
      } catch (err) {
        const state = err instanceof DiskError && err.code === 'conflict' ? 'conflict' as const : 'unresolved' as const
        outcomes.push({ attempt, state, member, piece, last: (await history.latest(intent))?.commit })
      }
    }
    return outcomes
  }

  // Only the authority has a published history. A checkout retains a pin, not a mounted drive.
  async #checkout(member: string, peer: string, request: Open) {
    const { ref, seen, source, baseMain } = await this.#source(member, request)
    const work = nonce()
    this.#admit()
    await this.#history.issue(work, { ...ref, peer, seen, saved: source, from: request.from, baseMain })
    return { work, version: seen, openedFrom: source.commit, ...(baseMain && { baseMain: baseMain.version }) }
  }

  async #snapshot(member: string, peer: string, work: string) {
    const issued = await this.#history.recall(member, peer, work)
    if (issued.from && !this.#members.has(address(this.#team, member, issued.from).member)) missing()
    this.#admit()
    const data = await this.#read(issued.saved, root => changes(root, empty()))
    this.#admit()
    return data
  }

  async #receive(member: string, peer: string, request: Save, base: string | null, delta: ChangeSet) {
    const { work } = request
    const issued = await this.#history.recall(member, peer, work)
    let source = issued.saved
    if (base !== issued.seen) {
      if (!isCommit(base)) invalid()
      const last = await this.#history.at(issued, base)
      if (last.work !== work) missing()
      source = last
    }
    const head = await this.#history.latest(issued)
    const conflict = (head?.commit ?? null) !== base
    // Never advance a stale piece. A divergent save gets its own host-assigned, member-owned address.
    const ref = { member, piece: conflict ? 'held-' + nonce().slice(0, 15) : issued.piece }
    const saved = await this.#submit(ref, conflict ? null : base, source, request.message ?? 'save',
      (dir, full) => stagePacket(dir, delta, full), { work, opened: source, baseMain: issued.baseMain,
        divergent: conflict && head ? { piece: issued.piece, base, left: head.commit } : undefined })
    return { ...this.#receipt(saved), conflict, ...(conflict ? { last: head?.commit } : {}) }
  }

  authority(member: string, peer: string) {
    if (this.#cache || !this.#members.has(member) || !peer) missing()
    return {
      checkout: (request: Open) => this.#checkout(member, peer, request),
      snapshot: (work: string) => this.#snapshot(member, peer, work),
      receive: (request: Save, base: string | null, delta: ChangeSet) => this.#receive(member, peer, request, base, delta),
      retire: async (work: string, reserve?: () => Promise<void>) => {
        if (reserve) {
          await this.#history.recall(member, peer, work)
          this.#admit()
          await reserve()
        }
        this.#admit()
        await this.#history.retire(member, peer, work)
        return { closed: true }
      },
    }
  }

  // A guest uses a fresh WinFsp volume for the editor. Its local seed is never committed or advertised.
  async importCopy(member: string, piece: string, work: string, files: ChangeSet, remember: (base: Map<string, string>) => Promise<void>) {
    if (!this.#cache || !this.#members.has(member) || !/^[0-9a-f]{32}$/.test(work)) missing()
    pieceName(piece)
    const drive = await this.#store.mount(await this.#store.fork(this.#seed, 'work-' + work), false)
    try {
      const path = await folder(drive)
      const base = await populate(path, files)
      this.#admit()
      await remember(base)
      await this.#history.remember(work, { member, piece, drive, seen: null, saved: this.#seed, copy: true })
      return { path, base }
    } catch (error) {
      await this.#store.unmount(drive)
      throw error
    }
  }

  async withCopy<T>(member: string, work: string, run: (root: string, close: () => Promise<void>) => Promise<T>) {
    if (!this.#cache || !this.#members.has(member)) missing()
    return this.#withDraft(member, work, async draft => {
      if (!draft.copy) missing()
      this.#admit()
      return run(await checkedFolder(draft.drive), async () => {
        this.#admit()
        await this.#store.unmount(draft.drive)
        await this.#history.forget(work)
      })
    })
  }

  // No member identity comes from the action body.
  forMember(member: string) {
    if (this.#cache || !this.#members.has(member)) missing()
    return {
      look: (request: Look = {}) => this.#look(member, request),
      write: (request: Write) => this.#write(member, request),
      open: (request: Open) => this.#open(member, request),
      save: (request: Save) => this.#save(member, request),
      close: (request: { work: string }, reserve?: () => Promise<void>, check?: CloseCheck, owner?: CloseOwner) =>
        this.#close(member, request, reserve, check, owner),
    }
  }
}
