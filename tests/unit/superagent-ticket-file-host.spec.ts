// @vitest-environment node
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, realpathSync, writeFileSync, symlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BlobStore, LOCAL_TICKET_BLOB_PREFIX } from '../../src/blob-store.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem, registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { createFileTools, type FileToolsDeps } from '../../src/tools/files.ts'
import { grantAdmits } from '../../src/faces/files.ts'
import type { SuperagentHostDeps } from '../../src/superagent/host/deps.ts'

const router = 'session-router', sender = 'session-sender', receiver = 'session-receiver', stranger = 'session-stranger'
const origin = 'http://127.0.0.1:3999'
const remoteRef = 'remote/01234567@abcdef12'
type Def = { name: string; execute(args: unknown, exec: unknown): Promise<Record<string, any>> }
async function team(remote = false, initialWorkspaceKnown = true, ancestorAlias = false) {
  const home = mkdtempSync(join(tmpdir(), 'ticket-file-host-')), project = ancestorAlias ? join(home, 'actual-parent', 'project') : join(home, 'project')
  mkdirSync(project, { recursive: true }); writeFileSync(join(project, 'package.json'), '{}')
  let members = [router,sender,receiver,stranger]
  let cwd = project, workspaceVisible = initialWorkspaceKnown
  if (ancestorAlias) { const parentAlias = join(home, 'parent-alias'); symlinkSync(join(home, 'actual-parent'), parentAlias, 'dir'); cwd = join(parentAlias, 'project') }
  const sent: Array<[string,string]> = []
  const clock = { now: Date.parse('2026-11-26T10:00:00Z') }
  const store = new BlobStore(join(home, 'file-channel'), () => clock.now)
  const wire = vi.fn(async (_url: string, _path: string, body: Record<string,unknown>) => body.op === 'peer-channel-binding' ? {ok:true,binding:'fixture-binding'} : {ok:true})
  const deps = { home, logger: { info() {}, warn() {} }, deliverToSession: (id: string,text: string) => { sent.push([id,text]); return true }, interval: () => () => {},
    canvasTeam: () => ({ local: members, remote: remote ? [{ref:remoteRef,url:'https://fixture.invalid',key:'fixture-host-key'}] : [] }), peerHostMatches: async () => true, signedPost: wire, peerTeamAddress: () => 'fixture/canvas/team@abcdef12',
    now: () => new Date(clock.now).toISOString(), workspaceOf: () => workspaceVisible ? cwd : undefined,
    presetOf: (id: string) => id === router ? 'superagent-router' : 'superagent-member',
    ticketFileChannel: { store, origin: () => origin },
  } as SuperagentHostDeps
  const open = () => new SuperagentHost(deps), h = open()
  expect(h.saveSettings({ canvas: 'team', router }, () => true)).toMatchObject({ ok: true }); h.start()
  const registered = new Map<string, Def>()
  const ctx = { tools: { register: (tool: Def) => { registered.set(tool.name,tool); return () => {} } } } as never
  registerSuperagentTools(ctx, id => h.roleOf(id) ? h : undefined)
  const network = vi.fn(async () => { throw Error('no network in isolated local ticket fixture') })
  const fileTools = createFileTools({ ctx, config: { team: 'fixture', apiKey: '' }, blobStore: store, canvasMembersOf: () => members.map(id => 'fixture/' + id), ownCardUrl: () => origin,
    sessionTeamOf: agent => 'fixture/' + String(agent.id), a2aJoinGateRefusal: () => {}, routeTrunk: async () => { throw Error('no generic routing') }, peerFetch: network,
    originClaimHeaders: () => ({}), localTicketGrantAdmits: (grant,agent) => h.ticketFileHost.admits(String(agent.id), grant),
  } as FileToolsDeps)
  fileTools.registerFileFetch()
  const call = (name: string, who: string, args: Record<string,unknown>) => registered.get(name)!.execute(args, { agent: { id: who, session: { header: { cwd: project } } }, signal: new AbortController().signal })
  const request = h.request('Isolated artifact producer') as { triggerId: string }; h.pass()
  const accepted = routeItem(h, { trigger_id: request.triggerId, kind: 'accept', title: 'Artifact producer', scope: 'Synthetic artifacts only', reason: 'fixture', member: sender })
  const ticket = accepted.ticket_id as string
  await vi.waitFor(() => expect(h.executor.bindingFor(sender,ticket)).toBeDefined())
  const dir = join(project,'tmp',ticket); mkdirSync(dir, { recursive: true })
  const path = join(dir,'artifact.bin'), bytes = Buffer.from([0,255,1,2,9,13]); writeFileSync(path,bytes)
  const approve = async (to = receiver) => { clock.now++; const proposed = await h.proposePeerChannel(sender,ticket,to,'Receive the isolated current ticket artifact'); expect(proposed).toMatchObject({ ok: true }); expect(h.decide(proposed.id as string,'choose','o1',undefined,undefined,true)).toMatchObject({ ok: true, granted: true }) }
  return { h, open, store, project, path, bytes, sent, call, ticket, approve, network, clock, wire, workspace: cwd, setWorkspace: (next: string) => { cwd = next; workspaceVisible = true }, removeSender: () => { members = members.filter(id => id !== sender); h.poolChanged() }, removeReceiver: () => { members = members.filter(id => id !== receiver); h.poolChanged() } }
}

