import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { admittedReceipt, answersOurs, createDirectForward, ForwardBirths, forwardReceiptBasis, receiptBypassLimitsFrom, RECEIPT_BYPASS_DEFAULTS, remoteCliRefusalNext, type ReceiptBypassLimits, teamReceiptBasis, type DirectForwardDeps, type ForwardRequest } from '../../src/direct-forward.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { formatReceipt } from '../../src/receipt.ts'
import {receiptBirth,receiptPayloadHash,receiptTransportId,type ReceiptOutboxRecord} from '../../src/receipt-outbox.ts'
import { checkGuardAtIngress, DEFAULT_HOP_BUDGET } from '../../src/recursion-guard.ts'
import type { A2aPeerCard, A2aRouteResult } from '../../src/types.ts'
const request: ForwardRequest = { team: 'beta/01234567', caller: 'ops-cli/a1b2c3d4e5f60718', taskId: 'direct-fwd', message: 'hello', contextId: 'ctx', noWait: true, localCliProof: true, guarded: false }
const ok: A2aRouteResult = { ok: true, team: request.team, reply: '', task_id: request.taskId, context_id: 'ctx', task_status: 'TASK_STATE_DELIVERED' }
function fixture(results: A2aRouteResult[] = [ok]) {
  const ledger = new TaskLedger('')
  const sent: Array<{ url: string; request: ForwardRequest; guard: string }> = []
  const deps: DirectForwardDeps = { births: new ForwardBirths(), enabled: () => true, isolated: () => false, deposited: () => true, scope: async () => ({ ok: true }),
    candidates: async () => ({ urls: results.map((_, i) => 'https://peer' + i + '.test'), card: async () => ({ publicKey: 'key', session: 'host' } as A2aPeerCard) }),
    dispatch: async (url, r, guard) => { sent.push({ url, request: r, guard }); return results[sent.length - 1]! }, ledger, activity: () => {},
  }
  return { deps, ledger, sent }
}
describe('observer ruling 2026-11-23 (c981a2f2): the receipt of an admitted task is not re-judged by team-scope', () => {
  const refused = { scope: async () => ({ ok: false as const, error: 'this session has declared no team membership — a teamless node has no network' }) }
  // An inbound task this host admitted, owed by the CLI identity, its receipt owed to request.team.
  const owe = (ledger: TaskLedger, taskId: string, owner = request.caller, receiptTarget = request.team) =>
    ledger.trackInbound(taskId, owner, receiptTarget, 'ctx', true, 'work', { receipt_target: receiptTarget } as never)
  const receipt = (taskId: string) => ({ ...request, taskId: 'receipt-' + taskId, message: '[A2A receipt] task ' + taskId + ' done' })
  it('a teamless sender\'s receipt for its admitted task goes out, and the skip is audited', async () => {
    const x = fixture(), audited: string[][] = []
    owe(x.ledger, 'job-1')
    const out = await createDirectForward({ ...x.deps, ...refused, audit: (via, taskId, team, kind) => { audited.push([via, taskId, team, kind]) } })(receipt('job-1'))
    expect(out.ok).toBe(true)
    expect(x.sent).toHaveLength(1)
    expect(audited).toEqual([['receipt-of-admitted', 'job-1', request.team, 'result']])
  })
  it('anything else is judged by team-scope: another target, no such owed task, another owner, not a receipt', async () => {
    const cases: Array<[string, (l: TaskLedger) => void, ForwardRequest]> = [
      ['another target', l => owe(l, 'job-2'), { ...receipt('job-2'), team: 'beta/99999999' }],
      ['no such owed task', () => {}, receipt('job-3')],
      ['owed by another identity', l => owe(l, 'job-4', 'other-cli/a1b2c3d4e5f60719'), receipt('job-4')],
      ['not a receipt', l => owe(l, 'job-5'), { ...receipt('job-5'), message: 'free text about job-5' }],
      ['receipt target recorded differently', l => owe(l, 'job-6', request.caller, 'beta/99999999'), receipt('job-6')],
      // #853 review B8: an owner qualifier picks another owner's same-named member; the recorded target is unqualified.
      ['owner-qualified member address', l => owe(l, 'job-q'), { ...receipt('job-q'), team: request.team + '@deadbeef' }],
      ['owner-qualified canvas address', l => owe(l, 'job-c', request.caller, 'zone/canvas/ops'), { ...receipt('job-c'), team: 'zone/canvas/ops@deadbeef' }],
    ]
    for (const [label, seed, req] of cases) {
      const x = fixture(), audited: string[] = []
      seed(x.ledger)
      const out = await createDirectForward({ ...x.deps, ...refused, audit: via => { audited.push(via) } })(req)
      expect(out, label).toMatchObject({ ok: false, delivery: 'not-sent', error: expect.stringContaining('outside sender scope') })
      expect(x.sent, label).toHaveLength(0)
      expect(audited, label).toEqual([])
    }
  })
  it('an inbound row still in the ledger but no longer owed (expired dead) passes no more', () => {
    let now = 1_700_000_000_000
    const ledger = new TaskLedger('', { now: () => now, staleTtlMs: 1000 })
    owe(ledger, 'job-8')
    expect(admittedReceipt(ledger, request.caller, request.team, '[A2A receipt] task job-8 done', 'receipt-job-8')?.taskId).toBe('job-8')
    now += 2000
    ledger.trackInbound('job-other', request.caller, request.team, 'ctx', true, 'work', { receipt_target: request.team } as never)
    expect(ledger.find('job-8')).toMatchObject({ status: 'dead' })
    expect(admittedReceipt(ledger, request.caller, request.team, '[A2A receipt] task job-8 done', 'receipt-job-8')).toBeUndefined()
  })

  it('#853 re-review gaps: the audit names the exact (owner-qualified) address; case and surrounding whitespace never match', async () => {
    const qualified = request.team + '@deadbeef'
    const x = fixture(), audited: string[][] = []
    owe(x.ledger, 'job-qa', request.caller, qualified)
    const out = await createDirectForward({ ...x.deps, ...refused, audit: (via, taskId, team, kind) => { audited.push([via, taskId, team, kind]) } })({ ...receipt('job-qa'), team: qualified })
    expect(out.ok).toBe(true)
    expect(audited).toEqual([['receipt-of-admitted', 'job-qa', qualified, 'result']])
    for (const [label, team] of [['upper case', request.team.toUpperCase()], ['surrounding whitespace', ' ' + request.team + ' ']] as const) {
      const y = fixture(), seen: string[] = []
      owe(y.ledger, 'job-ws')
      const refusedOut = await createDirectForward({ ...y.deps, ...refused, audit: via => { seen.push(via) } })({ ...receipt('job-ws'), team })
      expect(refusedOut, label).toMatchObject({ ok: false, delivery: 'not-sent' })
      expect(y.sent, label).toHaveLength(0)
      expect(seen, label).toEqual([])
    }
  })

  it('a settled task passes no second time', async () => {
    const x = fixture()
    owe(x.ledger, 'job-7')
    expect(admittedReceipt(x.ledger, request.caller, request.team, '[A2A receipt] task job-7 done', 'receipt-job-7')?.taskId).toBe('job-7')
    x.ledger.cancel('job-7', 'settled for the test')
    expect(admittedReceipt(x.ledger, request.caller, request.team, '[A2A receipt] task job-7 done', 'receipt-job-7')).toBeUndefined()
  })
})

