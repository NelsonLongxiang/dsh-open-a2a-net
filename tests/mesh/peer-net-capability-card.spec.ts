// @vitest-environment node
/** #838 T3: a booted host declares the live-network and target-host bits inside its SIGNED card, and a peer reads them back. */
import { describe, expect, it } from 'vitest'
import { verifyCard } from '../../src/card.ts'
import { peerNetCapability } from '../../src/peer-net-capability.ts'
import { bootNode, reservePort, tmpHome } from './harness.ts'

describe('#838 T3 card capability bits', () => {
  it('the card a real host serves verifies, carries both bits in its signed core, and reads as supported', async () => {
    const port = await reservePort()
    const node = await bootNode({ name: 'N', session: 'n-session', team: 'dsh', port, peers: [], home: tmpHome(), sessionNodes: true } as never)
    try {
      const wire = await globalThis.fetch(`${node.baseUrl}/.well-known/agent-card.json`).then(r => r.json()) as { capabilities?: Record<string, unknown> }
      const verified = verifyCard(wire, Date.now())
      expect(verified.ok, JSON.stringify(verified)).toBe(true)
      // the bits survive verification: they are inside the signature, not decoration beside it
      const signed = (verified as { card: { capabilities: Record<string, unknown> } }).card
      expect(signed.capabilities).toMatchObject({ liveNetConfig: true, blueprintTargetHost: true, route: true })
      const read = peerNetCapability(signed as never)
      expect([read.liveNetConfig.state, read.blueprintTargetHost.state]).toEqual(['supported', 'supported'])
    } finally { await node.dispose() }
  })
})
