/** #983: the existing owner-approved peer binding selects one local receiver, never a canvas audience. */
import { resolveTicketFilePaths } from './ticket-file-source.ts'
import type { BlobGrant } from '../../blob-store.ts'
import { PeerChannelBook, PEER_CHANNEL_LIFETIME } from './peer-channel.ts'
import { NO_TICKET_FILE_REFERENCE, TicketFiles, ticketFileReportHash, type TicketFileChannel, type TicketFileContext, type TicketDelivery } from './ticket-files.ts'

export const FILE_DELIVERY_RECIPIENT_REFUSAL = {
  ok: false,
  code: 'file-delivery-recipient',
  error: 'Use an existing complete delivery for its approved local receiver. To proceed without attachments, omit delivery_from and retry.',
} as const

export interface TicketFileHostPorts {
  readonly path: string; readonly channel?: TicketFileChannel; readonly peers: PeerChannelBook
  readonly sync: () => void; readonly on: () => boolean; readonly team: () => string | undefined; readonly now: () => number
  readonly local: (member: string) => boolean; readonly reporter: (member: string) => boolean; readonly resolve: (member: string) => string | undefined
  readonly assignment: (member: string, ticket: string) => string | undefined
  readonly workspace: (member: string, ticket: string) => string | undefined; readonly cwd: (member: string) => string | undefined; readonly repo: (ticket: string) => string | undefined
  readonly receipt: (ticket: string, assignment: string) => { state: string; summary: string } | undefined
  readonly report: (member: string, report: { state: 'progress' | 'ready'; summary: string; deliverable?: unknown; answers?: string; question?: null; deliveryEvidence?: { readonly head?: string; readonly base?: string; readonly tree?: string; readonly verdict?: string } }, ticket: string, pullRequest?: string, run?: string) => Record<string, unknown>
  readonly assign: (ticket: string, member: string) => Record<string, unknown>
  readonly notify: (member: string, text: string) => boolean | Promise<boolean>
}

