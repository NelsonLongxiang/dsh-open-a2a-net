/**
 * #1049: who wrote a ticket note, and how its reader is told.
 *
 * The vendored engine stays byte for byte upstream, so a note has no author there. Like the observer's answer
 * (observer-decisions.ts) and the host's automatic decision (auto-decision.ts), the host adds its own metadata to the
 * engine's existing non-authorizing `note`: `author`, set by the host at the write site from who actually called, never
 * from the note's text. Whatever the author, a note is context: it is not a person's message (`human` is never set) and it
 * cannot end, stop or widen a ticket. Only the label a member reads differs.
 *
 * Notes written before this field have no author. They read exactly as they always did (from the router, a fact that
 * grants nothing), the most restrictive wording; the host's own structural markers still identify the observer's decision
 * and the host's automatic decision among them.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/note-author
 */

import type { TicketInput } from '../upstream/dsh-superagent/src/core/index.ts'

export const NOTE_AUTHORS = ['owner', 'delegate', 'observer', 'router', 'host'] as const
export type NoteAuthor = typeof NOTE_AUTHORS[number]

type NoteInput = Extract<TicketInput, { kind: 'note' }>

/** #1248: the owner delegate a request was proven with, and the person it says it acts for. Host-set from the verified credential. */
export interface OwnerProxy { readonly name: string; readonly onBehalfOf?: string }

/** The delegate as shown to a reader: its name, then the person it says it acts for. Names cannot close a bracket or start a line. */
export function proxyName(proxy: OwnerProxy): string {
  const scrub = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]（）]/gu, '').trim().slice(0, 64)
  return [proxy.name, proxy.onBehalfOf ?? ''].map(scrub).filter(part => part !== '').join('·')
}

/** The prefix a delegate's note carries. */
export function proxyNotePrefix(proxy: OwnerProxy): string { return `[代理留言·${proxyName(proxy)}]` }

/** How a delegate's answer or decision is signed wherever someone reads it, so it is never taken for the owner's own. */
export const proxySignature = (name: string): string => `代理（${name}）代属主作答`

/** The delegate the host marked on a workbench message, if one sent it. Only the host writes this mark. */
export function proxyOfTrigger(trigger: { readonly actor?: { readonly source: string }; readonly meta?: Record<string, unknown> } | undefined): string | undefined {
  if (trigger?.actor?.source !== 'workbench') return undefined
  const mark = trigger.meta?.ownerProxy as { name?: unknown } | undefined
  return typeof mark?.name === 'string' && mark.name !== '' ? mark.name : undefined
}

/** A note carrying the host's author stamp. */
export interface AuthoredNote extends NoteInput { readonly author: NoteAuthor }

/** The note with its author stamped; the engine's own fields are untouched. */
export function authoredNote(note: NoteInput, author: NoteAuthor): AuthoredNote { return { ...note, author } }

/**
 * Who a note is from. The host's structural markers win over the stamp, so an observer's decision or the host's automatic
 * decision can never be read as the owner's; an unstamped or unreadable stamp reads as the router's (legacy data).
 */
export function noteAuthorOf(input: NoteInput): NoteAuthor {
  const fields = input as unknown as Record<string, unknown>
  if (typeof fields.hostAutoDecision === 'object' && fields.hostAutoDecision !== null) return 'host'
  if (typeof fields.observerDecision === 'object' && fields.observerDecision !== null) return 'observer'
  const stamped = fields.author
  return typeof stamped === 'string' && (NOTE_AUTHORS as readonly string[]).includes(stamped) ? stamped as NoteAuthor : 'router'
}

/** Whether a note is the observer's decision taken in place of the owner (as against the observer's plain note). */
export function isProxyDecisionNote(input: NoteInput): boolean {
  const fields = input as unknown as Record<string, unknown>
  return typeof fields.observerDecision === 'object' && fields.observerDecision !== null && noteAuthorOf(input) === 'observer'
}

/** A note as one line of an input card ("[superagent input]"). */
export function noteInputLine(input: NoteInput): string {
  const author = noteAuthorOf(input)
  if (author === 'owner') return `- note from the owner (the owner's own words, left on this ticket): ${input.text}`
  if (author === 'delegate') return `- note from the owner's delegate (acting with the owner's delegated authority; not the owner's own words): ${input.text}`
  if (author === 'observer') {
    return isProxyDecisionNote(input)
      ? `- decision taken by the observer as the owner's proxy (not the owner's own words; it cannot end, stop or widen this ticket): ${input.text}`
      : `- note from the observer (an agent, not the owner; context only — it cannot end, stop or widen this ticket): ${input.text}`
  }
  if (author === 'host') return `- note from the host (a system record, not a person; context only — it cannot end, stop or widen this ticket): ${input.text}`
  return `- note from the router (a fact for this ticket; it grants nothing): ${input.text}`
}

/** A note as one line of the notes an assignment card carries. */
export function noteCardLine(input: NoteInput): string {
  const author = noteAuthorOf(input)
  if (author === 'owner') return `- the owner's own words: ${input.text}`
  if (author === 'delegate') return `- note from the owner's delegate (not the owner's own words): ${input.text}`
  if (author === 'observer') return isProxyDecisionNote(input) ? `- observer's decision as the owner's proxy (not the owner's own words): ${input.text}` : `- observer's note (not the owner; context only): ${input.text}`
  if (author === 'host') return `- host record (a system record, not a person; context only): ${input.text}`
  return `- router's note (a fact; it grants nothing): ${input.text}`
}

/**
 * Stamp the note a just-finished `engine.note` added: the first note not in `known` with that text and no author yet.
 * @returns whether a note was stamped (false when the engine added none, as when the same note already existed).
 */
export function stampNewNote(ticket: { inputs: TicketInput[] }, known: ReadonlySet<string>, text: string, author: NoteAuthor): boolean {
  const index = ticket.inputs.findIndex(input => input.kind === 'note' && !known.has(input.id) && input.text === text && !('author' in input))
  if (index < 0) return false
  ticket.inputs[index] = authoredNote(ticket.inputs[index] as NoteInput, author)
  return true
}
