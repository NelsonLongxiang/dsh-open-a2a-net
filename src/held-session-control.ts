/**
 * Forward owner `stop`, `answer`, and `open` calls to held remote ACP sessions via `MachineAsks.does`, and the owner's `stop` and answers to what is asked
 * for a session in a window or another program of another machine, the model they choose for one, and which of their agents may speak to it.
 * Speaking to a held session goes through `sayInWindow` / `sayer` like any other remote session.
 * `open` and `answer` go through the same browser gate (`browserIn` + Mac `browsers.json`); `stop` is exempt, and so is closing a session to an agent.
 * Machine refusals carry only `code` (and `confirm`) on the wire and map to host-owned wording via `NOT_SAID`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/held-session-control
 */
import { posix, win32 } from 'node:path'
import { dshOpenInfo, openDshSession, type DshOpenDeps } from './dsh-open.ts'
import type { HarnessDid, HarnessDoes } from './harness-sessions.ts'
import type { MachineAsks } from './machine-asks.ts'
import { isHeldSession, letsIn, REPORTED_ID_SHAPE, turnWays, type AskedQuestion, type MachineReports, type SessionElsewhere } from './machine-reports.ts'
import { browserIn, NOT_SAID, refusedThere, type BrowserMark } from './machine-say.ts'
import { SESSION_ID_SHAPE } from './session-log-page.ts'
import { agentIn, readSpeaker, type OnBehalfOf } from './superagent/host/owner-delegate-scope.ts'
import type { DeferredOwnerProof } from './superagent/host/owner-proof.ts'
import { thrown } from './unattended.ts'
import { checkAnswers } from './user-session-answer.ts'
import { choiceIn, modelNow } from './user-session-model.ts'
import { cleanSessionName, RENAME_NAME_MAX } from './user-session-rename.ts'
import { OWNER_REQUEST_ID, ownerOnlySpeaker, PromptIdempotency } from './user-sessions.ts'

export interface HeldOutcome { readonly status: number; readonly response: Record<string, unknown>; readonly auditRefused?: true }
export interface HeldDeps {
  readonly reports?: MachineReports
  readonly asks: MachineAsks
  readonly stopIdem: PromptIdempotency
  readonly answerIdem: PromptIdempotency
  readonly openIdem: PromptIdempotency
  readonly renameIdem: PromptIdempotency
  readonly recallIdem: PromptIdempotency
  readonly modelIdem: PromptIdempotency
  readonly letsIdem: PromptIdempotency
  readonly asksIdem: PromptIdempotency
  readonly dshOpen?: DshOpenDeps
  readonly warn?: (message: string) => void
  readonly auditRefusal: (proof: DeferredOwnerProof, action: string, target: unknown, requestId: string, code: string) => void
}
export interface ReqIds { readonly auditRequestId: string; readonly clientRequestId?: string }

const SILENT_NEXT = 'send the same again with the same request_id: what was done already is not done twice'

const silent = (machineName: string): HeldOutcome => ({
  status: 504,
  response: { ok: false, code: 'machine-silent', error: `${machineName} did not answer in time`, next: SILENT_NEXT },
})

const browserAudit = (b: BrowserMark): { readonly name: string; readonly mark: string } => ({ name: b.name, mark: b.mark.slice(0, 8) })

type Found = { readonly ok: true; readonly row: SessionElsewhere; readonly questions?: readonly AskedQuestion[] } | { readonly ok: false; readonly outcome: HeldOutcome }

function findHeld(d: HeldDeps, id: string): Found {
  const row = d.reports?.sessions().find(r => r.id === id)
  if (row === undefined) return { ok: false, outcome: { status: 404, response: { ok: false, code: 'unknown-session', error: 'no machine tells of this session here' } } }
  if (!isHeldSession(row)) return { ok: false, outcome: { status: 409, response: { ok: false, code: 'not-held', error: 'this session was not opened by a2a-net and is read-only here' } } }
  if (row.state === 'lost' || !d.asks.hears(row.reporter, 'does')) return { ok: false, outcome: silent(row.machine.name) }
  return { ok: true, row }
}

