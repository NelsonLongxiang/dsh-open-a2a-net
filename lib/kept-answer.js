/**
 * What is noted beside a kept message of what became of it: when it was read, and the beginning of what was answered without a receipt.
 * It stands with the message itself (`task-bodies.ts`, a CLI's mailbox in `cli-deposit.ts`, `team-talk.ts`) and goes when that goes.
 * @module @nelsonlongxiang/dsh-open-a2a-net/kept-answer
 */
import { SUMMARY_CAP } from "./task-ledger-rows.js";
/** At most `most` characters of it. */
export const words = (text, most, cut = false) => {
    const said = text.length <= most ? text : [...text.slice(0, 2 * most)].slice(0, most).join('');
    return { text: said, ...(cut || said.length < text.length ? { cut: true } : {}) };
};
export const answerOf = (text, at, cut = false) => ({ ...words(text.trim(), SUMMARY_CAP, cut), at });
const whole = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** As read back from a file: one that is no time, or no answer, is left out. */
export const timeIn = (name, value) => whole(value) ? { [name]: value } : {};
export const answerIn = (value) => {
    const { at, text, cut } = (typeof value === 'object' && value !== null ? value : {});
    return whole(at) && typeof text === 'string' ? { answer: answerOf(text, at, cut === true) } : {};
};
