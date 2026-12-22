/** Owner-only consent to one exact legacy request; never writes roster, canvas or link configuration. */
import type {Context} from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type {IncomingMessage,ServerResponse} from 'node:http'
import {browserOwnerProof,type BrowserOwnerProof} from '../superagent/host/owner-proof.ts'
import type {RequestRecoveryRuntime} from '../request-recovery-runtime.ts'
import { registerFace } from './route-policy.ts'
interface RecoveryFaceDeps {
 ctx:Context
 controlRoute:(fn:(req:IncomingMessage,res:ServerResponse)=>void)=>(req:IncomingMessage,res:ServerResponse)=>void
 readJsonBody:(req:IncomingMessage,res:ServerResponse,use:(body:{id?:unknown;name?:unknown;action?:unknown})=>void,maxBytes?:number)=>void
 recovery:RequestRecoveryRuntime
}
/**
 * #282 S1: one next step for each refusal of `/__dsh_a2a/request-recovery`, keyed by the refusal's `code`.
 * Names no token, path or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export function requestRecoveryRefusalNext(code:string):string {
 switch(code){
  case 'method':return 'POST /__dsh_a2a/request-recovery with action grant or revoke; nothing else is served here'
  case 'input':return 'send action grant with the original proposal, the receiver-owner reconciliation text and checked_not_admitted: true, or action revoke with request_id only'
  case 'revoke-unknown':return 'no grant with this request_id was ever recorded here: check the request_id from the original grant answer; there is nothing to revoke'
  case 'revoke-unavailable':return 'the grant was NOT revoked and may still be valid: do not treat it as revoked; repair this host\'s recovery journal (a stale .lock file, an unreadable or oversized journal, or a failed disk write), then revoke again'
  case 'grant-final':return 'resending the same proposal will not work: a revoked, used or expired grant cannot be renewed, and a request with a recovery fence cannot get a second grant; start from a new original request if one is still needed'
  case 'grant-admitted':return 'this host already holds admission evidence for the original attempt, so no override is issued: reconcile that original attempt first; resending the same proposal will not change this'
  case 'grant-capacity':return 'the recovery journal is full: maintenance on this host must clear old entries before any new grant; resending now will not work'
  case 'grant-unavailable':return 'no permission was issued: check that the original sender and its CLI are online and linked and that the original receiver session is live, then grant again with the same proposal'
  case 'owner-proof':return 'record this consent from the logged-in DSH browser owner session, or with a live owner delegate token'
  case 'owner-delegate':return 'the owner delegate token presented here is unknown, revoked or expired: present a live one, or use the logged-in browser owner session'
  case 'owner-delegate-audit':return 'the delegate token was accepted but its audit record could not be written: a new token will not help; restore the host\'s owner-delegate audit storage, then retry'
  case 'owner-delegate-scope':return 'a scoped owner delegate token cannot be used here (no delegate scope covers request recovery): use the logged-in browser owner session'
  case 'owner-auth-unavailable':return 'restore or upgrade the host DSH browser owner auth service, then retry; no permission was issued'
  case 'on-behalf-of':return 'send a valid on-behalf-of header carrying both id and name, or drop it and act as the browser owner, then retry'
  default:return 'read the error in this reply, correct it and resend'
 }
}
const refuse=(code:string,error:string)=>({ok:false,code,error,next:requestRecoveryRefusalNext(code)})
const reason=(error:unknown):string=>error instanceof Error?error.message:String(error)
/** Only a request id the journal never held is "not here"; a lock, read or write failure leaves the grant as it was. */
export function revokeRefusalCode(error:unknown):'revoke-unknown'|'revoke-unavailable' {return reason(error)==='unknown recovery request'?'revoke-unknown':'revoke-unavailable'}
/** Which grant refusals a resend cannot change (request-recovery.ts / request-recovery-runtime.ts messages); everything else may pass on retry. */
export function grantRefusalCode(error:unknown):'grant-final'|'grant-admitted'|'grant-capacity'|'grant-unavailable' {
 const m=reason(error)
 if(m==='original recovery grant cannot be replaced or renewed'||m==='original request already has a recovery fence')return 'grant-final'
 if(m.includes('already has local admission evidence'))return 'grant-admitted'
 if(m.startsWith('request recovery capacity reached'))return 'grant-capacity'
 return 'grant-unavailable'
}
export function registerRequestRecoveryFace(server:WebServer,d:RecoveryFaceDeps):void {
 d.ctx.effect(()=>registerFace(server, {kind:'exact',path:'/__dsh_a2a/request-recovery',handler:d.controlRoute((req,res)=>{
  const send=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value))}
  if(req.method!=='POST'){send(405,refuse('method','POST owner reconciliation only'));return}
  let connection:unknown;try{connection=d.ctx.get('connection')}catch{}
  const proved=(proof:BrowserOwnerProof):boolean=>{if(!proof.ok)send(proof.status,{...proof,next:requestRecoveryRefusalNext(proof.code==='owner-delegate'&&proof.status===503?'owner-delegate-audit':String(proof.code))});return proof.ok}
  if(!proved(browserOwnerProof(connection,req)))return
  d.readJsonBody(req,res,body=>{const f=body as Record<string,unknown>
   if(f.action==='revoke'&&Object.keys(f).every(k=>['action','request_id'].includes(k))&&typeof f.request_id==='string'&&f.request_id.length<=80){try{d.recovery.revoke(f.request_id);send(200,{ok:true})}catch(error){send(409,refuse(revokeRefusalCode(error),'original grant unavailable'))}return}
   if(f.action!=='grant'||Object.keys(f).some(k=>!['action','proposal','reconciliation','checked_not_admitted'].includes(k))||typeof f.reconciliation!=='string'||f.checked_not_admitted!==true){send(400,refuse('input','original proposal and explicit receiver-owner reconciliation required'));return}
   void d.recovery.grant(f.proposal,f.reconciliation,true,()=>proved(browserOwnerProof(connection,req,{deferAudit:true}))).then(permit=>{if(permit!==undefined)send(200,{ok:true,permit})}).catch((error:unknown)=>send(409,refuse(grantRefusalCode(error),'original reconciliation, principal or receiver evidence unavailable; no permission issued')))
  })
 })}),'a2a: owner-only one-request recovery consent')
}