describe('#983 local ordinary report/file_fetch/dispatch contract', () => {
  it.each([false, true])('delivers through the Host-captured ancestor alias (nested cwd=%s) only to the approved receiver', async nested => {
    const f = await team(false, true, true)
    try {
      await f.approve()
      if (nested) f.setWorkspace(join(f.workspace, 'tmp', f.ticket))
      const path = nested ? 'artifact.bin' : join('tmp', f.ticket, 'artifact.bin')
      const out = await f.call('a2a_ticket_report', sender, { ticket_id: f.ticket, state: 'progress', summary: 'Alias workspace artifact', files: [path], file_to: receiver })
      expect(out.ok, String(out.code)).toBe(true)
      expect(out).toMatchObject({ ok: true, delivery: { state: 'granted', reportAccepted: true }, notificationQueued: true })
      const ref = out.delivery.files[0].ref
      expect(await f.call('a2a_file_fetch', stranger, { ref })).toMatchObject({ ok: false, code: 'not-granted' })
      const fetched = await f.call('a2a_file_fetch', receiver, { ref })
      expect(fetched).toMatchObject({ ok: true, sha256: createHash('sha256').update(f.bytes).digest('hex') })
      expect(readFileSync(fetched.path as string)).toEqual(f.bytes)
      expect(f.network).not.toHaveBeenCalled()
    } finally { await f.h.stop() }
  })
  it.each([false, true])('does not normalize a changed cwd through a workspace link (root alias=%s)', async rootAlias => {
    const f = await team(false, true, true)
    try {
      await f.approve()
      const alias = rootAlias ? join(f.project, '..', 'root-alias') : join(f.project, 'internal-alias')
      symlinkSync(rootAlias ? f.project : join(f.project, 'tmp', f.ticket), alias, 'dir')
      f.setWorkspace(alias)
      const path = rootAlias ? join('tmp', f.ticket, 'artifact.bin') : 'artifact.bin'
      expect(await f.call('a2a_ticket_report', sender, { ticket_id: f.ticket, state: 'progress', summary: 'Refuse workspace link', files: [path], file_to: receiver })).toMatchObject({ ok: false, code: 'source-path-denied' })
      expect(f.store.grantsBy(sender)).toEqual([])
    } finally { await f.h.stop() }
  })
  it.each(['progress', 'ready'])('ordinary files preserve the merged deliverable semantics for %s', async state => {
    const f = await team()
    try {
      await f.approve()
      const deliverable = { result: f.path, to: 'owner' }
      const out = await f.call('a2a_ticket_report', sender, { ticket_id: f.ticket, state, summary: 'file with final-result declaration', files: [f.path], file_to: receiver, deliverable })
      if (state === 'progress') {
        expect(out).toMatchObject({ ok: false, code: 'deliverable' })
        expect(f.store.grantsBy(sender)).toEqual([])
        expect(f.h.deliverableRows()).toEqual([])
      } else {
        expect(out).toMatchObject({ ok: true, deliverable: { deliverableId: f.ticket }, delivery: { reportAccepted: true } })
        expect(f.h.deliverableRows()).toMatchObject([{ deliverableId: f.ticket, result: f.path, to: 'owner' }])
        expect(f.store.grantsBy(sender)).toHaveLength(1)
      }
    } finally { await f.h.stop() }
  })
  it.each(['deliverable', 'file_to', 'delivery_key'])('a peer-channel proposal refuses the merged report-only field %s before proposing', async field => {
    const f = await team()
    try {
      const proposal = vi.spyOn(f.h, 'proposePeerChannel')
      expect(await f.call('a2a_ticket_report', sender, { ticket_id: f.ticket, state: 'progress', summary: 'exclusive peer request', peer_channel: { to: receiver }, [field]: field === 'deliverable' ? { result: 'artifact', to: 'owner' } : 'not-a-peer-field' })).toMatchObject({ ok: false, code: 'peer-channel-arguments' })
      expect(proposal).not.toHaveBeenCalled()
      expect(f.store.grantsBy(sender)).toEqual([])
    } finally { await f.h.stop() }
  })
  it.each([false, true])('the public file face never admits the internal audience even when the presented identity matches (cli=%s)', cli => {
    const internal = LOCAL_TICKET_BLOB_PREFIX + 'synthetic-delivery'
    expect(grantAdmits(internal, internal, internal, 'fixture', () => [internal], cli)).toBe(false)
  })
  it('a changed current assignment after staging refuses the report despite unchanged member and workspace bindings', async () => {
    const f = await team()
    try {
      await f.approve()
      const assignment = vi.spyOn(f.h as unknown as { peerAssignment(member: string, ticket: string): string | undefined }, 'peerAssignment')
      const report = vi.spyOn(f.h, 'report'), real = f.store.lease.bind(f.store)
      vi.spyOn(f.store, 'lease').mockImplementation((bytes, meta) => { const staged = real(bytes, meta); assignment.mockReturnValue('replacement-assignment'); return staged })
      expect(await f.call('a2a_ticket_report', sender, { ticket_id: f.ticket, state: 'progress', summary: 'assignment changed during staging', files: [f.path], file_to: receiver })).toMatchObject({ ok: false, code: 'file-delivery-binding-changed', delivery: { state: 'not-authorized' } })
      expect(report).not.toHaveBeenCalled()
      expect(f.store.grantsBy(sender)).toEqual([])
      expect(f.sent.some(([, text]) => text.startsWith('[superagent ticket file references;'))).toBe(false)
    } finally { await f.h.stop() }
  })
  it('ordinary progress/ready needs no owner question; approved receiver fetches exact bytes and the identical reference reaches later dispatch', async () => {
    const f = await team()
    try {
      await f.approve()
      const beforeCards = f.h.decisionCards().length
      const out = await f.call('a2a_ticket_report',sender,{ ticket_id:f.ticket,state:'progress',summary:'Synthetic artifact',files:[f.path],file_to:receiver })
      expect(out).toMatchObject({ ok:true,delivery:{ state:'granted',complete:true,reportAccepted:true },notificationQueued:true })
      expect(f.h.decisionCards()).toHaveLength(beforeCards) // no invented owner question
      const d = out.delivery
      expect(d.files[0]).toMatchObject({ size:f.bytes.byteLength,sha256:createHash('sha256').update(f.bytes).digest('hex') })
      expect(f.store.grantsBy(sender)[0]!.to).toBe(LOCAL_TICKET_BLOB_PREFIX+d.id)
      expect(await f.call('a2a_file_fetch',stranger,{ ref:d.files[0].ref })).toMatchObject({ ok:false,code:'not-granted' })
      const fetched = await f.call('a2a_file_fetch',receiver,{ ref:d.files[0].ref }); expect(fetched).toMatchObject({ ok:true,size:f.bytes.byteLength })
      expect(readFileSync(fetched.path as string)).toEqual(f.bytes)
      const repeated = await f.call('a2a_ticket_report',sender,{ ticket_id:f.ticket,state:'progress',summary:'Synthetic artifact',files:[f.path],file_to:receiver })
      expect(repeated).toMatchObject({ ok:true,delivery:{ id:d.id,state:'fetched' },notificationAttempted:false })
      expect(f.sent.filter(([,text]) => text.startsWith('[superagent ticket file references;'))).toHaveLength(1)
      const request = f.h.request('Consume the approved delivery') as { triggerId:string }; f.h.pass()
      const next = routeItem(f.h,{ trigger_id:request.triggerId,kind:'accept',title:'Artifact consumer',scope:'Read the isolated fixture',reason:'fixture',member:sender }).ticket_id as string
      expect(await f.call('superagent_assign',router,{ ticket_id:next,member:stranger,delivery_from:d.id })).toMatchObject({ ok:false,code:'file-delivery-recipient',error:expect.stringContaining('omit delivery_from and retry') })
      expect(await f.call('superagent_assign',router,{ ticket_id:next,member:receiver,delivery_from:d.id })).toMatchObject({ ok:true,delivery:{ id:d.id } })
      await vi.waitFor(() => expect(f.h.executor.bindingFor(receiver,next)).toBeDefined())
      expect(f.sent.some(([who,text]) => who===receiver && text.startsWith('[superagent assignment]') && text.includes(d.files[0].ref))).toBe(true)
      expect(f.network).not.toHaveBeenCalled()
      expect(f.store.grantsBy(sender)).toHaveLength(1) // dispatch does not create a second authorization
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'ready',summary:'Synthetic artifact',files:[f.path],file_to:receiver})).toMatchObject({ok:true,delivery:{id:d.id,state:'fetched'},notificationAttempted:false})
    } finally { await f.h.stop() }
  })
  it.each(['', ' \t\n\u3000'])('accepts and reassigns without attachments for delivery_from=%j', async deliveryFrom => {
    const f = await team()
    try {
      const checkDelivery = vi.spyOn(f.h.ticketFileHost, 'canDispatch')
      const assignWithDelivery = vi.spyOn(f.h.ticketFileHost, 'assign')
      const { triggerId } = f.h.request('Ordinary work without attachments') as { triggerId: string }
      f.h.pass()
      const item = { trigger_id: triggerId, kind: 'accept', title: 'Ordinary work', scope: 'No files', reason: 'fixture', member: sender }
      const accepted = await f.call('superagent_route', router, { items: [{ ...item, delivery_from: deliveryFrom }] })
      expect(accepted).toMatchObject({ ok: true, results: [{ ok: true, ticket_id: expect.any(String) }] })
      const ticketId = accepted.results[0].ticket_id as string
      const assigned = await f.call('superagent_assign', router, { ticket_id: ticketId, member: receiver, delivery_from: deliveryFrom })
      expect(assigned).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(f.h.executor.bindingFor(receiver, ticketId)).toBeDefined())
      expect(checkDelivery).not.toHaveBeenCalled()
      expect(assignWithDelivery).not.toHaveBeenCalled()
      expect(assigned).not.toHaveProperty('delivery')
      expect(f.store.grantsBy(sender)).toEqual([])
    } finally { await f.h.stop() }
  })

  it('refuses malformed delivery selectors before accepting or assigning ordinary work', async () => {
    const f = await team()
    try {
      const { triggerId } = f.h.request('Ordinary work with malformed input') as { triggerId: string }
      f.h.pass()
      const item = { trigger_id: triggerId, kind: 'accept', title: 'Ordinary work', scope: 'No files', reason: 'fixture', member: sender }
      const refused = { ok: false, code: 'file-delivery-arguments', error: expect.stringMatching(/omit delivery_from/i) }
      expect(routeItem(f.h, { ...item, delivery_from: null })).toMatchObject(refused)
      expect(routeItem(f.h, { ...item, kind: 'ignore', delivery_from: 'valid-looking-id' })).toMatchObject(refused)
      const { ticket_id: ticketId } = routeItem(f.h, item)
      expect(ticketId).toEqual(expect.any(String))
      const assign = vi.spyOn(f.h, 'assignTicket')
      await expect(f.call('superagent_assign', router, { ticket_id: ticketId, member: receiver, delivery_from: null })).rejects.toThrow(/delivery_from.*must be a string/)
      expect(assign).not.toHaveBeenCalled()
    } finally { await f.h.stop() }
  })

  it('rejects unapproved same-team, foreign target, other held identity, missing scope and non-delivery states before grants', async () => {
    const f = await team()
    try {
      for (const to of [receiver,stranger,'other-zone/12345678','fixture/canvas/team']) expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Denied',files:[f.path],file_to:to})).toMatchObject({ok:false,code:'file-delivery-not-granted'})
      await f.approve()
      expect(await f.call('a2a_ticket_report',stranger,{ticket_id:f.ticket,state:'progress',summary:'Wrong holder',files:[f.path],file_to:receiver})).toMatchObject({ok:false,code:'file-delivery-not-granted'})
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'waiting',summary:'Not a delivery state',files:[f.path],file_to:receiver})).toMatchObject({ok:false,code:'file-delivery-arguments'})
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Missing target',files:[f.path]})).toMatchObject({ok:false,code:'files'})
      const elsewhere = join(f.project,'not-this-ticket.bin'); writeFileSync(elsewhere,'SYNTHETIC_UNOWNED')
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Wrong source',files:[elsewhere],file_to:receiver})).toMatchObject({ok:false,code:'source-path-denied'})
      expect(f.store.grantsBy(sender)).toEqual([])
    } finally { await f.h.stop() }
  })
  it('rolls back fresh grants when the report is refused, preserving previous accepted grants', async () => {
    const f = await team()
    try {
      await f.approve()
      const prior = await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Prior',files:[f.path],file_to:receiver})
      const spy = vi.spyOn(f.h,'report').mockReturnValue({ok:false,code:'synthetic-refusal',error:'isolated refusal'})
      writeFileSync(f.path,'second synthetic bytes')
      const refused = await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Refused',files:[f.path],file_to:receiver})
      expect(refused).toMatchObject({ok:false,code:'synthetic-refusal',reportCommitted:false,delivery:{state:'not-authorized'}})
      spy.mockRestore()
      expect(f.store.grantsBy(sender)).toHaveLength(1)
      expect(await f.call('a2a_file_fetch',receiver,{ref:prior.delivery.files[0].ref})).toMatchObject({ok:true})
    } finally { await f.h.stop() }
  })
  it('owner revocation/removal and file revoke/expiry remain separate from report acceptance', async () => {
    const f = await team()
    try {
      await f.approve()
      const out=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Result',files:[f.path],file_to:receiver})
      expect(out).toMatchObject({ok:true,delivery:{state:'granted'}})
      const grant=f.store.grantsBy(sender)[0]!
      expect(grantAdmits(grant.to,'fixture/session-receiver','fixture','fixture',()=>[receiver],false)).toBe(false) // no HTTP/CLI proof admits internal audiences
      expect(f.store.revoke(grant.sha256,grant.to,'another-sender')).toMatchObject({ok:false})
      expect(f.store.revoke(grant.sha256,grant.to,sender)).toMatchObject({ok:true})
      expect(await f.call('a2a_file_fetch',receiver,{ref:out.delivery.files[0].ref})).toMatchObject({ok:false,code:'not-granted'})
      const next=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Fresh explicit identity',files:[f.path],file_to:receiver,delivery_key:'second'})
      expect(next).toMatchObject({ok:true})
      f.removeReceiver()
      expect(await f.call('a2a_file_fetch',receiver,{ref:next.delivery.files[0].ref})).toMatchObject({ok:false,code:'not-granted'})
    } finally { await f.h.stop() }
  })

  it('accept dispatch reuses the recorded grant directly and a ready source cannot create another fresh delivery', async () => {
    const f = await team()
    try {
      await f.approve()
      const out=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'ready',summary:'Ready artifact',files:[f.path],file_to:receiver})
      expect(out).toMatchObject({ok:true,delivery:{state:'granted',reportAccepted:true}})
      expect(await f.call('a2a_file_fetch',receiver,{ref:out.delivery.files[0].ref})).toMatchObject({ok:true})
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Stale source assignment',files:[f.path],file_to:receiver,delivery_key:'new-after-ready'})).toMatchObject({ok:false,code:'file-delivery-not-granted'})
      const asked=f.h.request('Accept the approved artifact consumer') as {triggerId:string}; f.h.pass()
      expect(routeItem(f.h,{trigger_id:asked.triggerId,kind:'accept',title:'Wrong receiver',scope:'fixture',reason:'fixture',member:stranger,delivery_from:out.delivery.id})).toMatchObject({ok:false,code:'file-delivery-recipient',error:expect.stringContaining('omit delivery_from and retry')})
      const accepted=routeItem(f.h,{trigger_id:asked.triggerId,kind:'accept',title:'Approved consumer',scope:'fixture',reason:'fixture',member:receiver,delivery_from:out.delivery.id})
      expect(accepted).toMatchObject({ok:true})
      await vi.waitFor(()=>expect(f.h.executor.bindingFor(receiver,accepted.ticket_id as string)).toBeDefined())
      expect(f.sent.some(([who,text])=>who===receiver && text.startsWith('[superagent assignment]') && text.includes(out.delivery.files[0].ref))).toBe(true)
      expect(f.store.grantsBy(sender)).toHaveLength(1)
    } finally {await f.h.stop()}
  })
  it('refuses even an approved remote peer without publishing bytes or sending a file over the wire', async () => {
    const f=await team(true)
    try {
      await f.approve(remoteRef)
      expect(f.h.peerGrantViews(sender)).toEqual(expect.arrayContaining([expect.objectContaining({recipient:remoteRef})]))
      const before=f.wire.mock.calls.length
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Local-only slice',files:[f.path],file_to:remoteRef})).toMatchObject({ok:false,code:'file-delivery-not-granted',delivery:{state:'not-authorized',referenceGenerated:false}})
      expect(f.store.grantsBy(sender)).toHaveLength(0); expect(f.wire).toHaveBeenCalledTimes(before); expect(f.network).not.toHaveBeenCalled()
    } finally {await f.h.stop()}
  })
  it('losing the assignment after a stage rechecks binding and removes only its fresh grant', async () => {
    const f=await team()
    try {
      await f.approve()
      const real=f.store.lease.bind(f.store)
      vi.spyOn(f.store,'lease').mockImplementation((bytes,meta)=>{const staged=real(bytes,meta);f.removeSender();return staged})
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Binding changes in stage',files:[f.path],file_to:receiver})).toMatchObject({ok:false,code:'file-delivery-binding-changed',delivery:{state:'not-authorized'}})
      expect(f.store.grantsBy(sender)).toHaveLength(0)
    } finally {await f.h.stop()}
  })
  it('a real concurrent local fetch is not removed when the report refuses after staging', async () => {
    const f=await team(); let fetch:Promise<Record<string,any>>|undefined
    try {
      await f.approve()
      vi.spyOn(f.h,'report').mockImplementation(()=>{
        const delivery=f.h.ticketFileHost.files.forTicket(f.ticket).at(-1)!
        fetch=f.call('a2a_file_fetch',receiver,{ref:delivery.files[0]!.ref})
        return {ok:false,code:'synthetic-report-refusal',error:'report refused after independently authorized fetch'}
      })
      const out=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Concurrent fetch',files:[f.path],file_to:receiver})
      expect(await fetch).toMatchObject({ok:true})
      expect(out).toMatchObject({ok:false,reportCommitted:false,delivery:{state:'fetched',complete:true,reportAccepted:false}})
      expect(f.store.grantsBy(sender)).toHaveLength(1)
    } finally {await f.h.stop()}
  })
  it('restores a successful ready receipt when the final accepted journal write failed', async () => {
    const f=await team(); let reopened:SuperagentHost|undefined
    try {
      await f.approve()
      vi.spyOn(f.h.ticketFileHost.files,'acceptedReport').mockReturnValue(false)
      const out=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'ready',summary:'Durable host receipt',files:[f.path],file_to:receiver})
      expect(out).toMatchObject({ok:true,journalConfirmed:false,delivery:{state:'granted',reportAccepted:true}})
      reopened=f.open()
      const grant=f.store.grantsBy(sender)[0]!
      expect(reopened.ticketFileHost.admits(receiver,grant)).toBe(true)
      expect(reopened.ticketFileHost.files.get(out.delivery.id)?.accepted).toBe(false)
      expect(reopened.ticketFileHost.files.forTicket(f.ticket)[0]).toMatchObject({reportAccepted:true,state:'granted'})
    } finally {await reopened?.stop();await f.h.stop()}
  })
  it('a post-commit exception preserves the proven accepted grant rather than revoking a legitimate ready receipt', async()=>{
    const f=await team()
    try {
      await f.approve()
      const report=f.h.report.bind(f.h)
      vi.spyOn(f.h,'report').mockImplementation((...args)=>{const result=report(...args);if(result.ok)throw Error('synthetic post-commit transport failure');return result})
      const out=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'ready',summary:'Accepted before exception',files:[f.path],file_to:receiver})
      expect(out).toMatchObject({ok:false,code:'file-report-failed',reportCommitted:true,delivery:{state:'granted',reportAccepted:true}})
      expect(f.store.grantsBy(sender)).toHaveLength(1)
      expect(await f.call('a2a_file_fetch',receiver,{ref:out.delivery.files[0].ref})).toMatchObject({ok:true})
    } finally {await f.h.stop()}
  })
  it('revoking the approved peer stops fetching even while the blob grant remains live', async()=>{
    const f=await team()
    try {
      await f.approve()
      const out=await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Explicit receiving grant',files:[f.path],file_to:receiver})
      expect(out).toMatchObject({ok:true})
      const grant=f.h.peerGrantViews(sender)[0]!
      expect(f.h.peerChannelAdmin(undefined,'revoke',grant.id,'owner fixture revoke')).toMatchObject({ok:true})
      expect(f.store.grantsBy(sender)).toHaveLength(1)
      expect(await f.call('a2a_file_fetch',receiver,{ref:out.delivery.files[0].ref})).toMatchObject({ok:false,code:'not-granted'})
    } finally {await f.h.stop()}
  })
  it('keeps the existing question=null clearing semantics on an ordinary file report',async()=>{
    const f=await team()
    try {
      await f.approve()
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'blocked',summary:'Question to resolve',question:'Choose A or B?',options:['A','B'],recommended:'A'})).toMatchObject({ok:true})
      expect(f.h.store.tickets.get(f.ticket)?.attention?.question).toBe('Choose A or B?')
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Resolved with evidence',question:'null',files:[f.path],file_to:receiver})).toMatchObject({ok:true,delivery:{state:'granted'}})
      expect(f.h.store.tickets.get(f.ticket)?.attention).toBeUndefined()
    } finally {await f.h.stop()}
  })
  it('freezes the original dispatch root across cwd changes/restart while relative paths inside it still work',async()=>{
    const f=await team();let reopened:SuperagentHost|undefined
    try {
      await f.approve()
      const canonicalProject = realpathSync(f.project)
      expect(f.h.executor.workspaceFor(sender,f.ticket)).toBe(canonicalProject)
      const foreign=join(f.project,'..','other-project'), dir=join(foreign,'tmp',f.ticket)
      mkdirSync(dir,{recursive:true});writeFileSync(join(foreign,'package.json'),'{}');writeFileSync(join(dir,'outside.bin'),'SYNTHETIC_OUTSIDE_DISPATCH_ROOT')
      f.setWorkspace(foreign)
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Changed cwd is not new authority',files:[join('tmp',f.ticket,'outside.bin')],file_to:receiver})).toMatchObject({ok:false,code:'source-path-denied'})
      expect(f.store.grantsBy(sender)).toHaveLength(0)
      reopened=f.open();expect(reopened.executor.workspaceFor(sender,f.ticket)).toBe(canonicalProject)
      const worktree=join(f.project,'.worktrees',f.ticket), owned=join(worktree,'tmp',f.ticket)
      mkdirSync(owned,{recursive:true});writeFileSync(join(owned,'owned.bin'),f.bytes);f.setWorkspace(worktree)
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Relative owned artifact',files:[join('tmp',f.ticket,'owned.bin')],file_to:receiver})).toMatchObject({ok:true,delivery:{state:'granted'}})
    } finally {await reopened?.stop();await f.h.stop()}
  })
  it('never backfills an unknown original assignment scope from a later cwd',async()=>{
    const f=await team(false,false)
    try {
      await f.approve();f.setWorkspace(f.project)
      expect(f.h.executor.workspaceFor(sender,f.ticket)).toBeUndefined()
      expect(await f.call('a2a_ticket_report',sender,{ticket_id:f.ticket,state:'progress',summary:'Unknown original scope',files:[f.path],file_to:receiver})).toMatchObject({ok:false,code:'file-delivery-not-granted'})
      expect(f.store.grantsBy(sender)).toHaveLength(0)
    } finally {await f.h.stop()}
  })
})
