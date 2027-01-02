/**
 * Persisted async-task ledger (`<dsh-home>/a2a/tasks.json`). The receipt
 * contract makes the target answer a fire-and-forget route with a message
 * starting `[A2A receipt] task <task_id> <outcome summary>`, but the caller
 * had no book to reconcile against — pending tasks were unqueryable and a
 * restart forgot them all. The ledger keeps one record per routed task that
 * is still owed a reply, correlates the receipt by its task id, and persists
 * so a node restart does not orphan the reconciliation.
 *
 * Three-tier book (v0.5.29): the owed book holds only unsettled rows —
 * `pending`, or `dead` once a row sits past {@link TASK_STALE_TTL_MS} (swept
 * lazily on every entry point, never timer-driven — this host restarts too
 * often for in-memory timers). Dead rows exit the owed view and disarm the
 * async nudge via {@link TaskLedger.isPending}, yet still settle on a late
 * receipt. Every settled row leaves the owed book for the bounded archive,
 * so resolution history stops being silently evicted by the {@link TASK_CAP}
 * slice (the evidence-loss defect behind the "the ledger keeps growing"
 * illusion: settlements vanished while debts piled up).
 * @module @nelsonlongxiang/dsh-open-a2a-net/task-ledger
 */

import type { TaskAuthorization, SettlementReason } from './task-auth.ts'
import { activeDelegationHolder, parseDelegations, validateCrossHostDelegation, validateLocalDelegation, type CrossHostDelegationInput, type DelegationResult, type LocalDelegationInput, type TaskDelegation } from './task-delegation.ts'
import { existsSync, readFileSync } from 'node:fs'
import { writeTaskLedger } from './task-ledger-persistence.ts'
import { safeObservationCode } from './nudge-observability.ts'
import { parseTaskDelivery, TASK_DELIVERY_CAP, TASK_DELIVERY_RETENTION_MS, type TaskDelivery } from './task-delivery.ts'
import { deliveryCapacitySnapshot, deliveryRetainedByRule, DeliveryCapacityError, type DeliveryCapacitySnapshot } from './task-delivery-capacity.ts'
import { parseReminder, REMINDER_LONG_MS, type ReminderState } from './reconciliation-state.ts'
import { parseReceiptOutbox, receiptBirth, receiptPayloadHash, receiptLaneMatchesBirth, type ReceiptOutboxRecord } from './receipt-outbox.ts'
import { holdsRow, parseReceipt, RECEIPT_DISPOSITIONS, RECEIPT_OUTCOMES, type ReceiptDisposition, type ReceiptOutcomeV2 } from './receipt.ts'
import { classifyConservationBlock, ConservationCounters, type ConservationVerdict } from './ledger-conservation.ts'
import { CALLER_ENDED_PREFIX, TASK_CAP, ARCHIVE_CAP, SUMMARY_CAP, TASK_STALE_TTL_MS, TASK_ACKNOWLEDGED_TTL_MS, TASK_DEAD_KEEP_MS, ARCHIVE_ENDS, ECHO_SUMMARY, ROUTING_FACT_CAP, SETTLEMENT_ID_CAP, SETTLEMENT_REFUSAL_CAP, withSender, withAuth, routingOf, birthFacts, withRouting, relayGrantOf, withSettledBy, parseRefusal, archivedEndedBy, WITHDRAWAL_RESULTS, isWithdrawalResult } from './task-ledger-rows.ts'
import type { TaskRecord, ArchivedRecord, Sender, OutboundBirth, TaskLedgerOptions, ReceiptResolvedInfo, TaskLedgerSnapshot, SettlementRefusalRecord, SettlementJudge, AbandonResult, CancelledResult, ArchiveEnd, DeliveryVoid, VoidActor, ReceiptReturnRow } from './task-ledger-rows.ts'
export * from './task-ledger-rows.ts'


/**
 * Bounded outbound-task ledger with whole-file persistence. Pure of any
 * routing knowledge: callers {@link track} a task when a route leaves it
 * owed a receipt and feed every inbound/relayed message through
 * {@link resolveFromMessage} for correlation.
 */
