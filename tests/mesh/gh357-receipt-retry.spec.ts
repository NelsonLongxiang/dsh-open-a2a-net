import {it,expect,vi,afterEach}from'vitest'
// #782 / #1044: full-suite load exceeded the default 5s test / 1s waitFor budgets; raised ceilings and isolated connections only, assertions unchanged.
vi.setConfig({ testTimeout: 45_000 })
import {join}from'node:path'
import {bootNode,reservePort,runContext}from'./harness.ts'
const fault=vi.hoisted(()=>({path:'',active:false}))
vi.mock('../../src/task-ledger-persistence.ts',async original=>{const actual=await original<typeof import('../../src/task-ledger-persistence.ts')>();return {...actual,writeTaskLedger:(path:string,bytes:string)=>{if(fault.active&&path===fault.path)throw Object.assign(Error('disk unavailable'),{code:'EACCES'});return actual.writeTaskLedger(path,bytes)}}})
vi.mock('../../src/receipt-outbox.ts',async original=>{const actual=await original<typeof import('../../src/receipt-outbox.ts')>();return {...actual,ReceiptOutbox:class extends actual.ReceiptOutbox{constructor(d:any){super(d,[120,240,480])}}}})
afterEach(()=>{fault.active=false;fault.path='';vi.restoreAllMocks()})
const nativeFetch=globalThis.fetch.bind(globalThis)
const state=(base:string)=>nativeFetch(base+'/__dsh_a2a/state',{headers:{Connection:'close'}}).then(r=>r.json())
const receiptPosts=(payloads:unknown[],task:string)=>payloads.filter((p:any)=>{const text=typeof p==='string'?p:(p?.content??[]).map((b:any)=>b.text??'').join('');const at=text.indexOf(' sent:');return at>=0&&text.slice(at+6).trimStart().startsWith('[A2A receipt] task '+task+' ')})
const finish=(agent:any,task:string)=>{agent.session.events.push({type:'turn/start'},{type:'user/message',data:{content:[{type:'text',text:'[A2A direct] (task '+task+') sender sent:'}]}},{type:'assistant/message',data:{message:{content:[{type:'text',text:'work completed'}]}}},{type:'turn/end',data:{reason:{kind:'completed'}}})}
const failureModes=['ledger','lost-response','ledger-lost-response','permanent','exhausted','replay','replay-pending','conflict'] as const
type FailureMode=typeof failureModes[number]
async function exercise(mode:FailureMode,delayedObservation=false):Promise<void>{
 const pa=await reservePort(),pb=await reservePort(),au='http://127.0.0.1:'+pa,bu='http://127.0.0.1:'+pb
 const a=await bootNode({name:'retryA',session:'retryA',team:'alpha',port:pa,peers:[bu],sessionNodes:true,teamScopeRouting:false,silent:true,asyncNudgeDelayMs:86400000})
 const b=await bootNode({name:'retryB',session:'retryB',team:'beta',port:pb,peers:[au],sessionNodes:true,teamScopeRouting:false,silent:true,asyncNudgeDelayMs:86400000})
 const bodies:string[]=[],statuses:number[]=[];let lost=false
 // The recoverable disk fault belongs to the first attempt, not to test-observer latency.
 let releaseRecovery!:()=>void
 const recoveryReady=new Promise<void>(resolve=>{releaseRecovery=resolve})
 try{
  for(const n of[a,b])await fetch(n.baseUrl+'/__dsh_a2a/join',{method:'POST',headers:{Connection:'close'},body:JSON.stringify({id:String(n.agents.agent!.id)})})
  await vi.waitFor(async()=>{const [sa,sb]=await Promise.all([state(au),state(bu)]);expect(sa.sessions.some((s:any)=>s.team==='alpha/01234567')).toBe(true);expect(sb.sessions.some((s:any)=>s.team==='beta/01234567')).toBe(true)},{timeout:10_000})
  const sent=await a.ctx.tools.get('a2a_route')!.execute({team:'beta/01234567',message:'work',async:true},runContext(a.agents.agent))as any;expect(sent.ok).toBe(true);const task=sent.task_id
  fault.path=join(a.home,'a2a/tasks.json');fault.active=mode==='ledger'||mode==='ledger-lost-response'||mode==='exhausted'
  // replay*: a receiver that persists idempotency across a restart (the market's 409 -32003 on every resend) and,
  // for 'replay', has no /a2a/query surface; 'replay-pending' first reports the prior attempt as still in flight.
  const queries:string[]=[],replay=mode==='replay'||mode==='replay-pending'
  const original=nativeFetch;vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
   const receipt=String(url)===au+'/a2a/direct'&&init?.method==='POST'&&String(init.body).includes('[A2A receipt] task '+task)
   if(receipt){
    bodies.push(String(init!.body))
    if(bodies.length>1&&(mode==='ledger'||mode==='ledger-lost-response'))await recoveryReady
   }
   if(replay&&String(url)===au+'/a2a/query'){queries.push(String(init?.body));return mode==='replay-pending'&&queries.length===1?new Response(JSON.stringify({found:true,status:'pending'}),{status:200}):new Response('not found',{status:404})}
   if(receipt&&mode==='permanent')return new Response(JSON.stringify({error:'authorization mismatch',code:-32000}),{status:403})
   if(receipt&&mode==='conflict')return new Response(JSON.stringify({error:'task id reused with a different payload',code:-32002,replay:false}),{status:409})
   if(receipt&&replay&&bodies.length>1)return new Response(JSON.stringify({error:'duplicate task id within the idempotency window',code:-32003,task_id:JSON.parse(String(init!.body)).task_id,replay:true}),{status:409})
   const response=await original(url,init);if(receipt){statuses.push(response.status);if((mode==='lost-response'||mode==='ledger-lost-response'||replay)&&response.ok&&!lost){lost=true;throw new TypeError('fetch failed')}}return response
  })
  finish(b.agents.agent,task);b.ctx.emit('agent/status',{agent:b.agents.agent!,status:'idle'})
  await vi.waitFor(()=>expect(bodies.length).toBeGreaterThan(0),{timeout:15_000})
  if(replay){
   // Pending or missing exact query is not delivery proof; never repost or settle to owner.
   await vi.waitFor(()=>expect(queries.length).toBeGreaterThan(0),{timeout:10_000})
   expect(bodies).toHaveLength(1);expect(JSON.parse(queries[0]!).task_id).toBe(JSON.parse(bodies[0]!).task_id)
   expect((await state(bu)).tasks.find((r:any)=>r.taskId===task)).toMatchObject({status:'pending',receiptDelivery:'receipt-undelivered'})
   expect((await state(bu)).archived.some((r:any)=>r.taskId===task)).toBe(false)
   expect((await state(au)).archived.filter((r:any)=>r.taskId===task)).toHaveLength(1);expect(receiptPosts(a.steered,task)).toHaveLength(1);return
  }
  if(mode==='permanent'||mode==='conflict'){
   await vi.waitFor(async()=>expect((await state(bu)).tasks.find((r:any)=>r.taskId===task)).toMatchObject({status:'pending',receiptDelivery:'receipt-undelivered'}),{timeout:10_000})
   expect((await state(bu)).archived.some((r:any)=>r.taskId===task)).toBe(false);expect(bodies).toHaveLength(1);expect((await state(au)).tasks.some((r:any)=>r.taskId===task)).toBe(true)
   expect(receiptPosts(b.steered,task)).toHaveLength(0);return
  }
  if(mode==='exhausted'){
   await vi.waitFor(()=>expect(bodies).toHaveLength(2),{timeout:10_000}) // Only explicit not-inserted allows the same transport retry.
   expect((await state(bu)).tasks.find((r:any)=>r.taskId===task)).toMatchObject({status:'pending',receiptDelivery:'receipt-undelivered'});expect((await state(bu)).archived.some((r:any)=>r.taskId===task)).toBe(false);expect(new Set(bodies).size).toBe(1);return
  }
  // Deterministically let a retry become due before the test observes the original failure.
  if(delayedObservation)await vi.waitFor(()=>expect(bodies.length).toBeGreaterThan(1),{timeout:10_000})
  if(mode==='ledger'||mode==='ledger-lost-response'){
   // The first attempt's answer and the undelivered mark land after the request is sent: wait for them, do not race them.
   await vi.waitFor(async()=>{expect(statuses[0]).toBe(503);expect((await state(bu)).tasks.find((r:any)=>r.taskId===task)).toMatchObject({status:'pending',receiptDelivery:'receipt-undelivered'})},{timeout:10_000})
   expect((await state(au)).tasks.some((r:any)=>r.taskId===task)).toBe(true)
   expect((await state(bu)).tasks.find((r:any)=>r.taskId===task).reminderAttempts).toBeUndefined()
   expect((await state(bu)).archived.some((r:any)=>r.taskId===task)).toBe(false);fault.active=false;releaseRecovery()
  }
  await vi.waitFor(async()=>{expect((await state(au)).archived.filter((r:any)=>r.taskId===task)).toHaveLength(1);expect((await state(bu)).archived.filter((r:any)=>r.taskId===task)).toHaveLength(1)},{timeout:15_000})
  expect(bodies.length).toBe(mode==='lost-response'?1:2);expect(new Set(bodies.map(x=>JSON.parse(x).task_id)).size).toBe(1);expect(new Set(bodies).size).toBe(1)
  expect((await state(au)).archived.find((r:any)=>r.taskId===task).endedBy).toBe('receipt');expect(receiptPosts(a.steered,task)).toHaveLength(1)
  expect(receiptPosts(b.steered,task)).toHaveLength(0)
 }finally{fault.active=false;releaseRecovery();await a.dispose();await b.dispose()}
}
it.each(failureModes)('automatic receipt recovers '+ '%s'+' failure with one fixed identity and no duplicate delivery',async mode=>exercise(mode))
it.each(['ledger','ledger-lost-response'] as const)('automatic receipt preserves its exact retry when the %s failure observer lags',async mode=>exercise(mode,true))
