/**
 * Validating and delivering the owner's answers to a session's open `ask_user_question` (`POST /__dsh_a2a/user/session/answer`).
 * Kept beside `user-session-model.ts` so host-free CLI callers that import `session-events-page.ts` -> `owner-asks.ts` never pull in `user-sessions.ts`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-answer
 */
import type { AskedQuestion, OwnerMatter } from './machine-reports.ts'
import type { Answered } from './owner-asks.ts'
import { readSpeaker, type OnBehalfOf, type OwnerAction } from './superagent/host/owner-delegate-scope.ts'
import { OWNER_PROMPT_TEXT_MAX, ownerSeat, speakerRefusal, type PromptIdempotency, type UserSessionsDeps } from './user-sessions.ts'

const VOICE_NEXT = 'only the owner answers: on the host\'s own page, or on a page the owner signs in to, which sends speaker { kind: "owner", id, name } with a delegate for that alone (a2a-net user pair --scope session.owner-voice)'

/** Validate submitted answers against open questions. Errors name only question id and fault, never question or answer text. */
export function checkAnswers(questions: readonly AskedQuestion[], raw: unknown): readonly Answered[] | string {
  if (!Array.isArray(raw) || raw.length !== questions.length) return `answers must have exactly ${String(questions.length)} entries`
  const byId = new Map(questions.map(q => [q.id, q])), done = new Map<string, Answered>()
  for (const row of raw) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return 'each answer must be an object'
    const { id, selected, custom } = row as Record<string, unknown>, q = typeof id === 'string' ? byId.get(id) : undefined
    if (q === undefined) return `unknown question id ${typeof id === 'string' ? JSON.stringify(id.slice(0, 64)) : '(missing)'}`
    if (done.has(q.id)) return `duplicate answer for question "${q.id}"`
    if (!Array.isArray(selected) || !selected.every((s): s is string => typeof s === 'string') || new Set(selected).size !== selected.length) return `question "${q.id}" selected must be an array of distinct strings`
    const allowed = new Set((q.options ?? []).map(o => o.label))
    if (selected.some(label => !allowed.has(label))) return `question "${q.id}" selected an option not in its choices`
    if (custom !== undefined && (typeof custom !== 'string' || [...custom].length > OWNER_PROMPT_TEXT_MAX)) return `question "${q.id}" custom must be a string of at most ${String(OWNER_PROMPT_TEXT_MAX)} characters`
    const text = typeof custom === 'string' ? custom.trim() : ''
    if (q.multiSelect !== true && (selected.length > 1 || (selected.length > 0 && text !== ''))) return `single-select question "${q.id}" allows at most one selected option and cannot combine selected with custom`
    done.set(q.id, { id: q.id, selected: [...selected], ...(text !== '' ? { custom: text } : {}) })
  }
  return questions.map(q => done.get(q.id)!)
}

export interface AnswerSeatDeps extends Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'> { asked(id: string): readonly OwnerMatter[]; deliver(id: string, key: string, answers: readonly Answered[]): unknown }
export interface AnswerAskInput { readonly id: unknown; readonly key: unknown; readonly answers: unknown; readonly speaker: unknown; readonly requestId: string | undefined; readonly auditRequestId: string; readonly delegate: { readonly id: string | null; readonly name: string }; readonly scope?: readonly OwnerAction[]; readonly onBehalfOf?: OnBehalfOf }
const refuse = (status: number, code: string, error: string, next?: string) => ({ status, response: { ok: false, code, error, ...(next !== undefined ? { next } : {}) } as Record<string, unknown> })

/** Validate, audit, and deliver an owner's answers to an open `ask_user_question` (`POST /__dsh_a2a/user/session/answer`). */
export function answerOwnerAsk(deps: AnswerSeatDeps, idem: PromptIdempotency, input: AnswerAskInput, commit: (fields: Readonly<Record<string, unknown>>) => boolean): { readonly status: number; readonly response: Record<string, unknown> } {
  const speaker = readSpeaker(input.speaker), actor = { delegate: input.delegate, scope: input.scope, callerTaint: '' }
  const denied = speaker === null ? speakerRefusal(speaker, actor) : speaker?.kind !== 'owner' || speaker.via !== undefined ? { ok: false as const, status: 403, code: 'owner-voice-required', error: "whoever asks may not bring the owner's own words; nothing was delivered" } : speakerRefusal(speaker, actor)
  if (denied !== undefined) return refuse(denied.status, denied.code, denied.error, denied.code === 'owner-voice-required' ? VOICE_NEXT : undefined)
  const seat = ownerSeat(deps, input.id)
  if (!seat.ok) return refuse(seat.status, seat.code, seat.error)
  const use = JSON.stringify([input.delegate.id ?? 'browser-owner', input.onBehalfOf?.id, input.onBehalfOf?.name, speaker, seat.id, input.key, input.answers])
  if (input.requestId !== undefined) {
    const earlier = idem.lookup(input.requestId)
    if (earlier !== undefined) return earlier.key === use ? { status: 200, response: { ...earlier.response, replayed: true } } : refuse(409, 'request-id-conflict', 'this request_id was used for a different answer')
  }
  const key = typeof input.key === 'string' ? input.key : '', found = key === '' ? undefined : deps.asked(seat.id).find(item => item.key === key && item.questions !== undefined)
  if (found?.questions === undefined) return refuse(409, 'gone', 'this question is no longer open; it may have been answered, expired, or replaced')
  const checked = checkAnswers(found.questions, input.answers)
  if (typeof checked === 'string') return refuse(400, 'answers', checked)
  if (!commit({ action: 'answer', target: seat.id, key, count: checked.length, speaker, request_id: input.auditRequestId, phase: 'accepted', outcome: 'taken' })) return refuse(503, 'audit', '审计记录写不进去，未执行操作。')
  const response: Record<string, unknown> = { ok: true, id: seat.id, key, taken: true, speaker, ...(input.requestId !== undefined ? { request_id: input.requestId } : {}) }
  if (input.requestId !== undefined) idem.register(input.requestId, use, response)
  deps.deliver(seat.id, key, checked)
  return { status: 200, response }
}