export class TaskLedger {
  /** Owed-book rows, most recently tracked first; settled rows leave here. */
  private tasks: TaskRecord[] = []
  /** Settled rows, most recently resolved first; bounded by the archive cap. */
  private archived: ArchivedRecord[] = []
  /** #114 S4: refused / would-be-refused settlements, newest first. */
  private refusals: SettlementRefusalRecord[] = []
  /** #114 S4: every refusal ever noted (monotonic; survives the ring's bound). */
  private refusalsTotal = 0
  /** #57 probe: lifetime counts of forwarded (CLI direct-forward) rows, persisted; never cut by the archive cap. */
  private forwardCounts: ForwardCounts = { ...EMPTY_FORWARD_COUNTS }
  /** gh#154: lifetime conservation counters (persisted; never reset by cap trims or restarts) and the durable damage marker — the machinery lives in src/ledger-conservation.ts (R-mod); the ledger's seams delegate. */
  private readonly counters = new ConservationCounters()
  private readonly staleTtlMs: number
  private readonly acknowledgedTtlMs: number
  private receiptReturns: ReceiptReturnRow[] = []
  private readonly archiveCap: number
  /** Injectable clock (option `now`). */
  private readonly now: () => number
  private readonly warn: (message: string) => void
  /** Last successful commit, for rollback when a mutation cannot persist. */
  private committed = ''
  private deliveries: TaskDelivery[] = []
  private deliveryRestoreError = false
  private dispatchReservations:Array<{taskId:string;fingerprint:string;createdAt:number}>=[]
  /** #eb6d20df: the owner's voids of orphan deliveries, the audit record (bounded). */
  private deliveryVoids:DeliveryVoid[]=[]
  /** Reserve the caller's eventual owed slot before an asynchronous local or remote effect. Never replays a request. */
  reserveDispatch(taskId:string,fingerprint:string):void {
    if(this.deliveryRestoreError||this.counters.damaged)throw Error('damaged delivery ledger cannot reserve dispatch')
    if(taskId.length===0||taskId.length>80||!/^[0-9a-f]{64}$/.test(fingerprint))throw Error('invalid dispatch reservation')
    const old=this.dispatchReservations.find(r=>r.taskId===taskId)
    if(old)throw Error(old.fingerprint!==fingerprint?'dispatch reservation identity conflict':'unresolved original dispatch remains reserved; reconcile original task, do not resend')
    if(this.tasks.some(r=>r.taskId===taskId)||this.archived.some(r=>r.taskId===taskId))return
    this.protectReceiptCapacity(taskId)
    const kept=this.dispatchReservations.filter(r=>this.tasks.some(t=>t.taskId===r.taskId)||this.now()-r.createdAt<=TASK_DELIVERY_RETENTION_MS)
    if(kept.length>=TASK_CAP)throw Error('dispatch reservation capacity full')
    this.dispatchReservations=[...kept,{taskId,fingerprint,createdAt:this.now()}];this.trimOwed();this.persist()
  }
  releaseDispatch(taskId:string):void {
    if(!this.dispatchReservations.some(r=>r.taskId===taskId))return
    this.dispatchReservations=this.dispatchReservations.filter(r=>r.taskId!==taskId);this.persist()
  }
  markConsumed(taskId:string, consumed:boolean): void {
    const row=this.tasks.find(r=>r.taskId===taskId);if(!row||row.consumed===true||row.consumed===consumed)return
    row.consumed=consumed;this.persist()
  }
  deliveryFor(taskId: string): TaskDelivery | undefined {
    if(this.deliveryRestoreError)throw Error('task delivery correspondence is corrupt; automatic re-delivery refused')
    const row=this.deliveries.find(r=>r.taskId===taskId);return row?{...row}:undefined
  }
  deliveryByMessage(sessionId:string,messageId:string): TaskDelivery | undefined {
    if(this.deliveryRestoreError)throw Error('task delivery correspondence is corrupt')
    const row=this.deliveries.find(r=>r.sessionId===sessionId&&r.messageId===messageId);return row?{...row}:undefined
  }
  reserveDelivery(record: TaskDelivery): TaskDelivery {
    const parsed=parseTaskDelivery(record);if(!parsed||parsed.terminalRecorded!==undefined)throw Error('invalid task delivery correspondence')
    const old=this.deliveryFor(record.taskId)
    if(old) {
      if(old.sessionId!==record.sessionId||old.fingerprint!==record.fingerprint)throw Error('task delivery identity conflict')
      return old
    }
    if(record.taskExpected===true)this.protectReceiptCapacity(record.taskId)
    // #713: one clock sample and the one retention rule the capacity view uses; a refusal carries that view, and nothing was enqueued.
    const now=this.now(),bound=new Set(this.tasks.map(t=>t.taskId))
    this.deliveries=this.deliveries.filter(row=>deliveryRetainedByRule(row,bound,now))
    if(this.deliveries.length>=TASK_DELIVERY_CAP)throw new DeliveryCapacityError(this.capacityAt(now))
    this.deliveries.push(parsed);this.trimOwed();this.persist();return {...parsed}
  }
  /**
   * #713: how full the retained task-delivery correspondence window is, as a detached numeric view. Read-only: no sweep, no
   * prune, no persist. Damaged or unpersisted state reads `unavailable`, never a healthy empty window.
   */
  deliveryCapacityState(): DeliveryCapacitySnapshot { return this.capacityAt(this.now()) }
  private capacityAt(now:number): DeliveryCapacitySnapshot {
    return deliveryCapacitySnapshot({deliveries:this.deliveries,taskIds:new Set(this.tasks.map(t=>t.taskId)),now,health:{ledgerDamaged:this.counters.damaged!==undefined,deliveryRestoreError:this.deliveryRestoreError,persistenceOK:this.writeFailure===undefined,conserved:this.conservation().conserved}})
  }
  updateDelivery(taskId:string, state:TaskDelivery['state']): void {
    const row=this.deliveries.find(r=>r.taskId===taskId);if(!row)throw Error('unknown task delivery correspondence')
    row.state=state;row.changedAt=this.now()
    if(state==='claimed'){const task=this.tasks.find(r=>r.taskId===taskId);if(task)task.consumed=true}
    this.persist()
  }
  private receiptRecords: ReceiptOutboxRecord[] = []
  private receiptRestoreError = false
  /** Full receipt bytes stay private: model/control row projections expose only the delivery observation. */
  receiptFor(taskId: string): ReceiptOutboxRecord | undefined {
    if(this.receiptRestoreError)throw Error('receipt outbox is corrupt; automatic replay refused')
    const row=this.receiptRecords.find(r=>r.taskId===taskId)
    return row&&this.tasks.some(t=>t.taskId===taskId&&t.status==='pending')?structuredClone(row):undefined
  }
  receipts(): ReceiptOutboxRecord[] {
    if(this.receiptRestoreError)throw Error('receipt outbox is corrupt; automatic replay refused')
    return this.receiptRecords.filter(r=>this.tasks.some(t=>t.taskId===r.taskId&&t.status==='pending')).map(r=>structuredClone(r))
  }
  receiptObservation(taskId:string): {receiptRecovery?:{state:'retained'|'blocked'|'legacy-unknown'|'corrupt';attempts?:number;nextAt?:number;code?:string}} {
    const task=this.tasks.find(t=>t.taskId===taskId)
    if(!task||(task.answeredAt===undefined&&task.receiptDelivery!=='receipt-undelivered'))return {}
    if(this.receiptRestoreError)return {receiptRecovery:{state:'corrupt',code:'RECEIPT_STORAGE_CORRUPT'}}
    const row=this.receiptRecords.find(r=>r.taskId===taskId)
    return {receiptRecovery:row?{state:row.phase==='blocked'?'blocked':'retained',attempts:row.attempts,nextAt:row.nextAt,...(row.code?{code:row.code}:{})}:{state:'legacy-unknown',code:'RECEIPT_PAYLOAD_MISSING'}}
  }
  /** The exact answering session reserves the terminal receipt and answer marker in one atomic ledger commit. */
  prepareReceipt(input: ReceiptOutboxRecord): ReceiptOutboxRecord {
    if(this.receiptRestoreError||this.deliveryRestoreError||this.counters.damaged)throw Error('damaged ledger cannot authorize receipt replay')
    const record=parseReceiptOutbox(input),row=this.tasks.find(r=>r.taskId===input.taskId)
    if(!record||!row||row.status!=='pending'||row.receiptExpected===false||!(row.direction==='inbound'||row.peer==='local')||receiptBirth(row,this.deliveryFor(row.taskId)?.callerKey)!==record.birth||record.sourceKey!==this.deliveryFor(row.taskId)?.callerKey)throw Error('receipt does not match pending task birth')
    if(!receiptLaneMatchesBirth(record,row))throw Error('receipt lane differs from original authenticated birth')
    const active=activeDelegationHolder(row)
    if(active.holder!==record.authorTeam||(active.sessionId!==undefined&&active.sessionId!==record.authorId))throw Error('receipt author is not the current task holder')
    const target=row.auth?.receipt_target??row.sender?.id??(row.peer.startsWith('local:')?row.peer.slice(6):undefined)
    if(!target||target!==record.target||(record.contextId??'')!==(row.contextId??''))throw Error('receipt return target or conversation differs from original task')
    const old=this.receiptFor(record.taskId)
    if(old) {
      if(old.target!==record.target||old.text!==record.text||old.authorId!==record.authorId||old.caller!==record.caller||old.payer!==record.payer||old.localKey!==record.localKey||old.contextId!==record.contextId||old.birth!==record.birth||JSON.stringify(old.lane)!==JSON.stringify(record.lane))throw Error('the original terminal receipt is already reserved')
      return old
    }
    if(row.answeredAt!==undefined||row.receiptDelivery==='receipt-undelivered')throw Error('legacy answered task has no retained receipt; do not reconstruct it')
    if(this.receiptRecords.filter(r=>this.tasks.some(t=>t.taskId===r.taskId)).length>=TASK_CAP)throw Error('receipt outbox capacity reached')
    this.receiptRecords=this.receiptRecords.filter(r=>this.tasks.some(t=>t.taskId===r.taskId))
    this.receiptRecords.push(record)
    row.answeredAt??=this.now();row.receiptDelivery='receipt-undelivered'
    this.persist()
    return structuredClone(record)
  }
  updateReceipt(taskId:string,transportId:string,patch:Pick<ReceiptOutboxRecord,'phase'|'attempts'|'nextAt'|'code'|'notifiedAt'>|Partial<Pick<ReceiptOutboxRecord,'phase'|'attempts'|'nextAt'|'code'|'notifiedAt'>>):ReceiptOutboxRecord {
    const old=this.receiptFor(taskId)
    if(!old||old.transportId!==transportId)throw Error('receipt outbox changed')
    const next=parseReceiptOutbox({...old,...patch})
    if(!next)throw Error('invalid receipt delivery update')
    this.receiptRecords=this.receiptRecords.map(r=>r.taskId===taskId?next:r);this.persist();return structuredClone(next)
  }
  bindReceiptLane(taskId:string,transportId:string,lane:ReceiptOutboxRecord['lane']):void {
    const prior=this.receiptFor(taskId)
    if(!prior||prior.transportId!==transportId||prior.lane.kind!=='unresolved'||prior.attempts!==0||prior.phase!=='ready'||lane.kind==='unresolved')throw Error('receipt lane is already frozen')
    const binding={...prior,lane};const next=parseReceiptOutbox({...binding,payloadHash:receiptPayloadHash(binding)}),row=this.tasks.find(r=>r.taskId===taskId);if(!next||!row||!receiptLaneMatchesBirth(next,row))throw Error('invalid receipt return lane')
    this.receiptRecords=this.receiptRecords.map(r=>r.taskId===taskId?next:r);this.persist()
  }
  private reminderRecoveryPending = false
  private reminders: Record<string, ReminderState> = Object.create(null)
  private reminderSessions: Record<string, number> = Object.create(null)
  reminderSessionAt(id: string): number | undefined { return Object.hasOwn(this.reminderSessions,id) ? this.reminderSessions[id] : undefined }
  reminderState(taskId: string): ReminderState | undefined { const r=Object.hasOwn(this.reminders,taskId) ? this.reminders[taskId] : undefined; return r ? {...r} : undefined }
  /** Atomic observation update; no task status, answer, or conservation mutation. */
  saveReminders(updates: readonly {taskId:string; state:ReminderState|undefined}[], session?: {id:string; at:number|undefined}): void {
    // Validate all input before touching either observation table.
    if(session&&(session.id.length<1||session.id.length>256||(session.at!==undefined&&(!Number.isSafeInteger(session.at)||session.at<0))))throw Error('invalid reminder session throttle')
    for(const update of updates)if(update.state&&!parseReminder(update.state))throw Error('invalid reminder state')
    this.reminders=Object.assign(Object.create(null),Object.fromEntries(Object.entries(this.reminders).filter(([id])=>this.tasks.some(row=>row.taskId===id&&row.status==='pending'))))
    if(session) {
      if(session.at===undefined)delete this.reminderSessions[session.id]
      else if(session.id.length<=256&&Number.isSafeInteger(session.at)&&session.at>=0)this.reminderSessions[session.id]=session.at
      else throw Error('invalid reminder session throttle')
      this.reminderSessions=Object.fromEntries(Object.entries(this.reminderSessions).sort((a,b)=>b[1]-a[1]).slice(0,TASK_CAP))
    }
    for(const update of updates) {
      const row=this.tasks.find(r=>r.taskId===update.taskId&&r.status==='pending')
      if(!row)continue
      if(update.state) { const parsed=parseReminder(update.state); if(!parsed)throw Error('invalid reminder state'); this.reminders[update.taskId]=parsed }
      else delete this.reminders[update.taskId]
    }
    this.persist()
  }
  private admittedFailure: {at:number;code:string}|undefined
  private admittedFailures=0
  noteAdmittedBookkeepingFailure(error:unknown):void {this.admittedFailures++;this.admittedFailure={at:this.now(),code:safeObservationCode(error,'LEDGER_WRITE_FAILED')}}
  orphanDelivery(taskId:string):boolean {
    const row=this.deliveryFor(taskId)
    return row?.taskExpected===true&&(row.state==='enqueued'||row.state==='claimed')&&!this.tasks.some(r=>r.taskId===taskId)&&!this.archived.some(r=>r.taskId===taskId)
  }
  deliveryBookkeepingState():{orphaned:number;failures:number;lastError?:{at:number;code:string}} {
    return {orphaned:this.deliveries.filter(r=>r.taskExpected===true&&(r.state==='enqueued'||r.state==='claimed')&&!this.tasks.some(t=>t.taskId===r.taskId)&&!this.archived.some(t=>t.taskId===r.taskId)).length,failures:this.admittedFailures,...(this.admittedFailure?{lastError:{...this.admittedFailure}}:{})}
  }
  private writeFailure: { at: number; code: string } | undefined
  /** Diagnostic-only; never implies that a failed mutation committed. No paths or payloads exposed. */
  persistenceState(): { ok: boolean; lastError?: { at: number; code: string } } {
    return this.writeFailure ? { ok: false, lastError: { ...this.writeFailure } } : { ok: true }
  }

  /**
   * @param path - persistence file (`<dsh-home>/a2a/tasks.json`); empty = no persistence.
   * @param options - TTL/capacity overrides; defaults come from the exported constants.
   */
  constructor(private readonly path: string, options?: TaskLedgerOptions) {
    this.staleTtlMs = options?.staleTtlMs ?? TASK_STALE_TTL_MS
    this.acknowledgedTtlMs = options?.acknowledgedTtlMs ?? TASK_ACKNOWLEDGED_TTL_MS
    this.archiveCap = options?.archiveCap ?? ARCHIVE_CAP
    this.now = options?.now ?? (() => Date.now())
    this.warn = options?.warn ?? console.warn
    this.restore()
    this.committed = JSON.stringify(this.snapshot())
    if(this.reminderRecoveryPending) {
      // Save the recovery deadline once: repeated restarts must not postpone it forever.
      try { this.persist() } catch { /* diagnostics/last committed debt survive; no send on failure */ }
    }
  }

  /**
   * Every unsettled task (pending + dead-lettered), most recently tracked first.
   * Sweeping runs first, so an overdue pending row reports as dead here.
   * @returns the owed-book records.
   */
  list(): readonly TaskRecord[] {
    try { this.sweep(this.now()); this.clearLongDead(this.now()) } catch {
      // What broke off already restored the last commit and recorded the write error. Read faces stay available.
    }
    return [...this.tasks]
  }

  /**
   * Pure read-only view of unsettled tasks (pending + dead-lettered), most recently tracked first.
   * Unlike {@link list}, never mutates in-memory rows or writes to disk: overdue pending rows are
   * projected as dead in the returned copies using the exact same TTL rules as {@link sweep}.
   * @returns read-only copies of the owed-book records.
   */
  peek(): readonly TaskRecord[] {
    const now = this.now()
    return this.tasks.map(entry => {
      if (entry.status === 'pending' && this.isOverdue(entry, now)) {
        return {
          ...entry,
          status: 'dead' as const,
          deadAt: this.overdueAt(entry),
          reason: entry.receiptExpected === false ? 'fire-forget' : 'unconsumed',
        }
      }
      return { ...entry }
    })
  }

  /** #275: old forwarded canvas debts cannot be safely upgraded by inventing receiver authority. */
  settlementEnforceBlockers(): string[] {
    return this.list().filter(row => row.direction === 'outbound' && row.forwarded === true && row.receiptExpected !== false && row.team.includes('/canvas/') && (row.deliveredTo === row.team || (row.deliveredTo === undefined && (row.receiverMembers === undefined || row.receiverMembers.length === 0)))).map(row => row.taskId)
  }

