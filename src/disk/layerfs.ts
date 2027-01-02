/** Private Windows adapter. There is deliberately no raw CLI operation on a member's disk. */
import { execFile } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DiskError, invalid, isCommit } from './address.ts'

const execute = promisify(execFile)
const project = 'team/disk'
const commandMs = 60_000
class CommandTimeout extends DiskError {}
export class CommitDeclined extends DiskError {}
// Separate CLI processes can race a Store check on mount with a branch fork.
// Admit one command per home on this host. The drives and edits stay concurrent.
const admissions = new Map<string, Promise<void>>()
export interface Pin { branch: string; commit: string }
export interface Volume extends Pin { workspace: string; path: string; readOnly: boolean }
type Reply = Record<string, unknown>
export type Holder = 'root-directory' | 'directory' | 'file' | 'unknown'
export type ClosePosition = { stamp: string; heldBy: Holder | 'none' }

function expect(ok: unknown): asserts ok {
  if (!ok) throw new DiskError('unresolved')
}

// A temporary volume has no DOS drive letter. Never admit an arbitrary
// device, subpath, junction or user-provided path in its place.
const nativeRoot = /^\\\\\?\\GLOBALROOT\\Device\\Volume\{[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}\}\\$/

export function volume(reply: Reply, pin: Pin, readOnly: boolean, mode: 'drive' | 'internal' | 'recovery' = 'drive'): Volume {
  const { path, workspace } = reply
  expect(reply.project === project && reply.branch === pin.branch && reply.commit === pin.commit)
  expect(reply.read_only === readOnly && reply.outcome === 'mounted')
  expect(typeof workspace === 'string' && /^host:[a-f0-9]{64}$/.test(workspace))
  expect(typeof path === 'string')
  expect((mode !== 'internal' && /^[A-Z]:\\$/.test(path)) || (mode !== 'drive' && nativeRoot.test(path)))
  return { ...pin, workspace, path, readOnly }
}

export class LayerFS {
  readonly #exe: string
  readonly #home: string
  constructor(exe: string, home: string) {
    if (process.platform !== 'win32' || !isAbsolute(exe) || !isAbsolute(home)) invalid()
    this.#exe = exe
    this.#home = resolve(home)
  }