/** A session whose turn can be ended from here (`stop`), whose queued words can be taken back (`recall`), whose model can be chosen (`model`), which can be told whether to ask first (`asks`), or which can be opened to an agent (`lets`). */
function findOpenTo(d: HeldDeps, id: string, way: 'stop' | 'recall' | 'model' | 'asks' | 'lets'): Found {
  const no = (status: number, code: string, error: string, why?: string): Found => ({ ok: false, outcome: { status, response: { ok: false, code, error, ...(why === undefined ? {} : { why }) } } })
  const row = d.reports?.sessions().find(r => r.id === id)
  if (row === undefined) return no(404, 'unknown-session', 'no machine tells of this session here')
  const can = turnWays(row, true, d.asks.hears(row.reporter, 'does'))[way]
  if (can === true) return { ok: true, row }
  if (can === 'ambiguous') return no(409, 'ambiguous-session', `several machines report that session; ${{ stop: 'nothing was stopped', recall: 'nothing was recalled', model: 'its model was not changed', asks: 'nothing was changed', lets: 'it was opened to nobody' }[way]}`)
  if (can === 'lost') return { ok: false, outcome: silent(row.machine.name) }
  const { code, error, why } = refusedThere(`no-${way}`, can) ?? refusedThere('window', can) ?? refusedThere(`no-${way}`, 'no-entry')!
  return no(409, code, error, why)
}

/** The questions of a session that stand open on another machine under this key. Several machines may tell of one session: the key is that of the one where it asks. */
function findAsked(d: HeldDeps, id: string, key: string): Found {
  const no = (status: number, code: string, error: string): Found => ({ ok: false, outcome: { status, response: { ok: false, code, error } } })
  const rows = d.reports?.sessions().filter(row => row.id === id) ?? []
  const asking = rows.flatMap(row => { const questions = row.waiting?.find(matter => matter.key === key)?.questions; return questions === undefined ? [] : [{ ok: true as const, row, questions }] })
  if (rows.length === 0) return no(404, 'unknown-session', 'no machine tells of this session here')
  if (asking.length > 1) return no(409, 'ambiguous-session', 'several machines tell of this question; nothing was delivered')
  const [found] = asking
  if (found === undefined) return no(409, 'gone', NOT_SAID.gone![1])
  return d.asks.hears(found.row.reporter, 'does') ? found : { ok: false, outcome: silent(found.row.machine.name) }
}

/** A session that can be renamed from here: reported by a new reporter with `rename: true`, not ambiguous, not lost, not held ACP. */
function findRenameable(d: HeldDeps, id: string): Found {
  const no = (status: number, code: string, error: string, why?: string): Found => ({ ok: false, outcome: { status, response: { ok: false, code, error, ...(why === undefined ? {} : { why }) } } })
  const row = d.reports?.sessions().find(r => r.id === id)
  if (row === undefined) return no(404, 'unknown-session', 'no machine tells of this session here')
  if (row.ambiguous) return no(409, 'ambiguous-session', 'several machines report that session; nothing was renamed')
  if (row.state === 'lost') return { ok: false, outcome: silent(row.machine.name) }
  if (row.renames !== true) return no(409, 'older', `${row.machine.name} does not support renaming sessions: the a2a-net there is older`)
  if (row.rename !== true || isHeldSession(row)) {
    const why = row.mute ?? (row.why === 'exited' || row.why === 'dialog' ? row.why : row.ways?.stop === 'dialog' ? 'dialog' : isHeldSession(row) ? 'window' : row.harness === 'pi-web' ? 'closed' : row.say !== true ? 'off' : 'window')
    const refused = refusedThere('window', why) ?? refusedThere('window', 'window')!
    return no(refused.status, refused.code, refused.error, refused.why)
  }
  if (!d.asks.hears(row.reporter, 'does')) return { ok: false, outcome: silent(row.machine.name) }
  return { ok: true, row }
}

/** What was done, or may have been: under the same number it is not done again. */
const isKept = ({ ok, code }: Record<string, unknown>): boolean => ok === true || String(code).endsWith('-unconfirmed')

/** Sends once per request_id while in flight or after what {@link isKept}; releases on any other failure (including 504) so retries ask the machine again. */
async function once(d: HeldDeps, idem: PromptIdempotency, requestId: string | undefined, key: string, send: () => Promise<HeldOutcome>, onConflict: () => void): Promise<HeldOutcome> {
  const before = requestId === undefined ? undefined : idem.lookup(requestId)
  if (before !== undefined && before.key !== key) {
    onConflict()
    return { status: 409, response: { ok: false, code: 'request-id-conflict', error: 'this request_id was used for something else' } }
  }
  if (before !== undefined) {
    const made = await (before.response.made as Promise<HeldOutcome>)
    return isKept(made.response) ? { ...made, response: { ...made.response, replayed: true } } : made
  }
  const made = send().catch((error: unknown): HeldOutcome => {
    d.warn?.(`a2a: a session request failed: ${thrown(error)}`)
    return { status: 500, response: { ok: false, code: 'deliver-failed', error: 'the request failed on this host' } }
  })
  if (requestId === undefined) return await made
  idem.register(requestId, key, { made })
  const out = await made
  if (!isKept(out.response)) idem.revoke(requestId)
  return out
}

