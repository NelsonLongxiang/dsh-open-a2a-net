/** #eb6d20df: the owner voids orphan task deliveries that hold the receipt-protected gate; owner only (the browser, or an unscoped owner delegate token), audited. */
import type {Context} from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type {IncomingMessage,ServerResponse} from 'node:http'
import {browserOwnerProof} from '../superagent/host/owner-proof.ts'
import type {TaskLedger} from '../task-ledger.ts'
import { registerFace } from './route-policy.ts'
interface ReceiptCapacityFaceDeps {
 ctx:Context
 controlRoute:(fn:(req:IncomingMessage,res:ServerResponse)=>void)=>(req:IncomingMessage,res:ServerResponse)=>void
 readJsonBody:(req:IncomingMessage,res:ServerResponse,use:(body:Record<string,unknown>)=>void,maxBytes?:number)=>void
 ledger:Pick<TaskLedger,'voidOrphanDeliveries'|'receiptCapacityState'>
 logger:{info:(format:string,...args:unknown[])=>void}
}
const ID=/^[A-Za-z0-9._:-]{1,80}$/
/**
 * #282 S1: one next step for each refusal of `/__dsh_a2a/receipt-capacity/void`, keyed by the refusal's `code`.
 * Names no token, path or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export function receiptCapacityRefusalNext(code:string):string {
 switch(code){
  case 'method':return 'POST {task_ids, reason} to /__dsh_a2a/receipt-capacity/void; nothing else is served here'
  case 'input':return 'send only task_ids (1 to 64 ids copied from receiptCapacity.holders on this host) and a non-empty reason of at most 200 characters; nothing was voided'
  case 'owner-proof':return 'void deliveries from the logged-in DSH browser owner session, opened at this host\'s own address; nothing was voided'
  case 'owner-delegate':return 'the owner delegate token presented here is unknown, revoked or expired: use the logged-in browser owner session; nothing was voided'
  case 'owner-delegate-audit':return 'the delegate token was accepted but its audit record could not be written: a new token will not help; restore the host\'s owner-delegate audit storage, or use the logged-in browser owner session'
  case 'owner-delegate-scope':return 'a scoped owner delegate token cannot be used here (no delegate scope covers voiding deliveries): use the logged-in browser owner session'
  case 'owner-auth-unavailable':return 'restore or upgrade the host DSH browser owner auth service, then retry; nothing was voided'
  case 'on-behalf-of':return 'send a valid on-behalf-of header carrying both id and name, or drop it and act as the browser owner, then retry'
  default:return 'read the error in this reply, correct it and resend'
 }
}
const refuse=(code:string,error:string)=>({ok:false,code,error,next:receiptCapacityRefusalNext(code)})
export function registerReceiptCapacityFace(server:WebServer,d:ReceiptCapacityFaceDeps):void {
 d.ctx.effect(()=>registerFace(server, {kind:'exact',path:'/__dsh_a2a/receipt-capacity/void',handler:d.controlRoute((req,res)=>{
  const send=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value))}
  if(req.method!=='POST'){send(405,refuse('method','POST {task_ids, reason} from the owner browser, or with an unscoped owner delegate token on a request that passes the control guard'));return}
  let connection:unknown;try{connection=d.ctx.get('connection')}catch{}
  // Deferred so that the delegate's audit line can name the ids it asked to void (#1210); written before anything is voided.
  const proof=browserOwnerProof(connection,req,{deferAudit:true});if(!proof.ok){send(proof.status,{...proof,next:receiptCapacityRefusalNext(proof.code==='owner-delegate'&&proof.status===503?'owner-delegate-audit':proof.code)});return}
  d.readJsonBody(req,res,body=>{
   const ids=body.task_ids,reason=body.reason
   if(Object.keys(body).some(k=>k!=='task_ids'&&k!=='reason')||!Array.isArray(ids)||ids.length===0||ids.length>64||!ids.every(x=>typeof x==='string'&&ID.test(x))||typeof reason!=='string'||reason.trim()===''||reason.length>200){send(400,refuse('input','task_ids: 1 to 64 task ids from receiptCapacity.holders; reason: why, at most 200 characters'));return}
   // Only a delegate leaves an audit line: the logged-in browser owner never has.
   if(proof.delegate!==undefined&&!proof.commit({action:'receipt-capacity.void',task_ids:ids})){send(503,{ok:false,status:503,code:'owner-delegate',error:'属主代理的审计记录写不进去，未执行操作。',next:receiptCapacityRefusalNext('owner-delegate-audit')});return}
   const out=d.ledger.voidOrphanDeliveries(ids as string[],reason.trim(),proof.delegate===undefined?{by:'owner-browser'}:{by:'owner-delegate',delegateId:proof.delegate.id})
   d.logger.info('a2a: owner voided %d orphan task deliveries (%s): %s',out.voided.length,reason.trim().slice(0,80),out.voided.join(','))
   const s=d.ledger.receiptCapacityState(0)
   send(200,{ok:true,...out,receiptCapacity:{cap:s.cap,owed:s.owed,retained:s.retained,available:s.available}})
  },8192)
 })}),'a2a: owner-only void of orphan task deliveries (receipt-protected gate)')
}
