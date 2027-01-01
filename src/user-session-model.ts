/**
 * The models a session can run on, and the owner's choice of one (#951 v3).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-model
 */
import type { OnBehalfOf } from './superagent/host/owner-delegate-scope.ts'
import type { ModelChoice } from './user-session-reset.ts'
import type { PromptIdempotency } from './user-sessions.ts'

/** A model of the list. One flat list, whatever harness the session is of. */
export interface ModelRow {
  /** Whose model it is, where the harness has models of several. */
  readonly provider?: string
  readonly id: string
  readonly name: string
  readonly note?: string
  /** How hard it can be told to think; empty when that cannot be said to it, left out when it is known only once the model is chosen. */
  readonly efforts?: ReadonlyArray<{ readonly id: string; readonly name: string }>
  /** What it does when nothing is chosen. */
  readonly defaultEffort?: string
}
/** The model of a session by its id in the list, with what that stands for by now where it is another (`name`). */
export interface ModelNow { readonly provider?: string; readonly model: string; readonly name?: string; readonly effort?: string }

/** DSH's services for this; each is left out where a host has none. */
export interface HostModels {
  catalog?(): Promise<unknown>
  /** Checks the choice and records it, beside no other change of the session. It counts from the next step on, in the middle of a turn too: a request that is just being tried again stays with the model it began with. */
  select?(choice: { sessionId: string; provider: string; model: string; reasoningEffort?: string }): Promise<unknown>
}
/** @param get - reads one of the host's services. From 0.3.0 on its list of models is a service of its own. */
export function hostModels(get: (name: string) => unknown): HostModels {
  const sessions = get('sessionController') as { modelCatalog?(): Promise<unknown>; selectModel?: HostModels['select'] } | undefined
  const models = get('modelController') as { catalog?(): Promise<unknown> } | undefined
  return {
    ...(typeof models?.catalog === 'function' ? { catalog: () => models.catalog!() } : typeof sessions?.modelCatalog === 'function' ? { catalog: () => sessions.modelCatalog!() } : {}),
    ...(typeof sessions?.selectModel === 'function' ? { select: choice => sessions.selectModel!(choice) } : {}),
  }
}

const object = (value: unknown): Readonly<Record<string, unknown>> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const list = (value: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> => Array.isArray(value) ? value.map(object) : []
const named = ({ id, name }: Readonly<Record<string, unknown>>): { id: string; name: string } => ({ id: String(id), name: typeof name === 'string' ? name : String(id) })

/** The host's catalogue as one list. Providers that could not be asked are named; why not is in their own words, which may hold an address or a key: it stays here. */
export function modelRows(catalog: unknown): { readonly models: readonly ModelRow[]; readonly unlisted?: readonly string[] } {
  const { groups, failures } = object(catalog), unlisted = list(failures).map(one => named(one).name)
  const models = list(groups).flatMap(group => list(group.models).map((model): ModelRow => {
    const { efforts, defaultEffort } = object(model.reasoning)
    return { provider: String(group.id), ...named(model), ...(typeof model.description === 'string' ? { note: model.description } : {}), efforts: list(efforts).map(named), ...(typeof defaultEffort === 'string' ? { defaultEffort } : {}) }
  }))
  return { models, ...(unlisted.length > 0 ? { unlisted } : {}) }
}

/** What DSH has recorded for a session. */
export const modelNow = (choice: ModelChoice | null | undefined): ModelNow | undefined =>
  choice ? { provider: choice.provider, model: choice.model, ...(choice.reasoningEffort !== undefined ? { effort: choice.reasoningEffort } : {}) } : undefined

const NAME = /^[^\p{Cc}]{1,200}$/u
const isName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value)
/** What another machine says of the model of a session, built anew from the known fields; undefined when it is none. */
export function readModelNow(value: unknown): ModelNow | undefined {
  const { provider, model, name, effort } = object(value)
  return isName(model) ? { ...(isName(provider) ? { provider } : {}), model, ...(isName(name) ? { name } : {}), ...(isName(effort) ? { effort } : {}) } : undefined
}
/** And of those it can have: at most 200, without the rows that are none. */
export function readModels(value: unknown): readonly ModelRow[] {
  return list(value).slice(0, 200).flatMap(({ provider, id, name, note, efforts, defaultEffort }): ModelRow[] => !isName(id) || !isName(name) ? [] : [{
    ...(isName(provider) ? { provider } : {}), id, name, ...(typeof note === 'string' ? { note: note.replace(/\p{Cc}+/gu, ' ').slice(0, 500) } : {}),
    ...(Array.isArray(efforts) ? { efforts: list(efforts).slice(0, 20).flatMap(one => isName(one.id) && isName(one.name) ? [{ id: one.id, name: one.name }] : []) } : {}), ...(isName(defaultEffort) ? { defaultEffort } : {}),
  }])
}