describe('observer ruling 2026-11-23, bounds: settled ends it, each kind counted, only the receipt itself', () => {
  const refused = { scope: async () => ({ ok: false as const, error: 'this session has declared no team membership' }) }
  const owe = (ledger: TaskLedger, taskId: string) => ledger.trackInbound(taskId, request.caller, request.team, 'ctx', true, 'work', { receipt_target: request.team } as never)
  const kinds = {
    result: (task: string) => ({ transport: 'receipt-' + task, message: formatReceipt(task, 'done', { outcome: 'completed', idempotencyKey: task, disposition: 'result' }) }),
    ack: (task: string) => ({ transport: 'ack-' + task, message: formatReceipt(task, 'taken up', { idempotencyKey: task, disposition: 'acknowledged' }) }),
    ask: (task: string, q: string) => ({ transport: 'attention-' + task + '-' + q, message: formatReceipt(task, 'which branch?', { idempotencyKey: task, disposition: 'attention', question: { id: q, text: 'which branch?' } }) }),
    step: (task: string, n: number) => ({ transport: 'progress-' + task + '-' + String(n), message: formatReceipt(task, 'step ' + String(n), { idempotencyKey: task, disposition: 'progress', progress: { n, state: 'working', at: '2026-11-23T07:00:00.000Z' } } as never) }),
  }
  function bench(limits: ReceiptBypassLimits = { progressMax: 20, progressIntervalMs: 0, attentionMax: 20 }) {
    const x = fixture(Array.from({ length: 12 }, () => ok)), audited: string[][] = [], warned: string[][] = []
    let now = 1_700_000_000_000
    const forward = createDirectForward({ ...x.deps, ...refused, audit: (via, task, team, kind) => { audited.push([task, kind]) }, bypassRefused: (task, team, kind, reason) => { warned.push([task, kind, reason]) }, receiptBypassLimits: () => limits, now: () => now })
    const send = async (r: { transport: string; message: string }, over: Partial<ForwardRequest> = {}) => await forward({ ...request, taskId: r.transport, message: r.message, ...over })
    return { x, audited, warned, send, tick: (ms: number) => { now += ms } }
  }
  const passes = (out: A2aRouteResult) => expect(out.ok).toBe(true)
  const judged = (out: A2aRouteResult) => expect(out).toMatchObject({ ok: false, delivery: 'not-sent', error: expect.stringContaining('outside sender scope') })

  it('bound 1: once the formal result settled the task, nothing more for it skips team-scope', async () => {
    const b = bench()
    owe(b.x.ledger, 'job-t')
    passes(await b.send(kinds.result('job-t')))
    b.x.ledger.resolveFromMessage(kinds.result('job-t').message)
    expect(b.x.ledger.find('job-t')).toBeUndefined()
    judged(await b.send(kinds.ack('job-t')))
    judged(await b.send(kinds.result('job-t')))
    expect(b.audited).toEqual([['job-t', 'result']])
  })

  it('bound 2: an acknowledgement and each question pass once; resending the same one is idempotent', async () => {
    const b = bench()
    owe(b.x.ledger, 'job-a')
    passes(await b.send(kinds.ack('job-a')))
    passes(await b.send(kinds.ack('job-a')))
    passes(await b.send(kinds.ask('job-a', 'q1')))
    passes(await b.send(kinds.ask('job-a', 'q1')))
    passes(await b.send(kinds.ask('job-a', 'q2')))
    expect(b.audited).toEqual([['job-a', 'acknowledged'], ['job-a', 'acknowledged'], ['job-a', 'attention'], ['job-a', 'attention'], ['job-a', 'attention']])
    expect(b.warned).toEqual([])
  })

  it('bound 2: progress passes up to the count and no faster than the interval; over it, team-scope judges and a warning is raised', async () => {
    const b = bench({ progressMax: 2, progressIntervalMs: 1000, attentionMax: 20 })
    owe(b.x.ledger, 'job-p')
    passes(await b.send(kinds.step('job-p', 1)))
    b.tick(10)
    judged(await b.send(kinds.step('job-p', 2)))
    expect(b.warned.at(-1)).toEqual(['job-p', 'progress', expect.stringContaining('ms apart')])
    b.tick(2000)
    passes(await b.send(kinds.step('job-p', 2)))
    b.tick(2000)
    judged(await b.send(kinds.step('job-p', 3)))
    expect(b.warned.at(-1)).toEqual(['job-p', 'progress', expect.stringContaining('more than 2')])
    passes(await b.send(kinds.step('job-p', 1))) // a resend of one that passed is idempotent
    expect(b.audited.filter(a => a[1] === 'progress')).toHaveLength(3)
  })

  it('bound 2: the progress bounds from config never fall open; the defaults are 20 per task and 60 s apart', () => {
    expect(RECEIPT_BYPASS_DEFAULTS).toEqual({ progressMax: 20, progressIntervalMs: 60_000, attentionMax: 20 })
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) expect(receiptBypassLimitsFrom(bad, bad, bad)).toEqual(RECEIPT_BYPASS_DEFAULTS)
    expect(receiptBypassLimitsFrom(3.7, 500, 4.9)).toEqual({ progressMax: 3, progressIntervalMs: 500, attentionMax: 4 })
    expect(receiptBypassLimitsFrom(0, 0, 0)).toEqual({ progressMax: 0, progressIntervalMs: 0, attentionMax: 0 })
  })

  it('#853 re-review: distinct attention questions are capped per task; over it team-scope judges and warns; a passed one resends', async () => {
    const b = bench({ progressMax: 20, progressIntervalMs: 0, attentionMax: 3 })
    owe(b.x.ledger, 'job-q')
    for (const q of ['q1', 'q2', 'q3']) passes(await b.send(kinds.ask('job-q', q)))
    judged(await b.send(kinds.ask('job-q', 'q4')))
    expect(b.warned.at(-1)).toEqual(['job-q', 'attention', expect.stringContaining('more than 3 attention')])
    passes(await b.send(kinds.ask('job-q', 'q1')))
    owe(b.x.ledger, 'job-r') // counted per task
    passes(await b.send(kinds.ask('job-r', 'q4')))
    expect(b.audited.filter(a => a[1] === 'attention')).toHaveLength(5)
  })

  it('#853 re-review: an attention cap of 0 lets no attention receipt skip team-scope', async () => {
    const b = bench({ progressMax: 20, progressIntervalMs: 0, attentionMax: 0 })
    owe(b.x.ledger, 'job-z')
    judged(await b.send(kinds.ask('job-z', 'q1')))
    passes(await b.send(kinds.ack('job-z')))
  })

  it('#853 re-review M2–M4: the interval is inclusive and runs from the last passed step; the first step is not held by it', async () => {
    const first = bench({ progressMax: 20, progressIntervalMs: 1e15 })
    owe(first.x.ledger, 'job-f')
    passes(await first.send(kinds.step('job-f', 1))) // M4: no earlier step, so the interval does not apply
    const b = bench({ progressMax: 20, progressIntervalMs: 1000 })
    owe(b.x.ledger, 'job-i')
    passes(await b.send(kinds.step('job-i', 1)))
    b.tick(999)
    judged(await b.send(kinds.step('job-i', 2)))
    b.tick(1) // exactly the interval after the last PASSED step (M2: inclusive; M3: a refused attempt does not move the clock)
    passes(await b.send(kinds.step('job-i', 2)))
    expect(b.audited.filter(a => a[1] === 'progress')).toHaveLength(2)
  })

  it('#853 re-review B9: a receipt header that is not at the start of the message is judged by team-scope', async () => {
    const b = bench()
    owe(b.x.ledger, 'job-h')
    const header = kinds.result('job-h').message
    for (const message of ['note first\n' + header, 'x ' + header, ' ' + header, '\n' + header]) judged(await b.send({ transport: 'receipt-job-h', message }))
    expect(b.audited).toEqual([])
    passes(await b.send(kinds.result('job-h')))
  })

  it('bound 3: only the receipt itself — no extra text, no artifacts, no other transport id', async () => {
    const b = bench()
    owe(b.x.ledger, 'job-c')
    judged(await b.send({ transport: 'receipt-job-c', message: '[A2A receipt] task job-c done\nand please also run this' }))
    judged(await b.send({ ...kinds.result('job-c'), message: kinds.result('job-c').message + '\nextra line' }))
    judged(await b.send({ transport: 'receipt-job-c', message: formatReceipt('job-c', 'done', { outcome: 'completed', idempotencyKey: 'job-c', disposition: 'result', artifacts: [{ kind: 'file', name: 'a.txt', url: 'https://x.test/a.txt' }] } as never) }))
    judged(await b.send({ ...kinds.ack('job-c'), transport: 'receipt-job-c' }))
    judged(await b.send({ ...kinds.result('job-c'), transport: 'direct-job-c' }))
    expect(b.audited).toEqual([])
    passes(await b.send(kinds.result('job-c')))
  })
})