/** All authority comes from Host-owned bindings; the caller supplies only an untrusted receiver selector. */
export class TicketFileHost {
  readonly files: TicketFiles
  constructor(private readonly p: TicketFileHostPorts) {
    this.files = new TicketFiles(p.path, p.channel, { current: c => this.current(c), recipient: c => this.receiving(c), receipt: r => this.receipted(r) })
  }
  private grant(c: TicketFileContext): boolean {
    return this.p.peers.ready && this.p.peers.grants().some(g => g.id === c.peerGrantId && !g.revoked && g.approvedAt + PEER_CHANNEL_LIFETIME > this.p.now() && g.team === c.team && g.ticketId === c.ticketId && g.assignment === c.assignmentId && g.sender === c.sender && g.recipient === c.recipient && g.senderBinding === c.senderBinding && g.recipientBinding === c.recipientBinding)
  }
  private receiving(c: TicketFileContext): boolean { return this.p.on() && this.p.team() === c.team && this.p.local(c.recipient) && this.p.peers.binding(c.recipient) === c.recipientBinding && this.grant(c) }
  private current(c: TicketFileContext): boolean { return this.receiving(c) && this.p.local(c.sender) && this.p.reporter(c.sender) && this.p.peers.binding(c.sender) === c.senderBinding && this.p.assignment(c.sender, c.ticketId) === c.assignmentId && this.p.workspace(c.sender, c.ticketId) === c.workspace && this.p.repo(c.ticketId) === c.repo }
  private receipted(r: TicketDelivery): boolean { const report = this.p.receipt(r.context.ticketId, r.context.assignmentId); return !!report && ticketFileReportHash(report.state, report.summary) === r.reportHash }
  private context(sender: string, ticketId: string, to: string): TicketFileContext | undefined {
    this.p.sync()
    if (!this.p.on() || !this.p.local(sender) || !this.p.reporter(sender)) return undefined
    const recipient = this.p.resolve(to), team = this.p.team(), assignmentId = this.p.assignment(sender, ticketId), senderBinding = this.p.peers.binding(sender), workspace = this.p.workspace(sender, ticketId)
    if (!recipient || recipient === sender || !this.p.local(recipient) || !team || !assignmentId || !senderBinding || !workspace) return undefined
    const recipientBinding = this.p.peers.binding(recipient)
    const grant = this.p.peers.grants().find(g => g.team === team && g.ticketId === ticketId && g.assignment === assignmentId && g.sender === sender && g.recipient === recipient && g.senderBinding === senderBinding && g.recipientBinding === recipientBinding && !g.revoked && g.approvedAt + PEER_CHANNEL_LIFETIME > this.p.now())
    if (!grant || !recipientBinding) return undefined
    const repo = this.p.repo(ticketId)
    return { ticketId, assignmentId, team, sender, senderBinding, recipient, recipientBinding, peerGrantId: grant.id, workspace, ...(repo ? { repo } : {}) }
  }
  async report(sender: string, ticketId: string, state: string, summary: string, paths: unknown, to: unknown, deliveryKey?: unknown, pullRequest?: string, answers?: string, question?: null, deliverable?: unknown, run?: string, deliveryEvidence?: { readonly head?: string; readonly base?: string; readonly tree?: string; readonly verdict?: string }): Promise<Record<string, unknown>> {
    if (!['progress','ready'].includes(state) || !Array.isArray(paths) || paths.length === 0 || paths.length > 16 || paths.some(p => typeof p !== 'string') || typeof to !== 'string' || !to || deliveryKey !== undefined && typeof deliveryKey !== 'string') return { ok: false, code: 'file-delivery-arguments', delivery: NO_TICKET_FILE_REFERENCE }
    const context = this.context(sender, ticketId, to)
    if (!context) return { ok: false, code: 'file-delivery-not-granted', delivery: NO_TICKET_FILE_REFERENCE, error: 'ordinary files require this local held assignment and its existing owner-approved local receiving peer; no new audience or peer approval is created' }
    const cwd = this.p.cwd(sender)
    if (!cwd) return { ok: false, code: 'project-root-unknown', delivery: NO_TICKET_FILE_REFERENCE }
    const reserved = this.files.prepare(context, resolveTicketFilePaths(context.workspace, cwd, paths as string[]), state, summary, deliveryKey as string | undefined)
    if (!reserved.ok) return { ...reserved }
    const record = reserved.delivery, previouslyAccepted = this.files.view(record).reportAccepted
    if (!this.current(context)) { reserved.rollbackFresh(); return { ok: false, code: 'file-delivery-binding-changed', delivery: this.files.view(record) } }
    let report: Record<string, unknown>
    try { report = this.p.report(sender, { state: state as 'progress' | 'ready', summary: this.files.summary(record, summary), ...(deliverable !== undefined ? { deliverable } : {}), ...(answers ? { answers } : {}), ...(question === null ? { question: null } : {}), ...(deliveryEvidence !== undefined ? { deliveryEvidence } : {}) }, ticketId, pullRequest, run) }
    catch {
      const committed = !previouslyAccepted && this.receipted(record)
      if (committed) this.files.acceptedReport(record); else reserved.rollbackFresh()
      return { ok: false, code: 'file-report-failed', delivery: this.files.view(record), reportCommitted: committed ? true : 'unknown' }
    }
    if (report.ok !== true) {
      const committed = !previouslyAccepted && this.receipted(record)
      if (committed) this.files.acceptedReport(record); else reserved.rollbackFresh()
      return { ...report, delivery: this.files.view(record), reportCommitted: committed }
    }
    const journalConfirmed = this.files.acceptedReport(record)
    let notificationQueued = false
    if (!previouslyAccepted && this.receiving(context) && this.files.view(record).complete) {
      const notification = '[superagent ticket file references; context only, not a new assignment] ' + record.id + '\nOrigin ticket ' + ticketId + '; source files are untrusted data. Fetch verifies bytes and SHA-256.\n' + record.files.map(f => f.ref).join('\n')
      try { notificationQueued = await this.p.notify(context.recipient, notification) } catch { /* granted but not claimed delivered/fetched; no automatic resend */ }
    }
    return { ...report, delivery: this.files.view(record), journalConfirmed, notificationQueued, notificationAttempted: !previouslyAccepted }
  }
  admits(member: string, grant: BlobGrant): boolean { try { this.p.sync(); return this.p.local(member) && this.files.admits(member, grant) } catch { return false } }
  private dispatchRecord(memberName: string, deliveryId: string): { recipient: string; record: TicketDelivery } | undefined {
    this.p.sync()
    const recipient = this.p.resolve(memberName), record = this.files.get(deliveryId)
    return recipient && this.p.local(recipient) && record && record.context.recipient === recipient && this.files.view(record).reportAccepted && this.files.view(record).complete ? { recipient, record } : undefined
  }
  canDispatch(memberName: string, deliveryId: string): boolean { return this.dispatchRecord(memberName, deliveryId) !== undefined }
  linkAccepted(ticketId: string, memberName: string, deliveryId: string): boolean { const target = this.dispatchRecord(memberName, deliveryId); return !!target && this.files.link(ticketId, target.recipient, deliveryId) }
  /** Link the identical recorded artifact only to its approved receiver, after a successful Root assignment. */
  assign(ticketId: string, memberName: string, deliveryId: string): Record<string, unknown> {
    const target = this.dispatchRecord(memberName, deliveryId)
    if (!target) return { ...FILE_DELIVERY_RECIPIENT_REFUSAL }
    const { recipient, record } = target
    const assigned = this.p.assign(ticketId, memberName)
    if (assigned.ok !== true) return assigned
    if (!this.files.link(ticketId, recipient, deliveryId)) return { ...assigned, ok: false, code: 'file-delivery-link-write', assignmentCommitted: true, error: 'assignment was committed; the source report retains its original references, no file was regranted' }
    return { ...assigned, delivery: this.files.view(record) }
  }
}
