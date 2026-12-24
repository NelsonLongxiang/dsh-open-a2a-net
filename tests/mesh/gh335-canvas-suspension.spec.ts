// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { JoinedSessions } from '../../src/joined-store.ts'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { ghostNode } from './harness.ts'
import { signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { bootNode, reservePort, runContext, tmpHome, preseedNodeKey, steerText } from './harness.ts'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
const id='session-aaaaaaaa11112222',bare='dsh/aaaaaaaa'
// #334 forbids new bare writes. These tests deliberately start from historical snapshots.
const legacyHome=(members:string[]=[bare],owners:Record<string,string>={})=>{const home=tmpHome();mkdirSync(join(home,'a2a'),{recursive:true});writeFileSync(join(home,'a2a/canvas.json'),JSON.stringify({teams:[{name:'ops',members}],...(Object.keys(owners).length?{memberOwners:owners}:{})}));return home}
const post=async(base:string,path:string,body:unknown,signal?:AbortSignal)=>{const res=await fetch(base+path,{signal,method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:res.status,body:await res.json()}}
const state=async(base:string,signal?:AbortSignal)=>await fetch(base+'/__dsh_a2a/state',{signal}).then(r=>r.json())
const route=async(n:Awaited<ReturnType<typeof bootNode>>,message:string)=>await n.ctx.tools.get('a2a_route')!.execute({team:'dsh/canvas/ops',message},{signal:new AbortController().signal} as never) as any
describe('#335 real canvas lifecycle',()=>{
 it('#338 B1 a stale lock and stale local member do not break boot or repeated state polling',async()=>{
  const home=tmpHome();mkdirSync(join(home,'a2a'),{recursive:true})
  const file=join(home,'a2a/canvas.json'),raw=JSON.stringify({formatVersion:2,revision:1,suspendedMembers:[],teams:[{name:'stale',members:['session-stale']} ]})
  writeFileSync(file,raw);mkdirSync(file+'.lock');writeFileSync(file+'.lock/owner.json',JSON.stringify({pid:123,host:'prior',at:'2026-11-05T00:00:00Z'}))
  const a=await bootNode({name:'bootLock335',session:'bootLock335',team:'dsh',sessionNodes:true,home})
  try{
   for(let i=0;i<2;i++){
    const res=await fetch(a.baseUrl+'/__dsh_a2a/state');expect(res.status).toBe(200)
    const s=await res.json();expect(s.canvas.error).toContain('canvas lock held');expect(s.canvas.lock.owner.host).toBe('prior')
   }
   expect(readFileSync(file,'utf8')).toBe(raw)
  }finally{await a.dispose()}
 })
 it('#338 B1 externally changed canvas with stale members leaves repeated state operational',async()=>{
  const a=await bootNode({name:'external335',session:'external335',team:'dsh',agentId:id,sessionNodes:true})
  try{
   await post(a.baseUrl,'/__dsh_a2a/join',{id});await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'stale',id})
   const file=join(a.home,'a2a/canvas.json'),raw=readFileSync(file,'utf8');writeFileSync(file,raw+' ')
   const agent=a.agents.agent!;a.ctx.emit('agent/disposed',{agent});a.agents.agent=undefined
   writeFileSync(join(a.home,'a2a/joined.json'),JSON.stringify({sessions:[]}))
   // Inject the stale-join observation; do not run the legitimate leave path,
   // which would correctly persist canvas revocation before making this id stale.
   const missing=vi.spyOn(JoinedSessions.prototype,'has').mockReturnValue(false)
   try {
   for(let i=0;i<2;i++){
    const res=await fetch(a.baseUrl+'/__dsh_a2a/state');expect(res.status).toBe(200)
    expect((await res.json()).canvas.error).toContain('changed externally')
   }
   expect(readFileSync(file,'utf8')).toBe(raw+' ')
   }finally{missing.mockRestore()}
  }finally{await a.dispose()}
 })

 it('membership-specific foreign blob grants cannot use a suspended canvas slot',async()=>{
  const pair=generateKeyPairSync('ed25519'),remote='foreign/aaaaaaaa'
  const ghost=await ghostNode(signCard({name:'foreign',session:'foreign',team:'foreign',capabilities:{},expiresAt:Date.now()+60000},pair.privateKey))
  const a=await bootNode({name:'grant335',home:legacyHome([remote]),session:'grant335',team:'dsh',sessionNodes:true,peers:[ghost.baseUrl]})
  try{
   await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:remote})
   const staged=await fetch(a.baseUrl+'/__dsh_a2a/blob?to='+encodeURIComponent('dsh/canvas/ops')+'&name=x',{method:'POST',body:'grant'}).then(r=>r.json())
   const file=join(a.home,'a2a/canvas.json'),snapshot=JSON.parse(readFileSync(file,'utf8'))
   const target=a.baseUrl+'/a2a/blob?sha256='+staged.sha256+'&caller_session='+encodeURIComponent(remote)
   const request=()=>fetch(target,{headers:signOriginClaim({url:target,method:'GET'},{caller:'foreign',callerUrl:ghost.baseUrl,privateKey:pair.privateKey,now:Date.now(),unbound:false})})
   expect((await request()).status).toBe(200)
   await a.dispose()
   snapshot.revision++;snapshot.suspendedMembers=[{team:'ops',member:remote,localSessionId:'session-history',reason:'leave',at:new Date().toISOString(),token:'retained'}]
   writeFileSync(file,JSON.stringify(snapshot))
   const restarted=await bootNode({name:'grant335',session:'grant335',team:'dsh',sessionNodes:true,home:a.home,peers:[ghost.baseUrl]})
   try{
    const changed=restarted.baseUrl+'/a2a/blob?sha256='+staged.sha256+'&caller_session='+encodeURIComponent(remote)
    const response=await fetch(changed,{headers:signOriginClaim({url:changed,method:'GET'},{caller:'foreign',callerUrl:ghost.baseUrl,privateKey:pair.privateKey,now:Date.now(),unbound:false})})
    expect(response.status).toBe(403);expect((await response.json()).code).toBe('not-granted')
   }finally{await restarted.dispose()}
  }finally{await a.dispose();await ghost.close()}
 })

 it('suspended members are absent from published canvasOrg, effective counts and whoami',async()=>{
  const a=await bootNode({name:'auth335',home:legacyHome(),session:'auth335',team:'dsh',agentId:id,sessionNodes:true})
  try{
   await post(a.baseUrl,'/__dsh_a2a/join',{id});await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare})
   const staged=await fetch(a.baseUrl+'/__dsh_a2a/blob?to='+encodeURIComponent('dsh/canvas/ops')+'&name=x',{method:'POST',body:'grant payload'}).then(r=>r.json())
   const privateKey=createPrivateKey(readFileSync(join(a.home,'a2a/node-key.pem'),'utf8'))
   const signed=async(path:string)=>await fetch(a.baseUrl+path,{headers:signOriginClaim({url:a.baseUrl+path,method:'GET'},{caller:'dsh',callerUrl:a.baseUrl,privateKey,now:Date.now(),unbound:false})})
   const pull='/a2a/blob?sha256='+staged.sha256+'&caller_session='+encodeURIComponent(bare)
   expect((await signed(pull)).status).toBe(200)
   await post(a.baseUrl,'/__dsh_a2a/leave',{id});await post(a.baseUrl,'/__dsh_a2a/join',{id})
   // The host's own-zone canvas grant is deliberately host-wide in the existing
   // file protocol, not an individual membership proof; suspension does not change it.
   expect((await signed(pull)).status).toBe(200)
   const card=await signed('/.well-known/agent-card.json').then(r=>r.json())
   expect(card.canvasOrg.find((r:any)=>r.name==='ops').members).toEqual([])
   const who=await a.ctx.tools.get('a2a_whoami')!.execute({},runContext(a.agents.agent)) as any
   expect(who.teams.canvas).not.toContain('ops')
   const listed=await a.ctx.tools.get('a2a_teams')!.execute({},{signal:new AbortController().signal} as never) as any
   expect(listed.teams.find((r:any)=>r.team==='dsh/canvas/ops').memberCount).toBe(0)
  }finally{await a.dispose()}
 })

 it('records real collision inference warnings without counting state polling as use',async()=>{
  const pa=await reservePort(),pb=await reservePort()
  const a=await bootNode({name:'warnA',home:legacyHome(),session:'warnA',team:'dsh',agentId:id,sessionNodes:true,port:pa,peers:['http://127.0.0.1:'+pb],cardCacheTtlMs:60000})
  const b=await bootNode({name:'warnB',session:'warnB',team:'dsh',agentId:id,sessionNodes:true,port:pb,peers:[a.baseUrl],cardCacheTtlMs:60000})
  try{
   await post(a.baseUrl,'/__dsh_a2a/join',{id});await post(b.baseUrl,'/__dsh_a2a/join',{id})
   await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare})
   await a.ctx.tools.get('a2a_probe')!.execute({url:b.baseUrl},{signal:new AbortController().signal} as never)
   const before=await state(a.baseUrl)
   await route(a,'collision probe')
   const after=await state(a.baseUrl)
   expect(after.canvas.legacyCollisionWarnings).toBeGreaterThan(before.canvas.legacyCollisionWarnings)
   expect(after.canvas.legacyCollisionRecent).toContainEqual(expect.objectContaining({member:bare}))
   const polled=await state(a.baseUrl);expect(polled.canvas.legacyInferenceResolutions).toBe(after.canvas.legacyInferenceResolutions)
  }finally{await a.dispose();await b.dispose()}
 },20000)

 it('cold unilateral same-id8 peer survives cleanup; qualified foreign slot is never treated as ours',async()=>{
  const pa=await reservePort(),pb=await reservePort()
  const ah=tmpHome(),bh=tmpHome(),ak=preseedNodeKey(ah),bk=preseedNodeKey(bh),aq=bare+'@'+canvasOwnerFingerprint(ak),bq=bare+'@'+canvasOwnerFingerprint(bk)
  writeFileSync(join(ah,'a2a/canvas.json'),JSON.stringify({teams:[{name:'ops',members:[bare,bq,aq,id]}],memberOwners:{[bq]:bk,[aq]:ak}}))
  const a=await bootNode({name:'A335collision',home:ah,session:'A335collision',team:'dsh',agentId:id,sessionNodes:true,port:pa,peers:['http://127.0.0.1:'+pb]})
  const b=await bootNode({name:'B335collision',home:bh,session:'B335collision',team:'dsh',agentId:id,sessionNodes:true,port:pb})
  try{
   await post(a.baseUrl,'/__dsh_a2a/join',{id});await post(b.baseUrl,'/__dsh_a2a/join',{id})
   await post(b.baseUrl,'/__dsh_a2a/canvas',{action:'create',name:'b-marker'})
   const marker=await state(b.baseUrl),bfp=marker.canvas.teams[0].id.split('@')[1]
   await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'create',name:'ops'})
   const afp=(await state(a.baseUrl)).canvas.teams[0].id.split('@')[1]
   for(const member of [bare,bare+'@'+bfp,bare+'@'+afp,id])await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:member})
   const leave=await post(a.baseUrl,'/__dsh_a2a/leave',{id});expect(leave.status).toBe(200)
   const disk=JSON.parse(readFileSync(join(a.home,'a2a/canvas.json'),'utf8'))
   expect(disk.teams[0].members).toEqual([bare,bare+'@'+bfp])
   expect(disk.suspendedMembers).toEqual([expect.objectContaining({member:bare,reason:'leave'})])
   const s=await state(a.baseUrl);expect(s.canvas.suspendedMembersCount).toBe(1)
   expect(s.canvas.teams[0].members.map((m:any)=>m.id)).toEqual([bare+'@'+bfp])
  }finally{await a.dispose();await b.dispose()}
 })
 it('owner suspension action remains control-gated and readd cannot clear records',async()=>{
  const key='335-control',a=await bootNode({name:'key335',home:legacyHome(),session:'key335',team:'dsh',agentId:id,sessionNodes:true,apiKey:key})
  const keyed=async(path:string,body:unknown)=>await fetch(a.baseUrl+path,{method:'POST',headers:{'X-API-Key':key,'Content-Type':'application/json'},body:JSON.stringify(body)}).then(r=>r.json())
  try{
   await keyed('/__dsh_a2a/join',{id});await keyed('/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare});await keyed('/__dsh_a2a/leave',{id})
   const s=await fetch(a.baseUrl+'/__dsh_a2a/state',{headers:{'X-API-Key':key}}).then(r=>r.json()),request={action:'restore-suspended',name:'ops',id:bare,revision:s.canvas.revision,expected:s.canvas.suspendedMembers}
   expect((await post(a.baseUrl,'/__dsh_a2a/canvas',request)).status).toBe(401)
   const again=await keyed('/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare});expect(again.members).toEqual([])
   const disk=JSON.parse(readFileSync(join(a.home,'a2a/canvas.json'),'utf8'));expect(disk.suspendedMembers).toHaveLength(1)
   expect((await keyed('/__dsh_a2a/canvas',{...request,action:'delete-suspended'})).ok).toBe(true)
   expect(JSON.parse(readFileSync(join(a.home,'a2a/canvas.json'),'utf8')).teams[0].members).toEqual([])
  }finally{await a.dispose()}
 })
 for(const action of ['leave','remove','archive'])it(action+' suspends inferred bare slots, persists them and requires exact owner restore',async()=>{
  const a=await bootNode({name:'A335',home:legacyHome(),session:'A335-'+action,team:'dsh',agentId:id,sessionNodes:true})
  let restarted:Awaited<ReturnType<typeof bootNode>>|undefined
  let firstClose: Promise<void> | undefined
  // Leave time for fixture teardown if a loopback request stalls.
  const signal = AbortSignal.timeout(12_000)
  const send = (base: string, path: string, body: unknown) => post(base, path, body, signal)
  const readState = (base: string) => state(base, signal)
  try{
   await send(a.baseUrl,'/__dsh_a2a/join',{id})
   await send(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare})
   const before=await readState(a.baseUrl)
   expect(before.canvas.canvasLegacyBareMembers).toBe(true);expect(before.canvas.legacyBareMembers).toBe(1)
   const routed=await send(a.baseUrl,'/__dsh_a2a/dispatch',{team:'dsh/canvas/ops',message:'before leave'})
   expect(routed.body.ok).toBe(true)
   const used=await readState(a.baseUrl);expect(used.canvas.legacyInferenceResolutions).toBeGreaterThan(0)
   const poll=await readState(a.baseUrl);expect(poll.canvas.legacyInferenceResolutions).toBe(used.canvas.legacyInferenceResolutions)
   if(action==='leave')expect((await send(a.baseUrl,'/__dsh_a2a/leave',{id})).status).toBe(200)
   else if(action==='remove')expect((await send(a.baseUrl,'/__dsh_a2a/canvas',{action:'remove-member',name:'ops',id})).body.ok).toBe(true)
   else a.ctx.provide('workspaceRegistry',{archivedSessionIds:[id]} as never)
   const after=await readState(a.baseUrl)
   expect(after.canvas.suspendedMembersCount).toBe(1)
   expect(after.canvas.teams.find((t:any)=>t.name==='ops').members).toEqual([])
   expect(after.canvas.retainedMembers).toContainEqual(expect.objectContaining({team:'ops',member:bare,suspended:true}))
   const disk=JSON.parse(readFileSync(join(a.home,'a2a/canvas.json'),'utf8'))
   expect(disk.teams[0].members).toEqual([bare]);expect(disk.suspendedMembers[0].reason).toBe(action)
   await (firstClose ??= a.dispose())
   restarted=await bootNode({name:'A335',session:'A335-'+action,team:'dsh',agentId:id,sessionNodes:true,home:a.home})
   await send(restarted.baseUrl,'/__dsh_a2a/join',{id})
   await send(restarted.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare})
   expect((await send(restarted.baseUrl,'/__dsh_a2a/dispatch',{team:'dsh/canvas/ops',message:'after rejoin'})).body.ok).toBe(false)
   const current=await readState(restarted.baseUrl),records=current.canvas.suspendedMembers
   expect((await send(restarted.baseUrl,'/__dsh_a2a/canvas',{action:'restore-suspended',name:'ops',id:bare,revision:current.canvas.revision-1,expected:records})).body.ok).toBe(false)
   expect((await send(restarted.baseUrl,'/__dsh_a2a/canvas',{action:'restore-suspended',name:'ops',id:bare,revision:current.canvas.revision,expected:records})).body.ok).toBe(true)
   // This case covers restored delivery. Waiting for a final reply adds unrelated work.
   const restored = await restarted.ctx.tools.get('a2a_route')!.execute(
     { team: 'dsh/canvas/ops', message: 'owner restored', async: true }, { signal } as never,
   ) as { ok: boolean }
   expect(restored.ok, JSON.stringify(restored)).toBe(true)
   await vi.waitFor(() => expect(restarted!.steered.map(steerText).filter(text => text.includes('owner restored'))).toHaveLength(1))
  } finally {
   await Promise.all([firstClose ??= a.dispose(), restarted?.dispose()])
  }
 },20_000)
 it('failed durable suspension refuses leave, keeps join and cannot serve canvas rows',async()=>{
  const a=await bootNode({name:'A335fail',home:legacyHome(),session:'A335fail',team:'dsh',agentId:id,sessionNodes:true})
  try{
   await post(a.baseUrl,'/__dsh_a2a/join',{id});await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare})
   const file=join(a.home,'a2a/canvas.json'),original=readFileSync(file,'utf8');writeFileSync(file,original+' ')
   expect((await post(a.baseUrl,'/__dsh_a2a/leave',{id})).status).toBe(503)
   expect((await a.ctx.tools.get('a2a_whoami')!.execute({},runContext(a.agents.agent)) as any).node.joined).toBe(true)
   expect((await post(a.baseUrl,'/__dsh_a2a/dispatch',{team:'dsh/canvas/ops',message:'must refuse'})).body.ok).toBe(false)
   expect(readFileSync(file,'utf8')).toBe(original+' ')
  }finally{await a.dispose()}
 })
 it('closed legacy window excludes raw bare rows without deleting them',async()=>{
  const a=await bootNode({name:'closed335',home:legacyHome(),session:'closed335',team:'dsh',agentId:id,sessionNodes:true,canvasLegacyBareMembers:false})
  try{
   await post(a.baseUrl,'/__dsh_a2a/join',{id});await post(a.baseUrl,'/__dsh_a2a/canvas',{action:'add-member',name:'ops',id:bare})
   expect((await post(a.baseUrl,'/__dsh_a2a/dispatch',{team:'dsh/canvas/ops',message:'closed'})).body.ok).toBe(false)
   expect(JSON.parse(readFileSync(join(a.home,'a2a/canvas.json'),'utf8')).teams[0].members).toEqual([bare])
   expect((await state(a.baseUrl)).canvas.legacyInferredMembers).toBe(0)
  }finally{await a.dispose()}
 })
})
