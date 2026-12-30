/**
 * Timers that end with the plugin, on the context's own `effect`. DSH has a service for this, under another name from 0.4.0 on
 * (`timer`, then `std:timer`): a plugin that asks for the one never starts on a host with the other.
 */
interface Owner { effect(execute: () => () => void, label?: string): () => unknown }

/** Call `callback` once after `ms`. What comes back calls it off. */
export function onceAfter(ctx: Owner, callback: () => void, ms: number): () => void {
  const off = ctx.effect(() => {
    const timer = setTimeout(() => { off(); callback() }, ms)
    return () => { clearTimeout(timer) }
  }, 'a2a: once after')
  return () => { off() }
}

/** Call `callback` every `ms`, until what comes back is called. */
export function repeatEvery(ctx: Owner, callback: () => void, ms: number): () => void {
  const off = ctx.effect(() => {
    const timer = setInterval(callback, ms)
    return () => { clearInterval(timer) }
  }, 'a2a: repeat every')
  return () => { off() }
}