  async #call(...args: string[]): Promise<Reply> {
    const key = this.#home.toLowerCase()
    const before = admissions.get(key)
    let release!: () => void
    const done = new Promise<void>(resolve => { release = resolve })
    admissions.set(key, done)
    try {
      await before
      return await this.#invoke(args)
    } finally {
      if (admissions.get(key) === done) admissions.delete(key)
      release()
    }
  }

  async #invoke(args: string[]): Promise<Reply> {
    const env: NodeJS.ProcessEnv = { LAYERFS_ROOT: this.#home, LAYERFS_CALLER: 'a2a-net' }
    for (const key of ['SystemRoot', 'SystemDrive', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
      'USERPROFILE', 'USERNAME', 'WINDIR', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATH', 'LAYERFS_CONSTRUCTION_WORKERS']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    const started = performance.now()
    let raw: string
    try {
      const result = await execute(this.#exe, [...args, '--detail', '--json'], {
        cwd: this.#home, windowsHide: true, env, encoding: 'utf8', timeout: commandMs,
      })
      raw = result.stdout
    } catch (e) {
      // execFile can report its deadline as a killed child. External signals
      // and truncated replies give no reliable refusal, even with JSON on stderr.
      const failure = e as { killed?: boolean; signal?: string; code?: string | number; stdout?: string; stderr: string }
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new DiskError('unresolved')
      if (failure.code === 'ETIMEDOUT' || (failure.killed && performance.now() - started >= commandMs)) {
        throw new CommandTimeout('unresolved')
      }
      if (failure.killed || failure.signal) throw new DiskError('unresolved')
      let reply: Record<string, unknown> | undefined
      try { reply = JSON.parse(failure.stderr) } catch { /* no reliable answer */ }
      const refusal = reply?.error
      // Only a synchronous refusal from the actual workspace commit is negative
      // evidence. A later commit.get failure says nothing about publication.
      if (args[0] === 'workspace' && args[1] === 'commit' && failure.code === 125 &&
          failure.stdout === '' && reply && typeof reply.message === 'string' && reply.message.length &&
          reply.detail == null && Object.keys(reply).every(k => ['error', 'message', 'fix', 'detail'].includes(k))) {
        if (refusal === 'Capacity') throw new CommitDeclined('quota')
        if (refusal === 'Busy') throw new CommitDeclined('busy')
        // The pinned WinFsp service gives this reply for a known unpublished
        // failure. A generic Unavailable, lost result or changed wording stays pending.
        if (refusal === 'Unavailable' && reply.message === 'WinFsp service declined the requested operation') {
          throw new CommitDeclined('unavailable')
        }
      }
      if (refusal === 'Busy') throw new DiskError('busy')
      if (refusal === 'Conflict' && args[1] === 'unmount' && args[3] === '--if-unchanged') throw new DiskError('dirty')
      if (refusal === 'NotFound') throw new DiskError('not-found')
      throw new DiskError(refusal === 'Unavailable' ? 'unavailable' : 'unresolved')
    }
    let result: Reply
    try { result = JSON.parse(raw) } catch { throw new DiskError('unresolved') }
    expect(result && typeof result === 'object' && !Array.isArray(result))
    return result
  }

  async initialize(seed: string): Promise<Pin> {
    await this.#call('home', 'init')
    const store = await this.#call('store', 'create', 'team')
    expect(store.ok && store.profile === 'normal' && store.engine === 'sqlite' && store.machine === 'native')
    const { commit } = await this.#call('project', 'init', project, seed)
    expect(isCommit(commit))
    return { branch: 'main', commit }
  }

  async fork(from: Pin, branch: string): Promise<Pin> {
    const fork = await this.#call('branch', 'fork', project, branch, from.branch, '--at', from.commit)
    expect(fork.outcome === 'forked' && fork.branch === branch && fork.commit === from.commit)
    return { branch, commit: from.commit }
  }

  async mount(pin: Pin, readOnly: boolean): Promise<Volume> {
    const reply = await this.#call('workspace', 'mount', project, pin.branch, '--host', ...(readOnly ? [] : ['--writable']))
    return volume(reply, pin, readOnly)
  }

  // Internal staging and readback do not need shell drive discovery. A
  // member's working folder keeps its ordinary drive and terminal semantics.
  async internal(pin: Pin, readOnly: boolean): Promise<Volume> {
    const reply = await this.#call('workspace', 'mount', project, pin.branch, '--host', '--volume-only',
      ...(readOnly ? [] : ['--writable']))
    return volume(reply, pin, readOnly, 'internal')
  }

  async check(drive: Volume): Promise<void> {
    const reply = await this.#call('workspace', 'status', drive.workspace)
    const current = volume(reply, drive, drive.readOnly)
    expect(current.workspace === drive.workspace && current.path === drive.path)
  }

  // Bind the proof of clean contents to one dispatcher and overlay revision.
  // The service checks this same position at its exclusive release gate.
  async closePosition(drive: Volume): Promise<ClosePosition> {
    const reply = await this.#call('workspace', 'status', drive.workspace, '--close-check')
    const current = volume(reply, drive, false)
    const { close_stamp: stamp, held_by: heldBy } = reply
    expect(!drive.readOnly && current.workspace === drive.workspace && current.path === drive.path)
    expect(typeof stamp === 'string' && /^[a-f0-9]{168}$/.test(stamp))
    expect(heldBy === 'root-directory' || heldBy === 'directory' || heldBy === 'file' || heldBy === 'unknown' || heldBy === 'none')
    return { stamp, heldBy }
  }

  async commit(drive: Volume, attempt: string, message: string): Promise<string> {
    let saved: Reply
    try {
      saved = await this.#call('workspace', 'commit', drive.workspace, '--attempt', attempt, '--message', 'disk ' + message)
    } catch (error) {
      if (!(error instanceof CommandTimeout)) throw error
      // Only the CLI stopped. Query this attempt once without repeating the
      // mutation. A missing or uncertain answer leaves the intent for recovery.
      expect(drive.branch === 'v-' + attempt)
      const commit = await this.result(drive, attempt)
      expect(commit !== drive.commit)
      return commit
    }
    expect(saved.attempt === attempt && saved.branch === drive.branch && isCommit(saved.commit))
    if (saved.unchanged === true) {
      expect(saved.outcome === 'unchanged' && saved.commit === drive.commit)
    } else {
      expect(saved.outcome === 'committed' && saved.merged === false && saved.parent === drive.commit)
      expect(await this.result(drive, attempt) === saved.commit)
    }
    return saved.commit
  }

  async result(pin: Pin, attempt: string): Promise<string> {
    const record = await this.#call('commit', 'get', project, '--branch', pin.branch, '--attempt', attempt)
    // From a layer, parent is null. From a workspace commit, base still
    // identifies the older layer and parent is the opening commit.
    const parent = record.parent === null ? record.base : record.parent
    expect(record.branch === pin.branch && parent === pin.commit && record.second_parent === null && isCommit(record.commit))
    return record.commit
  }

  // After publisher death only. A lost acknowledgement may leave this one
  // private staging drive alive. Never detach a drive merely by its letter.
  async releaseStaging(workspace: string, pin: Pin): Promise<'unmounted' | 'not-observed'> {
    let reply: Reply
    try { reply = await this.#call('workspace', 'status', workspace) } catch (error) {
      if (error instanceof DiskError && (error.code === 'unavailable' || error.code === 'not-found')) return 'not-observed'
      throw error
    }
    const drive = volume(reply, pin, false, 'recovery')
    expect(drive.workspace === workspace && /^v-[0-9a-f]{32}$/.test(pin.branch))
    await this.unmount(drive)
    return 'unmounted'
  }

  async unmount(drive: Volume, stamp?: string): Promise<void> {
    if (stamp !== undefined) expect(/^[0-9a-f]{168}$/.test(stamp))
    const result = await this.#call('workspace', 'unmount', drive.workspace,
      ...(stamp === undefined ? [] : ['--if-unchanged', stamp]))
    if (stamp !== undefined) expect(result.outcome === 'unmounted')
    expect(result.workspace === drive.workspace && result.unmounted === true)
  }
}
