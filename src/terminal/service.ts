/** One queue per shared terminal. No inbox, chat history, follow-up or model API on this boundary. */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { TerminalLedger, type End, type Entry, type Outcome } from './ledger.ts'
import { addressOf, refused, terminalRefusalNext, teamOf, type Action, type Keys, type Reply, type Start } from './protocol.ts'
import { keysTurn, startRefusal, terminalRefusal, type Caller, type TerminalNow } from './rules.ts'
import { DEFAULT_HAND_IDLE_MS, initialDiskFolder, initialFolder, type Binding, type Policy } from './settings.ts'
import { checkpoint, readScreen } from './screen.ts'
import { ownerFolder, ownerScreenText } from './owner-view.ts'
import { bindWorkspace, notClean, privateGrant, signer, unresolved, type DiskLease, type Grant, type TerminalWorkspaces, type Transfer } from './workspace.ts'

export interface Principal { handle: string; publicKey: string; via?: { home: string; pairId: string } }
export interface Screen {
  text: string; totalLines: number; lineBegin: number; lineEnd: number; truncated: boolean
  programs?: 'observed' | 'none-observed' | 'unknown'
}
/** Only structured cleanup evidence crosses the bridge. Never expose a backend error or input. */
export class TerminalOpenFailure extends Error {
  constructor(readonly cleanup: End) { super('shared terminal cleanup unconfirmed') }
}
export interface BashSession {
  /** Local diagnostic only. The verification script must not test detached children on an unwrapped PTY. */
  readonly nestedPty?: boolean
  online(): boolean
  send(text: string, submit: boolean): Promise<string>
  interrupt(): Promise<void>
  read(offset: number, count: number): Promise<Screen>
  close(): Promise<End>
}
export interface TerminalDeps {
  ledger: string
  provider?(): TerminalWorkspaces | undefined
  attach?(team: string, who: Principal, work: string): Promise<DiskLease>
  stopReceipt?: TerminalWorkspaces['stopReceipt']
  warn?(message: string): void
  /** Host elapsed milliseconds. Independent of the signature, registration, ledger and process clocks. */
  idleClock?: () => number
  policy(team: string): Policy
  /** Re-check the live deposit, seat key and current effective roster, including after waiting in a queue. */
  admits(team: string, caller: Principal): boolean
  present(team: string, handle: string): boolean
  open(team: string, binding: Binding, folder: string, ended: (end: End) => void, allowed: () => boolean): Promise<BashSession>
}
interface Receipt { tag: string; reply: Reply }
interface Live {
  openedAt: number
  folder: string | null
  closing?: boolean
  inspection?: Promise<Screen>
  workspace?: ReturnType<typeof bindWorkspace>
  automaticClose?: boolean
  state: TerminalNow
  binding: Binding
  bash: BashSession
  epoch: number
  last: number
  lastActive: number
  takenAt?: number
  receipts: Map<number, Receipt>
  wait?: string
  initial?: Promise<void>
  initialOutcome?: 'sent' | 'uncertain'
  retry?: NodeJS.Timeout
}
const no = () => refused('not-found')
const notice = '这里没有隔离'
const maxActive = 8
const maxPending = 16
const context = (address: string, t: Live) => ({
  address, notice,
  opener: t.state.opener, hand: t.state.hand, next: t.state.next,
  epoch: t.epoch, nextSeq: t.last + 1, takenAt: t.takenAt, initial: t.initialOutcome, wait: t.wait,
})
/** A closed terminal only retains its tail. Respect the same bottom-relative cursor as DSH. */
function finalPage(screen: Screen | undefined, offset = 0, count = 40): Screen | undefined {
  if (!screen) return
  const lines = screen.text ? screen.text.split('\n') : []
  const end = Math.max(0, lines.length - offset)
  const text = lines.slice(Math.max(0, end - count), end).join('\n')
  return {
    text, totalLines: screen.totalLines, lineBegin: offset,
    lineEnd: offset + (text ? text.split('\n').length : 0),
    truncated: screen.truncated || screen.totalLines > lines.length,
  }
}
const actor = (team: string, handle: string, policy: Policy): Caller =>
  ({ handle, teams: new Set([team]), owner: policy.owner === handle })

export class TerminalService {
  private book?: TerminalLedger
  private readonly live = new Map<string, Live>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly incidents = new Map<string, End>()
  private readonly lastScreens = new Map<string, Screen>()
  private readonly salt = randomBytes(32)
  private pending = 0
  private readonly opening = new Map<string, string>()
  private disposed = false

