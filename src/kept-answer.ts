/**
 * What is noted beside a kept message of what became of it: when it was read, and the beginning of what was answered without a receipt.
 * It stands with the message itself (`task-bodies.ts`, a CLI's mailbox in `cli-deposit.ts`, `team-talk.ts`) and goes when that goes.
 * @module @nelsonlongxiang/dsh-open-a2a-net/kept-answer
 */
import { SUMMARY_CAP } from './task-ledger-rows.ts'

export interface Words { readonly text: string; readonly cut?: true }
/** At most `most` characters of it. */
export const words = (text: string, most: number, cut = false): Words => {
  const said = text.length <= most ? text : [...text.slice(0, 2 * most)].slice(0, most).join('')
  return { text: said, ...(cut || said.length < text.length ? { cut: true as const } : {}) }
}

export type Answer = Words & { readonly at: number }
export const answerOf = (text: string, at: number, cut = false): Answer => ({ ...words(text.trim(), SUMMARY_CAP, cut), at })

const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
/** As read back from a file: one that is no time, or no answer, is left out. */
export const timeIn = <K extends string>(name: K, value: unknown): { readonly [P in K]?: number } => whole(value) ? { [name]: value } as { [P in K]: number } : {}
export const answerIn = (value: unknown): { readonly answer?: Answer } => {
  const { at, text, cut } = (typeof value === 'object' && value !== null ? value : {}) as { readonly at?: unknown; readonly text?: unknown; readonly cut?: unknown }
  return whole(at) && typeof text === 'string' ? { answer: answerOf(text, at, cut === true) } : {}
}
