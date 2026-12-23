import { describe,it,expect,vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync,writeFileSync } from 'node:fs'
import { TaskLedger } from '../../src/task-ledger.ts'
import { ReconciliationReminders } from '../../src/reconciliation-reminders.ts'
import { REMINDER_MIN_MS,REMINDER_LONG_MS } from '../../src/reconciliation-state.ts'
function fixture(){let now=1_000_000;const file=join(mkdtempSync(join(tmpdir(),'reminder-state-')),'tasks.json'),ledger=new TaskLedger(file,{now:()=>now,staleTtlMs:10*86400000}),target={id:'target',status:'idle'},sender={id:'sender',status:'idle'},steer=vi.fn(),warn=vi.fn();const controller=new ReconciliationReminders({ledger,agents:()=>[target,sender],resolve:()=>target,sender:row=>row.peer==='local'?sender:undefined,available:()=>true,followup:steer,now:()=>now,warn});ledger.track('job','beta/aaaaaaaa','local',undefined,'original', {kind:'session',id:'alpha/bbbbbbbb'});return{ledger,file,target,sender,steer,warn,controller,advance:(ms:number)=>{now+=ms}}}
describe('#351 observation-only persistence',()=>{
 it('delivery-blocked notice is persisted once across restart and never consumes a reminder budget or exposes receipt bytes',()=>{
  const f=fixture();f.ledger.markAnswered('job','beta/aaaaaaaa');f.controller.scan();expect(f.steer).toHaveBeenCalledOnce();expect(f.steer.mock.calls[0]![1]).toContain('[A2A receipt delivery blocked]');expect(f.steer.mock.calls[0]![1]).toContain('legacy-unknown');expect(f.ledger.reminderState('job')?.attempts).toBe(0)
  const ledger=new TaskLedger(f.file,{now:()=>1_000_000+3*REMINDER_LONG_MS}),followup=vi.fn(),controller=new ReconciliationReminders({ledger,agents:()=>[f.target],resolve:()=>f.target,sender:()=>undefined,followup,warn:vi.fn(),now:()=>1_000_000+3*REMINDER_LONG_MS});controller.scan();expect(followup).not.toHaveBeenCalled();expect(ledger.list()).toHaveLength(1);expect(ledger.archive()).toEqual([])
 })

 it('does not ask an answered receipt-undelivered target to do the work or send the receipt again',()=>{
  const f=fixture();f.ledger.markAnswered('job','beta/aaaaaaaa');f.controller.scan();f.advance(REMINDER_LONG_MS);f.controller.scan();
  expect(f.steer.mock.calls.some(([,text])=>String(text).startsWith('[A2A reconciliation reminder]'))).toBe(false)
  expect(f.ledger.find('job')).toMatchObject({status:'pending',receiptDelivery:'receipt-undelivered'});expect(f.ledger.archive()).toEqual([])
 })
 it('does not warn the sender that an already answered target has ignored multiple reminders',()=>{
  const f=fixture();f.controller.scan();f.advance(REMINDER_MIN_MS);f.controller.scan();f.advance(600000);f.controller.scan();f.ledger.markAnswered('job','beta/aaaaaaaa');f.advance(1800000);f.controller.scan();
  expect(f.steer.mock.calls.some(([,text])=>String(text).includes('目标已多次提醒仍欠正式回执'))).toBe(false)
  expect(f.ledger.reminderState('job')?.attempts).toBe(3)
 })

 it('sends one local sender warning after three reminders and continues long reminders, never when sender is busy',()=>{
  const f=fixture();f.controller.scan();f.advance(REMINDER_MIN_MS);f.controller.scan();f.advance(600000);f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(3)
  f.sender.status='running';f.advance(1800000);f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(3);expect(f.ledger.reminderState('job')!.noticeAttemptedAt).toBeUndefined()
  f.sender.status='idle';f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(4);expect(f.steer.mock.calls[3]![1]).toContain('[A2A reconciliation notice]');expect(f.ledger.reminderState('job')!.notifiedAt).toBeDefined()
  f.advance(REMINDER_LONG_MS);f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(5);expect(f.steer.mock.calls[4]![1]).toContain('[A2A reconciliation reminder]');expect(f.ledger.list()).toHaveLength(1);expect(f.ledger.archive()).toEqual([])
 })
 it('a reentrant idle scan cannot duplicate a reserved task and stop prevents further work',()=>{
  const f=fixture();f.steer.mockImplementation(()=>f.controller.scan());f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(1);expect(f.ledger.reminderState('job')?.attempts).toBe(1);f.advance(REMINDER_LONG_MS);f.controller.stop();f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(1)
 })
 it('busy-after-reserve restores the previous attempt and throttle without steering',()=>{
  const f=fixture(),original=f.ledger.saveReminders.bind(f.ledger);let first=true
  vi.spyOn(f.ledger,'saveReminders').mockImplementation((u,s)=>{original(u,s);if(first){first=false;f.target.status='running'}})
  f.controller.scan();expect(f.steer).not.toHaveBeenCalled();expect(f.ledger.reminderState('job')).toBeUndefined();expect(f.ledger.reminderSessionAt('target')).toBeUndefined()
  f.target.status='idle';f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(1);expect(f.ledger.reminderState('job')?.attempts).toBe(1)
 })
 it('malformed restored metadata waits two hours then resumes, preserving debt and recovery deadline across restart',()=>{
  const f=fixture();f.controller.scan();const snapshot=JSON.parse(readFileSync(f.file,'utf8'));snapshot.reconciliationReminders.job.attempts='bad';writeFileSync(f.file,JSON.stringify(snapshot))
  let now=1_000_000;let restored=new TaskLedger(f.file,{now:()=>now,staleTtlMs:10*86400000});const send=vi.fn()
  const make=()=>new ReconciliationReminders({ledger:restored,agents:()=>[f.target],resolve:()=>f.target,sender:()=>undefined,available:()=>true,followup:send,warn:vi.fn(),now:()=>now})
  let c=make();c.scan();expect(send).not.toHaveBeenCalled();expect(restored.list()).toHaveLength(1)
  expect(restored.reminderState('job')).toMatchObject({attempts:3,deliveredCount:0,nextAt:now+REMINDER_LONG_MS,lastResult:'unknown',diagnostic:'metadata-reset'})
  const deadline=restored.reminderState('job')!.nextAt;now+=REMINDER_LONG_MS-1;restored=new TaskLedger(f.file,{now:()=>now,staleTtlMs:10*86400000});c=make();c.scan();expect(send).not.toHaveBeenCalled();expect(restored.reminderState('job')!.nextAt).toBe(deadline)
  now++;c.scan();expect(send).toHaveBeenCalledTimes(1);expect(restored.reminderState('job')).toMatchObject({attempts:4,deliveredCount:1,diagnostic:'metadata-reset'});expect(restored.list()).toHaveLength(1);expect(restored.find('job')?.answeredAt).toBeUndefined();expect(restored.archive()).toEqual([])
 })
 it('validation errors cannot mutate session throttles or preceding reminder entries',()=>{
  const f=fixture();f.controller.scan();const before=readFileSync(f.file,'utf8'),old=f.ledger.reminderState('job');expect(()=>f.ledger.saveReminders([{taskId:'job',state:{...old!,attempts:-1}}],{id:'target',at:99999})).toThrow('invalid reminder');expect(f.ledger.reminderState('job')).toEqual(old);expect(readFileSync(f.file,'utf8')).toBe(before)
 })
 it('a failed steer remains visible and reserves a future retry, not a successful reminder',()=>{
  const f=fixture();f.steer.mockImplementationOnce(()=>{throw Error('unavailable')});expect(()=>f.controller.scan()).not.toThrow();expect(f.ledger.reminderState('job')).toMatchObject({attempts:1,deliveredCount:0,lastResult:'failed'});expect(f.warn).toHaveBeenCalled();f.advance(REMINDER_MIN_MS);f.controller.scan();expect(f.ledger.reminderState('job')).toMatchObject({attempts:2,deliveredCount:1,lastResult:'delivered'})
 })
 it('a task that was handed on is reminded of at the pace it had, whoever has it now',()=>{
  const f=fixture();f.controller.scan();f.target.id='replacement';f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(1)
  f.advance(REMINDER_MIN_MS);f.controller.scan();expect(f.steer).toHaveBeenCalledTimes(2);expect(f.ledger.reminderState('job')).toMatchObject({targetId:'replacement',attempts:2})
 })
 it('says once that a receipt is held back also when the record of the reminders was damaged',()=>{
  const f=fixture();f.controller.scan();f.ledger.markAnswered('job','beta/aaaaaaaa');const snapshot=JSON.parse(readFileSync(f.file,'utf8'));snapshot.reconciliationReminders.job.attempts='bad';writeFileSync(f.file,JSON.stringify(snapshot))
  const now=1_000_000+REMINDER_LONG_MS,ledger=new TaskLedger(f.file,{now:()=>now,staleTtlMs:10*86400000}),followup=vi.fn(),controller=new ReconciliationReminders({ledger,agents:()=>[f.target],resolve:()=>f.target,sender:()=>undefined,available:()=>true,followup,warn:vi.fn(),now:()=>now})
  controller.scan();controller.scan();expect(followup.mock.calls.map(([,text])=>String(text).slice(0,31))).toEqual(['[A2A receipt delivery blocked] '])
 })
})