  constructor(private readonly d: TerminalDeps) {}

  private elapsed(): number {
    return this.d.idleClock?.() ?? performance.now()
  }

  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(key) ?? Promise.resolve()).then(fn)
    const tail = result.then(() => {}, () => {}).finally(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key)
    })
    this.queues.set(key, tail)
    return result
  }

  async request(who: Principal, a: Action): Promise<Reply> {
    const team = a.act === 'start' ? a.team : teamOf(a.address)
    if (this.disposed || !team || !this.d.admits(team, who)) return no()
    if (this.pending >= maxPending) return refused('busy')
    this.pending++
    try {
      const response = await this.enqueue(a.act === 'start' ? `start/${team}` : a.address, async () => {
        if (this.disposed || !this.d.admits(team, who)) return no()
        if (a.act === 'start') return this.start(team, who, a)
        const live = this.live.get(a.address)
        if (live?.initial) await live.initial
        if (!this.d.admits(team, who)) return no()
        if (live && !live.bash.online()) await this.end(a.address, live, { reason: 'host-gone' })
        return this.act(team, who, a)
      })
      return this.d.admits(team, who) ? response : no()
    } catch { return refused('unavailable') }
    finally { this.pending-- }
  }

  private ledger(): TerminalLedger {
    return this.book ??= new TerminalLedger(this.d.ledger)
  }

  /** The member's own transcript stays idle. Hold its runtime from before DSH opens through the last close. */
  hosts(sessionId: string): boolean {
    for (const id of this.opening.values()) if (id === sessionId) return true
    for (const t of this.live.values()) if (t.binding.agent === sessionId) return true
    return false
  }

  // These owner projections never enter request(), touch the hand clock, wake a member or write to its ledger.
  private handStatus(t: Live, policy: Policy) {
    const idleMs = Math.max(0, Math.floor(this.elapsed() - t.lastActive))
    const handIdleMs = policy.handIdleMs ?? DEFAULT_HAND_IDLE_MS
    const idle = idleMs >= handIdleMs
    const handAway = idle || !this.d.present(t.state.team, t.state.hand)
    return { idle, idleMs, handIdleMs, handAway }
  }

  private viewable(address: string, t: Live) {
    if (this.disposed || this.live.get(address) !== t || t.closing || t.state.over || !t.bash.online()) return
    const p = this.d.policy(t.state.team)
    if (!p.on || p.binding?.agent !== t.binding.agent || p.binding.root !== t.binding.root
      || p.binding.disk !== t.binding.disk || (t.workspace && !t.workspace.current())) return
    return p
  }

  ownerTerminals(team?: string) {
    const items = []
    for (const [address, t] of this.live) {
      if (team !== undefined && t.state.team !== team) continue
      const policy = this.viewable(address, t)
      if (!policy) continue
      const { idleMs, handIdleMs, handAway } = this.handStatus(t, policy)
      items.push({ address, team: t.state.team, opener: t.state.opener, hand: t.state.hand,
        openedAt: t.openedAt, folder: t.folder, next: t.state.next ?? null, handAway, idleMs, handIdleMs,
        disk: !!t.workspace, piece: t.workspace?.piece ?? null })
    }
    return items
  }

  async ownerScreen(address: string) {
    const t = this.live.get(address)
    if (!t || !this.viewable(address, t)) return
    const epoch = t.epoch
    // Share only an in-flight snapshot. A slow browser must never queue ahead of typing or a close.
    const pending = t.inspection ??= t.bash.read(0, 40)
    try {
      const page = await pending
      if (!this.viewable(address, t) || epoch !== t.epoch) return
      const idleMs = Math.max(0, Math.floor(this.elapsed() - t.lastActive))
      return { address, hand: t.state.hand, idleMs, ...ownerScreenText(page) }
    } catch (error) {
      if (this.viewable(address, t) && epoch === t.epoch) throw error
    } finally {
      if (t.inspection === pending) delete t.inspection
    }
  }

  private async start(team: string, who: Principal, a: Start): Promise<Reply> {
    const policy = this.d.policy(team)
    const reason = startRefusal(policy, actor(team, who.handle, policy), team)
    if (reason || !policy.binding) return refused(reason ?? 'off')
    // Pin the selected binding by value across the asynchronous lease and DSH calls.
    const binding = { ...policy.binding }
    if (!!binding.disk !== (a.work !== undefined)) return refused('bad-folder')
    const prior = this.ledger().replay(who.handle, a.requestId)
    if (prior) {
      if (prior.act !== 'start' || teamOf(prior.address) !== team) return refused('conflict')
      if (prior.outcome !== 'started') {
        if (this.ledger().ended(prior.address).reason === 'cleanup-unconfirmed') return refused('cleanup-unconfirmed')
        return refused('uncertain')
      }
      const live = this.live.get(prior.address)
      if (live && live.workspace?.work !== a.work) return refused('conflict')
      return this.started(prior.address)
    }
    if (this.live.size + this.opening.size >= maxActive) return refused('busy')
    let folder = binding.root && !binding.disk ? initialFolder(binding.root, a.folder) : undefined
    if (!binding.disk && !folder) return refused('bad-folder')
    if (a.next && !this.d.present(team, a.next)) return no()
    const address = addressOf(team, randomUUID())
    const book = this.ledger()
    let workspace: Live['workspace']
    let id: number | undefined
    const allowed = () => {
      const p = this.d.policy(team)
      return !this.disposed && this.d.admits(team, who) && p.binding?.agent === binding.agent
        && p.binding.root === binding.root && p.binding.disk === binding.disk
        && !startRefusal(p, actor(team, who.handle, p), team)
        && (!workspace || (workspace.current() && initialDiskFolder(workspace.root, a.folder) === folder))
    }
    const ended = (end: End) => {
      void this.enqueue(address, async () => {
        const live = this.live.get(address)
        if (live) await this.end(address, live, end)
      }).catch(() => {})
    }
    let bash: BashSession | undefined
    this.opening.set(address, binding.agent)
    try {
      if (binding.disk) {
        const provider = this.d.provider?.()
        if (!this.d.attach || !a.work || who.via) return no()
        try {
          const lease = await this.d.attach(team, who, a.work)
          workspace = bindWorkspace(lease, who.handle, a.work, () => provider === this.d.provider?.())
        } catch { return no() }
        folder = initialDiskFolder(workspace.root, a.folder)
        if (!folder) return refused('bad-folder')
        if (!await workspace.verify(who) || !allowed()) return refused('unavailable')
      }
      if (!folder) return refused('bad-folder')
      id = book.begin(a.requestId, {
        address, actor: who.handle, act: 'start', epoch: 1, toHand: who.handle,
        bytes: a.text === undefined ? undefined : Buffer.byteLength(a.text),
      })
      bash = await this.d.open(team, binding, folder, ended, allowed)
      if ((workspace && !await workspace.verify(who)) || !allowed() || !bash.online()) throw Error()
      workspace?.bind(address)
      const live: Live = {
        openedAt: Date.now(), folder: ownerFolder(workspace?.root ?? binding.root!, folder, !!workspace),
        state: { team, opener: who.handle, hand: who.handle, next: a.next, over: false, handAway: false },
        epoch: 1, last: 0, lastActive: this.elapsed(), binding, bash, workspace, receipts: new Map(),
      }
      book.finish(id, 'started')
      this.live.set(address, live)
      // Do not wait for a prompt to return an address. Later operations serialize behind this one send.
      if (a.text !== undefined) {
        live.initial = bash.send(a.text, true).then(wait => { live.wait = wait; live.initialOutcome = 'sent' },
          () => { live.initialOutcome = 'uncertain' })
      }
      return this.started(address)
    } catch (error) {
      const cleanup = bash ? await bash.close().catch((): End => ({ reason: 'cleanup-unconfirmed' }))
        : error instanceof TerminalOpenFailure ? error.cleanup : undefined
      this.live.delete(address)
      const uncertain = cleanup?.reason === 'cleanup-unconfirmed' || !!cleanup?.leftovers?.length
      if (uncertain) workspace = undefined // Preserve the pin while a process may still be writing.
      if (id !== undefined) book.finish(id, 'failed')
      if (uncertain) {
        book.end(address, { ...cleanup, reason: 'cleanup-unconfirmed' })
        return { ok: false, code: 'cleanup-unconfirmed', next: binding.disk ? notClean : terminalRefusalNext('cleanup-unconfirmed'),
          leftovers: cleanup?.leftovers }
      }
      return refused('unavailable')
    } finally {
      if (!this.live.has(address)) this.release(workspace)
      this.opening.delete(address)
    }
  }

  private release(workspace: Live['workspace']) {
    try { workspace?.release() }
    catch { this.d.warn?.('a2a: the disk did not confirm release of a terminal workspace.') }
  }

  private started(address: string) {
    const diskNotice = this.live.get(address)?.workspace?.notice
    return { ...this.status(address), ...(diskNotice && { diskNotice }) }
  }

  private status(address: string): Extract<Reply, { ok: true }> {
    const t = this.live.get(address)
    const incident = this.incidents.get(address)
    if (incident) return { ok: true, address, notice, running: false, ...incident }
    return t ? { ok: true, ...context(address, t), running: true }
      : { ok: true, address, notice, running: false, ...this.ledger().ended(address) }
  }

  /** Fingerprints live only for this hand in this process. No raw command or offline guessable digest in the DB. */
  private tag(a: Keys): string {
    return createHmac('sha256', this.salt).update(JSON.stringify([a.text, a.submit ?? true, a.interrupt, a.next])).digest('hex')
  }

  /** A normal read carries no workspace ID. Only an explicit query for one's own closed stop may recover it. */
  private async recovery(team: string, who: Principal, address: string, requestId: string) {
    const book = this.ledger()
    if (!book.signedStop(address, who.handle, requestId, signer(who))) return {}
    const disk = this.d.provider?.()
    const allowed = () => {
      const policy = this.d.policy(team)
      return disk === this.d.provider?.() && !this.disposed && this.d.admits(team, who)
        && policy.binding?.disk && !startRefusal(policy, actor(team, who.handle, policy), team)
    }
    if (!this.d.stopReceipt || !allowed()) return {}
    try {
      const value = await this.d.stopReceipt(team, who, { address, requestId })
      if (!allowed()) return {}
      const grant = privateGrant(value)
      // A consumed or retired work no longer has a grant. Replaying stop must not resurrect it.
      return grant.ok ? { grant } : { grantError: grant.code }
    } catch { return { grantError: 'unresolved' } }
  }

  private async act(team: string, who: Principal, a: Exclude<Action, Start>): Promise<Reply> {
    const { address, act, requestId } = a
    if (!this.d.admits(team, who) || (!this.book && !existsSync(this.d.ledger))) return no()
    const book = this.ledger()
    if (!book.exists(address)) return no()
    const t = this.live.get(address)
    if (act === 'ledger') {
      const page = book.page(a)
      if (t && who.handle === t.state.hand) t.lastActive = this.elapsed()
      return { ...this.status(address), ...page }
    }
    const prior = book.replay(who.handle, requestId)
    if (prior && (prior.address !== address || prior.act !== act)) return refused('conflict')
    const receipt = act === 'read' && a.check ? { receipt: book.receipt(address, who.handle, a.check) } : {}
    if (!t || (act === 'read' && t.state.over)) {
      if (act === 'stop' && prior?.outcome === 'closed') {
        return { ...this.status(address), ...await this.recovery(team, who, address, requestId) }
      }
      if (act !== 'read') return refused('over')
      if (!prior) book.finish(book.begin(requestId, { address, actor: who.handle, act, epoch: 0 }), 'read')
      const screen = await readScreen(this.salt, a, async (offset, count) => finalPage(this.lastScreens.get(address), offset, count))
      const recovered = a.check ? await this.recovery(team, who, address, a.check) : {}
      return { ...this.status(address), screen, ...receipt, ...recovered }
    }
    let transfer: Transfer | undefined
    const check = () => {
      const policy = this.d.policy(team)
      const machine = policy.binding?.agent === t.binding.agent && policy.binding.root === t.binding.root
        && policy.binding.disk === t.binding.disk ? policy : { ...policy, on: false }
      const hand = act === 'take' ? this.handStatus(t, policy) : undefined
      const handAway = hand?.handAway ?? false
      transfer = t.state.next === who.handle ? { via: 'named', nominee: t.state.next }
        : hand?.idle ? { via: 'idle', idleMs: hand.idleMs, requiredMs: hand.handIdleMs } : undefined
      return terminalRefusal(act, machine, actor(team, who.handle, policy), { ...t.state, handAway })
    }
    const entry: Entry = { address, actor: who.handle, act, epoch: t.epoch,
      ...(act === 'type' ? { seq: a.seq, bytes: Buffer.byteLength(a.text ?? '') } : {}) }
    const deny = (outcome: Outcome, code: string = outcome): Reply => {
      if (!prior) book.finish(book.begin(requestId, entry), outcome)
      if (code === 'not-your-turn' && act === 'type' && t.takenAt !== undefined) {
        const hand = t.state.hand, takenAt = t.takenAt
        return { ok: false, code, hand, takenAt,
          next: `${hand} took the keyboard at ${new Date(takenAt).toISOString()}. Read the screen and ledger before taking it back.` }
      }
      return refused(code)
    }
    const refusal = check()
    if (refusal) return deny('denied', refusal)
    if (prior && act === 'take' && prior.outcome === 'taken') return this.status(address)
    if ((act === 'type' || act === 'take') && a.epoch !== t.epoch) return deny('stale-hand')
    if (act === 'type') {
      if (prior && (prior.epoch !== a.epoch || prior.seq !== a.seq)) return refused('conflict')
      const turn = keysTurn(t.last, a.seq)
      if (turn === 'again') {
        const receipt = t.receipts.get(a.seq)
        if (!receipt) return refused('already-applied')
        return receipt.tag === this.tag(a) ? receipt.reply : refused('conflict')
      }
      if (turn === 'gap') return deny('gap')
      if (a.next && !this.d.present(team, a.next)) return deny('denied', 'not-found')
    }
    if (prior && act !== 'read') return refused('conflict')
    if (t.workspace && (act === 'type' || act === 'take')) {
      if (!await t.workspace.verify(who)) return deny('denied', 'unavailable')
      if (this.disposed || !this.d.admits(team, who)) return no()
      const changed = check()
      if (changed) return deny('denied', changed)
      if (!t.bash.online()) return deny('failed', 'unavailable')
      if (act === 'type' && a.next && !this.d.present(team, a.next)) return deny('denied', 'not-found')
    }
    let preview: Screen | undefined
    if (act === 'take') {
      if (who.handle === t.state.hand) {
        t.lastActive = this.elapsed()
        return this.status(address)
      }
      // Read under the same queue as typing. Do not send a probe, interrupt, or replace the PTY.
      try { preview = await t.bash.read(0, 40) } catch { return deny('failed', 'unavailable') }
      if (t.workspace && !await t.workspace.verify(who)) return deny('denied', 'unavailable')
      if (this.disposed || !this.d.admits(team, who)) return no()
      const changed = check()
      if (changed) return deny('denied', changed)
      if (!t.bash.online()) return deny('failed', 'unavailable')
      entry.epoch++
      entry.fromHand = t.state.hand
      entry.toHand = who.handle
    }
    const at = Date.now()
    const id = prior?.id ?? book.begin(requestId, entry, at)
    try {
      switch (act) {
        case 'take':
          book.finish(id, 'taken')
          t.epoch++
          delete t.inspection // A pending snapshot belongs to the old hand.
          t.workspace?.taken(who, t.epoch, transfer)
          t.state = { ...t.state, hand: who.handle, next: undefined, handAway: false }
          t.takenAt = at
          t.lastActive = this.elapsed()
          t.last = 0
          t.receipts.clear()
          return { ...this.status(address), screen: preview && checkpoint(this.salt, address, preview) }
        case 'type': return await this.type(t, id, a)
        case 'read': {
          const screen = await readScreen(this.salt, a, (offset, count) => t.bash.read(offset, count))
          if (!this.d.admits(team, who)) { book.finish(id, 'denied'); return no() }
          book.finish(id, 'read')
          if (!prior && who.handle === t.state.hand) t.lastActive = this.elapsed()
          return { ...this.status(address), screen, ...receipt }
        }
        case 'stop': {
          const { clean, grant } = await this.end(address, t, undefined, { who, id, requestId })
          if (clean) return { ...this.status(address), ...(grant && { grant }) }
          return { ok: false, code: 'cleanup-unconfirmed', next: t.workspace ? notClean : terminalRefusalNext('cleanup-unconfirmed'),
            leftovers: this.incidents.get(address)?.leftovers }
        }
      }
    } catch { book.finish(id, 'failed'); return refused('unavailable') }
  }

  private async type(t: Live, id: number, a: Keys): Promise<Reply> {
    // A send can reach the PTY even if the answer is lost. Consume its number before calling DSH.
    t.last = a.seq
    t.lastActive = this.elapsed()
    let outcome: Outcome = 'uncertain'
    try {
      if (a.interrupt) { await t.bash.interrupt(); t.wait = undefined; outcome = 'interrupted' }
      else { t.wait = await t.bash.send(a.text!, a.submit ?? true); outcome = 'sent' }
      if (a.next) t.state = { ...t.state, next: a.next }
    } catch { /* Never retry a possibly delivered input or put provider errors in the ledger. */ }
    const reply: Reply = outcome === 'uncertain' ? refused(outcome) : { ...this.status(a.address), seq: a.seq, outcome }
    t.receipts.set(a.seq, { tag: this.tag(a), reply })
    if (t.receipts.size > 512) t.receipts.delete(a.seq - 512)
    this.ledger().finish(id, outcome)
    return reply
  }

  private async end(address: string, t: Live, reason?: End, stop?: { who: Principal; id: number; requestId: string })
    : Promise<{ clean: boolean; grant?: Grant }> {
    if (this.live.get(address) !== t) return { clean: true }
    t.closing = true
    if (t.initial) await t.initial
    // A member can help finish a timed-out close, but that does not make them its initiator.
    if (reason) t.automaticClose = true
    const retrying = t.state.over
    const screen = retrying ? undefined : await t.bash.read(0, 40).catch(() => undefined)
    const closed = await t.bash.close().catch((): End => ({ reason: 'cleanup-unconfirmed' }))
    // Three missed monitor samples request cleanup. A verified close supersedes only that
    // signal, never an explicit supervisor failure or survivors. This is still an automatic stop.
    const missedSamples = reason?.reason === 'cleanup-unconfirmed' && reason.exitCode === undefined
      && !reason.leftovers?.length && (closed.reason === 'closed' || closed.reason === 'shell-exit')
    const end: End = closed.leftovers?.length ? { ...closed, reason: 'cleanup-unconfirmed' }
      : closed.reason === 'cleanup-unconfirmed' || missedSamples ? closed : reason ?? closed
    if (end.reason === 'cleanup-unconfirmed') {
      this.incidents.set(address, end)
      if (this.incidents.size > maxActive) this.incidents.delete(this.incidents.keys().next().value!)
      t.state = { ...t.state, over: true }
    } else this.incidents.delete(address)
    // Keep a failed close retryable, but never send more keys to it or request another screen.
    if (end.reason !== 'cleanup-unconfirmed' || !t.bash.online()) {
      clearTimeout(t.retry)
      this.live.delete(address)
    } else if (!this.disposed) {
      // The monitor has stopped. Retry until DSH releases this PTY, one queued close at a time.
      clearTimeout(t.retry)
      t.retry = setTimeout(() => {
        if (!this.disposed) void this.enqueue(address, () => this.end(address, t, reason)).catch(() => {})
      }, 3000).unref()
    }
    if (screen) {
      this.lastScreens.set(address, screen)
      if (this.lastScreens.size > maxActive) this.lastScreens.delete(this.lastScreens.keys().next().value!)
    }
    const clean = end.reason !== 'cleanup-unconfirmed'
    const book = this.ledger()
    try {
      book.end(address, end)
      if (stop) book.finish(stop.id, clean ? 'closed' : 'uncertain')
      const { team, hand } = t.state
      if (!t.workspace || !stop || t.automaticClose || stop.who.handle !== hand ||
        (clean ? end.reason !== 'closed' : retrying)) return { clean }
      // The ledger already says what happened to Bash. A disk failure cannot undo or replay that stop.
      try {
        const grant = await t.workspace.finish({ address, requestId: stop.requestId }, end, stop.who, t.epoch, () => {
          if (this.disposed || !this.d.admits(team, stop.who)) return false
          const p = this.d.policy(team)
          return p.binding?.agent === t.binding.agent && p.binding.disk === true
            && !startRefusal(p, actor(team, hand, p), team)
        }, identity => book.rememberStop(stop.id, identity))
        return { clean, grant }
      } catch {
        this.d.warn?.('a2a: the local workspace did not confirm the terminal handoff. Check the disk before saving.')
        return { clean, grant: unresolved() }
      }
    } finally {
      // An unconfirmed process could still change the files. Keep the very same lease until a clean end.
      if (clean) this.release(t.workspace)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const t of this.live.values()) clearTimeout(t.retry)
    await Promise.all(this.queues.values())
    await Promise.allSettled([...this.live].map(([address, t]) => this.enqueue(address, () => this.end(address, t, { reason: 'host-gone' }))))
    this.lastScreens.clear()
    this.incidents.clear()
    this.book?.close()
  }
}
