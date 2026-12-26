// @vitest-environment jsdom
/** Back from the host's own page, where every login ends, to the row of the workbench the browser had been sent to sign in for. */
import { beforeEach, expect, it, vi } from 'vitest'
import { backToWorkbench } from '../../src/client/back-to-workbench.ts'

const NOTE = 'dsh_a2a_back', soon = () => Date.now() + 60_000
const went = (note?: string): unknown[] => { const go = vi.fn(); if (note !== undefined) window.sessionStorage.setItem(NOTE, note); backToWorkbench(go); return go.mock.calls.flat() }
beforeEach(() => { window.sessionStorage.clear(); return () => { vi.restoreAllMocks() } })

it('goes back to the row it came for, once', () => {
  expect(went()).toEqual([])
  expect(went(JSON.stringify({ id: 'pair_0123456789abcdef', until: soon() }))).toEqual(['/__dsh_a2a_nexus/?pairing=pair_0123456789abcdef&back=1'])
  expect(went()).toEqual([])
})

it('stays where the note is old or none of ours, and where the browser keeps nothing', () => {
  for (const note of [{ id: 'pair-1', until: Date.now() - 1 }, { id: 'pair-1' }, { until: soon() }, { id: '../elsewhere', until: soon() }, { id: 'a'.repeat(65), until: soon() }, { id: ['pair-1'], until: soon() }, null, 'pair-1', 7]) {
    expect(went(JSON.stringify(note)), JSON.stringify(note)).toEqual([]); expect(window.sessionStorage.getItem(NOTE)).toBeNull()
  }
  expect(went('{')).toEqual([])
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
  expect(went()).toEqual([])
})
