import { describe,it,expect,vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync,writeFileSync } from 'node:fs'
import { mkdtempSync } from '../temp-dirs.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { ReconciliationReminders } from '../../src/reconciliation-reminders.ts'
import { ReceiptOutbox, RECEIPT_UNLOADED_RETRY_MS, receiptBirth,receiptTransportId,receiptPayloadHash,parseReceiptOutbox,type ReceiptOutboxRecord } from '../../src/receipt-outbox.ts'
function fixture(){
 let now=1_000_000
 const file=join(mkdtempSync(join(tmpdir(),'receipt-outbox-')),'tasks.json'),ledger=new TaskLedger(file,{now:()=>now}),target='alpha/bbbbbbbb',author='beta/aaaaaaaa',text='[A2A receipt] task job completed with original words'
 ledger.track('job',author,'local','ctx','original work',{kind:'session',id:target},{receiverSessionId:'session-author'})
 const make=():ReceiptOutboxRecord=>{const row={version:1 as const,taskId:'job',authorId:'session-author',authorTeam:author,target,text,transportId:receiptTransportId('job',target,text),caller:author,payer:author,localKey:'key',birth:receiptBirth(ledger.find('job')!),lane:{kind:'local-session' as const,sessionId:'session-caller'},contextId:'ctx',createdAt:now,deadline:now+23*60*60_000,attempts:0,nextAt:now,phase:'ready' as const};return {...row,payloadHash:receiptPayloadHash(row)}}
 const deliver=vi.fn(async()=>({confirmed:true as const})),validate=vi.fn(async()=>({ok:true as const})),notify=vi.fn(),schedule=vi.fn(),warn=vi.fn(),settle=vi.fn((record:ReceiptOutboxRecord)=>{ledger.resolveFromMessage(record.text);return true})
 const deps={ledger,validate,deliver,settle,notify,schedule,warn,now:()=>now}
 return {file,ledger,make,deliver,validate,notify,schedule,warn,settle,deps,worker:new ReceiptOutbox(deps),advance:(ms:number)=>{now+=ms}}
}
// TaskLedger persists with file+dir fsync on every mutation; capacity loops perform 126–150 fsyncs and can exceed Vitest's 5s default under disk I/O contention.
const FSYNC_LOOP_TIMEOUT_MS=20_000
const SINGLEFLIGHT_TIMEOUT_MS=15_000
describe('authored receipt return outbox',()=>{
 it('F2 caller dispatch reservation survives restart and cannot be reused to authorize a new POST',()=>{
  const f=fixture();f.ledger.reserveDispatch('outgoing','a'.repeat(64));const raw=JSON.parse(readFileSync(f.file,'utf8'));expect(raw.dispatchReservations).toEqual([{taskId:'outgoing',fingerprint:'a'.repeat(64),createdAt:1_000_000}])
  const restored=new TaskLedger(f.file,{now:()=>1_000_000});expect(()=>restored.reserveDispatch('outgoing','a'.repeat(64))).toThrow('reconcile original task');expect(()=>restored.reserveDispatch('outgoing','b'.repeat(64))).toThrow('identity conflict')
  restored.track('outgoing','remote/aaaaaaaa','https://original.test');expect(restored.find('outgoing')).toBeDefined();restored.releaseDispatch('outgoing');expect(JSON.parse(readFileSync(f.file,'utf8')).dispatchReservations??[]).toEqual([])
 })
 it('F2 damaged caller reservation cannot authorize later dispatch',()=>{
  const f=fixture();f.ledger.reserveDispatch('outgoing','a'.repeat(64));const raw=JSON.parse(readFileSync(f.file,'utf8'));raw.dispatchReservations[0].fingerprint='';writeFileSync(f.file,JSON.stringify(raw));const restored=new TaskLedger(f.file,{now:()=>1_000_000});expect(()=>restored.reserveDispatch('new','b'.repeat(64))).toThrow('damaged');expect(restored.list()).toHaveLength(1)
 })

 it('F2 preserves full return through capacity pressure, dead TTL, archive churn and restart',()=>{
  const f=fixture(),receipt=f.make();f.ledger.prepareReceipt(receipt)
  for(let i=0;i<150;i++)f.ledger.track('other-'+i,'beta/aaaaaaaa','peer')
  expect(f.ledger.find('job')).toMatchObject({status:'pending',receiptDelivery:'receipt-undelivered'});expect(f.ledger.receiptFor('job')!.text).toBe(receipt.text)
  expect(f.ledger.archive().some(r=>r.taskId==='job')).toBe(false);f.advance(25*60*60_000);f.ledger.list()
  expect(JSON.parse(readFileSync(f.file,'utf8')).receiptOutbox[0].text).toBe(receipt.text)
  f.advance(8*24*60*60_000);expect(f.ledger.list().map(row=>[row.taskId,row.status])).toEqual([['job','dead']]);expect(JSON.parse(readFileSync(f.file,'utf8')).receiptOutbox[0].text).toBe(receipt.text)
  const restored=new TaskLedger(f.file,{now:()=>1_000_000+25*60*60_000});expect(restored.find('job')?.status).toBe('dead');expect(restored.receiptObservation('job')).toMatchObject({receiptRecovery:{state:'retained'}})
  restored.cancel('job');expect(restored.receipts()).toEqual([])
 },FSYNC_LOOP_TIMEOUT_MS)
 it('F2 refuses new work when all slots protect undelivered results without changing disk or counters',()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make())
  for(let i=1;i<64;i++){const id='protected-'+i;f.ledger.track(id,'beta/aaaaaaaa','local','ctx','work',{kind:'session',id:'alpha/bbbbbbbb'},{receiverSessionId:'session-author'});const text='[A2A receipt] task '+id+' original full result',record={...f.make(),taskId:id,text,birth:receiptBirth(f.ledger.find(id)!),transportId:receiptTransportId(id,'alpha/bbbbbbbb',text)};f.ledger.prepareReceipt({...record,payloadHash:receiptPayloadHash(record)})}
  const before=readFileSync(f.file,'utf8');expect(()=>f.ledger.track('overflow','beta/aaaaaaaa','peer')).toThrow('receipt-protected');expect(readFileSync(f.file,'utf8')).toBe(before);expect(f.ledger.list()).toHaveLength(64);expect(f.ledger.receipts()).toHaveLength(64)
 },FSYNC_LOOP_TIMEOUT_MS)
 it('F3a rejects lane-only URL, key or full-session changes with unchanged payload digest',()=>{
  const f=fixture(),original=f.make()
  for(const lane of [{kind:'local-session',sessionId:'different'},{kind:'local-cli',key:'different'},{kind:'peer',url:'https://other.example',key:'different'}])expect(parseReceiptOutbox({...original,lane})).toBeUndefined()
  f.ledger.prepareReceipt(original);const saved=JSON.parse(readFileSync(f.file,'utf8'));saved.receiptOutbox[0].lane.sessionId='different';writeFileSync(f.file,JSON.stringify(saved));const restored=new TaskLedger(f.file,{now:()=>1_000_000});expect(()=>restored.receipts()).toThrow('corrupt');expect(restored.list()).toHaveLength(1)
 })
 it('F3a refuses restore if original callerKey disappeared despite an intact retained receipt',()=>{
  const f=fixture(),key='original-carrier-key';f.ledger.reserveDelivery({version:1,taskId:'job',sessionId:'session-author',messageId:'original-delivery',fingerprint:'a'.repeat(64),callerKey:key,createdAt:1_000_000,state:'claimed',taskExpected:true});const record={...f.make(),sourceKey:key,birth:receiptBirth(f.ledger.find('job')!,key)};f.ledger.prepareReceipt({...record,payloadHash:receiptPayloadHash(record)});const saved=JSON.parse(readFileSync(f.file,'utf8'));delete saved.taskDeliveries[0].callerKey;writeFileSync(f.file,JSON.stringify(saved));const restored=new TaskLedger(f.file,{now:()=>1_000_000});expect(()=>restored.receipts()).toThrow('corrupt');expect(restored.list()).toHaveLength(1)
 })

 it('cannot recreate authored bytes for a legacy answered debt even when a new caller supplies matching prose',()=>{
  const f=fixture();f.ledger.markAnswered('job','beta/aaaaaaaa');const before=readFileSync(f.file,'utf8');expect(()=>f.ledger.prepareReceipt(f.make())).toThrow('legacy answered');expect(readFileSync(f.file,'utf8')).toBe(before)
 })
 it('a ready-to-send commit failure preserves debt, emits no transport and can recover storage without a duplicate',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());const update=f.ledger.updateReceipt.bind(f.ledger),spy=vi.spyOn(f.ledger,'updateReceipt').mockImplementationOnce(()=>{throw Error('rename failed')})
  expect(await f.worker.send('job')).toMatchObject({confirmed:false,code:'RECEIPT_STORAGE_UNAVAILABLE'});expect(f.deliver).not.toHaveBeenCalled();expect(f.ledger.find('job')?.answeredAt).toBe(1_000_000);spy.mockImplementation(update);await f.worker.scan();expect(f.deliver).toHaveBeenCalledOnce()
 })
 it('failed post-send settlement keeps sending and only reconciles the original transport',async()=>{
  const f=fixture(),originalTransport=f.make().transportId;f.ledger.prepareReceipt(f.make());f.settle.mockImplementationOnce(()=>{throw Error('disk unavailable after remote ack')});await f.worker.send('job');expect(f.ledger.receiptFor('job')?.phase).toBe('sending');f.advance(1000);await f.worker.scan();expect(f.deliver).toHaveBeenCalledTimes(2);expect(f.deliver.mock.calls[0]![1]).toBe(false);expect(f.deliver.mock.calls[1]![1]).toBe(true);expect(f.deliver.mock.calls[1]![0].transportId).toBe(originalTransport)
 })
 it('an unavailable route never turns an unknown sending checkpoint back into dispatch permission',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.deliver.mockResolvedValueOnce({confirmed:false,code:'RECEIPT_ACCEPTANCE_UNKNOWN',retry:true,unknown:true} as never);await f.worker.send('job');f.advance(1000);f.validate.mockResolvedValueOnce({ok:false,code:'RECEIPT_ROUTE_UNAVAILABLE',retry:true} as never);await f.worker.scan();expect(f.ledger.receiptFor('job')?.phase).toBe('sending');f.advance(2*60*60_000);await f.worker.scan();expect(f.deliver.mock.calls[1]![1]).toBe(true)
 })
 it('context drift after validation cannot dispatch and deadline is rechecked after awaits',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.validate.mockImplementationOnce(async()=>{f.advance(23*60*60_000);return {ok:true}});await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.ledger.find('job')?.status).toBe('pending')
 })

 it('atomically preserves the full authored receipt and answer, never public row payload',()=>{
  const f=fixture(),receipt=f.make();f.ledger.prepareReceipt(receipt)
  expect(f.ledger.find('job')).toMatchObject({status:'pending',answeredAt:1_000_000,receiptDelivery:'receipt-undelivered'})
  expect(f.ledger.find('job')).not.toHaveProperty('text')
  const saved=JSON.parse(readFileSync(f.file,'utf8'));expect(saved.receiptOutbox[0]).toEqual(receipt)
  const restored=new TaskLedger(f.file,{now:()=>1_000_000});expect(restored.receiptFor('job')).toEqual(receipt)
  receipt.text='changed';expect(restored.receiptFor('job')!.text).toContain('original words')
 })
 it('refuses changed text, target, author, task birth and nonterminal receipt without changing disk',()=>{
  const f=fixture(),receipt=f.make();f.ledger.prepareReceipt(receipt);const before=readFileSync(f.file,'utf8')
  for(const patch of [{text:'[A2A receipt] task job changed'},{target:'other/cccccccc'},{authorId:'other'},{birth:'0'.repeat(64)}]){
   const next={...receipt,...patch};next.transportId=receiptTransportId(next.taskId,next.target,next.text);expect(()=>f.ledger.prepareReceipt(next)).toThrow()
  }
  expect(readFileSync(f.file,'utf8')).toBe(before)
  expect(parseReceiptOutbox({...receipt,text:'[A2A receipt] task job acknowledged\n{"disposition":"acknowledged"}'})).toBeUndefined()
 })
 it('legacy answered rows without authored bytes cannot be replayed or reconstructed',async()=>{
  const f=fixture();f.ledger.markAnswered('job','beta/aaaaaaaa');await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.ledger.receiptFor('job')).toBeUndefined();expect(f.ledger.list()).toHaveLength(1)
 })
 it('singleflight starts before first async validation and returns exactly one delivery',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());let release!:()=>void,markEntered!:()=>void
  const entered=new Promise<void>(r=>{markEntered=r})
  f.validate.mockImplementationOnce(async()=>{const done=new Promise<void>(r=>{release=r});markEntered();await done;return {ok:true}})
  const a=f.worker.send('job'),b=f.worker.send('job');await entered;release();expect(await a).toEqual({confirmed:true});expect(await b).toEqual({confirmed:true});expect(f.deliver).toHaveBeenCalledTimes(1);expect(f.ledger.archive()).toHaveLength(1)
 },SINGLEFLIGHT_TIMEOUT_MS)
 it('marks sending before effects and a restart reconciles the same transport without rerunning work',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.deliver.mockImplementationOnce(async record=>{const saved=JSON.parse(readFileSync(f.file,'utf8'));expect(saved.receiptOutbox[0]).toMatchObject({phase:'sending',transportId:record.transportId});return {confirmed:false,code:'RECEIPT_ACCEPTANCE_UNKNOWN',retry:true,unknown:true} as never})
  await f.worker.send('job');f.advance(1000)
  const ledger=new TaskLedger(f.file,{now:()=>1_001_000}),deliver=vi.fn(async()=>({confirmed:true as const})),settle=vi.fn((r:ReceiptOutboxRecord)=>{ledger.resolveFromMessage(r.text);return true})
  const restored=new ReceiptOutbox({...f.deps,ledger,deliver,settle,now:()=>1_001_000});await restored.scan();expect(deliver).toHaveBeenCalledTimes(1);expect(deliver.mock.calls[0]![1]).toBe(true);expect(deliver.mock.calls[0]![0].transportId).toBe(f.make().transportId);expect(ledger.archive()).toHaveLength(1)
 })
 it('route unavailable schedules long delay, sends one nonreceipt notice, and original result stays owed',async()=>{
  const f=fixture(),nowhere={...f.make(),lane:{kind:'unresolved' as const}};f.ledger.prepareReceipt({...nowhere,payloadHash:receiptPayloadHash(nowhere)});f.validate.mockResolvedValue({ok:false,code:'RECEIPT_ROUTE_UNAVAILABLE',retry:true} as never)
  await f.worker.scan();await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.notify).toHaveBeenCalledTimes(1);expect(f.schedule).toHaveBeenCalledWith(2*60*60_000);expect(f.ledger.find('job')?.status).toBe('pending');expect(f.ledger.archive()).toEqual([])
 })
 it.each([['RECEIPT_ROUTE_UNAVAILABLE','session-caller','session-author'],['RECEIPT_AUTHOR_UNAVAILABLE','session-author','session-caller']])('%s: what waits for a session of this host goes out as soon as that one is loaded, or is tried again after ten minutes',async(code,awaited,other)=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.validate.mockResolvedValue({ok:false,code,retry:true} as never)
  await f.worker.scan();expect(f.schedule.mock.calls).toEqual([[RECEIPT_UNLOADED_RETRY_MS]])
  f.advance(RECEIPT_UNLOADED_RETRY_MS-1);await f.worker.scan();expect(f.validate).toHaveBeenCalledTimes(1);f.advance(1);await f.worker.scan();expect(f.validate).toHaveBeenCalledTimes(2)
  f.validate.mockResolvedValue({ok:true});f.worker.loaded(other);await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled()
  f.worker.loaded(awaited);await vi.waitFor(()=>{expect(f.ledger.archive()).toHaveLength(1)});expect(f.deliver).toHaveBeenCalledTimes(1)
 })
 it('revocation, changed identity or terminal refusal blocks without falling back to owner',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.validate.mockResolvedValue({ok:false,code:'RECEIPT_AUTHORITY_CHANGED',retry:false} as never);await f.worker.scan();f.advance(3*60*60_000);await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.ledger.receiptFor('job')?.phase).toBe('blocked');expect(f.ledger.list()).toHaveLength(1)
 })
 it('expired replay window stops without settlement and cancellation removes due work',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.advance(23*60*60_000);await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.ledger.receiptFor('job')?.code).toBe('RECEIPT_REPLAY_WINDOW_ENDED');f.ledger.cancel('job');expect(f.ledger.receipts()).toEqual([])
 })
 it('an unresolved lane stopped before its first send still restores: a refusal, and the window ending',async()=>{
  for(const stop of ['refused','window'] as const){
   const f=fixture(),record={...f.make(),lane:{kind:'unresolved' as const}}
   f.ledger.prepareReceipt({...record,payloadHash:receiptPayloadHash(record)})
   if(stop==='refused')f.validate.mockResolvedValue({ok:false,code:'RECEIPT_AUTHORITY_CHANGED',retry:false} as never);else f.advance(23*60*60_000)
   await f.worker.scan()
   expect(f.ledger.receiptFor('job')).toMatchObject({phase:'blocked',attempts:0,lane:{kind:'unresolved'}})
   expect(new TaskLedger(f.file,{now:f.deps.now}).receipts()).toEqual([f.ledger.receiptFor('job')])
  }
 })
 it('a record sent on an unresolved lane still refuses the outbox on restore',async()=>{
  const f=fixture(),record={...f.make(),lane:{kind:'unresolved' as const}}
  f.ledger.prepareReceipt({...record,payloadHash:receiptPayloadHash(record)})
  f.deliver.mockResolvedValue({confirmed:false,code:'RECEIPT_RETURN_PROOF_MISSING',retry:false} as never)
  await f.worker.scan()
  expect(f.ledger.receiptFor('job')).toMatchObject({phase:'blocked',attempts:1,lane:{kind:'unresolved'}})
  expect(()=>new TaskLedger(f.file,{now:f.deps.now}).receipts()).toThrow('corrupt')
 })
 it('a refused outbox stays whole on disk, and the next load checks it again',()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make())
  for(const taskId of ['second','third']){
   f.ledger.track(taskId,'beta/aaaaaaaa','local','ctx','original work',{kind:'session',id:'alpha/bbbbbbbb'},{receiverSessionId:'session-author'})
   const text=`[A2A receipt] task ${taskId} completed`,row={...f.make(),taskId,text,transportId:receiptTransportId(taskId,'alpha/bbbbbbbb',text),birth:receiptBirth(f.ledger.find(taskId)!)}
   f.ledger.prepareReceipt({...row,payloadHash:receiptPayloadHash(row)})
  }
  const good=JSON.parse(readFileSync(f.file,'utf8')),bad=structuredClone(good);bad.receiptOutbox[1].text='corrupt';writeFileSync(f.file,JSON.stringify({...bad,receiptOutbox:[...bad.receiptOutbox,null]}))
  const ledger=new TaskLedger(f.file,{now:f.deps.now});expect(()=>ledger.receipts()).toThrow('corrupt')
  ledger.track('other','beta/cccccccc','local','ctx-other','other work',{kind:'session',id:'alpha/dddddddd'},{receiverSessionId:'session-other'})
  const written=JSON.parse(readFileSync(f.file,'utf8'));expect([written.receiptOutboxRestoreError,written.receiptOutbox]).toEqual([true,bad.receiptOutbox])
  writeFileSync(f.file,JSON.stringify({...written,receiptOutbox:good.receiptOutbox}))
  expect(new TaskLedger(f.file,{now:f.deps.now}).receipts()).toEqual(f.ledger.receipts())
 })
 it('corrupt receipt persistence never drops debt or authorizes a fallback replay',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());const snapshot=JSON.parse(readFileSync(f.file,'utf8'));snapshot.receiptOutbox[0].text='corrupt';writeFileSync(f.file,JSON.stringify(snapshot));const ledger=new TaskLedger(f.file,{now:()=>1_000_000});expect(()=>ledger.receipts()).toThrow('corrupt');expect(ledger.list()).toHaveLength(1);const worker=new ReceiptOutbox({...f.deps,ledger});await worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.warn).toHaveBeenCalled()
 })
 /** The sessions `ids`, told by the reminders over `ledger`: each hears of the rows whose receiver it is. */
 const seats=(ledger:TaskLedger,ids:readonly string[])=>{
  const agents=ids.map(id=>({id,status:'idle'})),told:Array<[string,string]>=[]
  const reminders=new ReconciliationReminders({ledger,agents:()=>agents,resolve:row=>agents.find(agent=>agent.id===row.receiverSessionId),sender:()=>undefined,available:()=>true,followup:(agent,text)=>{told.push([String(agent.id),text])},now:()=>1_000_000,warn:vi.fn()} as never)
  return {reminders,told}
 }
 it.each([{retry:true},{retry:false}])('its session hears nothing while a receipt is on its first way out, and once when it could not be delivered: %o',async({retry})=>{
  const f=fixture(),{reminders,told}=seats(f.ledger,['session-author']);f.ledger.prepareReceipt(f.make());f.notify.mockImplementation(()=>reminders.scan())
  reminders.scan();f.deliver.mockImplementationOnce((async()=>{reminders.scan();expect(told).toEqual([]);return {confirmed:false,code:'RECEIPT_ROUTE_UNAVAILABLE',retry}}) as never)
  expect(await f.worker.send('job')).toMatchObject({confirmed:false});reminders.scan()
  expect(told).toEqual([['session-author',expect.stringMatching(new RegExp('^\\[A2A receipt delivery blocked\\].*state '+(retry?'retained':'blocked'),'s'))]])
 })
 it('every session with a stuck receipt hears of it when the stored receipts are damaged (#1651 review)',()=>{
  const f=fixture();f.ledger.track('job2','beta/cccccccc','local','ctx','work',{kind:'session',id:'alpha/bbbbbbbb'},{receiverSessionId:'session-second'})
  const text='[A2A receipt] task job2 done',second={...f.make(),taskId:'job2',authorId:'session-second',authorTeam:'beta/cccccccc',caller:'beta/cccccccc',payer:'beta/cccccccc',text,transportId:receiptTransportId('job2','alpha/bbbbbbbb',text),birth:receiptBirth(f.ledger.find('job2')!)}
  f.ledger.prepareReceipt(f.make());f.ledger.prepareReceipt({...second,payloadHash:receiptPayloadHash(second)})
  const saved=JSON.parse(readFileSync(f.file,'utf8'));saved.receiptOutbox[0].lane.sessionId='different';writeFileSync(f.file,JSON.stringify(saved))
  const {reminders,told}=seats(new TaskLedger(f.file,{now:()=>1_000_000}),['session-author','session-second']);reminders.scan();reminders.scan()
  expect(told.sort()).toEqual(['session-author','session-second'].map(id=>[id,expect.stringMatching(/^\[A2A receipt delivery blocked\].*state corrupt/s)]))
 })
 it('stop during validation refuses further sends and never destroys pending debt',async()=>{
  const f=fixture();f.ledger.prepareReceipt(f.make());f.validate.mockImplementationOnce(async()=>{f.worker.stop();return {ok:true}});await f.worker.scan();expect(f.deliver).not.toHaveBeenCalled();expect(f.ledger.list()).toHaveLength(1)
 })
})
