/** #356 sourced follow-up admission after the existing A2A authorization/queue gates. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { AdmittedBookkeepingError } from './admitted-bookkeeping.ts'
import type { TaskLedger } from './task-ledger.ts'
import { deliveryFingerprint, type TaskDelivery } from './task-delivery.ts'
import { createHash } from 'node:crypto'
import {FollowupAcceptanceUnknown,hostInserted,hostEventCount,pendingMessage} from './followup-admission.ts'
export interface FollowupDeps {
  ledger: TaskLedger
  taint: (target: Agent, localFrom?: string) => void
  warn: (code: string) => void
  /** Its session has taken this delivery up. */
  claimed?: (record: TaskDelivery) => void
}
/** What takes a message out of a session's queue: the host's own controller. It loads the session when it is not loaded. */
export interface QueueController { updateQueue(request: { sessionId: Agent['id']; itemId: MessageId; action: { kind: 'remove' } }): Promise<unknown> }
/** Take one out. @returns false when it is not there any more: the session has it. */
export async function takeOutOfQueue(controller: QueueController | undefined, sessionId: string, messageId: string): Promise<boolean> {
  if (typeof controller?.updateQueue !== 'function') throw Error('SessionController.updateQueue unavailable; queued cancellation refused')
  try {
    await controller.updateQueue({ sessionId: SessionId(sessionId), itemId: MessageId(messageId), action: { kind: 'remove' } })
    return true
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'session/queue-item-not-found') return false
    throw error
  }
}
export class FollowupDelivery {
  constructor(private readonly d: FollowupDeps) {}
  deliver(agent: Agent, text: string, sender?: string, localFrom?: string, taskId?: string, callerKey?: string, taskExpected=false, onMessageId?: (messageId: string) => void, oncePending=false): 'inserted'|void {
    // Missing capability is a refusal, never a reason to call steer.
    if(typeof agent.followup!=='function')throw Error('A2A requires Agent.followup; target runtime lacks sourced next-turn delivery')
    const sessionId=String(agent.id),fingerprint=deliveryFingerprint(sessionId,text,sender,localFrom)
    // #1252: a text that may be handed over again (a retried reply) keeps one id, so the queue holds it at most once.
    const identity=taskId!==undefined?sessionId+':'+taskId:oncePending?'once:'+fingerprint:fingerprint+':'+Date.now()+':'+Math.random()
    const messageId=MessageId('a2a-followup-'+createHash('sha256').update(identity).digest('hex'))
    if(typeof text!=='string'||[sender,localFrom,taskId,callerKey].some(value=>value!==undefined&&typeof value!=='string'))throw Error('A2A followup input must contain string fields')
    if(taskId) {
      const existing=this.d.ledger.deliveryFor(taskId)
      if(existing) {
        if(existing.sessionId!==sessionId||existing.fingerprint!==fingerprint||existing.callerKey!==callerKey)throw Error('task delivery identity conflict')
        if(existing.terminalRecorded===true||existing.state==='cancelled'||existing.state==='failed')throw Error('task delivery correspondence is terminal; no replay')
        if(existing.state==='reserved')throw new FollowupAcceptanceUnknown()
        if(this.d.ledger.orphanDelivery(taskId))throw new AdmittedBookkeepingError(undefined)
        return
      }
      if(pendingMessage(agent,String(messageId)))throw Error('message is already pending')
      this.d.ledger.reserveDelivery({version:1,taskId,messageId,sessionId,fingerprint,...(taskExpected?{taskExpected:true as const}:{}),...(callerKey?{callerKey}:{}),createdAt:Date.now(),state:'reserved'})
    }
    // The host refuses a second pending copy of an id rather than replacing it: what is already waiting there is delivered.
    if(oncePending&&!taskId&&pendingMessage(agent,String(messageId))){onMessageId?.(String(messageId));return 'inserted'}
    const source: UserMessage['source']={kind:'a2a-relay',form:'relay',...(sender===undefined?{}:{senderSessionId:sender}),...(localFrom===undefined?{}:{localSender:localFrom}),...(taskId===undefined?{}:{taskId})}
    const message: UserMessage={id:messageId,role:'user',content:[{type:'text',text}],source}
    this.d.taint(agent,localFrom)
    onMessageId?.(String(messageId))
    const acceptedSession=agent.session,eventFloor=hostEventCount(agent)
    try {agent.followup(message)} catch(error) {
      // The host may throw after durable insertion; preserve reserved/unknown, never blind replay.
      this.d.warn('FOLLOWUP_ADMISSION_FAILED')
      const reserved=taskId?this.d.ledger.deliveryFor(taskId):undefined
      if(agent.session===acceptedSession&&reserved?.sessionId===sessionId&&reserved.messageId===String(messageId)&&hostInserted(agent,reserved.sessionId,reserved.messageId,eventFloor)){
        try{if(reserved.state==='reserved')this.d.ledger.updateDelivery(taskId!,'enqueued')}catch{this.d.warn('FOLLOWUP_ACCEPTED_COMMIT_FAILED')}
        return 'inserted'
      }
      throw new FollowupAcceptanceUnknown()
    }
    if(taskId)try{if(this.d.ledger.deliveryFor(taskId)?.state==='reserved')this.d.ledger.updateDelivery(taskId,'enqueued')}catch{this.d.warn('FOLLOWUP_ACCEPTED_COMMIT_FAILED')}
  }
  /** Only called after the existing cancel authorization has identified the original task. */
  async withdraw(taskId:string, controller: QueueController | undefined, resolve:(id:string)=>Agent|undefined): Promise<'removed'|'claimed'|'legacy'> {
    const record=this.d.ledger.deliveryFor(taskId)
    if(!record)return 'legacy'
    if(record.state==='cancelled')return 'removed'
    if(record.state==='claimed')return 'claimed'
    const removed=await takeOutOfQueue(controller,record.sessionId,record.messageId)
    this.d.ledger.updateDelivery(taskId,removed?'cancelled':'claimed')
    return removed?'removed':'claimed'
  }
  claimed(agent: Agent, messageId: string): void {
    // Called by the owned event boundary; failure must not exit the host.
    try {
      const record=this.d.ledger.deliveryByMessage(String(agent.id),messageId)
      if(record&&record.state!=='cancelled'){this.d.ledger.updateDelivery(record.taskId,'claimed');this.d.claimed?.(record)}
    } catch {this.d.warn('FOLLOWUP_CLAIM_COMMIT_FAILED')}
  }
}
