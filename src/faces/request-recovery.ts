/** Owner-only consent to one exact legacy request; never writes roster, canvas or link configuration. */
import type {Context} from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type {IncomingMessage,ServerResponse} from 'node:http'
import {browserOwnerProof} from '../superagent/host/owner-proof.ts'
import type {RequestRecoveryRuntime} from '../request-recovery-runtime.ts'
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
  case 'revoke-unavailable':return 'the grant for this request_id is not held here: check the request_id from the original grant answer, or grant again from the original proposal'
  case 'grant-unavailable':return 'no permission was issued: re-read the original reconciliation and the receiver evidence, then grant again with the same proposal'
  case 'owner-proof':return 'record this consent from the logged-in DSH browser owner session, or with a live owner delegate token'
  case 'owner-delegate':return 'the owner delegate token presented here is unknown, revoked or expired: present a live one, or use the logged-in browser owner session'
  case 'owner-delegate-scope':return 'this owner delegate token is not scoped for request recovery: use a token whose scope includes it, or the browser owner session'
  case 'owner-auth-unavailable':return 'restore or upgrade the host DSH browser owner auth service, then retry; no permission was issued'
  case 'on-behalf-of':return 'send a valid on-behalf-of header carrying both id and name, or drop it and act as the browser owner, then retry'
  default:return 'read the error in this reply, correct it and resend'
 }
}
const refuse=(code:string,error:string)=>({ok:false,code,error,next:requestRecoveryRefusalNext(code)})
export function registerRequestRecoveryFace(server:WebServer,d:RecoveryFaceDeps):void {
 d.ctx.effect(()=>server.register({kind:'exact',path:'/__dsh_a2a/request-recovery',handler:d.controlRoute((req,res)=>{
  const send=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value))}
  if(req.method!=='POST'){send(405,refuse('method','POST owner reconciliation only'));return}
  let connection:unknown;try{connection=d.ctx.get('connection')}catch{}
  const proof=browserOwnerProof(connection,req);if(!proof.ok){send(proof.status,{...proof,next:requestRecoveryRefusalNext(String(proof.code))});return}
  d.readJsonBody(req,res,body=>{const f=body as Record<string,unknown>
   if(f.action==='revoke'&&Object.keys(f).every(k=>['action','request_id'].includes(k))&&typeof f.request_id==='string'&&f.request_id.length<=80){try{d.recovery.revoke(f.request_id);send(200,{ok:true})}catch{send(409,refuse('revoke-unavailable','original grant unavailable'))}return}
   if(f.action!=='grant'||Object.keys(f).some(k=>!['action','proposal','reconciliation','checked_not_admitted'].includes(k))||typeof f.reconciliation!=='string'||f.checked_not_admitted!==true){send(400,refuse('input','original proposal and explicit receiver-owner reconciliation required'));return}
   void d.recovery.grant(f.proposal,f.reconciliation,true).then(permit=>send(200,{ok:true,permit})).catch(()=>send(409,refuse('grant-unavailable','original reconciliation, principal or receiver evidence unavailable; no permission issued')))
  })
 })}),'a2a: owner-only one-request recovery consent')
}
