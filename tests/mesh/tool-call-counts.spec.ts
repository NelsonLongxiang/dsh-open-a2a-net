import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { bootNode } from './harness.ts'

it('counts dispatch names once and exposes only daily totals on the owner state face', async () => {
  const apiKey = 'test-only-key-for-tool-counts'
  const node = await bootNode({ name: 'counts', session: 'counts', team: 'counts', apiKey, sessionNodes: true, superagentProgressiveDisclosure: true })
  try {
    const registry = node.ctx.get('tools')!
    const next = async () => ({ kind: 'allow' as const })
    const dispatch = (name: string, args: object) => node.ctx.waterfall(registry, 'tools/pre-execute', { name, arguments: args } as ToolExecution, next)
    expect(await dispatch('a2a_teams', {})).toEqual({ kind: 'allow' })
    expect(await dispatch('a2a', { domain: 'network', action: 'teams', params: { text: 'fixture-private-args' } })).toEqual({ kind: 'allow' })
    expect(await dispatch('run_code', {})).toEqual({ kind: 'allow' })
    const url = node.baseUrl + '/__dsh_a2a/state'
    const path = join(node.home, 'a2a', 'tool-call-counts.json')
    const disk = readFileSync(path, 'utf8')
    expect((await fetch(url)).status).toBe(401)
    const response = await fetch(url, { headers: { 'x-api-key': apiKey } })
    expect(response.status).toBe(200)
    const state = await response.json() as Record<string, unknown>
    expect(state.toolCallCounts).toMatchObject({ retainedDays: 14, persisted: true, progressiveDisclosureEnabled: true, days: [{ counts: { a2a_teams: 1, a2a: 1 } }] })
    expect(JSON.parse(disk).days[0].counts).toEqual({ a2a_teams: 1, a2a: 1 })
    expect(disk).not.toContain('fixture-private-args')
    expect(readFileSync(path, 'utf8')).toBe(disk)
  } finally {
    await node.dispose()
  }
})
