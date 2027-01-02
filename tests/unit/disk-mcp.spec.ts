// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { dispatch, diskCommand, diskMcp, diskTools } from '../../cli/disk.mjs'
import { parseAction } from '../../src/disk/protocol.ts'

const team = 'dsh/canvas/trial'
const requestId = randomUUID()
const fields = { team, requestId, at: 'demo/a', ifVersion: null, text: '中文' }

async function mock(raw: string) {
  const action = parseAction(JSON.parse(raw))
  if (!action) throw Error('invalid envelope')
  return { ok: true, requestId, team, act: action.act, caller: 'alice' }
}

const packet = (id: number, method: string, params = {}) => ({ jsonrpc: '2.0', id, method, params })
const init = packet(1, 'initialize', { protocolVersion: '2025-06-18' })
const call = (name: string, args: object) => packet(3, 'tools/call', { name, arguments: args })
async function interact(post: (raw: string) => Promise<unknown>, ...frames: (string | object)[]) {
  let response = ''
  const raw = frames.map(frame => typeof frame === 'string' ? frame : JSON.stringify(frame)).join('\n') + '\n'
  const out = new Writable({
    write(chunk, _encoding, done) { response += chunk.toString(); done() },
  })
  const data = Buffer.from(raw)
  const middle = data.indexOf('中') > 0 ? data.indexOf('中') + 1 : Math.floor(data.length / 2)
  await diskMcp(post, 'test', Readable.from([data.subarray(0, middle), data.subarray(middle)]), out)
  return response.trim().split('\n').map(row => JSON.parse(row))
}

