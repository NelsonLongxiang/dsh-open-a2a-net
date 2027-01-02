/**
 * Test helper (gh#9+gh#10 OriginClaim): build the four envelope headers
 * signed with a mounted node's own card key, naming its own card URL —
 * the node verifies itself (its card is reachable at that loopback URL,
 * and the zone name derives from card.team).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateKey } from 'node:crypto'
import { signOriginClaim } from '../../src/origin-claim.ts'

export function envelopeFor(home: string, port: number, zone: string, targetPath = '/.well-known/agent-card.json', method = 'GET'): Record<string, string> {
  const key = createPrivateKey(readFileSync(join(home, 'a2a', 'node-key.pem'), 'utf8'))
  const callerUrl = `http://127.0.0.1:${String(port)}`
  return signOriginClaim(
    { url: `${callerUrl}${targetPath}`, method },
    { caller: zone, callerUrl, privateKey: key, unbound: false, now: Date.now() },
  )
}