  /**
   * The settled archive, most recently resolved first. Rows land here the
   * moment their receipt correlates and stay until the archive cap evicts
   * the oldest — receipts keep correlating against them, so a repeat or a
   * delayed duplicate refreshes instead of resolving nothing.
   * @returns the archived records.
   */

  archive(): readonly ArchivedRecord[] {
    return [...this.archived]
  }

  /** An undelivered full result cannot be discarded to admit unrelated work. */
  private pendingDeliveryBirths():Set<string> {
    const local=this.deliveries.filter(d=>d.taskExpected===true&&!['cancelled','failed'].includes(d.state)&&this.now()-d.createdAt<=TASK_DELIVERY_RETENTION_MS).map(d=>d.taskId)
    const outgoing=this.dispatchReservations.filter(d=>this.now()-d.createdAt<=TASK_DELIVERY_RETENTION_MS).map(d=>d.taskId)
    return new Set([...local,...outgoing].filter(id=>!this.tasks.some(t=>t.taskId===id)&&!this.archived.some(t=>t.taskId===id)))
  }
  receiptCapacityAvailable(taskId?:string):boolean {
    const reserved=this.pendingDeliveryBirths()
    if(taskId!==undefined&&reserved.has(taskId))return true
    return this.tasks.filter(t=>this.receiptRecords.some(r=>r.taskId===t.taskId)).length+reserved.size<TASK_CAP
  }
  /**
   * #eb6d20df: the receipt-protected gate on its own, apart from deliveryCapacity (512): owed receipts plus retained
   * deliveries and reservations must stay under TASK_CAP. What holds each slot is listed (ids, target session, state,
   * times; never content), oldest first, at most `limit` rows; a delivery with no ledger row is marked orphaned.
   */
  receiptCapacityState(limit=200):{cap:number;owed:number;retained:number;available:boolean;holders:Array<{taskId:string;kind:'owed'|'delivery'|'dispatch';sessionId?:string;state?:string;createdAt:number;releasesAt?:number;orphaned?:true}>;truncated:number;voids:DeliveryVoid[]} {
    const now=this.now(),reserved=this.pendingDeliveryBirths()
    const owedRows=this.tasks.filter(t=>this.receiptRecords.some(r=>r.taskId===t.taskId))
    const holders:Array<{taskId:string;kind:'owed'|'delivery'|'dispatch';sessionId?:string;state?:string;createdAt:number;releasesAt?:number;orphaned?:true}>=[
      ...owedRows.map(t=>({taskId:t.taskId,kind:'owed' as const,createdAt:t.startedAt})),
      ...this.deliveries.filter(d=>reserved.has(d.taskId)&&d.taskExpected===true&&!['cancelled','failed'].includes(d.state)&&now-d.createdAt<=TASK_DELIVERY_RETENTION_MS).map(d=>({taskId:d.taskId,kind:'delivery' as const,sessionId:d.sessionId,state:d.state,createdAt:d.createdAt,releasesAt:d.createdAt+TASK_DELIVERY_RETENTION_MS,...(d.state==='enqueued'||d.state==='claimed'?{orphaned:true as const}:{})})),
      ...this.dispatchReservations.filter(d=>reserved.has(d.taskId)&&now-d.createdAt<=TASK_DELIVERY_RETENTION_MS).map(d=>({taskId:d.taskId,kind:'dispatch' as const,createdAt:d.createdAt,releasesAt:d.createdAt+TASK_DELIVERY_RETENTION_MS})),
    ].sort((a,b)=>a.createdAt-b.createdAt)
    return {cap:TASK_CAP,owed:owedRows.length,retained:reserved.size,available:owedRows.length+reserved.size<TASK_CAP,holders:holders.slice(0,limit),truncated:Math.max(0,holders.length-limit),voids:this.deliveryVoids.slice(-20).map(v=>({...v}))}
  }
  /**
   * #eb6d20df root cause: the archive keeps ARCHIVE_CAP settled rows while a task delivery is kept 24 h. A settled task
   * pushed out of the archive is not an undelivered result, so its delivery stops counting as a task birth (the mapping
   * itself stays, for de-duplication and withdrawal). Before this, 128 settled tasks in a day refused all new work.
   */
  private releaseSettledDeliveries(taskIds:ReadonlySet<string>):void {
    if(taskIds.size===0)return
    this.deliveries=this.deliveries.map(d=>{if(d.taskExpected!==true||!taskIds.has(d.taskId))return d;const {taskExpected:_settled,...rest}=d;return rest})
  }
  /**
   * #eb6d20df: the owner voids orphan task deliveries (a mapping claimed or enqueued with no ledger or
   * archive row). Only ids that are orphans now are voided (state failed, so they stop holding the receipt-protected
   * gate); anything else is refused and left as it is. Each void is kept as an audit record.
   */
  voidOrphanDeliveries(taskIds:readonly string[],reason:string,actor:VoidActor):{voided:string[];refused:Array<{taskId:string;why:string}>} {
    const voided:string[]=[],refused:Array<{taskId:string;why:string}>=[]
    const at=this.now()
    for(const taskId of new Set(taskIds)){
      const row=this.deliveryFor(taskId)
      if(row===undefined){refused.push({taskId,why:'no such delivery'});continue}
      if(!this.orphanDelivery(taskId)){refused.push({taskId,why:'not an orphan (it has a ledger or archive row, or is not a claimed/enqueued task delivery)'});continue}
      this.deliveries=this.deliveries.map(d=>d.taskId===taskId?{...d,state:'failed',changedAt:at}:d)
      this.deliveryVoids=[...this.deliveryVoids,{taskId,sessionId:row.sessionId,at,reason,...actor}].slice(-200)
      voided.push(taskId)
    }
    if(voided.length>0)this.persist()
    return {voided,refused}
  }
  /** #eb6d20df: a refusal that names this gate and its numbers, so nobody reads deliveryCapacity for it. */
  receiptCapacityRefusal(tail:string):string {
    const s=this.receiptCapacityState(0)
    return `receipt-protected capacity is full (owed receipts ${s.owed} + retained deliveries ${s.retained} >= TASK_CAP ${s.cap}; this is not deliveryCapacity, see receiptCapacity on the state route); ${tail}`
  }
  private protectReceiptCapacity(taskId?:string):void {
    if(!this.receiptCapacityAvailable(taskId))throw Error(this.receiptCapacityRefusal('no new work admitted'))
  }
  /**
   * Remember one outbound task owed a receipt, most-recent first, bounded by
   * {@link TASK_CAP} over the owed book only (settled rows live in the
   * archive, never silently evicted). A task id is caller-born and
   * single-use: a known id in either tier keeps its first record verbatim.
   * @param taskId - the correlation key the receipt echoes.
   * @param team - the team the route addressed.
   * @param peer - the candidate that accepted the delivery ('local' or URL).
   * @param contextId - the delivery's conversation id, kept for follow-up routes (empty omits it).
   */
  /**
   * Fix ② (ghost-debt stop): register one delivered async dispatch whose
   * callback address could not be resolved — the row stays VISIBLE (the
   * ledger is honest) but carries receiptExpected:false, so neither the
   * owed book nor the settleable bucket ever counts it. Reconciliation is
   * via context_id follow-ups (the dispatch reply already says so).
   * Idempotent by task id like {@link track}.
   */
  trackReceiptless(taskId: string, team: string, peer: string, contextId?: string, brief?: string, sender?: Sender, birth?: OutboundBirth): void {
    if (taskId === '') return
    this.sweep(this.now())
    if (this.tasks.some(entry => entry.taskId === taskId)) return
    if (this.archived.some(entry => entry.taskId === taskId)) return
    if (this.deliveries.some(row => row.taskId === taskId && row.terminalRecorded === true)) return
    this.protectReceiptCapacity(taskId)
    this.counters.trackedTotal += 1
    this.tasks = [{
      taskId,
      team,
      peer,
      startedAt: this.now(),
      direction: 'outbound' as const,
      receiptExpected: false,
      ...(contextId !== undefined && contextId !== '' ? { contextId } : {}),
      ...(brief !== undefined && brief !== '' ? { brief } : {}),
      ...(sender !== undefined ? { sender } : {}),
      ...birthFacts(peer, birth, team, sender, this.now(), this.warn),
      status: 'pending' as const,
    }, ...this.tasks]
    if (this.noteForwardBirth(birth)) this.forwardCounts = { ...this.forwardCounts, dispatched: this.forwardCounts.dispatched + 1 }
    this.trimOwed()
    this.persist()
  }

  private noteForwardBirth(birth?: OutboundBirth): boolean {
    return birth?.forwarded === true
  }

  track(taskId: string, team: string, peer: string, contextId?: string, brief?: string, sender?: Sender, birth?: OutboundBirth): void {
    if (taskId === '') return
    this.sweep(this.now())
    if (this.tasks.some(entry => entry.taskId === taskId)) return
    if (this.archived.some(entry => entry.taskId === taskId)) return
    if (this.deliveries.some(row => row.taskId === taskId && row.terminalRecorded === true)) return
    this.protectReceiptCapacity(taskId)
    this.counters.trackedTotal += 1
    this.tasks = [{
      taskId,
      team,
      peer,
      startedAt: this.now(),
      direction: 'outbound' as const,
      ...(contextId !== undefined && contextId !== '' ? { contextId } : {}),
      ...(brief !== undefined && brief !== '' ? { brief } : {}),
      ...(sender !== undefined ? { sender } : {}),
      ...birthFacts(peer, birth, team, sender, this.now(), this.warn),
      status: 'pending' as const,
    }, ...this.tasks]
    if (this.noteForwardBirth(birth)) this.forwardCounts = { ...this.forwardCounts, dispatched: this.forwardCounts.dispatched + 1 }
    this.trimOwed()
    this.persist()
  }

