/** The plugin's own timers: they end with it, whatever the host calls its timer service. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { onceAfter, repeatEvery } from '../../src/timers.ts'

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) })
afterEach(() => { vi.useRealTimers() })

it('calls once after its time, and the context holds nothing of it any more', () => {
  const ctx = new Context(), held = ctx.fiber.getEffects().length
  // Let go of before it calls: what it calls may end the plugin, or throw.
  const called = vi.fn(() => { expect(ctx.fiber.getEffects()).toHaveLength(held) })
  onceAfter(ctx, called, 1_000)
  expect(ctx.fiber.getEffects()).toHaveLength(held + 1)
  vi.advanceTimersByTime(999)
  expect(called).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(called).toHaveBeenCalledTimes(1)
  expect(ctx.fiber.getEffects()).toHaveLength(held)
  vi.advanceTimersByTime(5_000)
  expect(called).toHaveBeenCalledTimes(1)
})

it('calls again and again until it is called off', () => {
  const ctx = new Context(), called = vi.fn(), off = repeatEvery(ctx, called, 1_000)
  vi.advanceTimersByTime(3_000)
  expect(called).toHaveBeenCalledTimes(3)
  off()
  vi.advanceTimersByTime(3_000)
  expect(called).toHaveBeenCalledTimes(3)
})

it('calls nothing that was called off before its time', () => {
  const ctx = new Context(), called = vi.fn(), off = onceAfter(ctx, called, 1_000)
  off()
  off()
  vi.advanceTimersByTime(5_000)
  expect(called).not.toHaveBeenCalled()
})

it('calls nothing after the plugin has ended, and takes nothing on from then', async () => {
  const ctx = new Context(), called = vi.fn()
  let own: Context | undefined
  const plugin = ctx.plugin({ name: 'timers', apply: (child: Context) => {
    own = child
    onceAfter(child, called, 1_000)
    repeatEvery(child, called, 1_000)
  } })
  await plugin
  await plugin.dispose()
  vi.advanceTimersByTime(5_000)
  expect(called).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  for (const set of [onceAfter, repeatEvery]) expect(() => set(own!, called, 1)).toThrow('cannot create effect on inactive context')
})
