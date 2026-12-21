// @vitest-environment node
/** #1477 3b-3a §8: a relayed task's grant and receiver pairing stay on its row: as born, as read back, and in its archive entry. */
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { formatReceipt } from '../../src/receipt.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { relayPair } from '../../src/task-ledger-rows.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const relay = { relayGrantId: 'grant_00000000000000a1', targetPairId: 'pair_00000000000000b2' }
const sender = { kind: 'session' as const, id: 'alpha/aaaaaaaa' }
const bookPath = () => join(mkdtempSync(join(tmpdir(), 'relay-fields-')), 'tasks.json')

describe('#1477 3b-3a relayed task row fields', () => {
  it('a remote outbound row keeps the grant and the receiver pairing as born, as read back and in its archive entry', () => {
    const path = bookPath()
    const ledger = new TaskLedger(path)
    ledger.track('t-relay', 'beta/canvas/ops', 'https://peer.test', undefined, undefined, sender, { peerKey: 'K', ...relay })
    ledger.track('t-local', 'beta/canvas/ops', 'local', undefined, undefined, sender, relay)
    for (const book of [ledger, new TaskLedger(path)]) {
      expect(book.find('t-relay')).toMatchObject(relay)
      expect(book.find('t-local')).not.toHaveProperty('relayGrantId')
      expect(book.find('t-local')).not.toHaveProperty('targetPairId')
    }
    expect(ledger.resolveFromMessage(formatReceipt('t-relay', 'done', { outcome: 'completed', disposition: 'result' }))).toBeDefined()
    expect(ledger.find('t-relay')).toBeUndefined()
    for (const book of [ledger, new TaskLedger(path)]) expect(book.archive().find(row => row.taskId === 't-relay')).toMatchObject(relay)
  })

  it('only a well-formed pair is kept, as born and as read from disk; the row itself stays', () => {
    expect(relayPair(relay.relayGrantId, relay.targetPairId)).toEqual(relay)
    for (const [grant, pair] of [
      [relay.relayGrantId, undefined], [undefined, relay.targetPairId], ['grant_A1', relay.targetPairId], [relay.relayGrantId, 'pair_1'], [1, 2],
    ]) expect(relayPair(grant, pair)).toEqual({})
    const path = bookPath()
    const ledger = new TaskLedger(path)
    ledger.track('t-half', 'beta/canvas/ops', 'https://peer.test', undefined, undefined, sender, { relayGrantId: relay.relayGrantId })
    ledger.track('t-whole', 'beta/canvas/ops', 'https://peer.test', undefined, undefined, sender, relay)
    ledger.track('t-local', 'beta/canvas/ops', 'local', undefined, undefined, sender)
    expect(ledger.find('t-half')).not.toHaveProperty('relayGrantId')
    const disk = JSON.parse(readFileSync(path, 'utf8')) as { tasks: Array<Record<string, unknown>> }
    for (const row of disk.tasks) if (row.taskId === 't-whole') row.relayGrantId = 'grant_00000000000000A1'
    for (const row of disk.tasks) if (row.taskId === 't-local') Object.assign(row, relay)
    writeFileSync(path, JSON.stringify(disk))
    const read = new TaskLedger(path)
    expect(read.find('t-whole')).toBeDefined()
    expect(read.find('t-whole')).not.toHaveProperty('relayGrantId')
    expect(read.find('t-whole')).not.toHaveProperty('targetPairId')
    expect(read.find('t-local')).toBeDefined()
    expect(read.find('t-local')).not.toHaveProperty('relayGrantId')
  })
})