describe('disk commands and MCP', () => {
  it('advertises ten local tools with truthful read-only and destructive hints', async () => {
    const [a, b] = await interact(mock, init, { jsonrpc: '2.0', method: 'notifications/initialized' }, packet(2, 'tools/list'))
    expect(a.result.protocolVersion).toBe('2025-06-18')
    expect(b.result.tools).toEqual(diskTools)
    expect(diskTools.map((tool: any) => [
      tool.name, tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.openWorldHint,
    ])).toEqual([
      ['look', true, false, false], ['write', false, true, false], ['open', false, false, false],
      ['save', false, true, false], ['close', false, true, false],
      ['publish', false, false, false], ['review', true, false, false], ['accept', false, true, false],
      ['reject', false, true, false], ['restore', false, true, false],
    ])
  })

  it('documents the private handoff ID and how to verify a saved version in tools/list', async () => {
    const post = vi.fn(mock)
    const [, listed] = await interact(post, init, packet(2, 'tools/list'))
    const tools = Object.fromEntries(listed.result.tools.map((tool: any) => [tool.name, tool]))
    expect(tools.look.description).toMatch(/saved versions only/i)
    expect(tools.look.description).toContain('terminal read')
    expect(tools.look.description).toContain('address')
    expect(tools.save.description).toContain('grant.ok')
    expect(tools.save.description).toContain('terminal stop')
    expect(tools.save.description).toContain('check')
    expect(tools.save.description).toMatch(/at.*version.*look/)
    expect(tools.save.description).toMatch(/look.*verify.*close.*grant\.work.*send the receipt/)
    expect(tools.write.description).toMatch(/piece\/file.*look.*check.*Never/)
    expect(tools.look.inputSchema.properties.check.format).toBe('uuid')
    for (const name of ['save', 'close']) {
      const work = tools[name].inputSchema.properties.work.description
      expect(work).toContain('grant.work')
      expect(work).toContain('opener')
    }
    expect(tools.close.description).toContain('after saving')
    expect(post).not.toHaveBeenCalled()
  })

  it('checks an unresolved write via the same read-only CLI and MCP action without sending file data', async () => {
    const query = { team, requestId, check: randomUUID() }
    const post = vi.fn(mock)
    const reply = await diskCommand(['look'], new Map([['--data', JSON.stringify(query)]]), post)
    const [, tool] = await interact(post, init, call('look', query))
    expect(reply).toMatchObject({ ok: true, act: 'look' })
    expect(tool.result.structuredContent).toEqual(reply)
    for (const args of [{ ...query, at: 'demo' }, { ...query, find: 'text' }, { ...query, check: 'x' }]) {
      expect(await dispatch('look', args, post)).toMatchObject({ code: 'invalid' })
    }
    expect(post).toHaveBeenCalledTimes(2)
    for (const [raw] of post.mock.calls) expect(JSON.parse(raw)).toEqual({ ...query, act: 'look' })
    expect(await dispatch('write', fields, async () => { throw Error('lost') }))
      .toMatchObject({ code: 'no-receipt', requestId, next: expect.stringMatching(/look.*check.*Never/) })
  })

  it('sends the same signed body and receives the same receipt for CLI and tool calls', async () => {
    const post = vi.fn(mock)
    const reply = await diskCommand(['write'], new Map([['--data', JSON.stringify(fields)]]), post)
    const [, tool] = await interact(post, init, call('write', fields))
    expect(post).toHaveBeenCalledTimes(2)
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1])
    expect(JSON.parse(post.mock.calls[1]![0])).toEqual({ ...fields, act: 'write' })
    expect(tool.result.structuredContent).toEqual(reply)
    expect(JSON.parse(tool.result.content[0].text)).toEqual(reply)
    expect(tool.result.isError).toBe(false)
  })

  it('maps only the literal string "null" on write to the same create-only signed request', async () => {
    const post = vi.fn(mock)
    const [, list] = await interact(post, init, packet(2, 'tools/list'))
    const schema = (name: string) => list.result.tools.find((t: any) => t.name === name).inputSchema.properties.ifVersion
    expect(schema('write').type).toContain('null')
    expect('null').toMatch(new RegExp(schema('write').pattern))
    expect('null').not.toMatch(new RegExp(schema('open').pattern))
    expect('1a'.repeat(33)).toMatch(new RegExp(schema('write').pattern))
    const input = { ...fields, ifVersion: 'null', text: 'null' }
    const native = { ...input, ifVersion: null }
    const args = (data: object) => new Map([['--data', JSON.stringify(data)]])
    const expected = await diskCommand(['write'], args(native), post)
    const cli = await diskCommand(['write'], args(input), post)
    const [, mcp] = await interact(post, init, call('write', input))
    expect(cli).toEqual(expected)
    expect(mcp.result.structuredContent).toEqual(expected)
    expect(expected.ok).toBe(true)
    expect(post).toHaveBeenCalledTimes(3)
    const signed = post.mock.calls.map(([raw]) => raw)
    expect(new Set(signed).size).toBe(1)
    expect(JSON.parse(signed[0]!)).toEqual({ ...native, act: 'write' })
    expect(input.ifVersion).toBe('null')
    expect(parseAction({ ...input, act: 'write' })).toBeUndefined()
  })

  it('keeps the observed version, propagates conflicts once and never guesses a missing version', async () => {
    const version = '1a'.repeat(33)
    const conflict = { ok: false, code: 'conflict', next: 'Look again.', last: version, requestId }
    const post = vi.fn(async (_body: string) => conflict)
    expect(await dispatch('write', { ...fields, ifVersion: version }, post)).toEqual(conflict)
    expect(await dispatch('write', { ...fields, ifVersion: 'null' }, post)).toEqual(conflict)
    expect(post.mock.calls.map(([raw]) => JSON.parse(raw).ifVersion)).toEqual([version, null])
    for (const ifVersion of ['', 'NULL', ' null', 'null ', 'undefined', false, 0, 'old', undefined]) {
      expect(await dispatch('write', { ...fields, ifVersion }, post)).toMatchObject({ code: 'invalid' })
    }
    expect(await dispatch('write', { at: 'demo/a', team, text: 'text' }, post)).toMatchObject({ code: 'invalid' })
    expect(await dispatch('open', { team, piece: 'demo', ifVersion: 'null' }, post)).toMatchObject({ code: 'invalid' })
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('cannot select an identity, a host operation or a raw filesystem path', async () => {
    const post = vi.fn(mock)
    const result = await interact(post, call('write', fields), init, 'not-json',
      call('compact', fields), call('write', { ...fields, caller: 'someone' }), call('open', { team, piece: 'p', path: 'D:\\' }))
    expect(result.map(r => r.error?.code ?? r.result.isError)).toEqual([-32600, undefined, -32700, -32602, true, true])
    expect(await dispatch('write', { ...fields, key: 'X' }, post)).toMatchObject({ code: 'invalid' })
    expect(await dispatch('write', { ...fields, text: '文'.repeat(90000) }, post)).toMatchObject({ code: 'too-large' })
    expect(post).not.toHaveBeenCalled()
  })

  it('never credits a mismatched receipt and does not redispatch after a lost response', async () => {
    const post = vi.fn(async () => ({ ok: true, team, act: 'write', requestId: randomUUID() }))
    expect(await dispatch('write', fields, post)).toMatchObject({ code: 'no-receipt', requestId })
    expect(post).toHaveBeenCalledTimes(1)
    const lost = vi.fn(async () => { throw Error('lost') })
    expect(await dispatch('write', fields, lost)).toMatchObject({ code: 'no-receipt', requestId })
    expect(lost).toHaveBeenCalledTimes(1)
  })
})