  /**
   * F2' (receipt-settlement): remember one INBOUND delivery owed a receipt —
   * this node is the settlement debtor here: the caller waits for a receipt
   * only this target can produce. Before this row type existed, inbound
   * deliveries were born ledger-less, so the async nudge's isPending gate
   * no-op'd for exactly the deliveries that stall (08-30 evidence: zero
   * ledger records for latched activations). Idempotent by task id like
   * {@link track}.
   * @param taskId - the correlation key the caller's task was born with.
   * @param team - the team the delivery addressed (this node's).
   * @param from - the caller's receipt target (label or callback address).
   * @param contextId - the delivery's conversation id, kept for follow-up routes (empty omits it).
   */
  trackInbound(taskId: string, team: string, from: string, contextId?: string, receiptExpected?: boolean, brief?: string, auth?: TaskAuthorization, deliveredTo?: string, receiverSessionId?: string, consumed?: boolean, delegations?: readonly TaskDelegation[], relayGrantId?: string): void {
    if (taskId === '') return
    this.sweep(this.now())
    if (this.tasks.some(entry => entry.taskId === taskId)) return
    if (this.archived.some(entry => entry.taskId === taskId)) return
    if (this.deliveries.some(row => row.taskId === taskId && row.terminalRecorded === true)) return
    this.protectReceiptCapacity(taskId)
    this.counters.trackedTotal += 1
    const boundedDeliveredTo = deliveredTo !== undefined && deliveredTo !== '' ? deliveredTo.slice(0, ROUTING_FACT_CAP) : undefined
    const parsedDelegations = delegations !== undefined ? parseDelegations(delegations, boundedDeliveredTo, team, this.warn) : undefined
    this.tasks = [{
      taskId,
      team,
      peer: `local:${from}`,
      startedAt: this.now(),
      direction: 'inbound' as const,
      ...(typeof consumed==='boolean'?{consumed}:{}),
      ...(receiverSessionId ? { receiverSessionId } : {}),
      ...(receiptExpected === false ? { receiptExpected: false } : {}),
      ...(contextId !== undefined && contextId !== '' ? { contextId } : {}),
      ...(brief !== undefined && brief !== '' ? { brief } : {}),
      // #114 S2: frozen at birth; a replayed id never reaches here (first record wins above).
      ...(auth !== undefined ? { auth } : {}),
      ...(boundedDeliveredTo !== undefined ? { deliveredTo: boundedDeliveredTo } : {}),
      ...(parsedDelegations !== undefined ? { delegations: parsedDelegations } : {}),
      // #1477 3b-3b-ii-d: taken through a relay; its final result goes back under the same grant.
      ...relayGrantOf(relayGrantId),
      status: 'pending' as const,
    }, ...this.tasks]
    this.trimOwed()
    this.persist()
  }

  /**
   * superagent p1-mailbox-owes (S33, D-5): the mailbox cap pushed out a row its deposit owed a receipt for. The pending
   * row the per-target cap counts for that deposit (its inbound row from a remote caller, or a same-host caller's local
   * row) goes to the archive as evicted (summary `mailbox-evicted`): the slot is freed and it counts with the other
   * evictions. A remote caller's own debt stays on its host for its idle reminders to chase.
   * @returns whether a pending inbound row of `team` was archived.
   */
  evictInbound(taskId: string, team: string): boolean {
    if (taskId === ''||this.receiptRecords.some(r=>r.taskId===taskId)) return false
    this.sweep(this.now())
    const row = this.tasks.find(entry => entry.taskId === taskId)
    if (row === undefined || !(row.direction === 'inbound' || row.peer === 'local') || row.status !== 'pending' || activeDelegationHolder(row).holder !== team) return false
    this.evict(row, { resolvedAt: this.now(), summary: 'mailbox-evicted' })
    this.persist()
    return true
  }

  /** Record an answer only from the current local holder of this row; never settle or change counters. */
  markAnswered(taskId: string, target: string): boolean {
    const row = this.tasks.find(entry => entry.taskId === taskId)
    if (row === undefined || !(row.direction === 'inbound' || row.peer === 'local') || activeDelegationHolder(row).holder !== target || row.answeredAt !== undefined) return false
    row.answeredAt = this.now()
    row.receiptDelivery='receipt-undelivered'
    this.persist()
    return true
  }

  /**
   * #125 P2a: Explicitly hand off a pending local/inbound canvas task from its current active holder
   * to a current member of the same canvas team. Appends one immutable hop to `row.delegations` and
   * persists atomically; refuses with an explicit code without mutating on any violation.
   */
  delegateTask(taskId: string, input: LocalDelegationInput, canvasMembers: readonly string[]): DelegationResult {
    this.sweep(this.now())
    const row = this.tasks.find(entry => entry.taskId === taskId)
    if (row !== undefined && this.receiptRecords.some(r => r.taskId === taskId)) {
      return { ok: false, code: 'already-answered', error: 'task already has a reserved terminal receipt and cannot be handed off' }
    }
    const verdict = validateLocalDelegation(row, input, canvasMembers, this.now())
    if (!verdict.ok || row === undefined) return verdict
    row.delegations = verdict.delegations
    this.persist()
    return verdict
  }

  /**
   * #125 P2b: Explicitly hand off a pending local/inbound canvas task from its current active holder
   * on this host to a current remote member of the same canvas team, pinning the verified receiving
   * host's public key (`toPeerKey`) and process label (`toPeerHost`).
   */
  delegateTaskCrossHost(taskId: string, input: CrossHostDelegationInput, canvasMembers: readonly string[]): DelegationResult {
    this.sweep(this.now())
    const row = this.tasks.find(entry => entry.taskId === taskId)
    if (row !== undefined && this.receiptRecords.some(r => r.taskId === taskId)) {
      return { ok: false, code: 'already-answered', error: 'task already has a reserved terminal receipt and cannot be handed off' }
    }
    const verdict = validateCrossHostDelegation(row, input, canvasMembers, this.now())
    if (!verdict.ok || row === undefined) return verdict
    row.delegations = verdict.delegations
    this.persist()
    return verdict
  }

  /**
   * Revert the most recent delegation hop when the subsequent local or cross-host delivery fails
   * synchronously (never called when delivery acceptance is unknown).
   */
  rollbackDelegation(taskId: string, expectedLength: number): boolean {
    const row = this.tasks.find(entry => entry.taskId === taskId)
    if (row === undefined || row.delegations === undefined || row.delegations.length !== expectedLength || expectedLength <= 0) return false
    const next = row.delegations.slice(0, expectedLength - 1)
    if (next.length === 0) delete row.delegations
    else row.delegations = Object.freeze(next)
    this.persist()
    return true
  }

  /**
   * v0.5.23 (async-stall): whether a tracked task still owes its receipt.
   * The async nudge consults this — a resolved or dead-lettered task
   * disarms its retry (re-steering a session that could not start a turn
   * past its own stale window is noise, not recovery).
   * @param taskId - the correlation key the receipt echoes.
   * @returns true when the task is tracked pending inside its TTL.
   */
  isPending(taskId: string): boolean {
    const record = this.tasks.find(entry => entry.taskId === taskId)
    if (record === undefined || record.status !== 'pending') return false
    return this.now() - record.startedAt <= this.staleTtlMs
  }

  /**
   * Caller-side give-up (work-order P1a): clears one owed row into the
   * archive under a `caller-abandoned` outcome so waiters stop occupying the
   * remote budget and the three-tier book stays honest about who ended it.
   * NOT cooperative cancellation — the remote may still be working. A late
   * receipt against an abandoned row lands as orphan metadata
   * ({@link ArchivedRecord.lateReceiptAt}) without rewriting the decision.
   * Idempotent and total per the consumer contract: repeat calls and unknown
   * ids return stable structured outcomes, never throw.
   * @param taskId - the correlation key to abandon.
   * @param reason - optional short cause, folded into the archived summary.
   * @returns `{outcome:'cleared'}` when a pending/dead row was settled now,
   * `'already-terminal'` when the archive already held the task's end,
   * `'unknown'` when neither tier ever saw the id.
   */
  abandon(taskId: string, reason?: string): AbandonResult {
    if (taskId === '') return { outcome: 'unknown', taskId }
    this.sweep(this.now())
    const record = this.tasks.find(entry => entry.taskId === taskId)
    if (record !== undefined) {
      this.tasks = this.tasks.filter(entry => entry.taskId !== taskId)
      const resolvedAt = this.now()
      const cause = reason === undefined || reason === '' ? '' : `: ${reason.slice(0, SUMMARY_CAP - 'caller-abandoned:'.length)}`
      this.archiveSettled({
        taskId: record.taskId,
        team: record.team,
        peer: record.peer,
        startedAt: record.startedAt,
        ...(record.contextId !== undefined ? { contextId: record.contextId } : {}),
        ...(record.brief !== undefined ? { brief: record.brief } : {}),
        resolvedAt,
        summary: `caller-abandoned${cause}`,
        outcome: 'abandoned',
        endedBy: 'abandoned',
        ...(record.direction !== undefined ? { direction: record.direction } : {}),
        ...(record.receiptExpected === false ? { receiptExpected: false as const } : {}),
        ...(record.sender !== undefined ? { sender: record.sender } : {}),
        ...(record.auth !== undefined ? { auth: record.auth } : {}),
        ...routingOf(record),
      })
      this.persist()
      return { outcome: 'cleared', taskId, archivedAt: resolvedAt }
    }
    const settled = this.archived.find(entry => entry.taskId === taskId)
    if (settled === undefined) return { outcome: 'unknown', taskId }
    return { outcome: 'already-terminal', taskId, archivedAt: settled.resolvedAt }
  }

  /**
   * Cooperative cancellation (work-order P1b): ends one owed row like
   * {@link abandon} but marks it `caller-cancelled` so downstream tooling
   * tells "stopped waiting" from "ordered a stop". Implemented standalone
   * (not via a shared endTask core) deliberately: abandon() is already
   * reviewed semantics on this stack — touching it would ripple re-review;
   * the ~20 duplicated lines buy a frozen reviewed surface.
   * Cross-node targets degrade honestly: no reachable lane ⇒ no notify —
   * the route layer reads team/contextId from here for its best-effort
   * steer, which is the documented boundary until origin-auth lands.
   */
  recordWithdrawalResult(taskId: string, result: import('./task-ledger-rows.ts').WithdrawalResult): void {
    if(!(WITHDRAWAL_RESULTS as readonly string[]).includes(result))throw Error('invalid withdrawal result')
    const row=this.archived.find(entry=>entry.taskId===taskId&&entry.endedBy==='cancelled')
    if(!row||row.withdrawalResult===result)return
    this.archived=this.archived.map(entry=>entry===row?{...entry,withdrawalResult:result}:entry)
    this.persist()
  }

  cancel(taskId: string, reason?: string): CancelledResult {
    if (taskId === '') return { outcome: 'unknown', taskId }
    this.sweep(this.now())
    const record = this.tasks.find(entry => entry.taskId === taskId)
    if (record !== undefined) {
      this.tasks = this.tasks.filter(entry => entry.taskId !== taskId)
      const resolvedAt = this.now()
      const cause = reason === undefined || reason === '' ? '' : `: ${reason.slice(0, SUMMARY_CAP - 'caller-cancelled:'.length)}`
      this.archiveSettled({
        taskId: record.taskId,
        team: record.team,
        peer: record.peer,
        startedAt: record.startedAt,
        ...(record.contextId !== undefined ? { contextId: record.contextId } : {}),
        ...(record.brief !== undefined ? { brief: record.brief } : {}),
        resolvedAt,
        summary: `caller-cancelled${cause}`,
        outcome: 'abandoned',
        endedBy: 'cancelled',
        ...(record.direction !== undefined ? { direction: record.direction } : {}),
        ...(record.receiptExpected === false ? { receiptExpected: false as const } : {}),
        ...(record.sender !== undefined ? { sender: record.sender } : {}),
        ...(record.auth !== undefined ? { auth: record.auth } : {}),
        ...routingOf(record),
      })
      this.persist()
      return {
        outcome: 'cleared',
        taskId,
        archivedAt: resolvedAt,
        team: record.team,
        ...(record.contextId !== undefined ? { contextId: record.contextId } : {}),
      }
    }
    const settled = this.archived.find(entry => entry.taskId === taskId)
    if (settled === undefined) return { outcome: 'unknown', taskId }
    return { outcome: 'already-terminal', taskId, archivedAt: settled.resolvedAt }
  }