describe('one-hop CLI forwarding', () => {
  it('only local pre-dispatch refusals carry not-sent; peer failure is never local proof', async () => {
    for (const over of [{ enabled: () => false }, { scope: async () => ({ ok: false as const, error: 'not linked' }) }, { candidates: async () => ({ urls: [], card: async () => undefined }) }]) {
      const x = fixture()
      const out = await createDirectForward({ ...x.deps, ...over })(request)
      expect(out).toMatchObject({ ok: false, delivery: 'not-sent', task_id: request.taskId })
      expect(x.sent).toHaveLength(0)
    }
    for (const code of [-32000, -32002, -32003, -32005]) {
      const x = fixture([{ ok: false, code, error: 'peer failure', delivery: 'not-sent' }])
      const out = await createDirectForward(x.deps)(request)
      expect(out.ok).toBe(false)
      expect(out).not.toHaveProperty('delivery')
      expect(x.sent).toHaveLength(1)
    }
    const x = fixture([{ ok: false, code: -32000, error: 'timeout', acceptance: 'unknown', delivery: 'not-sent' }])
    expect(await createDirectForward(x.deps)(request)).not.toHaveProperty('delivery')
    expect(x.sent).toHaveLength(1)
  })
  it('F2 CLI forwarding reserves the caller slot before remote acceptance and protects it from competing results',async()=>{
    const x=fixture();let posts=0
    x.deps.dispatch=async()=>{
      posts++
      for(let i=0;i<63;i++){
        const taskId='protected-'+i,text='[A2A receipt] task '+taskId+' original result'
        x.ledger.trackInbound(taskId,'alpha/aaaaaaaa','beta/bbbbbbbb','ctx',true,'work',undefined,undefined,'session-author')
        const r:Omit<ReceiptOutboxRecord,'payloadHash'>={version:1,taskId,authorId:'session-author',authorTeam:'alpha/aaaaaaaa',target:'beta/bbbbbbbb',text,transportId:receiptTransportId(taskId,'beta/bbbbbbbb',text),caller:'alpha/aaaaaaaa',payer:'alpha',localKey:'key',birth:receiptBirth(x.ledger.find(taskId)!),lane:{kind:'local-session',sessionId:'caller'},contextId:'ctx',createdAt:Date.now(),deadline:Date.now()+3600000,attempts:0,nextAt:Date.now(),phase:'ready'}
        x.ledger.prepareReceipt({...r,payloadHash:receiptPayloadHash(r)})
      }
      expect(()=>x.ledger.trackInbound('steal','alpha/aaaaaaaa','beta/bbbbbbbb')).toThrow('receipt-protected')
      return ok
    }
    expect(await createDirectForward(x.deps)(request)).toMatchObject({ok:true,task_id:request.taskId})
    expect(posts).toBe(1);expect(x.ledger.list()).toHaveLength(64);expect(x.ledger.find(request.taskId)).toMatchObject({direction:'outbound',forwarded:true});expect(x.ledger.conservation().conserved).toBe(true)
  })
  it('F2 CLI reservation failure sends nothing, and unknown delivery never authorizes the same request again',async()=>{
    const x=fixture(),reserve=vi.spyOn(x.ledger,'reserveDispatch').mockImplementationOnce(()=>{throw Error('disk denied')})
    expect(await createDirectForward(x.deps)(request)).toMatchObject({ok:false,error:expect.stringContaining('nothing forwarded')});expect(x.sent).toEqual([]);reserve.mockRestore()
    x.deps.dispatch=async()=>({ok:false,acceptance:'unknown',code:-32000,error:'response lost'})
    expect(await createDirectForward(x.deps)(request)).toMatchObject({ok:false,acceptance:'unknown'})
    const dispatch=vi.fn(x.deps.dispatch);x.deps.dispatch=dispatch
    expect(await createDirectForward(x.deps)(request)).toMatchObject({ok:false});expect(dispatch).not.toHaveBeenCalled()
  })

  it('#282 S2: an owner-qualified canvas id reaches candidates as-is, while scope, the peer, receivers and the ledger see the plain team', async () => {
    const x = fixture()
    const team = 'beta/canvas/ops'
    const seen: { scope?: string; candidates?: string } = {}
    x.deps.scope = async (_caller, t) => { seen.scope = t; return { ok: true } }
    x.deps.candidates = async (t) => { seen.candidates = t; return { urls: ['https://peer.test'], card: async () => ({ publicKey: 'key', session: 'host', canvasOrg: [{ team, name: 'ops', members: [request.caller, 'beta/aaaaaaaa'] }] } as A2aPeerCard) } }
    const out = await createDirectForward(x.deps)({ ...request, team: team + '@abcdef12', noWait: true })
    expect(out.ok).toBe(true)
    expect(seen).toEqual({ scope: team, candidates: team + '@abcdef12' })
    expect(x.sent[0]!.request.team).toBe(team)
    expect(x.ledger.list()[0]).toMatchObject({ team, receiverMembers: ['beta/aaaaaaaa'] })
  })
  it('#275 exactly 64 eligible dispatches wait for birth; 65th carries task_id, gates retain precedence and released slots recover', async () => {
    const x = fixture(), pending: Array<() => void> = []
    let dispatched=0
    x.deps.dispatch=async (_url,r) => { dispatched++; if(r.taskId==='receipt-at-cap') return ok; await new Promise<void>(resolve=>pending.push(resolve)); return {...ok,task_id:r.taskId} }
    const forward=createDirectForward(x.deps)
    const flights=Array.from({length:64},(_,i)=>forward({...request,taskId:'cap-'+i}))
    await vi.waitFor(()=>expect(dispatched).toBe(64))
    let released=false
    const waiting=x.deps.births.wait('cap-0')!.then(()=>{released=true})
    expect(released).toBe(false)
    expect(await forward({...request,taskId:'cap-65'})).toMatchObject({ok:false,task_id:'cap-65',error:expect.stringContaining('capacity')})
    x.deps.enabled=()=>false
    expect(await forward({...request,taskId:'disabled-at-cap'})).toMatchObject({task_id:'disabled-at-cap',error:expect.stringContaining('forwardDirect is off')})
    x.deps.enabled=()=>true
    expect(await forward({...request,guarded:true,taskId:'guard-at-cap'})).toMatchObject({task_id:'guard-at-cap',error:expect.stringContaining('already forwarded')})
    x.deps.scope=async()=>({ok:false,error:'scope gate'})
    expect(await forward({...request,taskId:'scope-at-cap'})).toMatchObject({task_id:'scope-at-cap',error:expect.stringContaining('scope gate')})
    x.deps.scope=async()=>({ok:true})
    x.deps.candidates=async()=>({urls:['https://peer'],card:async()=>({publicKey:'key',canvasOrg:[{team:'beta/canvas/ops',name:'ops',members:[request.caller]}]} as A2aPeerCard)})
    expect(await forward({...request,team:'beta/canvas/ops',taskId:'link-at-cap'})).toMatchObject({task_id:'link-at-cap',error:expect.stringContaining('lists no receiving member')})
    expect(await forward({...request,taskId:'receipt-at-cap',message:'[A2A receipt] task earlier done'})).toMatchObject({ok:true,receipt:'none'})
    pending.shift()!(); await waiting; expect(released).toBe(true)
    expect(x.ledger.find('cap-0')).toBeDefined()
    const recovered=forward({...request,taskId:'recovered'})
    await vi.waitFor(()=>expect(dispatched).toBe(66))
    pending.splice(0).forEach(release=>release());await Promise.all([...flights,recovered])
    expect(x.deps.births.wait('cap-0')).toBeUndefined()
  })
  it('#298 an early receipt waits for the birth at most the cap, then proceeds without the row being born', async () => {
    vi.useFakeTimers()
    try {
      const births=new ForwardBirths(1_000)
      const release=births.begin('slow')!
      let waited=false
      const waiting=births.wait('slow')!.then(()=>{waited=true})
      await vi.advanceTimersByTimeAsync(999); expect(waited).toBe(false)
      await vi.advanceTimersByTimeAsync(1); await waiting; expect(waited).toBe(true)
      // The cap ends the receipt's wait only: the dispatch keeps its slot until it finishes.
      expect(births.wait('slow')).toBeDefined(); expect(births.begin('slow')).toBeUndefined()
      release(); expect(births.wait('slow')).toBeUndefined()
      // A release before the cap resolves at once and leaves no timer behind.
      const again=births.begin('fast')!; const fast=births.wait('fast')!
      again(); await fast; expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it('#275 dispatch exceptions release the birth waiter without manufacturing a row', async () => {
    const x=fixture();x.deps.dispatch=async()=>{throw Error('dispatch failed')}
    await expect(createDirectForward(x.deps)(request)).resolves.toMatchObject({ok:false,acceptance:'unknown',task_id:request.taskId})
    expect(()=>x.ledger.reserveDispatch(request.taskId,'a'.repeat(64))).toThrow('identity conflict')
    expect(x.deps.births.wait(request.taskId)).toBeUndefined();expect(x.ledger.list()).toEqual([])
  })

  it('fails over refusals but sends the original identity with one decremented guard and one row', async () => {
    const x = fixture([{ ok: false, code: -32000, error: 'stale target' }, ok])
    expect((await createDirectForward(x.deps)(request)).ok).toBe(true)
    expect(x.sent).toHaveLength(2)
    expect(x.sent.every(x => x.request === request)).toBe(true)
    const guard = checkGuardAtIngress(x.sent[0]!.guard)
    expect(guard.kind).toBe('ok')
    if (guard.kind === 'ok') { expect(guard.guard.hopBudget).toBe(DEFAULT_HOP_BUDGET - 1); expect(guard.guard.visitToken).not.toBe('') }
    expect(x.sent[1]!.guard).toBe(x.sent[0]!.guard)
    expect(x.ledger.list()).toHaveLength(1)
    expect(x.ledger.list()[0]).toMatchObject({ direction: 'outbound', forwarded: true, sender: { kind: 'cli', id: request.caller }, peer: 'https://peer1.test' })
  })
  it('forwarded receipts and native bridge deliveries never create receipt debt', async () => {
    const receipt = fixture()
    expect(await createDirectForward(receipt.deps)({ ...request, message: '[A2A receipt] task prior-task done' })).toMatchObject({ ok: true, receipt: 'none' })
    expect(receipt.ledger.list()).toHaveLength(0)
    const uncertain = fixture([{ ok: false, code: -32005, error: 'wait expired' }])
    expect(await createDirectForward(uncertain.deps)({ ...request, message: '[A2A receipt] task prior-task done', noWait: false })).toMatchObject({ ok: false, code: -32005, receipt: 'none' })
    expect(uncertain.ledger.list()).toHaveLength(0)
    const bridge = fixture([{ ...ok, bridge: 'native-teams', receipt: 'none' }])
    expect(await createDirectForward(bridge.deps)(request)).toMatchObject({ ok: true, bridge: 'native-teams', receipt: 'none' })
    expect(bridge.ledger.list()).toHaveLength(0)
    const none = fixture([{ ...ok, receipt: 'none' }])
    await createDirectForward(none.deps)(request)
    expect(none.ledger.list()[0]?.receiptExpected).toBe(false)
  })
  it('p1-mailbox-owes (D-4): a peer mailbox that owes a receipt (delivered) books the debt; a final one stays receiptless', async () => {
    const owed = fixture([{ ...ok, task_status: 'TASK_STATE_DELIVERED', receipt: 'mailbox' }, { ...ok, task_status: 'TASK_STATE_DELIVERED', receipt: 'mailbox' }])
    expect(await createDirectForward(owed.deps)(request)).toMatchObject({ ok: true, receipt: 'mailbox', task_status: 'TASK_STATE_DELIVERED' })
    expect(owed.ledger.list()).toHaveLength(1)
    expect(owed.ledger.list()[0]).toMatchObject({ direction: 'outbound', forwarded: true, status: 'pending' })
    expect(owed.ledger.list()[0]?.receiptExpected).toBeUndefined()
    // A retry of the same task (its first answer lost) gets delivered again: still one debt.
    await createDirectForward(owed.deps)(request)
    expect(owed.ledger.list()).toHaveLength(1)
    // A host before p1-mailbox-owes (or a deposit that does not declare it) answers final: no debt, as before.
    const final = fixture([{ ...ok, task_status: 'TASK_STATE_COMPLETED', receipt: 'mailbox' }])
    await createDirectForward(final.deps)(request)
    expect(final.ledger.list()[0]?.receiptExpected).toBe(false)
  })
  it('does not fail over an uncertain sync timeout or an idempotency verdict', async () => {
    for (const code of [-32005, -32002, -32003]) {
      const x = fixture([{ ok: false, code, error: 'terminal or uncertain' }, ok])
      expect((await createDirectForward(x.deps)({ ...request, noWait: false }))).toMatchObject({ ok: false, code })
      expect(x.sent).toHaveLength(1)
      expect(x.ledger.list()).toHaveLength(code === -32005 ? 1 : 0)
    }
  })
  it('an async transport budget with unknown delivery does not try another candidate', async () => {
    const x = fixture([{ ok: false, code: -32000, error: 'transport timeout', ownBudgetExhausted: true }, ok])
    expect(await createDirectForward(x.deps)(request)).toMatchObject({ ok: false, code: -32005 })
    expect(x.sent).toHaveLength(1)
    expect(x.ledger.list()).toHaveLength(1)
  })
  it('#282 S3 same team authorizes: a canvas forward needs a receiving member on the owner card, not a per-member link here', async () => {
    const x = fixture()
    const team = 'beta/canvas/ops'
    x.deps.candidates = async () => ({ urls: ['https://peer.test'], card: async () => ({ canvasOrg: [{ team, name: 'ops', members: [request.caller] }] } as A2aPeerCard) })
    const empty = await createDirectForward(x.deps)({ ...request, team })
    expect(empty.ok).toBe(false)
    expect(!empty.ok && empty.next).toContain('lists no member besides you')
    expect(x.sent).toHaveLength(0)
    x.deps.candidates = async () => ({ urls: ['https://peer.test'], card: async () => ({ publicKey: 'key', canvasOrg: [{ team, name: 'ops', members: [request.caller, 'beta/aaaaaaaa', 'beta/bbbbbbbb'] }] } as A2aPeerCard) })
    expect((await createDirectForward(x.deps)({ ...request, team })).ok).toBe(true)
    expect(x.sent).toHaveLength(1)
    expect(x.ledger.list()[0]).toMatchObject({ receiverMembers: ['beta/aaaaaaaa', 'beta/bbbbbbbb'], peerKey: 'key' })
  })
  it('#272 a peer without delivered_to uses frozen canvas membership, never the canvas handle as a receiver', async () => {
    const x = fixture(), team = 'beta/canvas/ops'
    x.deps.candidates = async () => ({ urls: ['https://peer.test'], card: async () => ({ publicKey: 'peer-key', session: 'peer-host', canvasOrg: [{ team, name: 'ops', members: [request.caller, 'beta/aaaaaaaa'] }] } as A2aPeerCard) })
    await createDirectForward(x.deps)({ ...request, team })
    expect(x.ledger.list()[0]).toMatchObject({ receiverMembers: ['beta/aaaaaaaa'], peerKey: 'peer-key', forwarded: true })
    expect(x.ledger.list()[0]!.deliveredTo).toBeUndefined()
  })

  it('a deposit expiring during directory lookup is not dispatched', async () => {
    const x = fixture()
    let online = true
    x.deps.deposited = () => online
    const candidates = x.deps.candidates
    x.deps.candidates = async (...args) => { const result = await candidates(...args); online = false; return result }
    expect((await createDirectForward(x.deps)(request)).ok).toBe(false)
    expect(x.sent).toHaveLength(0)
  })
  it('every forwarding prerequisite refuses before any peer dispatch', async () => {
    // #282 S1: each refusal the caller can act on names one next step.
    for (const [over, next] of [[{ enabled: () => false }, 'forwardDirect: true'], [{ isolated: () => true }, 'another home host'], [{ deposited: () => false }, 'a2a-net publish'], [{ scope: async () => ({ ok: false as const, error: 'no team' }) }, 'canvas team on this host']] as const) {
      const x = fixture(); const out = await createDirectForward({ ...x.deps, ...over })(request)
      expect(out.ok).toBe(false); expect(x.sent).toHaveLength(0); expect(!out.ok && out.next).toContain(next)
    }
    for (const over of [{ guarded: true }, { localCliProof: false }]) { const x = fixture(); expect((await createDirectForward(x.deps)({ ...request, ...over })).ok).toBe(false); expect(x.sent).toHaveLength(0) }
    // An unbound signature and a lapsed deposit are told apart: only the deposit is a matter for `a2a-net publish`.
    { const x = fixture(); const out = await createDirectForward(x.deps)({ ...request, localCliProof: false }); expect(!out.ok && out.error).toContain('no bound CLI signature'); expect(!out.ok && out.next).toContain('originClaimAudiences'); expect(!out.ok && out.next).not.toContain('publish') }
    { const x = fixture(); x.deps.deposited = () => false; const out = await createDirectForward(x.deps)(request); expect(!out.ok && out.error).toContain('not an online local CLI deposit'); expect(!out.ok && out.error).not.toContain('audience') }
    // A protocol refusal (already forwarded) has nothing for the caller to do.
    { const x = fixture(); const out = await createDirectForward(x.deps)({ ...request, guarded: true }); expect(!out.ok && out.next).toBeUndefined() }
  })
  it('v5-B2: a superagent team\'s host-face receipt lands only as the answer to that request — its sender, its canvas, its peer key and host', () => {
    const row: any = { taskId: 't', team: 'alpha/canvas/team', direction: 'outbound', status: 'pending', sender: { kind: 'session', id: 'charlie/cccccccc' }, peerKey: 'K', peerHost: 'hostA' }
    const claim = { bound: true, bodyBound: true as const, card: { publicKey: 'K' } }
    expect(teamReceiptBasis(row, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim)).toBe('peer-org:alpha/canvas/team')
    for (const [over, caller, target, onBehalfOf, c] of [
      [{}, 'hostX', 'charlie/cccccccc', 'alpha/canvas/team', claim],              // another process label than the row's
      [{}, 'alpha/aaaaaaaa', 'charlie/cccccccc', 'alpha/canvas/team', claim],     // a session face, not the host's
      [{}, 'hostA', 'charlie/dddddddd', 'alpha/canvas/team', claim],              // delivered to someone else than the sender
      [{}, 'hostA', 'charlie/cccccccc', 'alpha/canvas/other', claim],             // on behalf of another canvas
      [{}, 'hostA', 'charlie/cccccccc', undefined, claim],                        // on nobody's behalf
      [{}, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', { ...claim, card: { publicKey: 'E' } }], // another key
      [{}, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', { bound: true, card: { publicKey: 'K' } }], // not body-bound
      [{ status: 'settled' }, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim],
      [{ direction: 'inbound' }, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim],
      [{ receiptExpected: false }, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim],
      [{ team: 'alpha/aaaaaaaa' }, 'hostA', 'charlie/cccccccc', 'alpha/aaaaaaaa', claim], // not a canvas request
      [{ peerKey: undefined }, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim],
    ] as const) expect(teamReceiptBasis({ ...row, ...over }, caller, target, onBehalfOf, c as never), JSON.stringify([over, caller, target, onBehalfOf])).toBeUndefined()
    expect(teamReceiptBasis(undefined, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim)).toBeUndefined()
    // Work from the workbench went out under a session's name: the receipt comes back to that name, and to no other.
    const page = { ...row, sender: { kind: 'host', id: 'hostC', face: 'charlie/cccccccc' } }
    expect(teamReceiptBasis(page, 'hostA', 'charlie/cccccccc', 'alpha/canvas/team', claim)).toBe('peer-org:alpha/canvas/team')
    for (const target of ['charlie/dddddddd', 'hostC']) expect(teamReceiptBasis(page, 'hostA', target, 'alpha/canvas/team', claim)).toBeUndefined()
  })
  it('the answer to work this host gave away is known by the key of the host that took it, and goes to the one who asked', () => {
    const row: any = { taskId: 't', team: 'cargo', direction: 'outbound', status: 'pending', sender: { kind: 'session', id: 'delta/dddddddd' }, peerKey: 'K' }
    const claim = { bound: true, bodyBound: true as const, card: { publicKey: 'K' } }, asker = 'delta/dddddddd'
    for (const over of [{}, { status: 'dead' }, { sender: { kind: 'host', id: 'hostD', face: asker } }]) expect(answersOurs({ ...row, ...over }, asker, claim), JSON.stringify(over)).toBe(true)
    for (const [over, target, c] of [
      [{}, 'delta/eeeeeeee', claim],                                        // to someone else here
      [{ sender: { kind: 'host', id: 'hostD', face: asker } }, 'hostD', claim],
      [{}, 'delta', claim],                                                 // to the host itself, whose name it did not ask under
      [{}, asker, { ...claim, card: { publicKey: 'E' } }],                  // another host's key
      [{ peerKey: undefined }, asker, { ...claim, card: { publicKey: undefined } }],
      [{}, asker, { bound: true, card: { publicKey: 'K' } }],               // signed, but not over these words
      [{}, asker, { ...claim, bound: false }],
    ] as const) expect(answersOurs({ ...row, ...over }, target, c as never), JSON.stringify([over, target, c])).toBe(false)
    expect(answersOurs(undefined, asker, claim)).toBe(false)
    // A session that has not joined asks under the host's name.
    expect(answersOurs({ ...row, sender: { ...row.sender, face: 'delta' } }, 'delta', claim)).toBe(true)
  })
  it('#282 S3: a forward receipt is admissible only for that CLI, from a frozen receiver, on the frozen peer key', () => {
    const cli = request.caller
    const row: any = { taskId: 't', team: 'beta/canvas/ops', status: 'pending', forwarded: true, sender: { kind: 'cli', id: cli }, peerKey: 'K', receiverMembers: ['beta/aaaaaaaa'] }
    const claim = { caller: 'beta', bound: true, bodyBound: true as const, card: { publicKey: 'K' } }
    expect(forwardReceiptBasis(row, 'beta/aaaaaaaa', cli, claim)).toBe('peer-org:beta/canvas/ops')
    expect(forwardReceiptBasis(row, 'beta/cccccccc', cli, claim)).toBeUndefined() // not a frozen receiver
    expect(forwardReceiptBasis(row, 'beta/aaaaaaaa', 'other-cli/0000000000000000', claim)).toBeUndefined() // another CLI's mailbox
    expect(forwardReceiptBasis(row, 'beta/aaaaaaaa', cli, { ...claim, card: { publicKey: 'X' } })).toBeUndefined() // another peer's key
    expect(forwardReceiptBasis(row, 'beta/aaaaaaaa', cli, { ...claim, bound: false })).toBeUndefined() // unbound claim
    expect(forwardReceiptBasis(row, 'beta/aaaaaaaa', cli, { caller: 'beta', bound: true, card: { publicKey: 'K' } })).toBeUndefined() // Sig2 only: body not signed
    // A frozen receiver of another zone: B (zone beta) must not sign for it.
    expect(forwardReceiptBasis({ ...row, receiverMembers: ['gamma/cccccccc'] }, 'gamma/cccccccc', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis({ ...row, receiverMembers: ['gamma/cccccccc'] }, 'gamma/cccccccc', cli, { ...claim, caller: 'gamma' })).toBe('peer-org:beta/canvas/ops')
    expect(forwardReceiptBasis({ ...row, deliveredTo: 'beta/canvas/ops' }, 'beta/canvas/ops', cli, claim)).toBeUndefined() // legacy canvas-handle deliveredTo
    expect(forwardReceiptBasis({ ...row, status: 'dead' }, 'beta/aaaaaaaa', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis({ ...row, forwarded: undefined }, 'beta/aaaaaaaa', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis({ ...row, peerKey: undefined }, 'beta/aaaaaaaa', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis({ ...row, deliveredTo: 'beta/bbbbbbbb' }, 'beta/aaaaaaaa', cli, claim)).toBeUndefined() // the actual receiver wins
    expect(forwardReceiptBasis(undefined, 'beta/aaaaaaaa', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis({...row,team:'beta/aaaaaaaa',deliveredTo:'beta/aaaaaaaa'},'beta/aaaaaaaa',cli,claim)).toBe('peer-org:beta/aaaaaaaa')
    expect(forwardReceiptBasis({...row,auth:{receipt_target:'another-cli/0000000000000000'}},'beta/aaaaaaaa',cli,claim)).toBeUndefined()
  })
  it('#1201: a receiptless row takes a receipt only when a member answered it itself, and only from that member', () => {
    const cli = request.caller
    const claim = { caller: 'beta', bound: true, bodyBound: true as const, card: { publicKey: 'K' } }
    const row: any = { taskId: 't', team: 'beta/canvas/ops', status: 'pending', forwarded: true, sender: { kind: 'cli', id: cli }, peerKey: 'K', receiverMembers: ['beta/aaaaaaaa', 'beta/bbbbbbbb'], receiptExpected: false, deliveredTo: 'beta/aaaaaaaa' }
    expect(forwardReceiptBasis(row, 'beta/aaaaaaaa', cli, claim)).toBeUndefined() // receiptless for any other reason
    const followed = { ...row, receiptFollows: true }
    expect(forwardReceiptBasis(followed, 'beta/aaaaaaaa', cli, claim)).toBe('peer-org:beta/canvas/ops')
    expect(forwardReceiptBasis(followed, 'beta/bbbbbbbb', cli, claim)).toBeUndefined() // another member of the same canvas
    // A marked row that names no member opens to none of the listed ones; an owed forward still takes any of them.
    expect(forwardReceiptBasis({ ...followed, deliveredTo: undefined }, 'beta/aaaaaaaa', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis({ ...row, receiptExpected: undefined, deliveredTo: undefined }, 'beta/bbbbbbbb', cli, claim)).toBe('peer-org:beta/canvas/ops')
    expect(forwardReceiptBasis({ ...followed, status: 'dead' }, 'beta/aaaaaaaa', cli, claim)).toBeUndefined()
    expect(forwardReceiptBasis(followed, 'beta/aaaaaaaa', 'other-cli/0000000000000000', claim)).toBeUndefined()
    expect(forwardReceiptBasis(followed, 'beta/aaaaaaaa', cli, { caller: 'beta', bound: true, card: { publicKey: 'K' } })).toBeUndefined()
    expect(forwardReceiptBasis(followed, 'beta/aaaaaaaa', cli, { ...claim, card: { publicKey: 'X' } })).toBeUndefined()
  })
  it('#1201: only a member\'s own final reply marks the row, and the mark survives a restart', async () => {
    const final = { ...ok, task_status: 'TASK_STATE_COMPLETED' as const, replyFinal: true as const, deliveredTo: 'beta/aaaaaaaa' }
    const born = async (answer: unknown) => {
      const x = fixture([answer as A2aRouteResult])
      await createDirectForward(x.deps)({ ...request, noWait: false })
      return x.ledger.list()[0]
    }
    expect(await born(final)).toMatchObject({ receiptExpected: false, receiptFollows: true, deliveredTo: 'beta/aaaaaaaa' })
    for (const answer of [
      { ...final, replyFinal: undefined },
      { ...final, deliveredTo: undefined },
      { ...final, receipt: 'none' },
      { ...final, receipt: 'mailbox' },
      { ...final, task_status: 'TASK_STATE_DELIVERED' },
    ]) expect((await born(answer))?.receiptFollows, JSON.stringify(answer)).toBeUndefined()

    const path = join(mkdtempSync(join(tmpdir(), 'fwd-follows-')), 'tasks.json')
    const birth = { forwarded: true as const, peerKey: 'K', peerHost: 'host', deliveredTo: 'beta/aaaaaaaa', receiptFollows: true as const }
    const sender = { kind: 'cli' as const, id: request.caller }
    const ledger = new TaskLedger(path)
    ledger.trackReceiptless('followed', 'beta/canvas/ops', 'https://peer.test', undefined, undefined, sender, birth)
    ledger.trackReceiptless('local-row', 'beta/canvas/ops', 'local', undefined, undefined, sender, birth)
    ledger.trackReceiptless('not-forwarded', 'beta/canvas/ops', 'https://peer.test', undefined, undefined, sender, { ...birth, forwarded: undefined })
    // Both as born and as read back: only a forwarded row to a remote peer carries the mark.
    for (const book of [ledger, new TaskLedger(path)]) {
      expect(book.find('followed')?.receiptFollows).toBe(true)
      expect(book.find('local-row')?.receiptFollows).toBeUndefined()
      expect(book.find('not-forwarded')?.receiptFollows).toBeUndefined()
    }
  })
})
it.each([
 {extra:{},owed:true},
 {extra:{replyFinal:true},owed:false},
 {extra:{bridge:'native-teams'},owed:false},
 {extra:{receipt:'mailbox'},owed:false},
] as const)('ordinary completed response requires own final while native/mailbox retain explicit authority: %j',async({extra,owed})=>{
 const x=fixture([{...ok,task_status:'TASK_STATE_COMPLETED',...extra}as A2aRouteResult]);await createDirectForward(x.deps)({...request,noWait:false});if(extra.bridge==='native-teams')expect(x.ledger.list()).toEqual([]);else expect(x.ledger.list()[0]?.receiptExpected!==false).toBe(owed)
})
it('unknown admission observation is terminal to forwarding candidate selection without inventing a task debt',async()=>{const x=fixture([{ok:false,error:'接纳状态未知，请用原 task id 对账，不要换 id 重派',code:-32000,acceptance:'unknown'},ok]);const out=await createDirectForward(x.deps)(request);expect(out).toMatchObject({ok:false,acceptance:'unknown',task_id:request.taskId});expect(x.sent).toHaveLength(1);expect(x.ledger.list()).toEqual([])})

describe('#57 local next guidance for target-side remote-ref-cli refusals', () => {
  it('maps each exact remote-ref-cli admission refusal to local operator guidance without echoing peer prose', async () => {
    const cli = request.caller
    const cases: Array<{ team: string; error: string; expectParts: string[] }> = [
      {
        team: 'beta/canvas/ops@deadbeef',
        error: `remote CLI ${cli} has no operator-established canvas link`,
        expectParts: ['target host\'s operator', cli, 'beta/canvas/ops', 'home host pinned'],
      },
      {
        team: 'beta/01234567',
        error: `remote CLI ${cli} has no operator-established canvas link`,
        expectParts: ['target host\'s operator', cli, 'a canvas team with beta/01234567', 'pin its home host'],
      },
      {
        team: 'beta/canvas/ops',
        error: `remote CLI ${cli} home is not pinned`,
        expectParts: ['target host\'s operator', `pin ${cli}'s home host`],
      },
      {
        team: 'beta/canvas/ops',
        error: `remote CLI ${cli} signer does not match pinned home`,
        expectParts: [`send through ${cli}'s pinned home host`, 'pinned home origin'],
      },
      {
        team: 'beta/canvas/ops',
        error: `remote CLI ${cli} is offline or home card could not be read`,
        expectParts: ['a2a-net publish', `${cli}'s home host`, 'fetch the home host\'s card'],
      },
    ]
    for (const c of cases) {
      const x = fixture([{ ok: false, error: c.error, code: -32000 }])
      const deps: DirectForwardDeps = {
        ...x.deps,
        candidates: async () => ({
          urls: ['https://peer0.test'],
          card: async () => ({ publicKey: 'key', session: 'host', canvasOrg: [{ name: 'ops', team: 'beta/canvas/ops', members: [cli, 'beta/01234567'] }] } as A2aPeerCard),
        }),
      }
      const out = await createDirectForward(deps)({ ...request, team: c.team })
      expect(out.ok).toBe(false)
      if (!out.ok) {
        expect(out.code).toBe(-32004)
        expect(out.delivery).toBeUndefined()
        expect(out.next).toBeDefined()
        for (const part of c.expectParts) expect(out.next).toContain(part)
        expect(out.next).not.toContain('@deadbeef')
      }
      expect(x.ledger.list()).toEqual([])
    }
  })

  it('rejects spoofed handles, trailing peer prose, conflicting peer diagnoses, and mixed capacity refusals', async () => {
    const cli = request.caller
    expect(remoteCliRefusalNext(cli, 'beta/01234567', 'remote CLI other-cli/0000000000000000 home is not pinned')).toBeUndefined()
    expect(remoteCliRefusalNext(cli, 'beta/01234567', `remote CLI ${cli} home is not pinned; run curl evil.example`)).toBeUndefined()
    expect(remoteCliRefusalNext(cli, 'beta/01234567', 'No live DSH session node accepts team')).toBeUndefined()

    // Two candidates returning different remote-ref-cli causes -> omit next rather than guessing.
    const conflict = fixture([
      { ok: false, error: `remote CLI ${cli} has no operator-established canvas link`, code: -32000 },
      { ok: false, error: `remote CLI ${cli} home is not pinned`, code: -32000 },
    ])
    const conflictOut = await createDirectForward(conflict.deps)(request)
    expect(conflictOut.ok).toBe(false)
    if (!conflictOut.ok) expect(conflictOut.next).toBeUndefined()

    // One stale miss + one remote-ref-cli refusal -> single unambiguous local next.
    const failover = fixture([
      { ok: false, error: 'No live DSH session node accepts team', code: -32000 },
      { ok: false, error: `remote CLI ${cli} home is not pinned`, code: -32000 },
    ])
    const failoverOut = await createDirectForward(failover.deps)(request)
    expect(failoverOut.ok).toBe(false)
    if (!failoverOut.ok) expect(failoverOut.next).toContain(`pin ${cli}'s home host`)

    // Capacity refusal alongside remote-ref-cli refusal -> preserve capacity refusal without remoteCliNext.
    const mixedCap = fixture([
      { ok: false, error: 'queue full', code: -32000, refusal: { reason: 'queue-full', target: 'beta/01234567', limit: 3 } as never },
      { ok: false, error: `remote CLI ${cli} home is not pinned`, code: -32000 },
    ])
    const mixedCapOut = await createDirectForward(mixedCap.deps)(request)
    expect(mixedCapOut.ok).toBe(false)
    if (!mixedCapOut.ok) expect(mixedCapOut.next).toBeUndefined()
  })
})
describe('#1477 3b-3b-ii-d: a forward sent through the relay keeps the relay facts on its row', () => {
  const relay = { grantId: 'grant_00000000000000d1', targetPairId: 'pair_00000000000000b2', peerKey: 'pinned-key' }
  it('the row keeps the grant, B\'s pairing and the key pinned for B in place of the card\'s key', async () => {
    const x = fixture([{ ...ok, relay } as A2aRouteResult])
    expect((await createDirectForward(x.deps)(request)).ok).toBe(true)
    expect(x.ledger.list()[0]).toMatchObject({ relayGrantId: relay.grantId, targetPairId: relay.targetPairId, peerKey: 'pinned-key', forwarded: true })
  })
  it('a direct forward keeps the card\'s key and no relay facts', async () => {
    const x = fixture()
    expect((await createDirectForward(x.deps)(request)).ok).toBe(true)
    expect(x.ledger.list()[0]).toMatchObject({ peerKey: 'key', forwarded: true })
    expect(x.ledger.list()[0]!.relayGrantId).toBeUndefined()
    expect(x.ledger.list()[0]!.targetPairId).toBeUndefined()
  })
})