async function forward(
  d: HeldDeps, row: { readonly reporter: string; readonly machine: { readonly name: string } }, what: HarnessDoes,
  reqId: string | undefined, browser: BrowserMark | undefined, audit: Readonly<Record<string, unknown>>, proof: DeferredOwnerProof,
  toOk: (did: Extract<HarnessDid, { readonly ok: true }>) => Record<string, unknown>,
): Promise<HeldOutcome> {
  try {
    const did = await d.asks.does(row.reporter, what, reqId, browser)
    if (did === undefined) {
      proof.commit({ ...audit, phase: 'delivery-failed', outcome: 'machine-silent', code: 'machine-silent' })
      return silent(row.machine.name)
    }
    if (!did.ok) {
      const { status, code, error, why } = refusedThere(did.code, did.why) ?? refusedThere('failed', undefined)!, reason = why === undefined ? {} : { why }
      proof.commit({ ...audit, phase: 'delivery-failed', outcome: 'delivery-failed', code, ...reason })
      return { status, response: { ok: false, code, error, ...reason, ...(code === 'browser-asks' && did.confirm !== undefined ? { confirm: did.confirm } : {}), ...(code === 'model-unavailable' && did.models !== undefined ? { models: did.models } : {}) } }
    }
    return { status: 200, response: toOk(did) }
  } catch {
    try { proof.commit({ ...audit, phase: 'delivery-failed', outcome: 'delivery-failed', code: 'deliver-failed' }) } catch { /* best-effort refusal audit */ }
    return { status: 500, response: { ok: false, code: 'deliver-failed', error: 'the request failed on this host' } }
  }
}