interface Answer { readonly status: number; readonly response: Record<string, unknown> }
const refuse = (status: number, code: string, error: string): Answer => ({ status, response: { ok: false, code, error } })

/**
 * The models a session can run on, and the one it has.
 * @param now - the one it has at this moment.
 */
export async function ownerModels(host: HostModels, id: string, now: () => Promise<ModelNow | undefined>): Promise<Answer> {
  if (host.catalog === undefined) return refuse(501, 'no-model-api', 'this host does not list its models')
  let rows: ReturnType<typeof modelRows>
  try { rows = modelRows(await host.catalog()) } catch { return refuse(500, 'models', 'the host failed to list its models') }
  return { status: 200, response: { ok: true, id, current: await now(), ...rows } }
}

/** The choice in the body of a request, or why it is none. */
export function choiceIn({ provider, model, effort }: Readonly<Record<string, unknown>>): ModelChoice | Answer {
  if (!isName(provider) || !isName(model)) return refuse(400, 'model', 'model and provider must be the id and the provider of a model of the list')
  if (effort !== undefined && !isName(effort)) return refuse(400, 'effort', 'effort must be the id of one of the efforts of that model')
  return { provider, model, ...(effort !== undefined ? { reasoningEffort: effort } : {}) }
}

/** Who chooses, and what. */
export interface ModelAsked {
  readonly id: string
  readonly choice: ModelChoice
  readonly requestId: string | undefined
  readonly auditRequestId: string
  readonly delegateId: string | null
  readonly onBehalfOf: OnBehalfOf | undefined
}

/** The loaded session the choice is for. */
export interface ModelSeat {
  /** The model it has at this moment. */
  now(): ModelNow | undefined
  /** Whether it is still the one it was: not unloaded, nor loaded anew, nor in a reset, which gives back the model it had at the beginning. */
  same(): boolean
  /** Writes an audit line; false when it could not. */
  commit(fields: Readonly<Record<string, unknown>>): boolean
  warn(message: string): void
}
/** Give a loaded session another model. The audit line, with what it had before, is written first. */
export async function chooseModel(host: HostModels, idem: PromptIdempotency, asked: ModelAsked, seat: ModelSeat): Promise<Answer> {
  const { id, choice, requestId } = asked, use = JSON.stringify([id, choice, asked.delegateId, asked.onBehalfOf?.id, asked.onBehalfOf?.name]), before = requestId === undefined ? undefined : idem.lookup(requestId)
  if (before !== undefined) {
    if (before.key !== use) return refuse(409, 'request-id-conflict', 'this request_id was used for another choice')
    // Made once: whoever asks again hears how it went, also when it is still under way.
    const first = await (before.response.made as Promise<Answer>)
    return first.status === 200 ? { status: 200, response: { ...first.response, current: seat.now(), replayed: true } } : first
  }
  if (host.select === undefined) return refuse(501, 'no-model-api', 'this host does not let its plugins choose the model of a session')
  const was = seat.now(), audit = { action: 'model', target: id, request_id: asked.auditRequestId, model: modelNow(choice), was }
  if (!seat.commit({ ...audit, phase: 'accepted', outcome: 'chosen' })) return refuse(503, 'audit', 'the model was not changed: the audit line could not be written')
  const made = host.select({ sessionId: id, ...choice }).then((): Answer => ({ status: 200, response: { ok: true, id, was } }), (error: unknown) => {
    if (object(error).code === 'session/model-unavailable') return refuse(409, 'model-unavailable', 'the host cannot run this model now, or not with this effort: the session keeps the one it had')
    seat.warn(`a2a: the model of ${id} could not be changed: ${String(error)}`)
    return refuse(500, 'model-failed', 'the host failed to change the model; a2a/plugin.log on it says why')
  // Whatever the host said, the choice may be gone.
  }).then(done => seat.same() ? done : refuse(500, 'model-failed', 'the session was put to sleep or reset while its model was being changed: it may have the one it had before'))
  if (requestId !== undefined) idem.register(requestId, use, { made })
  const done = await made
  if (done.status === 200) return { status: 200, response: { ...done.response, current: seat.now() } }
  if (requestId !== undefined) idem.revoke(requestId)
  seat.commit({ ...audit, phase: 'refused', outcome: 'refused', code: done.response.code })
  return done
}