  /**
   * Correlate one message against the ledger: a receipt (message starting
   * `[A2A receipt] task <id> …`) settles its task into the archive, keeping
   * the outcome summary; a repeat or late receipt refreshes that archived
   * record with the latest outcome. A dead-lettered row revives through this
   * same path when a revived target finally answers.
   * @param message - the inbound or relayed message text.
   * @param only - gh#141: settle the named row only when it passes this test;
   *   with a test, a row that fails it or is already archived correlates nothing.
   * @returns what the receipt settled, or `undefined` when the message
   *   correlated nothing.
   */
  resolveFromMessage(message: string, judge?: SettlementJudge, only?: (record: TaskRecord) => boolean): ReceiptResolvedInfo | undefined {
    const parsed = parseReceipt(message)
    if (parsed === null) return undefined
    const taskId = parsed.taskId
    const summary = parsed.summary.trim().slice(0, SUMMARY_CAP)    // Controlled vocabulary only: a foreign outcome string never lands here.
    const envelopeOutcome =
      parsed.envelope?.outcome !== undefined ? (parsed.envelope.outcome as ReceiptOutcomeV2) : undefined
    const elapsedMs = parsed.envelope?.elapsedMs
    const disposition = parsed.envelope?.disposition
    this.sweep(this.now())
    const record = this.tasks.find(entry => entry.taskId === taskId)
    if (only !== undefined && (record === undefined || !only(record))) return undefined
    if (holdsRow(parsed.envelope)) {
      // An acknowledgement, or an attention carrying a question (market N2c), marks the owed row and settles nothing: the
      // result receipt settles it. A settled row is never rewritten by one, and an unknown id correlates nothing.
      if (record === undefined) return undefined
      const verdict = judge?.check(record, false)
      if (verdict !== undefined && !verdict.ok) {
        this.noteRefusal(taskId, judge!, verdict.reason, message)
        if (judge!.enforce) { this.persist(); return undefined }
      }
      const revived = record.status === 'dead'
      if (revived) { record.status = 'pending'; delete record.deadAt; delete record.reason }
      record.acknowledgedAt = this.now()
      this.persist()
      return { taskId, team: record.team, peer: record.peer, disposition, acknowledged: true, ...(summary !== '' ? { summary } : {}), ...(revived ? { late: true } : {}) }
    }
    if (record !== undefined) {
      // #114 S4: judge the settler before the row moves; enforce keeps a refused row owed.
      const verdict = judge?.check(record, false)
      if (verdict !== undefined && !verdict.ok) {
        this.noteRefusal(taskId, judge!, verdict.reason, message)
        if (judge!.enforce) { this.persist(); return undefined }
      }
      this.tasks = this.tasks.filter(entry => entry.taskId !== taskId)
      this.archiveSettled({
        taskId: record.taskId,
        team: record.team,
        peer: record.peer,
        startedAt: record.startedAt,
        ...(record.contextId !== undefined ? { contextId: record.contextId } : {}),
        ...(record.brief !== undefined ? { brief: record.brief } : {}),
        resolvedAt: this.now(),
        ...(summary !== '' ? { summary } : {}),
        ...(envelopeOutcome !== undefined ? { outcome: envelopeOutcome } : {}),
        ...(disposition !== undefined ? { disposition } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        endedBy: 'receipt',
        ...(record.direction !== undefined ? { direction: record.direction } : {}),
        ...(record.receiptExpected === false ? { receiptExpected: false as const } : {}),
        ...(record.sender !== undefined ? { sender: record.sender } : {}),
        ...(record.auth !== undefined ? { auth: record.auth } : {}),
        ...routingOf(record),
        ...(verdict !== undefined ? { settledBy: { caller: judge!.settler.caller.slice(0, SETTLEMENT_ID_CAP), chain_role: verdict.ok ? verdict.role : 'off-chain' } } : {}),
      })
      this.persist()
      return {
        taskId,
        team: record.team,
        peer: record.peer,
        // A dead row still lives in the tasks array (the sweep only flips
        // status): its receipt is a revival — the late marker's first form.
        ...(record.status === 'dead' ? { late: true } : {}),
        ...(envelopeOutcome !== undefined ? { outcome: envelopeOutcome } : {}),
        ...(disposition !== undefined ? { disposition } : {}),
        ...(summary !== '' ? { summary } : {}),
      }
    }
    const settled = this.archived.find(entry => entry.taskId === taskId)
    if (settled === undefined) return undefined
    // #114 S4 (review of PR #140 P2-3): a late receipt is judged too. Under
    // enforce, an off-chain one only marks that an answer came late — it
    // never rewrites the settled summary or outcome.
    const lateVerdict = judge?.check(settled, false)
    if (lateVerdict !== undefined && !lateVerdict.ok) {
      this.noteRefusal(taskId, judge!, lateVerdict.reason, message)
      if (judge!.enforce) {
        this.archived = [{ ...settled, lateReceiptAt: this.now() }, ...this.archived.filter(entry => entry.taskId !== taskId)]
        this.persist()
        return undefined
      }
    }
    // Orphan isolation: a receipt for an explicitly abandoned row must not
    // rewrite the abandonment outcome — the caller stopped waiting by choice.
    // Record that the target did answer later; keep the decision verbatim and
    // pin the projected verdict to 'abandoned'.
    // gh#31: the recorded end wins; the summary prefix only decides legacy
    // rows (a receipt-settled row's summary is the peer's own text).
    const callerEnded = settled.endedBy !== undefined
      ? settled.endedBy === 'abandoned' || settled.endedBy === 'cancelled'
      : CALLER_ENDED_PREFIX.test(settled.summary ?? '')
    // One reading of the clock for both: that they are the same says that this late one was accepted.
    const at = this.now()
    this.archived = [
      {
        ...settled,
        ...(callerEnded
          ? { lateReceiptAt: at, outcome: 'abandoned' as const }
          : {
              resolvedAt: at,
              // It had left the book unanswered: this is its answer, in place of the words that said so.
              ...(settled.endedBy === 'evicted' ? { lateReceiptAt: at, summary: undefined, outcome: undefined } : {}),
              ...(summary !== '' ? { summary } : {}),
              ...(envelopeOutcome !== undefined ? { outcome: envelopeOutcome } : {}),
              ...(disposition !== undefined ? { disposition } : {}),
            }),
      },
      ...this.archived.filter(entry => entry.taskId !== taskId),
    ]
    this.persist()
    return {
      taskId,
      team: settled.team,
      peer: settled.peer,
      ...(envelopeOutcome !== undefined ? { outcome: envelopeOutcome } : {}),
      ...(disposition !== undefined ? { disposition } : {}),
      ...(summary !== '' ? { summary } : {}),
      // The late marker's second form: the caller had already moved on
      // (abandonment recorded verbatim), or the row had left the book
      // unanswered. A HEALTHY row's duplicate refresh is neither: it carries
      // no marker.
      ...(callerEnded || settled.endedBy === 'evicted' ? { late: true } : {}),
    }
  }

  /**
   * F5 (settlement integrity): settle pending rows by CONTENT ECHO — an
   * inbound message that references `task <id>` of a pending row counts as
   * the peer demonstrably responding to that task, even when the formal
   * `[A2A receipt]` envelope never rode the reply (the 08-30 shape: content
   * answered, formality lost). The receipt envelope keeps precedence: this
   * runs only when {@link resolveFromMessage} correlated nothing. Echo-
   * settled rows archive with a marker summary so the audit trail shows
   * they were echoes, not envelopes.
   * @param message - the inbound message text.
   * @returns the task ids this message settled (usually none or one).
   */
  resolveEcho(message: string, judge?: SettlementJudge): string[] {
    const settled: string[] = []
    let refused = false
    this.sweep(this.now())
    for (const record of [...this.tasks]) {
      if (record.status !== 'pending') continue
      if (!message.includes(`task ${record.taskId}`)) continue
      // #114 S4: an echo is weak evidence — only an on-chain settler's echo counts under enforce.
      const verdict = judge?.check(record, true)
      if (verdict !== undefined && !verdict.ok) {
        this.noteRefusal(record.taskId, judge!, verdict.reason, message)
        refused = true
        if (judge!.enforce) continue
      }
      this.tasks = this.tasks.filter(entry => entry.taskId !== record.taskId)
      this.archiveSettled({
        taskId: record.taskId,
        team: record.team,
        peer: record.peer,
        startedAt: record.startedAt,
        ...(record.contextId !== undefined ? { contextId: record.contextId } : {}),
        resolvedAt: this.now(),
        summary: ECHO_SUMMARY,
        endedBy: 'echo',
        ...(record.direction !== undefined ? { direction: record.direction } : {}),
        ...(record.receiptExpected === false ? { receiptExpected: false as const } : {}),
        ...(record.sender !== undefined ? { sender: record.sender } : {}),
        ...(record.auth !== undefined ? { auth: record.auth } : {}),
        ...routingOf(record),
        ...(verdict !== undefined ? { settledBy: { caller: judge!.settler.caller.slice(0, SETTLEMENT_ID_CAP), chain_role: verdict.ok ? verdict.role : 'off-chain' } } : {}),
      })
      settled.push(record.taskId)
    }
    if (settled.length > 0 || refused) this.persist()
    return settled
  }

  /**
   * Where a request this host sent stands in the book, read-only: `pending` while it is still owed, `dead` once it was
   * dead-lettered (an overdue pending row counts as dead, as {@link peek} shows it), `archived` once it ended (a receipt,
   * a refusal answer, an echo, an abandon or a cancel). undefined when the book has no outbound row for it.
   */
  outboundStanding(taskId: string): 'pending' | 'dead' | 'archived' | undefined {
    const row = this.tasks.find(entry => entry.taskId === taskId && entry.direction !== 'inbound')
    if (row !== undefined) return row.status === 'dead' || this.isOverdue(row, this.now()) ? 'dead' : 'pending'
    return this.archived.some(entry => entry.taskId === taskId && entry.direction !== 'inbound') ? 'archived' : undefined
  }

  /** #114 S4: the owed row for a task id, if any (read-only; for the settlement gate). */
  find(taskId: string): TaskRecord | undefined {
    return this.tasks.find(entry => entry.taskId === taskId)
  }

  /**
   * What this ledger says of a request this host received (owner ruling 2026-11-18: the superagent team reads the receipts
   * it owes from this one book). `owed` / `acknowledged` while the inbound row is open; `settled` only when a receipt (or an
   * echoed answer) ended it; undefined when there is no row, or it ended without the result going out (mailbox eviction,
   * abandon, cancel: #741 review R1), so the caller's own rules decide.
   */
  inboundReceiptState(taskId: string): 'owed' | 'acknowledged' | 'settled' | undefined {
    const row = this.find(taskId)
    if (row !== undefined && row.direction === 'inbound') return row.acknowledgedAt !== undefined ? 'acknowledged' : 'owed'
    const archived = this.archived.find(entry => entry.taskId === taskId && entry.direction === 'inbound')
    if (archived === undefined) return undefined
    const end = archivedEndedBy(archived)
    return end === 'receipt' || end === 'echo' ? 'settled' : undefined
  }

  /** #114 S4: refused / would-be-refused settlements, newest first. */
  settlementRefusals(): readonly SettlementRefusalRecord[] {
    return [...this.refusals]
  }

  /** #57 probe: how many forwarded rows were booked, settled (on/off the settlement chain) or were cancelled/abandoned, ever. */
  forwardTotals(): ForwardCounts {
    return { ...this.forwardCounts }
  }

  /** #114 S4: every refusal ever noted, including those folded or pushed out of the ring. */
  settlementRefusalsTotal(): number {
    return this.refusalsTotal
  }

  /**
   * Record one refused / would-be-refused settlement in the bounded ring
   * (persisted by the caller). A repeat of the same (task, settler, reason)
   * folds into its entry and moves it to the head, so one row's flood cannot
   * push other evidence out.
   */
  private noteRefusal(taskId: string, judge: SettlementJudge, reason: SettlementReason, message: string): void {
    const head = (message.split('\n')[0] ?? '').slice(0, SUMMARY_CAP)
    const id = taskId.slice(0, SETTLEMENT_ID_CAP)
    const settler = { ...judge.settler, caller: judge.settler.caller.slice(0, SETTLEMENT_ID_CAP) }
    const same = (r: SettlementRefusalRecord): boolean => r.taskId === id && r.settler.caller === settler.caller && r.reason === reason && r.enforced === judge.enforce
    const prior = this.refusals.find(same)
    this.refusalsTotal += 1
    this.refusals = [{ taskId: id, at: this.now(), settler, reason, head, enforced: judge.enforce, count: (prior?.count ?? 0) + 1 }, ...this.refusals.filter(r => !same(r))].slice(0, SETTLEMENT_REFUSAL_CAP)
  }

  /**
   * Move one settled record to the archive (its head, unless told where), trimming at the cap.
   * gh#154: every arrival and every cap-trimmed row is counted — the trim
   * itself stays exactly as it was, only visible now.
   */
  private recordTerminalDelivery(record: ArchivedRecord): void {
    // Eviction is not proof that owed work completed. Unknown legacy records stay conservative.
    if (!['receipt', 'echo', 'cancelled', 'abandoned'].includes(record.endedBy ?? '') || this.tasks.some(row => row.taskId === record.taskId)) return
    const delivery = this.deliveries.find(row => row.taskId === record.taskId && row.taskExpected === true)
    if (delivery) delivery.terminalRecorded = true
  }

  /** Retain return routing facts beyond the audit archive's count limit. */
  private keepReceiptReturns(rows: readonly ReceiptReturnRow[]): void {
    const now = this.now()
    const byId = new Map<string, ReceiptReturnRow>()
    for (const row of rows) {
      if (row.direction !== 'inbound' || row.receiptExpected === false ||
          (row.endedBy !== 'receipt' && row.endedBy !== 'evicted') ||
          typeof row.taskId !== 'string' || row.taskId.length === 0 || row.taskId.length > 80 ||
          typeof row.team !== 'string' || typeof row.peer !== 'string' ||
          !Number.isFinite(row.resolvedAt) || row.resolvedAt > now || now - row.resolvedAt >= TASK_ACKNOWLEDGED_TTL_MS) continue
      const { taskId, team, peer, resolvedAt, endedBy, contextId } = row
      if ((byId.get(taskId)?.resolvedAt ?? -Infinity) >= resolvedAt) continue
      byId.set(taskId, { taskId, team, peer, resolvedAt, endedBy, direction: 'inbound',
        ...(typeof contextId === 'string' ? { contextId } : {}),
        ...withAuth(row.auth, row, now),
      })
    }
    this.receiptReturns = [...byId.values()].sort((a, b) => b.resolvedAt - a.resolvedAt).slice(0, 512)
  }

  receiptReturn(taskId: string): ReceiptReturnRow | undefined {
    const now = this.now()
    return this.receiptReturns.find(row => row.taskId === taskId && now - row.resolvedAt < TASK_ACKNOWLEDGED_TTL_MS)
  }

  private archiveSettled(record: ArchivedRecord, at = 0): void {
    this.recordTerminalDelivery(record)
    this.forwardCounts = countForwarded(this.forwardCounts, record)
    const next = [...this.archived.slice(0, at), record, ...this.archived.slice(at)]
    const kept = next.slice(0, this.archiveCap)
    this.counters.archiveTrimmed += next.length - kept.length
    this.releaseSettledDeliveries(new Set(next.slice(this.archiveCap).map(row=>row.taskId)))
    if (record.endedBy !== undefined) this.counters.archivedByEnd[record.endedBy] += 1
    this.keepReceiptReturns([...next.slice(this.archiveCap), ...this.receiptReturns])
    this.archived = kept
  }

  /**
   * gh#154 conservation verdict — duplicates first, then the count identity
   * (a duplicated row can still make the counts balance; the Harness²
   * assert_identity lesson). The counters module answers the count half.
   */
  conservation(): ConservationVerdict {
    const seen = new Set<string>()
    const duplicateTaskIds: string[] = []
    for (const row of [...this.tasks, ...this.archived]) {
      if (seen.has(row.taskId)) duplicateTaskIds.push(row.taskId)
      else seen.add(row.taskId)
    }
    return this.counters.verdict(this.tasks.length, this.archived.length, duplicateTaskIds)
  }

  /**
   * gh#86 (chief order direct-4f596524): when the owed book exceeds
   * TASK_CAP, the overflow rows go to the ARCHIVE as evicted - visible
   * for audit, never silently dropped. The review seat's recommendation,
   * chief-endorsed: the silent cap slice lost the oldest pending rows
   * with no trace. L8 criterion: zero silently-dropped.
   */
  private trimOwed(): void {
    const capacity=Math.max(0,TASK_CAP-this.pendingDeliveryBirths().size)
    if (this.tasks.length <= capacity) return
    const protectedIds=new Set(this.receiptRecords.map(r=>r.taskId))
    const protectedRows=this.tasks.filter(t=>protectedIds.has(t.taskId))
    const ordinary=this.tasks.filter(t=>!protectedIds.has(t.taskId))
    const overflow=ordinary.slice(Math.max(0,capacity-protectedRows.length))
    const now = this.now()
    for (const row of overflow) this.evict(row, { resolvedAt: now })
  }

  /** One row leaves the owed book without an answer, for the archive. */
  private evict(row: TaskRecord, end: Pick<ArchivedRecord, 'resolvedAt' | 'summary' | 'outcome'>, at?: number): void {
    this.tasks = this.tasks.filter(entry => entry !== row)
    this.archiveSettled({
      taskId: row.taskId,
      team: row.team,
      peer: row.peer,
      startedAt: row.startedAt,
      ...(row.contextId !== undefined ? { contextId: row.contextId } : {}),
      ...(row.brief !== undefined ? { brief: row.brief } : {}),
      summary: 'ended without a receipt',
      ...end,
      endedBy: 'evicted' as const,
      ...(row.direction !== undefined ? { direction: row.direction } : {}),
      ...(row.receiptExpected === false ? { receiptExpected: false as const } : {}),
      ...(row.sender !== undefined ? { sender: row.sender } : {}),
      ...(row.auth !== undefined ? { auth: row.auth } : {}),
      ...routingOf(row),
    }, at)
  }

  /**
   * A row dead for {@link TASK_DEAD_KEEP_MS} leaves the book, so that nobody has to clear it away; one whose kept answer still has to
   * go out stays. Each takes its place by the time it died: whatever ended after that stands before it, and is not pushed out for it.
   */
  private clearLongDead(now: number): void {
    const rows = this.tasks.filter(entry => entry.status === 'dead' && now - (entry.deadAt ?? entry.startedAt) > TASK_DEAD_KEEP_MS && !this.receiptRecords.some(kept => kept.taskId === entry.taskId))
    for (const row of rows) {
      const resolvedAt = row.deadAt ?? row.startedAt
      this.evict(row, { resolvedAt, outcome: 'expired' }, this.archived.findLastIndex(ended => ended.resolvedAt >= resolvedAt) + 1)
    }
    if (rows.length > 0) this.persist()
  }

  /** How long it is waited for. A row its target acknowledged stays owed for the acknowledged TTL counted from the acknowledgement. */
  private overdueAt(entry: TaskRecord): number {
    return entry.acknowledgedAt !== undefined ? entry.acknowledgedAt + this.acknowledgedTtlMs : entry.startedAt + this.staleTtlMs
  }

  private isOverdue(entry: TaskRecord, now: number): boolean {
    return now > this.overdueAt(entry)
  }

  /** Lazy dead-letter sweep: overdue pending rows flip status, at most once. */
  private sweep(now: number): void {
    let changed = false
    for (const entry of this.tasks) {
      if (entry.status === 'pending' && this.isOverdue(entry, now)) {
        entry.status = 'dead'
        entry.deadAt = now
        // F5 layer-3: stamp WHY the row aged — a fire-and-forget row
        // (receiptExpected:false) expiring is expected bookkeeping; a
        // receipt-owed row expiring means the settlement chain failed for
        // that delivery and deserves supervision attention.
        entry.reason = entry.receiptExpected === false ? 'fire-forget' : 'unconsumed'
        changed = true
      }
    }
    if (changed) this.persist()
  }

  /** Load a persisted snapshot on construction, if present. */
  private restore(): void {
    if (this.path === '' || !existsSync(this.path)) return
    try {
      const snapshot = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<TaskLedgerSnapshot> | null
      // gh#154 review r3: a non-object OR ARRAY top level, and a missing or
      // non-array required `tasks` member, are malformed snapshots — never a
      // healthy empty ledger (an array is typeof 'object'; absence of the
      // one required member is damage, not an empty legacy snapshot).
      if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot) || !Array.isArray(snapshot.tasks)) {
        this.counters.damaged = 'snapshot-shape-invalid'
        return
      }
      // The optional archive array: present-but-not-an-array stamps damage —
      // but the REQUIRED tasks rows still load (review r4 P1: an early return
      // here would drop parseable owed rows wholesale on the next persist).
      if (snapshot.archived !== undefined && !Array.isArray(snapshot.archived)) {
        this.counters.damaged = 'snapshot-shape-invalid'
      }
      if(snapshot.reconciliationReminders && typeof snapshot.reconciliationReminders==='object') {
        for(const [id,raw] of Object.entries(snapshot.reconciliationReminders).slice(0,TASK_CAP)) {
          const parsed=parseReminder(raw)
          if(parsed)this.reminders[id]=parsed
          else this.reminderRecoveryPending=true
        }
      }
      if(snapshot.reconciliationSessions && typeof snapshot.reconciliationSessions==='object') {
        this.reminderSessions=Object.fromEntries(Object.entries(snapshot.reconciliationSessions).filter(([id,at])=>id.length>0&&id.length<=256&&Number.isSafeInteger(at)&&at>=0).slice(0,TASK_CAP))
      }
      if(snapshot.taskDeliveryRestoreError===true)this.deliveryRestoreError=true
      if(snapshot.dispatchReservations!==undefined){
        if(!Array.isArray(snapshot.dispatchReservations)||snapshot.dispatchReservations.length>TASK_CAP)this.deliveryRestoreError=true
        else for(const raw of snapshot.dispatchReservations){if(!raw||typeof raw.taskId!=='string'||raw.taskId.length===0||raw.taskId.length>80||typeof raw.fingerprint!=='string'||!/^[0-9a-f]{64}$/.test(raw.fingerprint)||!Number.isSafeInteger(raw.createdAt)||raw.createdAt<0||this.dispatchReservations.some(r=>r.taskId===raw.taskId)){this.deliveryRestoreError=true;break}this.dispatchReservations.push({taskId:raw.taskId,fingerprint:raw.fingerprint,createdAt:raw.createdAt})}
      }
      if(Array.isArray(snapshot.deliveryVoids))this.deliveryVoids=snapshot.deliveryVoids.filter(v=>v&&typeof v.taskId==='string'&&v.taskId.length>0&&v.taskId.length<=80&&typeof v.sessionId==='string'&&v.sessionId.length<=256&&Number.isSafeInteger(v.at)&&typeof v.reason==='string'&&v.reason.length<=200&&(v.by==='owner-browser'||v.by==='owner-delegate'&&typeof v.delegateId==='string'&&v.delegateId.length>0&&v.delegateId.length<=80)).slice(-200).map(v=>({...v}))
      if(snapshot.taskDeliveries!==undefined) {
        if(!Array.isArray(snapshot.taskDeliveries)||snapshot.taskDeliveries.length>TASK_DELIVERY_CAP)this.deliveryRestoreError=true
        else {
          const seen=new Set<string>()
          for(const raw of snapshot.taskDeliveries) {const parsed=parseTaskDelivery(raw);if(!parsed||seen.has(parsed.taskId)||this.deliveries.some(row=>row.sessionId===parsed.sessionId&&row.messageId===parsed.messageId)){this.deliveryRestoreError=true;break}seen.add(parsed.taskId);this.deliveries.push(parsed)}
        }
      }
      const entries = snapshot.tasks
      const restored: TaskRecord[] = []
      if (Array.isArray(entries)) {
        for (const raw of entries) {
          // Unparsed on purpose: the legacy shape carries a 'resolved' status
          // and inline outcome fields that TaskRecord no longer declares.
          const entry = raw as Record<string, unknown> | null
          if (typeof entry?.taskId !== 'string' || entry.taskId === '') {
            // gh#154 review r3: a malformed row never vanishes into a balanced
            // baseline — the parseable rows still load, the verdict refuses.
            this.counters.damaged = this.counters.damaged ?? 'row-shape-invalid'
            continue
          }
          // Legacy two-state files carried resolved rows inline; they migrate
          // into the archive so pre-upgrade outcomes survive the upgrade.
          if (entry.status === 'resolved') {
            this.archived.push({
              taskId: entry.taskId,
              team: typeof entry.team === 'string' ? entry.team : '',
              peer: typeof entry.peer === 'string' ? entry.peer : '',
              startedAt: typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) ? entry.startedAt : this.now(),
              ...(typeof entry.contextId === 'string' && entry.contextId !== '' ? { contextId: entry.contextId } : {}),
              ...(typeof entry.brief === 'string' && entry.brief !== '' ? { brief: entry.brief } : {}),
              resolvedAt: typeof entry.resolvedAt === 'number' && Number.isFinite(entry.resolvedAt) ? entry.resolvedAt : this.now(),
              ...(typeof entry.summary === 'string' && entry.summary !== '' ? { summary: entry.summary } : {}),
              ...(typeof entry.outcome === 'string' && (RECEIPT_OUTCOMES as readonly string[]).includes(entry.outcome) ? { outcome: entry.outcome as ReceiptOutcomeV2 } : {}),
              ...(typeof entry.lateReceiptAt === 'number' && Number.isFinite(entry.lateReceiptAt) ? { lateReceiptAt: entry.lateReceiptAt } : {}),
              ...(typeof entry.endedBy === 'string' && ARCHIVE_ENDS.includes(entry.endedBy) ? { endedBy: entry.endedBy as ArchiveEnd } : {}),
              ...(entry.direction === 'inbound' || entry.direction === 'outbound' ? { direction: entry.direction } : {}),
              ...(entry.receiptExpected === false ? { receiptExpected: false as const } : {}),
              ...withSender(entry.sender, entry.direction),
              ...withAuth(entry.auth, entry, this.now()),
            ...withRouting(entry as Record<string, unknown>, this.warn),
              ...withSettledBy((entry as { settledBy?: unknown }).settledBy),
            ...(isWithdrawalResult(entry.withdrawalResult)?{withdrawalResult:entry.withdrawalResult}:{}),
            })
            continue
          }
          restored.push({
            taskId: entry.taskId,
            team: typeof entry.team === 'string' ? entry.team : '',
            peer: typeof entry.peer === 'string' ? entry.peer : '',
            startedAt: typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) ? entry.startedAt : this.now(),
            ...(typeof entry.contextId === 'string' && entry.contextId !== '' ? { contextId: entry.contextId } : {}),
            ...(typeof entry.brief === 'string' && entry.brief !== '' ? { brief: entry.brief } : {}),
            // gh#31: both sides round-trip — /state omits direction only when
            // it is unknown, so a restored outbound row must not lose it.
            ...(entry.direction === 'inbound' || entry.direction === 'outbound' ? { direction: entry.direction } : {}),
            ...(entry.receiptExpected === false ? { receiptExpected: false } : {}),
            // #114 S3: a malformed sender is dropped whole; the row survives.
            ...withSender(entry.sender, entry.direction),
            ...withAuth(entry.auth, entry, this.now()),
            ...withRouting(entry as Record<string, unknown>, this.warn),
            ...(typeof entry.receiverSessionId==='string'&&entry.receiverSessionId.length>0&&entry.receiverSessionId.length<=256?{receiverSessionId:entry.receiverSessionId}:{}),
            ...(typeof entry.consumed==='boolean'?{consumed:entry.consumed}:{}),
            status: entry.status === 'dead' ? 'dead' : 'pending',
            ...(entry.status === 'dead'
              ? {
                  deadAt: typeof entry.deadAt === 'number' && Number.isFinite(entry.deadAt) ? entry.deadAt : this.now(),
                  ...(entry.reason === 'fire-forget' || entry.reason === 'unconsumed' ? { reason: entry.reason } : {}),
                }
              : {}),
          })
        }
      }
      const legacyArchive = snapshot?.archived
      if (Array.isArray(legacyArchive)) {
        for (const raw of legacyArchive) {
          const entry = raw as Partial<ArchivedRecord> | null
          if (typeof entry?.taskId !== 'string' || entry.taskId === '') {
            // gh#154 review r3: same refusal for a malformed archived row.
            this.counters.damaged = this.counters.damaged ?? 'row-shape-invalid'
            continue
          }
          if (this.archived.some(existing => existing.taskId === entry.taskId)) continue
          this.archived.push({
            taskId: entry.taskId,
            team: typeof entry.team === 'string' ? entry.team : '',
            peer: typeof entry.peer === 'string' ? entry.peer : '',
            startedAt: typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) ? entry.startedAt : this.now(),
            ...(typeof entry.contextId === 'string' && entry.contextId !== '' ? { contextId: entry.contextId } : {}),
            ...(typeof entry.brief === 'string' && entry.brief !== '' ? { brief: entry.brief } : {}),
            resolvedAt: typeof entry.resolvedAt === 'number' && Number.isFinite(entry.resolvedAt) ? entry.resolvedAt : this.now(),
            ...(typeof entry.summary === 'string' && entry.summary !== '' ? { summary: entry.summary } : {}),
            ...(typeof entry.outcome === 'string' && (RECEIPT_OUTCOMES as readonly string[]).includes(entry.outcome) ? { outcome: entry.outcome as ReceiptOutcomeV2 } : {}),
              ...(typeof entry.disposition === 'string' && (RECEIPT_DISPOSITIONS as readonly string[]).includes(entry.disposition) ? { disposition: entry.disposition as ReceiptDisposition } : {}),
            ...(typeof entry.lateReceiptAt === 'number' && Number.isFinite(entry.lateReceiptAt) ? { lateReceiptAt: entry.lateReceiptAt } : {}),
            ...(typeof entry.endedBy === 'string' && ARCHIVE_ENDS.includes(entry.endedBy) ? { endedBy: entry.endedBy as ArchiveEnd } : {}),
            ...(entry.direction === 'inbound' || entry.direction === 'outbound' ? { direction: entry.direction } : {}),
            ...(entry.receiptExpected === false ? { receiptExpected: false as const } : {}),
            ...withSender(entry.sender, entry.direction),
            ...withAuth(entry.auth, entry, this.now()),
            ...withRouting(entry as Record<string, unknown>, this.warn),
            ...withSettledBy((entry as { settledBy?: unknown }).settledBy),
            ...(isWithdrawalResult(entry.withdrawalResult)?{withdrawalResult:entry.withdrawalResult}:{}),
          })
        }
      }
      // gh#154: the load path's cap cuts are COUNTED, never silent. Rows this
      // snapshot carried beyond the caps leave the live view but remain in the
      // identity through restoreTrimmed.
      this.tasks = restored.slice(0, TASK_CAP)
      // #1600: every load checks the outbox again by the current rule; the flag a refusal writes is for older hosts.
      if(snapshot.receiptOutbox!==undefined) {
        if(!Array.isArray(snapshot.receiptOutbox)||snapshot.receiptOutbox.length>TASK_CAP)this.receiptRestoreError=true
        else {
          const seen=new Set<string>()
          for(const raw of snapshot.receiptOutbox) {
            const parsed=parseReceiptOutbox(raw),row=parsed?this.tasks.find(r=>r.taskId===parsed.taskId):undefined
            const active=row?activeDelegationHolder(row):undefined
            if(!parsed||seen.has(parsed.taskId)||!row||!active||!receiptLaneMatchesBirth(parsed,row)||row.answeredAt===undefined||row.receiptDelivery!=='receipt-undelivered'||receiptBirth(row,this.deliveryFor(row.taskId)?.callerKey)!==parsed.birth||parsed.sourceKey!==this.deliveryFor(row.taskId)?.callerKey||active.holder!==parsed.authorTeam||(active.sessionId!==undefined&&active.sessionId!==parsed.authorId)||(row.auth?.receipt_target??row.sender?.id??(row.peer.startsWith('local:')?row.peer.slice(6):undefined))!==parsed.target) {this.receiptRestoreError=true;break}
            seen.add(parsed.taskId);this.receiptRecords.push(parsed)
          }
          // #1600: a refused outbox is written back whole, as read, so the next load can check it again.
          if(this.receiptRestoreError)this.receiptRecords=snapshot.receiptOutbox.filter(raw=>typeof (raw as {taskId?:unknown}|null)?.taskId==='string').map(raw=>structuredClone(raw)) as ReceiptOutboxRecord[]
        }
      }
      if(this.reminderRecoveryPending) {
        const recoveredAt=this.now()
        for(const row of this.tasks) {
          if(row.status!=='pending'||!Object.hasOwn(snapshot.reconciliationReminders??{},row.taskId)||this.reminders[row.taskId])continue
          this.reminders[row.taskId]={version:1,targetId:'unresolved-metadata-reset',attempts:3,deliveredCount:0,lastAttemptAt:recoveredAt,nextAt:recoveredAt+REMINDER_LONG_MS,requestId:'metadata-reset',lastResult:'unknown',diagnostic:'metadata-reset'}
        }
      }
      this.counters.restoreTrimmed += Math.max(0, restored.length - this.tasks.length)
      this.counters.restoreTrimmed += Math.max(0, this.archived.length - this.archiveCap)
      // Only terminal evidence actually present in this snapshot can migrate old occurrences; it runs before #824's
      // release below, which drops taskExpected from rows past the cap (recordTerminalDelivery needs it).
      for (const row of this.archived) this.recordTerminalDelivery(row)
      this.releaseSettledDeliveries(new Set(this.archived.slice(this.archiveCap).map(row=>row.taskId)))
      this.keepReceiptReturns([...this.archived.slice(this.archiveCap), ...(Array.isArray(snapshot.receiptReturns) ? snapshot.receiptReturns.filter(row => row != null && typeof row === 'object') : [])])
      this.archived = this.archived.slice(0, this.archiveCap)
      // gh#154: restore the lifetime counters through the conservation
      // module's classifier - absent block = pre-#154 legacy bootstrap
      // (kept rows + this load's cuts, endedBy via the legacy classifier);
      // present-but-invalid (partial/negative/fractional/null body/
      // unbounded trim) = damage: counters zero, verdict refuses conserved;
      // valid = counters as persisted, a persisted damage marker riding
      // along (review r2: it outlives the restart).
      const classified = classifyConservationBlock(snapshot.conservation)
      if (classified.kind === 'legacy') {
        this.counters.legacyBootstrap(this.tasks.length, this.archived, this.counters.restoreTrimmed, archivedEndedBy)
      } else if (classified.kind === 'valid') {
        this.counters.loadFrom(classified.snapshot, this.tasks.length, this.archived.length)
      } else {
        this.counters.damaged = classified.reason
      }
      const refusals = (snapshot as { settlementRefusals?: unknown } | null)?.settlementRefusals
      if (Array.isArray(refusals)) this.refusals = refusals.map(parseRefusal).filter((r): r is SettlementRefusalRecord => r !== undefined).slice(0, SETTLEMENT_REFUSAL_CAP)
      const total = (snapshot as { settlementRefusalsTotal?: unknown } | null)?.settlementRefusalsTotal
      this.forwardCounts = parseForwardCounts((snapshot as { forwardCounts?: unknown } | null)?.forwardCounts)
      this.refusalsTotal = Math.max(typeof total === 'number' && Number.isInteger(total) && total >= 0 ? total : 0, this.refusals.reduce((n, r) => n + r.count, 0))
    } catch {
      // A corrupt ledger is not fatal: routing never depends on it; the
      // reconciliation simply starts fresh. gh#154 review P1: a fresh start
      // is NOT a conserved state — the unreadable history may have held work.
      this.counters.damaged = 'snapshot-unreadable'
    }
  }

  /** Persist the ledger (no-op when no path was configured). */
  private persist(): void {
    if (this.path === '') return
    const bytes = JSON.stringify(this.snapshot())
    try {
      writeTaskLedger(this.path, bytes)
      this.committed = bytes
      this.writeFailure = undefined
    } catch (error) {
      const becameUnavailable=this.writeFailure===undefined
      this.writeFailure = { at: this.now(), code:safeObservationCode(error,'LEDGER_WRITE_FAILED') }
      const previous = JSON.parse(this.committed) as TaskLedgerSnapshot
      this.receiptRecords = previous.receiptOutbox ? previous.receiptOutbox.map(r=>structuredClone(r)) : []
      this.receiptRestoreError = previous.receiptOutboxRestoreError===true
      this.reminders = Object.assign(Object.create(null), previous.reconciliationReminders ?? {})
      this.reminderSessions = previous.reconciliationSessions ?? Object.create(null)
      this.dispatchReservations=(previous.dispatchReservations??[]).map(r=>({...r}))
      this.deliveryVoids=(previous.deliveryVoids??[]).map(v=>({...v}))
      this.deliveryRestoreError = previous.taskDeliveryRestoreError===true
      this.deliveries = previous.taskDeliveries ? previous.taskDeliveries.map(r=>({...r})) : []
      this.tasks = [...previous.tasks]
      this.archived = [...previous.archived ?? []]
      this.receiptReturns = [...previous.receiptReturns ?? []]
      this.refusals = [...previous.settlementRefusals ?? []]
      this.refusalsTotal = previous.settlementRefusalsTotal ?? 0
      this.forwardCounts = parseForwardCounts(previous.forwardCounts)
      Object.assign(this.counters, new ConservationCounters(), previous.conservation ?? {})
      if(becameUnavailable)try{this.warn('a2a: ledgerPersistence FAILED at='+this.writeFailure.at+' code='+this.writeFailure.code)}catch{/* diagnostic only */}
      throw error
    }
  }

  private snapshot(): TaskLedgerSnapshot {
    return {
        tasks: this.tasks.map(task => ({ ...task })),
        ...(this.receiptReturns.length ? { receiptReturns: this.receiptReturns } : {}),
        ...(this.receiptRestoreError?{receiptOutboxRestoreError:true as const}:{}),
        ...(this.receiptRecords.length?{receiptOutbox:this.receiptRecords.filter(r=>this.tasks.some(t=>t.taskId===r.taskId)).map(r=>structuredClone(r))}:{}),
        ...(this.deliveryRestoreError?{taskDeliveryRestoreError:true as const}:{}),
        ...(this.dispatchReservations.length?{dispatchReservations:this.dispatchReservations.map(r=>({...r}))}:{}),
        ...(this.deliveryVoids.length?{deliveryVoids:this.deliveryVoids.map(v=>({...v}))}:{}),
        ...(this.deliveries.length ? {taskDeliveries:this.deliveries.map(row=>({...row}))} : {}),
        ...(Object.keys(this.reminderSessions).length ? { reconciliationSessions: {...this.reminderSessions} } : {}),
        ...(Object.keys(this.reminders).length ? { reconciliationReminders: Object.fromEntries(Object.entries(this.reminders).filter(([id])=>this.tasks.some(row=>row.taskId===id&&row.status==='pending'))) } : {}),
        ...(this.archived.length > 0 ? { archived: this.archived.map(entry => ({ ...entry })) } : {}),
        ...(this.refusals.length > 0 ? { settlementRefusals: this.refusals.map(entry => ({ ...entry, settler: { ...entry.settler } })) } : {}),
        ...(this.refusalsTotal > 0 ? { settlementRefusalsTotal: this.refusalsTotal } : {}),
        // #57 probe: rides only once a forwarded row has ended (other ledgers stay byte-identical).
        ...(Object.values(this.forwardCounts).some(n => n > 0) ? { forwardCounts: { ...this.forwardCounts } } : {}),
        // gh#154: the conservation counters ride every snapshot once any work
        // has been tracked (zero-work ledgers stay byte-identical to before).
        // A damage marker rides too — review r2: it must survive restarts.
        ...(this.counters.trackedTotal > 0 || this.counters.damaged !== undefined ? { conservation: this.counters.toSnapshot() } : {}),
    }
  }
}