export async function heldStop(d: HeldDeps, proof: DeferredOwnerProof, id: string, reqId: ReqIds): Promise<HeldOutcome> {
  const key = JSON.stringify([id, proof.delegate?.id ?? null, proof.onBehalfOf?.id, proof.onBehalfOf?.name])
  return await once(d, d.stopIdem, reqId.clientRequestId, key, async () => {
    const target = findOpenTo(d, id, 'stop')
    if (!target.ok) { d.auditRefusal(proof, 'stop', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
    const audit = { action: 'stop', target: id, request_id: reqId.auditRequestId, phase: 'accepted', outcome: 'stop-requested' }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    return await forward(d, target.row, { do: 'stop', session: id }, reqId.clientRequestId, undefined, audit, proof, ({ stopped, why, command, resumed }) => ({
      ok: true, id, stopped: stopped === true, ...(why === undefined ? {} : { why }), ...(command === undefined ? {} : { command }), ...(resumed === undefined ? {} : { resumed }),
      ...(reqId.clientRequestId !== undefined ? { request_id: reqId.clientRequestId } : {}),
    }))
  }, () => d.auditRefusal(proof, 'stop', id, reqId.auditRequestId, 'request-id-conflict'))
}

/** Rename a session on another machine (`claude-code`, `antigravity`, `codex`, or `pi-web`). Never logs or audits the name text itself. */
export async function heldRename(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const { id } = f, delegate = proof.delegate ?? { id: null, name: 'browser-owner' }
  const deny = (status: number, code: string, error: string): HeldOutcome => { d.auditRefusal(proof, 'rename', id, reqId.auditRequestId, code); return { status, response: { ok: false, code, error } } }
  const owned = ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' })
  if (!owned.ok) return deny(owned.status, owned.code, owned.error)
  const { speaker } = owned
  const name = cleanSessionName(f.name)
  if (name === undefined) return deny(400, 'name', `name must be 1 to ${String(RENAME_NAME_MAX)} visible characters on one line`)
  if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id)) return deny(400, 'id', 'id must be the id of a session on another machine (<harness>:<id>)')
  if (reqId.clientRequestId === undefined) return deny(400, 'request-id', 'renaming on another machine needs a request_id: under one number it is done once')
  const browser = browserIn(f.browser)
  if (browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  const requestId = reqId.clientRequestId
  const key = JSON.stringify([id, name, proof.delegate?.id ?? null, proof.onBehalfOf?.id, proof.onBehalfOf?.name, speaker])
  return await once(d, d.renameIdem, requestId, key, async () => {
    const target = findRenameable(d, id)
    if (!target.ok) { d.auditRefusal(proof, 'rename', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
    const audit = { action: 'rename', target: id, chars: [...name].length, speaker, browser: browserAudit(browser), request_id: reqId.auditRequestId, phase: 'accepted', outcome: 'rename-requested' }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    return await forward(d, target.row, { do: 'rename', session: id, name, speaker }, requestId, browser, audit, proof, ({ name: stored, shows }) => ({
      ok: true, id, name: stored ?? name, shows: shows ?? 'now', request_id: requestId,
    }))
  }, () => d.auditRefusal(proof, 'rename', id, reqId.auditRequestId, 'request-id-conflict'))
}

/** Recall one queued message of the owner's, or of an agent the session is open to, on another machine (`codex`, held ACP, etc.). Never logs text or content hash. */
export async function heldRecall(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const { id, said } = f, delegate = proof.delegate ?? { id: null, name: 'browser-owner' }
  const deny = (status: number, code: string, error: string): HeldOutcome => { d.auditRefusal(proof, 'recall', id, reqId.auditRequestId, code); return { status, response: { ok: false, code, error } } }
  const named = readSpeaker(f.speaker), agent = named?.kind === 'agent' ? named.id : undefined
  const owned = agent === undefined ? ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' }) : { ok: true as const, speaker: named! }
  if (!owned.ok) return deny(owned.status, owned.code, owned.error)
  const { speaker } = owned
  if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id)) return deny(400, 'id', 'id must be the id of a session on another machine (<harness>:<id>)')
  if (typeof said !== 'string' || !OWNER_REQUEST_ID.test(said)) return deny(400, 'said', 'said must be the request_id of the queued message (1 to 64 of letters, digits, . _ : -)')
  if (reqId.clientRequestId === undefined) return deny(400, 'request-id', 'recalling on another machine needs a request_id: under one number it is done once')
  const browser = agent === undefined ? browserIn(f.browser) : undefined, row = agent === undefined ? undefined : d.reports?.sessions().find(r => r.id === id)
  if (agent === undefined && browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  if (row !== undefined && !row.ambiguous && !letsIn(row, agent, delegate.id)) return deny(403, 'speaker-not-open', NOT_SAID['speaker-not-open']![1])
  const requestId = reqId.clientRequestId
  const target = findOpenTo(d, id, 'recall')
  if (!target.ok) { d.auditRefusal(proof, 'recall', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
  const audit = { action: 'recall', target: id, said, speaker, ...(browser === undefined ? {} : { browser: browserAudit(browser) }), request_id: reqId.auditRequestId, phase: 'accepted', outcome: 'recall-requested' }
  if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
  const by = proof.delegate?.id ?? undefined
  return await forward(d, target.row, { do: 'recall', session: id, said, speaker, ...(by !== undefined ? { by } : {}) }, requestId, browser, audit, proof, ({ recalled, replayed, why }) => ({
    ok: true, id, recalled: recalled === true, ...(recalled === true && replayed === true ? { replayed: true } : {}), ...(recalled !== true && why !== undefined ? { why } : {}), request_id: requestId,
  }))
}

/**
 * Opens a session of another machine to an agent of the owner's, or closes it again. Only the owner opens one, from a browser that may speak there, and with a delegate of theirs:
 * what the agent says comes with the same one. Whoever may bring their words may close it. That is written down here first: a machine that cannot be reached now does it with its next report.
 */
export async function heldLets(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const { id, on } = f, delegate = proof.delegate ?? { id: null, name: 'browser-owner' }, asked = (f.agent ?? {}) as Partial<Record<keyof OnBehalfOf, unknown>>
  const deny = (status: number, code: string, error: string): HeldOutcome => { d.auditRefusal(proof, 'lets', id, reqId.auditRequestId, code); return { status, response: { ok: false, code, error } } }
  const owned = on === false ? undefined : ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' })
  if (owned?.ok === false) return deny(owned.status, owned.code, owned.error)
  if (owned === undefined && proof.delegate && proof.scope?.includes('session.owner-voice') !== true) return deny(403, 'owner-voice-required', "whoever asks may not bring the owner's own words")
  if (typeof on !== 'boolean') return deny(400, 'on', 'on must be true, to open the session to this agent, or false, to close it')
  if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id)) return deny(400, 'id', 'id must be the id of a session on another machine (<harness>:<id>)')
  const agent = agentIn(on ? asked : { id: asked.id, name: '-' })
  if (agent === null) return deny(400, 'agent', 'agent must be { id, name }, up to 64 and 32 characters')
  const requestId = reqId.clientRequestId
  if (requestId === undefined) return deny(400, 'request-id', 'this needs a request_id: under one number a session is opened once')
  const line = { action: 'lets', target: id, on, request_id: reqId.auditRequestId, phase: 'accepted', outcome: 'lets-requested' }
  const toOk = ({ opened = [], back = [], going = [] }: Extract<HarnessDid, { readonly ok: true }>): Record<string, unknown> => ({ ok: true, id, opened, recalled: back, going, request_id: requestId })
  if (owned === undefined) {
    const where = d.reports?.where(id, agent.id) ?? [], audit = { ...line, agent: { id: agent.id } }
    if (where.length === 0) return deny(404, 'unknown-session', 'no machine tells of this session here')
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    d.reports?.lets(id, agent.id, false)
    // Each machine says what it has, also where another does not answer. One whose program opens none has nothing of it.
    const all = await Promise.all(where.filter(one => !one.older).map(one => forward(d, one, { do: 'lets', session: id, agent: { id: agent.id }, on: false }, requestId, undefined, audit, proof, toOk)))
    const not = all.find(({ status }) => status !== 200), of = (key: 'opened' | 'recalled' | 'going'): unknown[] => all.flatMap(({ response }) => (response[key] ?? []) as unknown[])
    return { status: not?.status ?? 200, response: { ...(not?.response ?? toOk({ ok: true })), opened: of('opened'), recalled: of('recalled'), going: of('going') } }
  }
  const { speaker } = owned, browser = browserIn(f.browser), by = proof.delegate?.id
  if (by === undefined) return deny(403, 'owner-delegate-required', 'a session is opened to an agent with a delegate whose scope names session.owner-voice: the words of the agent come with the same one')
  if (browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  return await once(d, d.letsIdem, requestId, JSON.stringify([id, agent, by, proof.onBehalfOf?.id, proof.onBehalfOf?.name, speaker]), async () => {
    const target = findOpenTo(d, id, 'lets')
    if (!target.ok) { d.auditRefusal(proof, 'lets', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
    const audit = { ...line, agent, speaker, browser: browserAudit(browser) }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    d.reports?.lets(id, agent.id, true)
    return await forward(d, target.row, { do: 'lets', session: id, agent, on: true, by, speaker }, requestId, browser, audit, proof, toOk)
  }, () => d.auditRefusal(proof, 'lets', id, reqId.auditRequestId, 'request-id-conflict'))
}

/** Whether the owner is asked before each step of a session that was opened from here: only they say so, and from a browser that may speak there. */
export async function heldAsks(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const { session: id, asks_first: asksFirst } = f, delegate = proof.delegate ?? { id: null, name: 'browser-owner' }
  const deny = (status: number, code: string, error: string): HeldOutcome => { d.auditRefusal(proof, 'asks', id, reqId.auditRequestId, code); return { status, response: { ok: false, code, error } } }
  const owned = ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' })
  if (!owned.ok) return deny(owned.status, owned.code, owned.error)
  if (typeof asksFirst !== 'boolean') return deny(400, 'asks_first', 'asks_first must be true, to be asked before each step, or false, to have each allowed')
  if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id)) return deny(400, 'session', 'session must be the id of a session on another machine (<harness>:<id>)')
  const requestId = reqId.clientRequestId, browser = browserIn(f.browser), { speaker } = owned
  if (requestId === undefined) return deny(400, 'request-id', 'this needs a request_id: under one number it is done once')
  if (browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  return await once(d, d.asksIdem, requestId, JSON.stringify([id, asksFirst, proof.delegate?.id ?? null, proof.onBehalfOf?.id, proof.onBehalfOf?.name, speaker]), async () => {
    const held = findHeld(d, id), target = held.ok ? findOpenTo(d, id, 'asks') : held
    if (!target.ok) { d.auditRefusal(proof, 'asks', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
    const audit = { action: 'asks', target: id, asksFirst, speaker, browser: browserAudit(browser), request_id: reqId.auditRequestId, phase: 'accepted', outcome: 'asks-requested' }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    return await forward(d, target.row, { do: 'asks', session: id, asksFirst, speaker }, requestId, browser, audit, proof, ({ at, by }) => ({ ok: true, session: id, asks_first: asksFirst, at, ...(by === undefined ? {} : { by }), request_id: requestId }))
  }, () => d.auditRefusal(proof, 'asks', id, reqId.auditRequestId, 'request-id-conflict'))
}

/** What a session in a window of another machine can run on, and what it runs on now. */
export async function heldModels(d: HeldDeps, proof: DeferredOwnerProof, id: string, requestId: string): Promise<HeldOutcome> {
  const target = findOpenTo(d, id, 'model')
  if (!target.ok) { d.auditRefusal(proof, 'model-look', id, requestId, String(target.outcome.response.code)); return target.outcome }
  const audit = { action: 'model-look', target: id, request_id: requestId }
  if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
  // Chosen in its own list, it stays with this session: no setting of its user's is touched.
  return await forward(d, target.row, { do: 'models', session: id }, undefined, undefined, audit, proof, ({ current, models }) => ({ ok: true, id, ...(current === undefined ? {} : { current }), models, touches: [] }))
}

/** Gives a session in a window of another machine a model of its list, with a thinking level. */
export async function heldModel(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const { id } = f, delegate = proof.delegate ?? { id: null, name: 'browser-owner' }
  const deny = (status: number, code: string, error: string): HeldOutcome => { d.auditRefusal(proof, 'model', id, reqId.auditRequestId, code); return { status, response: { ok: false, code, error } } }
  const owned = ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' })
  if (!owned.ok) return deny(owned.status, owned.code, owned.error)
  const { speaker } = owned, choice = choiceIn(f)
  if ('status' in choice) return deny(choice.status, String(choice.response.code), String(choice.response.error))
  if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id)) return deny(400, 'id', 'id must be the id of a session on another machine (<harness>:<id>)')
  if (!id.startsWith(`${choice.provider}:`)) return deny(400, 'model', 'provider must be the one that the list of this session names')
  if (reqId.clientRequestId === undefined) return deny(400, 'request-id', 'choosing a model on another machine needs a request_id: under one number it is done once')
  const browser = browserIn(f.browser)
  if (browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  const requestId = reqId.clientRequestId, { model, reasoningEffort: effort } = choice
  const key = JSON.stringify([id, model, effort, proof.delegate?.id ?? null, proof.onBehalfOf?.id, proof.onBehalfOf?.name, speaker])
  return await once(d, d.modelIdem, requestId, key, async () => {
    const target = findOpenTo(d, id, 'model')
    if (!target.ok) { d.auditRefusal(proof, 'model', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
    const audit = { action: 'model', target: id, model: modelNow(choice), speaker, browser: browserAudit(browser), request_id: reqId.auditRequestId, phase: 'accepted', outcome: 'model-requested' }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    return await forward(d, target.row, { do: 'model', session: id, model, ...(effort === undefined ? {} : { effort }), speaker }, requestId, browser, audit, proof, ({ was, current, from }) => ({
      ok: true, id, ...(was === undefined ? {} : { was }), current, ...(from === undefined ? {} : { from }), request_id: requestId,
    }))
  }, () => d.auditRefusal(proof, 'model', id, reqId.auditRequestId, 'request-id-conflict'))
}

/** An `option` for an approval that a held session waits for, or `answers` to what a session in a window asks its user. */
export async function heldAnswer(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const { id, key: askKey, option, answers } = f, delegate = proof.delegate ?? { id: null, name: 'browser-owner' }
  const deny = (status: number, code: string, error: string): HeldOutcome => { d.auditRefusal(proof, 'answer', id, reqId.auditRequestId, code); return { status, response: { ok: false, code, error } } }
  const owned = ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' })
  if (!owned.ok) return deny(owned.status, owned.code, owned.error)
  const { speaker } = owned
  if (typeof id === 'string' && SESSION_ID_SHAPE.test(id)) return deny(400, 'option', 'DSH sessions take answers, not option')
  if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id)) return deny(400, 'id', 'id must be the id of a session on another machine (<harness>:<id>)')
  if (typeof askKey !== 'string' || askKey.length < 1 || askKey.length > 200) return deny(400, 'key', 'key must be the key of what the session waits for')
  if (answers === undefined && (typeof option !== 'string' || option.length < 1 || option.length > 200)) return deny(400, 'option', 'option must be a non-empty permission option key')
  if (reqId.clientRequestId === undefined) return deny(400, 'request-id', 'answering on another machine needs a request_id')
  const browser = browserIn(f.browser)
  if (browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  const requestId = reqId.clientRequestId
  const key = JSON.stringify([id, askKey, option ?? answers, proof.delegate?.id ?? null, proof.onBehalfOf?.id, proof.onBehalfOf?.name, speaker])
  return await once(d, d.answerIdem, requestId, key, async () => {
    const target = answers === undefined ? findHeld(d, id) : findAsked(d, id, askKey)
    if (!target.ok) { d.auditRefusal(proof, 'answer', id, reqId.auditRequestId, String(target.outcome.response.code)); return target.outcome }
    // Codex takes each of its questions by itself.
    const checked = target.questions === undefined ? undefined : checkAnswers(target.questions, answers, id.startsWith('codex:'))
    if (typeof checked === 'string') return deny(400, 'answers', checked)
    const line = { speaker, browser: browserAudit(browser), request_id: reqId.auditRequestId, phase: 'accepted' }
    const audit = { action: 'answer', target: id, key: askKey, ...(checked === undefined ? { option } : { count: checked.length }), ...line }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    const what: HarnessDoes = { do: 'answer', session: id, key: askKey, ...(checked === undefined ? { option: option as string } : { answers: checked }) }
    return await forward(d, target.row, what, requestId, browser, audit, proof, ({ taken, until }) => ({
      ok: true, id, key: askKey, ...(checked === undefined ? { option } : {}), taken: taken !== false, ...(taken === false ? { delivered: 'queued', ...(until !== undefined ? { until } : {}) } : {}), speaker, request_id: requestId,
    }))
  }, () => d.auditRefusal(proof, 'answer', id, reqId.auditRequestId, 'request-id-conflict'))
}

/** What to do next about a refusal that means something else at the other addresses. */
const OPEN_NEXT: Readonly<Record<string, string>> = {
  busy: 'retry in a little while with the same request_id; when every slot is taken, stop one of the sessions a2a-net opened on that machine',
  'unknown-session': 'choose one of machines[].closed on GET /__dsh_a2a/user/session/open',
}

/** Open a session of this host (`harness: 'dsh'`), or one on a machine whose report program runs with `--open`, where the browser has to be known. */
export async function heldOpen(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome> {
  const delegate = proof.delegate ?? { id: null, name: 'browser-owner' }
  const deny = (status: number, code: string, error: string, next?: string): HeldOutcome => { d.auditRefusal(proof, 'open', undefined, reqId.auditRequestId, code); return { status, response: { ok: false, code, error, ...(next !== undefined ? { next } : {}) } } }
  const owned = ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' })
  if (!owned.ok) return deny(owned.status, owned.code, owned.error)
  const { speaker } = owned, { harness } = f, requestId = reqId.clientRequestId
  if (requestId === undefined) return deny(400, 'request-id', 'opening a session needs a request_id: under one number it is opened once')
  const who = [proof.delegate?.id ?? null, proof.onBehalfOf?.id ?? null, proof.onBehalfOf?.name ?? null, speaker], line = { action: 'open', harness, speaker, request_id: reqId.auditRequestId }
  const conflict = (): void => d.auditRefusal(proof, 'open', undefined, reqId.auditRequestId, 'request-id-conflict')
  if (harness === 'dsh') {
    if (f.session !== undefined) return deny(400, 'session', 'a session of this host is not closed: speak to it, that wakes it', 'send the words with POST /__dsh_a2a/user/session/prompt, or leave session out to open a new one')
    const { dshOpen } = d, { workspace, preset } = f
    return await once(d, d.openIdem, requestId, JSON.stringify([harness, workspace, preset, ...who]), async () => {
      const can = dshOpen === undefined ? undefined : await dshOpenInfo(dshOpen), into = can?.workspaces.find(w => w.id === workspace)
      if (dshOpen === undefined || can === undefined) return deny(501, 'no-open-api', 'this version of DSH offers no way to open a session')
      if (into === undefined) return deny(400, 'workspace', 'this host has no workspace with that id')
      const runs = preset === undefined ? into.preset : can.presets.find(p => p.id === preset)?.id
      if (runs === undefined && preset !== undefined) return deny(400, 'preset', 'this host has no preset with that id')
      const audit = { ...line, ...(runs !== undefined ? { preset: runs } : {}) }
      if (!proof.commit({ ...audit, phase: 'accepted' })) return { status: 503, response: {}, auditRefused: true }
      const out = await openDshSession(dshOpen, into.id, runs, requestId)
      if (!out.ok) {
        proof.commit({ ...audit, phase: 'delivery-failed', outcome: 'delivery-failed', code: out.code })
        return { status: out.status, response: { ok: false, code: out.code, ...(out.why !== undefined ? { why: out.why } : {}), error: out.error } }
      }
      proof.commit({ ...audit, phase: 'delivered', target: out.id })
      return { status: 200, response: { ok: true, id: out.id, workspace: into.id, ...(out.preset !== undefined ? { preset: out.preset } : {}), ...(out.joined ? {} : { joined: false }), request_id: requestId } }
    }, conflict)
  }
  const { machine, home, folder, session } = f
  if (session !== undefined && (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session))) {
    return deny(400, 'session', 'session must be a closed session id (<harness>:<id>)')
  }
  const sessionHarness = typeof session === 'string' ? session.slice(0, session.indexOf(':')) : undefined
  if (sessionHarness !== undefined && harness !== undefined && harness !== sessionHarness) {
    return deny(400, 'session', 'session id does not match harness')
  }
  const targetHarness = sessionHarness !== undefined ? sessionHarness : harness
  const asksFirst = f.asks_first === undefined ? true : f.asks_first
  if (typeof asksFirst !== 'boolean') return deny(400, 'asks_first', 'asks_first must be a boolean')
  const name = f.name
  if (name !== undefined && (typeof name !== 'string' || name.trim() === '' || [...name].length > 200 || /[\r\n]/.test(name))) return deny(400, 'name', 'name must be a single-line string up to 200 characters')
  const model = f.model
  if (model !== undefined && (typeof model !== 'string' || model.trim() === '' || model.length > 200 || /[\r\n]/.test(model))) return deny(400, 'model', 'model must be a non-empty string up to 200 characters')
  const effort = f.effort
  if (effort !== undefined && (typeof effort !== 'string' || effort.trim() === '' || effort.length > 64 || /[\r\n]/.test(effort))) return deny(400, 'effort', 'effort must be a non-empty string up to 64 characters')
  const browser = browserIn(f.browser)
  if (browser === undefined) return deny(400, 'browser', NOT_SAID.browser![1])
  return await once(d, d.openIdem, requestId, JSON.stringify([targetHarness, machine, home, session ?? null, folder, asksFirst, name, model, effort, ...who]), async () => {
    const openers = d.reports?.openers(r => d.asks.hears(r, 'does')) ?? []
    const opener = openers.find(o => o.machine.id === machine && o.home === home)
    if (opener === undefined) {
      const known = d.reports?.knownAs(machine, home)
      if (known === undefined) return deny(404, 'unknown-machine', 'no online machine with --open enabled has this machine id and home')
      d.auditRefusal(proof, 'open', undefined, reqId.auditRequestId, 'machine-silent')
      return silent(known)
    }
    if (typeof targetHarness !== 'string' || !opener.opens.includes(targetHarness)) return deny(409, 'harness', `${opener.machine.name} does not open this harness`)
    // A program that knows of no closed sessions would open a new one in that folder.
    if (session !== undefined && opener.closed === undefined) {
      return deny(404, 'unknown-session', `${opener.machine.name} tells of no closed sessions: the a2a-net there is older`, 'upgrade a2a-net on that machine and start a2a-net user report --open again')
    }
    const closedEntry = opener.closed?.find(c => c.id === session)
    if (session === undefined) {
      if (typeof folder !== 'string' || !opener.folders.includes(folder)) return deny(400, 'folder', `folder is not in ${opener.machine.name}'s allowed directory list`)
    } else {
      if (folder !== undefined && (typeof folder !== 'string' || !(posix.isAbsolute(folder) || win32.isAbsolute(folder)))) return deny(400, 'folder', 'folder must be an absolute path')
      if (closedEntry !== undefined && folder !== undefined && folder !== closedEntry.folder) return deny(400, 'folder', 'folder does not match this closed session')
      if (closedEntry !== undefined && name !== undefined && name.trim() !== closedEntry.name) return deny(400, 'name', 'name does not match this closed session')
    }
    const what: HarnessDoes = {
      do: 'open', harness: targetHarness, asksFirst, by: speaker.name,
      ...(typeof session === 'string' ? { session } : {}),
      ...(typeof folder === 'string' ? { folder } : {}),
      ...(name !== undefined ? { name: name.trim() } : {}),
      ...(model !== undefined ? { model: model.trim() } : {}),
      ...(effort !== undefined ? { effort: effort.trim() } : {}),
    }
    const audit = { ...line, harness: targetHarness, ...(typeof session === 'string' ? { target: session } : {}), machine: opener.machine.id, asksFirst, browser: browserAudit(browser), phase: 'accepted' }
    if (!proof.commit(audit)) return { status: 503, response: {}, auditRefused: true }
    const out = await forward(d, opener, what, requestId, browser, audit, proof, did => {
      proof.commit({ ...audit, phase: 'delivered', target: did.id })
      const resolvedFolder = did.folder ?? (typeof folder === 'string' ? folder : closedEntry?.folder)
      return { ok: true, id: did.id, harness: targetHarness, machine: opener.machine, ...(resolvedFolder !== undefined ? { folder: resolvedFolder } : {}), asksFirst, speaker, request_id: requestId }
    })
    const next = OPEN_NEXT[String(out.response.code)]
    return next === undefined ? out : { ...out, response: { ...out.response, next } }
  }, conflict)
}
