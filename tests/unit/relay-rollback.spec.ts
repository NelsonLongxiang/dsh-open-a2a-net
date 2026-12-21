// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { relayRollbackTasks, writeRelayRollback } from '../../src/relay-rollback.ts'
import type { TaskRecord } from '../../src/task-ledger-rows.ts'

const GRANT = 'grant_00000000000000a1'
const row = (over: Partial<TaskRecord>): TaskRecord => ({ taskId: 't-1', team: 'beta/01234567', peer: 'alpha/0a1b2c3d', startedAt: 1000, status: 'pending', direction: 'inbound', relayGrantId: GRANT, ...over } as TaskRecord)

describe('#1477 L8 A relayRollbackTasks: the relayed tasks still open when pinned keys go off', () => {
  it('lists open inbound rows that recorded a relay grant, and nothing else', () => {
    const rows = [
      row({}),
      row({ taskId: 't-dead', status: 'dead' }),
      row({ taskId: 't-direct', relayGrantId: undefined }),
      row({ taskId: 't-out', direction: 'outbound' }),
    ]
    expect(relayRollbackTasks(rows)).toEqual([{ taskId: 't-1', team: 'beta/01234567', peer: 'alpha/0a1b2c3d', relayGrantId: GRANT, startedAt: 1000 }])
    expect(relayRollbackTasks([])).toEqual([])
  })
})

describe('#1477 L8 A writeRelayRollback: one file, replaced by the next rollback', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  it('writes the list with its time, and the next rollback replaces it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-rollback-'))
    dirs.push(dir)
    const path = join(dir, 'a2a', 'relay-rollback.json')
    const first = writeRelayRollback(path, relayRollbackTasks([row({})]), Date.UTC(2026, 11, 21, 7))
    expect(first).toEqual({ version: 1, at: '2026-12-21T07:00:00.000Z', tasks: [{ taskId: 't-1', team: 'beta/01234567', peer: 'alpha/0a1b2c3d', relayGrantId: GRANT, startedAt: 1000 }] })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(first)
    const second = writeRelayRollback(path, [], Date.UTC(2026, 11, 21, 8))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(second)
    expect(second.tasks).toEqual([])
  })
})
