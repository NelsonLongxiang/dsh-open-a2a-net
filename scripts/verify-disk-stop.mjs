/** Observe public CLI results. Do not hook service methods or supply the holder's proof. */
import assert from 'node:assert/strict'

export function verifyStop(ledger, address, hands, stoppedBy = hands.at(-1)) {
  assert.equal(ledger.ok, true)
  assert.equal(ledger.address, address)
  assert.equal(ledger.running, false)
  assert.equal(ledger.reason, 'closed')
  assert.ok(!('grant' in ledger))
  assert.doesNotMatch(JSON.stringify(ledger), /h-[a-f0-9]{32}/)
  const events = ledger.entries.filter(x => ['started', 'taken', 'closed'].includes(x.outcome)).reverse()
  assert.equal(events.length, hands.length + 1)
  for (const [i, hand] of hands.entries()) {
    const row = events[i]
    assert.equal(row.actor, hand)
    assert.equal(row.epoch, i + 1)
    assert.equal(row.act, i ? 'take' : 'start')
    assert.equal(row.outcome, i ? 'taken' : 'started')
    if (i) assert.equal(row.fromHand, hands[i - 1])
    assert.equal(row.toHand, hand)
  }
  const stop = events.at(-1)
  assert.equal(stop.act, 'stop')
  assert.equal(stop.outcome, 'closed')
  assert.equal(stop.actor, stoppedBy)
  assert.equal(stop.epoch, hands.length)
}