/** #57 probe: lifetime counts of forwarded rows (see TaskLedger.forwardTotals). */
export interface ForwardCounts { dispatched: number; settled: number; settledOnChain: number; settledOffChain: number; refused: number }
export const EMPTY_FORWARD_COUNTS: Readonly<ForwardCounts> = Object.freeze({ dispatched: 0, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 })
/**
 * Count one archived row: only a forwarded row counts. A receipt settles it, on the chain unless its settler was
 * off-chain (a row with no settledBy predates settlement judgement and counts off-chain); a cancel or abandon is
 * "refused". Echo and eviction are neither.
 */
export function countForwarded(counts: ForwardCounts, record: Pick<ArchivedRecord, 'forwarded' | 'endedBy' | 'settledBy'>): ForwardCounts {
  if (record.forwarded !== true) return counts
  if (record.endedBy === 'receipt') {
    const onChain = record.settledBy !== undefined && record.settledBy.chain_role !== 'off-chain'
    return { ...counts, settled: counts.settled + 1, ...(onChain ? { settledOnChain: counts.settledOnChain + 1 } : { settledOffChain: counts.settledOffChain + 1 }) }
  }
  if (record.endedBy === 'cancelled' || record.endedBy === 'abandoned') return { ...counts, refused: counts.refused + 1 }
  return counts
}
/** A persisted block, or zeros when it is absent or malformed (an older tasks.json has none). */
export function parseForwardCounts(raw: unknown): ForwardCounts {
  if (raw === null || typeof raw !== 'object') return { ...EMPTY_FORWARD_COUNTS }
  const r = raw as Record<string, unknown>
  const n = (v: unknown): number => typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0
  return { dispatched: n(r.dispatched), settled: n(r.settled), settledOnChain: n(r.settledOnChain), settledOffChain: n(r.settledOffChain), refused: n(r.refused) }
}
